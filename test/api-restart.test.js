'use strict';
// ADR-009 acceptance: "Deploying the OpenRestream API does not end worker-owned transports."
// The API runs as its own process; a fake worker process owns a live session. The API is stopped
// (SIGTERM, as systemd does on a deploy), the session stays live and its lease keeps being renewed
// by the worker; a new API process starts and serves the same live session.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { tmpDir, testEnv, child, waitFor, request, userToken, apiChild, sleep, suite, OWNER, multiProcess } = require('./helpers');
const { load } = require('../server/config');
const { openRuntime } = require('../server/store');

const t = suite('api-restart');

// apiChild() itself, one API process on its own database (PGlite as well as PostgreSQL).
t('inherited-host: an API started where HOST=::ffff:127.0.0.1 is set still comes up on 127.0.0.1 and answers ready', async () => {
    const before = process.env.HOST;
    process.env.HOST = '::ffff:127.0.0.1';
    let started;
    try {
        started = await apiChild(await testEnv(tmpDir()));
    } finally {
        if (before === undefined) delete process.env.HOST; else process.env.HOST = before;
    }
    try {
        assert.match(started.base, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.match(started.proc.output, /listening on http:\/\/127\.0\.0\.1:\d+ /);
        assert.strictEqual((await request(started.base, 'GET', '/api/ready')).status, 200);
    } finally {
        started.proc.kill('SIGTERM');
        await started.proc.exited;
    }
});

// Relative to the child's cwd (ROOT, see child()), never an absolute path: Node splits NODE_OPTIONS at spaces, so
// `--require /home/x/openre work/test/...` would look for the module "/home/x/openre" and exit 1 (MODULE_NOT_FOUND).
const DIE_BY_SIGNAL = '--require ./test/fixtures/die-by-signal.js';

t('signal-in-spaced-checkout: the die-by-signal preload still loads when the checkout path has a space', async () => {
    const spaced = path.join(tmpDir(), 'openre5242 work');
    fs.mkdirSync(path.join(spaced, 'test', 'fixtures'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'die-by-signal.js'), path.join(spaced, 'test', 'fixtures', 'die-by-signal.js'));
    const run = (nodeOptions) => new Promise((resolve) => {
        const p = spawn(process.execPath, ['-e', ''], { cwd: spaced, env: { ...process.env, NODE_OPTIONS: nodeOptions }, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        p.stderr.on('data', (c) => { err += c; });
        p.on('exit', (code, signal) => resolve({ code, signal, err }));
    });
    // The absolute form this test used before: split at the space, the preload is never found.
    const absolute = await run(`--require ${path.join(spaced, 'test', 'fixtures', 'die-by-signal.js')}`);
    assert.strictEqual(absolute.code, 1, absolute.err);
    assert.match(absolute.err, /MODULE_NOT_FOUND/);
    const relative = await run(DIE_BY_SIGNAL);
    assert.deepStrictEqual({ code: relative.code, signal: relative.signal }, { code: null, signal: 'SIGKILL' }, relative.err);
});

t('an API killed by a signal before it listens fails apiChild at once, not at the listen timeout', async () => {
    const env = { ...await testEnv(tmpDir()), NODE_OPTIONS: DIE_BY_SIGNAL };
    const t0 = Date.now();
    await assert.rejects(apiChild(env), /openre-api exited SIGKILL before it listened/);
    assert.ok(Date.now() - t0 < 15000, `gave up after ${Date.now() - t0} ms`);
});

if (!multiProcess()) {
    console.log('api-restart: the restart tests need PostgreSQL (OpenRestream processes sharing one database): npm run test:pg');
    t.run();
    return;
}
const dir = tmpDir();
let env;
let api;
let fake;
let sessionId;
let workerId;
const token = userToken({ subjectId: OWNER });

t('setup: API process + fake worker process holding a live session', async () => {
    env = await testEnv(dir, { OPENRE_WORKER_HEARTBEAT_MS: '200', OPENRE_WORKER_LEASE_MS: '1500' });
    const rt = await openRuntime({ config: load(env), log: { log() {}, warn() {}, error() {} } });
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Restart test' });
    rt.db.close();
    api = await apiChild(env);
    fake = child(path.join('test', 'fixtures', 'fake-worker.js'), { ...env, FAKE_STREAM_ID: definition.id });
    await waitFor(() => /SESSION (ses_\S+) WORKER (wrk_\S+)/.test(fake.output), { what: 'fake worker session' });
    [, sessionId, workerId] = /SESSION (ses_\S+) WORKER (wrk_\S+)/.exec(fake.output);
    const r = await request(api.base, 'GET', `/api/v1/sessions/${sessionId}`, { token });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.session.state, 'live');
});

t('stopping the API (SIGTERM) leaves the worker process and its session alone', async () => {
    const rt = await openRuntime({ config: load(env), log: { log() {}, warn() {}, error() {} } });
    const leaseBefore = (await rt.store.sessions.get(sessionId)).lease_expires_at;
    api.proc.kill('SIGTERM');
    const exit = await api.proc.exited;
    assert.strictEqual(exit.code, 0, 'the API exits cleanly');
    // Longer than a lease: if anything depended on the API, the session would now be failing.
    await sleep(2500);
    assert.strictEqual(fake.exitCode, null, 'fake worker still running');
    const s = await rt.store.sessions.get(sessionId);
    assert.strictEqual(s.state, 'live');
    assert.ok(s.lease_expires_at > leaseBefore, 'the worker kept renewing its lease while the API was down');
    assert.strictEqual((await rt.store.workers.get(workerId)).state, 'ready');
    rt.db.close();
});

t('a new API process serves the same live session', async () => {
    api = await apiChild(env);
    const r = await request(api.base, 'GET', `/api/v1/sessions/${sessionId}`, { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.session.state, 'live');
    assert.strictEqual(r.body.session.worker.id, workerId);
    assert.deepStrictEqual(r.body.session.transitions.map(x => x.to_state), ['starting', 'live'], 'no transition happened across the restart');
});

t('teardown', async () => {
    api.proc.kill('SIGTERM');
    fake.kill('SIGKILL');
    await Promise.all([api.proc.exited, fake.exited]);
});

t.run();
