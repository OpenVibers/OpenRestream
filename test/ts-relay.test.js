'use strict';
// Live's one feed for a JSMPEG stream: Live's MPEG-TS tap (here a stand-in that writes packets in odd-sized pieces) is
// read once by the WebRTC worker and handed on in whole packets at its loopback /feed/<session>.ts, which is the
// session's playback; a redirect is never followed. No ffmpeg and no mediasoup.
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { createTsRelay } = require('../workers/webrtc/ts-relay');
const { createWebrtc } = require('../workers/webrtc');
const { bootApi, request, serviceToken, freePort, waitFor, suite, silent, outboxEnvelopes, OWNER } = require('./helpers');

const t = suite('ts-relay');
const packet = (n) => { const b = Buffer.alloc(188, n & 0xff); b[0] = 0x47; return b; };
let tap;
let tapPort;
let pieces = 0;
const listeners = new Set();

/** Live's stand-in: /tap/ok.ts sends packets cut at 100 bytes, /tap/moved.ts redirects there, /tap/gone.ts is 404. */
t('setup: the stand-in tap', async () => {
    tap = http.createServer((req, res) => {
        if (req.url === '/tap/moved.ts') { res.writeHead(302, { Location: '/tap/ok.ts' }); return res.end(); }
        if (req.url !== '/tap/ok.ts') { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        listeners.add(res);
        res.on('close', () => listeners.delete(res));
        return undefined;
    });
    await new Promise(r => tap.listen(0, '127.0.0.1', r));
    tapPort = tap.address().port;
});
function send(count) {
    const all = Buffer.concat(Array.from({ length: count }, (_, i) => packet(pieces + i)));
    pieces += count;
    for (let i = 0; i < all.length; i += 100) for (const res of listeners) res.write(all.subarray(i, i + 100));
}
const reader = (url) => new Promise((resolve, reject) => {
    const got = { status: 0, bytes: Buffer.alloc(0) };
    const req = http.get(url, (res) => { got.status = res.statusCode; res.on('data', (c) => { got.bytes = Buffer.concat([got.bytes, c]); }); resolve({ got, req }); });
    req.on('error', reject);
});
const whole = (b) => b.length > 0 && b.length % 188 === 0 && Array.from({ length: b.length / 188 }, (_, i) => b[i * 188]).every(x => x === 0x47);

t('the relay hands on whole packets only, to a reader that joined late as well', async () => {
    const relay = createTsRelay({ url: `http://127.0.0.1:${tapPort}/tap/ok.ts` });
    relay.attach();
    await waitFor(() => listeners.size === 1, { what: 'the relay reading' });
    const sink = () => { const out = new EventEmitter(); return { bytes: Buffer.alloc(0), writableLength: 0, write(c) { this.bytes = Buffer.concat([this.bytes, c]); }, end() {}, destroy() {}, on: out.on.bind(out) }; };
    const early = sink();
    relay.subscribe(early);
    send(5);
    await waitFor(() => early.bytes.length === 5 * 188, { what: 'five packets' });
    assert.ok(whole(early.bytes));
    // A piece of a packet is on its way when the next reader joins: it gets the following whole packets only.
    for (const res of listeners) res.write(packet(99).subarray(0, 50));
    await new Promise(r => setTimeout(r, 50));
    const late = sink();
    relay.subscribe(late);
    for (const res of listeners) res.write(Buffer.concat([packet(99).subarray(50), packet(100), packet(101)]));
    await waitFor(() => late.bytes.length === 3 * 188, { what: 'the late reader\'s packets' });
    assert.ok(whole(late.bytes));
    assert.strictEqual(early.bytes.length, 8 * 188);
    assert.ok(relay.lastSourceAt() > 0 && relay.reading());
    relay.close();
    assert.strictEqual(relay.reading(), false);
});

t('a redirect is not followed and a 404 is no source', async () => {
    for (const path of ['/tap/moved.ts', '/tap/gone.ts']) {
        const relay = createTsRelay({ url: `http://127.0.0.1:${tapPort}${path}` });
        relay.attach();
        await waitFor(() => !relay.reading(), { what: `${path} not read` });
        assert.strictEqual(relay.lastSourceAt(), 0);
        relay.close();
    }
});

/**
 * The API and a WebRTC worker (a stand-in SFU) taking Live's tap; a stream on Live slot `slot` with one destination.
 * hold: the stream's own (server/hold.js); minuteMs: how long one of its minutes is here.
 */
async function feedOn(slot, env, { hold, minuteMs } = {}) {
    const egress = await freePort();
    const api = await bootApi({ env: {
        OPENRE_LIVE_FEED: 'on', OPENRE_LIVE_FEED_SOURCES: `127.0.0.1:${tapPort}`, OPENRE_LIVE_LINK: 'off', OPENRE_THUMBNAILS: 'off',
        OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '60000',
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20), ...env,
    } });
    const sfu = Object.assign(new EventEmitter(), { available: true, init: async () => {}, setAnnouncedIp() {}, closeSession() {}, closeAll() {}, getViewerCount: () => 0, findProducerByKind: () => null, hasProducers: () => false, getProducers: () => [], closePlainConsumer() {} });
    const worker = createWebrtc({ rt: api.rt, log: silent, exit: () => {}, sfuImpl: sfu });
    await worker.start();
    if (minuteMs) api.rt.config.hold.minuteMs = minuteMs;
    const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: `Slot ${slot}`, external_refs: [{ service: 'live', type: 'managed_stream', id: slot }] });
    if (hold) await api.rt.store.definitions.update(definition.id, { hold });
    await api.rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmp://127.0.0.1:1/app', stream_key: 'fixture-dest-key' });
    const as = { token: serviceToken('live', ['openre.stream.write', 'openre.session.read', 'openre.session.end']), headers: { 'X-OV-Subject': OWNER } };
    const r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: slot, live_stream_id: '9102', source: { kind: 'mpegts', url: `http://127.0.0.1:${tapPort}/tap/ok.ts` } } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const id = r.body.feed.session_id;
    await waitFor(() => listeners.size === 1, { what: 'the worker reading Live\'s tap' });
    const session = async () => (await request(api.base, 'GET', `/api/v1/sessions/${id}`, as)).body.session;
    const close = async () => {
        await worker.runtime.stop();
        await worker.close();
        // A closed worker neither reads Live's tap nor asks for it again (the next test's stand-in starts empty).
        for (const sess of worker.sessions()) {
            if (!sess.relay) continue;
            assert.strictEqual(sess.relay.reading(), false, 'Live\'s tap is not read');
            assert.strictEqual(sess.timers.size, 0, 'nor asked for again');
        }
        await waitFor(() => listeners.size === 0, { what: 'Live\'s tap let go by the closed worker', timeoutMs: 5000 });
        await api.close();
    };
    return { api, worker, as, id, session, close };
}
const drop = () => { for (const res of listeners) res.destroy(); };

t('through the WebRTC worker: a jsmpeg session whose playback is the worker\'s own copy; a lost source is held and comes back', async () => {
    const f = await feedOn('82', { OPENRE_HOLD: 'on', OPENRE_HOLD_STALL_MS: '500', OPENRE_WEBRTC_MEDIA_STALL_MS: '8000' });
    const pb = (await request(f.api.base, 'GET', `/api/v1/sessions/${f.id}/playback`, f.as)).body;
    const copy = (pb.playback || pb).jsmpeg.tap_internal_url;
    assert.strictEqual(copy, `http://127.0.0.1:${f.worker.endpoints().egressPort}/feed/${f.id}.ts`);
    const { got, req } = await reader(copy);
    assert.strictEqual(got.status, 200);
    send(3);
    await waitFor(async () => (await f.session()).state === 'live', { what: 'live on the first packets' });
    await waitFor(() => got.bytes.length === 3 * 188, { what: 'three packets through the copy' });
    assert.ok(whole(got.bytes));
    assert.strictEqual((await f.session()).protocol, 'jsmpeg');
    assert.strictEqual((await fetch(`http://127.0.0.1:${f.worker.endpoints().egressPort}/feed/${f.id}.flv`)).status, 404, 'not as another kind');
    // Live's tap goes away without an end: held (the reader keeps its connection), asked for again, and back.
    drop();
    await waitFor(async () => (await f.session()).media_info.source_lost_at, { what: 'the source held as lost' });
    assert.strictEqual((await f.session()).state, 'live');
    await waitFor(() => listeners.size === 1, { what: 'Live\'s tap asked for again', timeoutMs: 8000 });
    send(2);
    await waitFor(async () => (await f.session()).media_info.source_lost_at === null, { what: 'the source back' });
    await waitFor(() => got.bytes.length === 5 * 188, { what: 'the same reader goes on' });
    req.destroy();
    await request(f.api.base, 'POST', `/api/v1/sessions/${f.id}/end`, f.as);
    drop();
    await f.close();
});

t('without a hold, a source that stops ends the feed', async () => {
    const f = await feedOn('83', { OPENRE_WEBRTC_MEDIA_STALL_MS: '4000' });
    send(2);
    await waitFor(async () => (await f.session()).state === 'live', { what: 'live' });
    drop();
    await waitFor(async () => (await f.session()).state === 'ended', { what: 'ended', timeoutMs: 12000 });
    assert.strictEqual((await f.session()).end_reason, 'feed_stopped');
    await f.close();
});

t('held for the streamer\'s own time: a lost source ends as source_lost when it is over', async () => {
    // 2 of the stream's "minutes" are 3 s here; the stall that would end it without a hold is 20 s.
    const f = await feedOn('84', { OPENRE_HOLD: 'on', OPENRE_HOLD_STALL_MS: '500', OPENRE_WEBRTC_MEDIA_STALL_MS: '20000' }, { hold: { minutes: 2 }, minuteMs: 1500 });
    send(2);
    await waitFor(async () => (await f.session()).state === 'live', { what: 'live' });
    drop();
    await waitFor(async () => (await f.session()).media_info.source_lost_at, { what: 'the source held as lost' });
    const lostAt = Date.now();
    const ended = await waitFor(async () => { const x = await f.session(); return x.state === 'ended' ? x : null; }, { what: 'ended after the hold', timeoutMs: 10000 });
    assert.strictEqual(ended.end_reason, 'source_lost');
    const took = Date.now() - lostAt;
    assert.ok(took >= 2000 && took < 8000, `held for the stream's 2 "minutes" (${took} ms)`);
    drop();
    await f.close();
});

t('a streamer who chose no hold: with OPENRE_HOLD on, a source that stops ends the feed, never held', async () => {
    const f = await feedOn('85', { OPENRE_HOLD: 'on', OPENRE_HOLD_STALL_MS: '500', OPENRE_WEBRTC_MEDIA_STALL_MS: '3000' }, { hold: { minutes: 0 } });
    send(2);
    await waitFor(async () => (await f.session()).state === 'live', { what: 'live' });
    drop();
    const ended = await waitFor(async () => { const x = await f.session(); return x.state === 'ended' ? x : null; }, { what: 'ended', timeoutMs: 12000 });
    assert.strictEqual(ended.end_reason, 'feed_stopped');
    assert.ok(!(await outboxEnvelopes(f.api.rt.db)).some(e => e.event_type === 'openre.session.updated' && e.payload.source === 'lost' && e.payload.session_id === f.id), 'never told as lost');
    drop();
    await f.close();
});

t('teardown', async () => { for (const res of listeners) res.destroy(); tap.close(); });

t.run();
