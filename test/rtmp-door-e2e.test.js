'use strict';
// The RTMP door end to end with real ffmpeg (docs/rtmp-door.md): OBS publishes with a key OpenRestream does not know,
// a fake Live says yes, and the ingest worker pushes the stream to Live's "RTMP server" (ffmpeg -listen, which writes
// what it gets). That server is stopped for 8 s mid-stream and started again: OBS keeps its one connection, the new
// server gets a decodable picture within 3 s, timestamps never go back, and the buffer stays bounded. A wrong key is
// refused in under 1 s; OBS leaving and Live's end are passed on within 1 s; a drain (an update of OpenRestream) keeps it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createRtmpIngest } = require('../workers/rtmp-ingest');
const { flvParser } = require('../workers/hold-relay');
const { runtime, freePort, waitFor, sleep, suite, hasFfmpeg, silent } = require('./helpers');

if (!hasFfmpeg()) {
    console.log('rtmp-door-e2e: skipped (no ffmpeg on PATH)');
    process.exit(0);
}

const t = suite('rtmp-door-e2e');
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } } });
const REF = 'live:managed_stream:12';

function run(args) {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    p.exited = new Promise(r => p.on('exit', (code, signal) => { p.exitedAt = Date.now(); r({ code, signal }); }));
    procs.push(p);
    return p;
}

/** OBS: one encoder, a key frame each second. */
const obs = (url) => run(['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-f', 'flv', url]);

/** OBS with HEVC: ffmpeg writes it as enhanced RTMP (FourCC hvc1), as OBS does. */
const obsHevc = (url) => run(['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:pools=1', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-f', 'flv', url]);

/** Live's RTMP server on this machine: takes one publisher and writes what it gets, timestamps as they came. */
function liveServer(port) {
    const p = run(['-hide_banner', '-loglevel', 'error', '-probesize', '500000', '-analyzeduration', '500000', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/door-12`,
        '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-copyts', '-flush_packets', '1', '-f', 'flv', 'pipe:1']);
    p.startedAt = Date.now();
    p.tags = [];
    p.bytes = [];
    const parse = flvParser((tag) => p.tags.push({ type: tag.type, ts: tag.ts, at: Date.now(), header: tag.data[1] === 0 && (tag.type === 9 || (tag.data[0] >> 4) === 10), key: tag.type === 9 && (tag.data[0] >> 4) === 1 && tag.data[1] === 1 }));
    p.stdout.on('data', (c) => { p.bytes.push(c); parse(c); });
    p.video = () => p.tags.filter(x => x.type === 9 && !x.header);
    p.audio = () => p.tags.filter(x => x.type === 8 && !x.header);
    return p;
}

let rt;
let ingest;
let url;
let livePort;
let exits = 0;
const asks = [];
const refusals = [];

function fakeLiveFetch(u, opts) {
    if (String(u).endsWith('/oauth/token')) return Promise.resolve(new Response(JSON.stringify({ access_token: 'tok-live', expires_in: 300 }), { status: 200 }));
    if (String(u).endsWith('/internal/openre/rtmp-key')) {
        const { key } = JSON.parse(opts.body);
        asks.push({ key, at: Date.now() });
        if (!['live-key-12', 'live-key-hevc', 'live-key-h264-only'].includes(key)) return Promise.resolve(new Response('{}', { status: 403 }));
        const video = key === 'live-key-hevc' ? { video: ['avc', 'hevc'] } : {};
        const ref = key === 'live-key-12' ? REF : `live:managed_stream:${key}`;
        return Promise.resolve(new Response(JSON.stringify({ stream_ref: ref, slot_ref: 'live:slot:3', user_ref: 'live:user:45', live_url: `rtmp://127.0.0.1:${livePort}/live/door-12`, hold_s: 120, ...video }), { status: 200 }));
    }
    if (String(u).endsWith('/internal/openre/rtmp-door/refused')) {
        refusals.push({ ...JSON.parse(opts.body), auth: opts.headers.Authorization, at: Date.now() });
        return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
}

t('setup: an RTMP ingest with the door on', async () => {
    const rtmpPort = await freePort();
    livePort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    rt = await runtime({ env: {
        OPENRE_RTMP_DOOR: '1', OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_LIVE_INTERNAL_URL: 'http://live.test', OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20), OPENRE_WORKER_HEARTBEAT_MS: '250',
    } });
    ingest = createRtmpIngest({ rt, log: silent, exit: () => { exits++; }, fetchImpl: fakeLiveFetch });
    await ingest.start();
    url = `rtmp://127.0.0.1:${rtmpPort}/live`;
});

t('a wrong key is refused in under 1 s', async () => {
    const p = obs(`${url}/not-a-key`);
    const { code } = await p.exited;
    assert.notStrictEqual(code, 0);
    const ask = asks.find(a => a.key === 'not-a-key');
    assert.ok(ask, 'asked of Live');
    assert.ok(p.exitedAt - ask.at < 1000, `refused ${p.exitedAt - ask.at} ms after Live was asked`);
    assert.strictEqual(ingest.doorStreams().length, 0);
});

t('OBS sends HEVC (enhanced RTMP) and Live\'s server takes HEVC: it goes on as HEVC, a picture that decodes', async () => {
    const live = liveServer(livePort);
    await sleep(300);
    const enc = obsHevc(`${url}/live-key-hevc`);
    await waitFor(() => live.video().length > 15, { what: 'HEVC pictures at Live', timeoutMs: 15000 });
    assert.strictEqual(ingest.doorStreams()[0].video, 'hevc');
    enc.kill('SIGKILL');
    await live.exited;
    const file = path.join(rt.dir, 'hevc.flv');
    fs.writeFileSync(file, Buffer.concat(live.bytes));
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    assert.strictEqual(probe.stdout.trim(), 'hevc', probe.stderr);
    const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.strictEqual(decode.status, 0, `a decodable picture: ${decode.stderr}`);
    await waitFor(() => ingest.doorStreams().length === 0, { what: 'the door stream gone' });
    assert.strictEqual(refusals.length, 0);
});

t('HEVC where Live\'s server takes only H.264: refused in plain words within 1 s, Live told once, nothing pushed', async () => {
    const live = liveServer(livePort);
    try {
        const enc = obsHevc(`${url}/live-key-h264-only`);
        await waitFor(() => refusals.length === 1, { what: 'Live told', timeoutMs: 10000 });
        await enc.exited;
        const [r] = refusals;
        assert.strictEqual(r.stream_ref, 'live:managed_stream:live-key-h264-only');
        assert.deepStrictEqual([r.reason, r.video, r.auth], ['video_not_taken', 'hevc', 'Bearer tok-live']);
        assert.match(r.words, /cannot take HEVC \(H\.265\) video yet\. In OBS, pick an H\.264 encoder/);
        // From the refusal on: the encoder's own start (ffmpeg 8 takes longer than 6) is not the door's time.
        assert.ok(enc.exitedAt - r.at < 1000, `OBS closed ${enc.exitedAt - r.at} ms after it was refused`);
        const asked = asks.find(a => a.key === 'live-key-h264-only').at;
        assert.ok(r.at - asked < 4000, `refused ${r.at - asked} ms after Live was asked`);
        await sleep(500);
        assert.strictEqual(live.tags.length, 0, 'nothing reached Live\'s server');
    } finally {
        // Whatever failed: the stand-in lets its port go, or every test after this one talks to it.
        live.kill('SIGKILL');
        await live.exited;
    }
    await waitFor(() => ingest.doorStreams().length === 0, { what: 'the door stream gone' });
});

let first;
let second;
let encoder;

t('Live\'s key: the stream goes on to Live\'s RTMP server as it is', async () => {
    first = liveServer(livePort);
    await sleep(300);
    encoder = obs(`${url}/live-key-12`);
    await waitFor(() => first.video().length > 30, { what: 'pictures at Live', timeoutMs: 15000 });
    const [d] = ingest.doorStreams();
    assert.strictEqual(d.stream_ref, REF);
    assert.strictEqual(d.pushing, true);
    await waitFor(async () => (await rt.store.workers.get(ingest.runtime.me.id)).endpoints.door_streams === 1, { what: 'the count in the worker row' });
});

t('Live restarts (its RTMP server away for 8 s): OBS stays connected, the stream comes back within 3 s', async () => {
    const doorId = ingest.doorStreams()[0].door_id;
    first.kill('SIGKILL');
    await first.exited;
    let maxMs = 0;
    let maxBytes = 0;
    for (let i = 0; i < 16; i++) {
        await sleep(500);
        const [d] = ingest.doorStreams();
        maxMs = Math.max(maxMs, d.buffered_ms);
        maxBytes = Math.max(maxBytes, d.buffered_bytes);
        assert.strictEqual(encoder.exitCode, null, 'OBS is still connected');
    }
    assert.ok(ingest.doorStreams()[0].away, 'the door knows Live is away');
    assert.ok(maxMs <= 6000 && maxBytes <= 12 * 1024 * 1024 && maxBytes > 0, `buffer bounded (${maxMs} ms, ${maxBytes} bytes)`);
    second = liveServer(livePort);
    await waitFor(() => second.video().some(x => x.key), { what: 'a key frame at Live again', timeoutMs: 5000 });
    const back = second.video().find(x => x.key).at - second.startedAt;
    console.log(`  a key frame ${back} ms after Live's RTMP server was back`);
    // Each push tries again within 1.25 s of Live's return (a little apart for each stream): back within 3 s.
    assert.ok(back < 3000, `picture ${back} ms after Live came back`);
    await waitFor(() => second.video().length > 30, { what: 'pictures after the comeback', timeoutMs: 10000 });
    assert.ok(second.audio().length > 30, 'and sound');
    assert.strictEqual(second.video()[0].key, true, 'it starts with a key frame');
    assert.ok(second.tags.some(x => x.header), 'and the headers');
    assert.strictEqual(encoder.exitCode, null);
    assert.deepStrictEqual(ingest.doorStreams().map(d => d.door_id), [doorId], 'the same one connection from OBS');
    assert.strictEqual(asks.filter(a => a.key === 'live-key-12').length, 1);
    for (const kind of [8, 9]) {
        // Sequence headers are left out: ffmpeg's FLV muxer writes them at 0 at the start of each connection.
        const ts = [...first.tags, ...second.tags].filter(x => x.type === kind && !x.header).map(x => x.ts);
        for (let i = 1; i < ts.length; i++) assert.ok(ts[i] >= ts[i - 1], `timestamps of type ${kind} never go back (${ts[i - 1]} → ${ts[i]})`);
    }
    const file = path.join(rt.dir, 'after.flv');
    fs.writeFileSync(file, Buffer.concat(second.bytes));
    const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.strictEqual(decode.status, 0, `a decodable picture: ${decode.stderr}`);
});

t('OBS leaves: the push to Live ends within 1 s', async () => {
    encoder.kill('SIGKILL');
    const gone = Date.now();
    await second.exited;
    assert.ok(second.exitedAt - gone < 1000, `Live saw the end ${second.exitedAt - gone} ms after OBS left`);
    await waitFor(() => ingest.doorStreams().length === 0, { what: 'the door stream gone' });
});

t('Live ends it (POST …/door/:stream_ref/end on the worker): OBS\'s side closes within 1 s, the push with it', async () => {
    const live = liveServer(livePort);
    await sleep(300);
    encoder = obs(`${url}/live-key-12`);
    await waitFor(() => live.video().length > 15, { what: 'pictures at Live', timeoutMs: 15000 });
    assert.strictEqual(asks.filter(a => a.key === 'live-key-12').length, 1, 'the answer was cached');
    const asked = Date.now();
    const r = await fetch(`http://127.0.0.1:${ingest.endpoints().flvPort}/door/${encodeURIComponent(REF)}/end`, { method: 'POST' });
    assert.deepStrictEqual(await r.json(), { ended: 1 });
    await encoder.exited;
    await live.exited;
    assert.ok(encoder.exitedAt - asked < 1000, `OBS closed ${encoder.exitedAt - asked} ms after the end`);
    assert.ok(live.exitedAt - asked < 1000, `Live saw the end ${live.exitedAt - asked} ms after it`);
    await waitFor(() => ingest.doorStreams().length === 0, { what: 'the door stream gone' });
});

t('after Live\'s end the key is asked again: a ban holds at once', async () => {
    const live = liveServer(livePort);
    await sleep(300);
    encoder = obs(`${url}/live-key-12`);
    await waitFor(() => live.video().length > 15, { what: 'pictures at Live', timeoutMs: 15000 });
    assert.strictEqual(asks.filter(a => a.key === 'live-key-12').length, 2, 'asked of Live again after the end');
});

t('an update of OpenRestream: the draining worker keeps the stream until OBS leaves', async () => {
    const live = procs.filter(p => p.tags).pop();
    await ingest.drain('update');
    assert.strictEqual(ingest.runtime.draining, true);
    const before = live.video().length;
    await sleep(1500);
    assert.ok(live.video().length > before + 10, 'pictures still go to Live');
    assert.strictEqual(encoder.exitCode, null);
    assert.strictEqual(exits, 0, 'the worker stays while the stream runs');
    encoder.kill('SIGKILL');
    await live.exited;
    await waitFor(() => exits === 1, { what: 'the drained worker goes once the stream is over' });
});

t('teardown', async () => { await ingest.close(); });

t.run();
