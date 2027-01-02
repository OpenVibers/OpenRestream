'use strict';
/**
 * The RTMP door's push (server/rtmp-door.js, docs/rtmp-door.md): in the ingest worker that holds OBS's connection, one
 * push a stream to Live's RTMP server on this machine, as it is (ffmpeg -c copy, no encode).
 *
 * It reads the publisher's loopback FLV and keeps what a new connection needs: the metadata, the AVC/HEVC/AAC headers
 * and the frames since the last key frame (at most bufferMs and bufferBytes; over either, none until the next key
 * frame). When Live's server goes (Live restarts) OBS stays connected: every retryMs it tries again, and starts again
 * with the headers and the kept frames from the key frame, timestamps going on, never back.
 * OBS gone: the push ends at once (ffmpeg's own end, as a real end looks to Live). Live away longer than hold_s: onGiveUp.
 * The push address may carry Live's key: it is never logged; ffmpeg's messages are not kept.
 */
const http = require('http');
const { spawn } = require('child_process');
const { flvParser, flvTag } = require('./hold-relay');

const VIDEO = 9;
const AUDIO = 8;
const SCRIPT = 18;
const FLV_HEAD = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]);
// AVC (7) and HEVC (12) sequence headers and key frames; AAC (10) headers.
const isVideoHeader = (t) => t.type === VIDEO && [7, 12].includes(t.data[0] & 0x0f) && t.data[1] === 0;
const isAudioHeader = (t) => t.type === AUDIO && (t.data[0] >> 4) === 10 && t.data[1] === 0;
const isKeyframe = (t) => t.type === VIDEO && (t.data[0] >> 4) === 1 && !isVideoHeader(t);
const isEnd = (t) => t.type === VIDEO && t.data[1] === 2;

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

function createDoorPush({ rawUrl, liveUrl, holdS, config, log = console, spawnImpl = spawn, now = Date.now, onGiveUp = () => {} }) {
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
    let req = null;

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

    function onTag(t) {
        if (ended || isEnd(t)) return;
        if (t.type === SCRIPT) { heads.meta = t; return; }
        if (isVideoHeader(t) || isAudioHeader(t)) {
            heads[t.type === VIDEO ? 'video' : 'audio'] = t;
            if (proc && started) send(t);
            return;
        }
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
        const held = setTimeout(() => { if (proc === p) awaySince = null; }, 5000);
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
            timer = setTimeout(connect, c.retryMs);
        });
        const frames = gop.frames();
        if (frames.length) { begin(frames[0]); for (const t of frames) send(t); }
    }

    function end() {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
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
        connect();
    }

    const stats = () => ({ pushing: Boolean(proc && started), reconnects, buffered_ms: gop.ms(), buffered_bytes: gop.bytes(), away: Boolean(awaySince) });
    return { start, end, stats };
}

module.exports = { createDoorPush, createGop, ffmpegArgs };
