'use strict';
/**
 * The RTMP door's push (server/rtmp-door.js, docs/rtmp-door.md): in the ingest worker that holds OBS's connection, one
 * push a stream to Live's RTMP server on this machine, as it is (ffmpeg -c copy, no encode).
 *
 * It reads the publisher's loopback FLV and keeps what a new connection needs: the metadata, the AVC/HEVC/AV1/AAC headers
 * and the frames since the last key frame (at most bufferMs and bufferBytes; over either, none until the next key
 * frame). When Live's server goes (Live restarts) OBS stays connected: it tries again (retryIn: a little apart for each
 * stream), and starts again with the headers and the kept frames from the key frame, timestamps going on, never back.
 * OBS gone: the push ends at once (ffmpeg's own end, as a real end looks to Live). Live away longer than hold_s: onGiveUp.
 * Video Live's server does not take (Live's answer names what it takes; AVC when it says nothing) or no picture in
 * noPictureMs: nothing is pushed, onRefused({ reason, video, words }) and OBS is closed.
 * The push address may carry Live's key: it is never logged; ffmpeg's messages are not kept.
 */
const http = require('http');
const { spawn } = require('child_process');
const { flvParser, flvTag } = require('./hold-relay');

const VIDEO = 9;
const AUDIO = 8;
const SCRIPT = 18;
const FLV_HEAD = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]);
// Video as node-media-server passes it on: AVC (codec id 7); OBS's enhanced RTMP HEVC and AV1 come as its own ids 12 and
// 13 (it takes off the FourCC; ffmpeg cannot read those), so the door puts the FourCC back (enhancedOf). Enhanced tags:
// data[0] & 0x80, the frame type in bits 4-6, the packet type in the low nibble (0 sequence start, 1 and 3 frames, 2 end).
const FOURCC = { hevc: 'hvc1', av1: 'av01' };
const LEGACY = { 7: 'avc', 12: 'hevc', 13: 'av1' };
const CODEC_OF_FOURCC = { avc1: 'avc', hvc1: 'hevc', av01: 'av1', vp09: 'vp9' };
const NAMES = { avc: 'H.264', hevc: 'HEVC (H.265)', av1: 'AV1', vp9: 'VP9' };
const ex = (t) => (t.data[0] & 0x80) !== 0;
const packetType = (t) => t.data[0] & 0x0f;
const isVideoHeader = (t) => t.type === VIDEO && (ex(t) ? packetType(t) === 0 : (t.data[0] & 0x0f) === 7 && t.data[1] === 0);
const isAudioHeader = (t) => t.type === AUDIO && (t.data[0] >> 4) === 10 && t.data[1] === 0;
const isKeyframe = (t) => t.type === VIDEO && (ex(t) ? ((t.data[0] >> 4) & 7) === 1 && [1, 3].includes(packetType(t)) : (t.data[0] >> 4) === 1 && !isVideoHeader(t));
const isEnd = (t) => t.type === VIDEO && (ex(t) ? packetType(t) === 2 : (t.data[0] & 0x0f) === 7 && t.data[1] === 2);

/** node-media-server's HEVC (12) and AV1 (13) tags as enhanced RTMP again, so ffmpeg reads them; others as they are. */
function enhancedOf(t) {
    const d = t.data;
    const codec = t.type === VIDEO && !ex(t) ? LEGACY[d[0] & 0x0f] : null;
    if (!FOURCC[codec] || d.length < 5) return t;
    const fourcc = Buffer.from(FOURCC[codec]);
    const frame = (d[0] >> 4) & 7;
    // A sequence start: [id, 0, 0 0 0, config]. Frames: HEVC [id, 1, composition time (3), data]; AV1 [id, 1, 0 0 0, data].
    if (d[1] === 0) return { ...t, data: Buffer.concat([Buffer.from([0x80 | (frame << 4)]), fourcc, d.subarray(5)]) };
    if (d[1] === 1) return { ...t, data: Buffer.concat([Buffer.from([0x80 | (frame << 4) | 1]), fourcc, d.subarray(codec === 'hevc' ? 2 : 5)]) };
    return { ...t, data: Buffer.concat([Buffer.from([0x80 | (frame << 4) | 2]), fourcc]) };
}

/** The video a tag names: its codec id or FourCC, or the metadata's videocodecid (a number, or a FourCC as a number). */
function videoOf(t) {
    if (t.type === VIDEO) return ex(t) ? CODEC_OF_FOURCC[t.data.subarray(1, 5).toString('latin1')] || 'other' : LEGACY[t.data[0] & 0x0f] || 'other';
    if (t.type !== SCRIPT) return null;
    const at = t.data.indexOf('videocodecid');
    if (at < 0 || t.data[at + 12] !== 0 || t.data.length < at + 21) return null;
    const n = t.data.readDoubleBE(at + 13);
    if (LEGACY[n]) return LEGACY[n];
    const b = Buffer.alloc(4);
    if (Number.isInteger(n) && n > 0xffffff && n <= 0xffffffff) b.writeUInt32BE(n);
    return CODEC_OF_FOURCC[b.toString('latin1')] || 'other';
}

/** What the streamer reads when Live's server cannot take their video (docs/rtmp-door.md, "Video Live cannot take"). */
function refusalWords(video) {
    if (!video) return 'No picture reached OpenVibe.Live. In OBS, check that a video source is on, and pick an H.264 encoder: Settings, Output, Video Encoder.';
    return `OpenVibe.Live cannot take ${NAMES[video] || 'this'} video yet. In OBS, pick an H.264 encoder: Settings, Output, Video Encoder (x264, or an H.264 one of your graphics card).`;
}

/** The frames since the last key frame, bounded: add(tag) → kept or not; frames() from the key frame. */
function createGop({ maxMs, maxBytes }) {
    let tags = [];
    let bytes = 0;
    return {
        add(t) {
            if (isKeyframe(t)) { tags = []; bytes = 0; } else if (!tags.length) return false;
            tags.push(t);
            bytes += t.data.length;
            if (bytes > maxBytes || t.ts - tags[0].ts > maxMs) { tags = []; bytes = 0; return false; }
            return true;
        },
        frames: () => tags,
        bytes: () => bytes,
        ms: () => (tags.length ? tags[tags.length - 1].ts - tags[0].ts : 0),
    };
}

function ffmpegArgs(liveUrl) {
    return ['-hide_banner', '-loglevel', 'quiet', '-probesize', '500000', '-analyzeduration', '500000', '-f', 'flv', '-i', 'pipe:0',
        '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-copyts', '-flush_packets', '1', '-rw_timeout', '5000000', '-f', 'flv', liveUrl];
}

function createDoorPush({ rawUrl, liveUrl, holdS, video: taken = ['avc'], config, log = console, spawnImpl = spawn, now = Date.now, random = Math.random, onGiveUp = () => {}, onRefused = () => {} }) {
    const c = config.rtmpDoor;
    const heads = { meta: null, video: null, audio: null };
    const gop = createGop({ maxMs: c.bufferMs, maxBytes: c.bufferBytes });
    let proc = null;
    let started = false; // this connection has had its headers and a key frame
    let offset = 0;
    const last = { [VIDEO]: -1, [AUDIO]: -1 };
    let ended = false;
    let timer = null;
    let awaySince = null;
    let reconnects = 0;
    let tries = 0; // failed pushes since Live was last there
    let req = null;
    let video = null; // what OBS sends: from its metadata or its first video tag
    let picture = false; // a key frame came
    let noPicture = null;

    function send(t) {
        let ts = t.ts + offset;
        if (ts < last[t.type]) ts = last[t.type];
        last[t.type] = ts;
        proc.stdin.write(flvTag(t.type, ts, t.data));
        // Live reads slower than OBS sends: this connection is dropped and started again, never grown without end.
        if (proc && proc.stdin.writableLength > c.bufferBytes) proc.kill('SIGKILL');
    }

    function begin(kf) {
        // Timestamps go on: the first frame of this connection is never before the last one of the one before.
        const before = Math.max(last[VIDEO], last[AUDIO]);
        if (before >= 0 && kf.ts + offset <= before) offset = before + 1 - kf.ts;
        started = true;
        proc.stdin.write(FLV_HEAD);
        for (const h of [heads.meta, heads.video, heads.audio]) if (h) proc.stdin.write(flvTag(h.type, kf.ts + offset, h.data));
    }

    /** Video Live's server cannot take (or none at all) is refused in words, never pushed to fail again and again. */
    function refuse(v) {
        if (ended) return;
        log.log(`[door] refused: ${v ? `${v} video, Live's server takes ${taken.join(', ')}` : 'no picture'}`);
        end();
        onRefused({ reason: v ? 'video_not_taken' : 'no_picture', video: v, words: refusalWords(v) });
    }

    function onTag(raw) {
        if (ended) return;
        const t = enhancedOf(raw);
        video ??= videoOf(t);
        if (video && !taken.includes(video)) return refuse(video);
        if (isEnd(t)) return;
        if (t.type === SCRIPT) { heads.meta = t; return; }
        if (isVideoHeader(t) || isAudioHeader(t)) {
            heads[t.type === VIDEO ? 'video' : 'audio'] = t;
            if (proc && started) send(t);
            return;
        }
        if (isKeyframe(t)) picture = true;
        gop.add(t);
        if (!proc) return;
        if (!started && isKeyframe(t)) begin(t);
        if (started) send(t);
    }

    function connect() {
        timer = null;
        if (ended || proc) return;
        if (awaySince && now() - awaySince > holdS * 1000) { log.warn('[door] Live\'s RTMP server stayed away; closing the encoder'); onGiveUp(); return; }
        push();
    }

    function push() {
        if (ended || proc) return;
        const p = spawnImpl(config.outputs.ffmpegPath, ffmpegArgs(liveUrl), { stdio: ['pipe', 'ignore', 'ignore'] });
        proc = p;
        started = false;
        // A push that holds for 5 s: Live is there. One that fails sooner is still the same absence.
        const held = setTimeout(() => { if (proc === p) { awaySince = null; tries = 0; } }, 5000);
        held.unref?.();
        p.stdin.on('error', () => {});
        p.on('error', () => {});
        p.on('exit', () => {
            clearTimeout(held);
            if (proc !== p) return;
            proc = null;
            if (ended) return;
            if (!awaySince) log.log('[door] Live\'s RTMP server went away; OBS stays, trying again');
            awaySince ??= now();
            reconnects++;
            timer = setTimeout(connect, retryIn(tries++));
        });
        const frames = gop.frames();
        if (frames.length) { begin(frames[0]); for (const t of frames) send(t); }
    }

    /**
     * The wait before the next push: retryMs, doubling to retryMaxMs while Live stays away (20 streams try about 20 times a
     * second at most), and a share of retrySpreadMs of this stream's own, so when Live is back they do not all reach it
     * in the same moment; each tries again within retryMaxMs + retrySpreadMs (1.25 s) of Live's return.
     */
    function retryIn(n) {
        return Math.min(c.retryMs * 2 ** Math.min(n, 10), Math.max(c.retryMs, c.retryMaxMs)) + Math.floor(random() * c.retrySpreadMs);
    }

    function end() {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        clearTimeout(noPicture);
        if (req) req.destroy();
        const p = proc;
        proc = null;
        if (p) {
            p.stdin.end();
            const kill = setTimeout(() => p.kill('SIGKILL'), 2000);
            kill.unref?.();
            p.on('exit', () => clearTimeout(kill));
        }
    }

    function start() {
        const parse = flvParser(onTag);
        req = http.get(rawUrl, (res) => {
            if (res.statusCode !== 200) { res.resume(); return end(); }
            res.on('data', parse);
            res.on('end', end);
            res.on('close', end);
        });
        req.on('error', end);
        noPicture = setTimeout(() => { if (!picture) refuse(null); }, c.noPictureMs);
        noPicture.unref?.();
        connect();
    }

    const stats = () => ({ video, picture: picture && !ended, pushing: Boolean(proc && started), reconnects, buffered_ms: gop.ms(), buffered_bytes: gop.bytes(), away: Boolean(awaySince) });
    return { start, end, stats };
}

module.exports = { createDoorPush, createGop, ffmpegArgs, enhancedOf, videoOf, refusalWords, isKeyframe, isVideoHeader, isEnd };
