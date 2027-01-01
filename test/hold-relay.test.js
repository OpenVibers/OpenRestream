'use strict';
// The stream that never drops (OPENRE_HOLD), end to end with real ffmpeg: a source that dies without a proper end,
// comes back with other settings on the same key, a proper end, a hold that runs out after the streamer's own time in
// their colours, and a stream whose streamer chose no hold. Two fake destinations
// measure timestamps and gaps: a reader of the session's loopback FLV (what Live and the outputs read), and a whole
// restream chain — the output's own codec-copy ffmpeg pushing to an RTMP "platform" that writes what it gets.
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const { createRtmpIngest } = require('../workers/rtmp-ingest');
const { flvParser } = require('../workers/hold-relay');
const { holdOf } = require('../server/hold');
const { rtmpCopyArgs } = require('../workers/restream/ffmpeg-args');
const { runtime, freePort, waitFor, sleep, suite, hasFfmpeg, silent, outboxEnvelopes, OWNER } = require('./helpers');

if (!hasFfmpeg()) {
    console.log('hold-relay: skipped (no ffmpeg on PATH)');
    process.exit(0);
}

const t = suite('hold-relay');
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } } });

function run(args) {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    p.err = '';
    p.stderr.on('data', (c) => { p.err += c; });
    p.exited = new Promise(r => p.on('exit', (code, signal) => r({ code, signal })));
    procs.push(p);
    return p;
}

/** An encoder like OBS: its own size, rate and sample rate. */
function source(url, { size = '320x240', rate = 15, ar = 44100 } = {}) {
    return run(['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}`, '-re', '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${ar}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', String(rate), '-c:a', 'aac', '-ar', String(ar), '-b:a', '64k', '-f', 'flv', url]);
}

/** A destination that records every tag it gets: { tags: [{ type, ts, at, header }], ended }. */
function measure() {
    const m = { tags: [], ended: false };
    m.feed = flvParser((tag) => m.tags.push({ type: tag.type, ts: tag.ts, at: Date.now(), header: tag.type === 9 && tag.data[1] === 0 }));
    m.video = () => m.tags.filter(x => x.type === 9 && !x.header);
    m.headers = () => m.tags.filter(x => x.header).length;
    return m;
}

function reader(url) {
    const m = measure();
    http.get(url, (res) => { res.on('data', m.feed); res.on('end', () => { m.ended = true; }); }).on('error', () => { m.ended = true; });
    return m;
}

/**
 * From `from` on, and a second after its first picture (a destination's start-up burst is not the point): timestamps never go back, never jump, and
 * follow the wall clock; no gap between pictures is long.
 */
function assertSmooth(m, what, { maxGapMs, from }) {
    const all = m.video();
    const v = all.filter(x => x.at >= Math.max(from, all[0].at + 1000)); // after the destination's own probe burst
    for (let i = 1; i < v.length; i++) {
        const dts = v[i].ts - v[i - 1].ts;
        const dwall = v[i].at - v[i - 1].at;
        assert.ok(dts >= 0, `${what}: timestamp went back at ${i} (${v[i - 1].ts} → ${v[i].ts})`);
        assert.ok(dts <= dwall + 1500, `${what}: timestamp jumped ${dts} ms in ${dwall} ms at ${i}`);
        assert.ok(dwall <= maxGapMs, `${what}: no picture for ${dwall} ms at ${i}`);
    }
    const spanTs = v[v.length - 1].ts - v[0].ts;
    const spanWall = v[v.length - 1].at - v[0].at;
    assert.ok(Math.abs(spanTs - spanWall) < 2500, `${what}: the clock follows the wall (${spanTs} ms of stream in ${spanWall} ms)`);
    let gap = 0;
    for (let i = 1; i < v.length; i++) gap = Math.max(gap, v[i].at - v[i - 1].at);
    console.log(`  ${what}: ${v.length} pictures, ${spanTs} ms of stream in ${spanWall} ms, longest gap ${gap} ms`);
}

let rt;
let ingest;
let rtmpPort;
let definition;
let key;
let sessionId;
let flvUrl;
let direct;
let platform;
let output;
let lostAt;

async function liveSession() {
    const open = await rt.store.sessions.openFor(definition.id);
    return open.find(s => s.state === 'live') || null;
}

t('setup: an RTMP ingest with the hold on and a stream', async () => {
    rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    rt = await runtime({ env: {
        OPENRE_HOLD: '1', OPENRE_HOLD_STALL_MS: '1500', OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20), OPENRE_WORKER_HEARTBEAT_MS: '250',
    } });
    assert.strictEqual(rt.config.hold.enabled, true);
    ingest = createRtmpIngest({ rt, log: silent, exit: () => {} });
    await ingest.start();
    ({ definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Hold' }));
    assert.strictEqual(holdOf(definition).minutes, 5, 'five minutes to begin with');
});

t('the switch is off by default; how long is the stream\'s own', async () => {
    const { load } = require('../server/config');
    assert.strictEqual(load({}).hold.enabled, false);
    assert.strictEqual(load({ OPENRE_HOLD: '1' }).hold.enabled, true);
    assert.strictEqual(load({ OPENRE_HOLD: '1' }).hold.minuteMs, 60000);
});

t('a source goes live; a reader and a copy restream to a platform get it', async () => {
    source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`);
    const s = await waitFor(liveSession, { what: 'session live', timeoutMs: 15000 });
    sessionId = s.id;
    await waitFor(() => ingest.holdState(sessionId) === 'source', { what: 'relay on the source', timeoutMs: 10000 });
    flvUrl = `http://127.0.0.1:${ingest.endpoints().flvPort}/live/${sessionId}.flv`;
    direct = reader(flvUrl);
    // The platform: an RTMP server that copies what it gets to its stdout, which is measured.
    const platformPort = await freePort();
    platform = run(['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${platformPort}/app/key`, '-c', 'copy', '-flush_packets', '1', '-f', 'flv', 'pipe:1']);
    platform.m = measure();
    platform.stdout.on('data', platform.m.feed);
    await sleep(300);
    // The output exactly as OutputRunner runs it for an RTMP session: codec copy, no encode.
    output = run(rtmpCopyArgs(flvUrl, `rtmp://127.0.0.1:${platformPort}/app/key`));
    await waitFor(() => platform.m.video().length > 30 && direct.video().length > 30, { what: 'pictures at both destinations', timeoutMs: 15000 });
});

t('the source dies without an end: the session stays live, everybody stays connected and gets the card', async () => {
    const first = procs[0];
    await sleep(3000);
    const killedAt = Date.now();
    first.kill('SIGKILL');
    await waitFor(() => ingest.holdState(sessionId) === 'card', { what: 'the card', timeoutMs: 8000 });
    lostAt = Date.now();
    console.log(`  the card came ${lostAt - killedAt} ms after the source died`);
    const s = await rt.store.sessions.get(sessionId);
    assert.strictEqual(s.state, 'live');
    assert.ok(s.media_info.source_lost_at > 0, 'source_lost_at recorded');
    const lost = (await outboxEnvelopes(rt.db)).find(e => e.event_type === 'openre.session.updated' && e.payload.source === 'lost');
    assert.ok(lost, 'openre.session.updated { source: lost } for Live');
    await sleep(3000);
    const during = direct.video().filter(x => x.at > lostAt);
    assert.ok(during.length > 30, `the card kept the pictures coming (${during.length})`);
    assert.strictEqual(direct.ended, false);
    assert.strictEqual(output.exitCode, null, 'the output (codec copy) never stopped');
    assert.strictEqual((await rt.store.sessions.openFor(definition.id)).length, 1);
});

t('it comes back with other settings on the same key: the same session, within 2 s of its first frame', async () => {
    source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`, { size: '640x360', rate: 25, ar: 48000 });
    await waitFor(() => ingest.publishers().some(p => p.sessionId === sessionId), { what: 'publisher back', timeoutMs: 10000 });
    const backAt = Date.now();
    await waitFor(() => ingest.holdState(sessionId) === 'source', { what: 'relay back on the source', timeoutMs: 5000 });
    assert.ok(Date.now() - backAt < 2000, `back on the source in ${Date.now() - backAt} ms`);
    await waitFor(async () => !(await rt.store.sessions.get(sessionId)).media_info.source_lost_at, { what: 'source_lost_at cleared' });
    assert.ok((await outboxEnvelopes(rt.db)).some(e => e.event_type === 'openre.session.updated' && e.payload.source === 'live'));
    await sleep(3000);
    assert.strictEqual((await rt.store.sessions.openFor(definition.id)).length, 1, 'no second session');
    assert.ok(direct.headers() >= 3, 'each switch sent new sequence headers');
    assert.strictEqual(output.exitCode, null, 'the output never stopped');
    assert.strictEqual(platform.exitCode, null, 'the platform never lost its stream');
    assertSmooth(direct, 'reader', { maxGapMs: 4000, from: lostAt - 5000 });
    assertSmooth(platform.m, 'platform', { maxGapMs: 4000, from: lostAt - 5000 });
});

t('a proper end ends at once, without a card', async () => {
    const before = direct.headers();
    procs[procs.length - 1].kill('SIGINT'); // ffmpeg ends its publish: FCUnpublish + deleteStream
    await waitFor(async () => (await rt.store.sessions.get(sessionId)).state === 'ended', { what: 'session ended', timeoutMs: 3000 });
    await waitFor(() => direct.ended, { what: 'reader ended', timeoutMs: 3000 });
    assert.strictEqual(direct.headers(), before, 'no card after a proper end');
    assert.strictEqual((await rt.store.sessions.get(sessionId)).end_reason, 'publisher_disconnected');
    assert.strictEqual(ingest.holdState(sessionId), null);
});

t('a connection that hangs: the card after the stall, and a reconnect takes the same session over', async () => {
    const a = source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`);
    const s = await waitFor(liveSession, { what: 'session live', timeoutMs: 15000 });
    await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'relay on the source', timeoutMs: 10000 });
    const m = reader(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${s.id}.flv`);
    await waitFor(() => m.video().length > 5, { what: 'pictures' });
    a.kill('SIGSTOP'); // the line goes quiet; the connection stays open
    await waitFor(() => ingest.holdState(s.id) === 'card', { what: 'the card after the stall', timeoutMs: 6000 });
    const b = source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`, { size: '426x240', rate: 30 });
    await waitFor(() => ingest.holdState(s.id) === 'source' && ingest.publishers().length === 1, { what: 'the reconnect took over', timeoutMs: 10000 });
    assert.deepStrictEqual((await rt.store.sessions.openFor(definition.id)).map(x => x.id), [s.id], 'the same session, no duplicate refusal');
    assert.strictEqual(m.ended, false);
    a.kill('SIGKILL');
    b.kill('SIGINT');
    await waitFor(async () => (await rt.store.sessions.get(s.id)).state === 'ended', { what: 'ended', timeoutMs: 5000 });
});

/** The colour of the top left corner of the next picture at a session's loopback FLV: [r, g, b]. */
async function corner(url) {
    const g = run(['-hide_banner', '-loglevel', 'error', '-i', url, '-frames:v', '1', '-vf', 'crop=2:2:0:0,format=rgb24', '-f', 'rawvideo', 'pipe:1']);
    const bufs = [];
    g.stdout.on('data', (c) => bufs.push(c));
    const { code } = await g.exited;
    assert.strictEqual(code, 0, `the picture was read (${g.err})`);
    return [...Buffer.concat(bufs).subarray(0, 3)];
}

t('after the streamer\'s own time a held session ends properly; the card was in their colours', async () => {
    await rt.store.definitions.update(definition.id, { hold: { minutes: 2, background: '#ffeecc', text: '#112233' } });
    rt.config.hold.minuteMs = 3000; // 2 "minutes" are 6 s here
    const p = source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`);
    const s = await waitFor(liveSession, { what: 'new session live', timeoutMs: 15000 });
    assert.notStrictEqual(s.id, sessionId);
    await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'relay on the source', timeoutMs: 10000 });
    const m = reader(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${s.id}.flv`);
    await waitFor(() => m.video().length > 5, { what: 'pictures' });
    p.kill('SIGKILL');
    const killedAt = Date.now();
    await waitFor(() => ingest.holdState(s.id) === 'card', { what: 'the card', timeoutMs: 8000 });
    const [r, g, b] = await corner(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${s.id}.flv`);
    assert.ok(Math.abs(r - 0xff) < 16 && Math.abs(g - 0xee) < 16 && Math.abs(b - 0xcc) < 16, `the card is the streamer's #ffeecc (got ${r},${g},${b})`);
    assert.strictEqual((await rt.store.sessions.get(s.id)).state, 'live', 'still held');
    const ended = await waitFor(async () => { const x = await rt.store.sessions.get(s.id); return x.state === 'ended' ? x : null; }, { what: 'ended after the hold', timeoutMs: 10000 });
    assert.strictEqual(ended.end_reason, 'source_lost');
    assert.ok(Date.now() - killedAt >= 5500, `held for the 2 chosen "minutes" (${Date.now() - killedAt} ms)`);
    await waitFor(() => m.ended, { what: 'reader ended' });
});

t('an encoder that stays connected and sends nothing: one hold time from the first loss, also when it leaves before the end', async () => {
    await rt.store.definitions.update(definition.id, { hold: { minutes: 2 } });   // 6 s here
    for (const leaves of [false, true]) {
        const p = source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`);
        const s = await waitFor(liveSession, { what: 'session live', timeoutMs: 15000 });
        await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'relay on the source', timeoutMs: 10000 });
        p.kill('SIGSTOP');
        await waitFor(() => ingest.holdState(s.id) === 'card', { what: 'the card after the stall', timeoutMs: 8000 });
        const lostAt = Date.now();
        if (leaves) {
            await sleep(3000);
            p.kill('SIGKILL');
            await sleep(400);
            assert.strictEqual((await rt.store.sessions.get(s.id)).state, 'live', 'the disconnect does not end it at once');
        }
        const ended = await waitFor(async () => { const x = await rt.store.sessions.get(s.id); return x.state === 'ended' ? x : null; }, { what: 'ended after the hold', timeoutMs: 12000 });
        assert.strictEqual(ended.end_reason, 'source_lost');
        const took = Date.now() - lostAt;
        // From the first look at the card, which a busy machine takes late; a hold that started again would end 9 s after it.
        assert.ok(took >= 3000 && took < 8900, `one hold of 6 s from the loss, ${leaves ? 'the disconnect after 3 s does not start it again' : 'with the connection still open'} (${took} ms)`);
        if (!leaves) p.kill('SIGKILL');
        assert.strictEqual(ingest.holdState(s.id), null);
    }
});

t('a streamer who chose no hold: a lost source ends the stream at once, with no card', async () => {
    await rt.store.definitions.update(definition.id, { hold: { minutes: 0 } });
    const p = source(`rtmp://127.0.0.1:${rtmpPort}/live/${key.key}`);
    const s = await waitFor(liveSession, { what: 'session live', timeoutMs: 15000 });
    const m = reader(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${s.id}.flv`);
    await waitFor(() => m.video().length > 5, { what: 'pictures' });
    assert.strictEqual(ingest.holdState(s.id), null, 'no relay for this stream');
    p.kill('SIGKILL');
    const ended = await waitFor(async () => { const x = await rt.store.sessions.get(s.id); return x.state === 'ended' ? x : null; }, { what: 'ended at once', timeoutMs: 5000 });
    assert.strictEqual(ended.end_reason, 'publisher_disconnected');
    assert.ok(!(await outboxEnvelopes(rt.db)).some(e => e.event_type === 'openre.session.updated' && e.payload.source === 'lost' && e.payload.session_id === s.id), 'never told as lost');
});

t('teardown', async () => {
    ingest.runtime.stop();
    await ingest.close();
    for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } }
});

t.run();
