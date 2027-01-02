'use strict';
// Anything in, step 1 (server/sources.js, server/api/sources.js, workers/pull-sessions.js): a stream takes its picture
// from an HTTP-FLV address OpenRestream pulls itself. Every address is somebody's choice: only public addresses (by
// numbers, by name when saved, by name again when the socket connects), never a redirect, a wall-clock limit on the
// connect, and a login never in an answer, a log, an error or ffmpeg's command line. Local fakes behind the test-only
// allowance (config.sources.egress); the last test pulls a real ffmpeg stream and is taken over by a real RTMP publish.
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');
const { isPublicAddress } = require('openvibe-shared/egress');
const { createPullSessions, pullArgs } = require('../workers/pull-sessions');
const { flvTag, flvParser } = require('../workers/hold-relay');
const { runtime, bootApi, request, userToken, suite, silent, hasFfmpeg, freePort, waitFor, publish, outboxEnvelopes, OWNER, OTHER } = require('./helpers');

const t = suite('sources');
const FLV_HEAD = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]);
const PUBLIC_IP = '93.184.215.14';
/** A resolver for the tests: each name → the address given, no network. */
const resolver = (names) => (host, opts, cb) => (names[host] ? cb(null, [{ address: names[host], family: 4 }]) : cb(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })));
/** The test-only allowance: loopback (the fakes) counts as public, everything else as the real rule says. */
const LOOPBACK_OK = (ip) => ip === '127.0.0.1' || isPublicAddress(ip);

/** An HTTP-FLV fake: H.264 (or `codec`) + AAC headers and a keyframe, then it keeps the connection open. */
function fakeFlv({ codec = 7, sound = true, answer } = {}) {
    const seen = [];
    const open = new Set();
    const server = http.createServer((req, res) => {
        seen.push({ url: req.url, auth: req.headers.authorization || null });
        if (answer) return answer(req, res);
        res.writeHead(200, { 'Content-Type': 'video/x-flv' });
        res.write(sound ? FLV_HEAD : Buffer.concat([FLV_HEAD.subarray(0, 4), Buffer.from([0x01]), FLV_HEAD.subarray(5)])); // flags: video only
        res.write(flvTag(9, 0, Buffer.from([0x10 | codec, 0, 0, 0, 0])));
        if (sound) res.write(flvTag(8, 0, Buffer.from([0xaf, 0, 0x12, 0x10])));
        res.write(flvTag(9, 40, Buffer.from([0x10 | codec, 1, 0, 0, 0, 1, 2, 3])));
        open.add(res);
        req.on('close', () => open.delete(res));
    });
    return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, seen, open, port: server.address().port,
        close: () => { for (const r of open) r.destroy(); server.close(); } })));
}

/** A spawn that runs nothing: each process keeps its arguments and what came on its stdin. */
function fakeSpawn() {
    const made = [];
    const impl = (cmd, args) => {
        const p = new EventEmitter();
        p.args = args;
        p.stdin = new PassThrough();
        p.got = [];
        p.stdin.on('data', (c) => p.got.push(c));
        p.stdout = new PassThrough();
        p.stderr = new PassThrough();
        p.kill = () => { p.killed = true; p.emit('close', null); };
        made.push(p);
        return p;
    };
    return { made, impl };
}

async function setup(env = {}) {
    const rt = await runtime({ env: { OPENRE_SOURCES: 'on', ...env } });
    const { definition: d, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden camera' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    return { rt, d, key, fakeRuntime: { me: await rt.store.workers.get(w.id), draining: false } };
}
const pulls = (s, spawnImpl, log = silent) => createPullSessions({ rt: s.rt, runtime: s.fakeRuntime, log, spawnImpl, rawUrlOf: (id) => `http://127.0.0.1:1/raw/live/${id}.flv` });
const open = async (rt, id) => (await rt.store.sessions.openFor(id))[0] || null;
const logs = () => { const lines = []; const put = (...a) => lines.push(a.join(' ')); return { lines, log: { log: put, warn: put, error: put } }; };

t('off by default: the API answers openre.sources_off and no worker pulls anything', async () => {
    const api = await bootApi();
    try {
        const d = (await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'x' })).definition;
        const r = await request(api.base, 'GET', `/api/v1/streams/${d.id}/sources`, { token: userToken() });
        assert.deepStrictEqual([r.status, r.body.code], [503, 'openre.sources_off']);
    } finally { await api.close(); }
    const s = await setup({ OPENRE_SOURCES: '' });
    const f = fakeSpawn();
    await s.rt.db.prepare(`INSERT INTO stream_sources (id, definition_id, kind, name, url_enc, url_shown, auto, created_at, updated_at)
        VALUES ('src_x', ?, 'http_flv', 'x', 'x', 'x', 'when_nobody_is_live', 0, 0)`).run(s.d.id);
    await pulls(s, f.impl).tick();
    assert.strictEqual(f.made.length, 0);
});

t('the API: a login and a query are sealed, never answered; private, internal and other kinds are refused; at most N a person', async () => {
    const api = await bootApi({ env: { OPENRE_SOURCES: 'on', OPENRE_SOURCES_MAX: '2' } });
    api.config.sources.egress.lookup = resolver({ 'cam.example.com': PUBLIC_IP, 'inside.example.com': '192.168.1.20', 'meta.example.com': '169.254.169.254' });
    try {
        const token = userToken();
        const d = (await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden' })).definition;
        const base = `/api/v1/streams/${d.id}/sources`;
        const add = await request(api.base, 'POST', base, { token, body: { kind: 'http_flv', url: 'https://anna:s3cretpass@cam.example.com:8443/live/garden.flv?token=tok123', name: 'Garden' } });
        assert.strictEqual(add.status, 201, add.text);
        assert.deepStrictEqual([add.body.source.url, add.body.source.has_login, add.body.source.auto, add.body.source.started],
            ['https://cam.example.com:8443/live/garden.flv?…', true, 'manual', false]);
        assert.ok(!/s3cretpass|tok123|anna/.test(add.text), 'no login or token in the answer');
        const row = await api.rt.db.prepare('SELECT * FROM stream_sources').get();
        assert.ok(!/s3cretpass|tok123/.test(JSON.stringify(row)), 'sealed in the database');
        assert.strictEqual(api.rt.store.sources.urlOf(row).password, 's3cretpass', 'and opened only for the puller');

        for (const url of ['http://127.0.0.1/x.flv', 'http://10.0.0.5/x.flv', 'http://169.254.169.254/latest', 'http://[::1]/x.flv', 'http://[::ffff:192.168.0.1]/x',
            'http://camera.local/x.flv', 'http://localhost:8080/x.flv', 'http://inside.example.com/x.flv', 'http://meta.example.com/x.flv']) {
            const r = await request(api.base, 'POST', base, { token, body: { kind: 'http_flv', url } });
            assert.deepStrictEqual([r.status, r.body.code], [400, 'openre.invalid_source'], url);
            assert.match(r.body.detail, /not on the public internet/, url);
        }
        for (const [body, why] of [[{ kind: 'http_flv', url: 'file:///etc/passwd' }, /starts with http/], [{ kind: 'http_flv', url: 'rtmp://cam.example.com/live' }, /starts with http/],
            [{ kind: 'rtsp', url: 'rtsp://cam.example.com/' }, /kind is one of http_flv/], [{ kind: 'http_flv', url: 'http://nowhere.example.com/x.flv' }, /could not be found/],
            [{ kind: 'http_flv', url: 'https://cam.example.com/x.flv', auto: 'always' }, /auto is manual or when_nobody_is_live/]]) {
            const r = await request(api.base, 'POST', base, { token, body });
            assert.strictEqual(r.status, 400, JSON.stringify(body));
            assert.match(r.body.detail, why);
        }
        const id = add.body.source.id;
        const moved = await request(api.base, 'PATCH', `${base}/${id}`, { token, body: { url: 'http://inside.example.com/x.flv' } });
        assert.strictEqual(moved.status, 400, 'a change is checked the same');
        const started = await request(api.base, 'POST', `${base}/${id}/start`, { token });
        assert.deepStrictEqual([started.status, started.body.source.started], [202, true]);
        assert.strictEqual((await request(api.base, 'GET', base, { token: userToken({ subjectId: OTHER }) })).status, 404, 'another person\'s stream');
        assert.strictEqual((await request(api.base, 'POST', base, { token, body: { kind: 'http_flv', url: 'http://cam.example.com/2.flv', auto: 'when_nobody_is_live' } })).status, 201);
        const third = await request(api.base, 'POST', base, { token, body: { kind: 'http_flv', url: 'http://cam.example.com/3.flv' } });
        assert.deepStrictEqual([third.status, third.body.code], [409, 'openre.too_many_sources']);
        assert.strictEqual((await request(api.base, 'POST', `${base}/${id}/stop`, { token })).body.source.started, false);
        assert.strictEqual((await request(api.base, 'DELETE', `${base}/${id}`, { token })).status, 204);
        assert.strictEqual((await request(api.base, 'GET', base, { token })).body.sources.length, 1);
    } finally { await api.close(); }
});

t('at the connect: a name that now resolves to loopback, a redirect, and a silent address are each let go, and nothing inside is reached', async () => {
    const inside = await fakeFlv();
    const mover = await fakeFlv({ answer: (req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${inside.port}/x.flv` }); res.end(); } });
    const silentOne = await fakeFlv({ answer: () => {} });
    const s = await setup({ OPENRE_SOURCES_CONNECT_MS: '1000' });
    const f = fakeSpawn();
    const add = (url) => s.rt.store.sources.add(s.d, { kind: 'http_flv', url });
    const errorOf = async (src) => (await s.rt.store.sources.get(src.id)).error;
    try {
        // Saved while the name was public; at the connect it says loopback (DNS rebinding): the socket is never opened.
        s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': PUBLIC_IP });
        const rebound = await add(`http://cam.example.com:${inside.port}/x.flv`);
        await s.rt.store.sources.want(rebound.id, true);
        s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': '127.0.0.1' });
        await pulls(s, f.impl).tick();
        assert.match(await errorOf(rebound), /not on the public internet/);
        assert.strictEqual(inside.seen.length, 0, 'nothing reached the address inside');

        // The fakes are on loopback: from here the test-only allowance lets the socket reach them.
        s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
        await s.rt.store.sources.remove(rebound.id);
        const moved = await add(`http://127.0.0.1:${mover.port}/x.flv`);
        await s.rt.store.sources.want(moved.id, true);
        await pulls(s, f.impl).tick();
        assert.match(await errorOf(moved), /move to another address, and OpenRestream does not follow it/);
        assert.deepStrictEqual([mover.seen.length, inside.seen.length], [1, 0], 'the redirect is never followed');

        await s.rt.store.sources.remove(moved.id);
        const quiet = await add(`http://127.0.0.1:${silentOne.port}/x.flv`);
        await s.rt.store.sources.want(quiet.id, true);
        const at = Date.now();
        await pulls(s, f.impl).tick();
        assert.ok(Date.now() - at < 2500, `let go after ${Date.now() - at} ms`);
        assert.match(await errorOf(quiet), /No picture came from the address within 1 s/);
        assert.strictEqual(f.made.length, 0, 'no ffmpeg for any of them');
        assert.strictEqual(await open(s.rt, s.d.id), null, 'and no session');
    } finally { inside.close(); mover.close(); silentOne.close(); }
});

t('a pull is an ordinary session (source pull): the login goes as a header only, ffmpeg reads stdin, and stop ends it', async () => {
    const cam = await fakeFlv();
    const s = await setup();
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    const f = fakeSpawn();
    const l = logs();
    try {
        await s.rt.store.outputs.createDestination(s.d.id, { platform: 'youtube', name: '', server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'fake_youtube_1234', enabled: true, auto_start: true });
        const src = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://anna:s3cretpass@127.0.0.1:${cam.port}/live/garden.flv` });
        await s.rt.store.sources.want(src.id, true);
        const p = pulls(s, f.impl, l.log);
        await p.tick();
        const ses = await open(s.rt, s.d.id);
        assert.ok(ses && ses.state === 'live' && ses.media_info.source === 'pull', 'a live session whose picture is pulled');
        assert.strictEqual(ses.rerun, false);
        assert.strictEqual((await s.rt.store.sources.get(src.id)).session_id, ses.id);
        assert.strictEqual(cam.seen[0].auth, `Basic ${Buffer.from('anna:s3cretpass').toString('base64')}`);
        assert.strictEqual(f.made.length, 1);
        const args = f.made[0].args.join(' ');
        assert.ok(!/s3cretpass|anna|127\.0\.0\.1|garden/.test(args), `no address in ffmpeg's command line: ${args}`);
        assert.match(args, /-protocol_whitelist pipe -f flv -i pipe:0/);
        assert.match(args, /-c:v copy/);
        assert.match(args, /-c:a copy/);
        assert.strictEqual(Buffer.concat(f.made[0].got).subarray(0, 3).toString(), 'FLV', 'the fetched bytes go to its stdin');
        assert.ok(!l.lines.some((x) => /s3cretpass|anna/.test(x)), 'no login in a log');
        const started = (await outboxEnvelopes(s.rt.db)).find((e) => e.event_type === 'openre.session.started');
        assert.ok(started && started.payload.session_id === ses.id && !JSON.stringify(started).includes('s3cretpass'));
        assert.strictEqual(await s.rt.store.outputs.ensureAutoOutputs(), 1, 'its places are made as for any session');
        assert.strictEqual((await s.rt.store.outputs.outputsOfSession(ses.id)).length, 1);
        await p.tick();
        assert.strictEqual(cam.seen.length, 1, 'one pull a stream');

        await s.rt.store.sources.want(src.id, false);
        await p.tick();
        assert.strictEqual((await s.rt.store.sessions.get(ses.id)).state, 'ended');
        await waitFor(() => cam.open.size === 0, { what: 'the address is let go', timeoutMs: 2000 });
    } finally { cam.close(); }
});

t('codecs: H.264 + AAC copied, H.264 with no sound copied with silence added, anything else encoded within the room', async () => {
    const copy = pullArgs({ video: 7, audio: 10 }).join(' ');
    assert.ok(/-c:v copy/.test(copy) && /-c:a copy/.test(copy) && !/anullsrc|libx264/.test(copy));
    const mute = pullArgs({ video: 7, audio: null }).join(' ');
    assert.ok(/anullsrc/.test(mute) && /-c:v copy/.test(mute) && /-c:a aac/.test(mute) && /-shortest/.test(mute));
    assert.ok(/-c:v libx264/.test(pullArgs({ video: 2, audio: 2 }).join(' ')));

    const mutecam = await fakeFlv({ sound: false });
    const sorenson = await fakeFlv({ codec: 2 });
    const s = await setup({ OPENRE_SOURCES_ROOM: '0' });
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    const f = fakeSpawn();
    try {
        const a = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.1:${mutecam.port}/x.flv` });
        await s.rt.store.sources.want(a.id, true);
        const p = pulls(s, f.impl);
        await p.tick();
        assert.match(f.made[0].args.join(' '), /anullsrc.*-c:v copy/, 'a camera with no sound: silence added, the picture copied');
        await s.rt.store.sources.remove(a.id);
        await p.tick();
        const b = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.1:${sorenson.port}/x.flv` });
        await s.rt.store.sources.want(b.id, true);
        await p.tick();
        assert.match((await s.rt.store.sources.get(b.id)).error, /not H\.264/, 'no room to encode: it waits, and says why');
        assert.strictEqual(f.made.length, 1);
    } finally { mutecam.close(); sorenson.close(); }
});

t('the streamer wins: going live anywhere ends the pull; one "when nobody is live" comes back after, one started by hand does not', async () => {
    const cam = await fakeFlv();
    const s = await setup();
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    const f = fakeSpawn();
    try {
        const src = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.1:${cam.port}/x.flv` });
        await s.rt.store.sources.want(src.id, true);
        const p = pulls(s, f.impl);
        await p.tick();
        const pulled = await open(s.rt, s.d.id);
        const w = await s.rt.store.workers.register({ kind: 'webrtc', endpoints: {} });
        const a = await s.rt.store.sessions.admit({ definition: s.d, key: s.key, protocol: 'webrtc', worker: await s.rt.store.workers.get(w.id) });
        assert.ok(a.session, `the streamer is admitted: ${a.error}`);
        assert.strictEqual((await s.rt.store.sessions.get(pulled.id)).end_reason, 'streamer_live');
        await p.tick();
        assert.strictEqual(p.has(pulled.id), false, 'let go at the next beat');
        assert.strictEqual((await s.rt.store.sources.get(src.id)).started, false, 'started by hand: it stays stopped');
        await s.rt.store.sessions.finish(a.session.id, { reason: 'publisher_disconnected', actor: 'test' });
        await s.rt.store.sources.change(src.id, { auto: 'when_nobody_is_live' });
        await p.tick();
        assert.notStrictEqual((await open(s.rt, s.d.id) || {}).id, undefined, 'nobody is live: it runs by itself');
    } finally { cam.close(); }
});

t('a real stream pulled through to its readers, then taken over by a real RTMP publish in the same session', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    // The camera: a real H.264 + AAC stream from ffmpeg, served as HTTP-FLV.
    const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-t', '30', '-f', 'flv', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const cam = await fakeFlv({ answer: (req, res) => { res.writeHead(200, { 'Content-Type': 'video/x-flv' }); enc.stdout.pipe(res); cam.open.add(res); req.on('close', () => cam.open.delete(res)); } });
    const rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    const s = await setup({ OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '250',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20) });
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    const ingest = createRtmpIngest({ rt: s.rt, log: silent, exit: () => {}, media: { configured: true } });
    let pub = null;
    let reader = null;
    try {
        const src = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.1:${cam.port}/cam.flv` });
        await s.rt.store.sources.want(src.id, true);
        await ingest.start();
        const pulled = await waitFor(async () => { const o = await open(s.rt, s.d.id); return o && o.state === 'live' ? o : null; }, { what: 'the source is pulled', timeoutMs: 8000 });
        assert.strictEqual(pulled.media_info.source, 'pull');
        let pictures = 0;
        let closed = false;
        reader = http.get(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${pulled.id}.flv`, (res) => {
            assert.strictEqual(res.statusCode, 200);
            res.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) pictures++; }));
            res.on('close', () => { closed = true; });
        });
        await waitFor(() => pictures > 10, { what: 'the camera\'s pictures reach the reader', timeoutMs: 8000 });

        pub = publish(`rtmp://127.0.0.1:${rtmpPort}/live/${s.key.key}`, { seconds: 20 });
        const live = await waitFor(async () => { const o = await s.rt.store.sessions.get(pulled.id); return o && !(o.media_info && o.media_info.source) ? o : null; },
            { what: 'the streamer takes the session', timeoutMs: 8000 });
        assert.strictEqual(live.state, 'live', 'the same session goes on');
        const before = pictures;
        await waitFor(() => pictures > before + 10, { what: 'the streamer\'s pictures reach the reader', timeoutMs: 8000 });
        await waitFor(() => cam.open.size === 0, { what: 'the camera is let go', timeoutMs: 5000 });
        assert.strictEqual(closed, false, 'the reader kept its one connection');
        assert.strictEqual((await s.rt.store.sources.get(src.id)).started, false, 'started by hand: the streamer stopped it');
        const started = (await outboxEnvelopes(s.rt.db)).filter((e) => e.event_type === 'openre.session.started' && e.payload.session_id === pulled.id);
        assert.deepStrictEqual(started.map((e) => e.payload.took_over || null), [null, 'pull']);
        assert.ok(!(await outboxEnvelopes(s.rt.db)).some((e) => e.event_type === 'openre.session.ended'), 'nothing ended');
    } finally {
        if (reader) reader.destroy();
        if (pub) pub.kill('SIGKILL');
        enc.kill('SIGKILL');
        cam.close();
        await ingest.close();
        ingest.runtime.stop();
    }
});

t.run();
