'use strict';
// Live's one feed never drops either (OPENRE_HOLD), end to end with real mediasoup and ffmpeg: ffmpeg stands in for
// Live's media plane (VP8 + Opus plain RTP), the restream worker's own output re-encodes it to an RTMP "platform" that
// copies what it gets (measured: timestamps, gaps, one connection) and shows a corner of its picture. The plane stops
// without an end: the platform gets the card in the stream's colours and stays connected; Live announces the studio's
// comeback with new SSRCs and other settings: the same session, the same output, the same connection; the stream's own
// minutes run out: it ends. A real end (POST /sessions/:id/end, openre.session.end) ends at once, with no card.
//
// Needs mediasoup with its worker binary (and ffmpeg); prints a skip line elsewhere.
const assert = require('assert');
const { spawn } = require('child_process');
const { createWebrtc } = require('../workers/webrtc');
const { createRestreamWorker } = require('../workers/restream-worker');
const { createCoordinator } = require('../server/coordinator');
const { flvParser } = require('../workers/hold-relay');
const { bootApi, request, serviceToken, freePort, waitFor, sleep, hasFfmpeg, suite, silent, outboxEnvelopes, OWNER } = require('./helpers');

try {
    const { workerBin } = require('mediasoup');
    if (!require('fs').existsSync(workerBin)) throw new Error('mediasoup has no worker binary');
    if (!hasFfmpeg()) throw new Error('no ffmpeg');
} catch (err) {
    console.log(`live-feed-hold-e2e: skipped (${err.message})`);
    process.exit(0);
}

const t = suite('live-feed-hold-e2e');
const SLOT = '79';
const live = serviceToken('live', ['openre.stream.write', 'openre.session.read', 'openre.session.end', 'openre.output.read']);
const as = { token: live, headers: { 'X-OV-Subject': OWNER } };
const codecs = (vssrc, assrc) => ({
    video: { codecs: [{ mimeType: 'video/VP8', payloadType: 101, clockRate: 90000, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: vssrc }], rtcp: { cname: 'live' } },
    audio: { codecs: [{ mimeType: 'audio/opus', payloadType: 100, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }], encodings: [{ ssrc: assrc }], rtcp: { cname: 'live' } },
});
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } } });

function run(args, stdio = ['ignore', 'pipe', 'pipe']) {
    const p = spawn('ffmpeg', args, { stdio });
    p.stderr.on('data', () => {});
    procs.push(p);
    return p;
}

/** Live's media plane: VP8 + Opus plain RTP to the ports the feed was given, with the SSRCs it announced. */
function plane(feed, { vssrc, assrc, size = '320x240', rate = 15 }) {
    return run(['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}`, '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-map', '0:v', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '300k', '-g', String(rate), '-ssrc', String(vssrc), '-payload_type', '101', '-f', 'rtp', `rtp://127.0.0.1:${feed.video.port}?rtcpport=${feed.video.rtcp_port}`,
        '-map', '1:a', '-c:a', 'libopus', '-ssrc', String(assrc), '-payload_type', '100', '-f', 'rtp', `rtp://127.0.0.1:${feed.audio.port}?rtcpport=${feed.audio.rtcp_port}`], ['ignore', 'ignore', 'pipe']);
}

/**
 * The platform: an RTMP server (one connection: it exits when the publisher goes) that copies what it gets to its
 * stdout, measured tag by tag, and writes a 2×2 piece of each half second's picture (inside the picture, away from
 * the words) to fd 3.
 */
function platformAt(port) {
    const p = run(['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/app/fixture-sink-key`,
        '-map', '0', '-c', 'copy', '-flush_packets', '1', '-f', 'flv', 'pipe:1',
        '-map', '0:v', '-vf', 'fps=2,crop=2:2:200:30,format=rgb24', '-f', 'rawvideo', 'pipe:3'], ['ignore', 'pipe', 'pipe', 'pipe']);
    p.tags = [];
    p.colours = [];
    p.stdout.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) p.tags.push({ ts: tag.ts, at: Date.now() }); }));
    let buf = Buffer.alloc(0);
    p.stdio[3].on('data', (c) => { buf = Buffer.concat([buf, c]); while (buf.length >= 12) { p.colours.push({ rgb: [buf[0], buf[1], buf[2]], at: Date.now() }); buf = buf.subarray(12); } });
    p.exited = new Promise(r => p.on('exit', () => r()));
    return p;
}

const near = (rgb, want) => rgb.every((v, i) => Math.abs(v - want[i]) <= 12);

/**
 * From `from` on: the platform's timestamps never go back or jump, and no gap is long. The stream's clock is never
 * ahead of the wall since the output's ffmpeg started (`startedAt`, its 0 is later than that): jumps forward, even
 * small ones at each switch, would add up to that. Behind is allowed: an output that fell behind on a busy machine
 * catches up.
 */
function assertSmooth(tags, what, { from, maxGapMs, startedAt }) {
    const v = tags.filter(x => x.at >= from);
    assert.ok(v.length > 50, `${what}: pictures (${v.length})`);
    let gap = 0;
    let ahead = -Infinity;
    for (let i = 1; i < v.length; i++) {
        const dts = v[i].ts - v[i - 1].ts;
        const dwall = v[i].at - v[i - 1].at;
        assert.ok(dts >= 0, `${what}: timestamp went back at ${i} (${v[i - 1].ts} → ${v[i].ts})`);
        assert.ok(dts <= dwall + 1500, `${what}: timestamp jumped ${dts} ms in ${dwall} ms at ${i}`);
        gap = Math.max(gap, dwall);
        ahead = Math.max(ahead, v[i].ts - (v[i].at - startedAt));
    }
    assert.ok(gap <= maxGapMs, `${what}: no picture for ${gap} ms`);
    assert.ok(ahead <= 500, `${what}: the stream's clock ran ${ahead} ms ahead of the wall`);
    console.log(`  ${what}: ${v.length} pictures, longest gap ${gap} ms, at most ${Math.round(ahead)} ms ahead of the wall`);
}

/** The worker's log lines about the hold, with when they were written. */
const heard = [];
const hearing = { ...silent, log: (m) => { if (/\[hold\]|source/.test(m)) heard.push({ m: String(m), at: Date.now() }); } };

let api;
let webrtc;
let restream;
let coordinator;
let definition;
let platform;
let feed;
let planeA;
let planeB;
let lostAt;
let outputPid;

const session = async (id) => (await request(api.base, 'GET', `/api/v1/sessions/${id}`, as)).body.session;
const announce = async (liveStreamId, c) => await request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: SLOT, live_stream_id: liveStreamId, codecs: c } });
const runner = () => [...restream.runners().values()][0] || null;
const outputProc = () => { const r = runner(); return r && r.proc ? r.proc.pid : null; };

t('setup: the hold on, a stream held 2 "minutes" in its own colours, one platform', async () => {
    const egress = await freePort();
    const rtcMin = 20000 + Math.floor(Math.random() * 20000);
    api = await bootApi({ env: {
        OPENRE_HOLD: '1', OPENRE_HOLD_STALL_MS: '1000',
        OPENRE_LIVE_FEED: 'on', OPENRE_LIVE_LINK: 'off', OPENRE_RECORDING: 'off', OPENRE_THUMBNAILS: 'off',
        OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1',
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20),
        OPENRE_MEDIASOUP_MIN_PORT: String(rtcMin), OPENRE_MEDIASOUP_MAX_PORT: String(rtcMin + 80),
        OPENRE_WORKER_HEARTBEAT_MS: '300', OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_WEBRTC_MEDIA_STALL_MS: '8000',
    } });
    const { store, config } = api.rt;
    config.hold.minuteMs = 10000;   // 2 "minutes" are 20 s here (6 s for the hold that runs out, below)
    ({ definition } = await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: 'Slot 79',
        external_refs: [{ service: 'live', type: 'managed_stream', id: SLOT }] }));
    await store.definitions.update(definition.id, { hold: { minutes: 2, background: '#ffeecc', text: '#112233' } });
    const platformPort = await freePort();
    platform = platformAt(platformPort);
    await store.outputs.createDestination(definition.id, { platform: 'custom', name: 'platform', server_url: `rtmp://127.0.0.1:${platformPort}/app`, stream_key: 'fixture-sink-key' });
    webrtc = createWebrtc({ rt: api.rt, log: hearing, exit: () => {} });
    await webrtc.start();
    restream = createRestreamWorker({ rt: api.rt, log: silent, exit: () => {} });
    await restream.start();
    coordinator = createCoordinator({ rt: api.rt, media: null, log: silent });
    coordinator.start();
});

t('Live\'s feed goes live through the relay; the output re-encodes it to the platform as before', async () => {
    const r = await announce('9003', codecs(11111111, 22222222));
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    feed = r.body.feed;
    assert.strictEqual(feed.resumed, undefined);
    planeA = plane(feed, { vssrc: 11111111, assrc: 22222222 });
    await waitFor(async () => (await session(feed.session_id)).state === 'live', { what: 'the feed live', timeoutMs: 10000 });
    assert.strictEqual(webrtc.holdState(feed.session_id), 'source');
    await waitFor(() => platform.tags.length > 60 && platform.colours.length > 2, { what: 'pictures at the platform', timeoutMs: 45000 });
    outputPid = outputProc();
    assert.ok(outputPid, 'the output\'s ffmpeg');
    assert.ok(!near(platform.colours[platform.colours.length - 1].rgb, [0xff, 0xee, 0xcc]), 'the source, not the card');
});

t('the plane stops without an end: the session stays live, the platform stays connected and gets the card in the stream\'s colours', async () => {
    await sleep(2000);
    const stoppedAt = Date.now();
    planeA.kill('SIGKILL');
    await waitFor(() => webrtc.holdState(feed.session_id) === 'card', { what: 'the card', timeoutMs: 8000 });
    lostAt = Date.now();
    console.log(`  the card came ${lostAt - stoppedAt} ms after the plane stopped`);
    const s = await session(feed.session_id);
    assert.strictEqual(s.state, 'live');
    const lost = (await outboxEnvelopes(api.rt.db)).find(e => e.event_type === 'openre.session.updated' && e.payload.source === 'lost' && e.payload.session_id === feed.session_id);
    assert.ok(lost, 'openre.session.updated { source: lost } for Live');
    await waitFor(() => platform.colours.some(c => c.at > lostAt && near(c.rgb, [0xff, 0xee, 0xcc])), { what: 'the card\'s colour at the platform', timeoutMs: 10000 });
    await sleep(1500);
    assert.strictEqual(platform.exitCode, null, 'the platform\'s one connection is still up');
    assert.strictEqual(outputProc(), outputPid, 'the same output ffmpeg: nothing restarted');
});

t('Live announces the studio back with new SSRCs and other settings: the same session, the same output, the same connection', async () => {
    const r = await announce('9003', codecs(33333333, 44444444));
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.feed.resumed, true, JSON.stringify(r.body));
    assert.strictEqual(r.body.feed.session_id, feed.session_id, 'the same session');
    assert.notStrictEqual(r.body.feed.video.port, feed.video.port, 'new ports for the new sender');
    const startedAt = Date.now();
    planeB = plane(r.body.feed, { vssrc: 33333333, assrc: 44444444, size: '426x240', rate: 20 });
    await waitFor(() => webrtc.holdState(feed.session_id) === 'source', { what: 'the source back', timeoutMs: 8000 });
    // Within 2 s of its first packet (a key frame a second here) the relay sends the new sender on to the output.
    const first = await waitFor(() => heard.find(x => x.at >= startedAt && /source is back/.test(x.m)), { what: 'the comeback heard' });
    const switched = await waitFor(() => heard.find(x => x.at >= startedAt && /on the source again/.test(x.m)), { what: 'the output on the source', timeoutMs: 8000 });
    console.log(`  the output was on the new sender ${switched.at - first.at} ms after its first packet`);
    assert.ok(switched.at - first.at <= 2000, `on the new sender within 2 s (${switched.at - first.at} ms)`);
    await waitFor(() => platform.colours.some(c => c.at > startedAt && !near(c.rgb, [0xff, 0xee, 0xcc])), { what: 'the source at the platform', timeoutMs: 10000 });
    const backAt = platform.colours.find(c => c.at > startedAt && !near(c.rgb, [0xff, 0xee, 0xcc])).at;
    console.log(`  the source was back at the platform ${backAt - startedAt} ms after the studio started sending`);
    assert.ok((await session(feed.session_id)).state === 'live');
    assert.ok((await outboxEnvelopes(api.rt.db)).some(e => e.event_type === 'openre.session.updated' && e.payload.source === 'live' && e.payload.session_id === feed.session_id));
    await sleep(3000);
    assert.strictEqual(platform.exitCode, null, 'the platform\'s one connection is still up');
    assert.strictEqual(outputProc(), outputPid, 'the same output ffmpeg');
    assert.ok(platform.colours.slice(-3).every(c => !near(c.rgb, [0xff, 0xee, 0xcc])), 'the card stopped');
    assertSmooth(platform.tags, 'platform', { from: lostAt - 4000, maxGapMs: 4000, startedAt: runner().startedAt });
});

t('the plane stops again and the stream\'s 2 minutes run out: the session ends, the platform with it', async () => {
    api.rt.config.hold.minuteMs = 3000;
    planeB.kill('SIGKILL');
    await waitFor(() => webrtc.holdState(feed.session_id) === 'card', { what: 'the card', timeoutMs: 8000 });
    const heldAt = Date.now();
    await sleep(4000);
    assert.strictEqual((await session(feed.session_id)).state, 'live', 'not before its time');
    const s = await waitFor(async () => { const x = await session(feed.session_id); return x.state === 'ended' ? x : null; }, { what: 'the end', timeoutMs: 15000 });
    console.log(`  ended ${Date.now() - heldAt} ms after the card came`);
    assert.strictEqual(s.end_reason, 'source_lost');
    await waitFor(() => platform.exitCode !== null, { what: 'the platform\'s connection to end', timeoutMs: 15000 });
});

t('a real end (Live\'s openre.session.end) ends at once: no card', async () => {
    const r = await announce('9004', codecs(55555555, 66666666));
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.notStrictEqual(r.body.feed.session_id, feed.session_id, 'a new session: the last one ended');
    const id = r.body.feed.session_id;
    const p = plane(r.body.feed, { vssrc: 55555555, assrc: 66666666 });
    await waitFor(async () => (await session(id)).state === 'live', { what: 'live', timeoutMs: 10000 });
    const end = await request(api.base, 'POST', `/api/v1/sessions/${id}/end`, as);
    assert.ok(end.status === 200 || end.status === 202, JSON.stringify(end.body));
    p.kill('SIGKILL');
    const at = Date.now();
    let card = false;
    const s = await waitFor(async () => { if (webrtc.holdState(id) === 'card') card = true; const x = await session(id); return x.state === 'ended' ? x : null; }, { what: 'ended', timeoutMs: 8000, intervalMs: 20 });
    console.log(`  ended ${Date.now() - at} ms after the end was asked for`);
    assert.strictEqual(card, false, 'never the card');
    assert.strictEqual(s.end_reason, 'end_requested');
    assert.ok(!(await outboxEnvelopes(api.rt.db)).some(e => e.event_type === 'openre.session.updated' && e.payload.source === 'lost' && e.payload.session_id === id), 'never told as lost');
});

t('teardown', async () => {
    await coordinator.stop();
    restream.runtime.stop();
    for (const r of restream.runners().values()) r.stop('test over', { reportState: false });
    await sleep(500);
    webrtc.runtime.stop();
    await webrtc.close();
    for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } }
    await sleep(100);
    await api.close();
});

t.run();
