'use strict';
// Live's one feed (ORFEED) where it went wrong, without mediasoup or ffmpeg: the real API, store and WebRTC worker with a
// stand-in SFU (its feed transports are made slowly on demand), and the worker's feed part (workers/webrtc/live-feed.js)
// alone for the hand-over and the calls to Live. No sleeps: the retries are given no pause, the SFU a gate.
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { createWebrtc } = require('../workers/webrtc');
const { createLiveFeeds } = require('../workers/webrtc/live-feed');
const { bootApi, request, serviceToken, freePort, waitFor, suite, silent, OWNER } = require('./helpers');

const t = suite('live-feed-faults');
const live = serviceToken('live', ['openre.stream.write']);
const as = { token: live, headers: { 'X-OV-Subject': OWNER } };
const VIDEO = { codecs: [{ mimeType: 'video/VP8', payloadType: 101, clockRate: 90000, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: 11111111 }], rtcp: { cname: 'live' } };
const announce = (slot, stream = '9001') => ({ live_slot_id: slot, live_stream_id: stream, codecs: { video: VIDEO } });
const feeds = (body) => request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body });

let gate = null;   // while set, every feed transport waits for it
function gatedSfu() {
    const sfu = new EventEmitter();
    let n = 0;
    sfu.closed = [];
    Object.assign(sfu, {
        available: true, init: async () => {}, setAnnouncedIp() {},
        async createPlainProducer() { if (gate) await gate; n++; return { transport: { getStats: async () => [] }, producerId: `p${n}`, port: 30000 + n, rtcpPort: null }; },
        closeSession(id) { sfu.closed.push(id); }, closeAll() {}, getViewerCount: () => 0, findProducerByKind: () => null, hasProducers: () => true, getProducers: () => [], closePlainConsumer() {}, closeFeedTransport() {},
    });
    return sfu;
}

let api;
let worker;
let slot = 100;
/** A stream on a Live slot of OWNER's, with one destination (`dest` fields) unless dest is null. */
async function stream({ dest = { stream_key: 'fixture-dest-key' }, ...fields } = {}) {
    const id = String(++slot);
    const { definition, key } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: `Slot ${id}`, ...fields, external_refs: [{ service: 'live', type: 'managed_stream', id }] });
    if (dest) await api.rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmp://127.0.0.1:1/app', ...dest });
    return { slot: id, definition, key };
}
/** A worker row newer than the real one whose loopback egress is `handler` (or nothing listening). */
async function otherWorker(handler) {
    let server = null;
    let port = await freePort();
    if (handler) { server = http.createServer(handler); await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port; }
    const w = await api.rt.store.workers.register({ kind: 'webrtc', endpoints: { egressPort: port } });
    await api.rt.store.workers.ready(w.id);
    return { close: async () => { await api.rt.store.workers.stop(w.id, 'test'); if (server) server.close(); } };
}

t('setup: the API and a WebRTC worker, the feed switched on', async () => {
    const egress = await freePort();
    api = await bootApi({ env: {
        OPENRE_LIVE_FEED: 'on', OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1',
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20),
        OPENRE_WORKER_HEARTBEAT_MS: '60000', OPENRE_THUMBNAILS: 'off', OPENRE_WEBRTC_MEDIA_STALL_MS: '600000', OPENRE_LIVE_LINK: 'off',
    } });
    worker = createWebrtc({ rt: api.rt, log: silent, exit: () => {}, sfuImpl: gatedSfu() });
    await worker.start();
});

t('a destination with no stream key, or a record-only stream, is no destination on: nothing is admitted', async () => {
    const noKey = await stream({ dest: {} });
    let r = await feeds(announce(noKey.slot));
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'openre.feed_no_destination');
    const recordOnly = await stream({ record_to: 'videos' });
    r = await feeds(announce(recordOnly.slot));
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'openre.feed_no_destination');
    assert.deepStrictEqual(await api.rt.store.sessions.openFor(noKey.definition.id), []);
    assert.deepStrictEqual(await api.rt.store.sessions.openFor(recordOnly.definition.id), []);
    // The coordinator's own rule agrees: neither gets an output.
    assert.strictEqual(await api.rt.store.outputs.canSend(noKey.definition.id), false);
    assert.strictEqual(await api.rt.store.outputs.canSend(recordOnly.definition.id), false);
    assert.strictEqual(await api.rt.store.outputs.canSend((await stream()).definition.id), true);
});

t('a disabled stream is not found (404), not a worker failure to retry (502)', async () => {
    const s = await stream();
    await api.rt.store.definitions.update(s.definition.id, { state: 'disabled' });
    const r = await feeds(announce(s.slot));
    assert.strictEqual(r.status, 404, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'openre.stream_not_found');
});

t('a worker that takes no feed (an older release), is gone, or answers without a session: 503 / 502, never a 200 with no feed', async () => {
    const s = await stream();
    let other = await otherWorker((q, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); });
    let r = await feeds(announce(s.slot));
    await other.close();
    assert.strictEqual(r.status, 503, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'openre.worker_unavailable');

    other = await otherWorker(null);   // its row says ready, nothing listens
    r = await feeds(announce(s.slot));
    await other.close();
    assert.strictEqual(r.status, 503, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'openre.worker_unavailable');

    other = await otherWorker((q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>proxy</html>'); });
    r = await feeds(announce(s.slot));
    await other.close();
    assert.strictEqual(r.status, 502, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'openre.worker_error');
});

t('the feed\'s session is not recorded again (Live records its stream); an encoder\'s session still is', async () => {
    const fed = await stream({ recording_mode: 'vod' });
    const r = await feeds(announce(fed.slot));
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const enc = await stream({ recording_mode: 'vod' });
    const a = await api.rt.store.sessions.admit({ definition: enc.definition, key: enc.key, protocol: 'webrtc', worker: worker.runtime.me });
    for (const id of [r.body.feed.session_id, a.session.id]) {
        assert.ok((await api.rt.store.sessions.transition(id, 'live', { reason: 'media_flowing' })).ok);
        await api.rt.db.prepare('UPDATE ingest_sessions SET live_at = 0 WHERE id = ?').run(id);
    }
    await api.rt.store.recordings.ensureRequests();
    const asked = (await api.rt.db.prepare('SELECT session_id FROM recordings').all()).map(x => x.session_id);
    assert.ok(asked.includes(a.session.id), 'the encoder\'s session is recorded');
    assert.ok(!asked.includes(r.body.feed.session_id), 'the feed\'s session is not');
});

t('teardown of the API part', async () => {
    worker.runtime.stop();
    await worker.close();
});

// ── The feed part alone: a stand-in worker, the real store for the destination rule ──
function part({ next = null, fetchImpl, me = { id: 'wrk_old', generation: 1 }, worker: own = {}, sfu = gatedSfu(), config: more = {} } = {}) {
    const sessions = new Map();
    const ended = [];
    const pending = [];
    let n = 0;
    const w = {
        me: () => me, sessions,
        admitDefinition: async (definition) => {
            const sess = { sessionId: `ses_${++n}`, definitionId: definition.id, producers: new Set(), ended: false, timers: new Set() };
            sessions.set(sess.sessionId, sess);
            return { sess };
        },
        goLive: async () => {},
        endSession: async (id, reason) => { const s = sessions.get(id); if (s) { s.ended = true; sessions.delete(id); } ended.push([id, reason]); },
        endSessionRecord: async (s, reason) => w.endSession(s.sessionId, reason),
        startThumbnails() {}, timer() {}, withHold() {},
        safe: (p) => { pending.push(Promise.resolve(p)); return p; },
        ...own,
    };
    const store = {
        definitions: { get: async (id) => ({ id, state: 'active' }) },
        outputs: api.rt.store.outputs,
        workers: { newestReady: async () => next },
    };
    const config = { oauth: { clientId: 'openre', clientSecret: 'fixture-client-secret' }, networkInternalUrl: 'http://network.test', liveFeed: { liveUrl: 'http://live.test' }, webrtc: { mediaStallMs: 600000 }, ...more };
    const f = createLiveFeeds({ store, config, sfu, worker: w, log: silent, fetchImpl, retryMs: [0, 0, 0, 0] });
    return { f, sessions, ended, pending, sfu };
}
const token = () => new Response(JSON.stringify({ access_token: 'tok-live', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
const feedOf = (definitionId, extra = {}) => ({ definition_id: definitionId, live_slot_id: '1', live_stream_id: '9100', codecs: { video: VIDEO }, ...extra });

t('Live announcing twice at once (a retry, a restarted Live) gets one session, and both answers carry its ports', async () => {
    const s = await stream();
    const p = part();
    let open;
    gate = new Promise(r => { open = r; });
    const first = p.f.take(feedOf(s.definition.id));
    await waitFor(() => [...p.sessions.values()].some(x => x.feed), { what: 'the first making its transports' });
    let secondDone = false;
    const second = p.f.take(feedOf(s.definition.id)).then((r) => { secondDone = true; return r; });
    await Promise.resolve();
    gate = null;
    open();
    const [a, b] = await Promise.all([first, second]);
    assert.ok(secondDone);
    assert.strictEqual(a.status, 201);
    assert.strictEqual(b.status, 200);
    assert.ok(a.body.video && a.body.video.port > 0);
    assert.deepStrictEqual(b.body, a.body, 'the second answer is the same session with the same ports, not ports of null');
    assert.strictEqual(p.sessions.size, 1);
});

t('the last destination switched off after the API looked (or before a hand-over): nothing admitted, Live not asked', async () => {
    const s = await stream();
    const calls = [];
    const p = part({ fetchImpl: async (url) => { calls.push(String(url)); return String(url).endsWith('/oauth/token') ? token() : new Response('{}', { status: 200 }); } });
    const [d] = await api.rt.store.outputs.destinations(s.definition.id);
    await api.rt.store.outputs.updateDestination(d.id, { enabled: false });
    const r = await p.f.take(feedOf(s.definition.id, { handover: true }));
    await Promise.all(p.pending);
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.error, 'feed_no_destination');
    assert.strictEqual(p.sessions.size, 0);
    assert.deepStrictEqual(calls, [], 'Live is not asked to send for nobody');
});

t('a feed ended while its transports were made answers no ports and closes the router made for them', async () => {
    const s = await stream();
    const p = part();
    let open;
    gate = new Promise(r => { open = r; });
    const taking = p.f.take(feedOf(s.definition.id));
    const sess = await waitFor(() => [...p.sessions.values()].find(x => x.feed), { what: 'the feed making its transports' });
    sess.endReason = 'end_requested';
    await p.f.checkDestinations();   // nothing: a destination is on
    assert.strictEqual(sess.ended, false);
    sess.ended = true;   // what endSession does (Live's POST /sessions/:id/end, taken by the heartbeat)
    p.sessions.delete(sess.sessionId);
    const closedBefore = p.sfu.closed.length;
    gate = null;
    open();
    const r = await taking;
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.error, 'feed_ended');
    assert.ok(p.sfu.closed.length > closedBefore && p.sfu.closed.includes(sess.sessionId), 'the router made after the end is closed');
});

t('a running feed whose last destination loses its stream key stops at the next heartbeat', async () => {
    const s = await stream();
    const p = part();
    assert.strictEqual((await p.f.take(feedOf(s.definition.id))).status, 201);
    await p.f.checkDestinations();
    assert.deepStrictEqual(p.ended, [], 'a destination with a key is on');
    const [d] = await api.rt.store.outputs.destinations(s.definition.id);
    await api.rt.store.outputs.updateDestination(d.id, { stream_key: '' });
    await p.f.checkDestinations();
    assert.deepStrictEqual(p.ended.map(e => e[1]), ['no_destination']);
});

t('a new generation asks Live again after a 5xx or no answer, until Live takes the new ports', async () => {
    const s = await stream();
    const puts = [];
    const p = part({ fetchImpl: async (url, opts) => {
        if (String(url).endsWith('/oauth/token')) return token();
        puts.push(JSON.parse(opts.body));
        if (puts.length === 1) return new Response('{}', { status: 503 });
        if (puts.length === 2) throw new Error('socket hang up');
        return new Response('{}', { status: 200 });
    } });
    const r = await p.f.take(feedOf(s.definition.id, { handover: true }));
    assert.strictEqual(r.status, 201);
    assert.strictEqual(await Promise.all(p.pending).then(x => x[0]), true, 'Live took the ports in the end');
    assert.strictEqual(puts.length, 3);
    assert.strictEqual(puts[2].session_id, r.body.session_id);
});

t('draining with no newer generation keeps the feed here (it ended at once, the restream stopped); a newer one later takes it', async () => {
    const s = await stream();
    const posts = [];
    const p = part({ fetchImpl: async (url, opts) => {
        posts.push({ url: String(url), body: JSON.parse(opts.body) });
        return new Response(posts.length === 1 ? '{"error":"busy"}' : '{}', { status: posts.length === 1 ? 502 : 201 });
    } });
    assert.strictEqual((await p.f.take(feedOf(s.definition.id))).status, 201);
    await p.f.handOver();
    assert.deepStrictEqual(p.ended, [], 'nothing to hand it to: the feed stays on the draining generation');
    assert.strictEqual(p.f.feedCount(), 1);
    assert.deepStrictEqual(posts, []);

    // A newer generation is ready now; the next heartbeat hands over, and its first answer (a 5xx) is asked again.
    const later = part({ next: { id: 'wrk_new', generation: 2, endpoints: { egressPort: 4999 } }, fetchImpl: async (url, opts) => {
        posts.push({ url: String(url), body: JSON.parse(opts.body) });
        return new Response(posts.length === 1 ? '{"error":"busy"}' : '{}', { status: posts.length === 1 ? 502 : 201 });
    } });
    assert.strictEqual((await later.f.take(feedOf(s.definition.id, { live_stream_id: '9101' }))).status, 201);
    await Promise.all([later.f.handOver(), later.f.handOver()]);   // the drain and a heartbeat at once: one hand-over
    assert.deepStrictEqual(later.ended.map(e => e[1]), ['feed_handover']);
    assert.strictEqual(posts.length, 2, 'asked again after the 502, and only one hand-over ran');
    assert.strictEqual(posts[1].url, 'http://127.0.0.1:4999/feed');
    assert.strictEqual(posts[1].body.handover, true);
    assert.strictEqual(posts[1].body.live_stream_id, '9101');
});

t('a held feed with outputs is back when they show the source, not at its first RTP; RTP that stops again brings the card back, the time going on', async () => {
    const s = await stream();
    let bytes = 0;
    const checks = [];   // the feed's watch, one look at a time
    const calls = [];
    const relay = { n: 1, on: 'source', quiet: 0, outputs: () => relay.n, state: () => relay.on, sourceQuietMs: () => relay.quiet, lost() { calls.push('card again'); relay.on = 'card'; } };
    const sfu = gatedSfu();
    sfu.createPlainProducer = async () => ({ transport: { getStats: async () => [{ bytesReceived: bytes }] }, producerId: 'p1', port: 31000, rtcpPort: null });
    const p = part({ sfu, config: { hold: { stallMs: 500 } }, worker: {
        timer: (sess, fn) => { checks.push(fn); },
        goLive: async (sess) => { sess.live = true; },
        withHold: (sess) => { sess.relay = relay; },
        sourceLost: async (sess) => { calls.push('lost'); sess.held = { since: Date.now() }; relay.on = 'card'; },
        sourceBack: async (sess) => { calls.push('back'); sess.held = null; },
    } });
    assert.strictEqual((await p.f.take(feedOf(s.definition.id))).status, 201);
    const sess = [...p.sessions.values()][0];
    /** One look of the watch, the clock `ahead` ms on (no waiting: the quiet time is read from Date.now). */
    const look = async (ahead = 0) => {
        const real = Date.now;
        const at = real() + ahead;
        Date.now = () => at;
        try { await checks.shift()(); } finally { Date.now = real; }
    };
    bytes = 100;
    await look();
    assert.strictEqual(sess.live, true);
    await look(1000);
    assert.deepStrictEqual(calls, ['lost'], 'no RTP for the hold\'s stall time: the source is lost');
    bytes = 200;
    relay.on = 'source';   // the relay takes the comeback's first packet and waits for its key frame
    await look();
    assert.deepStrictEqual(calls, ['lost'], 'RTP alone, no picture out yet: still held, the time of this loss goes on');
    assert.ok(sess.held);
    await look(1000);
    assert.deepStrictEqual(calls, ['lost'], 'the relay had a packet of it just now (the transport\'s count lags): not yet');
    relay.quiet = 1000;
    await look(1000);
    assert.deepStrictEqual(calls, ['lost', 'card again'], 'it stopped again with no picture out: the card, not a new hold time');
    await look(1000);
    assert.deepStrictEqual(calls, ['lost', 'card again'], 'once');
    relay.n = 0;   // no output to show it to: its RTP is the comeback
    bytes = 300;
    await look();
    assert.deepStrictEqual(calls, ['lost', 'card again', 'back']);
});

t('kind-change: a held video-only feed back as audio only is a new session (source_changed), not a resume into outputs with no leg for it; VP8 → new VP8 resumes, the same announce again is 200', async () => {
    const OPUS = { codecs: [{ mimeType: 'audio/opus', payloadType: 100, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: 22222222 }], rtcp: { cname: 'live' } };
    const s = await stream();
    const refed = [];
    const relay = { outputs: () => 1, state: () => 'card', sourceQuietMs: () => 0, lost() {} };
    const p = part({ config: { hold: { stallMs: 500 } }, worker: {
        withHold: (sess) => { sess.relay = relay; },
        refeed: async (sess) => { refed.push([sess.sessionId, Object.keys(sess.feed.ports).join('+')]); },
    } });
    const first = await p.f.take(feedOf(s.definition.id));
    assert.strictEqual(first.status, 201, JSON.stringify(first.body));
    const held = p.sessions.get(first.body.session_id);
    held.held = { since: Date.now() };

    // VP8 → VP8 from a new sender (new SSRC): the same session goes on, its outputs moved to the new producer.
    const vp8 = { ...VIDEO, encodings: [{ ssrc: 33333333 }] };
    const back = await p.f.take(feedOf(s.definition.id, { codecs: { video: vp8 } }));
    assert.strictEqual(back.status, 201, JSON.stringify(back.body));
    assert.strictEqual(back.body.resumed, true);
    assert.strictEqual(back.body.session_id, first.body.session_id);
    assert.deepStrictEqual(refed, [[first.body.session_id, 'video']]);
    // The same announce again (a retry): the same session and ports, nothing moved again.
    const again = await p.f.take(feedOf(s.definition.id, { codecs: { video: vp8 } }));
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.deepStrictEqual(again.body, { session_id: back.body.session_id, live_stream_id: back.body.live_stream_id, video: back.body.video, audio: null });
    assert.strictEqual(refed.length, 1);

    // Back as Opus alone: the outputs have a video leg only, so it would reach none. The held session ends, a new one begins.
    const audio = await p.f.take(feedOf(s.definition.id, { codecs: { audio: OPUS } }));
    assert.strictEqual(audio.status, 201, JSON.stringify(audio.body));
    assert.strictEqual(audio.body.resumed, undefined, 'not a resume into outputs with no audio leg');
    assert.notStrictEqual(audio.body.session_id, first.body.session_id);
    assert.strictEqual(audio.body.video, null);
    assert.ok(audio.body.audio && audio.body.audio.port > 0);
    assert.deepStrictEqual(p.ended, [[first.body.session_id, 'source_changed']]);
    assert.strictEqual(refed.length, 1, 'no output moved over to the audio-only sender');

    // And the other way round: audio added to it is other kinds as well (its outputs were opened for audio alone).
    const both = await p.f.take(feedOf(s.definition.id, { codecs: { video: vp8, audio: OPUS } }));
    assert.strictEqual(both.status, 201, JSON.stringify(both.body));
    assert.strictEqual(both.body.resumed, undefined);
    assert.deepStrictEqual(p.ended.map(e => e[1]), ['source_changed', 'source_changed']);
    assert.strictEqual(refed.length, 1);
});

t('teardown', async () => {
    await api.close();
});

t.run();
