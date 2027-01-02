'use strict';
// Live's one feed for a stream that came to Live by RTMP (OBS): a real ffmpeg publishes into a local node-media-server,
// as into Live's own (RTMP in, HTTP-FLV out on loopback). Live announces that FLV address; the WebRTC worker reads it
// once and hands it on, and the restream worker copies it to two destinations (the same node-media-server takes their
// publishes). Then a newer WebRTC generation takes the running feed over, and Live ends it. An address outside
// OPENRE_LIVE_FEED_SOURCES, or of another kind, is refused. Needs ffmpeg; no mediasoup (a stand-in SFU: nothing of
// it is used for a feed from a url).
const assert = require('assert');
const { EventEmitter } = require('events');
const NodeMediaServer = require('node-media-server');
const nmsContext = require('node-media-server/src/node_core_ctx');
const { createWebrtc } = require('../workers/webrtc');
const { createRestreamWorker } = require('../workers/restream-worker');
const { createCoordinator } = require('../server/coordinator');
const { parseSources, checkSource } = require('../server/feed-source');
const { bootApi, request, serviceToken, freePort, waitFor, sleep, hasFfmpeg, publish, suite, silent, tmpDir, outboxEnvelopes, OWNER } = require('./helpers');

if (!hasFfmpeg()) { console.log('live-feed-source: skipped (no ffmpeg)'); process.exit(0); }

const t = suite('live-feed-source');
const SLOT = '81';
const OBS_KEY = 'fixture-obs-stream';   // in Live's FLV address, where Live's stream key is
const live = serviceToken('live', ['openre.stream.write', 'openre.session.read', 'openre.session.end', 'openre.output.read']);
const as = { token: live, headers: { 'X-OV-Subject': OWNER } };

function standInSfu() {
    return Object.assign(new EventEmitter(), {
        available: true, init: async () => {}, setAnnouncedIp() {}, closeSession() {}, closeAll() {}, getViewerCount: () => 0,
        findProducerByKind: () => null, hasProducers: () => false, getProducers: () => [], closePlainConsumer() {},
    });
}

let api;
let nms;
let nmsHttp;
let obs;
let webrtc;
let next;
let restream;
let coordinator;
let sessionId;
let before;   // the session from before the hand-over
const told = [];   // what Live is asked (PUT /internal/openre/feeds/:id), and the token for it
const liveStandIn = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/internal/openre/feeds/')) { told.push({ url: u, method: opts.method, body: JSON.parse(opts.body) }); return new Response('{"ok":true}', { status: 200 }); }
    if (/oauth|token/.test(u)) return new Response(JSON.stringify({ access_token: 'fixture', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
    return fetch(url, opts);
};
const flvUrl = () => `http://127.0.0.1:${nmsHttp}/live/${OBS_KEY}.flv`;
const announce = (source, live = '9101') => request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: SLOT, live_stream_id: live, source } });
const session = async (id) => (await request(api.base, 'GET', `/api/v1/sessions/${id}`, as)).body.session;
const outputs = async (id) => (await request(api.base, 'GET', `/api/v1/sessions/${id}/outputs`, as)).body.outputs || [];
const bothLive = (id) => waitFor(async () => { const o = await outputs(id); return o.length === 2 && o.every(x => x.state === 'live') ? o : null; }, { what: 'both outputs live', timeoutMs: 45000 });
const received = () => ['one', 'two'].every((n) => nmsContext.publishers.has(`/dest/fixture-dest-${n}`));

t('the named sources keep loopback host:port only; none named is off', () => {
    assert.deepStrictEqual(parseSources('127.0.0.1:9935, 10.0.0.2:9935,localhost:9935,[::1]:9936,127.0.0.1,example.org:80,127.0.0.1:9935'), ['127.0.0.1:9935', '[::1]:9936']);
    assert.strictEqual(checkSource({ kind: 'flv', url: 'http://127.0.0.1:9935/live/x.flv' }, []).off, true);
    assert.strictEqual(checkSource({ kind: 'mpegts', url: 'http://[::1]:9936/tap/x.ts' }, ['[::1]:9936']).protocol, 'jsmpeg');
});

t('setup: Live\'s node-media-server with OBS publishing, the API, coordinator, a WebRTC and a restream worker', async () => {
    const rtmpPort = await freePort();
    nmsHttp = await freePort();
    nms = new NodeMediaServer({ logType: 0, rtmp: { port: rtmpPort, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 }, http: { port: nmsHttp, allow_origin: '*', mediaroot: tmpDir() } });
    nms.run();
    obs = publish(`rtmp://127.0.0.1:${rtmpPort}/live/${OBS_KEY}`);
    await waitFor(() => nmsContext.publishers.has(`/live/${OBS_KEY}`), { what: 'OBS publishing to Live', timeoutMs: 15000 });
    const egress = await freePort();
    api = await bootApi({ env: {
        OV_LIVE_INTERNAL_URL: 'http://live.test', OV_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
        OPENRE_LIVE_FEED: 'on', OPENRE_LIVE_FEED_SOURCES: `127.0.0.1:${nmsHttp}`, OPENRE_LIVE_LINK: 'off', OPENRE_RECORDING: 'off', OPENRE_THUMBNAILS: 'off',
        OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1',
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20),
        OPENRE_WORKER_HEARTBEAT_MS: '300', OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_WEBRTC_MEDIA_STALL_MS: '8000',
    } });
    const { store } = api.rt;
    const { definition } = await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: 'Slot 81', external_refs: [{ service: 'live', type: 'managed_stream', id: SLOT }] });
    for (const n of ['one', 'two']) {
        await store.outputs.createDestination(definition.id, { platform: 'custom', name: n, server_url: `rtmp://127.0.0.1:${rtmpPort}/dest`, stream_key: `fixture-dest-${n}` });
    }
    webrtc = createWebrtc({ rt: api.rt, log: silent, exit: () => {}, sfuImpl: standInSfu() });
    await webrtc.start();
    restream = createRestreamWorker({ rt: api.rt, log: silent, exit: () => {} });
    await restream.start();
    coordinator = createCoordinator({ rt: api.rt, media: null, log: silent });
    coordinator.start();
});

t('an address outside the named sources, or not a plain http one, is refused and nothing opens', async () => {
    const other = await freePort();
    for (const source of [
        { kind: 'flv', url: `http://127.0.0.1:${other}/live/${OBS_KEY}.flv` },
        { kind: 'flv', url: `https://127.0.0.1:${nmsHttp}/live/${OBS_KEY}.flv` },
        { kind: 'flv', url: `http://user:pw@127.0.0.1:${nmsHttp}/live/${OBS_KEY}.flv` },
        { kind: 'hls', url: flvUrl() },
        { kind: 'flv', url: 'http://example.org/live/x.flv' },
    ]) {
        const r = await announce(source);
        assert.strictEqual(r.status, 400, JSON.stringify(r.body));
        assert.strictEqual(r.body.code, 'openre.feed_source_refused', JSON.stringify(source));
    }
    // The worker's own port checks again (any process on the host could post to it).
    const direct = await fetch(`http://127.0.0.1:${webrtc.endpoints().egressPort}/feed`, { method: 'POST', body: JSON.stringify({ definition_id: 'std_x', live_stream_id: '9101', source: { kind: 'flv', url: `http://127.0.0.1:${other}/a.flv` } }) });
    assert.strictEqual(direct.status, 400);
    assert.deepStrictEqual((await request(api.base, 'GET', '/api/v1/sessions?state=open', as)).body.sessions, []);
});

t('Live announces its FLV of the OBS stream: one session, live, copied to both destinations', async () => {
    const r = await announce({ kind: 'flv', url: flvUrl() });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.feed.source, 'flv');
    sessionId = r.body.feed.session_id;
    const again = await announce({ kind: 'flv', url: flvUrl() });
    assert.strictEqual(again.body.feed.session_id, sessionId, 'Live asking again gets the same session');
    await waitFor(async () => (await session(sessionId)).state === 'live', { what: 'the feed live', timeoutMs: 15000 });
    assert.strictEqual((await session(sessionId)).protocol, 'rtmp');
    await bothLive(sessionId);
    await waitFor(received, { what: 'both destinations receiving', timeoutMs: 10000 });
    for (const runner of restream.runners().values()) {
        assert.match(runner.inputUrl, /^http:\/\/127\.0\.0\.1:\d+\/feed\/ses_[0-9A-Z]{26}\.flv$/, 'ffmpeg reads our loopback copy, never Live\'s address');
        assert.strictEqual(runner.source, 'rtmp', 'an FLV is copied, as an RTMP ingest is');
    }
    const seen = JSON.stringify([await session(sessionId), (await request(api.base, 'GET', `/api/v1/sessions/${sessionId}/playback`, as)).body, await outboxEnvelopes(api.rt.db)]);
    assert.ok(!seen.includes(OBS_KEY) && !seen.includes(`:${nmsHttp}/`), 'Live\'s address (and its key) is in no answer and no event');
    assert.strictEqual((await fetch(`${api.base}/play/${sessionId}.flv`)).status, 404, 'no public playback of Live\'s feed here');
});

t('OBS comes back to Live as a new stream: the same session goes on with it, and nothing starts again', async () => {
    const runners = [...restream.runners().keys()];
    const back = await announce({ kind: 'flv', url: flvUrl() }, '9102');
    assert.strictEqual(back.status, 201, JSON.stringify(back.body));
    assert.deepStrictEqual([back.body.feed.session_id, back.body.feed.live_stream_id, back.body.feed.resumed], [sessionId, '9102', true]);
    assert.strictEqual((await announce({ kind: 'flv', url: flvUrl() }, '9102')).body.feed.session_id, sessionId, 'asked again: the same answer');
    assert.strictEqual((await session(sessionId)).state, 'live');
    assert.deepStrictEqual([...restream.runners().keys()], runners, 'both outputs kept running');
});

t('an update does not cut a running feed: with a newer generation beside it, it stays and both outputs run on', async () => {
    next = createWebrtc({ rt: api.rt, log: silent, exit: () => {}, sfuImpl: standInSfu(), fetchImpl: liveStandIn });
    await next.start();
    const runners = [...restream.runners().keys()];
    await api.rt.store.workers.drain(webrtc.runtime.me.id, Date.now() + 5000);   // as the coordinator, with a short deadline
    await waitFor(() => webrtc.runtime.draining, { what: 'the old generation draining', timeoutMs: 4000 });
    await new Promise(r => setTimeout(r, 1500));
    assert.strictEqual((await session(sessionId)).state, 'live', 'still live where it was');
    assert.deepStrictEqual([...restream.runners().keys()], runners, 'the same outputs, none restarted');
    assert.strictEqual(next.sessions().length, 0);
});

t('at the drain\'s deadline the newer generation takes the running feed over; both destinations go on', async () => {
    await waitFor(async () => (await session(sessionId)).state === 'ended', { what: 'the old session ended', timeoutMs: 10000 });
    assert.strictEqual((await session(sessionId)).end_reason, 'feed_handover');
    const taken = await waitFor(() => next.sessions().find(s => s.feed && !s.ended), { what: 'the feed on the newer generation', timeoutMs: 10000 });
    await waitFor(async () => (await session(taken.sessionId)).state === 'live', { what: 'the new session live', timeoutMs: 15000 });
    await bothLive(taken.sessionId);
    await waitFor(received, { what: 'both destinations receiving again', timeoutMs: 10000 });
    // Live is told which session has its stream now (2027-01-01: it ended the old one, and the places got the card for five
    // minutes after the stream was over).
    const call = await waitFor(() => told.find((c) => c.method === 'PUT'), { what: 'Live told the new session', timeoutMs: 8000 });
    assert.ok(call.url.endsWith('/internal/openre/feeds/9102'), call.url);
    assert.deepStrictEqual([call.body.session_id, call.body.video, call.body.audio, call.body.source], [taken.sessionId, null, null, 'flv']);
    before = sessionId;
    sessionId = taken.sessionId;
});

t('Live ends it like any session: the outputs stop and the destinations are let go', async () => {
    // A Live that missed the word still ends the stream by the session it knows; for any other reason that one is over and stays so.
    const old = (body) => request(api.base, 'POST', `/api/v1/sessions/${before}/end`, { ...as, body });
    assert.strictEqual((await old({ reason: 'source_changed' })).status, 409);
    assert.strictEqual((await session(sessionId)).state, 'live', 'the one that goes on is not ended for that');
    const r = await old({ reason: 'stream_ended' });
    assert.ok([200, 202].includes(r.status), JSON.stringify(r.body));
    await waitFor(async () => (await session(sessionId)).state === 'ended', { what: 'ended', timeoutMs: 10000 });
    await waitFor(() => !nmsContext.publishers.has('/dest/fixture-dest-one') && !nmsContext.publishers.has('/dest/fixture-dest-two'), { what: 'the destinations let go', timeoutMs: 15000 });
    assert.ok(nmsContext.publishers.has(`/live/${OBS_KEY}`), 'OBS is still publishing to Live: ending the feed is not ending the stream');
});

t('teardown', async () => {
    if (obs) obs.kill('SIGKILL');
    await coordinator.stop();
    restream.runtime.stop();
    for (const r of restream.runners().values()) r.stop('test over', { reportState: false });
    await sleep(500);   // the runners' ffmpeg get their SIGTERM before this process goes
    for (const w of [webrtc, next]) { if (w) { w.runtime.stop(); await w.close(); } }
    nms.stop();
    await api.close();
});

t.run();
