'use strict';
// Always on, the sessions (workers/rerun-sessions.js): the ingest worker opens a rerun session for a stream whose plan
// says a rerun plays now and ends it when that is no longer so. A rerun says rerun: true in every event and answer, is
// never recorded, goes only to the places whose catalogue entry allows reruns, gives its room up first, stops at the
// end of the plan's hours (over midnight, in the plan's time zone), and the streamer going live takes over at once.
// Fake players and a fake Media, except in the last test (a real RTMP publish with ffmpeg); nothing reaches a platform.
const assert = require('assert');
const { EventEmitter } = require('events');
const { createRerunSessions } = require('../workers/rerun-sessions');
const { createRerunPlayer } = require('../workers/rerun');
const { runtime, bootApi, request, userToken, manualClock, suite, silent, outboxEnvelopes, hasFfmpeg, freePort, waitFor, publish, OWNER, OTHER } = require('./helpers');

const t = suite('rerun-sessions');
// Monday 4 January 2027, 23:30 in Berlin (22:30 UTC).
const MONDAY_NIGHT = Date.parse('2027-01-04T22:30:00Z');
const PLAN = { on: true, recordings: ['rec_best', 'rec_old'], hours: [{ days: [1], from: '22:00', to: '06:00' }], time_zone: 'Europe/Berlin' };

// As node-media-server saw the streamer's encoder (workers/rtmp-ingest.js refreshMediaInfo): what decides the copy.
const HD = { video_codec: 'H264', width: 1920, height: 1080, fps: 30, audio_codec: 'AAC', audio_samplerate: 48000, bitrate_kbps: 4500 };

async function past(rt, definitionId, { liveAt, id, vod, info = null }) {
    const sid = `ses_${Math.random().toString(36).slice(2, 12)}`;
    await rt.db.prepare(`INSERT INTO ingest_sessions (id, definition_id, protocol, state, created_at, live_at, ended_at, updated_at, media_info)
        VALUES (?, ?, 'rtmp', 'ended', ?, ?, ?, ?, ?)`).run(sid, definitionId, liveAt, liveAt, liveAt + 3600000, liveAt, info ? JSON.stringify(info) : null);
    await rt.db.prepare(`INSERT INTO recordings (id, session_id, mode, state, media_app, media_vod_id, created_at, updated_at)
        VALUES (?, ?, 'vod', 'finalized', 'live', ?, ?, ?)`).run(id, sid, vod, liveAt, liveAt);
}

async function setup({ env = {}, clock = manualClock(MONDAY_NIGHT), plan = PLAN, refs = [] } = {}) {
    const rt = await runtime({ clock, env: { OPENRE_ALWAYS_ON: 'on', OPENRE_ALWAYS_ON_ROOM: '2', ...env } });
    const { definition: d, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Evening build', mirror_to_live: true, external_refs: refs });
    for (const [platform, server_url] of [['youtube', 'rtmp://a.rtmp.youtube.com/live2'], ['twitch', 'rtmps://live.twitch.tv/app']]) {
        await rt.store.outputs.createDestination(d.id, { platform, name: '', server_url, stream_key: `fake_${platform}_1234`, enabled: true, auto_start: true });
    }
    await past(rt, d.id, { liveAt: Date.parse('2026-12-20T19:00:00Z'), id: 'rec_best', vod: '902', info: HD });
    await past(rt, d.id, { liveAt: Date.parse('2026-12-12T19:00:00Z'), id: 'rec_old', vod: '901' });
    await rt.store.alwaysOn.put(d.id, plan);
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const fakeRuntime = { me: await rt.store.workers.get(w.id), draining: false };
    return { rt, clock, d, key, fakeRuntime };
}

/** Players that play at once and say so; each remembers whether it was stopped. */
function fakePlayers() {
    const made = [];
    const createPlayer = (o) => {
        const p = { o, stopped: false, relay: { subscribe() {} }, start: async () => ({ playing: o.recordings[0].id }), stop() { p.stopped = true; } };
        made.push(p);
        return p;
    };
    return { made, createPlayer };
}

function reruns(s, extra = {}) {
    return createRerunSessions({ rt: s.rt, runtime: s.fakeRuntime, media: { configured: true }, log: silent, rawUrlOf: (id) => `http://127.0.0.1:1/raw/live/${id}.flv`, ...extra });
}

const open = async (rt, id) => (await rt.store.sessions.openFor(id))[0] || null;

t('off by default: no rerun session starts', async () => {
    const s = await setup({ env: { OPENRE_ALWAYS_ON: '' } });
    const f = fakePlayers();
    await reruns(s, { createPlayer: f.createPlayer }).tick();
    assert.strictEqual(f.made.length, 0);
    assert.strictEqual(await open(s.rt, s.d.id), null);
});

t('a rerun plays: rerun: true in its events and answers, only where reruns are allowed, never recorded', async () => {
    const s = await setup();
    const f = fakePlayers();
    const r = reruns(s, { createPlayer: f.createPlayer });
    await r.tick();
    const ses = await open(s.rt, s.d.id);
    assert.ok(ses && ses.state === 'live' && ses.rerun === true, 'a live session that is a rerun');
    assert.deepStrictEqual(f.made[0].o.recordings.map((x) => x.id), ['rec_best', 'rec_old'], 'the plan\'s recordings in its order');
    assert.strictEqual(f.made[0].o.timeZone, 'Europe/Berlin');
    await r.tick();
    assert.strictEqual(f.made.length, 1, 'one rerun a stream');

    const started = (await outboxEnvelopes(s.rt.db)).find((e) => e.event_type === 'openre.session.started');
    assert.strictEqual(started.payload.rerun, true, 'Live is told it is a rerun');
    assert.strictEqual(started.payload.playback.flv.internal_url, `http://127.0.0.1:19361/live/${ses.id}.flv`);

    assert.strictEqual(await s.rt.store.outputs.ensureAutoOutputs(), 1);
    const outs = await s.rt.store.outputs.outputsOfSession(ses.id);
    const youtube = (await s.rt.store.outputs.destinations(s.d.id)).find((x) => x.platform === 'youtube');
    assert.deepStrictEqual(outs.map((o) => o.destination_id), [youtube.id], 'YouTube takes reruns; Twitch\'s rules say nothing, so not there');

    s.clock.advance(60 * 1000);
    assert.strictEqual(await s.rt.store.recordings.ensureRequests(), 0, 'a rerun is never recorded again');

    const api = await bootApi({ dir: s.rt.dir, clock: s.clock, env: { OPENRE_ALWAYS_ON: 'on', OPENRE_ALWAYS_ON_ROOM: '2' } });
    try {
        const token = userToken({ subjectId: OWNER });
        const view = (await request(api.base, 'GET', `/api/v1/streams/${s.d.id}/always-on`, { token })).body;
        assert.deepStrictEqual(view.playing, { session_id: ses.id, state: 'live', rerun: true });
        assert.strictEqual(view.now.plays, true, `the rerun is not the streamer being live: ${view.now.why}`);
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/sessions/${ses.id}`, { token })).body.session.rerun, true);
    } finally { await api.close(); }
});

t('copy: a recording that fits every place that takes the rerun is copied; one that does not say how it was streamed is encoded', async () => {
    const s = await setup();
    const f = fakePlayers();
    const r = reruns(s, { createPlayer: f.createPlayer });
    await r.tick();
    const { o } = f.made[0];
    const [best, old] = o.recordings;
    assert.strictEqual(o.copyOf(best), true, '1080p H.264 + AAC at 4500 kbps fits YouTube (and OpenVibe.Live)');
    assert.strictEqual(o.copyOf(old), false, 'nothing known of how rec_old was streamed: encoded');
    const uhd = { ...best, shape: { ...best.shape, width: 3840, height: 2160, bitrate_kbps: 60000 } };
    assert.strictEqual(o.copyOf(uhd), false, 'faster than YouTube takes: encoded');
    // YouTube is turned off while it plays: only OpenVibe.Live is left, which takes it as it is (read again each beat).
    await s.rt.db.prepare('UPDATE destinations SET enabled = 0 WHERE definition_id = ?').run(s.d.id);
    await r.tick();
    assert.strictEqual(o.copyOf(uhd), true, 'the next time it plays it is copied');
});

t('hours over midnight in the plan\'s time zone: it plays on past midnight and ends at 06:00 Berlin', async () => {
    const s = await setup();
    const f = fakePlayers();
    const r = reruns(s, { createPlayer: f.createPlayer });
    await r.tick();
    const id = (await open(s.rt, s.d.id)).id;
    s.clock.t = Date.parse('2027-01-05T04:59:00Z'); // Tuesday 05:59 in Berlin: still Monday night's window
    await r.tick();
    assert.strictEqual((await s.rt.store.sessions.get(id)).state, 'live');
    s.clock.t = Date.parse('2027-01-05T05:00:00Z'); // 06:00 in Berlin
    await r.tick();
    const ended = await s.rt.store.sessions.get(id);
    assert.strictEqual(ended.state, 'ended');
    assert.strictEqual(ended.end_reason, 'rerun_hours');
    assert.strictEqual(f.made[0].stopped, true);
    const end = (await outboxEnvelopes(s.rt.db)).find((e) => e.event_type === 'openre.session.ended');
    assert.strictEqual(end.payload.rerun, true);
    await r.tick();
    assert.strictEqual(f.made.length, 1, 'none again outside the hours');
});

t('room: reruns wait while the server is full, and the one that plays gives its room up first', async () => {
    const s = await setup();
    const f = fakePlayers();
    const r = reruns(s, { createPlayer: f.createPlayer });
    const { definition: other, key } = await s.rt.store.definitions.create({ owner_subject: OTHER, title: 'Other' });
    const { definition: third, key: key3 } = await s.rt.store.definitions.create({ owner_subject: OTHER, title: 'Third' });
    const real = async (def, k) => {
        const a = await s.rt.store.sessions.admit({ definition: def, key: k, protocol: 'rtmp', worker: s.fakeRuntime.me });
        await s.rt.store.sessions.transition(a.session.id, 'live', { reason: 'media_flowing' });
        return a.session.id;
    };
    const one = await real(other, key);
    const two = await real(third, key3);
    await r.tick();
    assert.strictEqual(f.made.length, 0, 'two real streams fill a room of 2');
    await s.rt.store.sessions.finish(two, { reason: 'publisher_disconnected' });
    await r.tick();
    const id = (await open(s.rt, s.d.id)).id;
    assert.strictEqual(f.made.length, 1, 'room again: it plays');
    await real(third, key3); // a real stream comes: three open in a room of two
    await r.tick();
    assert.strictEqual((await s.rt.store.sessions.get(id)).end_reason, 'rerun_room');
    assert.strictEqual(f.made[0].stopped, true);
    assert.strictEqual((await s.rt.store.sessions.get(one)).state, 'live', 'the real streams go on');
});

t('a recording that disappears is skipped; when none may play the session ends and the stream rests', async () => {
    const s = await setup();
    const vods = { 902: { visibility: 'public', status: 'ready', storage_provider: 'local' }, 901: { visibility: 'public', status: 'ready', storage_provider: 'r2' } };
    const gone = Object.assign(new Error('not found'), { status: 404 });
    const media = {
        configured: true,
        forApp() { return this; },
        getVod: async (id) => { if (!vods[id]) throw gone; return vods[id]; },
        signedUrl: async (id) => ({ url: `https://media.test/${id}.mp4` }),
    };
    const procs = [];
    const spawnImpl = (cmd, args) => {
        const p = new EventEmitter();
        p.args = args;
        p.stdout = new EventEmitter();
        p.stderr = new EventEmitter();
        p.kill = () => p.emit('close', null);
        procs.push(p);
        return p;
    };
    delete vods[902]; // rec_best was deleted in Media since the plan was saved
    const r = reruns(s, { media, spawnImpl, createPlayer: createRerunPlayer });
    await r.tick();
    const id = (await open(s.rt, s.d.id)).id;
    assert.strictEqual(procs.length, 1);
    assert.ok(procs[0].args.includes('https://media.test/901.mp4'), 'the deleted one is skipped: rec_old plays');
    vods[901].visibility = 'private'; // made private while it plays, and then its file is over
    procs[0].emit('close', 0);
    await waitFor(async () => (await s.rt.store.sessions.get(id)).state === 'ended', { what: 'the session ends' });
    assert.strictEqual((await s.rt.store.sessions.get(id)).end_reason, 'rerun_over');
    assert.strictEqual(procs.length, 1, 'the private one never plays');
    await r.tick();
    assert.strictEqual(await open(s.rt, s.d.id), null, 'no new session every beat: the stream rests');
});

t('the streamer goes live on another worker: admission ends the rerun there, and its player lets go at the next beat', async () => {
    const s = await setup();
    const f = fakePlayers();
    const r = reruns(s, { createPlayer: f.createPlayer });
    await r.tick();
    const rerunId = (await open(s.rt, s.d.id)).id;
    const w = await s.rt.store.workers.register({ kind: 'webrtc', endpoints: {} });
    await s.rt.store.workers.ready(w.id);
    const a = await s.rt.store.sessions.admit({ definition: s.d, key: s.key, protocol: 'webrtc', worker: await s.rt.store.workers.get(w.id) });
    assert.ok(a.session, `the streamer is admitted (${a.error})`);
    const ended = await s.rt.store.sessions.get(rerunId);
    assert.strictEqual(ended.state, 'ended');
    assert.strictEqual(ended.end_reason, 'streamer_live');
    const again = await s.rt.store.sessions.admit({ definition: s.d, key: s.key, protocol: 'rtmp', worker: s.fakeRuntime.me });
    assert.strictEqual(again.error, 'duplicate_publisher', 'a real stream is never ended for another');
    await r.tick();
    assert.strictEqual(f.made[0].stopped, true);
    assert.strictEqual(f.made.length, 1, 'no rerun while the streamer is live');
});

t('a stream through the RTMP door, on another worker: its admission ends the rerun like any real stream\'s', async () => {
    const s = await setup();
    const f = fakePlayers();
    const r = reruns(s, { createPlayer: f.createPlayer });
    await r.tick();
    const rerunId = (await open(s.rt, s.d.id)).id;
    const w = await s.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: {} });
    await s.rt.store.workers.ready(w.id);
    const a = await s.rt.store.sessions.admit({ definition: s.d, key: null, protocol: 'rtmp', worker: await s.rt.store.workers.get(w.id), source: 'door' });
    assert.ok(a.session, `the door's stream is admitted (${a.error})`);
    assert.deepStrictEqual([a.session.rerun, a.session.media_info.source], [false, 'door']);
    const ended = await s.rt.store.sessions.get(rerunId);
    assert.deepStrictEqual([ended.state, ended.end_reason], ['ended', 'streamer_live']);
    await r.tick();
    assert.strictEqual(f.made[0].stopped, true);
});

t('Start by hand during a rerun: only where reruns are allowed, on the page, in the API and in the store', async () => {
    const s = await setup();
    const f = fakePlayers();
    await reruns(s, { createPlayer: f.createPlayer }).tick();
    const ses = await open(s.rt, s.d.id);
    assert.ok(ses && ses.rerun && ses.state === 'live');
    const dests = await s.rt.store.outputs.destinations(s.d.id);
    const youtube = dests.find((x) => x.platform === 'youtube');
    const twitch = dests.find((x) => x.platform === 'twitch');

    const api = await bootApi({ dir: s.rt.dir, clock: s.clock, env: { OPENRE_ALWAYS_ON: 'on', OPENRE_ALWAYS_ON_ROOM: '2' } });
    try {
        const page = (await request(api.base, 'GET', `/streams/${s.d.id}`, { cookie: `ov_token=${userToken({ subjectId: OWNER })}` })).text;
        assert.ok(page.includes(`/destinations/${youtube.id}/start`), 'YouTube takes reruns: its Start stays');
        assert.ok(!page.includes(`/destinations/${twitch.id}/start`), 'no Start for Twitch while a rerun plays');
        assert.match(page, /say how a rerun has to be marked/, 'the page says why');

        const token = userToken({ subjectId: OWNER });
        const refused = await request(api.base, 'POST', `/api/v1/destinations/${twitch.id}/start`, { token });
        assert.strictEqual(refused.status, 409);
        assert.strictEqual(refused.body.code, 'openre.rerun_not_here');
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/destinations/${youtube.id}/start`, { token })).status, 200);
    } finally { await api.close(); }
    await assert.rejects(s.rt.store.outputs.startDestination(twitch.id), { code: 'openre.rerun_not_here' });
    assert.deepStrictEqual((await s.rt.store.outputs.outputsOfSession(ses.id)).map((o) => o.destination_id), [youtube.id], 'nothing went to Twitch');

    // The streamer goes live: Start works for Twitch again.
    const a = await s.rt.store.sessions.admit({ definition: s.d, key: s.key, protocol: 'rtmp', worker: s.fakeRuntime.me });
    await s.rt.store.sessions.transition(a.session.id, 'live', { reason: 'media_flowing' });
    assert.strictEqual((await s.rt.store.outputs.startDestination(twitch.id)).session_id, a.session.id);
});

t('chat and keys from accounts during a rerun: only where it goes; all places again once the streamer is live', async () => {
    const s = await setup({ env: { OPENRE_ACCOUNTS: 'on', OPENRE_ACCOUNT_KEYS: 'on', TWITCH_CLIENT_ID: 'tw_client', TWITCH_CLIENT_SECRET: 'tw_secret',
        GOOGLE_CLIENT_ID: 'gg_client', GOOGLE_CLIENT_SECRET: 'gg_secret' } });
    // Keyless places whose key the owner's account would give, each with its chat read.
    await s.rt.store.outputs.createDestination(s.d.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'alexlive', chat_read: true, enabled: true, auto_start: true });
    await s.rt.store.outputs.createDestination(s.d.id, { platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2', channel_ref: 'UCabcdefghijklmnopqrstuv', chat_read: true, enabled: true, auto_start: true });
    const f = fakePlayers();
    await reruns(s, { createPlayer: f.createPlayer }).tick();
    assert.ok((await open(s.rt, s.d.id)).rerun);
    const platforms = (rows) => [...new Set(rows.map((r) => r.platform))].sort();

    const read = await s.rt.store.outputs.chatTargets();
    const write = await s.rt.store.outputs.chatWriteTargets();
    const keys = await s.rt.store.outputs.keyTargets();
    assert.deepStrictEqual(platforms(read), ['youtube'], 'Twitch\'s chat is not read for a rerun that does not go there');
    assert.deepStrictEqual(platforms(write), ['youtube'], 'nothing is written in Twitch\'s chat as the owner while they are offline there');
    assert.deepStrictEqual(platforms(keys), ['youtube'], 'no Twitch key is asked for a rerun');
    for (const r of [...read, ...write, ...keys]) assert.ok(!('rerun' in r) && !('server_url' in r), 'the rows keep their shape');

    const a = await s.rt.store.sessions.admit({ definition: s.d, key: s.key, protocol: 'rtmp', worker: s.fakeRuntime.me });
    await s.rt.store.sessions.transition(a.session.id, 'live', { reason: 'media_flowing' });
    assert.deepStrictEqual(platforms(await s.rt.store.outputs.chatTargets()), ['twitch', 'youtube']);
    assert.deepStrictEqual(platforms(await s.rt.store.outputs.chatWriteTargets()), ['twitch', 'youtube']);
    assert.deepStrictEqual(platforms(await s.rt.store.outputs.keyTargets()), ['twitch', 'youtube']);
});

t('drain: a worker with only a rerun stays until that session is ended, then exits; ended, not failed', async () => {
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    const rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    const t0 = Date.now();
    // Beats only by hand: no timer beats (a long heartbeat), so each step below is one beat.
    const s = await setup({ clock: { now: () => MONDAY_NIGHT + Date.now() - t0 }, env: {
        OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '600000',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20),
    } });
    const f = fakePlayers();
    let exited;
    const exitedP = new Promise((ok) => { exited = ok; });
    const ingest = createRtmpIngest({ rt: s.rt, log: silent, exit: (code) => exited(code), createPlayer: f.createPlayer, media: { configured: true } });
    // The rerun's end is held until the test lets it go.
    const finish = s.rt.store.sessions.finish;
    let asked, release;
    const askedP = new Promise((ok) => { asked = ok; });
    const gate = new Promise((ok) => { release = ok; });
    let done = null;
    try {
        await ingest.start();
        await ingest.reruns().tick();
        const rerun = await open(s.rt, s.d.id);
        assert.ok(rerun && rerun.rerun && rerun.state === 'live', 'a rerun plays');
        s.rt.store.sessions.finish = (...args) => { asked(); return (done = gate.then(() => finish(...args))); };

        await ingest.drain('test');
        await askedP; // the drain is ending the rerun
        const row = await ingest.runtime.beat();
        assert.ok(row && row.state === 'draining', 'the worker is still there while its rerun ends');
        assert.strictEqual((await s.rt.store.workers.get(row.id)).state, 'draining');

        release();
        await done;
        await ingest.runtime.beat();
        assert.strictEqual(await exitedP, 0, 'then it goes');
        const ended = await s.rt.store.sessions.get(rerun.id);
        assert.strictEqual(ended.state, 'ended');
        assert.strictEqual(ended.end_reason, 'drain');
        assert.strictEqual(f.made[0].stopped, true);
    } finally {
        s.rt.store.sessions.finish = finish;
        release();
        await ingest.close();
        ingest.runtime.stop();
    }
});

t('take-over by a real RTMP stream: in the same session at its first keyframe; the places keep their one connection', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    const http = require('http');
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    const { createHoldRelay, flvParser } = require('../workers/hold-relay');
    const rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    const t0 = Date.now();
    const s = await setup({ clock: { now: () => MONDAY_NIGHT + Date.now() - t0 }, env: {
        OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '250',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20),
    } });
    // A player whose relay is real and plays nothing (no recording bytes here): what a place reads is only the streamer.
    const made = [];
    const createPlayer = (o) => {
        const p = { o, stopped: false, handedOver: null, relay: createHoldRelay({ sessionId: o.sessionId, rawUrl: o.rawUrl, config: o.config, log: silent, cardArgsOf: () => null }),
            start: async () => ({ playing: o.recordings[0].id }), handOver(h) { p.handedOver = h; return true; }, stop() { p.stopped = true; p.relay.close(); } };
        made.push(p);
        return p;
    };
    const ingest = createRtmpIngest({ rt: s.rt, log: silent, exit: () => {}, createPlayer, media: { configured: true } });
    let pub = null;
    let reader = null;
    try {
        await ingest.start();
        const rerun = await waitFor(async () => { const o = await open(s.rt, s.d.id); return o && o.rerun && o.state === 'live' ? o : null; }, { what: 'a rerun plays', timeoutMs: 5000 });
        await s.rt.store.outputs.ensureAutoOutputs();
        const before = await s.rt.store.outputs.outputsOfSession(rerun.id);
        assert.strictEqual(before.length, 1, 'YouTube carries the rerun');
        // A place reading the session, as its output does: one connection, kept all along.
        let pictures = 0;
        let closed = false;
        reader = http.get(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${rerun.id}.flv`, (res) => {
            assert.strictEqual(res.statusCode, 200);
            res.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) pictures++; }));
            res.on('close', () => { closed = true; });
        });
        pub = publish(`rtmp://127.0.0.1:${rtmpPort}/live/${s.key.key}`, { seconds: 20 });
        const at = Date.now();
        const live = await waitFor(async () => { const o = await s.rt.store.sessions.get(rerun.id); return o && !o.rerun ? o : null; }, { what: 'the streamer takes the session', timeoutMs: 5000 });
        assert.strictEqual(live.state, 'live', 'the same session goes on');
        assert.strictEqual((await open(s.rt, s.d.id)).id, rerun.id, 'no second session');
        assert.ok(made[0].handedOver && !made[0].stopped, 'the player handed its relay over');
        await waitFor(() => pictures > 10, { what: 'the streamer\'s pictures reach the place', timeoutMs: 5000 });
        assert.ok(Date.now() - at < 5000, `the streamer's picture was out in ${Date.now() - at} ms`);
        assert.strictEqual(closed, false, 'the place kept its one connection: no reconnect');
        const started = (await outboxEnvelopes(s.rt.db)).filter((e) => e.event_type === 'openre.session.started' && e.payload.session_id === rerun.id);
        assert.deepStrictEqual(started.map((e) => [e.payload.rerun, e.payload.took_over || null]), [[true, null], [false, 'rerun']], 'Live is told it is live now, with a newer revision');
        assert.ok(!(await outboxEnvelopes(s.rt.db)).some((e) => e.event_type === 'openre.session.ended'), 'nothing ended');
        await s.rt.store.outputs.ensureAutoOutputs();
        const after = await s.rt.store.outputs.outputsOfSession(rerun.id);
        assert.ok(after.some((o) => o.id === before[0].id && o.desired === 'run'), 'YouTube\'s output is the same one');
        assert.strictEqual(after.length, 2, 'and the live stream goes to Twitch too');
        await new Promise((ok) => setTimeout(ok, 600)); // two beats
        assert.strictEqual(made.length, 1, 'no rerun while the streamer is live');
    } finally {
        if (reader) reader.destroy();
        if (pub) pub.kill('SIGKILL');
        await ingest.close();
        ingest.runtime.stop();
    }
});

t('take-over by a stream through the RTMP door: the same session, fed from the door; the places keep their one connection', async () => {
    if (!hasFfmpeg()) return console.log('  (skipped: no ffmpeg on PATH)');
    const http = require('http');
    const { createRtmpIngest } = require('../workers/rtmp-ingest');
    const { createHoldRelay, flvParser } = require('../workers/hold-relay');
    const rtmpPort = await freePort();
    const livePort = await freePort(); // Live's RTMP server is not there: the door keeps trying, its places go on
    const min = 20000 + Math.floor(Math.random() * 20000);
    const t0 = Date.now();
    const s = await setup({ clock: { now: () => MONDAY_NIGHT + Date.now() - t0 }, refs: [{ service: 'live', type: 'managed_stream', id: '12' }], env: {
        OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '250',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20),
        OPENRE_RTMP_DOOR: '1', OPENRE_RTMP_DOOR_PLACES: '1', OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_LIVE_INTERNAL_URL: 'http://live.test',
    } });
    const fetchImpl = (u, opts) => {
        if (String(u).endsWith('/oauth/token')) return Promise.resolve(new Response(JSON.stringify({ access_token: 'tok-live', expires_in: 300 }), { status: 200 }));
        if (String(u).endsWith('/internal/openre/rtmp-key') && JSON.parse(opts.body).key === 'live-key-12') {
            return Promise.resolve(new Response(JSON.stringify({ stream_ref: 'live:managed_stream:12', live_url: `rtmp://127.0.0.1:${livePort}/live/door-12`, hold_s: 120 }), { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 403 }));
    };
    const made = [];
    const createPlayer = (o) => {
        const p = { o, stopped: false, handedOver: null, relay: createHoldRelay({ sessionId: o.sessionId, rawUrl: o.rawUrl, config: o.config, log: silent, cardArgsOf: () => null }),
            start: async () => ({ playing: o.recordings[0].id }), handOver(h) { p.handedOver = h; return true; }, stop() { p.stopped = true; p.relay.close(); } };
        made.push(p);
        return p;
    };
    const ingest = createRtmpIngest({ rt: s.rt, log: silent, exit: () => {}, createPlayer, media: { configured: true }, fetchImpl });
    let pub = null;
    let reader = null;
    try {
        await ingest.start();
        const rerun = await waitFor(async () => { const o = await open(s.rt, s.d.id); return o && o.rerun && o.state === 'live' ? o : null; }, { what: 'a rerun plays', timeoutMs: 5000 });
        await s.rt.store.outputs.ensureAutoOutputs();
        const before = await s.rt.store.outputs.outputsOfSession(rerun.id);
        let pictures = 0;
        let closed = false;
        reader = http.get(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${rerun.id}.flv`, (res) => {
            assert.strictEqual(res.statusCode, 200);
            res.on('data', flvParser((tag) => { if (tag.type === 9 && tag.data[1] !== 0) pictures++; }));
            res.on('close', () => { closed = true; });
        });
        pub = publish(`rtmp://127.0.0.1:${rtmpPort}/live/live-key-12`, { seconds: 60 });
        // From the publish: the encoder's own start (2 s with ffmpeg 8), the door's question, a key frame, a beat.
        const live = await waitFor(async () => { const o = await s.rt.store.sessions.get(rerun.id); return o && !o.rerun ? o : null; }, { what: 'the door\'s stream takes the session', timeoutMs: 20000 });
        assert.deepStrictEqual([live.state, live.media_info.source, live.key_id], ['live', 'door', null], 'the same session goes on, as the door\'s (never recorded here)');
        assert.strictEqual((await open(s.rt, s.d.id)).id, rerun.id, 'no second session');
        assert.strictEqual(ingest.doorStreams()[0].session_id, rerun.id);
        assert.ok(made[0].handedOver && !made[0].stopped, 'the player handed its relay over');
        await waitFor(() => pictures > 10, { what: 'the door\'s pictures reach the place', timeoutMs: 10000 });
        assert.strictEqual(closed, false, 'the place kept its one connection: no reconnect');
        const started = (await outboxEnvelopes(s.rt.db)).filter((e) => e.event_type === 'openre.session.started' && e.payload.session_id === rerun.id);
        assert.deepStrictEqual(started.map((e) => [e.payload.rerun, e.payload.took_over || null]), [[true, null], [false, 'rerun']]);
        await s.rt.store.outputs.ensureAutoOutputs();
        assert.ok((await s.rt.store.outputs.outputsOfSession(rerun.id)).some((o) => o.id === before[0].id && o.desired === 'run'), 'YouTube\'s output is the same one');
        await new Promise((ok) => setTimeout(ok, 600)); // two beats
        assert.strictEqual(made.length, 1, 'no rerun while the door\'s stream is live');
        pub.kill('SIGKILL');
        const gone = await waitFor(async () => { const o = await s.rt.store.sessions.get(rerun.id); return o.state === 'ended' ? o : null; }, { what: 'OBS gone: the session ends', timeoutMs: 10000 });
        assert.strictEqual(gone.end_reason, 'publisher_disconnected');
    } finally {
        if (reader) reader.destroy();
        if (pub) pub.kill('SIGKILL');
        await ingest.close();
        ingest.runtime.stop();
    }
});

t.run();

t('which recording plays: its id and day are in the session\'s media_info and answer, each time a new one starts; never after the take-over', async () => {
    const s = await setup();
    const vods = { 902: { visibility: 'public', status: 'ready', storage_provider: 'local' }, 901: { visibility: 'public', status: 'ready', storage_provider: 'r2' } };
    const media = { configured: true, forApp() { return this; }, getVod: async (id) => vods[id], signedUrl: async (id) => ({ url: `https://media.test/${id}.mp4` }) };
    const procs = [];
    const spawnImpl = (cmd, args) => {
        const p = Object.assign(new EventEmitter(), { args, stdout: new EventEmitter(), stderr: new EventEmitter() });
        p.kill = () => p.emit('close', null);
        procs.push(p);
        return p;
    };
    const r = reruns(s, { media, spawnImpl, createPlayer: createRerunPlayer });
    const info = async (id) => (await s.rt.store.sessions.get(id)).media_info;
    try {
        await r.tick();
        const ses = await open(s.rt, s.d.id);
        assert.ok(ses && ses.state === 'live' && ses.rerun, 'a rerun plays');
        assert.deepStrictEqual(ses.media_info, { source: 'rerun', recording_id: 'rec_best', recorded_at: '2026-12-20T19:00:00.000Z' },
            'the first recording and the day it was streamed, as soon as the rerun is live');
        await s.rt.store.sessions.setViewers(ses.id, 4);
        procs[0].emit('close', 0); // rec_best is over: rec_old starts
        await waitFor(async () => (await info(ses.id)).recording_id === 'rec_old', { what: 'the next recording is told' });
        assert.deepStrictEqual(await info(ses.id), { source: 'rerun', viewers: 4, recording_id: 'rec_old', recorded_at: '2026-12-12T19:00:00.000Z' },
            'merged: the rerun stays a rerun and keeps its viewers');

        const api = await bootApi({ dir: s.rt.dir, clock: s.clock, env: { OPENRE_ALWAYS_ON: 'on', OPENRE_ALWAYS_ON_ROOM: '2' } });
        try {
            const answer = (await request(api.base, 'GET', `/api/v1/sessions/${ses.id}`, { token: userToken({ subjectId: OWNER }) })).body.session;
            assert.strictEqual(answer.rerun, true);
            assert.strictEqual(answer.media_info.recorded_at, '2026-12-12T19:00:00.000Z', 'what OpenVibe.Live reads for its chip and cards');
            assert.strictEqual(answer.media_info.recording_id, 'rec_old');
        } finally { await api.close(); }

        // The streamer takes the session over: it is theirs, and a late write about a recording never marks it.
        assert.strictEqual((await s.rt.store.sessions.takeOver(ses.id, { key: s.key, worker: s.fakeRuntime.me })).ok, true);
        assert.strictEqual(await s.rt.store.sessions.setRerunPlaying(ses.id, { id: 'rec_best', live_at: Date.parse('2026-12-20T19:00:00Z') }), false);
        assert.deepStrictEqual(await info(ses.id), {}, 'no recording, no day: it is live');
    } finally { r.close(); }
});

t('live-made: with Live\'s confirmation the plan plays ours and Live\'s one after the other; without it, Live\'s is left out and the plan stays', async () => {
    const s = await setup({ refs: [{ service: 'live', type: 'managed_stream', id: '12' }, { service: 'live', type: 'user', id: '45' }], plan: { ...PLAN, recordings: ['rec_best', 'live:vod:7'] } });
    const vods = {
        902: { visibility: 'public', status: 'ready', storage_provider: 'local' },
        7: { app_id: 'live', user_id: 45, managed_stream_id: 12, visibility: 'public', status: 'ready', storage_provider: 'r2', created_at: '2026-12-24 19:00:00' },
    };
    const media = { configured: true, forApp() { return this; }, getVod: async (id) => vods[id], signedUrl: async (id) => ({ url: `https://media.test/${id}.mp4` }) };
    const procs = [];
    const spawnImpl = (cmd, args) => {
        const p = Object.assign(new EventEmitter(), { args, stdout: new EventEmitter(), stderr: new EventEmitter() });
        p.kill = () => p.emit('close', null);
        procs.push(p);
        return p;
    };
    const r = reruns(s, { media, spawnImpl, createPlayer: createRerunPlayer });
    try {
        // The live:user ref alone (a person could type it) is not Live's word: only ours plays.
        await r.tick();
        let ses = await open(s.rt, s.d.id);
        assert.deepStrictEqual((await s.rt.store.alwaysOn.eligible(s.d.id, ['rec_best', 'live:vod:7'])).map((x) => x.id), ['rec_best']);
        procs[0].emit('close', 0);
        await waitFor(() => procs.length === 2, { what: 'the next' });
        assert.ok(procs[1].args.includes('https://media.test/902.mp4'), 'round again to ours, never Live\'s');
        await r.end(ses.id, 'rerun_off');

        await s.rt.db.prepare('INSERT INTO definition_lineage (definition_id, resolution, checked_at) VALUES (?, ?, ?)').run(s.d.id, JSON.stringify({
            status: 'resolved', channel: { id: '3', owner_subject: OWNER, legacy_ids: { live_user_id: 45 } },
            checked: [{ input: 'slot_id', outcome: 'decided' }, { input: 'owner_subject', outcome: 'agrees' }],
        }), s.clock.now());
        await r.tick();
        ses = await open(s.rt, s.d.id);
        assert.ok(ses && ses.rerun, 'a rerun plays again');
        const n = procs.length;
        procs[n - 1].emit('close', 0);
        await waitFor(async () => (await s.rt.store.sessions.get(ses.id)).media_info.recording_id === 'live:vod:7', { what: 'Live\'s one is told' });
        assert.ok(procs[n].args.includes('https://media.test/7.mp4'));
        assert.strictEqual((await s.rt.store.sessions.get(ses.id)).media_info.recorded_at, '2026-12-24T19:00:00.000Z', 'its day, as Media says it');
        assert.deepStrictEqual((await s.rt.store.alwaysOn.get(s.d.id)).recordings, ['rec_best', 'live:vod:7'], 'the plan is as it was');
    } finally { r.close(); }
});
