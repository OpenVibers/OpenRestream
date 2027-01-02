'use strict';
// A door stream's own places (OPENRE_RTMP_DOOR_PLACES, docs/rtmp-door.md "The stream's own places"), with real ffmpeg:
// OBS publishes Live's key to the door; the OpenRestream stream of Live's stream_ref gets an ordinary RTMP session on
// the ingest worker, and the restream worker sends it to the stream's destination from the door's own feed, never
// from Live. Live's feed session of the stream is asked to end first (the door wins), Live's announce is refused
// while the door has it, and the destination keeps its picture while Live's RTMP server is away. The slot of another
// Live user feeds nothing, nor does video Live cannot take; ending the session ends the places only.
const assert = require('assert');
const { spawn } = require('child_process');
const { createRtmpIngest } = require('../workers/rtmp-ingest');
const { createRestreamWorker } = require('../workers/restream-worker');
const { createCoordinator } = require('../server/coordinator');
const { flvParser } = require('../workers/hold-relay');
const { bootApi, request, serviceToken, freePort, waitFor, sleep, suite, hasFfmpeg, silent, OWNER } = require('./helpers');

if (!hasFfmpeg()) {
    console.log('rtmp-door-places-e2e: skipped (no ffmpeg on PATH)');
    process.exit(0);
}

const t = suite('rtmp-door-places-e2e');
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } } });

function run(args) {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    p.exited = new Promise(r => p.on('exit', (code, signal) => r({ code, signal })));
    procs.push(p);
    return p;
}

const obsHevc = (url) => run(['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:pools=1', '-g', '15', '-f', 'flv', url]);

const obs = (url) => run(['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-f', 'flv', url]);

/** An RTMP server that takes one publisher and counts its pictures: Live's, or the destination's. */
function server(url) {
    const p = run(['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', url, '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-f', 'flv', 'pipe:1']);
    p.video = 0;
    const parse = flvParser((tag) => { if (tag.type === 9 && tag.data[1] === 1) p.video++; });
    p.stdout.on('data', parse);
    return p;
}

let api;
let ingest;
let restream;
let coordinator;
let url;
let livePort;
let live;
let sink;
let encoder;
let slot12;
let slot13;
let slot14;
let sessionId;
const refusals = [];
const liveToken = serviceToken('live', ['openre.stream.write', 'openre.session.read', 'openre.session.end']);
const as = { token: liveToken, headers: { 'X-OV-Subject': OWNER } };

function fakeLiveFetch(u, opts) {
    if (String(u).endsWith('/oauth/token')) return Promise.resolve(new Response(JSON.stringify({ access_token: 'tok-live', expires_in: 300 }), { status: 200 }));
    if (String(u).endsWith('/internal/openre/rtmp-key')) {
        const slot = { 'live-key-12': '12', 'live-key-13': '13', 'live-key-14': '14' }[JSON.parse(opts.body).key];
        if (!slot) return Promise.resolve(new Response('{}', { status: 403 }));
        return Promise.resolve(new Response(JSON.stringify({ stream_ref: `live:managed_stream:${slot}`, user_ref: 'live:user:45', live_url: `rtmp://127.0.0.1:${livePort}/live/door-${slot}`, hold_s: 120 }), { status: 200 }));
    }
    if (String(u).endsWith('/internal/openre/rtmp-door/refused')) { refusals.push(JSON.parse(opts.body)); return Promise.resolve(new Response(null, { status: 204 })); }
    return fetch(u, opts);
}

const door = (ref) => ingest.doorStreams().find(d => d.stream_ref === ref);
const announce = () => request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: '12', live_stream_id: '9101', codecs: { video: { codecs: [{}], encodings: [{}] } } } });

t('setup: the door on with its places; two Live slots with a destination each; API, coordinator and restream worker', async () => {
    const rtmpPort = await freePort();
    livePort = await freePort();
    const sinkPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    api = await bootApi({ env: {
        OPENRE_RTMP_DOOR: '1', OPENRE_RTMP_DOOR_PLACES: '1', OPENRE_LIVE_FEED: 'on', OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_LIVE_INTERNAL_URL: 'http://live.test',
        OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20),
        OPENRE_WORKER_HEARTBEAT_MS: '250', OPENRE_OUTPUT_START_DELAY_MS: '0', OPENRE_RECORDING: 'off', OPENRE_THUMBNAILS: 'off', OPENRE_LIVE_LINK: 'off',
    } });
    const { store } = api.rt;
    const mk = async (slot, user) => (await store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: `Slot ${slot}`,
        external_refs: [{ service: 'live', type: 'managed_stream', id: slot }, { service: 'live', type: 'user', id: user }] })).definition;
    slot12 = await mk('12', '45');
    slot13 = await mk('13', '99'); // Live says user 45 for it: not this stream's user
    slot14 = await mk('14', '45');
    await store.outputs.createDestination(slot14.id, { platform: 'custom', name: 'three', server_url: `rtmp://127.0.0.1:${sinkPort}/app`, stream_key: 'fixture-three' });
    await store.outputs.createDestination(slot12.id, { platform: 'custom', name: 'one', server_url: `rtmp://127.0.0.1:${sinkPort}/app`, stream_key: 'fixture-dest' });
    await store.outputs.createDestination(slot13.id, { platform: 'custom', name: 'two', server_url: `rtmp://127.0.0.1:${sinkPort}/app`, stream_key: 'fixture-other' });
    sink = server(`rtmp://127.0.0.1:${sinkPort}/app/fixture-dest`);
    ingest = createRtmpIngest({ rt: api.rt, log: silent, exit: () => {}, fetchImpl: fakeLiveFetch });
    await ingest.start();
    url = `rtmp://127.0.0.1:${rtmpPort}/live`;
});

t('the door wins: Live\'s feed session of the stream is asked to end, then the door\'s session has the stream', async () => {
    const { store } = api.rt;
    // Live's feed of slot 12, as a WebRTC worker holds it (Live announced its copy before the door took OBS).
    const webrtc = await store.workers.register({ kind: 'webrtc' });
    const feed = (await store.sessions.admit({ definition: slot12, key: null, protocol: 'rtmp', worker: webrtc, source: 'live_feed' })).session;
    live = server(`rtmp://127.0.0.1:${livePort}/live/door-12`);
    await sleep(300);
    encoder = obs(`${url}/live-key-12`);
    await waitFor(async () => (await store.sessions.get(feed.id)).desired_state === 'end', { what: 'Live\'s feed asked to end', timeoutMs: 15000 });
    assert.match((await store.sessions.get(feed.id)).end_requested_by, /^rtmp-door:dor_/);
    assert.strictEqual(door('live:managed_stream:12').session_id, null, 'never two sessions of one stream');
    await store.sessions.finish(feed.id, { reason: 'end_requested' }); // its worker ends it at its next beat
    await waitFor(() => door('live:managed_stream:12').session_id, { what: 'the door\'s session', timeoutMs: 5000 });
    sessionId = door('live:managed_stream:12').session_id;
    const s = await store.sessions.get(sessionId);
    assert.deepStrictEqual([s.definition_id, s.protocol, s.state, s.worker_id, s.media_info.source], [slot12.id, 'rtmp', 'live', ingest.runtime.me.id, 'door']);
    const r = await announce();
    assert.deepStrictEqual([r.status, r.body.code], [409, 'openre.feed_in_door'], 'Live\'s copy is not taken while the door has it');
});

t('the destination gets the picture from the door\'s feed, not from Live', async () => {
    const { store } = api.rt;
    const pb = await store.sessions.playback(await store.sessions.get(sessionId));
    assert.strictEqual(pb.flv.internal_url, `http://127.0.0.1:${ingest.endpoints().flvPort}/live/${sessionId}.flv`, 'read from the ingest worker that holds OBS');
    restream = createRestreamWorker({ rt: api.rt, log: silent, exit: () => {} });
    await restream.start();
    coordinator = createCoordinator({ rt: api.rt, media: null, log: silent });
    coordinator.start();
    await waitFor(() => sink.video > 30, { what: 'pictures at the destination', timeoutMs: 30000 });
    assert.ok(live.video > 30, 'and at Live');
});

t('Live restarts (its RTMP server away for 4 s): the destination keeps its picture all along', async () => {
    live.kill('SIGKILL');
    await live.exited;
    for (let i = 0; i < 4; i++) {
        const before = sink.video;
        await sleep(1000);
        assert.ok(sink.video > before + 5, `pictures at the destination in second ${i + 1} of Live's absence (${sink.video - before})`);
    }
    assert.strictEqual(door('live:managed_stream:12').away, true);
    assert.strictEqual((await api.rt.store.sessions.get(sessionId)).state, 'live');
    live = server(`rtmp://127.0.0.1:${livePort}/live/door-12`);
    await waitFor(() => live.video > 15, { what: 'pictures at Live again', timeoutMs: 10000 });
    assert.strictEqual(encoder.exitCode, null, 'one OBS connection throughout');
});

t('a slot whose stream names another Live user: its places are not fed', async () => {
    const other = obs(`${url}/live-key-13`);
    try {
        await waitFor(() => door('live:managed_stream:13'), { what: 'the second door stream', timeoutMs: 15000 });
        await sleep(1500);
        assert.strictEqual(door('live:managed_stream:13').session_id, null);
        assert.deepStrictEqual(await api.rt.store.sessions.openFor(slot13.id), []);
    } finally { other.kill('SIGKILL'); await other.exited; }
});

t('HEVC where Live\'s server takes only H.264: refused in words, and no place of it ever started', async () => {
    const enc = obsHevc(`${url}/live-key-14`);
    await enc.exited;
    await waitFor(() => !door('live:managed_stream:14'), { what: 'the refused stream gone' });
    assert.deepStrictEqual(refusals.map(r => [r.stream_ref, r.reason, r.video]), [['live:managed_stream:14', 'video_not_taken', 'hevc']]);
    await sleep(500);
    assert.deepStrictEqual(await api.rt.store.sessions.list({ definition_id: slot14.id }), [], 'not one session');
});

t('the session is ended (the stream switched off, or an end asked for): the places end, OBS\'s push to Live goes on', async () => {
    const r = await request(api.base, 'POST', `/api/v1/sessions/${sessionId}/end`, { ...as, body: { reason: 'stream_ended' } });
    assert.ok([200, 202].includes(r.status), JSON.stringify(r.body));
    await waitFor(async () => (await api.rt.store.sessions.get(sessionId)).state === 'ended', { what: 'the session ended', timeoutMs: 10000 });
    await sink.exited;
    const before = live.video;
    await sleep(1500);
    assert.ok(live.video > before + 10, 'pictures still go to Live');
    assert.strictEqual(encoder.exitCode, null, 'OBS still connected');
    assert.strictEqual(door('live:managed_stream:12').session_id, null, 'not started again for this connection');
    assert.deepStrictEqual(await api.rt.store.sessions.openFor(slot12.id), []);
});

t('teardown', async () => {
    encoder.kill('SIGKILL');
    await waitFor(() => ingest.doorStreams().length === 0, { what: 'the door streams gone' });
    await coordinator.stop();
    restream.runtime.stop();
    for (const r of restream.runners().values()) r.stop('test over', { reportState: false });
    await sleep(500);
    ingest.runtime.stop();
    await ingest.close();
    await api.close();
});

t.run();
