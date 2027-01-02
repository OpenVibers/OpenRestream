'use strict';
// Anything in, HLS (workers/hls-pull.js): we fetch the playlists and segments ourselves, every address a playlist
// names (a variant, a segment, a redirect) checked under the same egress rule, and give ffmpeg one MPEG-TS on its
// stdin. Local fakes on 127.0.0.2 behind the test-only allowance (config.sources.egress); the last test pulls an HLS
// that a real ffmpeg made, through to the session's readers.
const assert = require('assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { execFileSync } = require('child_process');
const { isPublicAddress } = require('openvibe-shared/egress');
const { openHls, parsePlaylist } = require('../workers/hls-pull');
const { createPullSessions } = require('../workers/pull-sessions');
const { ruleOf, words } = require('../server/sources');
const { flvParser } = require('../workers/hold-relay');
const { runtime, suite, silent, hasFfmpeg, freePort, waitFor, sleep, tmpDir, OWNER } = require('./helpers');

const t = suite('sources-hls');
const PUBLIC_IP = '93.184.215.14';
const resolver = (names) => (host, opts, cb) => (names[host] ? cb(null, [{ address: names[host], family: 4 }]) : cb(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })));
const LOOPBACK_OK = (ip) => ip === '127.0.0.2' || isPublicAddress(ip);
const ruleFor = (names) => ruleOf({ sources: { egress: { isAllowed: LOOPBACK_OK, lookup: resolver(names) } } });

/** MPEG-TS as ffmpeg's muxer starts one: PAT, PMT with `types`, the first packet of the picture, then `pad` packets. */
function ts(types, pad = 0) {
    const pkt = (pid, bytes) => { const b = Buffer.alloc(188, 0xff); b[0] = 0x47; b[1] = 0x40 | (pid >> 8); b[2] = pid & 255; b[3] = 0x10; Buffer.from(bytes).copy(b, 4); return b; };
    const entries = types.flatMap((type, i) => [type, 0xe1, i, 0xf0, 0]);
    const filler = Buffer.alloc(188, 0xff);
    filler[0] = 0x47; filler[1] = 0x1f; filler[2] = 0xff; filler[3] = 0x10;
    return Buffer.concat([pkt(0, [0, 0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0, 0, 0, 0, 0]),
        pkt(0x1000, [0, 2, 0xb0, 13 + entries.length, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, ...entries, 0, 0, 0, 0]), pkt(0x100, [0, 0, 1, 0xe0, 0, 0]),
        ...Array(pad).fill(filler)]);
}
const SEG = ts([0x1b, 0x0f]);
const m3u8 = (lines, { target = 2, seq = 0, ended = true } = {}) => ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${seq}`,
    ...lines.flatMap((l) => (l.startsWith('#') ? [l] : ['#EXTINF:2.0,', l])), ...(ended ? ['#EXT-X-ENDLIST'] : [])].join('\n') + '\n';

/** A fake HLS server on 127.0.0.2: `routes[path]` is a body (string or Buffer) or (req, res) => void. */
function fakeHls(routes) {
    const seen = [];
    const server = http.createServer((req, res) => {
        const p = req.url.split('?')[0];
        seen.push({ path: p, url: req.url, auth: req.headers.authorization || null });
        const r = routes[p];
        if (typeof r === 'function') return r(req, res);
        if (r === undefined) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': p.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl' });
        res.end(r);
    });
    return new Promise((ok) => server.listen(0, '127.0.0.2', () => ok({ server, seen, routes, port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } })));
}
const bytesOf = async (out) => { const got = []; for await (const c of out) got.push(c); return Buffer.concat(got); };

t('a playlist is read for its variants or segments; encrypted, MP4, too long or not a playlist is said in words', () => {
    const master = parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\nlow/index.m3u8\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,BANDWIDTH=6000000\nhigh/index.m3u8\n');
    assert.deepStrictEqual([master.master, master.variants], [true, [{ bandwidth: 900000, uri: 'low/index.m3u8' }, { bandwidth: 6000000, uri: 'high/index.m3u8' }]]);
    const media = parsePlaylist(m3u8(['a.ts', 'b.ts'], { seq: 41, target: 4, ended: false }));
    assert.deepStrictEqual([media.master, media.target, media.ended, media.segments], [false, 4, false, [{ seq: 41, uri: 'a.ts' }, { seq: 42, uri: 'b.ts' }]]);
    assert.strictEqual(parsePlaylist(m3u8(['#EXT-X-KEY:METHOD=NONE', 'a.ts'])).segments.length, 1);
    assert.match(parsePlaylist(m3u8(['#EXT-X-KEY:METHOD=AES-128,URI="k"', 'a.ts'])).error, /encrypted/);
    assert.match(parsePlaylist(m3u8(['#EXT-X-MAP:URI="init.mp4"', 'a.m4s'])).error, /MPEG-TS parts only/);
    assert.match(parsePlaylist('<html>hello</html>').error, /not send an HLS playlist/);
    assert.match(parsePlaylist(m3u8(Array.from({ length: 11 }, (_, i) => `${i}.ts`)), 10).error, /longer than OpenRestream reads/);
});

t('through a redirect and a master playlist to segments on another host: the login goes to its own origin only, the codecs come from the TS', async () => {
    const seg = await fakeHls({ '/s/0.ts': SEG, '/s/1.ts': ts([0x1b, 0x0f], 3) });
    const play = await fakeHls({
        '/live/master.m3u8': (req, res) => { res.writeHead(302, { Location: '/moved/master.m3u8' }); res.end(); },
        '/moved/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=20000000\nhuge.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\nhd/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nsd.m3u8\n',
        '/moved/hd/index.m3u8': m3u8([`http://carla:pw@seg.example.com:0/s/0.ts`, 'http://seg.example.com:0/s/1.ts']),
    });
    play.routes['/moved/hd/index.m3u8'] = m3u8([`http://carla:pw@seg.example.com:${seg.port}/s/0.ts`, `http://seg.example.com:${seg.port}/s/1.ts`]);
    const rule = ruleFor({ 'play.example.com': '127.0.0.2', 'seg.example.com': '127.0.0.2' });
    try {
        const r = await openHls(new URL(`http://anna:s3cret@play.example.com:${play.port}/live/master.m3u8?token=t`), { rule, timeoutMs: 3000 });
        assert.deepStrictEqual([r.video, r.audio], ['h264', 'aac']);
        assert.deepStrictEqual(Buffer.concat(r.first), SEG);
        assert.deepStrictEqual(await bytesOf(r.out), ts([0x1b, 0x0f], 3), 'the rest follows on out, then it ends');
        assert.match((await r.done).message, /came to its end/);
        const basic = `Basic ${Buffer.from('anna:s3cret').toString('base64')}`;
        assert.deepStrictEqual(play.seen.map((x) => [x.url, x.auth]), [['/live/master.m3u8?token=t', basic], ['/moved/master.m3u8', basic], ['/moved/hd/index.m3u8', basic]],
            'the best variant at most 8 Mb/s, resolved after the redirect');
        assert.deepStrictEqual(seg.seen.map((x) => [x.path, x.auth]), [['/s/0.ts', null], ['/s/1.ts', null]], 'another origin gets no login, nor one a playlist wrote');
    } finally { seg.close(); play.close(); }
});

t('every address a playlist names is checked: private, internal, a name turned private, this server itself or not http is refused, and never reached', async () => {
    let reached = 0;
    const inside = net.createServer((c) => { reached++; c.destroy(); });
    await new Promise((ok) => inside.listen(0, '127.0.0.1', ok));
    const p = inside.address().port;
    const hls = await fakeHls({});
    const rule = ruleFor({ 'play.example.com': '127.0.0.2', 'turned.example.com': '10.0.0.5', 'meta.example.com': '169.254.169.254', 'me.example.com': '127.0.0.1' });
    const open = () => openHls(new URL(`http://play.example.com:${hls.port}/x.m3u8`), { rule, timeoutMs: 2000 });
    const INSIDE = /not on the public internet/;
    const OWN = /this OpenRestream server itself/;
    const OWN_NAME = /not on the public internet|this OpenRestream server itself/; // a name for 127.0.0.1 is refused as not public first
    try {
        for (const [named, why] of [[`http://10.0.0.5:${p}/a.ts`, INSIDE], [`http://[fd00::1]:${p}/a.ts`, INSIDE], [`http://192.168.1.20/a.ts`, INSIDE],
            [`http://localhost:${p}/a.ts`, INSIDE], ['http://camera.local/a.ts', INSIDE], ['http://turned.example.com/a.ts', INSIDE], ['http://meta.example.com/latest/meta-data', INSIDE],
            [`http://127.0.0.1:${p}/a.ts`, OWN], [`http://me.example.com:${p}/a.ts`, OWN_NAME], ['file:///etc/passwd', /not http or https/], ['rtmp://x.example.com/live/k', /not http or https/]]) {
            hls.routes['/x.m3u8'] = m3u8([named]); // as a segment
            await assert.rejects(open(), (err) => why.test(words(err)), `segment ${named}`);
            hls.routes['/x.m3u8'] = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${named}\n`; // as a variant
            await assert.rejects(open(), (err) => why.test(words(err)), `variant ${named}`);
            hls.routes['/x.m3u8'] = (req, res) => { res.writeHead(301, { Location: named }); res.end(); }; // as a redirect
            await assert.rejects(open(), (err) => why.test(words(err)), `redirect ${named}`);
        }
        assert.strictEqual(reached, 0, 'nothing inside was reached');
    } finally { inside.close(); hls.close(); }
});

t('bounded: a long redirect chain, a big playlist or segment, a server with no picture or too slow to answer is let go in words', async () => {
    let n = 0;
    const hls = await fakeHls({ '/loop.m3u8': (req, res) => { n++; res.writeHead(302, { Location: `/loop.m3u8?${n}` }); res.end(); },
        '/big.m3u8': `#EXTM3U\n#${'x'.repeat(300 * 1024)}\n`, '/bigseg.m3u8': m3u8(['big.ts']), '/big.ts': ts([0x1b], 6000),
        '/mute.m3u8': m3u8(['mute.ts']), '/mute.ts': ts([0x0f]), '/slow.m3u8': () => {}, '/404.m3u8': m3u8(['nothing.ts']) });
    const rule = ruleFor({ 'play.example.com': '127.0.0.2' });
    const open = (p, limits) => openHls(new URL(`http://play.example.com:${hls.port}${p}`), { rule, timeoutMs: 1500, limits });
    try {
        await assert.rejects(open('/loop.m3u8'), /moved more than 3 times/);
        assert.strictEqual(n, 4);
        await assert.rejects(open('/big.m3u8'), /bigger than the 256 KB OpenRestream reads/);
        await assert.rejects(open('/bigseg.m3u8', { segmentMax: 512 * 1024 }), /bigger than the 512 KB OpenRestream reads/);
        await assert.rejects(open('/mute.m3u8'), /sends no picture/);
        await assert.rejects(open('/404.m3u8'), /answered HTTP 404/);
        const at = Date.now();
        await assert.rejects(open('/slow.m3u8'), /within 2 s/);
        assert.ok(Date.now() - at < 2500);
    } finally { hls.close(); }
});

t('a server faster than ffmpeg reads fills no memory here: the next segment is fetched only once the last is taken', async () => {
    const segs = Array.from({ length: 40 }, (_, i) => `${i}.ts`);
    const routes = { '/vod.m3u8': m3u8(segs) };
    const one = ts([0x1b, 0x0f], 1500); // about 280 KB
    for (const s of segs) routes[`/${s}`] = one;
    const hls = await fakeHls(routes);
    try {
        const r = await openHls(new URL(`http://play.example.com:${hls.port}/vod.m3u8`), { rule: ruleFor({ 'play.example.com': '127.0.0.2' }), timeoutMs: 3000 });
        await sleep(300);
        const early = hls.seen.length;
        assert.ok(early <= 5, `nobody reads yet: at most the first and two more segments wait here, not all 40 (${early - 1})`);
        assert.strictEqual((await bytesOf(r.out)).length, one.length * 39, 'read, every segment comes, in order');
        assert.strictEqual(hls.seen.length, 41);
    } finally { hls.close(); }
});

t('a live playlist: it starts near the live edge, takes what is new at each reload, and a playlist that stops growing ends the pull', async () => {
    let newest = 7; // segments 0…newest are out; the playlist shows the last 6
    const routes = { '/live.m3u8': () => {} };
    routes['/live.m3u8'] = (req, res) => {
        const from = Math.max(0, newest - 5);
        res.writeHead(200);
        res.end(m3u8(Array.from({ length: newest - from + 1 }, (_, i) => `s${from + i}.ts`), { target: 1, seq: from, ended: false }));
    };
    for (let i = 0; i < 20; i++) routes[`/s${i}.ts`] = SEG;
    const hls = await fakeHls(routes);
    try {
        const r = await openHls(new URL(`http://play.example.com:${hls.port}/live.m3u8`), { rule: ruleFor({ 'play.example.com': '127.0.0.2' }), timeoutMs: 1000 });
        r.out.resume();
        const got = () => hls.seen.filter((x) => x.path.endsWith('.ts')).map((x) => x.path);
        await waitFor(() => got().length === 3, { what: 'the live edge' });
        assert.deepStrictEqual(got(), ['/s5.ts', '/s6.ts', '/s7.ts']);
        newest = 9;
        await waitFor(() => got().length === 5, { what: 'the new segments', timeoutMs: 3000 });
        assert.deepStrictEqual(got().slice(3), ['/s8.ts', '/s9.ts']);
        const err = await r.done; // no new segment for 3 target durations
        assert.match(err.message, /gained nothing for 3 s/);
    } finally { hls.close(); }
});

async function setup(env = {}) {
    const rt = await runtime({ env: { OPENRE_SOURCES: 'on', ...env } });
    const { definition: d } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    return { rt, d, fakeRuntime: { me: await rt.store.workers.get(w.id), draining: false } };
}

t('saved as a source: an HLS address is checked like any other, and its pull reaches ffmpeg on stdin, paced, with no address on its command line', async () => {
    const s = await setup({ OPENRE_SOURCES_CONNECT_MS: '2000' });
    s.rt.config.sources.egress.lookup = resolver({ 'inside.example.com': '10.0.0.5', 'play.example.com': PUBLIC_IP });
    for (const url of ['http://10.0.0.5/x.m3u8', 'https://localhost/x.m3u8', 'http://inside.example.com/x.m3u8', 'https://[::ffff:192.168.0.1]/x.m3u8']) {
        await assert.rejects(s.rt.store.sources.add(s.d, { kind: 'hls', url }), (err) => err.status === 400 && /not on the public internet/.test(err.message), url);
    }
    await assert.rejects(s.rt.store.sources.add(s.d, { kind: 'hls', url: 'rtmp://play.example.com/live/k' }), /An HLS address starts with http:\/\/ or https:\/\//);
    const hls = await fakeHls({ '/live/index.m3u8': m3u8(['a.ts'], { ended: false }), '/live/a.ts': SEG });
    const made = [];
    const spawnImpl = (cmd, args) => {
        const p = new EventEmitter();
        Object.assign(p, { args, got: [], stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        p.stdin.on('data', (c) => p.got.push(c));
        p.kill = () => p.emit('close', null);
        made.push(p);
        return p;
    };
    const pulls = createPullSessions({ rt: s.rt, runtime: s.fakeRuntime, log: silent, spawnImpl, rawUrlOf: () => 'http://127.0.0.1:1/x' });
    try {
        const src = await s.rt.store.sources.add(s.d, { kind: 'hls', url: `http://anna:s3cret@play.example.com:${hls.port}/live/index.m3u8?token=tok` });
        assert.deepStrictEqual([src.url, src.has_login], [`http://play.example.com:${hls.port}/live/index.m3u8?…`, true]);
        s.rt.config.sources.egress.isAllowed = LOOPBACK_OK;
        s.rt.config.sources.egress.lookup = resolver({ 'play.example.com': '127.0.0.2' });
        await s.rt.store.sources.want(src.id, true);
        await pulls.tick();
        await pulls.settled();
        const open = await waitFor(async () => { const o = (await s.rt.store.sessions.openFor(s.d.id))[0]; return o && o.state === 'live' ? o : null; }, { what: 'the pull is live' });
        assert.ok(pulls.has(open.id));
        const [ff] = made;
        const args = ff.args.join(' ');
        assert.match(args, /-re -protocol_whitelist pipe -f mpegts -i pipe:0/);
        assert.match(args, /-c:v copy .*-c:a copy/, 'H.264 + AAC copied');
        assert.ok(!/example\.com|127\.0\.0\.2|s3cret|tok/.test(args), 'no address, login or token on the command line');
        await waitFor(() => Buffer.concat(ff.got).equals(SEG), { what: 'the segment on ffmpeg\'s stdin' });
        assert.strictEqual(hls.seen[0].auth, `Basic ${Buffer.from('anna:s3cret').toString('base64')}`);
    } finally { pulls.close(); hls.close(); }
});

t('a real encoder\'s HLS (H.264, no sound) pulled to the session\'s readers, paced, with silence added; stopped, it ends', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    const dir = tmpDir();
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-g', '15', '-an', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0', '-hls_playlist_type', 'vod', path.join(dir, 'index.m3u8')], { stdio: 'ignore' });
    const routes = {};
    for (const f of fs.readdirSync(dir)) routes[`/cam/${f}`] = fs.readFileSync(path.join(dir, f));
    const hls = await fakeHls(routes);
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    const rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    const s = await setup({ OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '250',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20) });
    Object.assign(s.rt.config.sources.egress, { isAllowed: LOOPBACK_OK, lookup: resolver({ 'cdn.example.com': '127.0.0.2' }) });
    const ingest = createRtmpIngest({ rt: s.rt, log: silent, exit: () => {}, media: { configured: true } });
    let reader = null;
    try {
        const src = await s.rt.store.sources.add(s.d, { kind: 'hls', url: `http://cdn.example.com:${hls.port}/cam/index.m3u8` });
        await s.rt.store.sources.want(src.id, true);
        await ingest.start();
        const pulled = await waitFor(async () => { const o = (await s.rt.store.sessions.openFor(s.d.id))[0]; return o && o.state === 'live' ? o : null; }, { what: 'the HLS is pulled', timeoutMs: 10000 });
        let pictures = 0;
        let sound = 0;
        const at = Date.now();
        reader = http.get(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${pulled.id}.flv`, (res) => {
            res.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) pictures++; if (tag.type === 8) sound++; }));
        });
        await waitFor(() => pictures > 20 && sound > 20, { what: 'the pictures, with silence, reach the reader', timeoutMs: 10000 });
        assert.ok(Date.now() - at > 800, 'played as it goes (-re), not 12 s at once');
        await s.rt.store.sources.want(src.id, false);
        await waitFor(async () => (await s.rt.store.sessions.get(pulled.id)).state === 'ended', { what: 'stop ends it', timeoutMs: 5000 });
    } finally {
        if (reader) reader.destroy();
        hls.close();
        await ingest.close();
        ingest.runtime.stop();
    }
});

t.run();
