'use strict';
/**
 * Anything in, the sessions (OPENRE_SOURCES, off by default; the sources are server/sources.js): the RTMP ingest worker
 * pulls the source each stream should take now (one started by hand first, else one that runs "when nobody is live")
 * as an ordinary session of that stream, media_info.source 'pull': the same places, lease, drain, hold, recording and
 * chat as any other session, read at /live/<session id>.flv.
 *
 * HTTP-FLV is one GET through openvibe-shared/egress (server/sources.js ruleOf: public addresses only and never this
 * server, the socket on the address that was checked, its own connection, no redirect followed); a login goes as a
 * header, never in an address a process shows. Its bytes go to ffmpeg's stdin (-protocol_whitelist pipe: ffmpeg opens
 * nothing itself). RTSP and RTSPS go through a loopback relay of ours (workers/rtsp-relay.js) that alone reaches the
 * checked address and adds the login; SRT (caller) and RTMP(S) through the same kind of relay (workers/pull-relay.js),
 * the key or passphrase given on a reader ffmpeg's stdin, its MPEG-TS read here as FLV is. HLS: we fetch the playlists
 * and segments ourselves (workers/hls-pull.js), each address checked under the rule, and pipe the segments as MPEG-TS. Either way ffmpeg's command line holds no address and no login, and within
 * config.sources.connectMs (wall clock) the address must answer and show its picture, or it is let go.
 * Starts run beside the beat, at most STARTS at once, one at a time a source: a slow address holds nobody else back,
 * and ends never wait for a start. ffmpeg's FLV is the card of the session's hold relay (workers/hold-relay.js), as a
 * rerun's recording is:
 * - H.264 + AAC is copied; H.264 with no sound is copied with silence added; anything else (H.265 …) is encoded once, at most
 *   config.sources.room at a time on this worker (else it waits, and the source says why);
 * - the streamer publishing RTMP to this worker takes that very session over at their first keyframe (handOver, as a
 *   rerun is); anywhere else store.sessions.admit ends it. A source started by hand stays stopped then; one that runs
 *   "when nobody is live" comes back after the streamer's session;
 * - the address stops sending or cannot be read: the session ends, the source says why, and it is tried again after
 *   REST_MS while it is wanted. Stopped, removed, its address changed or its stream switched off: it ends at the next beat.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const { spawn } = require('child_process');
const { createHoldRelay, flvParser, cardArgs } = require('./hold-relay');
const { ruleOf, words } = require('../server/sources');
const { openRtsp } = require('./rtsp-relay');
const { openRelayed } = require('./pull-relay');
const { openHls } = require('./hls-pull');
const { UA } = require('../server/own-server');

const OPEN = ['starting', 'live'];
const REST_MS = 30 * 1000;
const FIRST_MAX = 8 * 1024 * 1024; // what is read before the picture is known
const AVC = 7;
const AAC = 10;
const STARTS = 8; // starts running at once on a worker
const fail = (message) => Object.assign(new Error(message), { code: 'OPENRE_SOURCE' });

/** GET an HTTP-FLV address up to its picture → { req, res, first: [Buffer], video, audio (null: no sound) }; rejects with words() to say. */
function pullFlv(url, { refusal, lookup, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const host = url.hostname.replace(/^\[|\]$/g, '');
        // Node asks no lookup for an address given as numbers: it is checked here.
        const denied = net.isIP(host) ? refusal(host) : null;
        if (denied) return reject(denied);
        const login = url.username || url.password ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}` : null;
        const bare = new URL(url.href);
        bare.username = '';
        bare.password = '';
        let done = false;
        let req = null;
        const stop = (err) => { if (done) return; done = true; clearTimeout(timer); req.destroy(); reject(err); };
        const timer = setTimeout(() => stop(fail(`No picture came from the address within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
        req = (bare.protocol === 'https:' ? https : http).get(bare, { agent: false, lookup, headers: { 'User-Agent': UA, Accept: 'video/x-flv',
            ...(login ? { Authorization: `Basic ${Buffer.from(login).toString('base64')}` } : {}) } }, (res) => {
            res.on('error', () => {});
            if (res.statusCode >= 300 && res.statusCode < 400) return stop(fail('The address answered with a move to another address, and OpenRestream does not follow it.'));
            if (res.statusCode !== 200) return stop(fail(`The address answered HTTP ${res.statusCode}.`));
            const first = [];
            let size = 0;
            let sound = null; // the FLV header's "has audio"
            let video = null;
            let audio = null;
            let span = [null, null]; // the first and last picture's time
            const parse = flvParser((t) => {
                if (t.type === 9) { if (video === null) video = t.data[0] & 0x80 ? -1 : t.data[0] & 0x0f; span = [span[0] ?? t.ts, t.ts]; }
                if (t.type === 8 && audio === null) audio = t.data[0] >> 4;
            });
            const onData = (c) => {
                first.push(c);
                size += c.length;
                if (sound === null && size >= 13) {
                    const b = Buffer.concat(first);
                    if (b.toString('latin1', 0, 3) !== 'FLV') return stop(fail('The address does not send an FLV stream.'));
                    sound = Boolean(b[4] & 4);
                }
                parse(c);
                if (video !== null && (audio !== null || !sound || span[1] - span[0] >= 2000)) {
                    done = true;
                    clearTimeout(timer);
                    res.removeListener('data', onData);
                    res.pause();
                    return resolve({ req, res, first, video, audio });
                }
                if (size > FIRST_MAX) stop(fail('No picture came in the first 8 MB.'));
            };
            res.on('data', onData);
            res.on('end', () => stop(fail('The address stopped before it sent a picture.')));
        });
        req.on('error', stop);
    });
}

/**
 * A source opened up to its picture → { video: 'h264' | …, audio: 'aac' | … | null, input: ffmpeg's input arguments,
 * feed(proc) or null, close() }.
 */
async function openSource(kind, url, rule, timeoutMs, readerSpawn = spawn) {
    if (kind === 'srt' || kind === 'rtmp' || kind === 'hls') {
        // HLS hands over whole segments as fast as ffmpeg takes them (a finished playlist at once): -re paces them.
        const r = kind === 'hls' ? await openHls(url, { rule, timeoutMs }) : await openRelayed(kind, url, { rule, timeoutMs, spawnImpl: readerSpawn });
        return { video: r.video, audio: r.audio, input: [...(kind === 'hls' ? ['-re'] : []), '-protocol_whitelist', 'pipe', '-f', 'mpegts', '-i', 'pipe:0'],
            close: r.close, done: r.done, feed: (proc) => { for (const c of r.first) proc.stdin.write(c); r.out.pipe(proc.stdin); r.out.resume(); } };
    }
    if (kind === 'rtsp') {
        const r = await openRtsp(url, { rule, timeoutMs });
        return { video: r.video, audio: r.audio, input: ['-protocol_whitelist', 'rtsp,tcp', '-rtsp_transport', 'tcp', '-i', r.url], feed: null, close: r.close, done: r.done };
    }
    const p = await pullFlv(url, { ...rule, timeoutMs });
    return {
        video: p.video === AVC ? 'h264' : 'other', audio: p.audio === null ? null : p.audio === AAC ? 'aac' : 'other',
        input: ['-protocol_whitelist', 'pipe', '-f', 'flv', '-i', 'pipe:0'], close: () => p.req.destroy(),
        feed: (proc) => { for (const c of p.first) proc.stdin.write(c); p.res.pipe(proc.stdin); },
    };
}

/** ffmpeg's arguments for a pull: its input to FLV on stdout, copied where the codecs fit. */
function pullArgs({ input, video, audio }) {
    const silent = audio === null;
    return ['-hide_banner', '-loglevel', 'error', ...input,
        ...(silent ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
        '-map', '0:v:0', '-map', silent ? '1:a:0' : '0:a:0', ...(silent ? ['-shortest'] : []), '-sn', '-dn',
        ...(video === 'h264' ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '60', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k']),
        ...(audio === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2']), '-f', 'flv', 'pipe:1'];
}

function createPullSessions({ rt, runtime, rawUrlOf, log = console, spawnImpl = spawn, readerSpawn = spawn }) {
    const { store, config, clock } = rt;
    const running = new Map(); // session id → { source, definitionId, pull, relay, encodes, live, taken }
    const resting = new Map(); // source id → not tried again before
    const starting = new Map(); // source id → { stream, promise } while its start runs
    let ending = 0;
    let ticking = null;
    let closed = false;
    const actor = () => `worker:${runtime.me ? runtime.me.id : 'unknown'}`;
    const shut = (r) => { if (r.relay) r.relay.close(); if (r.pull) r.pull.close(); };
    /** The streamer won: a source started by hand stays stopped. */
    const yielded = async (r) => { if (r.source.auto === 'manual') await store.sources.want(r.source.id, false); };

    async function end(sessionId, reason, why = null) {
        const r = running.get(sessionId);
        running.delete(sessionId);
        if (r) shut(r);
        if (r && why) { resting.set(r.source.id, clock.now() + REST_MS); await store.sources.failed(r.source.id, why); }
        ending++;
        try { await store.sessions.finish(sessionId, { reason, actor: actor() }); } finally { ending--; }
        return Boolean(r);
    }

    async function start(src) {
        const d = await store.definitions.get(src.definition_id);
        let p;
        try { p = await openSource(src.kind, store.sources.urlOf(src), ruleOf(config), config.sources.connectMs, readerSpawn); } catch (err) {
            resting.set(src.id, clock.now() + REST_MS);
            return void await store.sources.failed(src.id, words(err));
        }
        if (closed) return void p.close();
        const encodes = p.video !== 'h264';
        if (encodes && [...running.values()].filter((r) => r.encodes).length >= config.sources.room) {
            p.close();
            resting.set(src.id, clock.now() + REST_MS);
            return void await store.sources.failed(src.id, 'Its picture is not H.264, and this server is converting as many pictures as it can now. It is tried again soon.');
        }
        const a = d && !runtime.draining ? await store.sessions.admit({ definition: d, key: null, protocol: 'rtmp', worker: runtime.me, source: 'pull' }) : { error: 'gone' };
        if (a.error) return void p.close(); // somebody went live meanwhile
        const id = a.session.id;
        const r = { source: src, definitionId: d.id, pull: p, relay: null, encodes, live: false, taken: null, why: null };
        running.set(id, r);
        if (closed) return void await end(id, 'source_gone');
        if (p.done) p.done.then((err) => { if (err) r.why = words(err); });
        let fed = false;
        r.relay = createHoldRelay({
            sessionId: id, rawUrl: rawUrlOf(id), config, log, params: () => ({}),
            // The pull's ffmpeg reads the bytes we fetched; a later card (after the take-over) is the ordinary one.
            spawnImpl: (cmd, args, opts) => {
                if (fed) return spawnImpl(cmd, args, opts);
                fed = true;
                const proc = spawnImpl(cmd, args, p.feed ? { stdio: ['pipe', 'pipe', 'pipe'] } : opts);
                proc.on('close', () => p.close()); // no reader left: the address is let go
                if (p.feed) { proc.stdin.on('error', () => {}); p.feed(proc); }
                return proc;
            },
            cardArgsOf: () => (r.live ? (r.taken && r.taken.card ? cardArgs(r.taken.params()) : null) : fed ? null : pullArgs(p)),
            onLost: () => { if (r.live && r.taken) r.taken.onLost(); },
            onCardEnd: () => {
                if (r.taken || running.get(id) !== r) return;
                end(id, 'source_gone', r.why || 'The address stopped sending.').catch((err) => log.error(`[pull] end ${id}: ${err.message}`));
            },
            onBack: () => { r.live = true; p.close(); if (r.taken) r.taken.onBack(); },
        });
        r.relay.play();
        await store.sources.ran(src.id, id);
        const t = await store.sessions.transition(id, 'live', { reason: 'source_pulled', actor: actor() });
        if (!t.ok) return void await end(id, 'source_gone');
        log.log(`[pull] session ${id} pulls ${src.id} (${encodes ? 'encoded' : p.audio === null ? 'copied, silence added' : 'copied'})`);
    }

    async function pass() {
        const pick = new Map(); // stream → the one source it takes now
        for (const s of await store.sources.wanted()) if (!pick.has(s.definition_id)) pick.set(s.definition_id, s);
        for (const [id, r] of [...running]) {
            const s = await store.sessions.get(id);
            if (!s || !OPEN.includes(s.state)) { running.delete(id); shut(r); await yielded(r); continue; } // the streamer is live elsewhere
            const p = pick.get(r.definitionId);
            if (runtime.draining) await end(id, 'drain');
            else if (!p || p.id !== r.source.id || p.url_enc !== r.source.url_enc) await end(id, 'source_stopped');
        }
        if (runtime.draining || !runtime.me || runtime.me.state !== 'ready') return;
        const here = new Set([...running.values(), ...starting.values()].map((r) => r.definitionId));
        for (const src of pick.values()) {
            if (starting.size >= STARTS) break; // the rest at a later beat
            if (here.has(src.definition_id) || (resting.get(src.id) || 0) > clock.now()) continue;
            if ((await store.sessions.openFor(src.definition_id)).length) continue; // somebody is live, or it runs elsewhere
            // Beside the beat: the pass goes on (and the next one may end sessions) while this address takes its time.
            const s = { definitionId: src.definition_id, promise: null };
            starting.set(src.id, s);
            here.add(src.definition_id);
            s.promise = start(src).catch((err) => log.error(`[pull] start ${src.id} failed: ${err.message}`)).finally(() => starting.delete(src.id));
        }
    }

    return {
        /** Every beat: end what should no longer run, start what should. One pass at a time. */
        tick() {
            if (!config.sources.enabled) return Promise.resolve();
            if (!ticking) ticking = pass().catch((err) => log.error(`[pull] pass failed: ${err.stack || err}`)).finally(() => { ticking = null; });
            return ticking;
        },
        /** The streamer of `definition` publishes RTMP here: a pull of it becomes their session, as a rerun does (→ { sessionId, player } or null). */
        async handOver(definition, key) {
            for (const [id, r] of [...running]) {
                if (r.definitionId !== definition.id) continue;
                const t = await store.sessions.takeOver(id, { key, worker: runtime.me });
                if (running.get(id) !== r) return null;
                if (!t.ok) { await end(id, 'streamer_live'); return null; }
                running.delete(id);
                await yielded(r);
                log.log(`[pull] session ${id}: the streamer takes it over`);
                return { sessionId: id, player: { relay: r.relay, handOver: (h) => { r.taken = h; return true; } } };
            }
            return null;
        },
        /** Once every start now running has come to its end (tests). */
        settled: async () => { await ticking; await Promise.all([...starting.values()].map((s) => s.promise)); },
        has: (sessionId) => running.has(sessionId),
        active: () => running.size + ending + starting.size,
        end,
        relay: (sessionId) => (running.has(sessionId) ? running.get(sessionId).relay : null),
        async endAll(reason) { for (const id of [...running.keys()]) await end(id, reason); },
        close() { closed = true; for (const r of running.values()) shut(r); running.clear(); },
    };
}

module.exports = { createPullSessions, pullFlv, pullArgs, openSource };
