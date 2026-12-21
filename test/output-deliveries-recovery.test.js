'use strict';
// Mounted API, the real output/delivery stores and a real restream worker; only FFmpeg's synthetic output is stubbed.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRestreamWorker } = require('../workers/restream-worker');
const { OutputRunner } = require('../workers/restream/output-runner');
const { bootApi, request, serviceToken, manualClock, waitFor, sleep, suite, tmpDir, OWNER, silent } = require('./helpers');

const test = suite('output-deliveries-recovery');
// Each case uses its own stream/session/worker, but shares one migrated store to keep PGlite memory bounded.
const dir = tmpDir();
let nextSlot = 40;

async function withDelivery(fn) {
    const clock = manualClock();
    const slot = String(++nextSlot);
    const api = await bootApi({
        dir, clock,
        env: { OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_RESTREAM_POLL_MS: '60000', OPENRE_RESTART_BASE_MS: '200' },
        fetchImpl: async () => { throw new Error('fixture must not call a provider'); },
    });
    const { store } = api.rt;
    const processes = [];
    const worker = createRestreamWorker({
        rt: api.rt, log: silent, exit: () => {},
        spawnImpl: () => {
            const p = new EventEmitter();
            p.stdout = new PassThrough();
            p.stderr = new PassThrough();
            p.signals = [];
            p.kill = (signal) => { p.signals.push(signal); };
            processes.push(p);
            return p;
        },
    });
    try {
        const row = await worker.start();
        const ingest = await store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361 } });
        await store.workers.ready(ingest.id);
        const { definition, key } = await store.definitions.create({
            owner_subject: OWNER, protocols: ['rtmp'],
            external_refs: [{ service: 'live', type: 'managed_stream', id: slot }],
        });
        const destination = await store.outputs.createDestination(definition.id, {
            platform: 'kick', channel_ref: 'fixture', server_url: 'rtmp://127.0.0.1:1/test', stream_key: 'fixture-local',
        });
        const { session } = await store.sessions.admit({ definition, key, protocol: 'rtmp', worker: ingest });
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
        await fn({ clock, store, worker, row, destination, outputId, read, proof, at, start, progress, processes, control });
    } finally {
        worker.close();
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
            if (method === 'DELETE') { deletes.push(url); return { ok: true }; }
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

test.run();
