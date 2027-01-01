'use strict';
// Live's one feed (ORFEED) without mediasoup: the real API, store, coordinator calls and two real WebRTC worker
// generations, with a stand-in SFU whose "plain transports" are real UDP sockets and a real ffmpeg in the place of
// Live's media plane sending VP8 + Opus RTP to the ports the feed was given. Live (its internal feed route) and
// Network's token endpoint are fakes. The mediasoup + restream-to-a-destination path is live-feed-e2e.test.js.
const assert = require('assert');
const dgram = require('dgram');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { createWebrtc } = require('../workers/webrtc');
const { bootApi, request, serviceToken, freePort, waitFor, sleep, hasFfmpeg, suite, silent, OWNER, OTHER } = require('./helpers');

const t = suite('live-feed');
const SLOT = '77';
const STREAM = '9001';
const live = serviceToken('live', ['openre.stream.write', 'openre.session.end']);
const as = (who = OWNER) => ({ token: live, headers: { 'X-OV-Subject': who } });
const VIDEO = { codecs: [{ mimeType: 'video/VP8', payloadType: 101, clockRate: 90000, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: 11111111 }], rtcp: { cname: 'live' } };
const AUDIO = { codecs: [{ mimeType: 'audio/opus', payloadType: 100, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: 22222222 }], rtcp: { cname: 'live' } };
const announce = (over = {}) => ({ live_slot_id: SLOT, live_stream_id: STREAM, codecs: { video: VIDEO, audio: AUDIO }, ...over });

/** The SFU's surface the worker uses; each feed transport is a loopback UDP socket counting the RTP it receives. */
function udpSfu() {
    const sfu = new EventEmitter();
    const sockets = new Map();   // sessionId → [socket]
    let n = 0;
    Object.assign(sfu, {
        available: true, init: async () => {}, setAnnouncedIp() {},
        async createPlainProducer(sessionId, kind, rtp) {
            if (!rtp.codecs[0].mimeType.startsWith(`${kind}/`)) throw new Error(`a ${kind} producer cannot take ${rtp.codecs[0].mimeType}`);
            const s = dgram.createSocket('udp4');
            await new Promise(r => s.bind(0, '127.0.0.1', r));
            let bytes = 0;
            s.on('message', (m) => { bytes += m.length; });
            sockets.set(sessionId, [...(sockets.get(sessionId) || []), s]);
            return { transport: { getStats: async () => [{ rtpBytesReceived: bytes }] }, producerId: `p${++n}`, port: s.address().port, rtcpPort: null };
        },
        closeSession(id) { for (const s of sockets.get(id) || []) s.close(); sockets.delete(id); },
        closeAll() { for (const id of [...sockets.keys()]) sfu.closeSession(id); },
        getViewerCount: () => 0, findProducerByKind: () => null, hasProducers: () => true, getProducers: () => [], closePlainConsumer() {},
    });
    return sfu;
}

/** What Live's media plane does: send the stream's RTP, untouched, to the feed's ports. */
function planeSends(feed) {
    const args = ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-map', '0:v', '-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '200k', '-ssrc', String(VIDEO.encodings[0].ssrc), '-payload_type', '101', '-f', 'rtp', `rtp://127.0.0.1:${feed.video.port}`,
        '-map', '1:a', '-c:a', 'libopus', '-ssrc', String(AUDIO.encodings[0].ssrc), '-payload_type', '100', '-f', 'rtp', `rtp://127.0.0.1:${feed.audio.port}`];
    const p = spawn('ffmpeg', args, { stdio: 'ignore' });
    p.exited = new Promise(r => p.on('exit', r));
    return p;
}

let api;
let definition;
let destination;
const liveCalls = [];
const exits = [];
const generations = [];
let sender;

// Network hands out a token for audience openvibe.live; Live's feed route notes where it is asked to send.
const fakeFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'tok-openvibe.live', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('http://live.test/')) {
        liveCalls.push({ at: Date.now(), url: u, method: opts.method, auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return fetch(url, opts);
};

async function generation() {
    const worker = createWebrtc({ rt: api.rt, log: silent, exit: (code) => exits.push(code), fetchImpl: fakeFetch, sfuImpl: udpSfu() });
    await worker.start();
    generations.push(worker);
    return worker;
}
const session = async (id) => (await request(api.base, 'GET', `/api/v1/sessions/${id}`, { token: serviceToken('live', ['openre.session.read']) })).body.session;

t('setup: the API and a first WebRTC generation, with the feed switched on', async () => {
    if (!hasFfmpeg()) { console.log('live-feed: ffmpeg missing, the RTP sender cannot run'); process.exit(0); }
    const egress = await freePort();
    api = await bootApi({ env: {
        OPENRE_LIVE_FEED: 'on', OV_LIVE_INTERNAL_URL: 'http://live.test', OV_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
        OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1',
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20),
        OPENRE_WORKER_HEARTBEAT_MS: '200', OPENRE_THUMBNAILS: 'off', OPENRE_WEBRTC_MEDIA_STALL_MS: '1500', OPENRE_LIVE_LINK: 'off',
    } });
    ({ definition } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: 'Slot 77',
        external_refs: [{ service: 'live', type: 'managed_stream', id: SLOT }] }));
    await generation();
});

t('off by default: without OPENRE_LIVE_FEED the route says so and nothing is admitted', async () => {
    const off = await bootApi({ dir: api.dir });
    const r = await request(off.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body.code, 'openre.live_feed_off');
    await off.close();
});

t('only the direct Live service for the slot\'s owner; a stream with no destination on gets nothing', async () => {
    assert.strictEqual((await request(api.base, 'POST', '/api/v1/live-feeds', { token: serviceToken('media', ['openre.stream.write']), headers: { 'X-OV-Subject': OWNER }, body: announce() })).status, 403);
    assert.strictEqual((await request(api.base, 'POST', '/api/v1/live-feeds', { token: live, body: announce() })).status, 403, 'an owner subject is required');
    assert.strictEqual((await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(OTHER), body: announce() })).status, 404, 'somebody else\'s slot');
    assert.strictEqual((await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce({ codecs: {} }) })).status, 400);
    const none = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.strictEqual(none.status, 409);
    assert.strictEqual(none.body.code, 'openre.feed_no_destination');
    assert.deepStrictEqual(await api.rt.store.sessions.openFor(definition.id), [], 'no session without a destination');
});

let feed;
t('a running Live stream becomes an ordinary WebRTC session: live on its first RTP, with its outputs', async () => {
    destination = await api.rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmp://127.0.0.1:1/app', stream_key: 'fixture-dest-key' });
    const r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    feed = r.body.feed;
    assert.match(feed.session_id, /^ses_/);
    assert.strictEqual(feed.live_stream_id, STREAM);
    assert.strictEqual(feed.video.ip, '127.0.0.1');
    assert.ok(feed.video.port > 0 && feed.audio.port > 0);
    assert.strictEqual((await session(feed.session_id)).state, 'starting', 'not live before media flows');

    sender = planeSends(feed);
    const s = await waitFor(async () => { const x = await session(feed.session_id); return x.state === 'live' ? x : null; }, { what: 'the feed live', timeoutMs: 8000 });
    assert.strictEqual(s.protocol, 'webrtc');
    assert.strictEqual(s.worker.generation, generations[0].runtime.me.generation);
    assert.strictEqual(await api.rt.store.outputs.ensureAutoOutputs(), 1, 'the coordinator gives it its auto-start output, as any session');
    assert.strictEqual((await api.rt.store.outputs.outputsOfSession(feed.session_id))[0].destination_id, destination.id);
});

t('Live restarted and asks again: the same session and ports, the feed goes on', async () => {
    const r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.feed, feed);
    assert.strictEqual((await session(feed.session_id)).state, 'live');
});

let next;
t('a newer generation alone hands nothing over: the feed stays where it runs, and Live asking again finds it there', async () => {
    const old = generations[0];
    next = await generation();
    await api.rt.store.workers.drain(old.runtime.me.id, Date.now() + 60000);   // what the coordinator does once it is ready
    await waitFor(() => old.runtime.draining, { what: 'the old generation draining', timeoutMs: 8000 });
    const beats = async () => (await api.rt.store.workers.get(old.runtime.me.id)).heartbeat_at;
    const from = await beats();
    await waitFor(async () => await beats() > from, { what: 'another heartbeat of it', timeoutMs: 8000 });
    const s = await session(feed.session_id);
    assert.deepStrictEqual([s.state, s.worker.generation, liveCalls.filter(c => c.method === 'PUT').length], ['live', old.runtime.me.generation, 0], 'nothing moved');
    const again = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.deepStrictEqual([again.status, again.body.feed], [200, feed], 'the same session and ports');
});

t('the old process told to stop: the newer generation asks Live for the feed itself, under 2 s after the old one let it go', async () => {
    const old = generations[0];
    await old.drain('SIGTERM');
    const call = await waitFor(() => liveCalls.find(c => c.method === 'PUT'), { what: 'the new generation asking Live', timeoutMs: 8000 });
    const ended = await session(feed.session_id);
    assert.strictEqual(ended.state, 'ended');
    assert.strictEqual(ended.end_reason, 'feed_handover');
    assert.ok(call.at - Date.parse(ended.ended_at) < 2000, `asked ${call.at - Date.parse(ended.ended_at)} ms after the hand-over`);
    assert.strictEqual(call.url, `http://live.test/internal/openre/feeds/${STREAM}`);
    assert.strictEqual(call.auth, 'Bearer tok-openvibe.live');
    const [open] = await api.rt.store.sessions.openFor(definition.id);
    assert.strictEqual(call.body.session_id, open.id);
    assert.strictEqual(open.worker_id, next.runtime.me.id);
    assert.notStrictEqual(call.body.video.port, feed.video.port);
    await waitFor(() => exits.includes(0), { what: 'the drained generation exiting', timeoutMs: 5000 });

    // Live moves its plane's transports: the RTP goes to the new ports and the new session is live.
    sender.kill('SIGKILL');
    await sender.exited;
    feed = call.body;
    sender = planeSends(feed);
    await waitFor(async () => (await session(feed.session_id)).state === 'live', { what: 'the new session live', timeoutMs: 8000 });
});

t('switching the last destination off stops the feed', async () => {
    await api.rt.store.outputs.updateDestination(destination.id, { enabled: false });
    const s = await waitFor(async () => { const x = await session(feed.session_id); return x.state === 'ended' ? x : null; }, { what: 'the feed ended', timeoutMs: 5000 });
    assert.strictEqual(s.end_reason, 'no_destination');
    await api.rt.store.outputs.updateDestination(destination.id, { enabled: true });
});

t('the feed stops with the stream: no RTP any more, or Live ends the session', async () => {
    let r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    sender.kill('SIGKILL');
    await sender.exited;
    sender = planeSends(r.body.feed);
    await waitFor(async () => (await session(r.body.feed.session_id)).state === 'live', { what: 'live again', timeoutMs: 8000 });
    sender.kill('SIGKILL');
    await sender.exited;
    const stalled = await waitFor(async () => { const x = await session(r.body.feed.session_id); return x.state === 'ended' ? x : null; }, { what: 'the stalled feed ended', timeoutMs: 8000 });
    assert.strictEqual(stalled.end_reason, 'feed_stopped');

    r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as(), body: announce() });
    assert.strictEqual(r.status, 201);
    assert.strictEqual((await request(api.base, 'POST', `/api/v1/sessions/${r.body.feed.session_id}/end`, as())).status, 202);
    const ended = await waitFor(async () => { const x = await session(r.body.feed.session_id); return x.state === 'ended' ? x : null; }, { what: 'the feed ended by Live', timeoutMs: 5000 });
    assert.strictEqual(ended.end_reason, 'end_requested');
});

t('teardown', async () => {
    if (sender) sender.kill('SIGKILL');
    for (const g of generations) { g.runtime.stop(); await g.close(); }
    await sleep(50);
    await api.close();
});

t.run();
