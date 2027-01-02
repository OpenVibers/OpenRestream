'use strict';
// Anything in, step 1 (server/sources.js, server/api/sources.js, workers/pull-sessions.js): a stream takes its picture
// from an HTTP-FLV address OpenRestream pulls itself. Every address is somebody's choice: only public addresses (by
// numbers, by name when saved, by name again when the socket connects), never a redirect, a wall-clock limit on the
// connect, and a login never in an answer, a log, an error or ffmpeg's command line. Local fakes behind the test-only
// allowance (config.sources.egress); the last test pulls a real ffmpeg stream and is taken over by a real RTMP publish.
const assert = require('assert');
const http = require('http');
const net = require('net');
const tls = require('tls');
const os = require('os');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { reader, openRtsp } = require('../workers/rtsp-relay');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');
const { isPublicAddress } = require('openvibe-shared/egress');
const { createPullSessions, pullArgs } = require('../workers/pull-sessions');
const { flvTag, flvParser } = require('../workers/hold-relay');
const { runtime, bootApi, request, userToken, suite, silent, hasFfmpeg, freePort, waitFor, publish, outboxEnvelopes, tmpDir, OWNER, OTHER } = require('./helpers');

const t = suite('sources');
const FLV_HEAD = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]);
const PUBLIC_IP = '93.184.215.14';
/** A resolver for the tests: each name → the address given, no network. */
const resolver = (names) => (host, opts, cb) => (names[host] ? cb(null, [{ address: names[host], family: 4 }]) : cb(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })));
/** The test-only allowance: the fakes' loopback address (127.0.0.2: 127.0.0.1 is this server's own, always refused) counts as public. */
const LOOPBACK_OK = (ip) => ip === '127.0.0.2' || isPublicAddress(ip);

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
    return new Promise((ok) => server.listen(0, '127.0.0.2', () => ok({ server, seen, open, port: server.address().port,
        close: () => { for (const r of open) r.destroy(); server.close(); } })));
}

const md5 = (x) => crypto.createHash('md5').update(x).digest('hex');
/**
 * A fake RTSP camera on 127.0.0.2: `sdp` on DESCRIBE, a Digest login when `login` is given, TLS with `secure`
 * ({ key, cert }), `answer(m, reply)` to answer a request its own way (return true), and interleaved media from
 * `media(send)` after PLAY. `seen`: each request as it came.
 */
function fakeRtsp({ sdp, login = null, answer = null, media = null, secure = null } = {}) {
    const seen = [];
    const open = new Set();
    const serve = (sock) => {
        open.add(sock);
        sock.on('close', () => open.delete(sock));
        sock.on('error', () => {});
        const nonce = crypto.randomBytes(6).toString('hex');
        sock.on('data', reader(() => {}, (m) => {
            const h = (n) => (m.headers.find(([k]) => k.toLowerCase() === n) || [])[1] || null;
            const [method, url] = m.first.split(' ');
            seen.push({ method, url, auth: h('authorization'), transport: h('transport'), secure: Boolean(sock.encrypted) });
            const reply = (code, headers = [], body = '') => sock.write(`RTSP/1.0 ${code} X\r\nCSeq: ${h('cseq')}\r\n${headers.map(([k, v]) => `${k}: ${v}\r\n`).join('')}`
                + `${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ''}\r\n${body}`);
            if (answer && answer(m, reply)) return;
            if (login) {
                const p = Object.fromEntries([...(h('authorization') || '').matchAll(/(\w+)="?([^",]*)"?/g)].map((x) => [x[1], x[2]]));
                if (!(p.nonce === nonce && p.response === md5(`${md5(`${login.user}:cam:${login.pass}`)}:${nonce}:${md5(`${method}:${p.uri}`)}`))) {
                    return reply(401, [['WWW-Authenticate', `Digest realm="cam", nonce="${nonce}"`]]);
                }
            }
            if (method === 'DESCRIBE') return reply(200, [['Content-Base', `${url}/`], ['Content-Type', 'application/sdp']], sdp);
            if (method === 'SETUP') return reply(200, [['Session', '12345678;timeout=60'], ['Transport', h('transport')]]);
            if (method === 'PLAY') {
                reply(200, [['Session', '12345678'], ['RTP-Info', `url=${url}/trackID=0;seq=1`]]);
                if (media) media((b) => sock.writable && sock.write(Buffer.concat([Buffer.from([0x24, 0, b.length >> 8, b.length & 255]), b])));
                return undefined;
            }
            return reply(200, [['Session', '12345678'], ['Public', 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN']]);
        }, () => sock.destroy()));
    };
    const server = secure ? tls.createServer(secure, serve) : net.createServer(serve);
    return new Promise((ok) => server.listen(0, '127.0.0.2', () => ok({ server, seen, open, port: server.address().port,
        close: () => { for (const x of open) x.destroy(); server.close(); } })));
}
const SDP = (video, audio = null) => `v=0\r\no=- 0 0 IN IP4 10.0.0.9\r\ns=cam\r\nc=IN IP4 10.0.0.9\r\nt=0 0\r\na=control:rtsp://10.0.0.9/live/garden\r\n`
    + `m=video 0 RTP/AVP 96\r\na=rtpmap:96 ${video}/90000\r\na=control:rtsp://10.0.0.9/live/garden/trackID=0\r\n`
    + (audio ? `m=audio 0 RTP/AVP 97\r\na=rtpmap:97 ${audio}/48000/2\r\na=control:trackID=1\r\n` : '');
/** What ffmpeg does at the relay's address, by hand: one request at a time. */
function rtspTalk(url) {
    const u = new URL(url);
    const sock = net.connect(Number(u.port), '127.0.0.1');
    const waiting = [];
    let cseq = 0;
    let text = '';
    sock.on('error', () => {});
    sock.on('data', reader(() => {}, (m) => { text += `${m.first}\n${m.headers.map((x) => x.join(': ')).join('\n')}\n${m.body}`; waiting.shift()(m); }, () => {}));
    const closed = new Promise((ok) => sock.on('close', ok));
    closed.then(() => { for (const w of waiting.splice(0)) w(null); });
    return { closed, sock, said: () => text,
        ask: (method, target, headers = []) => new Promise((ok) => { waiting.push(ok); sock.write(`${method} ${target} RTSP/1.0\r\nCSeq: ${++cseq}\r\n${headers.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`); }) };
}
const status = (m) => (m ? Number(m.first.slice(9, 12)) : null);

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
/** One beat and the starts it began (they run beside the beat). */
const beat = async (p) => { await p.tick(); await p.settled(); };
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
    await beat(pulls(s, f.impl));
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

        for (const url of ['http://127.0.0.2/x.flv', 'http://10.0.0.5/x.flv', 'http://169.254.169.254/latest', 'http://[::1]/x.flv', 'http://[::ffff:192.168.0.1]/x',
            'http://camera.local/x.flv', 'http://localhost:8080/x.flv', 'http://inside.example.com/x.flv', 'http://meta.example.com/x.flv']) {
            const r = await request(api.base, 'POST', base, { token, body: { kind: 'http_flv', url } });
            assert.deepStrictEqual([r.status, r.body.code], [400, 'openre.invalid_source'], url);
            assert.match(r.body.detail, /not on the public internet|server itself/, url); // ::1 is also this server's own
        }
        for (const [body, why] of [[{ kind: 'http_flv', url: 'file:///etc/passwd' }, /starts with http/], [{ kind: 'http_flv', url: 'rtmp://cam.example.com/live' }, /starts with http/],
            [{ kind: 'dash', url: 'https://cam.example.com/x.mpd' }, /kind is one of http_flv, hls, rtsp, srt, rtmp/], [{ kind: 'http_flv', url: 'http://nowhere.example.com/x.flv' }, /could not be found/],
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
    const mover = await fakeFlv({ answer: (req, res) => { res.writeHead(302, { Location: `http://127.0.0.2:${inside.port}/x.flv` }); res.end(); } });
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
        s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': '127.0.0.2' });
        await beat(pulls(s, f.impl));
        assert.match(await errorOf(rebound), /not on the public internet/);
        assert.strictEqual(inside.seen.length, 0, 'nothing reached the address inside');

        // The fakes are on loopback: from here the test-only allowance lets the socket reach them.
        s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
        await s.rt.store.sources.remove(rebound.id);
        const moved = await add(`http://127.0.0.2:${mover.port}/x.flv`);
        await s.rt.store.sources.want(moved.id, true);
        await beat(pulls(s, f.impl));
        assert.match(await errorOf(moved), /move to another address, and OpenRestream does not follow it/);
        assert.deepStrictEqual([mover.seen.length, inside.seen.length], [1, 0], 'the redirect is never followed');

        await s.rt.store.sources.remove(moved.id);
        const quiet = await add(`http://127.0.0.2:${silentOne.port}/x.flv`);
        await s.rt.store.sources.want(quiet.id, true);
        const at = Date.now();
        await beat(pulls(s, f.impl));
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
        const src = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://anna:s3cretpass@127.0.0.2:${cam.port}/live/garden.flv` });
        await s.rt.store.sources.want(src.id, true);
        const p = pulls(s, f.impl, l.log);
        await beat(p);
        const ses = await open(s.rt, s.d.id);
        assert.ok(ses && ses.state === 'live' && ses.media_info.source === 'pull', 'a live session whose picture is pulled');
        assert.strictEqual(ses.rerun, false);
        assert.strictEqual((await s.rt.store.sources.get(src.id)).session_id, ses.id);
        assert.strictEqual(cam.seen[0].auth, `Basic ${Buffer.from('anna:s3cretpass').toString('base64')}`);
        assert.strictEqual(f.made.length, 1);
        const args = f.made[0].args.join(' ');
        assert.ok(!/s3cretpass|anna|127\.0\.0\.2|garden/.test(args), `no address in ffmpeg's command line: ${args}`);
        assert.match(args, /-protocol_whitelist pipe -f flv -i pipe:0/);
        assert.match(args, /-c:v copy/);
        assert.match(args, /-c:a copy/);
        assert.strictEqual(Buffer.concat(f.made[0].got).subarray(0, 3).toString(), 'FLV', 'the fetched bytes go to its stdin');
        assert.ok(!l.lines.some((x) => /s3cretpass|anna/.test(x)), 'no login in a log');
        const started = (await outboxEnvelopes(s.rt.db)).find((e) => e.event_type === 'openre.session.started');
        assert.ok(started && started.payload.session_id === ses.id && !JSON.stringify(started).includes('s3cretpass'));
        assert.strictEqual(await s.rt.store.outputs.ensureAutoOutputs(), 1, 'its places are made as for any session');
        assert.strictEqual((await s.rt.store.outputs.outputsOfSession(ses.id)).length, 1);
        await beat(p);
        assert.strictEqual(cam.seen.length, 1, 'one pull a stream');

        await s.rt.store.sources.want(src.id, false);
        await beat(p);
        assert.strictEqual((await s.rt.store.sessions.get(ses.id)).state, 'ended');
        await waitFor(() => cam.open.size === 0, { what: 'the address is let go', timeoutMs: 2000 });
    } finally { cam.close(); }
});

t('codecs: H.264 + AAC copied, H.264 with no sound copied with silence added, anything else encoded within the room', async () => {
    const input = ['-i', 'pipe:0'];
    const copy = pullArgs({ input, video: 'h264', audio: 'aac' }).join(' ');
    assert.ok(/-c:v copy/.test(copy) && /-c:a copy/.test(copy) && !/anullsrc|libx264/.test(copy));
    const mute = pullArgs({ input, video: 'h264', audio: null }).join(' ');
    assert.ok(/anullsrc/.test(mute) && /-c:v copy/.test(mute) && /-c:a aac/.test(mute) && /-shortest/.test(mute));
    assert.ok(/-c:v libx264/.test(pullArgs({ input, video: 'other', audio: 'other' }).join(' ')));

    const mutecam = await fakeFlv({ sound: false });
    const sorenson = await fakeFlv({ codec: 2 });
    const s = await setup({ OPENRE_SOURCES_ROOM: '0' });
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    const f = fakeSpawn();
    try {
        const a = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.2:${mutecam.port}/x.flv` });
        await s.rt.store.sources.want(a.id, true);
        const p = pulls(s, f.impl);
        await beat(p);
        assert.match(f.made[0].args.join(' '), /anullsrc.*-c:v copy/, 'a camera with no sound: silence added, the picture copied');
        await s.rt.store.sources.remove(a.id);
        await beat(p);
        const b = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.2:${sorenson.port}/x.flv` });
        await s.rt.store.sources.want(b.id, true);
        await beat(p);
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
        const src = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.2:${cam.port}/x.flv` });
        await s.rt.store.sources.want(src.id, true);
        const p = pulls(s, f.impl);
        await beat(p);
        const pulled = await open(s.rt, s.d.id);
        const w = await s.rt.store.workers.register({ kind: 'webrtc', endpoints: {} });
        const a = await s.rt.store.sessions.admit({ definition: s.d, key: s.key, protocol: 'webrtc', worker: await s.rt.store.workers.get(w.id) });
        assert.ok(a.session, `the streamer is admitted: ${a.error}`);
        assert.strictEqual((await s.rt.store.sessions.get(pulled.id)).end_reason, 'streamer_live');
        await beat(p);
        assert.strictEqual(p.has(pulled.id), false, 'let go at the next beat');
        assert.strictEqual((await s.rt.store.sources.get(src.id)).started, false, 'started by hand: it stays stopped');
        await s.rt.store.sessions.finish(a.session.id, { reason: 'publisher_disconnected', actor: 'test' });
        await s.rt.store.sources.change(src.id, { auto: 'when_nobody_is_live' });
        await beat(p);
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
        const src = await s.rt.store.sources.add(s.d, { kind: 'http_flv', url: `http://127.0.0.2:${cam.port}/cam.flv` });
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

t('never this server itself: its own addresses by numbers, by a name, and by a name that changes its answer, for each kind', async () => {
    const OWN_PUBLIC = '93.184.215.20';
    const s = await setup({ MEDIASOUP_ANNOUNCED_IP: OWN_PUBLIC, OPENRE_SOURCES_CONNECT_MS: '1000' });
    // Even a test allowance that lets every address through cannot reach this server's own.
    s.rt.config.sources.egress.isAllowed = () => true;
    let reached = 0;
    const inside = net.createServer((c) => { reached++; c.destroy(); });
    await new Promise((ok) => inside.listen(0, '127.0.0.1', ok));
    const port = inside.address().port;
    const f = fakeSpawn();
    const refused = (kind, url) => assert.rejects(s.rt.store.sources.add(s.d, { kind, url }), (err) => err.status === 400 && /this OpenRestream server itself/.test(err.message), url);
    try {
        const mine = Object.values(os.networkInterfaces()).flat().map((a) => a.address.split('%')[0]);
        assert.ok(mine.includes('127.0.0.1'));
        for (const [kind, scheme, x] of [['http_flv', 'http', '/x'], ['hls', 'https', '/x.m3u8'], ['rtsp', 'rtsp', '/x'], ['srt', 'srt', ''], ['rtmp', 'rtmp', '/live/x']]) {
            for (const ip of [...mine, OWN_PUBLIC, `::ffff:${OWN_PUBLIC}`]) await refused(kind, `${scheme}://${net.isIPv6(ip) ? `[${ip}]` : ip}:${port}${x}`);
            s.rt.config.sources.egress.lookup = resolver({ 'me.example.com': OWN_PUBLIC, 'lo.example.com': '127.0.0.1' });
            await refused(kind, `${scheme}://me.example.com:9000${x}`);
            await refused(kind, `${scheme}://lo.example.com:${port}${x}`);
            // Public when it was saved; this server's loopback at the connect: refused, and nothing here is reached.
            s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': PUBLIC_IP });
            const src = await s.rt.store.sources.add(s.d, { kind, url: `${scheme}://cam.example.com:${port}${x}` });
            await s.rt.store.sources.want(src.id, true);
            s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': '127.0.0.1' });
            await beat(pulls(s, f.impl));
            assert.match((await s.rt.store.sources.get(src.id)).error, /this OpenRestream server itself/, kind);
            await s.rt.store.sources.remove(src.id);
        }
        assert.deepStrictEqual([reached, f.made.length], [0, 0], 'nothing of this server was reached, and no ffmpeg started');
        assert.strictEqual(await open(s.rt, s.d.id), null);
    } finally { inside.close(); }
});

t('starts run beside the beat: a silent address holds back neither a good one nor an end, is not started twice, and at most 8 start at once', async () => {
    const quiet = await fakeFlv({ answer: () => {} });
    const cam = await fakeFlv();
    const s = await setup({ OPENRE_SOURCES_CONNECT_MS: '3000', OPENRE_SOURCES_MAX: '20' });
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    const f = fakeSpawn();
    const stream = async (title) => (await s.rt.store.definitions.create({ owner_subject: OWNER, title })).definition;
    const wanted = async (d, port) => { const x = await s.rt.store.sources.add(d, { kind: 'http_flv', url: `http://127.0.0.2:${port}/x.flv` }); await s.rt.store.sources.want(x.id, true); return x; };
    try {
        const slow = await wanted(s.d, quiet.port); // first in line
        const door = await stream('Front door');
        const good = await wanted(door, cam.port);
        const p = pulls(s, f.impl);
        const at = Date.now();
        await p.tick();
        const ses = await waitFor(async () => { const o = await open(s.rt, door.id); return o && o.state === 'live' ? o : null; }, { what: 'the good one runs', timeoutMs: 2000 });
        assert.ok(Date.now() - at < 2000, `the good one ran after ${Date.now() - at} ms, not after the silent one's 3 s`);
        await p.tick();
        assert.strictEqual(quiet.seen.length, 1, 'a source whose start runs is not started again');
        await s.rt.store.sources.want(good.id, false);
        const stopAt = Date.now();
        await p.tick();
        assert.strictEqual((await s.rt.store.sessions.get(ses.id)).state, 'ended');
        assert.ok(Date.now() - stopAt < 1000, `the end waited ${Date.now() - stopAt} ms`);
        assert.ok(p.active() >= 1, 'the start still running counts (a drain waits for it)');
        await p.settled();
        assert.match((await s.rt.store.sources.get(slow.id)).error, /No picture came from the address within 3 s/);

        // Ten silent ones: eight start now, the others at a later beat.
        await s.rt.store.sources.remove(slow.id);
        await s.rt.store.sources.remove(good.id);
        quiet.seen.length = 0;
        for (let i = 0; i < 10; i++) await wanted(await stream(`Camera ${i}`), quiet.port);
        await p.tick();
        await waitFor(() => quiet.seen.length >= 8, { what: 'eight starts', timeoutMs: 2000 });
        await new Promise((ok) => setTimeout(ok, 200));
        assert.strictEqual(quiet.seen.length, 8);
    } finally { quiet.close(); cam.close(); }
});

t('RTSP: ffmpeg talks only to our loopback relay, which alone reaches the checked camera over TCP and adds its Digest login', async () => {
    const cam = await fakeRtsp({ sdp: SDP('H264'), login: { user: 'anna', pass: 's3cretpass' } });
    const s = await setup();
    s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
    s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': '127.0.0.2' });
    const f = fakeSpawn();
    const l = logs();
    try {
        const src = await s.rt.store.sources.add(s.d, { kind: 'rtsp', url: `rtsp://anna:s3cretpass@cam.example.com:${cam.port}/live/garden` });
        assert.deepStrictEqual([src.url, src.has_login], [`rtsp://cam.example.com:${cam.port}/live/garden`, true]);
        await s.rt.store.sources.want(src.id, true);
        const p = pulls(s, f.impl, l.log);
        await beat(p);
        const ses = await open(s.rt, s.d.id);
        assert.ok(ses && ses.state === 'live' && ses.media_info.source === 'pull');
        const args = f.made[0].args.join(' ');
        assert.ok(!/s3cretpass|anna|cam\.example|garden|127\.0\.0\.2/.test(args), `no address or login in ffmpeg's command line: ${args}`);
        assert.match(args, /-protocol_whitelist rtsp,tcp -rtsp_transport tcp -i rtsp:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{24} /);
        assert.match(args, /anullsrc.*-c:v copy.*-c:a aac/, 'H.264 copied, no sound: silence added');
        const url = /rtsp:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{24}/.exec(args)[0];

        // Another process on this machine without the token is turned away; ffmpeg (here by hand) is then taken.
        const intruder = rtspTalk(url.replace(/[0-9a-f]{24}$/, 'x'.repeat(24)));
        assert.strictEqual(await intruder.ask('DESCRIBE', url.replace(/[0-9a-f]{24}$/, 'x'.repeat(24))), null);
        const before = cam.seen.length;
        const ff = rtspTalk(url);
        assert.strictEqual(status(await ff.ask('OPTIONS', url)), 200);
        const sdp = await ff.ask('DESCRIBE', url, [['Accept', 'application/sdp']]);
        assert.strictEqual(status(sdp), 200);
        assert.match(sdp.body, new RegExp(`a=control:${url}/@/live/garden/trackID=0`), 'the camera\'s own addresses name the relay');
        assert.strictEqual(status(await ff.ask('SETUP', `${url}/@/live/garden/trackID=0`, [['Transport', 'RTP/AVP;unicast;client_port=5000-5001']])), 461, 'UDP is refused here');
        assert.strictEqual(status(await ff.ask('SETUP', `${url}/@/live/garden/trackID=0`, [['Transport', 'RTP/AVP/TCP;unicast;interleaved=0-1']])), 200);
        assert.strictEqual(status(await ff.ask('ANNOUNCE', url)), 405);
        assert.ok(!/s3cretpass|anna|cam\.example|127\.0\.0\.2|Digest/.test(ff.said()), 'ffmpeg hears neither the address nor the login');
        const asked = cam.seen.slice(before);
        assert.ok(asked.some((x) => x.method === 'SETUP' && x.url === `rtsp://cam.example.com:${cam.port}/live/garden/trackID=0` && /interleaved/.test(x.transport)));
        assert.ok(!asked.some((x) => x.method === 'SETUP' && /client_port/.test(x.transport || '')), 'no UDP asked of the camera');
        assert.ok(!asked.some((x) => x.method === 'ANNOUNCE'));
        assert.ok(asked.filter((x) => x.auth).every((x) => x.auth.startsWith('Digest username="anna"') && !x.auth.includes('s3cretpass')));
        assert.ok(!l.lines.some((x) => /s3cretpass|anna|cam\.example/.test(x)), 'no login or address in a log');

        await s.rt.store.sources.want(src.id, false);
        await beat(p);
        assert.strictEqual((await s.rt.store.sessions.get(ses.id)).state, 'ended');
        await ff.closed;
        await waitFor(() => cam.open.size === 0, { what: 'the camera is let go', timeoutMs: 2000 });
    } finally { cam.close(); }
});

t('RTSP: private addresses, a name that turns private, a move, a wrong or missing login, UDP only and a silent camera are each let go in plain words', async () => {
    const elsewhere = await fakeRtsp({ sdp: SDP('H264') });
    const mover = await fakeRtsp({ answer: (m, reply) => reply(301, [['Location', `rtsp://127.0.0.2:${elsewhere.port}/x`]]) || true });
    const locked = await fakeRtsp({ sdp: SDP('H264'), login: { user: 'anna', pass: 'right' } });
    const udp = await fakeRtsp({ sdp: SDP('H264'), answer: (m, reply) => m.first.startsWith('SETUP') && (reply(200, [['Transport', 'RTP/AVP;unicast;client_port=5000-5001;server_port=6000-6001']]) || true) });
    const mute = await fakeRtsp({ answer: () => true });
    const hevc = await fakeRtsp({ sdp: SDP('H265', 'MPEG4-GENERIC') });
    const s = await setup({ OPENRE_SOURCES_CONNECT_MS: '1000', OPENRE_SOURCES_ROOM: '0' });
    s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': PUBLIC_IP, 'inside.example.com': '192.168.1.20' });
    const f = fakeSpawn();
    const add = (url) => s.rt.store.sources.add(s.d, { kind: 'rtsp', url });
    const tryOnce = async (url) => {
        const src = await add(url);
        await s.rt.store.sources.want(src.id, true);
        await beat(pulls(s, f.impl));
        const e = (await s.rt.store.sources.get(src.id)).error;
        await s.rt.store.sources.remove(src.id);
        return e;
    };
    try {
        for (const url of ['rtsp://10.0.0.5/live', 'rtsps://192.168.1.2/live', 'rtsp://169.254.169.254/', 'rtsp://[::ffff:10.1.2.3]/', 'rtsp://camera.local/', 'rtsp://inside.example.com/live']) {
            await assert.rejects(add(url), (err) => err.status === 400 && /not on the public internet/.test(err.message), url);
        }
        await assert.rejects(add('rtsp://a%22b:x@cam.example.com/live'), /may not hold quotes/, 'a login that could end a header');
        await assert.rejects(add('http://cam.example.com/live'), /starts with rtsp:\/\/ or rtsps:\/\//);
        // Public when saved, the fakes' loopback at the connect, under the real rule: never reached.
        const rebound = await add(`rtsp://cam.example.com:${elsewhere.port}/x`);
        await s.rt.store.sources.want(rebound.id, true);
        s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': '127.0.0.2' });
        await beat(pulls(s, f.impl));
        assert.match((await s.rt.store.sources.get(rebound.id)).error, /not on the public internet/);
        assert.strictEqual(elsewhere.seen.length, 0, 'nothing inside was reached');
        await s.rt.store.sources.remove(rebound.id);

        s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
        assert.match(await tryOnce(`rtsp://127.0.0.2:${mover.port}/x`), /move to another address, and OpenRestream does not follow it/);
        assert.strictEqual(elsewhere.seen.length, 0, 'the move is never followed');
        assert.match(await tryOnce(`rtsp://127.0.0.2:${locked.port}/x`), /asks for a login/);
        assert.match(await tryOnce(`rtsp://anna:wrong@127.0.0.2:${locked.port}/x`), /did not take the login/);
        const at = Date.now();
        assert.match(await tryOnce(`rtsp://127.0.0.2:${mute.port}/x`), /No answer came from the camera within 1 s/);
        assert.ok(Date.now() - at < 2500, `let go after ${Date.now() - at} ms`);
        assert.match(await tryOnce(`rtsp://127.0.0.2:${hevc.port}/x`), /not H\.264/, 'H.265 waits for room to be encoded, and says why');
        assert.strictEqual(f.made.length, 0, 'no ffmpeg for any of them');

        s.rt.config.sources.room = 1;
        const h = await add(`rtsp://127.0.0.2:${hevc.port}/x`);
        await s.rt.store.sources.want(h.id, true);
        const p = pulls(s, f.impl);
        await beat(p);
        assert.match(f.made[0].args.join(' '), /-c:v libx264.*-c:a copy/, 'H.265 encoded in the room, its AAC copied');
        await s.rt.store.sources.remove(h.id);
        await beat(p);

        // A camera that answers a TCP SETUP with UDP: the relay ends the pull.
        const u = await add(`rtsp://127.0.0.2:${udp.port}/x`);
        await s.rt.store.sources.want(u.id, true);
        await beat(p);
        const url = /rtsp:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{24}/.exec(f.made[1].args.join(' '))[0];
        const ff = rtspTalk(url);
        assert.strictEqual(status(await ff.ask('DESCRIBE', url)), 200);
        assert.strictEqual(await ff.ask('SETUP', `${url}/@/live/garden/trackID=0`, [['Transport', 'RTP/AVP/TCP;unicast;interleaved=0-1']]), null);
        await ff.closed;
    } finally { for (const x of [elsewhere, mover, locked, udp, mute, hevc]) x.close(); }
});

t('RTSP: a camera that sends faster than ffmpeg reads waits at its own end, and every byte still comes', async () => {
    let send;
    const cam = await fakeRtsp({ sdp: SDP('H264'), media: (s) => { send = s; } });
    const rule = { refusal: () => null, lookup: (host, opts, cb) => cb(null, '127.0.0.2', 4), tls: {} };
    const r = await openRtsp(new URL(`rtsp://cam.example.com:${cam.port}/live/garden`), { rule, timeoutMs: 8000 });
    try {
        const ff = net.connect(Number(new URL(r.url).port), '127.0.0.1');
        let got = 0, told = () => {};
        ff.on('error', () => {});
        ff.on('data', reader((f) => { got += f.length; }, (m) => told(m), () => {}));
        const ask = (method, n, headers = '') => new Promise((ok) => { told = ok; ff.write(`${method} ${r.url} RTSP/1.0\r\nCSeq: ${n}\r\n${headers}\r\n`); });
        assert.strictEqual(status(await ask('DESCRIBE', 1)), 200);
        assert.strictEqual(status(await ask('SETUP', 2, 'Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n')), 200);
        assert.strictEqual(status(await ask('PLAY', 3)), 200);
        ff.pause(); // an encoder that is busy
        const frame = Buffer.alloc(60000, 7), frames = 1000;
        for (let i = 0; i < frames; i++) send(frame);
        await new Promise((ok) => setTimeout(ok, 700));
        const atCamera = Math.max(...[...cam.open].map((x) => x.writableLength));
        assert.ok(atCamera > 30e6, `most of 60 MB still waits at the camera, not here: ${atCamera}`);
        ff.resume();
        await waitFor(() => got === frames * (frame.length + 4), { what: 'every byte', timeoutMs: 6000 });
        ff.destroy();
    } finally { r.close(); cam.close(); }
});

t('RTSPS: the relay speaks TLS to the camera and checks its certificate for the name', async () => {
    let cert;
    let key;
    try {
        const dir = tmpDir();
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=cam.example.com', '-addext', 'subjectAltName=DNS:cam.example.com',
            '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
        [key, cert] = ['k.pem', 'c.pem'].map((n) => fs.readFileSync(path.join(dir, n)));
    } catch { return console.log('  (skipped: no openssl on PATH)'); }
    const cam = await fakeRtsp({ sdp: SDP('H264', 'MPEG4-GENERIC'), secure: { key, cert } });
    const s = await setup();
    Object.assign(s.rt.config.sources.egress, { isAllowed: LOOPBACK_OK, tls: { ca: cert }, lookup: resolver({ 'cam.example.com': '127.0.0.2', 'other.example.com': '127.0.0.2' }) });
    const f = fakeSpawn();
    try {
        const wrong = await s.rt.store.sources.add(s.d, { kind: 'rtsp', url: `rtsps://other.example.com:${cam.port}/live` });
        await s.rt.store.sources.want(wrong.id, true);
        await beat(pulls(s, f.impl));
        assert.match((await s.rt.store.sources.get(wrong.id)).error, /could not be read/, 'a certificate for another name is refused');
        await s.rt.store.sources.remove(wrong.id);
        const src = await s.rt.store.sources.add(s.d, { kind: 'rtsp', url: `rtsps://cam.example.com:${cam.port}/live` });
        await s.rt.store.sources.want(src.id, true);
        await beat(pulls(s, f.impl));
        assert.strictEqual((await open(s.rt, s.d.id) || {}).state, 'live');
        assert.ok(cam.seen.length && cam.seen.every((x) => x.secure), 'every request over TLS');
        assert.match(f.made[0].args.join(' '), /-i rtsp:\/\/127\.0\.0\.1:.*-c:v copy.*-c:a copy/, 'ffmpeg reads plain RTSP on loopback; H.264 + AAC copied');
    } finally { cam.close(); }
});

t('a real RTSP camera (a real encoder, Digest login, no sound) pulled through the relay to the session\'s readers, silence added', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    // The camera: ffmpeg sends H.264 as RTP to a UDP port of the fake, which passes each packet on, interleaved, after PLAY.
    const rtp = dgram.createSocket('udp4');
    await new Promise((ok) => rtp.bind(0, '127.0.0.1', ok));
    const sdpFile = path.join(tmpDir(), 'cam.sdp');
    const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-tune', 'zerolatency', '-g', '15', '-an', '-t', '30', '-sdp_file', sdpFile, '-f', 'rtp', `rtp://127.0.0.1:${rtp.address().port}`], { stdio: 'ignore' });
    const sdp = await waitFor(() => fs.existsSync(sdpFile) && /m=video/.test(fs.readFileSync(sdpFile, 'utf8')) && `${fs.readFileSync(sdpFile, 'utf8').trim().replace(/\r?\n/g, '\r\n')}\r\na=control:trackID=0\r\n`,
        { what: 'the encoder\'s SDP', timeoutMs: 8000 });
    const sends = new Set();
    rtp.on('message', (b) => { for (const send of sends) send(b); });
    const cam = await fakeRtsp({ sdp, login: { user: 'anna', pass: 's3cretpass' }, media: (send) => sends.add(send) });
    const rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    const s = await setup({ OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '250',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20) });
    Object.assign(s.rt.config.sources.egress, { isAllowed: LOOPBACK_OK, lookup: resolver({ 'cam.example.com': '127.0.0.2' }) });
    const ingest = createRtmpIngest({ rt: s.rt, log: silent, exit: () => {}, media: { configured: true } });
    let reader2 = null;
    try {
        const src = await s.rt.store.sources.add(s.d, { kind: 'rtsp', url: `rtsp://anna:s3cretpass@cam.example.com:${cam.port}/live/garden` });
        await s.rt.store.sources.want(src.id, true);
        await ingest.start();
        const pulled = await waitFor(async () => { const o = await open(s.rt, s.d.id); return o && o.state === 'live' ? o : null; }, { what: 'the camera is pulled', timeoutMs: 8000 });
        let pictures = 0;
        let sound = 0;
        reader2 = http.get(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${pulled.id}.flv`, (res) => {
            res.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) pictures++; if (tag.type === 8) sound++; }));
        });
        await waitFor(() => pictures > 10 && sound > 10, { what: 'the camera\'s pictures, with silence, reach the reader', timeoutMs: 10000 });
        assert.ok(cam.seen.some((x) => x.method === 'PLAY' && x.auth && x.auth.startsWith('Digest')), 'the relay logged in with Digest');
        await s.rt.store.sources.want(src.id, false);
        await waitFor(async () => (await s.rt.store.sessions.get(pulled.id)).state === 'ended', { what: 'stop ends it', timeoutMs: 5000 });
        await waitFor(() => cam.open.size === 0, { what: 'the camera is let go', timeoutMs: 5000 });
    } finally {
        if (reader2) reader2.destroy();
        enc.kill('SIGKILL');
        rtp.close();
        cam.close();
        await ingest.close();
        ingest.runtime.stop();
    }
});

t.run();
