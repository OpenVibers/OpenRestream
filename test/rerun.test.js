'use strict';
// Always on, the player (workers/rerun.js): a stream's chosen recordings play as its hold relay's card, each asked of
// Media right before it plays (public, ready, whole, with a picture, sound not muted or struck), marked "Recorded <day>"
// on the picture, at the lowest priority, one after the other; when the streamer goes live their picture takes over at
// its first keyframe and the recording stops, and every reader keeps its one connection. Short files made by ffmpeg and
// a fake Media on loopback: nothing here reaches a platform or Media.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createRerunPlayer, pick, notPlayable, rerunArgs, markOf } = require('../workers/rerun');
const { copies, shapeOf } = require('../server/always-on');
const { flvParser, flvTag } = require('../workers/hold-relay');
const { createMediaClient } = require('../server/media-client');
const { load } = require('../server/config');
const { waitFor, sleep, suite, hasFfmpeg, silent, tmpDir } = require('./helpers');

const t = suite('rerun');
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* gone */ } } });

const READY = { visibility: 'public', status: 'ready', is_recording: false, clips_only: false, audio_only: false, meta: {}, storage_provider: 'local' };
const rec = (id, vod, day) => ({ id, media_app: 'live', media_vod_id: vod, live_at: Date.parse(`${day}T19:00:00Z`) });

/** A fake Media: vods by id (missing → 404), the URLs it signs, and what was asked. */
function fakeMedia(vods, urlOf = (id) => `http://127.0.0.1:1/v/${id}`) {
    const asked = [];
    const err = (status) => Object.assign(new Error(`Media ${status}`), { status });
    const client = {
        forApp: (app) => { asked.push(`app ${app}`); return client; },
        getVod: async (id) => {
            asked.push(`get ${id}`);
            if (vods[id] === 500) throw err(500);
            if (!vods[id]) throw err(404);
            return vods[id];
        },
        signedUrl: async (id, ttl) => { asked.push(`sign ${id} ${ttl}`); return { url: urlOf(id), expires_at: new Date(Date.now() + ttl * 1000).toISOString() }; },
    };
    return { client, asked };
}

t('what Media says decides: only public, ready, whole recordings with a picture whose sound was not muted or struck', () => {
    assert.strictEqual(notPlayable(READY), null);
    for (const [vod, why] of [
        [null, 'Media no longer has it.'],
        [{ ...READY, visibility: 'unlisted' }, 'It is not public.'],
        [{ ...READY, visibility: 'private' }, 'It is not public.'],
        [{ ...READY, status: 'pending' }, 'It is not ready.'],
        [{ ...READY, is_recording: true }, 'It is not ready.'],
        [{ ...READY, clips_only: true }, 'Only clips of it are kept.'],
        [{ ...READY, audio_only: true }, 'It has no picture.'],
        [{ ...READY, audio_muted: true }, 'Its sound was muted or struck.'],
        [{ ...READY, meta: { struck: 'copyright' } }, 'Its sound was muted or struck.'],
        [{ ...READY, storage_provider: 'b2' }, 'It is kept only in cold storage (Backblaze), which reruns never read.'],
        [{ ...READY, storage_provider: undefined }, 'Media does not say where it is kept, so it is not read for reruns.'],
        [{ ...READY, storage_provider: 'glacier' }, 'Media does not say where it is kept, so it is not read for reruns.'],
    ]) assert.strictEqual(notPlayable(vod), why, JSON.stringify(vod));
    assert.strictEqual(notPlayable({ ...READY, storage_provider: 'r2' }), null, 'the R2 cache is read');
});

t('cold-storage: a recording Media keeps only in Backblaze is never signed or read; the next one plays', async () => {
    const { client, asked } = fakeMedia({ 1: { ...READY, storage_provider: 'b2' }, 2: READY });
    const p = await pick({ media: client, recordings: [rec('rec_cold', '1', '2026-12-20'), rec('rec_warm', '2', '2026-12-21')] });
    assert.strictEqual(p.recording.id, 'rec_warm');
    assert.ok(!asked.includes('sign 1 21600'), 'no URL of the cold one is ever asked for');
    const none = await pick({ media: client, recordings: [rec('rec_cold', '1', '2026-12-20')] });
    assert.match(none.why, /rec_cold: It is kept only in cold storage \(Backblaze\)/);
});

t('copy: a recording that fits every place as it was streamed is passed on as it is, with no mark and no encoder', () => {
    const hd = shapeOf({ video_codec: 'H264', audio_codec: 'AAC', width: 1920, height: 1080, fps: 30, bitrate_kbps: 4500, viewers: 3 });
    const youtube = { bitrate_kbps: 51000, resolution: '3840x2160', fps: 60, codecs: ['h264', 'aac'] };
    const small = { bitrate_kbps: 3000, resolution: '1280x720', fps: 30, codecs: ['h264', 'aac'] };
    assert.strictEqual(copies(hd, []), true, 'OpenVibe.Live alone: it fits');
    assert.strictEqual(copies(hd, [youtube, null]), true);
    assert.strictEqual(copies(shapeOf({ ...hd, width: 1080, height: 1920 }), [youtube]), true, 'portrait: long side against long side');
    assert.strictEqual(copies(hd, [youtube, small]), false, 'too big or too fast for one place: encoded');
    assert.strictEqual(copies(shapeOf({ ...hd, fps: 60 }), [{ ...youtube, fps: 30 }]), false);
    assert.strictEqual(copies(shapeOf({ ...hd, bitrate_kbps: null }), [youtube]), false, 'a bitrate not known against a limit: encoded');
    assert.strictEqual(copies(shapeOf({ ...hd, video_codec: 'VP8' }), []), false, 'not H.264: encoded');
    assert.strictEqual(copies(shapeOf({ ...hd, audio_codec: 'MP3' }), []), false);
    assert.strictEqual(copies(shapeOf(null), []), false, 'a session that said nothing: encoded');

    const url = 'https://media.example/v/1?exp=1&sig=x';
    const args = rerunArgs({ url, recordedAt: Date.parse('2026-12-20T19:00:00Z'), copy: true });
    assert.strictEqual(args[args.indexOf('-i') + 1], url);
    assert.strictEqual(args[args.indexOf('-c') + 1], 'copy');
    assert.ok(!args.includes('-vf') && !args.includes('libx264') && !args.includes('aac'), 'no decode, no encode');
    assert.ok(args.includes('-re'), 'at the recording\'s own pace');
});

t('copy is asked for each recording as it plays: one copied, the next encoded', async () => {
    const { client } = fakeMedia({ 1: READY, 2: READY });
    const { spawned, spawnImpl } = fakeSpawn();
    const player = createRerunPlayer({
        sessionId: 'ses_COPY', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, config: load({}), log: silent,
        recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], copyOf: (r) => r.id === 'rec_a',
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        assert.strictEqual(player.copying(), true);
        assert.ok(spawned[0].args.includes('copy') && !spawned[0].args.includes('-vf'));
        spawned[0].emit('close', 0);
        await waitFor(() => player.playing() === 'rec_b', { what: 'the next one' });
        assert.strictEqual(player.copying(), false);
        assert.ok(spawned[1].args.includes('libx264') && spawned[1].args.join(' ').includes("drawtext=text='Recorded 21 December 2026'"), 'encoded, with the mark');
    } finally { player.stop(); }
});

t('hand-over: once the streamer takes the session, no recording is asked for, started or ended by Media again', async () => {
    const vods = { 1: READY, 2: READY };
    const { client, asked } = fakeMedia(vods);
    const { spawned, spawnImpl } = fakeSpawn();
    const ended = [];
    const player = createRerunPlayer({
        sessionId: 'ses_TAKEN', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, recheckMs: 10, config: load({}), log: silent,
        recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], onEnd: (why) => ended.push(why),
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        assert.strictEqual(player.handOver({ card: false }), true);
        assert.strictEqual(player.handOver({}), false, 'once');
        const before = asked.length;
        vods[1] = { ...READY, visibility: 'private' };
        await sleep(50); // five checks' time
        assert.strictEqual(asked.length, before, 'what plays is not asked of Media again');
        assert.strictEqual(spawned[0].killed, false, 'it plays on until the streamer\'s first keyframe');
        spawned[0].emit('close', 0); // the file is over before that keyframe
        await sleep(20);
        assert.strictEqual(spawned.length, 1, 'no next recording: the readers wait for the streamer');
        assert.strictEqual(player.playing(), null);
        assert.deepStrictEqual(ended, [], 'the session is the streamer\'s now: nothing ends it from here');
    } finally { player.stop(); }
});

t('the plan\'s order, round again after the last; deleted and private ones are passed over; Media down plays nothing', async () => {
    const list = [rec('rec_a', '1', '2026-12-20'), rec('rec_gone', '2', '2026-12-21'), rec('rec_private', '3', '2026-12-22'), rec('rec_b', '4', '2026-12-23')];
    const { client, asked } = fakeMedia({ 1: READY, 3: { ...READY, visibility: 'private' }, 4: READY });
    const first = await pick({ media: client, recordings: list });
    assert.strictEqual(first.recording.id, 'rec_a');
    assert.strictEqual(first.url, 'http://127.0.0.1:1/v/1');
    assert.deepStrictEqual(asked, ['app live', 'get 1', 'sign 1 21600'], 'asked of Media right before it plays, in the stream\'s own app');
    assert.strictEqual((await pick({ media: client, recordings: list, after: 'rec_a' })).recording.id, 'rec_b', 'a deleted and a private one are passed over');
    assert.strictEqual((await pick({ media: client, recordings: list, after: 'rec_b' })).recording.id, 'rec_a', 'round again after the last');
    const none = await pick({ media: fakeMedia({ 3: { ...READY, visibility: 'private' } }).client, recordings: list });
    assert.strictEqual(none.url, undefined);
    assert.match(none.why, /None of the chosen recordings may play\. rec_a: Media no longer has it\. .*rec_private: It is not public\./);
    assert.deepStrictEqual(await pick({ media: client, recordings: [] }), { why: 'Choose a recording to play.' });
    await assert.rejects(pick({ media: fakeMedia({ 1: 500 }).client, recordings: list }), /Media 500/, 'Media that cannot be asked: nothing is played on a guess');
    const odd = await pick({ media: fakeMedia({ 1: READY }, () => 'file:///etc/passwd').client, recordings: [list[0]] });
    assert.match(odd.why, /gave no address to play it from/, 'only an http(s) address from Media is played');
});

t('the picture says it is a recording, with its day in the plan\'s time zone', () => {
    const late = Date.parse('2026-12-20T23:30:00Z');
    assert.strictEqual(markOf(late, 'UTC'), 'Recorded 20 December 2026');
    assert.strictEqual(markOf(late, 'Europe/Berlin'), 'Recorded 21 December 2026');
    const args = rerunArgs({ url: 'https://media.example/v/1?exp=1&sig=x', recordedAt: late, timeZone: 'UTC' });
    const vf = args[args.indexOf('-vf') + 1];
    assert.match(vf, /drawtext=text='Recorded 20 December 2026'/);
    assert.strictEqual(args[args.indexOf('-i') + 1], 'https://media.example/v/1?exp=1&sig=x');
    assert.strictEqual(args[args.indexOf('-f', args.indexOf('-i')) + 1], 'flv');
    assert.ok(args.includes('-re'), 'at the recording\'s own pace');
});

t('the Media client asks for a recording and its signed URL in the stream\'s app', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push([init.method, url, init.headers.Authorization]); return { ok: true, status: 200, text: async () => '{"ok":true}' }; };
    const media = createMediaClient({ config: load({ MEDIA_URL: 'http://media.test' }), fetchImpl, tokens: { getToken: async () => 'tok' } });
    await media.forApp('media-hub').getVod('42');
    await media.forApp('media-hub').signedUrl('42', 21600);
    assert.deepStrictEqual(calls.map((c) => [c[0], new URL(c[1]).pathname + new URL(c[1]).search, c[2]]), [
        ['GET', '/api/v1/media-hub/vods/42', 'Bearer tok'],
        ['GET', '/api/v1/media-hub/vods/42/signed-url?ttl=21600', 'Bearer tok'],
    ]);
});

t('the streamer goes live while the next recording is being asked of Media: it never plays over them', async () => {
    const { EventEmitter } = require('events');
    const { PassThrough } = require('stream');
    const spawned = [];
    const spawnImpl = (cmd, args) => {
        const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), args, kill() { p.emit('close', null); } });
        spawned.push(p);
        return p;
    };
    const { client } = fakeMedia({ 1: READY, 2: READY });
    const getVod = client.getVod;
    let asking = null;
    client.getVod = async (id) => {
        if (id !== '2') return await getVod(id);
        asking = sleep(400); // Media is slow to answer for the next one
        await asking;
        return await getVod(id);
    };
    // The streamer's source: one sequence header and one keyframe, as FLV.
    const source = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            res.write(Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]));
            res.write(flvTag(9, 0, Buffer.from([0x17, 0, 0, 0, 0, 1, 2, 3])));
            res.write(flvTag(9, 0, Buffer.from([0x17, 1, 0, 0, 0, 9, 9, 9])));
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const player = createRerunPlayer({
        sessionId: 'ses_RACE', rawUrl: `http://127.0.0.1:${source.address().port}/raw`, media: client, spawnImpl,
        recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], config: load({ OPENRE_HOLD_STALL_MS: '60000' }), log: silent,
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        assert.strictEqual(spawned.length, 1);
        spawned[0].emit('close', 0); // the first recording is over: the next is asked of Media
        await waitFor(() => asking !== null, { what: 'Media asked for the next one' });
        player.relay.attach();
        await waitFor(() => player.relay.state() === 'source', { what: 'the live picture', timeoutMs: 3000 });
        await asking;
        await sleep(100);
        assert.strictEqual(spawned.length, 1, 'no recording started over the live picture');
        assert.strictEqual(player.playing(), null);
        assert.strictEqual(player.relay.state(), 'source');
    } finally {
        player.stop();
        source.closeAllConnections?.();
        source.close();
    }
});

/** A stand-in for ffmpeg: a process that plays until it is killed or told it is over. */
function fakeSpawn() {
    const { EventEmitter } = require('events');
    const { PassThrough } = require('stream');
    const spawned = [];
    const spawnImpl = (cmd, args) => {
        const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), args, killed: false,
            kill() { p.killed = true; setImmediate(() => p.emit('close', null)); } });
        spawned.push(p);
        return p;
    };
    return { spawned, spawnImpl };
}

t('a recording made private or deleted while it plays stops, and the next is asked for; none left ends the session', async () => {
    const vods = { 1: READY, 2: READY };
    const { client, asked } = fakeMedia(vods);
    const { spawned, spawnImpl } = fakeSpawn();
    const ended = [];
    const player = createRerunPlayer({
        sessionId: 'ses_WITHDRAWN', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, recheckMs: 10,
        recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], config: load({}), log: silent, onEnd: (why) => ended.push(why),
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        await waitFor(() => asked.filter((a) => a === 'get 1').length >= 3, { what: 'rec_a asked again while it plays' });
        assert.strictEqual(spawned[0].killed, false, 'still public: it plays on');
        vods[1] = { ...READY, visibility: 'private' }; // the streamer made it private meanwhile
        await waitFor(() => spawned[0].killed, { what: 'the private one stopped' });
        await waitFor(() => player.playing() === 'rec_b', { what: 'the next one' });
        assert.strictEqual(spawned.length, 2);
        assert.match(spawned[1].args.join(' '), /\/v\/2/);
        delete vods[2]; // and that one is deleted while it plays (404)
        await waitFor(() => ended.length, { what: 'the end, as none may play any more' });
        assert.strictEqual(spawned[1].killed, true, 'the deleted one stopped');
        assert.match(ended[0], /None of the chosen recordings may play\. .*rec_a: It is not public\./);
        assert.strictEqual(spawned.length, 2, 'nothing else played');
    } finally { player.stop(); }
});

t('Media that cannot be asked while a recording plays stops it: it does not play on a guess', async () => {
    const vods = { 1: READY };
    const { client } = fakeMedia(vods);
    const { spawned, spawnImpl } = fakeSpawn();
    const ended = [];
    const player = createRerunPlayer({
        sessionId: 'ses_MEDIA_DOWN', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, recheckMs: 10,
        recordings: [rec('rec_a', '1', '2026-12-20')], config: load({}), log: silent, onEnd: (why) => ended.push(why),
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        vods[1] = 500;
        await waitFor(() => ended.length && spawned[0].killed, { what: 'the recording stopped' });
        assert.deepStrictEqual(ended, ['Media could not be asked: Media 500']);
        assert.strictEqual(spawned.length, 1);
    } finally { player.stop(); }
});

t('an answer that comes after the streamer took over, or after the session stopped, changes nothing', async () => {
    const { client, asked } = fakeMedia({ 1: READY });
    let release = null;
    const getVod = client.getVod;
    client.getVod = async (id) => {
        if (asked.includes(`get ${id}`)) { await new Promise((r) => { release = r; }); return { ...READY, visibility: 'private' }; } // slow, and private by then
        return await getVod(id);
    };
    const { spawned, spawnImpl } = fakeSpawn();
    const ended = [];
    const player = createRerunPlayer({
        sessionId: 'ses_LATE', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, recheckMs: 10,
        recordings: [rec('rec_a', '1', '2026-12-20')], config: load({}), log: silent, onEnd: (why) => ended.push(why),
    });
    assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
    await waitFor(() => release, { what: 'the check asked' });
    player.stop();
    const killedByStop = spawned[0].killed;
    release();
    await waitFor(() => player.relay.state() === 'closed', { what: 'closed' });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(killedByStop, true);
    assert.deepStrictEqual(ended, [], 'a stopped session is not ended again by a late answer');
    assert.strictEqual(spawned.length, 1, 'nothing played after the stop');
});

t('a recording deleted between Media\'s two answers is passed over, not the end of the session', async () => {
    const { client } = fakeMedia({ 1: READY, 2: READY });
    const sign = client.signedUrl;
    client.signedUrl = async (id, ttl) => { if (id === '1') throw Object.assign(new Error('VOD not found'), { status: 404 }); return await sign(id, ttl); };
    const p = await pick({ media: client, recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')] });
    assert.strictEqual(p.recording && p.recording.id, 'rec_b');
    client.signedUrl = async () => { throw Object.assign(new Error('Media 503'), { status: 503 }); };
    await assert.rejects(pick({ media: client, recordings: [rec('rec_a', '1', '2026-12-20')] }), /Media 503/, 'an error is still no answer');
});

/** Hold Media's answers to getVod where `when(id, nth ask of it)` says so: each held one is answered by ok() or fail(status). */
function holdVods(client, when) {
    const held = [];
    const counts = {};
    const getVod = client.getVod;
    client.getVod = async (id) => {
        counts[id] = (counts[id] || 0) + 1;
        if (!when(id, counts[id])) return await getVod(id);
        return await new Promise((resolve, reject) => held.push({
            id, ok: () => resolve(getVod(id)), fail: (status = 500) => reject(Object.assign(new Error(`Media ${status}`), { status })),
        }));
    };
    return held;
}
/** Every answer already given has been acted on (all of it is promise callbacks, drained before the next turn). */
const settle = () => new Promise((r) => setImmediate(r));
/** A streamer's source on loopback: the FLV header and `tags`, then it ends (or stays open). */
function flvSource(tags, { endAfter = false } = {}) {
    return new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            res.write(Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]));
            for (const tag of tags) res.write(tag);
            if (endAfter) res.end();
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
}
const VIDEO_HEAD = flvTag(9, 0, Buffer.from([0x17, 0, 0, 0, 0, 1, 2, 3]));
const KEYFRAME = flvTag(9, 0, Buffer.from([0x17, 1, 0, 0, 0, 9, 9, 9]));
const closeServer = (s) => { s.closeAllConnections?.(); s.close(); };

t('late-error: Media failing for the next recording after the live picture took over ends nothing; before it, that one is passed over', async () => {
    for (const takeover of [true, false]) {
        const { client } = fakeMedia({ 1: READY, 2: READY });
        const held = holdVods(client, (id) => id === '2');
        const { spawned, spawnImpl } = fakeSpawn();
        const source = await flvSource([VIDEO_HEAD, KEYFRAME]);
        const ended = [];
        const player = createRerunPlayer({
            sessionId: 'ses_LATE_ERROR', rawUrl: `http://127.0.0.1:${source.address().port}/raw`, media: client, spawnImpl,
            recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], config: load({ OPENRE_HOLD_STALL_MS: '60000' }), log: silent,
            onEnd: (why) => ended.push(why),
        });
        try {
            assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
            spawned[0].emit('close', 0); // A is over: B is asked of Media, which is slow
            await waitFor(() => held.length === 1, { what: 'Media asked for B' });
            if (takeover) {
                player.relay.attach();
                await waitFor(() => player.relay.state() === 'source', { what: 'the live picture' });
            }
            held[0].fail(500);
            if (takeover) {
                await settle();
                assert.deepStrictEqual(ended, [], 'the live picture plays: a late error for B ends nothing');
                assert.strictEqual(player.relay.state(), 'source');
                assert.strictEqual(spawned.length, 1, 'nothing else played');
            } else {
                // Before it: B is passed over (Media could not say), and A, which Media answers for again, plays.
                await waitFor(() => spawned.length === 2, { what: 'A again' });
                await settle();
                assert.deepStrictEqual(ended, [], 'what is known to be fine plays on');
                assert.strictEqual(player.playing(), 'rec_a');
            }
        } finally { player.stop(); closeServer(source); }
    }
});

t('failed-attach-between-files: a source lost before its first keyframe while the next is asked for replays nothing; the next plays once', async () => {
    for (const keyframe of [false, true]) {
        const { client } = fakeMedia({ 1: READY, 2: READY });
        const held = holdVods(client, (id) => id === '2');
        const { spawned, spawnImpl } = fakeSpawn();
        const source = await flvSource(keyframe ? [VIDEO_HEAD, KEYFRAME] : [VIDEO_HEAD], { endAfter: !keyframe });
        const ended = [];
        const player = createRerunPlayer({
            sessionId: 'ses_ATTACH_BETWEEN', rawUrl: `http://127.0.0.1:${source.address().port}/raw`, media: client, spawnImpl,
            recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], config: load({ OPENRE_HOLD_STALL_MS: '60000' }), log: silent,
            onEnd: (why) => ended.push(why),
        });
        try {
            assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
            spawned[0].emit('close', 0); // A is over: B is asked of Media
            await waitFor(() => held.length === 1, { what: 'Media asked for B' });
            player.relay.attach();
            if (keyframe) await waitFor(() => player.relay.state() === 'source', { what: 'the live picture' });
            else await waitFor(() => !player.relay.reading(), { what: 'the source gone before its first keyframe' });
            assert.strictEqual(spawned.length, 1, 'A is not played again');
            held[0].ok();
            if (keyframe) {
                await settle();
                assert.strictEqual(spawned.length, 1, 'live only: B never plays over the streamer');
                assert.strictEqual(player.playing(), null);
                assert.strictEqual(player.relay.state(), 'source');
            } else {
                await waitFor(() => player.playing() === 'rec_b', { what: 'B' });
                assert.strictEqual(spawned.length, 2, 'B started');
                assert.match(spawned[1].args.join(' '), /\/v\/2/);
                assert.strictEqual(player.relay.state(), 'card', 'B is the relay\'s card');
            }
            assert.deepStrictEqual(ended, []);
        } finally { player.stop(); closeServer(source); }
    }
});

t('playing-after-stop: what plays is null once the session stopped or ended', async () => {
    const { client } = fakeMedia({ 1: READY });
    const { spawned, spawnImpl } = fakeSpawn();
    const player = createRerunPlayer({
        sessionId: 'ses_STOPPED', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl,
        recordings: [rec('rec_a', '1', '2026-12-20')], config: load({}), log: silent,
    });
    assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
    assert.strictEqual(player.playing(), 'rec_a', 'before the stop');
    player.stop();
    assert.strictEqual(player.playing(), null, 'after the stop');

    const ended = [];
    const broken = createRerunPlayer({
        sessionId: 'ses_ENDED', rawUrl: 'http://127.0.0.1:9/raw', media: fakeMedia({ 1: READY }).client, spawnImpl,
        recordings: [rec('rec_a', '1', '2026-12-20')], config: load({}), log: silent, onEnd: (why) => ended.push(why),
    });
    try {
        assert.deepStrictEqual(await broken.start(), { playing: 'rec_a' });
        spawned[spawned.length - 1].emit('close', 1); // it could not be played, and it was the only one
        assert.deepStrictEqual(ended, ['None of the chosen recordings could be played.']);
        assert.strictEqual(broken.playing(), null, 'after the end');
    } finally { broken.stop(); }
});

t('late-recheck: Media failing for a recording that already ended does not end the session; the next plays', async () => {
    for (const whilePlaying of [false, true]) {
        const { client } = fakeMedia({ 1: READY, 2: READY });
        const held = holdVods(client, (id, n) => (id === '1' && n === 2) || (id === '2' && n === 1)); // A's first recheck, B's lookup
        const { spawned, spawnImpl } = fakeSpawn();
        const ended = [];
        const player = createRerunPlayer({
            sessionId: 'ses_LATE_RECHECK', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, recheckMs: 10,
            recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], config: load({}), log: silent,
            onEnd: (why) => ended.push(why),
        });
        try {
            assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
            await waitFor(() => held.length === 1, { what: 'A asked again while it plays' });
            if (whilePlaying) {
                held[0].fail(500);
                await waitFor(() => ended.length && spawned[0].killed, { what: 'A stopped' });
                await settle();
                assert.deepStrictEqual(ended, ['Media could not be asked: Media 500'], 'ended once');
                assert.strictEqual(spawned.length, 1);
                continue;
            }
            spawned[0].emit('close', 0); // A played to its end: B is asked of Media
            await waitFor(() => held.length === 2, { what: 'Media asked for B' });
            held[0].fail(500); // the answer about A comes now
            await settle();
            held[1].ok();
            await waitFor(() => player.playing() === 'rec_b', { what: 'B' });
            assert.strictEqual(spawned.length, 2);
            assert.match(spawned[1].args.join(' '), /\/v\/2/);
            assert.deepStrictEqual(ended, [], 'no end: the stale answer was about A');
        } finally { player.stop(); }
    }
});

if (!hasFfmpeg()) {
    console.log('rerun: the player with ffmpeg skipped (no ffmpeg on PATH)');
    t.run();
} else {
    /** A short recording as Media keeps it: an MP4 of one colour with sound. */
    function recording(file, colour, seconds) {
        const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=320x240:r=15:d=${seconds}`,
            '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=44100:d=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15',
            '-c:a', 'aac', '-b:a', '64k', '-shortest', '-movflags', '+faststart', file]);
        assert.strictEqual(r.status, 0, String(r.stderr));
    }

    const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });

    t('a rerun plays, the next follows, and the live picture takes over at a clean frame; the readers never notice', async () => {
        const dir = tmpDir();
        recording(path.join(dir, '1.mp4'), 'red', 2);
        recording(path.join(dir, '2.mp4'), 'blue', 10); // still playing when the streamer comes, even on a busy machine
        const servers = [];
        try {
            // Media's signed URLs: the files, as bytes over HTTP.
            const files = await listen((req, res) => {
                const f = path.join(dir, `${path.basename(new URL(req.url, 'http://x').pathname)}.mp4`);
                if (!/^\/v\/[12]$/.test(req.url.split('?')[0]) || !fs.existsSync(f)) { res.statusCode = 404; return res.end(); }
                res.setHeader('Content-Type', 'video/mp4');
                return fs.createReadStream(f).pipe(res);
            });
            servers.push(files);
            const base = `http://127.0.0.1:${files.address().port}`;
            const { client } = fakeMedia({ 1: READY, 2: READY }, (id) => `${base}/v/${id}?exp=1&sig=x`);
            // The streamer's own source once they go live: what node-media-server's raw FLV would give.
            let live = null;
            const source = await listen((req, res) => {
                res.setHeader('Content-Type', 'video/x-flv');
                live = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
                    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-f', 'flv', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
                procs.push(live);
                live.stdout.pipe(res);
                res.on('close', () => live.kill('SIGKILL'));
            });
            servers.push(source);

            const spawned = [];
            const spawnImpl = (cmd, args, opts) => {
                const p = spawn(cmd, args, opts);
                p.exited = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
                procs.push(p);
                spawned.push({ p, args, nice: null });
                setImmediate(() => { try { spawned.find((s) => s.p === p).nice = os.getPriority(p.pid); } catch { /* gone */ } });
                return p;
            };
            const ended = [];
            const player = createRerunPlayer({
                sessionId: 'ses_RERUN', rawUrl: `http://127.0.0.1:${source.address().port}/raw`, timeZone: 'UTC', media: client,
                recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')],
                config: load({ OPENRE_HOLD_STALL_MS: '1500' }), log: silent, spawnImpl, onEnd: (why) => ended.push(why),
            });
            // A reader, as an output or Live reads the session's loopback FLV.
            const readers = await listen((req, res) => player.relay.subscribe(res));
            servers.push(readers);
            const tags = [];
            let readerEnded = false;
            const heads = []; // where each feed's sequence header came: the switches
            const parse = flvParser((tag) => {
                if (tag.type !== 9) return;
                if (tag.data[1] === 0) heads.push(tags.length); else tags.push({ ts: tag.ts, key: (tag.data[0] >> 4) === 1 });
            });
            http.get(`http://127.0.0.1:${readers.address().port}/`, (res) => { res.on('data', parse); res.on('end', () => { readerEnded = true; }); });

            assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
            await waitFor(() => player.relay.state() === 'card' && tags.length > 10, { what: 'the first recording\'s pictures', timeoutMs: 10000 });
            assert.match(spawned[0].args.join(' '), /-i http:\/\/127\.0\.0\.1:\d+\/v\/1\?exp=1&sig=x .*drawtext=text='Recorded 20 December 2026'/);
            assert.strictEqual(spawned[0].nice, 19, 'a rerun is encoded after every live stream');
            await waitFor(() => player.playing() === 'rec_b', { what: 'the next recording', timeoutMs: 10000 });
            assert.deepStrictEqual(await spawned[0].p.exited, { code: 0, signal: null }, 'the first one played to its end');
            assert.match(spawned[1].args.join(' '), /\/v\/2\?.*Recorded 21 December 2026/);
            const beforeLive = tags.length;
            await waitFor(() => tags.length > beforeLive + 10, { what: 'the second recording\'s pictures', timeoutMs: 10000 });

            // The streamer goes live: the same relay reads their source; it takes over at its first keyframe.
            player.relay.attach();
            await waitFor(() => player.relay.state() === 'source', { what: 'the live picture', timeoutMs: 10000 });
            assert.strictEqual(player.playing(), null);
            assert.deepStrictEqual(await spawned[1].p.exited, { code: null, signal: 'SIGKILL' }, 'the recording stopped');
            await sleep(1500);
            assert.strictEqual(spawned.length, 2, 'nothing else was played');
            assert.strictEqual(heads.length, 3, 'three switches: the first recording, the second, the live picture');
            const handedAt = heads[2];
            assert.ok(tags.length > handedAt + 10, 'the live pictures go on to the reader');
            assert.ok(heads.every((i) => tags[i].key), 'each feed\'s first picture the reader got is a keyframe');
            for (let i = 1; i < tags.length; i++) assert.ok(tags[i].ts >= tags[i - 1].ts, `the reader's clock never goes back (${i})`);
            assert.strictEqual(readerEnded, false, 'the reader kept its one connection all along');
            assert.deepStrictEqual(ended, []);
            player.stop();
            await waitFor(() => readerEnded, { what: 'the reader ends with the session', timeoutMs: 3000 });
        } finally {
            for (const s of servers) { s.closeAllConnections?.(); s.close(); }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    t('copy-real: a copied recording reaches the reader as the file\'s own H.264, with no encoder running', async () => {
        const dir = tmpDir();
        recording(path.join(dir, '1.mp4'), 'green', 3);
        const files = await listen((req, res) => { res.setHeader('Content-Type', 'video/mp4'); fs.createReadStream(path.join(dir, '1.mp4')).pipe(res); });
        const { client } = fakeMedia({ 1: READY }, () => `http://127.0.0.1:${files.address().port}/v/1`);
        const spawned = [];
        const spawnImpl = (cmd, args, opts) => { const p = spawn(cmd, args, opts); procs.push(p); spawned.push(args); return p; };
        const player = createRerunPlayer({ sessionId: 'ses_COPYREAL', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl,
            recordings: [rec('rec_a', '1', '2026-12-20')], config: load({}), log: silent, copyOf: () => true });
        const readers = await listen((req, res) => player.relay.subscribe(res));
        try {
            let pictures = 0;
            let avc = false;
            http.get(`http://127.0.0.1:${readers.address().port}/`, (res) => res.on('data', flvParser((tag) => {
                if (tag.type !== 9) return;
                if (tag.data[1] === 0) avc = (tag.data[0] & 0x0f) === 7; else pictures++;
            })));
            assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
            await waitFor(() => pictures > 10, { what: 'the copied pictures', timeoutMs: 10000 });
            assert.ok(avc, 'H.264 as the file has it');
            assert.ok(spawned[0].includes('copy') && !spawned[0].includes('libx264'), 'no encoder');
        } finally {
            player.stop();
            for (const srv of [files, readers]) { srv.closeAllConnections?.(); srv.close(); }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    t('a recording that cannot be played is passed over; when none can, the session is told why', async () => {
        const { client } = fakeMedia({ 1: READY, 2: READY }, (id) => `http://127.0.0.1:9/v/${id}`); // nobody listens there
        const ended = [];
        const player = createRerunPlayer({
            sessionId: 'ses_BROKEN', rawUrl: 'http://127.0.0.1:9/raw', media: client, recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')],
            config: load({}), log: silent, onEnd: (why) => ended.push(why),
        });
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        await waitFor(() => ended.length, { what: 'the end', timeoutMs: 10000 });
        assert.deepStrictEqual(ended, ['None of the chosen recordings could be played.']);
        player.stop();
    });

    t.run();
}

t('on-play: each recording that starts is told, the first too, in order; none once the streamer took over', async () => {
    const { client } = fakeMedia({ 1: READY, 2: READY });
    const { spawned, spawnImpl } = fakeSpawn();
    const told = [];
    const player = createRerunPlayer({
        sessionId: 'ses_TOLD', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, config: load({}), log: silent,
        recordings: [rec('rec_a', '1', '2026-12-20'), rec('rec_b', '2', '2026-12-21')], onPlay: (r) => told.push([r.id, new Date(r.live_at).toISOString()]),
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        assert.deepStrictEqual(told, [['rec_a', '2026-12-20T19:00:00.000Z']], 'the first, as it starts');
        spawned[0].emit('close', 0);
        await waitFor(() => player.playing() === 'rec_b', { what: 'the next one' });
        spawned[1].emit('close', 0);
        await waitFor(() => player.playing() === 'rec_a', { what: 'round again' });
        assert.deepStrictEqual(told.map(([id]) => id), ['rec_a', 'rec_b', 'rec_a'], 'each start, round again too');
        assert.strictEqual(told[1][1], '2026-12-21T19:00:00.000Z', 'with its own day');
        assert.strictEqual(player.handOver({ card: false }), true);
        spawned[2].emit('close', 0);
        await sleep(20);
        assert.strictEqual(told.length, 3, 'the session is the streamer\'s: no recording is told any more');
    } finally { player.stop(); }
});

t('on-play that throws does not stop the recording', async () => {
    const { client } = fakeMedia({ 1: READY });
    const { spawned, spawnImpl } = fakeSpawn();
    const player = createRerunPlayer({
        sessionId: 'ses_THROWS', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, config: load({}), log: silent,
        recordings: [rec('rec_a', '1', '2026-12-20')], onPlay: () => { throw new Error('store down'); },
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        assert.strictEqual(spawned[0].killed, false, 'it plays');
    } finally { player.stop(); }
});

// A recording OpenVibe.Live made of the stream (server/live-recordings.js): Live user 45 on slot 12, confirmed by Live.
const OWNED = { user_id: '45', slot: '12' };
const LIVE_VOD = { ...READY, app_id: 'live', user_id: 45, managed_stream_id: 12, created_at: '2026-12-24 19:00:00' };

t('live-made: somebody else\'s is refused, a withdrawn one is passed over with its reason, Media down for one plays what is fine', async () => {
    const { entryOf } = require('../server/live-recordings');
    const lines = [];
    const log = { log: (l) => lines.push(l), error: () => {}, warn: () => {} };
    const list = [entryOf('8', OWNED), entryOf('9', OWNED), entryOf('7', OWNED)];
    const { client, asked } = fakeMedia({ 7: LIVE_VOD, 8: { ...LIVE_VOD, user_id: 99 }, 9: { ...LIVE_VOD, visibility: 'private' } });
    const p = await pick({ media: client, recordings: list });
    assert.strictEqual(p.recording.id, 'live:vod:7');
    assert.strictEqual(p.recording.live_at, Date.parse('2026-12-24T19:00:00Z'), 'its day is Media\'s');
    assert.deepStrictEqual(p.passed, ['live:vod:8: It is not a recording of this stream by you.', 'live:vod:9: It is not public.']);
    assert.ok(!asked.includes('sign 8 21600') && !asked.includes('sign 9 21600'), 'neither is ever signed');
    assert.ok(asked.every((a) => !a.startsWith('app ') || a === 'app live'), 'asked in Live\'s app');
    // Media down for the Live one: ours, which Media answers for, plays; Media down for all: nothing plays, it throws.
    const mixed = await pick({ media: fakeMedia({ 7: 500, 1: READY }).client, recordings: [entryOf('7', OWNED), rec('rec_a', '1', '2026-12-20')] });
    assert.strictEqual(mixed.recording.id, 'rec_a');
    await assert.rejects(pick({ media: fakeMedia({ 7: 500 }).client, recordings: [entryOf('7', OWNED)] }), /Media 500/);

    // While it plays: given to somebody else at Media since, it stops at the next check and the reason is said.
    const vods = { 7: LIVE_VOD };
    const { spawned, spawnImpl } = fakeSpawn();
    const ended = [];
    const player = createRerunPlayer({
        sessionId: 'ses_LIVE_TAKEN', rawUrl: 'http://127.0.0.1:9/raw', media: fakeMedia(vods).client, spawnImpl, recheckMs: 10, config: load({}), log,
        recordings: [entryOf('7', OWNED)], onEnd: (why) => ended.push(why),
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'live:vod:7' });
        vods[7] = { ...LIVE_VOD, user_id: 99 };
        await waitFor(() => ended.length, { what: 'the end' });
        assert.ok(spawned[0].killed, 'it stopped');
        assert.ok(lines.some((l) => l.includes('live:vod:7 stops (It is not a recording of this stream by you.)')));
        assert.match(ended[0], /live:vod:7: It is not a recording of this stream by you\./);
    } finally { player.stop(); }
});

t('live-made: ours and Live\'s play one after the other, each with its own day', async () => {
    const { entryOf } = require('../server/live-recordings');
    const { client } = fakeMedia({ 1: READY, 7: LIVE_VOD });
    const { spawned, spawnImpl } = fakeSpawn();
    const played = [];
    const player = createRerunPlayer({
        sessionId: 'ses_BOTH', rawUrl: 'http://127.0.0.1:9/raw', media: client, spawnImpl, config: load({}), log: silent,
        recordings: [rec('rec_a', '1', '2026-12-20'), entryOf('7', OWNED)], onPlay: (r) => played.push([r.id, new Date(r.live_at).toISOString()]),
    });
    try {
        assert.deepStrictEqual(await player.start(), { playing: 'rec_a' });
        spawned[0].emit('close', 0);
        await waitFor(() => player.playing() === 'live:vod:7', { what: 'Live\'s one next' });
        assert.ok(spawned[1].args.includes('http://127.0.0.1:1/v/7'));
        assert.ok(spawned[1].args.join(' ').includes("drawtext=text='Recorded 24 December 2026'"), 'encoded (its shape is not known here), with its day');
        spawned[1].emit('close', 0);
        await waitFor(() => spawned.length === 3, { what: 'round again' });
        assert.deepStrictEqual(played, [['rec_a', '2026-12-20T19:00:00.000Z'], ['live:vod:7', '2026-12-24T19:00:00.000Z'], ['rec_a', '2026-12-20T19:00:00.000Z']]);
    } finally { player.stop(); }
});
