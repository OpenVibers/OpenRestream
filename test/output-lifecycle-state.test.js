'use strict';

// Only ordinary state/receipt fixtures. No server, socket, real transport, or process is started.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { OutputRunner } = require('../workers/restream/output-runner');
const { createOutputDeliveries } = require('../server/store/output-deliveries');

const quiet = { log() {}, error() {}, warn() {} };
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const turn = () => new Promise(setImmediate);
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const ok = () => reply(200, { ok: true });
const gone = () => reply(404, { error: 'session_not_found' });
const makeRunner = (opts) => new OutputRunner({
    outputId: 'fixture-output', destinationId: 'fixture-destination', sessionId: 'fixture-session',
    egressBase: 'http://fixture.invalid', store: { outputs: { log: async () => {} } },
    config: { outputs: { restartBaseMs: 200 } }, log: quiet, ...opts,
});

test('cleanup keeps the same handle through refusal, unconfirmed status and timeout, then accepts confirmed close', async () => {
    const replies = [() => reply(503, {}), () => reply(202, { ok: true }),
        () => reply(404, { error: 'not_found' }), () => reply(200, { ok: false }),
        () => { throw new Error('synthetic cleanup timeout'); }, ok];
    const observed = [];
    const runner = makeRunner({ fetchImpl: async (key) => { observed.push(key); return replies.shift()(); } });
    runner.egressHandle = 'original-handle';
    for (let i = 0; i < 5; i++) {
        assert.equal(await runner.cleanupEgress(), false);
        assert.equal(runner.egressHandle, 'original-handle');
    }
    assert.equal(await runner.cleanupEgress(), true);
    assert.equal(runner.egressHandle, null);
    assert.equal(new Set(observed).size, 1, 'every retry addresses the original handle');
    assert.equal(await runner.cleanupEgress(), true, 'no known handle is an idempotent close');
    assert.equal(observed.length, 6);
});

test('authoritative session absence settles its known handle without retry', async () => {
    const runner = makeRunner({ fetchImpl: async () => gone() });
    runner.egressHandle = 'original-handle';
    assert.equal(await runner.cleanupEgress(), true);
    assert.equal(runner.egressHandle, null);
});

for (const setupFirst of [true, false]) {
    test(`retirement waits for setup, encoder close, old proof and positive cleanup (setup first=${setupFirst})`, async () => {
        const setup = deferred(), encoder = deferred(), receipt = deferred(), retry = deferred();
        let deletes = 0, released = false;
        const runner = makeRunner({ fetchImpl: async () => ++deletes === 1 ? reply(503, {}) : gone() });
        runner.waitForCleanupRetry = () => retry.promise;
        runner.egressHandle = 'original-handle';
        runner.starting = setup.promise;
        runner.deliveryWrites = receipt.promise;
        const retired = runner.retire(encoder.promise, () => { released = true; });
        const [first, second] = setupFirst ? [setup, encoder] : [encoder, setup];
        first.resolve(); await turn();
        assert.deepEqual([deletes, released, runner.retiring === retired], [0, false, true]);
        second.resolve(); await turn();
        assert.deepEqual([deletes, released], [0, false], 'old proof writes settle before removing ownership');
        receipt.resolve(); await turn();
        assert.deepEqual([deletes, released, runner.retiring === retired], [1, false, true]);
        assert.equal(runner.egressHandle, 'original-handle');
        retry.resolve(); await retired;
        assert.deepEqual([deletes, released, runner.retiring, runner.egressHandle], [2, true, null, null]);
    });
}

test('a clean exit does not report a terminal output while cleanup remains uncertain', async () => {
    const retry = deferred();
    const reports = [];
    let calls = 0;
    const runner = makeRunner({ fetchImpl: async () => ++calls === 1 ? reply(503, {}) : ok() });
    runner.waitForCleanupRetry = () => retry.promise;
    runner.egressHandle = 'original-handle';
    runner.report = async (change) => { reports.push(change.state); };
    runner.onExit(0, '');
    const retired = runner.retiring;
    await turn();
    assert.deepEqual(reports, []);
    retry.resolve(); await retired;
    assert.deepEqual(reports, ['stopped']);
});

test('a late ready result during drain cannot create a runner', async () => {
    const lookup = deferred(), waiting = deferred();
    let created = 0, handed = 0;
    const row = { id: 'out', session_id: 'ses', destination_id: 'dest', delivery_epoch: 1, desired: 'run' };
    const runtime = { me: { id: 'worker', generation: 'gen' }, draining: false, exitWhenIdle() {} };
    const workerFile = path.join(__dirname, '..', 'workers', 'restream-worker.js');
    const module = { exports: {} };
    const localRequire = (specifier) => {
        if (specifier === './runtime') return { createWorkerRuntime: () => runtime };
        if (specifier === './restream/output-runner') return { OutputRunner: class { constructor() { created++; } async start() {} } };
        if (specifier === './restream/shape-encodes') return require('../workers/restream/shape-encodes');
        if (specifier === './restream/captions-feed') return require('../workers/restream/captions-feed');
        if (specifier === 'path') return path;
        throw new Error('unexpected module: ' + specifier);
    };
    vm.runInNewContext(fs.readFileSync(workerFile, 'utf8'), { module, require: localRequire, Date, setTimeout, clearTimeout });
    const worker = module.exports.createRestreamWorker({ rt: {
        config: { outputs: { startDelayMs: 0 } },
        store: { outputs: { forWorker: async () => [row], handBack: async () => { handed++; } },
            sessions: { get: async () => ({ id: 'ses', state: 'live', protocol: 'rtmp' }),
                playback: () => { waiting.resolve(); return lookup.promise; } } },
    }, log: quiet });
    const poll = worker.poll();
    await waiting.promise;
    runtime.draining = true;
    lookup.resolve({ flv: { internal_url: 'local fixture source' } });
    await poll;
    assert.deepEqual([created, handed, worker.runners().size], [0, 1, 0]);
});

test('drain during asynchronous runner preparation never reaches spawn', async () => {
    const selected = deferred(), reading = deferred();
    let draining = false, spawns = 0;
    const runner = makeRunner({
        mayStart: () => !draining,
        store: { outputs: {
            destinationForWorker() { reading.resolve(); return selected.promise; },
            log: async () => {},
        } },
        lookup: async () => [{ address: '203.0.113.7', family: 4 }],
        spawnImpl: () => {
            spawns++;
            const child = new EventEmitter();
            child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
            return child;
        },
    });
    runner.timer = () => {};
    const start = runner.start();
    await reading.promise; draining = true;
    selected.resolve({ enabled: true, server_url: 'rtmp://fixture.invalid/demo', stream_key: 'synthetic' });
    await start;
    await runner.retiring;
    assert.deepEqual([spawns, runner.stopped], [0, true]);
});

test('duplicate progress cannot restamp a frame first observed during a pending write', async () => {
    const begin = deferred();
    const notes = [];
    const process = new EventEmitter();
    process.stdout = new EventEmitter(); process.stderr = new EventEmitter();
    const push = (n) => process.stdout.emit('data', Buffer.from(`frame=${n}\nprogress=continue\n`));
    let seenAt = 1000;
    const runner = makeRunner({
        source: 'rtmp', inputUrl: 'fixture-source', spawnImpl: () => process,
        workerId: 'worker', workerGeneration: 'gen', outputEpoch: 2, clock: { now: () => seenAt },
        store: { outputs: { log: async () => {}, report: async () => ({}), clearDestinationCooldown: async () => {},
            delivery: { begin: () => begin.promise, acknowledge: async (meta) => { notes.push(meta.observedAt); } } } },
    });
    runner.timer = () => {};
    runner.prepareDelivery({ delivery_generation: 1, platform: 'custom' });
    runner.spawn('rtmp://fixture.invalid/local');
    push(1);
    await turn();
    seenAt = 1100;
    push(2);
    begin.resolve(true);
    await runner.deliveryWrites;
    assert.deepEqual(notes, [1000]);
    runner.delivery.lastAt = null; // the write throttle no longer applies
    seenAt = 5500;
    push(2);
    await runner.deliveryWrites;
    assert.deepEqual(notes, [1000]);
    push(3);
    await runner.deliveryWrites;
    assert.deepEqual(notes, [1000, 5500]);
});

test('receipt write requires the observed timestamp; it never substitutes arrival time', async () => {
    const writes = [];
    const delivery = createOutputDeliveries({ db: { prepare: () => ({ run: async (meta) => { writes.push(meta); return { changes: 1 }; } }) },
        clock: { now: () => 5000 }, config: { workers: { leaseMs: 1000 }, outputs: { liveAckTimeoutMs: 1000 } } });
    const attempt = { outputId: 'fixture-out', attemptId: 'fixture-attempt' };
    for (const observedAt of [undefined, null, Infinity, 5000.25, -1]) {
        assert.equal(await delivery.acknowledge({ ...attempt, observedAt }), false);
    }
    assert.deepEqual(writes, []);
    assert.equal(await delivery.acknowledge({ ...attempt, observedAt: 4500 }), true);
    assert.equal(writes[0].observedAt, 4500);
});

for (const confirmed of [true, false]) {
    test(`planned drain keeps assignment and idle accounting until retirement settles (confirmed=${confirmed})`, async () => {
        const settlement = deferred();
        let hooks, released = 0;
        const runtime = { me: { id: 'worker', generation: 'gen' }, draining: true };
        const workerFile = path.join(__dirname, '..', 'workers', 'restream-worker.js');
        const module = { exports: {} };
        const localRequire = (name) => {
            if (name === './runtime') return { createWorkerRuntime: (config) => { hooks = config.hooks; return runtime; } };
            if (name === './restream/output-runner') return { OutputRunner };
            if (name === './restream/shape-encodes') return require('../workers/restream/shape-encodes');
            if (name === './restream/captions-feed') return require('../workers/restream/captions-feed');
            if (name === 'path') return path;
            throw new Error('unexpected module: ' + name);
        };
        vm.runInNewContext(fs.readFileSync(workerFile, 'utf8'), { module, require: localRequire, Date, setTimeout, clearTimeout });
        const worker = module.exports.createRestreamWorker({
            rt: { config: { outputs: {} }, store: { outputs: { release: async () => ++released } } }, log: quiet,
        });
        const retiring = { stopped: true, proc: null, stop() {}, retiring: settlement.promise.then(() => {
            if (!confirmed) throw new Error('synthetic retirement still unconfirmed');
            retiring.retiring = null;
        }) };
        worker.runners().set('output', retiring);
        const handover = hooks.onDrainDeadline();
        await turn();
        assert.equal(released, 0);
        assert.equal(hooks.activeCount(), 1, 'the pending output keeps the draining worker active');
        if (confirmed) {
            settlement.resolve();
            await handover;
            assert.deepEqual([released, hooks.activeCount()], [1, 0]);
        } else {
            const check = assert.rejects(handover, /retirement still unconfirmed/);
            settlement.resolve();
            await check;
            assert.deepEqual([released, hooks.activeCount()], [0, 1], 'unexpected failure is not a release');
        }
    });
}
