'use strict';
// Live's one feed end to end, with real mediasoup and a real ffmpeg: ffmpeg stands in for Live's media plane and sends
// VP8 + Opus RTP to the ports POST /api/v1/live-feeds gave, the WebRTC worker produces it into the session's router
// (no decode on the way in: the egress still describes VP8), and the restream worker sends it to a fake destination
// (ffmpeg -listen) while a dead one fails and the session stays live, as for any ingest session.
//
// Needs mediasoup with its worker binary (and ffmpeg); prints a skip line elsewhere.
const assert = require('assert');
const { spawn } = require('child_process');
const { createWebrtc } = require('../workers/webrtc');
const { createRestreamWorker } = require('../workers/restream-worker');
const { createCoordinator } = require('../server/coordinator');
const { bootApi, request, serviceToken, freePort, waitFor, sleep, hasFfmpeg, rtmpSink, suite, silent, OWNER } = require('./helpers');

try {
    const { workerBin } = require('mediasoup');
    if (!require('fs').existsSync(workerBin)) throw new Error('mediasoup has no worker binary');
    if (!hasFfmpeg()) throw new Error('no ffmpeg');
} catch (err) {
    console.log(`live-feed-e2e: skipped (${err.message})`);
    process.exit(0);
}

const t = suite('live-feed-e2e');
const SLOT = '78';
const live = serviceToken('live', ['openre.stream.write', 'openre.session.read', 'openre.output.read']);
const as = { token: live, headers: { 'X-OV-Subject': OWNER } };
// What the plane's plain consumers carry (their rtpParameters), as Live sends them in the announce.
const VIDEO = { codecs: [{ mimeType: 'video/VP8', payloadType: 101, clockRate: 90000, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: 11111111 }], rtcp: { cname: 'live' } };
const AUDIO = { codecs: [{ mimeType: 'audio/opus', payloadType: 100, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: 22222222 }], rtcp: { cname: 'live' } };

let api;
let webrtc;
let restream;
let coordinator;
let sink;
let sender;
let feed;

t('setup: API, coordinator, a WebRTC and a restream worker, a working and a dead destination', async () => {
    const egress = await freePort();
    const rtcMin = 20000 + Math.floor(Math.random() * 20000);
    api = await bootApi({ env: {
        OPENRE_LIVE_FEED: 'on', OPENRE_LIVE_LINK: 'off', OPENRE_RECORDING: 'off', OPENRE_THUMBNAILS: 'off',
        OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1',
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20),
        OPENRE_MEDIASOUP_MIN_PORT: String(rtcMin), OPENRE_MEDIASOUP_MAX_PORT: String(rtcMin + 60),
        OPENRE_WORKER_HEARTBEAT_MS: '300', OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_WEBRTC_MEDIA_STALL_MS: '8000',
    } });
    const { store } = api.rt;
    const { definition } = await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: 'Slot 78',
        external_refs: [{ service: 'live', type: 'managed_stream', id: SLOT }] });
    const sinkPort = await freePort();
    sink = rtmpSink(sinkPort, 'fixture-sink-key');
    await store.outputs.createDestination(definition.id, { platform: 'custom', name: 'sink', server_url: `rtmp://127.0.0.1:${sinkPort}/app`, stream_key: 'fixture-sink-key' });
    await store.outputs.createDestination(definition.id, { platform: 'custom', name: 'dead', server_url: `rtmp://127.0.0.1:${await freePort()}/app`, stream_key: 'fixture-dead-key' });
    webrtc = createWebrtc({ rt: api.rt, log: silent, exit: () => {} });
    await webrtc.start();
    restream = createRestreamWorker({ rt: api.rt, log: silent, exit: () => {} });
    await restream.start();
    coordinator = createCoordinator({ rt: api.rt, media: null, log: silent });
    coordinator.start();
});

t('Live announces the stream and its plane sends plain RTP: the session goes live with nothing re-encoded', async () => {
    const r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: SLOT, live_stream_id: '9002', codecs: { video: VIDEO, audio: AUDIO } } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    feed = r.body.feed;
    assert.ok(feed.video.rtcp_port > 0, 'mediasoup names the RTCP port');
    sender = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-map', '0:v', '-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '300k', '-g', '15', '-ssrc', '11111111', '-payload_type', '101', '-f', 'rtp', `rtp://127.0.0.1:${feed.video.port}?rtcpport=${feed.video.rtcp_port}`,
        '-map', '1:a', '-c:a', 'libopus', '-ssrc', '22222222', '-payload_type', '100', '-f', 'rtp', `rtp://127.0.0.1:${feed.audio.port}?rtcpport=${feed.audio.rtcp_port}`], { stdio: 'ignore' });
    await waitFor(async () => (await request(api.base, 'GET', `/api/v1/sessions/${feed.session_id}`, as)).body.session.state === 'live', { what: 'the feed live', timeoutMs: 10000 });
    const port = webrtc.endpoints().egressPort;
    const described = await (await fetch(`http://127.0.0.1:${port}/rtp/${feed.session_id}/describe`)).json();
    assert.match(described.video.codec, /VP8/i, 'the egress carries what Live sent');
    assert.match(described.audio.codec, /opus/i);
});

// A destination that does not answer: 'error' while it is tried again with growing pauses, 'failed' once that is given up.
const down = (o) => ['error', 'failed'].includes(o.state) && !o.ever_live;

t('outputs work as for any session: the fake destination goes live, the dead one fails, the feed stays live', async () => {
    const outputs = await waitFor(async () => {
        const o = (await request(api.base, 'GET', `/api/v1/sessions/${feed.session_id}/outputs`, as)).body.outputs || [];
        return o.length === 2 && o.some(x => x.state === 'live') && o.some(down) ? o : null;
    }, { what: 'outputs live + failed', timeoutMs: 45000 });
    assert.ok(outputs.find(down).last_error);
    assert.strictEqual((await request(api.base, 'GET', `/api/v1/sessions/${feed.session_id}`, as)).body.session.state, 'live');
    assert.strictEqual(sink.exitCode, null, 'the destination is still receiving');
});

t('teardown', async () => {
    if (sender) sender.kill('SIGKILL');
    if (sink) sink.kill('SIGKILL');
    await coordinator.stop();
    restream.runtime.stop();
    for (const r of restream.runners().values()) r.stop('test over', { reportState: false });
    await sleep(500);   // the runners' ffmpeg get their SIGTERM before this process goes
    webrtc.runtime.stop();
    await webrtc.close();
    await sleep(100);
    await api.close();
});

t.run();
