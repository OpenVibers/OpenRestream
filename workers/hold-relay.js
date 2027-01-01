'use strict';
/**
 * The stream that never drops (OPENRE_HOLD, off by default): one relay per RTMP session in the ingest worker, between
 * node-media-server and everything that reads the session's loopback HTTP-FLV (restream outputs, Live, thumbnails).
 *
 * Normally it passes the publisher's FLV tags on as they are: no decode, no encode. When the source stops arriving
 * (the connection drops, or no tag for holdStallMs) it starts one small encoder for the whole session: a calm "Back
 * in a moment" card with a clock and silent sound, in the size, rate and sample rate the source had, so a platform
 * sees the same kind of stream. When the source is back the relay switches at its first keyframe and stops the card.
 * Every switch sends the new sequence headers and rebases timestamps on the wall clock: the readers' clock never
 * jumps back or ahead, and each reader keeps its one connection (to the platform: the same stream).
 */
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const VIDEO = 9;
const AUDIO = 8;
const SCRIPT = 18;
const FLV_HEAD = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]);

/** Split an FLV byte stream into tags: feed(chunk) calls onTag({ type, ts, data }) for each complete one. */
function flvParser(onTag) {
    let buf = Buffer.alloc(0);
    let headerLeft = FLV_HEAD.length;
    return (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        if (headerLeft) { const n = Math.min(headerLeft, buf.length); headerLeft -= n; buf = buf.subarray(n); }
        while (!headerLeft && buf.length >= 11) {
            const size = buf.readUIntBE(1, 3);
            if (buf.length < 11 + size + 4) break;
            const ts = (buf.readUIntBE(4, 3) | (buf[7] << 24)) >>> 0;
            onTag({ type: buf[0] & 0x1f, ts, data: Buffer.from(buf.subarray(11, 11 + size)) });
            buf = buf.subarray(11 + size + 4);
        }
    };
}

function flvTag(type, ts, data) {
    const b = Buffer.alloc(11 + data.length + 4);
    b[0] = type;
    b.writeUIntBE(data.length, 1, 3);
    b.writeUIntBE(ts & 0xffffff, 4, 3);
    b[7] = (ts >>> 24) & 0xff;
    data.copy(b, 11);
    b.writeUInt32BE(11 + data.length, 11 + data.length);
    return b;
}

const isVideoHeader = (t) => t.type === VIDEO && (t.data[0] & 0x0f) === 7 && t.data[1] === 0;
const isAudioHeader = (t) => t.type === AUDIO && (t.data[0] >> 4) === 10 && t.data[1] === 0;
const isKeyframe = (t) => t.type === VIDEO && (t.data[0] >> 4) === 1 && !isVideoHeader(t);
const isEndOfSequence = (t) => t.type === VIDEO && (t.data[0] & 0x0f) === 7 && t.data[1] === 2;

/**
 * The card's picture and sound, for any encoder: the source's size and rate, in the streamer's colours (server/hold.js;
 * each #rrggbb, checked when it was saved, and checked again here). → { inputs, vf, r, ar, mono }: two lavfi inputs (a
 * still colour with the words and a clock, quiet sound) and the filter that draws the words.
 */
function cardPicture({ width, height, fps, sampleRate, channels, background, text: ink }) {
    const colour = (c, d) => (/^#[0-9a-f]{6}$/.test(String(c)) ? `0x${String(c).slice(1)}` : d);
    const bg = colour(background, '0x1d2433');
    const fg = colour(ink, '0xf3f4f6');
    const w = width > 0 ? width + (width % 2) : 1280;
    const h = height > 0 ? height + (height % 2) : 720;
    const r = fps > 0 && fps <= 120 ? Math.round(fps) : 30;
    const ar = [8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000].includes(sampleRate) ? sampleRate : 48000;
    const mono = channels === 1;
    const vf = `drawtext=text='Back in a moment':fontcolor=${fg}:fontsize=h/12:x=(w-tw)/2:y=h/2-th,`
        + `drawtext=text='%{eif\\:t/60\\:d\\:2}\\:%{eif\\:mod(t\\,60)\\:d\\:2}':fontcolor=${fg}@0.7:fontsize=h/18:x=(w-tw)/2:y=h/2+th`;
    const inputs = ['-re', '-f', 'lavfi', '-i', `color=c=${bg}:s=${w}x${h}:r=${r}`, '-re', '-f', 'lavfi', '-i', `anullsrc=r=${ar}:cl=${mono ? 'mono' : 'stereo'}`];
    return { inputs, vf, r, ar, mono };
}

/** The RTMP card encoder's arguments: cardPicture as H.264 + AAC FLV, a few hundred kbit/s of a still picture. */
function cardArgs(params) {
    const { inputs, vf, r, ar, mono } = cardPicture(params);
    return ['-hide_banner', '-loglevel', 'error', ...inputs, '-vf', vf,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', String(r), '-pix_fmt', 'yuv420p',
        '-b:v', '300k', '-maxrate', '300k', '-bufsize', '600k', '-c:a', 'aac', '-b:a', '64k', '-ar', String(ar), '-ac', mono ? '1' : '2',
        '-f', 'flv', 'pipe:1'];
}

/**
 * createHoldRelay({ sessionId, rawUrl, params, config, log, spawnImpl, now, card, cardFirst, onLost, onBack }) -> { attach,
 * subscribe, state, close, lastSourceAt, reading }
 * rawUrl: node-media-server's own FLV of the publisher (or Live's, for Live's one feed); attach() (again after a
 * reconnect) starts reading it, never through a redirect. params(): the source's last known { width, height, fps,
 * sampleRate, channels } for the card, with the streamer's { background, text } colours. onLost(): the card starts (the
 * source left, or sends nothing); onBack(): its pictures go out again. Between the two the streamer's hold time runs,
 * once. card: false keeps readers waiting for the source with no card; cardFirst: false shows no card for a source that
 * never sent (Live's one feed, which ends such a source itself).
 * Always on (workers/rerun.js) plays a recording as the card: cardArgsOf(params) is its encoder's arguments (the card's
 * own by default; null: no card now, the readers wait, as between two recordings), cardNice its priority (19: after every
 * live stream), onCardEnd(exit code) when it ends by itself (0: the file is over), play() starts it with no source at all,
 * and endCard() stops it early (onCardEnd follows). The hand-over to a live source is the card's: at its first keyframe.
 */
function createHoldRelay({ sessionId, rawUrl, params, config, log = console, spawnImpl = spawn, now = Date.now, card = true, cardFirst = true, onLost = () => {}, onBack = () => {},
    cardArgsOf = cardArgs, cardNice = 0, onCardEnd = () => {} }) {
    const subs = new Set(); // { res, started }
    const feeds = { source: null, card: null }; // { heads: { meta, video, audio }, seen, req|proc }
    let active = null; // the feed whose tags go out
    let seg = null; // { inBase, outBase } of the active feed
    let lastOut = null; // { ts, at }
    let stallTimer = null;
    let closed = false;
    let sourceAt = 0; // the last media tag from the source

    function write(buf) { for (const s of subs) if (s.started) s.res.write(buf); }
    function heads(feed, ts, s = null) {
        const bufs = ['meta', 'video', 'audio'].map(k => feed.heads[k]).filter(Boolean).map(t => flvTag(t.type, ts, t.data));
        for (const b of bufs) { if (s) s.res.write(b); else write(b); }
    }
    function emit(t, ts) {
        lastOut = { ts, at: now() };
        write(flvTag(t.type, ts, t.data));
    }

    function onTag(name, t) {
        const feed = feeds[name];
        if (!feed || closed || isEndOfSequence(t)) return;
        if (t.type === SCRIPT) { feed.heads.meta = t; return; }
        if (isVideoHeader(t)) { feed.heads.video = t; if (active === feed) heads(feed, lastOut ? lastOut.ts : 0); return; }
        if (isAudioHeader(t)) { feed.heads.audio = t; if (active === feed) heads(feed, lastOut ? lastOut.ts : 0); return; }
        if (name === 'source') { feed.seen = sourceAt = now(); armStall(); }
        // The source is wanted whenever it sends; the card only while the source is away. Switch at a keyframe.
        const wanted = feeds.source && feeds.source.seen && !feeds.source.stalled ? feeds.source : feeds.card;
        if (wanted === feed && active !== feed && isKeyframe(t)) {
            const outBase = lastOut ? lastOut.ts + Math.max(1, now() - lastOut.at) : 0;
            active = feed;
            seg = { inBase: t.ts, outBase };
            heads(feed, outBase);
            log.log(`[hold] ${sessionId}: ${name === 'card' ? 'source lost, the card is on' : 'source is back'}`);
            if (name === 'source') { stopCard(); onBack(); }
        }
        if (active !== feed || t.ts < seg.inBase) return;
        const ts = seg.outBase + (t.ts - seg.inBase);
        for (const s of subs) {
            if (s.started || !isKeyframe(t)) continue;
            s.started = true;
            heads(feed, ts, s);
        }
        emit(t, lastOut && ts < lastOut.ts && t.type === VIDEO ? lastOut.ts : ts);
    }

    function armStall() {
        clearTimeout(stallTimer);
        if (feeds.source) feeds.source.stalled = false;
        stallTimer = setTimeout(() => lost('no media'), config.hold.stallMs);
        stallTimer.unref?.();
    }

    function lost(why) {
        clearTimeout(stallTimer);
        if (closed) return;
        if (feeds.source) feeds.source.stalled = true;
        if (feeds.card || !card || (!sourceAt && !cardFirst)) return;
        const args = cardArgsOf(params() || {});
        if (!args) return void log.log(`[hold] ${sessionId}: source stopped (${why}); no card now`);
        log.log(`[hold] ${sessionId}: source stopped (${why}); starting the card`);
        onLost();
        const proc = spawnImpl(config.outputs.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        if (cardNice && proc.pid) { try { os.setPriority(proc.pid, cardNice); } catch { /* gone already, or not allowed: it runs as it is */ } }
        const feed = { heads: {}, proc };
        feeds.card = feed;
        const parse = flvParser((t) => onTag('card', t));
        proc.stdout.on('data', (c) => { if (feeds.card === feed) parse(c); });
        proc.stderr.on('data', () => {});
        proc.on('error', (err) => log.error(`[hold] ${sessionId}: card failed: ${err.message}`));
        proc.on('close', (code) => {
            if (feeds.card !== feed) return; // stopped by us: the source is back, or the relay closed
            feeds.card = null;
            if (!closed) onCardEnd(code);
        });
    }

    function stopCard() {
        const f = feeds.card;
        feeds.card = null;
        if (f) { try { f.proc.kill('SIGKILL'); } catch { /* gone */ } }
    }

    /** Read the publisher's FLV (node-media-server); called when it goes live and again when it is back. */
    function attach() {
        if (closed) return;
        if (feeds.source && feeds.source.req) feeds.source.req.destroy();
        const feed = { heads: {}, seen: 0, stalled: false, req: null, done: false };
        feeds.source = feed;
        const parse = flvParser((t) => { if (feeds.source === feed) onTag('source', t); });
        feed.req = http.get(rawUrl, (res) => {
            if (res.statusCode !== 200) { res.resume(); feed.done = true; return lost(`HTTP ${res.statusCode}`); }
            res.on('data', parse);
            res.on('end', () => { feed.done = true; if (feeds.source === feed) lost('publisher left'); });
            res.on('close', () => { feed.done = true; });   // also when cut off, which has no 'end'
        });
        feed.req.on('error', () => { feed.done = true; if (feeds.source === feed) lost('publisher left'); });
        armStall();
    }

    /** A reader (an HTTP response): the FLV header now, the headers and tags from the next keyframe. */
    function subscribe(res) {
        const s = { res, started: false };
        subs.add(s);
        res.write(FLV_HEAD);
        res.on('close', () => subs.delete(s));
    }

    function close() {
        closed = true;
        clearTimeout(stallTimer);
        stopCard();
        if (feeds.source && feeds.source.req) feeds.source.req.destroy();
        for (const s of subs) s.res.end();
        subs.clear();
    }

    /** Always on: the recording may no longer play (made private, deleted): its process stops, and onCardEnd says so. */
    function endCard() {
        const f = feeds.card;
        if (f) { try { f.proc.kill('SIGKILL'); } catch { /* gone */ } }
    }

    return { attach, subscribe, close, play: () => lost('playing a recording'), endCard, state: () => (closed ? 'closed' : active && active === feeds.source ? 'source' : feeds.card ? 'card' : 'waiting'), readers: () => subs.size,
        lastSourceAt: () => sourceAt, reading: () => Boolean(feeds.source && !feeds.source.done) };
}

module.exports = { createHoldRelay, flvParser, flvTag, cardArgs, cardPicture };
