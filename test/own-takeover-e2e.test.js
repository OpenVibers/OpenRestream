'use strict';
// The takeover, end to end with real senders: a person's two own machines (test/fixtures/own-sender.js, each a real
// process sending with ffmpeg -c copy), our restream worker and the coordinator, a platform that is ffmpeg -listen.
// The machine that sends is killed with its ffmpeg, the other a quarter of a lease later (production 2027-01-01: 4 s of
// 15 s); we measure how long nothing reaches the platform. Every time is a quarter of production's (beat 0.5 s,
// lease 3.75 s, takeover wait 2.5 s), so the gap here is about a quarter of the one a person sees.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { serviceAuth } = require('openvibe-contracts');
const { bootApi, request, userToken, freePort, waitFor, sleep, suite, silent, hasFfmpeg, privateKey, ISSUER, OWNER, ROOT } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { createRestreamWorker } = require('../workers/restream-worker');

if (!hasFfmpeg()) {
    console.log('own-takeover-e2e: skipped (no ffmpeg on PATH)');
    process.exit(0);
}
const t = suite('own-takeover-e2e');

function linkToken(link) {
    const now = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({ iss: ISSUER, sub: `link:${link}`, actor_type: 'link', aud: ['openvibe.openre'], cap: ['openre.output.write'], ns: [],
        iat: now, exp: now + 600, jti: `tok_${crypto.randomBytes(8).toString('hex')}`, on_behalf_of: OWNER }, privateKey);
}

/** The ingest worker's internal HTTP-FLV: a small live test picture for each pull. */
async function flvSource() {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'video/x-flv' });
        const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-f', 'flv', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
        p.stdout.pipe(res);
        res.on('close', () => p.kill('SIGKILL'));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The platform: one publisher at a time (ffmpeg -listen), listening again when one goes; when media came from each. */
function platform(port) {
    const came = [];
    let proc = null;
    let closing = false;
    const listen = () => {
        if (closing) return;
        let seen = false;
        let buf = '';
        proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostats', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/app/sinkkey`,
            '-progress', 'pipe:1', '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
        proc.stdout.on('data', (d) => {
            buf += d;
            for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
                const m = /^out_time_us=(\d+)/.exec(buf.slice(0, i));
                if (m && Number(m[1]) > 0 && !seen) { seen = true; came.push(Date.now()); }
            }
        });
        proc.on('exit', listen);
    };
    listen();
    return { came, close() { closing = true; if (proc) proc.kill('SIGKILL'); } };
}

/** An own machine as a process group of its own: killing the group takes its ffmpeg too, as a machine that goes away. */
function machine(base, link, name) {
    const p = spawn(process.execPath, [path.join(ROOT, 'test/fixtures/own-sender.js')], { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, OWN_BASE: base, OWN_TOKEN: linkToken(link), OWN_NAME: name } });
    p.output = '';
    p.stdout.on('data', (c) => { p.output += c; });
    p.stderr.on('data', (c) => { p.output += c; });
    return { p, cut: () => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } } };
}

t('the sending machine is killed: the place is back on the platform from our server within the lease and a moment', async () => {
    const lease = 3750;
    const wait = 2500;
    const src = await flvSource();
    const sinkPort = await freePort();
    const place = platform(sinkPort);
    const api = await bootApi({ env: {
        OPENRE_OWN_MACHINES: '1', OPENRE_WORKER_HEARTBEAT_MS: '500', OPENRE_WORKER_LEASE_MS: String(lease), OPENRE_OWN_TAKEOVER_MS: String(wait),
        OPENRE_COORDINATOR_INTERVAL_MS: '250', OPENRE_RESTREAM_POLL_MS: '250', OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_RESTART_BASE_MS: '200',
        OPENRE_RECORDING: 'off', OPENRE_THUMBNAILS: 'off',
    } });
    const { rt } = api;
    const machines = [];
    let beat = null;
    let restream = null;
    let coordinator = null;
    try {
        const me = userToken();
        const id = (await request(api.base, 'POST', '/api/v1/streams', { token: me, body: { title: 'Mine', show_on_live: false } })).body.stream.id;
        await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { where: 'own' } });
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/streams/${id}/destinations`, { token: me,
            body: { platform: 'custom', name: 'Platform', server_url: `rtmp://127.0.0.1:${sinkPort}/app`, stream_key: 'sinkkey' } })).status, 201);
        const ingest = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: src.port } });
        await rt.store.workers.ready(ingest.id);
        beat = setInterval(() => rt.store.workers.heartbeat(ingest.id).catch(() => {}), 500);
        const admitted = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(id), key: null, protocol: 'rtmp', worker: await rt.store.workers.get(ingest.id) });
        await rt.store.sessions.transition(admitted.session.id, 'live');
        restream = createRestreamWorker({ rt, log: silent, exit: () => {} });
        await restream.start();
        coordinator = createCoordinator({ rt, media: null, log: silent });
        coordinator.start();

        const a = machine(api.base, 'lnk_01J0000000000000000000000A', 'Home PC');
        machines.push(a);
        await waitFor(() => /sending /.test(a.p.output) && place.came.length === 1, { what: 'the first machine on the platform', timeoutMs: 40000 });
        const b = machine(api.base, 'lnk_01J0000000000000000000000B', 'Laptop');
        machines.push(b);
        await waitFor(() => /ready /.test(b.p.output), { what: 'the second machine signed in', timeoutMs: 10000 });
        await sleep(1000);

        const cut = Date.now();
        a.cut();
        await sleep(lease / 4);
        b.cut();
        await waitFor(() => place.came.length === 2, { what: 'the place back on the platform', timeoutMs: 40000 });
        const gap = place.came[1] - cut;
        const [o] = await rt.store.outputs.outputsOfSession(admitted.session.id);
        const taken = Number((await rt.store.outputs.outputRow(o.id)).taken_at) - cut;
        // The rest of the gap is our worker's ffmpeg pulling the feed and reaching the platform (a second or two here).
        console.log(`  own-takeover-e2e: our server took the place ${taken} ms after the cut, nothing on the platform for ${gap} ms `
            + `(lease ${lease} ms, takeover wait ${wait} ms; x4 for production)`);
        assert.strictEqual(o.runs_on, 'server');
        assert.ok(o.taken_over);
        assert.doesNotMatch(b.p.output, /sending /, 'never given to the second machine');
        // Before, the place waited for the first machine's lease, then the second machine's (it beat once more, about a
        // quarter of a lease later), then the takeover wait: at least 6.7 s here. Now the first lease and a tick.
        assert.ok(taken < lease + wait, `taken ${taken} ms after the cut: it waits neither for the second machine nor for the takeover wait`);
    } finally {
        for (const m of machines) m.cut();
        clearInterval(beat);
        if (coordinator) await coordinator.stop();
        if (restream) restream.close();
        place.close();
        src.close();
        await api.close();
    }
});

t.run();
