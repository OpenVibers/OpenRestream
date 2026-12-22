'use strict';
// Live #1622 needs what the worker actually acknowledged, not a configured destination or a viewer count.
// No provider, real encoder, or credential is used. Only the actual app, database, worker polling and fake progress.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createRestreamWorker } = require('../workers/restream-worker');
const { bootApi, request, serviceToken, userToken, manualClock, waitFor, suite, OWNER, OTHER, silent } = require('./helpers');

const test = suite('output-deliveries');
const SLOT = '42';
const KEY = 'fixture-kick-input-only';
const live = serviceToken('live', ['openre.session.read']);
const subject = (who = OWNER) => ({ 'X-OV-Subject': who });

test('mounted Live proof follows the actual progressing worker attempt, owner, session, slot and destination', async () => {
    const clock = manualClock();
    const api = await bootApi({ clock, env: { OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_RESTREAM_POLL_MS: '60000' },
        fetchImpl: async () => { throw new Error('this fixture must not call a provider'); } });
    const { store, config } = api.rt;
    const workers = [];
    const processes = [];
    const createRunnerWorker = async () => {
        const worker = createRestreamWorker({ rt: api.rt, log: silent, exit: () => {}, spawnImpl: (_bin, args) => {
            const proc = new EventEmitter();
            proc.stdout = new PassThrough();
            proc.stderr = new PassThrough();
            proc.kill = () => { queueMicrotask(() => proc.emit('close', 0)); };
            // Retain only a boolean, never the command or its fake ingest credentials.
            const target = args.find(x => typeof x === 'string' && x.startsWith('rtmp://127.0.0.1:1/'));
            proc.fixturePath = target ? new URL(target).pathname.split('/').slice(0, 2).join('/') : null;
            processes.push(proc);
            return proc;
        } });
        workers.push(worker);
        return { worker, row: await worker.start() };
    };
    const isp = await store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await store.workers.ready(isp.id);
    const { definition, key } = await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'],
        external_refs: [{ service: 'live', type: 'managed_stream', id: SLOT }] });
    const destination = await store.outputs.createDestination(definition.id, {
        platform: 'kick', channel_ref: 'Fixture-Kick', server_url: 'rtmp://127.0.0.1:1/first', stream_key: KEY,
    });
    const { session } = await store.sessions.admit({ definition, key, protocol: 'rtmp', worker: isp });
    await store.sessions.transition(session.id, 'live');
    // The real worker compares against wall time for the configured ingest settle period.
    clock.advance(1);
    const base = `/api/v1/sessions/${session.id}/output-deliveries`;
    const read = (opts = { token: live, headers: subject() }, query = `?live_slot_id=${SLOT}`) =>
        request(api.base, 'GET', base + query, opts);
    const empty = async (msg) => {
        const r = await read();
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.deepStrictEqual(r.body, { session_id: session.id, deliveries: [] }, msg);
    };
    const observe = async (old = null) => waitFor(async () => {
        const r = await read();
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const p = r.body.deliveries[0];
        return p && p.output_attempt_id !== old ? p : false;
    }, { what: 'the HTTP proof for this output attempt', timeoutMs: 6500 });
    const progress = (p, frame) => p.stdout.write(`frame=${frame}\nout_time_us=${frame * 1000}\nprogress=continue\n`);
    let active;
    let outputId;
    async function spawn(worker) {
        await store.outputs.assignPending(worker.row);
        const count = processes.length;
        await worker.worker.poll();
        await waitFor(() => processes.length === count + 1, { what: 'fake FFmpeg spawned by the real worker poll' });
        const p = processes.at(-1);
        assert.ok(p.fixturePath);
        return p;
    }
    async function restart(worker) {
        await store.outputs.stopDestination(destination.id);
        await worker.worker.poll();
        await waitFor(async () => (await store.outputs.getOutput(outputId)).state === 'stopped',
            { what: 'the previous fake FFmpeg attempt is stopped' });
        const result = await store.outputs.startDestination(destination.id);
        assert.strictEqual(result.id, outputId, 'same output resource, separate run');
        return spawn(worker);
    }
    try {
        // Fails without this change: the mounted route on main is 404, not an authenticated empty result.
        await empty('a live ingest has no proof before it is sent to a destination');
        for (const [opts, status] of [
            [{}, 401],
            [{ token: userToken({ subjectId: OWNER }), headers: subject() }, 403],
            [{ token: serviceToken('media', ['openre.session.read']), headers: subject() }, 403],
            [{ token: serviceToken('live', ['openre.output.read']), headers: subject() }, 403],
            [{ token: live }, 403],
            [{ token: live, headers: subject(OTHER) }, 404],
        ]) {
            const r = await read(opts);
            assert.strictEqual(r.status, status);
            assert.ok(!r.body.deliveries, 'no receipt for an unauthorized, missing, or wrong owner');
        }
        assert.strictEqual((await read(undefined, '?live_slot_id=43')).status, 404, 'session cannot be read as an adjacent Live slot');
        assert.strictEqual((await read(undefined, '')).status, 400, 'the persisted Live slot must be named');
        active = await createRunnerWorker();
        outputId = (await store.outputs.startDestination(destination.id)).id;
        let proc = await spawn(active);
        assert.strictEqual(proc.fixturePath, '/first', 'first receipt came from the selected destination');
        progress(proc, 0);
        await empty('progress heartbeats with no encoded output cannot attest delivery');
        // Even a legacy state writer (which may mark live on a zero-progress connection) has no proof.
        await store.outputs.report(outputId, { state: 'live', live_at: clock.now() }, { workerId: active.row.id });
        await empty('legacy live state cannot synthesize a worker receipt');
        progress(proc, 1);
        let p = await observe();
        assert.deepStrictEqual(Object.keys(p).sort(), ['acknowledged_at', 'channel_ref', 'destination_generation',
            'destination_id', 'output_attempt_id', 'output_id', 'platform', 'worker_generation']);
        assert.strictEqual(p.output_id, outputId);
        assert.strictEqual(p.destination_id, destination.id);
        assert.strictEqual(p.platform, 'kick');
        assert.strictEqual(p.channel_ref, 'fixture-kick');
        assert.strictEqual(p.worker_generation, active.row.generation);
        assert.ok(Number.isFinite(Date.parse(p.acknowledged_at)));
        assert.ok(!(await read()).text.includes(KEY) && !(await read()).text.includes('rtmp://') && !(await read()).text.includes(active.row.id));
        const own = await request(api.base, 'GET', `/api/v1/sessions/${session.id}/outputs`, { token: userToken() });
        assert.strictEqual(own.status, 200);
        const priorOutput = await store.outputs.getOutput(outputId);
        assert.deepStrictEqual(Object.keys(own.body.outputs[0]).sort(), Object.keys(priorOutput).sort(), 'existing output fields unchanged');
        assert.strictEqual(own.body.outputs[0].id, priorOutput.id);
        assert.ok(!Object.keys(own.body.outputs[0]).some(k => /delivery|attempt_id/.test(k)));
        const oldDest = await request(api.base, 'GET', `/api/v1/streams/${definition.id}/destinations`, { token: userToken() });
        assert.strictEqual(oldDest.status, 200);
        assert.ok(!Object.hasOwn(oldDest.body.destinations[0], 'delivery_generation'), 'legacy destination shape is unchanged');
        assert.ok(!oldDest.text.includes(KEY));
        await store.outputs.updateDestination(destination.id, { name: 'Legitimate rename' });
        assert.strictEqual((await observe()).destination_generation, p.destination_generation, 'renaming is not a delivery edit');
        await store.definitions.rotateKey(definition.id, { grace_seconds: 600, rotated_by: OWNER });
        assert.strictEqual((await observe()).output_attempt_id, p.output_attempt_id, 'graceful ingest key rotation on this session does not re-key its destination');

        const initialAttempt = active.worker.runners().get(outputId).delivery.attempt;
        await store.outputs.updateDestination(destination.id, { channel_ref: 'fixture-new', server_url: 'rtmp://127.0.0.1:1/next' });
        await empty('in-flight old destination is not the edited destination');
        assert.strictEqual(await store.outputs.delivery.acknowledge(initialAttempt), false, 'a late legitimate old callback stays invalid');
        proc = await restart(active);
        assert.strictEqual(proc.fixturePath, '/next', 'new receipt came from the edited actual destination');
        progress(proc, 1);
        let next = await observe(p.output_attempt_id);
        assert.strictEqual(next.channel_ref, 'fixture-new');
        assert.ok(next.destination_generation > p.destination_generation, 'both edits at the same clock still have a newer generation');
        p = next;

        // Legacy control-plane SQL can still run during deployment. Credential-only edits must invalidate the receipt.
        const beforeRekey = active.worker.runners().get(outputId).delivery.attempt;
        const alternative = await store.outputs.createDestination(definition.id, {
            platform: 'kick', channel_ref: 'second', server_url: 'rtmp://127.0.0.1:1/unused', stream_key: 'another-fixture-key',
        });
        const alternativeRow = await store.outputs.destinationRow(alternative.id);
        await api.rt.db.prepare('UPDATE destinations SET stream_key_enc = ? WHERE id = ?').run(alternativeRow.stream_key_enc, destination.id);
        await empty('even a destination key-only edit by old code invalidates the receipt');
        assert.strictEqual(await store.outputs.delivery.acknowledge(beforeRekey), false);
        proc = await restart(active); progress(proc, 1);
        p = await observe(p.output_attempt_id);

        const beforeDisable = active.worker.runners().get(outputId).delivery.attempt;
        await store.outputs.updateDestination(destination.id, { enabled: false });
        await empty('the disabled destination is not delivered');
        await store.outputs.updateDestination(destination.id, { enabled: true });
        await empty('re-enabling does not revive the pre-disable receipt');
        assert.strictEqual(await store.outputs.delivery.acknowledge(beforeDisable), false);
        proc = await restart(active); progress(proc, 1);
        p = await observe(p.output_attempt_id);

        const beforeStop = active.worker.runners().get(outputId).delivery.attempt;
        await store.outputs.stopDestination(destination.id);
        await store.outputs.startDestination(destination.id); // no worker poll between stop and start
        await empty('a stop/start before the worker poll still invalidates the old run');
        assert.strictEqual(await store.outputs.delivery.acknowledge(beforeStop), false);
        proc = await restart(active); progress(proc, 1);
        p = await observe(p.output_attempt_id);

        // Fresh source and worker heartbeats do not prove that FFmpeg is still progressing.
        clock.advance(config.outputs.liveAckTimeoutMs + 1);
        await store.workers.heartbeat(isp.id);
        await store.workers.heartbeat(active.row.id);
        await empty('a silent worker output expires despite healthy worker and source leases');

        const oldRun = active.worker.runners().get(outputId).delivery.attempt;
        const second = await createRunnerWorker();
        await store.outputs.release(active.row.id);
        await empty('release hides the previous generation even before reassignment');
        proc = await spawn(second);
        assert.strictEqual(await store.outputs.delivery.acknowledge(oldRun), false, 'late output from the previous generation cannot restamp the new run');
        await empty('the newly assigned worker must acknowledge real progress');
        proc.stdout.write('frame=0\nout_time_us=3000\nprogress=continue\n'); // audio-only progression
        next = await observe(p.output_attempt_id);
        assert.strictEqual(next.worker_generation, second.row.generation);
        assert.strictEqual(next.destination_id, destination.id);
        assert.strictEqual(next.destination_generation, p.destination_generation);
        clock.advance(config.workers.leaseMs + 1);
        await store.workers.heartbeat(isp.id);
        await empty('a stale restream worker is refused even when the source worker is still fresh');

        await store.workers.heartbeat(second.row.id);
        assert.strictEqual((await observe()).output_attempt_id, next.output_attempt_id, 'the fresh worker still proves this attempt');
        await store.sessions.requestEnd(session.id, OWNER);
        await empty('the ending request closes the receipt before the encoder fully stops');
    } finally {
        for (const worker of workers) worker.close();
        await api.close();
    }
});
test.run();
