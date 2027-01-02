'use strict';
// The RTMP door for Live's keys, without media: the switch, how a key is asked of Live (cached by its hash, Live away,
// refusals, the key never in a log), the answers taken, the bounded buffer, and Live's end and the count on the API.
const assert = require('assert');
const http = require('http');
const { load } = require('../server/config');
const { createRtmpDoor, checkAnswer, definitionFor, doorOn } = require('../server/rtmp-door');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createGop, createDoorPush, enhancedOf, videoOf, isKeyframe, isVideoHeader, isEnd } = require('../workers/rtmp-door');
const { flvTag, flvParser } = require('../workers/hold-relay');
const { bootApi, runtime, request, serviceToken, manualClock, suite, OWNER } = require('./helpers');

const t = suite('rtmp-door');
const KEY = 'the-obs-key-of-slot-twelve';
const YES = { stream_ref: 'live:managed_stream:12', slot_ref: 'live:slot:3', user_ref: 'live:user:45', live_url: 'rtmp://127.0.0.1:1935/live/door-12', hold_s: 90, video: ['avc'] };

function fakeLive() {
    const f = { asks: [], answer: () => ({ status: 200, body: YES }) };
    f.fetch = async (url, opts) => {
        if (String(url).endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'tok-live', expires_in: 300 }), { status: 200 });
        f.asks.push({ url: String(url), auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
        const a = f.answer();
        if (a === 'away') throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' });
        return new Response(JSON.stringify(a.body || {}), { status: a.status });
    };
    return f;
}

function door(f, clock, lines) {
    const log = { log: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
    const config = load({ OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's', OV_LIVE_INTERNAL_URL: 'http://live.test' });
    return createRtmpDoor({ config, fetchImpl: f.fetch, now: () => clock.now(), log });
}

t('off by default; on only with the switch and a service secret', () => {
    assert.strictEqual(load({}).rtmpDoor.enabled, false);
    assert.strictEqual(createRtmpDoor({ config: load({ OPENRE_RTMP_DOOR: '1' }) }).enabled, false, 'no secret: nothing can ask Live');
    assert.strictEqual(createRtmpDoor({ config: load({ OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's' }) }).enabled, true);
    assert.strictEqual(createRtmpDoor({ config: load({ OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's' }) }).places, false, 'the places from the door: off by default');
    assert.strictEqual(createRtmpDoor({ config: load({ OPENRE_RTMP_DOOR_PLACES: '1', OV_OAUTH_CLIENT_SECRET: 's' }) }).places, false, 'and never without the door');
    assert.strictEqual(createRtmpDoor({ config: load({ OPENRE_RTMP_DOOR: '1', OPENRE_RTMP_DOOR_PLACES: '1', OV_OAUTH_CLIENT_SECRET: 's' }) }).places, true);
});

t('the places of a door stream: its stream is found by Live\'s stream_ref, active, and for the Live user it names', async () => {
    const rt = await runtime();
    const { store } = rt;
    const mk = async (slot, refs = []) => (await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: `Slot ${slot}`,
        external_refs: [{ service: 'live', type: 'managed_stream', id: slot }, ...refs] })).definition;
    const twelve = await mk('12', [{ service: 'live', type: 'user', id: '45' }]);
    const thirteen = await mk('13');
    assert.strictEqual((await definitionFor(store, YES)).id, twelve.id);
    assert.strictEqual(await definitionFor(store, { ...YES, user_ref: 'live:user:46' }), null, 'another Live user: never their places');
    assert.strictEqual(await definitionFor(store, { ...YES, user_ref: null }), null, 'no user named for a stream that names one');
    assert.strictEqual((await definitionFor(store, { ...YES, stream_ref: 'live:managed_stream:13', user_ref: null })).id, thirteen.id);
    for (const stream_ref of ['live:managed_stream:14', 'live:slot:12', 'tools:managed_stream:12', 'live:managed_stream:012', 'live:managed_stream:12:x']) {
        assert.strictEqual(await definitionFor(store, { ...YES, stream_ref }), null, stream_ref);
    }
    await store.definitions.update(thirteen.id, { state: 'disabled' });
    assert.strictEqual(await definitionFor(store, { ...YES, stream_ref: 'live:managed_stream:13' }), null, 'not an inactive stream');
});

t('a key is asked of Live once a minute, with the token and the address; the key is never in a log', async () => {
    const f = fakeLive();
    const clock = manualClock();
    const lines = [];
    const d = door(f, clock, lines);
    const a = await d.ask(KEY, '203.0.113.7');
    assert.deepStrictEqual(a, { ok: true, answer: YES });
    assert.deepStrictEqual(f.asks[0], { url: 'http://live.test/internal/openre/rtmp-key', auth: 'Bearer tok-live', body: { key: KEY, address: '203.0.113.7' } });
    clock.advance(59000);
    assert.strictEqual((await d.ask(KEY, '203.0.113.7')).ok, true);
    assert.strictEqual(f.asks.length, 1, 'cached for 60 s');
    clock.advance(1000);
    await d.ask(KEY, '203.0.113.7');
    assert.strictEqual(f.asks.length, 2, 'asked again after 60 s');
    await d.ask(KEY, '198.51.100.9');
    assert.strictEqual(f.asks.length, 3, 'another address is asked of Live (a banned address is Live\'s to say)');
    clock.advance(60000);
    await Promise.all([d.ask(KEY, '203.0.113.7'), d.ask(KEY, '203.0.113.7')]);
    assert.strictEqual(f.asks.length, 4, 'two publishes at once: one question');
    f.answer = () => ({ status: 200, body: { ...YES, live_url: 'rtmp://example.com/live/x' } });
    clock.advance(60000);
    assert.deepStrictEqual(await d.ask(KEY, '203.0.113.7'), { ok: false, error: 'bad_answer' });
    assert.ok(lines.length && lines.every(l => !l.includes(KEY)), lines.join('\n'));
});

t('Live away: the last yes for that key counts for 10 minutes; a no ends it', async () => {
    const f = fakeLive();
    const clock = manualClock();
    const d = door(f, clock, []);
    assert.deepStrictEqual(await d.ask('never-seen', '1.2.3.4').then(r => (f.answer = () => 'away', r.ok)), true);
    assert.deepStrictEqual(await d.ask('other-key', '1.2.3.4'), { ok: false, error: 'live_away' }, 'no yes before: refused');
    clock.advance(9 * 60000);
    assert.deepStrictEqual(await d.ask('never-seen', '1.2.3.4'), { ok: true, answer: YES, stale: true });
    clock.advance(60000);
    assert.deepStrictEqual(await d.ask('never-seen', '1.2.3.4'), { ok: false, error: 'live_away' }, 'after 10 minutes: refused');
    f.answer = () => ({ status: 200, body: YES });
    await d.ask('banned-later', '1.2.3.4');
    clock.advance(60000);
    f.answer = () => ({ status: 403 });
    assert.deepStrictEqual(await d.ask('banned-later', '1.2.3.4'), { ok: false, error: 'refused_by_live' });
    f.answer = () => 'away';
    clock.advance(60000);
    assert.deepStrictEqual(await d.ask('banned-later', '1.2.3.4'), { ok: false, error: 'live_away' }, 'a ban is not undone by Live being away');
    f.answer = () => ({ status: 404 });
    assert.deepStrictEqual(await d.ask('nobody', '1.2.3.4'), { ok: false, error: 'unknown_key' });
});

t('Live ends a stream: its answers are forgotten, and a ban holds at the next publish', async () => {
    const f = fakeLive();
    const clock = manualClock();
    const d = door(f, clock, []);
    assert.strictEqual((await d.ask(KEY, '1.2.3.4')).ok, true);
    d.forget(YES.stream_ref);
    f.answer = () => ({ status: 403 });
    assert.deepStrictEqual(await d.ask(KEY, '1.2.3.4'), { ok: false, error: 'refused_by_live' }, 'asked again at once');
    f.answer = () => 'away';
    assert.deepStrictEqual(await d.ask(KEY, '1.2.3.4'), { ok: false, error: 'refused_by_live' }, 'the no counts its minute');
    clock.advance(60000);
    assert.deepStrictEqual(await d.ask(KEY, '1.2.3.4'), { ok: false, error: 'live_away' }, 'then no yes is left to fall back on');
});

t('only a plain RTMP address on this machine is taken from Live', () => {
    assert.strictEqual(checkAnswer(YES).live_url, YES.live_url);
    assert.strictEqual(checkAnswer({ ...YES, hold_s: 99999 }).hold_s, 3600);
    assert.strictEqual(checkAnswer({ ...YES, hold_s: undefined }).hold_s, 120);
    for (const live_url of ['rtmp://10.0.0.5/live/x', 'rtmps://127.0.0.1/live/x', 'http://127.0.0.1/live/x', 'rtmp://u:p@127.0.0.1/live/x', 'rtmp://127.0.0.1/live/x?k=1', '']) {
        assert.strictEqual(checkAnswer({ ...YES, live_url }), null, live_url);
    }
    assert.strictEqual(checkAnswer({ ...YES, stream_ref: 'a/b' }), null);
    assert.deepStrictEqual(checkAnswer({ ...YES, video: undefined }).video, ['avc'], 'Live says nothing: H.264 only');
    assert.deepStrictEqual(checkAnswer({ ...YES, video: ['hevc', 'vp9', 'x', 'avc'] }).video, ['avc', 'hevc'], 'only what the door passes on');
    assert.deepStrictEqual(checkAnswer({ ...YES, video: ['vp9'] }).video, ['avc']);
});

// Tags as node-media-server passes them on: it takes OBS's FourCC off HEVC (id 12) and AV1 (id 13).
const V = (...bytes) => ({ type: 9, ts: 0, data: Buffer.from(bytes) });
const meta = (codecid) => {
    const n = Buffer.alloc(8);
    n.writeDoubleBE(codecid);
    return { type: 18, ts: 0, data: Buffer.concat([Buffer.from('\x02\x00\x0aonMetaData\x08\x00\x00\x00\x01\x00\x0cvideocodecid\x00', 'latin1'), n, Buffer.from([0, 0, 9])]) };
};

t('enhanced RTMP: HEVC and AV1 get their FourCC back; sequence starts, key frames and ends are known in both forms', () => {
    const hevcHead = enhancedOf(V(0x1c, 0, 0, 0, 0, 0xaa, 0xbb));
    assert.deepStrictEqual([...hevcHead.data], [0x90, ...Buffer.from('hvc1'), 0xaa, 0xbb], 'sequence start: key, packet type 0');
    const hevcKey = enhancedOf(V(0x1c, 1, 0, 0, 0x21, 0xcc));
    assert.deepStrictEqual([...hevcKey.data], [0x91, ...Buffer.from('hvc1'), 0, 0, 0x21, 0xcc], 'HEVC frames keep their composition time');
    const av1Inter = enhancedOf(V(0x2d, 1, 0, 0, 0, 0xdd));
    assert.deepStrictEqual([...av1Inter.data], [0xa1, ...Buffer.from('av01'), 0xdd], 'AV1 frames have none');
    assert.deepStrictEqual([...enhancedOf(V(0x1c, 2, 0, 0, 0)).data], [0x92, ...Buffer.from('hvc1')]);
    const avc = V(0x17, 1, 0, 0, 0, 0xee);
    assert.strictEqual(enhancedOf(avc), avc, 'H.264 as it is');
    assert.deepStrictEqual([hevcHead, hevcKey, av1Inter].map(x => [isVideoHeader(x), isKeyframe(x)]), [[true, false], [false, true], [false, false]]);
    assert.deepStrictEqual([isVideoHeader(V(0x17, 0)), isKeyframe(avc), isKeyframe(V(0x27, 1)), isEnd(V(0x17, 2))], [true, true, false, true]);
    assert.strictEqual(isKeyframe(V(0xd1, ...Buffer.from('hvc1'))), false, 'an enhanced command frame (type 5) is no key frame');
    assert.deepStrictEqual([isEnd(V(0x92, ...Buffer.from('hvc1'))), isEnd(V(0x91, 2))], [true, false]);
    assert.deepStrictEqual([videoOf(avc), videoOf(hevcKey), videoOf(av1Inter), videoOf(V(0x22, 0)), videoOf({ type: 8, data: Buffer.from([0xaf, 1]) })], ['avc', 'hevc', 'av1', 'other', null]);
    // OBS's metadata names the video (a number, or the FourCC as a number): VP9 never reaches the door as frames.
    assert.deepStrictEqual([7, 12, Buffer.from('vp09').readUInt32BE(), Buffer.from('av01').readUInt32BE(), 4].map(n => videoOf(meta(n))), ['avc', 'hevc', 'vp9', 'av1', 'other']);
});

/** A publisher's loopback FLV of these tags (then it stays open), and an ffmpeg that is never there. */
async function fakeSource(tags) {
    const source = http.createServer((_req, res) => { res.writeHead(200); res.write(Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0])); for (const x of tags) res.write(flvTag(x.type, x.ts, x.data)); });
    await new Promise(r => source.listen(0, '127.0.0.1', r));
    const written = [];
    const spawnImpl = () => {
        const p = new EventEmitter();
        p.stdin = new PassThrough();
        p.stdin.on('data', (c) => written.push(c));
        p.kill = () => {};
        p.stdin.on('finish', () => setImmediate(() => p.emit('exit', 0)));
        return p;
    };
    return { url: `http://127.0.0.1:${source.address().port}/raw/live/x.flv`, written, spawnImpl, close: () => { source.closeAllConnections(); source.close(); } };
}

t('video Live\'s server cannot take, or no picture: refused in plain words, nothing pushed, never a silent wait', async () => {
    const config = load({ OPENRE_RTMP_DOOR: '1' });
    const cases = [
        { tags: [meta(Buffer.from('vp09').readUInt32BE())], video: ['avc', 'hevc'], want: { reason: 'video_not_taken', video: 'vp9', words: /cannot take VP9 video yet\. In OBS, pick an H\.264 encoder: Settings, Output, Video Encoder/ } },
        { tags: [V(0x1c, 0, 0, 0, 0, 1), V(0x1c, 1, 0, 0, 0, 2)], video: ['avc'], want: { reason: 'video_not_taken', video: 'hevc', words: /HEVC \(H\.265\)/ } },
        { tags: [{ type: 8, ts: 0, data: Buffer.from([0xaf, 1, 0]) }], video: ['avc'], want: { reason: 'no_picture', video: null, words: /^No picture reached OpenVibe\.Live\./ } },
    ];
    for (const c of cases) {
        // Only the case without a picture waits for the timer; the others are refused by their tags (under load the
        // source's first bytes can take longer than 150 ms).
        config.rtmpDoor.noPictureMs = c.want.reason === 'no_picture' ? 150 : 5000;
        const src = await fakeSource(c.tags);
        const why = [];
        const push = createDoorPush({ rawUrl: src.url, liveUrl: 'rtmp://127.0.0.1:1937/live/x', holdS: 60, video: c.video, config, log: { log() {}, warn() {} }, spawnImpl: src.spawnImpl, onRefused: (w) => why.push(w) });
        try {
            push.start();
            const t0 = Date.now();
            while (!why.length && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 20));
            assert.strictEqual(why.length, 1, c.want.reason);
            assert.deepStrictEqual([why[0].reason, why[0].video], [c.want.reason, c.want.video]);
            assert.match(why[0].words, c.want.words);
            assert.strictEqual(src.written.length, 0, 'nothing went to Live\'s server');
        } finally { push.end(); src.close(); }
    }
});

t('HEVC that Live\'s server takes goes on as enhanced RTMP, from its key frame', async () => {
    const src = await fakeSource([V(0x1c, 0, 0, 0, 0, 0xaa), V(0x1c, 1, 0, 0, 0, 0xbb), V(0x2c, 1, 0, 0, 0, 0xcc)]);
    const config = load({ OPENRE_RTMP_DOOR: '1' });
    const push = createDoorPush({ rawUrl: src.url, liveUrl: 'rtmp://127.0.0.1:1937/live/x', holdS: 60, video: ['avc', 'hevc'], config, log: { log() {}, warn() {} }, spawnImpl: src.spawnImpl, onRefused: () => assert.fail('refused') });
    try {
        push.start();
        const t0 = Date.now();
        while (push.stats().buffered_bytes < 2 && Date.now() - t0 < 2000) await new Promise(r => setTimeout(r, 20));
        await new Promise(r => setTimeout(r, 50));
        const out = [];
        flvParser((x) => out.push(x.data[0].toString(16) + x.data.subarray(1, 5).toString('latin1')))(Buffer.concat(src.written));
        assert.deepStrictEqual(out, ['90hvc1', '91hvc1', 'a1hvc1'], 'the header, then the key frame and the next');
        assert.strictEqual(push.stats().video, 'hevc');
    } finally { push.end(); src.close(); }
});

t('Live is told of a refusal with its token, once a minute a stream and reason', async () => {
    const f = fakeLive();
    const clock = manualClock();
    const d = door(f, clock, []);
    f.answer = () => ({ status: 200 });
    const why = { reason: 'video_not_taken', video: 'hevc', words: 'OpenVibe.Live cannot take HEVC (H.265) video yet.' };
    assert.strictEqual(await d.refused(YES.stream_ref, why), true);
    assert.deepStrictEqual(f.asks, [{ url: 'http://live.test/internal/openre/rtmp-door/refused', auth: 'Bearer tok-live', body: { stream_ref: YES.stream_ref, ...why } }]);
    clock.advance(59000);
    assert.strictEqual(await d.refused(YES.stream_ref, why), false, 'OBS reconnecting: not told again within the minute');
    assert.strictEqual(await d.refused('live:managed_stream:13', why), true, 'another stream is');
    clock.advance(1000);
    f.answer = () => 'away';
    assert.strictEqual(await d.refused(YES.stream_ref, why), false, 'Live away: not heard, and nothing throws');
    assert.strictEqual(f.asks.length, 3);
});

t('the buffer keeps the frames since the key frame, at most its time and bytes, then none until the next key frame', () => {
    const c = load({}).rtmpDoor;
    assert.deepStrictEqual([c.bufferMs, c.bufferBytes], [12000, 16 * 1024 * 1024], 'OBS\'s own key frame interval (250 frames, 8.3 s at 30 fps) fits');
    const gop = createGop({ maxMs: 6000, maxBytes: 12 * 1024 * 1024 });
    const frame = (ts, key, size = 1000) => ({ type: 9, ts, data: Buffer.concat([Buffer.from([key ? 0x17 : 0x27, 1]), Buffer.alloc(size)]) });
    assert.strictEqual(gop.add(frame(0, false)), false, 'nothing before a key frame');
    gop.add(frame(40, true));
    for (let ts = 80; ts <= 6040; ts += 40) gop.add(frame(ts, false));
    assert.strictEqual(gop.frames()[0].ts, 40);
    assert.strictEqual(gop.ms(), 6000);
    assert.strictEqual(gop.add(frame(6080, false)), false, 'over 6 s: dropped');
    assert.strictEqual(gop.frames().length, 0);
    assert.strictEqual(gop.add(frame(6120, false)), false, 'and none until the next key frame');
    gop.add(frame(6160, true));
    for (let i = 1; i <= 12; i++) gop.add(frame(6160 + i, false, 1024 * 1024));
    assert.ok(gop.bytes() <= 12 * 1024 * 1024 && gop.frames().length === 0, '12 MB: dropped');
});

t('what the buffer costs with 20 streams: OBS\'s 250-frame key frame interval at 30 fps and 6 Mb/s', () => {
    const c = load({}).rtmpDoor;
    const frame = 6e6 / 8 / 30; // 25 kB a frame
    const gops = Array.from({ length: 20 }, () => createGop({ maxMs: c.bufferMs, maxBytes: c.bufferBytes }));
    global.gc?.();
    const before = process.memoryUsage().arrayBuffers;
    const cpu = process.cpuUsage();
    for (let i = 0; i < 250; i++) { // the whole interval, just before its next key frame: the most it keeps
        for (const g of gops) g.add({ type: 9, ts: Math.round(i * 1000 / 30), data: Buffer.concat([Buffer.from([i ? 0x27 : 0x17, 1]), Buffer.alloc(frame)]) });
    }
    const kept = gops.reduce((n, g) => n + g.bytes(), 0);
    const used = process.memoryUsage().arrayBuffers - before;
    const ms = (process.cpuUsage(cpu).user + process.cpuUsage(cpu).system) / 1000;
    console.log(`  20 streams keep ${(kept / 1048576).toFixed(0)} MB (${(used / 1048576).toFixed(0)} MB more buffers), ${gops[0].ms()} ms each; keeping 8.3 s of frames took ${ms.toFixed(0)} ms of processor`);
    assert.ok(gops.every(g => g.frames().length === 250 && g.ms() >= 8266), 'each keeps the whole 250-frame interval');
    assert.ok(kept <= 20 * c.bufferBytes && kept < 200 * 1048576, `${kept} bytes`);
});

t('Live away longer than hold_s: tried again and again, then OBS is closed; the address is never logged', async () => {
    const source = http.createServer((_req, res) => { res.writeHead(200); res.write(Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0])); });
    await new Promise(r => source.listen(0, '127.0.0.1', r));
    const clock = manualClock();
    const spawned = [];
    const spawnImpl = (_cmd, args) => {
        const p = new EventEmitter();
        p.stdin = new PassThrough();
        p.kill = () => {};
        spawned.push(args);
        setImmediate(() => p.emit('exit', 1)); // Live's server is not there
        return p;
    };
    const config = load({ OPENRE_RTMP_DOOR: '1' });
    Object.assign(config.rtmpDoor, { retryMs: 20, retryMaxMs: 20, retrySpreadMs: 0 });
    const lines = [];
    const log = { log: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
    let gaveUp = 0;
    const push = createDoorPush({ rawUrl: `http://127.0.0.1:${source.address().port}/raw/live/x.flv`, liveUrl: 'rtmp://127.0.0.1:1937/live/secret-name', holdS: 10, config, log, spawnImpl, now: () => clock.now(), onGiveUp: () => { gaveUp++; } });
    try {
        push.start();
        await new Promise(r => setTimeout(r, 200));
        assert.ok(spawned.length >= 3, `tried again (${spawned.length})`);
        assert.ok(spawned.every(a => a.includes('-c') && a[a.indexOf('-c') + 1] === 'copy'), 'no encode');
        assert.strictEqual(push.stats().away, true);
        assert.strictEqual(gaveUp, 0);
        clock.advance(10001);
        await new Promise(r => setTimeout(r, 100));
        assert.strictEqual(gaveUp, 1);
        assert.ok(lines.length && lines.every(l => !l.includes('secret-name')), lines.join('\n'));
    } finally { push.end(); source.closeAllConnections(); source.close(); }
});

t('the API: Live ends a stream in the door on each ingest worker, and health and metrics count them', async () => {
    const ends = [];
    const worker = http.createServer((req, res) => { ends.push(`${req.method} ${req.url}`); res.end(JSON.stringify({ ended: 1 })); });
    await new Promise(r => worker.listen(0, '127.0.0.1', r));
    const api = await bootApi({ env: { OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 'test-secret' } });
    try {
        const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest' });
        await api.rt.store.workers.setEndpoints(w.id, { flvPort: worker.address().port, door_streams: 2 });
        const live = serviceToken('live', ['openre.session.end']);
        const path = '/internal/rtmp-door/live:managed_stream:12/end';
        assert.strictEqual((await request(api.base, 'POST', path)).status, 401);
        assert.strictEqual((await request(api.base, 'POST', path, { token: serviceToken('tools', ['openre.session.read']) })).status, 403);
        assert.strictEqual((await request(api.base, 'POST', path, { token: live, headers: { 'X-Forwarded-For': '198.51.100.1' } })).status, 404, 'never from outside');
        assert.strictEqual((await request(api.base, 'POST', '/internal/rtmp-door/a%2Fb/end', { token: live })).status, 400);
        const r = await request(api.base, 'POST', path, { token: live });
        assert.deepStrictEqual([r.status, r.body], [200, { ended: 1 }]);
        assert.deepStrictEqual(ends, ['POST /door/live%3Amanaged_stream%3A12/end']);
        assert.deepStrictEqual((await request(api.base, 'GET', '/api/health')).body.rtmp_door, { on: true, streams: 2 });
        assert.match((await request(api.base, 'GET', '/metrics')).text, /openre_rtmp_door_streams 2/);
    } finally {
        await api.close();
        worker.close();
    }
    const off = await bootApi();
    try {
        assert.strictEqual((await request(off.base, 'GET', '/api/health')).body.rtmp_door, undefined);
        assert.strictEqual((await request(off.base, 'POST', '/internal/rtmp-door/x/end', { token: serviceToken('live', ['openre.session.end']) })).status, 404);
    } finally { await off.close(); }
});

t('the door switched on but left off (no service secret, or a restore drill): health, metrics and the routes say nothing of a door', async () => {
    const cases = [['no service secret', { OPENRE_RTMP_DOOR: '1' }], ['a restore drill', { OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 'test-secret', OPENRE_DRILL: '1' }]];
    for (const [why, env] of cases) {
        // The worker reads the same answer: it leaves the door off.
        assert.strictEqual(createRtmpDoor({ config: load(env) }).enabled, false, why);
        assert.strictEqual(doorOn(load(env)), false, why);
        const api = await bootApi({ env });
        try {
            const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest' });
            await api.rt.store.workers.setEndpoints(w.id, { flvPort: 1, door_streams: 2 });
            const health = (await request(api.base, 'GET', '/api/health')).body;
            assert.strictEqual(health.status, 'ok', why);
            assert.ok(!('rtmp_door' in health), `${why}: health says nothing about a door (${JSON.stringify(health.rtmp_door)})`);
            assert.doesNotMatch((await request(api.base, 'GET', '/metrics')).text, /rtmp_door/, `${why}: nor the metrics`);
            const end = await request(api.base, 'POST', '/internal/rtmp-door/live:managed_stream:12/end', { token: serviceToken('live', ['openre.session.end']) });
            assert.notStrictEqual(end.status, 200, `${why}: no door to end a stream in`);
        } finally { await api.close(); }
    }
});

t('a stream in the door feeds its places: Live\'s feed of it is refused, no place gets it twice', async () => {
    const api = await bootApi({ env: { OPENRE_LIVE_FEED: 'on', OPENRE_RTMP_DOOR: '1', OPENRE_RTMP_DOOR_PLACES: '1', OV_OAUTH_CLIENT_SECRET: 'test-secret' } });
    try {
        const { store } = api.rt;
        const { definition } = await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: 'Slot 12', external_refs: [{ service: 'live', type: 'managed_stream', id: '12' }] });
        await store.outputs.createDestination(definition.id, { platform: 'custom', name: 'one', server_url: 'rtmp://127.0.0.1:1/app', stream_key: 'fixture-dest' });
        const as = { token: serviceToken('live', ['openre.stream.write']), headers: { 'X-OV-Subject': OWNER } };
        const announce = () => request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: '12', live_stream_id: '9101', codecs: { video: { codecs: [{}], encodings: [{}] } } } });
        assert.strictEqual((await announce()).body.code, 'openre.worker_unavailable', 'without the door: Live\'s feed is taken (no WebRTC worker here)');
        const w = await store.workers.register({ kind: 'rtmp-ingest' });
        const a = await store.sessions.admit({ definition, key: null, protocol: 'rtmp', worker: w, source: 'door' });
        const r = await announce();
        assert.deepStrictEqual([r.status, r.body.code], [409, 'openre.feed_in_door']);
        await store.sessions.finish(a.session.id, { reason: 'publisher_disconnected' });
        assert.strictEqual((await announce()).body.code, 'openre.worker_unavailable', 'the door stream gone: Live\'s feed again');
        // The gap: Live's feed session ended, the door's session starts at the worker's next beat. The worker lists the
        // slot of its waiting door stream; Live's feed of that slot is refused meanwhile, of another slot it is not.
        await store.workers.setEndpoints(w.id, { flvPort: 1, door_streams: 1, door_waiting: ['live:managed_stream:13'] });
        assert.strictEqual((await announce()).body.code, 'openre.worker_unavailable', 'another slot waits: not this one');
        await store.workers.setEndpoints(w.id, { flvPort: 1, door_streams: 2, door_waiting: ['live:managed_stream:12', 'live:managed_stream:13'] });
        const waiting = await announce();
        assert.deepStrictEqual([waiting.status, waiting.body.code], [409, 'openre.feed_in_door'], 'a door stream of the slot waits for its session');
        await store.workers.lose(w.id, 'test');
        assert.strictEqual((await announce()).body.code, 'openre.worker_unavailable', 'the worker gone: nothing waits any more');
    } finally { await api.close(); }
});

t.run();
