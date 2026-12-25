'use strict';
// Mounted API, the real output/delivery stores and a real restream worker; only FFmpeg's synthetic output is stubbed.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRestreamWorker } = require('../workers/restream-worker');
const { OutputRunner } = require('../workers/restream/output-runner');
const { bootApi, request, serviceToken, manualClock, waitFor, sleep, suite, tmpDir, OWNER, silent } = require('./helpers');

const test = suite('output-deliveries-recovery');
// Each case uses its own stream/session/worker, but shares one migrated store to keep PGlite memory bounded.
const dir = tmpDir();
let nextSlot = 40;

/** The WebRTC worker's loopback egress API, inert: it hands out numbered handles and records every call. */
async function inertEgress() {
    const calls = [];
    let opened = 0;
    const server = http.createServer((req, res) => {
        const handle = req.method === 'DELETE' ? null : `fixture-egress-${++opened}`;
        calls.push(req.method === 'DELETE' ? `DELETE ${req.url.split('/').pop()}` : `GET ${handle}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(handle ? { handle, sdp: 'v=0\r\n', transports: [{}] } : { ok: true }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { calls, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withDelivery(fn, { protocol = 'rtmp' } = {}) {
    const clock = manualClock();
    const slot = String(++nextSlot);
    const api = await bootApi({
        dir, clock,
        env: { OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_RESTREAM_POLL_MS: '60000', OPENRE_RESTART_BASE_MS: '200' },
        fetchImpl: async () => { throw new Error('fixture must not call a provider'); },
    });
    const { store } = api.rt;
    const processes = [];
    const spawnImpl = () => {
        const p = new EventEmitter();
        p.stdout = new PassThrough();
        p.stderr = new PassThrough();
        p.signals = [];
        p.kill = (signal) => { p.signals.push(signal); };
        processes.push(p);
        return p;
    };
    const workers = [];
    const newWorker = () => {
        const w = createRestreamWorker({ rt: api.rt, log: silent, exit: (code) => { w.exitCode = code; }, spawnImpl });
        workers.push(w);
        return w;
    };
    const worker = newWorker();
    const egress = protocol === 'webrtc' ? await inertEgress() : null;
    try {
        const row = await worker.start();
        const ingest = egress
            ? await store.workers.register({ kind: 'webrtc', endpoints: { publicPort: 9936, egressPort: egress.port } })
            : await store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361 } });
        await store.workers.ready(ingest.id);
        const { definition, key } = await store.definitions.create({
            owner_subject: OWNER, protocols: [protocol],
            external_refs: [{ service: 'live', type: 'managed_stream', id: slot }],
        });
        const destination = await store.outputs.createDestination(definition.id, {
            platform: 'kick', channel_ref: 'fixture', server_url: 'rtmp://127.0.0.1:1/test', stream_key: 'fixture-local',
        });
        const { session } = await store.sessions.admit({ definition, key: egress ? null : key, protocol, worker: await store.workers.get(ingest.id) });
        await store.sessions.transition(session.id, 'live');
        const { id: outputId } = await store.outputs.startDestination(destination.id);
        const token = serviceToken('live', ['openre.session.read']);
        const writeToken = serviceToken('live', ['openre.output.write']);
        const control = async (verb) => {
            const r = await request(api.base, 'POST', `/api/v1/destinations/${destination.id}/${verb}`,
                { token: writeToken, headers: { 'X-OV-Subject': OWNER } });
            assert.strictEqual(r.status, 200, r.text);
            return r.body.output;
        };
        const read = async () => {
            const r = await request(api.base, 'GET', `/api/v1/sessions/${session.id}/output-deliveries?live_slot_id=${slot}`,
                { token, headers: { 'X-OV-Subject': OWNER } });
            assert.strictEqual(r.status, 200, r.text);
            return r.body.deliveries;
        };
        const proof = (previous = null, what = 'one live proof of this attempt') => waitFor(async () => {
            const p = (await read())[0];
            return p && p.output_attempt_id !== previous ? p : false;
        }, { timeoutMs: 4500, what });
        const at = (n) => waitFor(() => processes[n], { timeoutMs: 4500, what: `FFmpeg process ${n + 1}` });
        const start = async () => { await store.outputs.assignPending(row); await worker.poll(); return at(0); };
        const progress = (p, value) => p.stdout.write(`frame=${value}\nout_time_us=${value * 1000}\nprogress=continue\n`);
        await fn({ clock, store, worker, row, definition, destination, outputId, read, proof, at, start, progress, processes, control, egress, newWorker });
    } finally {
        for (const w of workers) w.close();
        if (egress) await egress.close();
        await api.close();
    }
}

test('a missed Stop retires the healthy child before starting or acknowledging its replacement', async () => {
    await withDelivery(async ({ store, worker, outputId, read, proof, at, start, progress, processes, control }) => {
        const first = await start();
        progress(first, 1);
        const original = await proof();
        const runner = worker.runners().get(outputId);
        const oldAttempt = runner.delivery.attempt;
        const oldRow = await store.outputs.outputRow(outputId);

        await control('stop');
        assert.deepEqual(await read(), []);
        assert.equal((await control('start')).id, outputId);
        const resumed = await store.outputs.outputRow(outputId);
        assert.ok(resumed.delivery_epoch > oldRow.delivery_epoch);
        progress(first, 100);
        assert.deepEqual(await read(), [], 'advancing old-process media is never the new receipt');

        await worker.poll();
        assert.deepEqual(first.signals, ['SIGTERM'], 'the healthy retired child must be ended even if it never crashes');
        await worker.poll();
        assert.equal(processes.length, 1, 'do not send two concurrent pushes to the same destination');
        first.emit('close', 0);
        await runner.retiring;
        await worker.poll();
        const next = await at(1);
        assert.deepEqual(await read(), [], 'starting a replacement does not attest delivery');
        progress(next, 2);
        const fresh = await proof(original.output_attempt_id);
        first.emit('close', 1);
        progress(first, 200);
        assert.equal(await store.outputs.delivery.end(oldAttempt), false);
        assert.equal((await read())[0].output_attempt_id, fresh.output_attempt_id);
        assert.equal(processes.length, 2);
    });
});

test('an observed Stop handles Start before and after encoder exit without accepting old progress', async () => {
    for (const startEarly of [true, false]) {
        await withDelivery(async ({ store, worker, row, outputId, read, proof, at, start, progress, processes, control }) => {
            const first = await start();
            progress(first, 1);
            const original = await proof();
            const runner = worker.runners().get(outputId);
            await control('stop');
            await worker.poll();
            assert.deepEqual(first.signals, ['SIGTERM']);
            assert.deepEqual(await read(), []);
            if (startEarly) assert.equal((await control('start')).id, outputId);
            await worker.poll();
            assert.equal(processes.length, 1);
            progress(first, 99);
            assert.deepEqual(await read(), []);
            first.emit('close', 0);
            await runner.retiring;
            if (!startEarly) {
                assert.equal((await store.outputs.getOutput(outputId)).state, 'stopped');
                assert.equal((await control('start')).id, outputId);
                await store.outputs.assignPending(row);
            }
            await worker.poll();
            const next = await at(1);
            assert.deepEqual(await read(), []);
            progress(next, 2);
            assert.equal((await proof(original.output_attempt_id)).output_id, outputId);
        });
    }
});

test('a clean encoder exit after a missed Stop→Start removes its WebRTC egress before a replacement opens one', async () => {
    await withDelivery(async ({ worker, outputId, proof, at, start, progress, processes, control, egress }) => {
        const first = await start();
        progress(first, 1);
        const original = await proof();
        const runner = worker.runners().get(outputId);
        assert.deepEqual(egress.calls, ['GET fixture-egress-1']);
        await control('stop');
        await control('start'); // no worker poll between them: the Stop→Start is missed
        first.emit('close', 0);
        await worker.poll();
        assert.equal(processes.length, 1, 'no replacement while the old egress may still be open');
        await runner.retiring;
        assert.deepEqual(egress.calls, ['GET fixture-egress-1', 'DELETE fixture-egress-1'], 'the clean exit removes its own egress');
        await worker.poll();
        const next = await at(1);
        progress(next, 2);
        await proof(original.output_attempt_id);
        assert.deepEqual(egress.calls.slice(2), ['GET fixture-egress-2']);
        const replacement = worker.runners().get(outputId);
        assert.notEqual(replacement, runner);
        await control('stop');
        await worker.poll();
        assert.deepEqual(next.signals, ['SIGTERM']);
        next.emit('close', 0);
        await replacement.retiring;
        assert.deepEqual(egress.calls, ['GET fixture-egress-1', 'DELETE fixture-egress-1', 'GET fixture-egress-2', 'DELETE fixture-egress-2'],
            'each egress is opened once and removed once; none is left behind');
    }, { protocol: 'webrtc' });
});

test('a drain deadline hands an output over only after its encoder closed and its egress is gone', async () => {
    await withDelivery(async ({ store, worker, read, proof, at, start, progress, processes, egress, newWorker }) => {
        const first = await start();
        progress(first, 1);
        const original = await proof();
        const release = store.outputs.release;
        const released = [];
        store.outputs.release = async (workerId) => {
            released.push({ workerId, encoderClosed: first.closed === true, egress: [...egress.calls] });
            return release(workerId);
        };
        const me = worker.runtime.me;
        assert.ok(await store.workers.drain(me.id, Date.now() - 1));
        await worker.runtime.beat();
        await waitFor(() => first.signals.length > 0, { timeoutMs: 4500, what: 'the drain deadline ends the old encoder' });
        await waitFor(async () => (await read()).length === 0, { timeoutMs: 4500, what: 'the old attempt stops proving delivery' });
        await worker.poll();
        assert.deepEqual(released, [], 'nothing is handed over while the old encoder still runs');
        assert.equal(processes.length, 1);
        first.closed = true;
        first.emit('close', 255);
        await waitFor(() => released.length > 0, { timeoutMs: 4500, what: 'the handover after the encoder closed' });
        assert.deepEqual(released[0], { workerId: me.id, encoderClosed: true, egress: ['GET fixture-egress-1', 'DELETE fixture-egress-1'] });
        const next = newWorker();
        const nextRow = await next.start();
        await store.outputs.assignPending(nextRow);
        await next.poll();
        const replacement = await at(1);
        progress(replacement, 2);
        const fresh = await proof(original.output_attempt_id, 'the newest generation proves its own delivery');
        assert.equal(fresh.worker_generation, nextRow.generation);
        assert.deepEqual(egress.calls.slice(2), ['GET fixture-egress-2']);
    }, { protocol: 'webrtc' });
});

test('a temporary read outage preserves a startup already bound to the current polled epoch', async () => {
    await withDelivery(async ({ store, worker, read, proof, start, progress, processes }) => {
        const readRow = store.outputs.outputRow;
        let reads = 0;
        store.outputs.outputRow = async (...args) => {
            if (++reads === 1) throw new Error('synthetic transient startup row read failure');
            return readRow(...args);
        };
        const first = await start();
        assert.equal(reads, 1);
        assert.deepEqual(await read(), []);
        progress(first, 1);
        await proof();
        await worker.poll();
        assert.equal(processes.length, 1, 'unchanged authoritative epoch does not cause a restart');
        assert.deepEqual(first.signals, []);
    });
});

test('a child started with a stale hint during a read outage is replaced, never relabeled', async () => {
    await withDelivery(async ({ store, worker, outputId, read, proof, at, start, progress, processes, control }) => {
        const first = await start();
        progress(first, 1);
        const original = await proof();
        const runner = worker.runners().get(outputId);
        await control('stop');
        await control('start');
        const readRow = store.outputs.outputRow;
        let reads = 0;
        store.outputs.outputRow = async (...args) => {
            if (++reads === 1) throw new Error('synthetic transient reconnect row read failure');
            return readRow(...args);
        };
        first.emit('close', 1);
        const waiting = await at(1);
        assert.equal(reads, 1);
        progress(waiting, 2);
        assert.deepEqual(await read(), []);
        await worker.poll();
        assert.deepEqual(waiting.signals, ['SIGTERM'], 'the worker reconciles to the exact new epoch after the read outage');
        assert.equal(processes.length, 2);
        progress(waiting, 99);
        assert.deepEqual(await read(), [], 'the uncertain child cannot prove delivery for a later epoch');
        waiting.emit('close', 0);
        await runner.retiring;
        await worker.poll();
        const next = await at(2);
        assert.deepEqual(await read(), []);
        progress(next, 3);
        const fresh = await proof(original.output_attempt_id);
        assert.equal((await read())[0].output_attempt_id, fresh.output_attempt_id);
    });
});

test('retirement waits for delayed WebRTC setup and cleans only the old egress', async () => {
    let release;
    let getStarted;
    const started = new Promise(resolve => { getStarted = resolve; });
    const reply = new Promise(resolve => { release = resolve; });
    const outputId = 'fixture-late-webrtc';
    const sdpPath = path.join(os.tmpdir(), `openre-restream-${outputId}.sdp`);
    const deletes = [];
    let children = 0;
    const runner = new OutputRunner({
        outputId, destinationId: 'fixture-dest', sessionId: 'fixture-session',
        source: 'webrtc', egressBase: 'http://127.0.0.1:1', log: silent,
        config: { outputs: { allowPrivateHosts: true, restartBaseMs: 200 } },
        store: { outputs: {
            destinationForWorker: async () => ({ enabled: true, server_url: 'rtmp://127.0.0.1:1/fixture', stream_key: 'local-fixture' }),
            log: async () => {},
        } },
        spawnImpl: () => { children++; },
        fetchImpl: async (url, { method } = {}) => {
            if (method === 'DELETE') { deletes.push(url); return { status: 200, json: async () => ({ ok: true }) }; }
            getStarted();
            return reply;
        },
    });
    try {
        const opening = runner.start();
        await started;
        runner.stop('output superseded', { reportState: false });
        const teardown = runner.retiring;
        release({ ok: true, json: async () => ({ sdp: 'v=0', handle: 'old-local-handle', transports: [] }) });
        await opening;
        await teardown;
        assert.equal(children, 0);
        assert.deepEqual(deletes, ['http://127.0.0.1:1/rtp/fixture-session/old-local-handle']);
        assert.equal(fs.existsSync(sdpPath), false);
    } finally {
        fs.rmSync(sdpPath, { force: true });
    }
});

test('the next FFmpeg attempt adopts a stop/start epoch on the same assigned runner, then reconnects normally', async () => {
    await withDelivery(async ({ store, worker, row, destination, outputId, read, proof, at, start, progress, processes }) => {
        const first = await start();
        progress(first, 1);
        const firstProof = await proof();
        const originalRunner = worker.runners().get(outputId);
        const firstAttempt = originalRunner.delivery.attempt;
        const oldRow = await store.outputs.outputRow(outputId);
        await store.outputs.stopDestination(destination.id);
        const oldStop = await store.outputs.outputRow(outputId);
        assert.strictEqual((await store.outputs.startDestination(destination.id)).id, outputId);
        const sameAssignment = await store.outputs.outputRow(outputId);
        assert.strictEqual(sameAssignment.worker_id, row.id);
        assert.notStrictEqual(sameAssignment.delivery_epoch, oldRow.delivery_epoch);
        assert.deepStrictEqual(await read(), [], 'the old proof stops at Stop; Start alone cannot restore it');
        progress(first, 100);
        await sleep(40);
        assert.deepStrictEqual(await read(), [], 'old FFmpeg progress stays invalid');
        first.emit('close', 1);
        const next = await at(1); // no coordinator/worker poll between Stop and Start, or before reconnect
        assert.strictEqual(worker.runners().get(outputId), originalRunner, 'automatic reconnect reuses this worker/runner');
        assert.deepStrictEqual(await read(), [], 'reopened FFmpeg without output is not delivery');
        progress(next, 2);
        const secondProof = await proof(firstProof.output_attempt_id, 'the fresh proof after Stop, Start and automatic reconnect');
        // The worker may have read the previous row before awaiting its session while this
        // reconnect already refreshed its epoch. A stale poll must not stop the newer child.
        const rows = store.outputs.forWorker;
        try {
            for (const stale of [oldRow, oldStop]) {
                store.outputs.forWorker = async () => [stale];
                await worker.poll();
                assert.deepEqual(next.signals, []);
            }
        } finally { store.outputs.forWorker = rows; }
        assert.strictEqual(secondProof.worker_generation, firstProof.worker_generation);
        assert.strictEqual(secondProof.destination_id, firstProof.destination_id);
        assert.strictEqual(await store.outputs.delivery.acknowledge(firstAttempt), false);
        assert.strictEqual(await store.outputs.delivery.end(firstAttempt), false);
        assert.strictEqual(await store.outputs.report(outputId, { state: 'stopped' },
            { workerId: row.id, outputEpoch: oldRow.delivery_epoch }), null, 'a delayed worker state write cannot close the new run either');
        first.emit('close', 1);
        progress(first, 200);
        assert.strictEqual((await read())[0].output_attempt_id, secondProof.output_attempt_id);
        assert.strictEqual(processes.length, 2, 'late first callbacks cannot restart the replacement');

        next.emit('close', 1);
        const third = await at(2);
        assert.deepStrictEqual(await read(), [], 'normal reconnect requires proof too');
        progress(third, 3);
        const thirdProof = await proof(secondProof.output_attempt_id);
        assert.strictEqual(thirdProof.worker_generation, row.generation);
    });
});

test('optional begin and acknowledgement writes recover on new progress without restarting the encoder', async () => {
    await withDelivery(async ({ clock, store, outputId, read, proof, start, progress, processes }) => {
        const delivery = store.outputs.delivery;
        const { begin, acknowledge } = delivery;
        let begins = 0;
        let acks = 0;
        let rejectAck = false;
        delivery.begin = async (attempt) => {
            if (++begins === 1) throw new Error('temporary registration outage');
            return begin(attempt);
        };
        delivery.acknowledge = async (attempt) => {
            acks++;
            if (rejectAck) { rejectAck = false; throw new Error('temporary acknowledgement outage'); }
            return acknowledge(attempt);
        };
        const p = await start();
        progress(p, 0);
        assert.deepStrictEqual(await read(), [], 'zero progress cannot attest');
        progress(p, 1);
        await waitFor(() => begins === 1);
        await waitFor(async () => (await store.outputs.getOutput(outputId)).state === 'live');
        assert.deepStrictEqual(await read(), [], 'output remains live without inventing a receipt during write failure');
        await sleep(2100);
        progress(p, 1);
        await sleep(40);
        assert.strictEqual(begins, 1, 'retry needs advancing output');
        progress(p, 2);
        const initial = await proof(null, 'a recovered proof without another FFmpeg start');
        assert.strictEqual(begins, 2);
        assert.strictEqual(acks, 1);

        rejectAck = true;
        clock.advance(1000);
        await sleep(2100);
        progress(p, 3);
        await waitFor(() => acks === 2);
        assert.strictEqual((await read())[0].acknowledged_at, initial.acknowledged_at, 'a failed write cannot advance the proof');
        clock.advance(1000);
        await sleep(2100);
        progress(p, 4);
        const recovered = await waitFor(async () => {
            const current = (await read())[0];
            return current && current.acknowledged_at > initial.acknowledged_at ? current : false;
        });
        assert.strictEqual(recovered.output_attempt_id, initial.output_attempt_id);
        assert.strictEqual(begins, 2, 'registered attempt is reused');
        assert.strictEqual(processes.length, 1, 'proof errors do not restart or stop real output');
    });
});

test('a delayed registration cannot block FFmpeg startup or replace its newer reconnect proof', async () => {
    await withDelivery(async ({ store, read, proof, at, start, progress }) => {
        const delivery = store.outputs.delivery;
        const { begin } = delivery;
        const seen = [];
        let resume;
        const gate = new Promise(resolve => { resume = resolve; });
        delivery.begin = async (attempt) => {
            seen.push(attempt);
            if (seen.length === 1) await gate;
            return begin(attempt);
        };
        try {
            const old = await start();
            progress(old, 1);
            await waitFor(() => seen.length === 1);
            old.emit('close', 1);
            const current = await at(1);
            progress(current, 2);
            await sleep(40);
            assert.deepStrictEqual(await read(), [], 'the unresolved registration does not claim current progress');
            resume();
            const p = await proof(null, 'the new attempt after the previous write is released');
            assert.strictEqual(seen.length, 2);
            assert.strictEqual(p.output_attempt_id, seen[1].attemptId);
            assert.strictEqual(await delivery.acknowledge(seen[0]), false);
            assert.strictEqual(await delivery.end(seen[0]), false);
            assert.strictEqual((await read())[0].output_attempt_id, p.output_attempt_id);
        } finally {
            resume();
        }
    });
});

test('a draining worker hands back an output whose encoder closed after a missed Stop→Start', async () => {
    await withDelivery(async ({ store, worker, row, definition, outputId, proof, at, start, progress, control, newWorker }) => {
        const first = await start();
        progress(first, 1);
        const original = await proof();
        // A second output keeps this generation active, so it neither exits nor releases everything on its way out.
        const other = await store.outputs.createDestination(definition.id, {
            platform: 'kick', channel_ref: 'other', server_url: 'rtmp://127.0.0.1:1/other', stream_key: 'fixture-other',
        });
        const { id: otherId } = await store.outputs.startDestination(other.id);
        await store.outputs.assignPending(row);
        await worker.poll();
        const busy = await at(1);
        await worker.drain('rolling deploy');
        assert.equal(worker.runtime.draining, true);
        const runner = worker.runners().get(outputId);
        await control('stop');
        await control('start'); // no worker poll between them: the Stop→Start is missed
        await worker.poll();
        assert.deepEqual(first.signals, ['SIGTERM']);
        first.emit('close', 0);
        await runner.retiring;
        assert.equal((await store.outputs.outputRow(outputId)).state, 'live', 'the superseded encoder wrote no state');
        await worker.poll();
        const handed = await store.outputs.outputRow(outputId);
        assert.equal(handed.state, 'pending', 'the output is not stranded as live on a worker that runs nothing for it');
        assert.equal(handed.worker_id, null);
        assert.ok(worker.runners().has(otherId));
        assert.deepEqual(busy.signals, [], 'the other output keeps running');
        const next = newWorker();
        const nextRow = await next.start();
        assert.equal(await store.outputs.assignPending(nextRow), 1);
        await next.poll();
        const replacement = await at(2);
        progress(replacement, 2);
        const fresh = await proof(original.output_attempt_id, 'the newest generation proves its own delivery');
        assert.equal(fresh.worker_generation, nextRow.generation);
    });
});

test('a draining worker hands nothing back for an epoch it did not read', async () => {
    await withDelivery(async ({ store, worker, row, outputId, control }) => {
        await store.outputs.assignPending(row);
        const before = await store.outputs.outputRow(outputId);
        assert.equal(await store.outputs.handBack(outputId, { workerId: row.id, outputEpoch: before.delivery_epoch - 1 }), 0);
        assert.equal(await store.outputs.handBack(outputId, { workerId: 'wkr_other', outputEpoch: before.delivery_epoch }), 0);
        assert.equal((await store.outputs.outputRow(outputId)).worker_id, row.id);
        // Nothing runs here, so the drained generation also exits idle and releases its outputs on the way out; a poll
        // that sees the exit begin hands nothing back itself. Land that release after the poll, as on a busy CI runner.
        const { release } = store.outputs;
        let landRelease;
        const late = new Promise((resolve) => { landRelease = resolve; });
        store.outputs.release = async (workerId) => { await late; return release(workerId); };
        try {
            await worker.drain('rolling deploy');
            await worker.poll();
            landRelease();
            await waitFor(() => worker.exitCode !== undefined, { what: 'the idle drained generation to exit' });
        } finally {
            landRelease();
            store.outputs.release = release;
        }
        assert.equal(worker.exitCode, 0);
        const handed = await store.outputs.outputRow(outputId);
        assert.equal(handed.worker_id, null, 'an output this generation never started still goes back');
        assert.equal(handed.state, 'pending');
        await control('stop'); // the cases share one store: leave no pending output for the next worker
        assert.equal((await store.outputs.outputRow(outputId)).state, 'stopped');
    });
});

test('an acknowledgement carries the time the worker saw the progress, not when a delayed registration landed', async () => {
    await withDelivery(async ({ clock, store, worker, outputId, read, start, progress }) => {
        const delivery = store.outputs.delivery;
        const { begin } = delivery;
        let resume;
        const gate = new Promise(resolve => { resume = resolve; });
        let begins = 0;
        delivery.begin = async (attempt) => { begins++; await gate; return begin(attempt); };
        try {
            const p = await start();
            const seenAt = clock.now();
            progress(p, 1);
            await waitFor(() => begins === 1, { what: 'the registration to start' });
            await waitFor(async () => (await store.outputs.getOutput(outputId)).state === 'live', { what: 'the live state' });
            clock.advance(5000); // FFmpeg stalls while the registration waits
            resume();
            await worker.runners().get(outputId).deliveryWrites;
            const [receipt] = await read();
            assert.ok(receipt, 'the registered attempt is acknowledged');
            assert.equal(receipt.acknowledged_at, new Date(seenAt).toISOString());
        } finally {
            resume();
        }
        const t = clock.now();
        const attempt = { outputId, attemptId: (await read())[0].output_attempt_id };
        assert.equal(await delivery.acknowledge({ ...attempt, observedAt: t + 60000 }), true);
        assert.equal((await read())[0].acknowledged_at, new Date(t).toISOString(), 'a future observation is capped at now');
        clock.advance(1);
        assert.equal(await delivery.acknowledge({ ...attempt, observedAt: t - 30000 }), false, 'an observation older than the window is no proof');
        assert.equal((await read())[0].acknowledged_at, new Date(t).toISOString(), 'and never moves a receipt back');
    });
});

test('a failed live state write is retried on advancing progress, so the receipt shows without an encoder restart', async () => {
    await withDelivery(async ({ store, worker, outputId, read, proof, start, progress, processes }) => {
        const report = store.outputs.report;
        let liveWrites = 0;
        store.outputs.report = async (id, change, guard) => {
            if (change.state === 'live' && ++liveWrites === 1) throw new Error('temporary state write outage');
            return report(id, change, guard);
        };
        const p = await start();
        progress(p, 1);
        await waitFor(() => liveWrites === 1, { what: 'the first live state write' });
        const runner = worker.runners().get(outputId);
        await runner.liveWrite;
        await runner.deliveryWrites;
        assert.equal((await store.outputs.getOutput(outputId)).state, 'starting');
        assert.deepEqual(await read(), [], 'no proof while the row does not say live');
        progress(p, 2);
        const shown = await proof(null, 'the receipt after the retried live write');
        assert.equal(shown.output_id, outputId);
        assert.equal(liveWrites, 2);
        assert.equal((await store.outputs.getOutput(outputId)).state, 'live');
        assert.equal(processes.length, 1);
        assert.deepEqual(p.signals, [], 'the encoder keeps running');
    });
});

test.run();
