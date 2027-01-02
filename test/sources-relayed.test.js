'use strict';
// Anything in, SRT (caller) and RTMP(S) pull (workers/pull-relay.js): ffmpeg talks only to a relay of ours on
// 127.0.0.1, the relay alone reaches the checked address, and the key, passphrase and streamid reach ffmpeg only on its
// stdin (an ffconcat list), never its command line, an answer or an error. Local fakes on 127.0.0.2 behind the
// test-only allowance; the last two tests use real ffmpeg servers, one through to the session's readers.
const assert = require('assert');
const http = require('http');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn, execFileSync } = require('child_process');
const { isPublicAddress } = require('openvibe-shared/egress');
const { openRelayed, listOf, tsReader, udpRelay, tcpRelay } = require('../workers/pull-relay');
const { createPullSessions } = require('../workers/pull-sessions');
const { flvParser } = require('../workers/hold-relay');
const { runtime, suite, silent, hasFfmpeg, freePort, waitFor, tmpDir, OWNER } = require('./helpers');

const t = suite('sources-relayed');
const PUBLIC_IP = '93.184.215.14';
const resolver = (names) => (host, opts, cb) => (names[host] ? cb(null, [{ address: names[host], family: 4 }]) : cb(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })));
const LOOPBACK_OK = (ip) => ip === '127.0.0.2' || isPublicAddress(ip);
const RULE = { refusal: () => null, lookup: (host, opts, cb) => cb(null, '127.0.0.2', 4), tls: {} };

/** MPEG-TS as ffmpeg's muxer starts one: PAT, PMT with `types`, then the first packet of the picture. */
function ts(types) {
    const pkt = (pid, bytes) => { const b = Buffer.alloc(188, 0xff); b[0] = 0x47; b[1] = 0x40 | (pid >> 8); b[2] = pid & 255; b[3] = 0x10; Buffer.from(bytes).copy(b, 4); return b; };
    const entries = types.flatMap((type, i) => [type, 0xe1, i, 0xf0, 0]);
    return Buffer.concat([pkt(0, [0, 0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0, 0, 0, 0, 0]),
        pkt(0x1000, [0, 2, 0xb0, 13 + entries.length, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, ...entries, 0, 0, 0, 0]), pkt(0x100, [0, 0, 1, 0xe0, 0, 0])]);
}
/** A reader ffmpeg that runs nothing: it keeps its arguments and stdin, then "remuxes" `out` (TS) once stdin ends. */
function fakeReader(out) {
    const made = [];
    const impl = (cmd, args, opts) => {
        const p = new EventEmitter();
        Object.assign(p, { cmd, args, opts, got: '', stdin: new PassThrough(), stdout: new PassThrough() });
        p.stdin.on('data', (c) => { p.got += c; });
        p.stdin.on('end', () => { if (out) p.stdout.write(out); });
        p.kill = () => { p.killed = true; setImmediate(() => p.emit('close', null)); };
        made.push(p);
        return p;
    };
    return { made, impl };
}
async function setup(env = {}) {
    const rt = await runtime({ env: { OPENRE_SOURCES: 'on', ...env } });
    const { definition: d } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    return { rt, d, fakeRuntime: { me: await rt.store.workers.get(w.id), draining: false } };
}
function fakeSpawn() {
    const made = [];
    const impl = (cmd, args) => {
        const p = new EventEmitter();
        Object.assign(p, { args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        p.stdin.resume();
        p.kill = () => p.emit('close', null);
        made.push(p);
        return p;
    };
    return { made, impl };
}
const beat = async (p) => { await p.tick(); await p.settled(); };

t('saving: SRT needs a port and takes only streamid, passphrase and pbkeylen; RTMP needs app and stream; neither shows its secret', async () => {
    const s = await setup();
    s.rt.config.sources.egress.lookup = resolver({ 'srt.example.com': PUBLIC_IP, 'rtmp.example.com': PUBLIC_IP });
    const add = (kind, url) => s.rt.store.sources.add(s.d, { kind, url });
    for (const [kind, url, why] of [
        ['srt', 'srt://srt.example.com', /names its port/], ['srt', 'srt://srt.example.com:9000?latency=20', /takes only streamid, passphrase, pbkeylen/],
        ['srt', 'srt://srt.example.com:9000?mode=listener', /has to be a listener/], ['srt', 'srt://srt.example.com:9000?passphrase=short', /10 to 79 characters/],
        ['srt', 'srt://srt.example.com:9000?streamid=a%0Ab', /cannot be sent/], ['srt', 'srt://srt.example.com:9000/live', /srt:\/\/server:port/],
        ['srt', 'rtmp://srt.example.com/live/key', /An SRT address starts with srt:\/\//],
        ['rtmp', 'rtmp://rtmp.example.com/live', /names its app and stream/], ['rtmp', 'rtmp://anna:pw@rtmp.example.com/live/key', /has no login/],
        ['rtmp', 'srt://rtmp.example.com:9000', /An RTMP address starts with rtmp:\/\/ or rtmps:\/\//]]) {
        await assert.rejects(add(kind, url), (err) => err.status === 400 && why.test(err.message), url);
    }
    const srt = await add('srt', 'srt://srt.example.com:9000?streamid=%23!::r=live/cam,key=k3y&passphrase=it%27s%20a%20secret');
    const rtmp = await add('rtmp', 'rtmps://rtmp.example.com/live/live_123_s3cretkey?auth=tok');
    assert.deepStrictEqual([srt.url, srt.has_login, rtmp.url, rtmp.has_login], ['srt://srt.example.com:9000?…', true, 'rtmps://rtmp.example.com/live/…', true]);
    const rows = JSON.stringify(await s.rt.db.prepare('SELECT * FROM stream_sources').all());
    assert.ok(!/secret|s3cretkey|k3y|tok/.test(rows + JSON.stringify([srt, rtmp])), 'sealed in the database, never answered');
    assert.strictEqual(s.rt.store.sources.urlOf(await s.rt.store.sources.row(srt.id)).searchParams.get('passphrase'), 'it\'s a secret');
});

t('private addresses are refused for SRT and RTMP when saved, and at the connect when a name turns private: nothing is reached, no ffmpeg', async () => {
    const s = await setup({ OPENRE_SOURCES_CONNECT_MS: '1000' });
    s.rt.config.sources.egress.lookup = resolver({ 'inside.example.com': '10.0.0.5', 'meta.example.com': '169.254.169.254' });
    const add = (kind, url) => s.rt.store.sources.add(s.d, { kind, url });
    for (const [kind, at] of [['srt', (h) => `srt://${h}:9000`], ['rtmp', (h) => `rtmp://${h}/live/key`], ['rtmp', (h) => `rtmps://${h}/live/key`]]) {
        for (const h of ['10.0.0.5', '192.168.1.20', '169.254.169.254', '100.64.0.1', '[fd00::1]', '[::ffff:192.168.0.1]', 'localhost', 'camera.local', 'inside.example.com', 'meta.example.com']) {
            await assert.rejects(add(kind, at(h)), (err) => err.status === 400 && /not on the public internet/.test(err.message), at(h));
        }
    }
    // A fake at 127.0.0.2 that counts who reaches it: saved as a public name, at the connect it answers 127.0.0.2.
    let reached = 0;
    const tcp = net.createServer((c) => { reached++; c.destroy(); });
    await new Promise((ok) => tcp.listen(0, '127.0.0.2', ok));
    const udp = dgram.createSocket('udp4');
    udp.on('message', () => { reached++; });
    await new Promise((ok) => udp.bind(tcp.address().port, '127.0.0.2', ok));
    const reader = fakeReader(null);
    const f = fakeSpawn();
    const p = createPullSessions({ rt: s.rt, runtime: s.fakeRuntime, log: silent, spawnImpl: f.impl, readerSpawn: reader.impl, rawUrlOf: () => 'http://127.0.0.1:1/x' });
    try {
        for (const url of [`srt://cam.example.com:${tcp.address().port}`, `rtmp://cam.example.com:${tcp.address().port}/live/key`]) {
            s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': PUBLIC_IP });
            const src = await add(url.slice(0, url.indexOf(':')), url);
            await s.rt.store.sources.want(src.id, true);
            s.rt.config.sources.egress.lookup = resolver({ 'cam.example.com': '127.0.0.2' });
            await beat(p);
            assert.match((await s.rt.store.sources.get(src.id)).error, /not on the public internet/, url);
            await s.rt.store.sources.remove(src.id);
        }
        assert.deepStrictEqual([reached, reader.made.length, f.made.length], [0, 0, 0]);
    } finally { p.close(); tcp.close(); udp.close(); }
});

t('the key, passphrase and streamid go on the reader\'s stdin only: its command line names no address and no secret', async () => {
    const rtmp = listOf('rtmp', new URL('rtmps://rtmp.example.com:4443/live/live_1_s3cretkey?auth=tok'), 5000);
    assert.strictEqual(rtmp.list, "ffconcat version 1.0\nfile 'rtmp://127.0.0.1:5000'\noption rtmp_app 'live'\noption rtmp_playpath 'live_1_s3cretkey?auth=tok'\n"
        + "option rtmp_tcurl 'rtmps://rtmp.example.com:4443/live'\noption rtmp_live 'live'\noption analyzeduration '2000000'\n");
    const srt = listOf('srt', new URL('srt://srt.example.com:9000?passphrase=it%27s%20a%20secret&streamid=cam'), 5001);
    assert.match(srt.list, /^option passphrase 'it'\\''s a secret'$/m, 'a quote in the passphrase is quoted as ffconcat reads it');
    assert.match(srt.list, /^file 'srt:\/\/127\.0\.0\.1:5001'$/m);

    for (const [kind, url, secrets] of [['srt', 'srt://srt.example.com:9000?passphrase=verysecretpass&streamid=cam7', ['verysecretpass', 'cam7']],
        ['rtmp', 'rtmp://rtmp.example.com/live/s3cretkey', ['s3cretkey']]]) {
        const reader = fakeReader(ts([0x1b, 0x0f]));
        const r = await openRelayed(kind, new URL(url), { rule: RULE, timeoutMs: 3000, spawnImpl: reader.impl });
        try {
            const [proc] = reader.made;
            const args = proc.args.join(' ');
            assert.deepStrictEqual([r.video, r.audio], ['h264', 'aac']);
            assert.match(args, kind === 'srt' ? /-protocol_whitelist pipe,srt -f concat -safe 0 -i pipe:0/ : /-protocol_whitelist pipe,rtmp,tcp -f concat -safe 0 -i pipe:0/);
            assert.deepStrictEqual(proc.opts.stdio, ['pipe', 'pipe', 'ignore'], 'its stderr (which can quote a server) is never read');
            assert.ok(!args.includes('example.com'), `${kind}: no address on the command line`);
            for (const x of secrets) {
                assert.ok(!args.includes(x), `${kind}: not on the command line: ${x}`);
                assert.ok(proc.got.includes(x), `${kind}: on stdin: ${x}`);
            }
        } finally { r.close(); }
    }
});

t('the picture\'s codecs come from the TS table: H.265 and no sound said as such; no picture, or none in time, is said in words', async () => {
    const seen = [];
    const read = tsReader((x) => seen.push(x));
    const bytes = ts([0x24]);
    for (let i = 0; i < bytes.length; i += 50) read(bytes.subarray(i, i + 50)); // in pieces that cut the packets
    assert.deepStrictEqual(seen, [{ video: 'h265', audio: null }]);
    await assert.rejects(openRelayed('srt', new URL('srt://x.example.com:9000'), { rule: RULE, timeoutMs: 2000, spawnImpl: fakeReader(ts([0x0f])).impl }), /sends no picture/);
    const at = Date.now();
    await assert.rejects(openRelayed('rtmp', new URL('rtmp://x.example.com/live/k'), { rule: RULE, timeoutMs: 600, spawnImpl: fakeReader(null).impl }), /No picture came from the server within 1 s/);
    assert.ok(Date.now() - at < 1500);
});

t('SRT relay: datagrams both ways between ffmpeg\'s one port and the checked server only; anything else is dropped', async () => {
    const server = dgram.createSocket('udp4');
    const got = [];
    server.on('message', (m, from) => { got.push(m.toString()); server.send(Buffer.from(`re:${m}`), from.port, from.address); });
    await new Promise((ok) => server.bind(0, '127.0.0.2', ok));
    const stranger = dgram.createSocket('udp4');
    await new Promise((ok) => stranger.bind(0, '127.0.0.2', ok));
    let ended = null;
    const relay = await udpRelay({ ip: '127.0.0.2' }, { port: server.address().port, timeoutMs: 600, onEnd: (err) => { ended = err; } });
    const ff = dgram.createSocket('udp4');
    const other = dgram.createSocket('udp4');
    const back = [];
    ff.on('message', (m) => back.push(m.toString()));
    try {
        await new Promise((ok) => ff.bind(0, '127.0.0.1', ok));
        ff.send('hello', relay.port, '127.0.0.1');
        await waitFor(() => back.length === 1, { what: 'the answer' });
        other.send('me too', relay.port, '127.0.0.1'); // a second local port: not ffmpeg's
        stranger.send('from elsewhere', relay.port, '127.0.0.1');
        await new Promise((ok) => setTimeout(ok, 150));
        assert.deepStrictEqual([got, back], [['hello'], ['re:hello']]);
        await waitFor(() => ended, { what: 'silence ends it', timeoutMs: 2000 });
        assert.match(ended.message, /Nothing came from the server for 1 s/);
    } finally { relay.close(); server.close(); stranger.close(); ff.close(); other.close(); }
});

t('RTMP relay: one connection from 127.0.0.1; a server that sends faster than ffmpeg reads waits at its own end, and every byte still comes', async () => {
    const open = new Set();
    const server = net.createServer((c) => { open.add(c); c.on('error', () => {}); });
    await new Promise((ok) => server.listen(0, '127.0.0.2', ok));
    const relay = await tcpRelay({ ip: '127.0.0.2', name: '127.0.0.2' }, { port: server.address().port, timeoutMs: 8000, tlsOpts: {}, onEnd: () => {} });
    const ff = net.connect(relay.port, '127.0.0.1');
    let got = 0;
    ff.on('data', (d) => { got += d.length; });
    try {
        await waitFor(() => open.size === 1, { what: 'the server is reached' });
        const second = net.connect(relay.port, '127.0.0.1');
        second.on('error', () => {});
        await new Promise((ok) => second.on('close', ok)); // the listener took one connection, then closed
        ff.pause();
        const [up] = open;
        const chunk = Buffer.alloc(60000, 7), chunks = 1000;
        for (let i = 0; i < chunks; i++) up.write(chunk);
        await new Promise((ok) => setTimeout(ok, 700));
        assert.ok(up.writableLength > 30e6, `most of 60 MB still waits at the server, not here: ${up.writableLength}`);
        ff.resume();
        await waitFor(() => got === chunk.length * chunks, { what: 'every byte', timeoutMs: 6000 });
    } finally { ff.destroy(); relay.close(); for (const c of open) c.destroy(); server.close(); }
});

t('a real SRT server (H.265 and sound, a passphrase with a quote) read through the relay: H.265 said, to be encoded', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    const port = await freePort();
    const srv = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine',
        '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', '-c:a', 'aac', '-t', '20', '-f', 'mpegts',
        `srt://127.0.0.2:${port}?mode=listener&passphrase=it's a secret&streamid=cam`], { stdio: 'ignore' });
    let r = null;
    try {
        await new Promise((ok) => setTimeout(ok, 700));
        r = await openRelayed('srt', new URL(`srt://cam.example.com:${port}?passphrase=it%27s%20a%20secret&streamid=cam`), { rule: RULE, timeoutMs: 8000 });
        assert.deepStrictEqual([r.video, r.audio], ['h265', 'aac']);
        assert.ok(r.first.reduce((n, c) => n + c.length, 0) > 0);
    } finally { if (r) r.close(); srv.kill('SIGKILL'); }
});

t('a real RTMPS server (a real encoder, no sound) pulled through the relay to the session\'s readers: the key reaches only the server', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    let cert;
    let key;
    try {
        const dir = tmpDir();
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=rtmp.example.com', '-addext', 'subjectAltName=DNS:rtmp.example.com',
            '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
        [key, cert] = ['k.pem', 'c.pem'].map((n) => fs.readFileSync(path.join(dir, n)));
    } catch { return console.log('  (skipped: no openssl on PATH)'); }
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    // The server: ffmpeg serving RTMP on 127.0.0.2, behind a TLS end of ours that keeps what the client said.
    const inner = await freePort();
    const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-tune', 'zerolatency', '-g', '15', '-an', '-t', '30', '-f', 'flv', '-listen', '1', `rtmp://127.0.0.2:${inner}/live/s3cretkey`], { stdio: 'ignore' });
    let said = '';
    const front = tls.createServer({ key, cert }, (c) => {
        const up = net.connect(inner, '127.0.0.2');
        c.on('data', (d) => { said += d.toString('latin1'); up.write(d); });
        up.pipe(c);
        c.on('error', () => up.destroy());
        up.on('error', () => c.destroy());
    });
    await new Promise((ok) => front.listen(0, '127.0.0.2', ok));
    const rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    const s = await setup({ OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '250',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20) });
    Object.assign(s.rt.config.sources.egress, { isAllowed: LOOPBACK_OK, tls: { ca: cert }, lookup: resolver({ 'rtmp.example.com': '127.0.0.2' }) });
    const lines = [];
    const log = { log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
    const ingest = createRtmpIngest({ rt: s.rt, log, exit: () => {}, media: { configured: true } });
    let reader = null;
    try {
        await new Promise((ok) => setTimeout(ok, 700));
        const src = await s.rt.store.sources.add(s.d, { kind: 'rtmp', url: `rtmps://rtmp.example.com:${front.address().port}/live/s3cretkey` });
        await s.rt.store.sources.want(src.id, true);
        await ingest.start();
        const pulled = await waitFor(async () => { const o = (await s.rt.store.sessions.openFor(s.d.id))[0]; return o && o.state === 'live' ? o : null; }, { what: 'the server is pulled', timeoutMs: 10000 });
        let pictures = 0;
        let sound = 0;
        reader = http.get(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${pulled.id}.flv`, (res) => {
            res.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) pictures++; if (tag.type === 8) sound++; }));
        });
        await waitFor(() => pictures > 10 && sound > 10, { what: 'the server\'s pictures, with silence, reach the reader', timeoutMs: 10000 });
        assert.ok(said.includes('s3cretkey') && said.includes(`rtmps://rtmp.example.com:${front.address().port}/live`), 'the key and the real tcUrl reached the server, over TLS');
        assert.ok(!lines.join('\n').includes('s3cretkey'), 'and no log line');
        await s.rt.store.sources.want(src.id, false);
        await waitFor(async () => (await s.rt.store.sessions.get(pulled.id)).state === 'ended', { what: 'stop ends it', timeoutMs: 5000 });
    } finally {
        if (reader) reader.destroy();
        enc.kill('SIGKILL');
        front.close();
        await ingest.close();
        ingest.runtime.stop();
    }
});

t.run();
