'use strict';
// The RTMP door for Live's keys, without media: the switch, how a key is asked of Live (cached by its hash, Live away,
// refusals, the key never in a log), the answers taken, the bounded buffer, and Live's end and the count on the API.
const assert = require('assert');
const http = require('http');
const { load } = require('../server/config');
const { createRtmpDoor, doorEnabled, checkAnswer } = require('../server/rtmp-door');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createGop, createDoorPush } = require('../workers/rtmp-door');
const { bootApi, request, serviceToken, manualClock, suite } = require('./helpers');

const t = suite('rtmp-door');
const KEY = 'the-obs-key-of-slot-twelve';
const YES = { stream_ref: 'live:managed_stream:12', slot_ref: 'live:slot:3', user_ref: 'live:user:45', live_url: 'rtmp://127.0.0.1:1935/live/door-12', hold_s: 90 };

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
});

t('the buffer keeps the frames since the key frame, at most its time and bytes, then none until the next key frame', () => {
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
    config.rtmpDoor.retryMs = 20;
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
    const api = await bootApi({ env: { OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's' } });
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

t('health-effective-switch: the API says the door is on only when the ingest worker has it on', async () => {
    // The switch alone (no service secret) leaves the worker's door off: the API must not say "on" either.
    assert.strictEqual(doorEnabled(load({ OPENRE_RTMP_DOOR: '1' })), false);
    assert.strictEqual(doorEnabled(load({ OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's', OPENRE_DRILL: '1' })), false, 'never in a drill');
    assert.strictEqual(doorEnabled(load({ OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's' })), true);
    for (const cfg of [load({ OPENRE_RTMP_DOOR: '1' }), load({ OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 's' })]) {
        assert.strictEqual(createRtmpDoor({ config: cfg }).enabled, doorEnabled(cfg), 'worker and API read the same answer');
    }
    const api = await bootApi({ env: { OPENRE_RTMP_DOOR: '1' } });
    try {
        const health = (await request(api.base, 'GET', '/api/health')).body;
        assert.strictEqual(health.status, 'ok');
        assert.strictEqual(health.rtmp_door, undefined, 'no secret: no door field');
        assert.doesNotMatch((await request(api.base, 'GET', '/metrics')).text, /openre_rtmp_door_streams/);
        assert.strictEqual((await request(api.base, 'POST', '/internal/rtmp-door/x/end', { token: serviceToken('live', ['openre.session.end']) })).status, 404);
    } finally { await api.close(); }
});

t.run();
