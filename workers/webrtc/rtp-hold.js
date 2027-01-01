'use strict';
/**
 * The stream that never drops, for a WebRTC session (OPENRE_HOLD, off by default; Live's one feed first). The RTMP
 * worker's relay (workers/hold-relay.js) works on FLV tags; a WebRTC session reaches its outputs as RTP from one
 * mediasoup consumer per output, and a consumer cannot be moved to another producer. So this relay sits between each
 * output's consumers and the output's ffmpeg:
 *
 *   normally  each packet of the consumer goes on as it is, only renumbered: no decode, no encode.
 *   lost()    one small card encoder for the whole session ("Back in a moment", a clock, quiet sound; the stream's own
 *             colours, the source's size, in the codec the outputs already decode), its packets to every output.
 *   back()    each output goes back to the source at the source's next keyframe (asked for at once), and the card stops.
 *
 * Every output keeps the SSRC, payload type and port its ffmpeg was given: each switch continues the sequence numbers
 * and moves the RTP clock on by the wall-clock time since the last packet, so no output sees a jump or a new stream,
 * and a comeback from a new sender (new consumers, new SSRCs) goes on in the same outputs.
 */
const dgram = require('dgram');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { cardPicture } = require('../hold-relay');

const KINDS = ['video', 'audio'];
const KEYFRAME_ASK_MS = 1000;

/** The RTP header's fields and where the payload is, or null for anything that is not RTP version 2. */
function rtpInfo(b) {
    if (!b || b.length < 12 || (b[0] >> 6) !== 2) return null;
    let off = 12 + 4 * (b[0] & 0x0f);
    if (b[0] & 0x10) { if (b.length < off + 4) return null; off += 4 + 4 * b.readUInt16BE(off + 2); }
    const end = b[0] & 0x20 ? b.length - b[b.length - 1] : b.length;
    if (off >= end) return null;
    return { pt: b[1] & 0x7f, seq: b.readUInt16BE(2), ts: b.readUInt32BE(4), ssrc: b.readUInt32BE(8), off, end };
}

/** Where a VP8 payload's own header starts (past the RFC 7741 descriptor), or -1 when this packet does not begin a frame. */
function vp8Start(p) {
    if (!(p[0] & 0x10) || (p[0] & 0x07)) return -1;
    let i = 1;
    if (p[0] & 0x80) {
        const x = p[1];
        i = 2;
        if (x & 0x80) i += p[i] & 0x80 ? 2 : 1;
        if (x & 0x40) i++;
        if (x & 0x30) i++;
    }
    return i < p.length ? i : -1;
}

/** Whether this packet begins a picture a decoder can start from (VP8 key frame, H.264 SPS or IDR). */
function isKeyframe(codec, b, r) {
    const p = b.subarray(r.off, r.end);
    if (/vp8/i.test(codec)) { const i = vp8Start(p); return i >= 0 && (p[i] & 0x01) === 0; }
    if (/h264/i.test(codec)) {
        const t = p[0] & 0x1f;
        if (t === 5 || t === 7) return true;
        if (t === 24) {
            for (let i = 1; i + 2 < p.length; i += 2 + p.readUInt16BE(i)) if ([5, 7].includes(p[i + 2] & 0x1f)) return true;
            return false;
        }
        return t === 28 && p.length > 1 && (p[1] & 0x80) !== 0 && [5, 7].includes(p[1] & 0x1f);
    }
    return false;
}

/**
 * Where an input packet falls in its segment: how many packets after the segment's first (sequence wraps counted), or -1
 * for a packet from before the segment began. Measured from the latest packet taken, not the first, so a source that
 * never stops stays in one segment however long it runs; a step back is a late packet, placed where it belongs.
 */
function segmentIndex(seg, seq) {
    const step = (((seq - seg.lastSeq) & 0xffff) ^ 0x8000) - 0x8000;   // -32768..32767 from the latest taken
    const at = seg.lastAt + step;
    if (at < 0) return -1;
    if (step > 0) { seg.lastSeq = seq & 0xffff; seg.lastAt = at; }
    return at;
}

/** A VP8 key frame's picture size ({ width, height }), or null. */
function vp8Size(b, r) {
    const p = b.subarray(r.off, r.end);
    const i = vp8Start(p);
    if (i < 0 || (p[i] & 0x01) || p.length < i + 10 || p[i + 3] !== 0x9d || p[i + 4] !== 0x01 || p[i + 5] !== 0x2a) return null;
    return { width: p.readUInt16LE(i + 6) & 0x3fff, height: p.readUInt16LE(i + 8) & 0x3fff };
}

/** The card encoder: cardPicture in the outputs' own codecs (VP8 or H.264, Opus), one RTP stream a kind. */
function rtpCardArgs({ video, audio, size, look }) {
    const { inputs, vf, r } = cardPicture({ ...size, fps: 30, sampleRate: 48000, channels: 2, ...look });
    const args = ['-hide_banner', '-loglevel', 'error', ...inputs];
    if (video) {
        const enc = /h264/i.test(video.codec)
            ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p']
            : ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-auto-alt-ref', '0', '-pix_fmt', 'yuv420p'];
        args.push('-map', '0:v', '-vf', vf, ...enc, '-g', String(r), '-b:v', '300k', '-f', 'rtp', `rtp://127.0.0.1:${video.port}?rtcpport=${video.rtcpPort}&pkt_size=1200`);
    }
    if (audio) args.push('-map', '1:a', '-c:a', 'libopus', '-ar', '48000', '-ac', '2', '-b:a', '32k', '-f', 'rtp', `rtp://127.0.0.1:${audio.port}?rtcpport=${audio.rtcpPort}&pkt_size=1200`);
    return args;
}

/** A loopback UDP socket on a port of the system's choosing, with its +1-free RTCP partner (RTCP is dropped here). */
async function bindPair(onMessage) {
    const open = () => new Promise((resolve, reject) => {
        const s = dgram.createSocket('udp4');
        s.once('error', reject);
        s.bind(0, '127.0.0.1', () => { s.removeListener('error', reject); s.on('error', () => {}); resolve(s); });
    });
    const rtp = await open();
    const rtcp = await open();
    if (onMessage) rtp.on('message', onMessage);
    rtcp.on('message', () => {});
    return { rtp, rtcp, port: rtp.address().port, rtcpPort: rtcp.address().port };
}

function closePair(p) { for (const s of [p && p.rtp, p && p.rtcp]) { try { if (s) s.close(); } catch { /* closed */ } } }

/**
 * createRtpHold({ sessionId, look, config, log, spawnImpl, askKeyframe, onSource }) → { open, describe, remove, lost, back, state, close,
 * outputs, sourceQuietMs }
 * look(): the stream's { background, text }. askKeyframe(): ask the source for a key frame (the outputs' consumers).
 * onSource(): after lost(), the source's pictures are out again: an output is back on the source at its key frame (an
 * output with no video: its sound). The worker ends the hold then, not at the source's first packet, as the RTMP hold does
 * (workers/rtmp-ingest.js): the streamer's hold time runs once, from the loss until the source is seen again.
 */
function createRtpHold({ sessionId, look = () => ({}), config, log = console, spawnImpl = spawn, askKeyframe = () => {}, onSource = () => {}, now = Date.now }) {
    const legs = new Map();   // egress handle → { video, audio }: { pair, target, pt, clock, codec, ssrc, seg, last }
    let held = false;
    let waiting = false;      // lost() and no output back on the source yet: onSource() is still to come
    let sourceAt = 0;         // when the source's last packet came, to any output
    let closed = false;
    let card = null;          // { proc, video, audio } while the card runs
    let size = null;          // the source's picture size, from its key frames
    let asked = 0;

    /** One packet from `from` ('source' | 'card') for one output's kind: renumbered and sent on, or dropped. */
    function forward(k, from, b, rinfo) {
        const r = rtpInfo(b);
        if (!r || closed || k.pt === null) return;
        if (from === 'source' && k.from && rinfo && rinfo.port !== k.from) return;   // only this output's own consumer
        if (from === 'source' && r.pt !== k.pt) return;   // RTX and anything else the output was not told of
        // The source's first packet while held is its comeback: switching now, not at the worker's next look, keeps the
        // key frame it very likely starts with. The hold ends when an output shows it (below).
        if (from === 'source') { sourceAt = now(); if (held) back(); }
        const video = k.kind === 'video';
        if (from === 'source' && video && /vp8/i.test(k.codec)) { const s = vp8Size(b, r); if (s) size = s; }
        if (!k.seg || k.seg.from !== from || k.seg.ssrc !== r.ssrc) {
            if (from !== (held ? 'card' : 'source')) return;
            if (video && !isKeyframe(k.codec, b, r)) {
                if (from === 'source' && now() - asked >= KEYFRAME_ASK_MS) { asked = now(); askKeyframe(); }
                return;
            }
            const gap = k.last ? Math.max(1, now() - k.last.at) : 0;
            k.seg = { from, ssrc: r.ssrc, lastSeq: r.seq, lastAt: 0, inTs: r.ts,
                outSeq: k.last ? (k.last.seq + 1) & 0xffff : r.seq, outTs: k.last ? (k.last.ts + Math.round(gap * k.clock / 1000)) >>> 0 : r.ts };
            if (video && k.last) log.log(`[hold] ${sessionId}: an output is on the ${from === 'card' ? 'card' : 'source again'}`);
        }
        const d = segmentIndex(k.seg, r.seq);
        if (d < 0) return;   // from before the switch
        const out = Buffer.from(b);
        const seq = (k.seg.outSeq + d) & 0xffff;
        const ts = (k.seg.outTs + (r.ts - k.seg.inTs)) >>> 0;
        out[1] = (b[1] & 0x80) | k.pt;
        out.writeUInt16BE(seq, 2);
        out.writeUInt32BE(ts, 4);
        out.writeUInt32BE(k.ssrc, 8);
        if (!k.last || ((seq - k.last.seq) & 0xffff) < 0x8000) k.last = { seq, ts, at: now() };
        k.pair.rtp.send(out, k.target, '127.0.0.1');
        if (from === 'source' && waiting && k.picture) { waiting = false; onSource(); }
    }

    /** An output's kinds: the ports its consumers send to (→ { video: { port, rtcpPort } | null, audio }). */
    async function open(handle, targets) {
        const leg = {};
        const answer = {};
        for (const kind of KINDS) {
            if (!targets[kind]) { answer[kind] = null; continue; }
            const k = { kind, target: targets[kind], pt: null, clock: kind === 'video' ? 90000 : 48000, codec: '', ssrc: crypto.randomBytes(4).readUInt32BE(0), seg: null, last: null };
            k.pair = await bindPair((b, rinfo) => forward(k, 'source', b, rinfo));
            leg[kind] = k;
            answer[kind] = { port: k.pair.port, rtcpPort: k.pair.rtcpPort };
        }
        if (closed) { for (const k of Object.values(leg)) closePair(k.pair); throw new Error('the session ended'); }
        for (const k of Object.values(leg)) k.picture = k.kind === 'video' || !leg.video;   // what shows the source is back
        legs.set(handle, leg);
        return answer;
    }

    /** What an output's consumer of `kind` sends (its payload type, clock and codec; its SSRC the first time). */
    function describe(handle, kind, c) {
        const k = legs.get(handle) && legs.get(handle)[kind];
        if (!k || !c) return;
        k.pt = c.payloadType;
        k.clock = c.clockRate || k.clock;
        k.codec = String(c.mimeType || '');
        k.from = c.localPort || null;   // the consumer's own port: a new consumer (a comeback) replaces the old one
        if (!k.described && c.ssrc) k.ssrc = c.ssrc >>> 0;
        k.described = true;
        if (held && !card) startCard().catch((err) => log.error(`[hold] ${sessionId}: card failed: ${err.message}`));   // the first output joins while the source is away
    }

    function remove(handle) {
        const leg = legs.get(handle);
        legs.delete(handle);
        for (const k of Object.values(leg || {})) closePair(k.pair);
    }

    /** The codecs the outputs decode (the first output's; every output of a session consumes the same producers). */
    function codecs() {
        const out = {};
        for (const leg of legs.values()) for (const kind of KINDS) if (leg[kind] && leg[kind].pt !== null && !out[kind]) out[kind] = leg[kind].codec;
        return out;
    }

    async function startCard() {
        const want = codecs();
        if (!want.video && !want.audio) return;   // nobody to send it to yet: the first output to join starts it
        const c = { proc: null };
        card = c;
        for (const kind of KINDS) if (want[kind]) c[kind] = await bindPair((b) => { if (card === c) for (const leg of legs.values()) if (leg[kind]) forward(leg[kind], 'card', b); });
        if (card !== c || !held || closed) { for (const kind of KINDS) closePair(c[kind]); if (card === c) card = null; return; }
        const args = rtpCardArgs({ video: c.video && { codec: want.video, port: c.video.port, rtcpPort: c.video.rtcpPort }, audio: c.audio, size: size || {}, look: look() });
        c.proc = spawnImpl(config.outputs.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        c.proc.stderr.on('data', () => {});
        c.proc.on('error', (err) => log.error(`[hold] ${sessionId}: card failed: ${err.message}`));
        c.proc.on('close', () => {
            if (card !== c) return;   // stopped here
            card = null;
            for (const kind of KINDS) closePair(c[kind]);
            if (!held || closed) return;
            log.warn(`[hold] ${sessionId}: the card stopped by itself; starting it again`);
            const t = setTimeout(() => { if (held && !closed && !card) startCard().catch(() => {}); }, 1000);
            t.unref?.();
        });
    }

    function stopCard() {
        const c = card;
        card = null;
        if (!c) return;
        if (c.proc) { try { c.proc.kill('SIGKILL'); } catch { /* gone */ } }
        for (const kind of KINDS) closePair(c[kind]);
    }

    /** The source stopped: every output gets the card from its next key frame. */
    function lost() {
        if (held || closed) return;
        held = true;
        waiting = true;
        log.log(`[hold] ${sessionId}: source stopped; the card is on`);
        if (card) return;   // still on for an output that had not switched back yet
        startCard().catch((err) => log.error(`[hold] ${sessionId}: card failed: ${err.message}`));
    }

    /** The source is back: each output switches at its next key frame, and the card stops once all have. */
    function back() {
        if (!held || closed) return;
        held = false;
        asked = now();
        askKeyframe();
        log.log(`[hold] ${sessionId}: source is back`);
        const wait = setInterval(() => {
            const onCard = [...legs.values()].some((leg) => leg.video && leg.video.seg && leg.video.seg.from === 'card');
            if (held || closed || !onCard || now() - asked > 10000) { clearInterval(wait); if (!held) stopCard(); }
        }, 100);
        wait.unref?.();
    }

    function close() {
        closed = true;
        stopCard();
        for (const h of [...legs.keys()]) remove(h);
    }

    return { open, describe, remove, lost, back, close, state: () => (closed ? 'closed' : held ? 'card' : 'source'), outputs: () => legs.size,
        sourceQuietMs: () => (sourceAt ? now() - sourceAt : Infinity) };
}

module.exports = { createRtpHold, rtpInfo, isKeyframe, vp8Size, rtpCardArgs, segmentIndex };
