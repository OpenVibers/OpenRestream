'use strict';
/**
 * Captions in the copied video (docs/captions.md): an FLV stream in, the same FLV out, each H.264 picture carrying one
 * CEA-608 pair in an SEI (ITU-T T.35, ATSC A/53 "GA94" cc_data) put before its first slice. Nothing is decoded or
 * encoded: tags keep their order, timestamps and pictures; a tag only grows by its SEI and its sizes say so.
 *
 *   const c = createCaptionsFlv({ log })   c.stream is a Transform (FLV → FLV)
 *   c.say({ at, text })                    wraps the line (server/captions/cea608.js) and puts its cues on the tape
 *
 * Pairs go by the picture's place in presentation order (pts = dts + composition time, in frames from the last key
 * frame), so pictures that come out of order (B-frames) still show the letters in order. A cue is shown long enough to
 * read; a line that would wait more than LATE_MS behind the others, or older than OLD_MS, is left out. Late or missing
 * lines only mean a picture carries the null pair. Anything this step does not understand (not H.264, enhanced RTMP, a
 * broken tag) goes on unchanged, and a fault here turns the step into a plain pass-through: it never stops the output.
 */
const { Transform } = require('stream');
const cea = require('../../server/captions/cea608');

const MARGIN = 8;          // frames ahead of the newest picture a cue starts, room for pictures out of order
const LATE_MS = 10000;
const OLD_MS = 30000;

/** The SEI NAL unit (type 6) with one cc_data pair, emulation-prevented. */
function seiNal([hi, lo]) {
    const payload = [0xb5, 0x00, 0x31, 0x47, 0x41, 0x39, 0x34, 0x03, 0x40 | 1, 0xff, 0xfc, hi, lo, 0xff];
    const rbsp = [0x04, payload.length, ...payload, 0x80];
    const out = [0x06];
    let zeros = 0;
    for (const b of rbsp) {
        if (zeros >= 2 && b <= 3) { out.push(3); zeros = 0; }
        out.push(b);
        zeros = b === 0 ? zeros + 1 : 0;
    }
    return Buffer.from(out);
}

function createCaptionsFlv({ log = console, now = () => Date.now() } = {}) {
    const tape = new Map();     // frame slot → pair
    let lengthSize = 4;
    let frameMs = null, lastDts = null;
    let key = null;             // { pts, slot } of the last key frame
    let newest = -1;            // the highest slot a picture has had
    let end = 0;                // the first slot free for the next cue's loading
    let shownUntil = 0, clearAt = null;
    let buf = Buffer.alloc(0), headerDone = false, broken = false;

    function put(slot, pairs) { pairs.forEach((p, i) => tape.set(slot + i, p)); return slot + pairs.length; }

    function say({ at, text } = {}) {
        try {
            if (broken || !cea.fits(text) || (Number.isFinite(+new Date(at)) && now() - new Date(at) > OLD_MS)) return false;
            const ms = frameMs || 1000 / 30;
            const from = Math.max(end, newest + MARGIN);
            if ((from - newest) * ms > LATE_MS) return false;
            let slot = from;
            for (const rows of cea.wrap(cea.clean(text))) {
                const load = cea.cuePairs(rows);
                const show = Math.max(slot + load.length - 2, shownUntil);
                if (clearAt !== null && clearAt >= newest) { tape.delete(clearAt); tape.delete(clearAt + 1); }
                put(slot, load.slice(0, -2));
                end = put(show, load.slice(-2));
                shownUntil = end + Math.ceil(cea.readMs(rows) / ms);
                clearAt = shownUntil;
                put(clearAt, cea.CLEAR);
                slot = end;
            }
            return true;
        } catch (err) { log.warn(`[captions] a line was left out: ${err.message}`); return false; }
    }

    /** The video tag's data with an SEI added, or null to leave it as it is. */
    function withCaption(data, dts) {
        const first = data[0];
        if (first & 0x80 || (first & 0x0f) !== 7 || data.length < 5) return null;
        if (data[1] === 0) { if (data.length > 9) lengthSize = (data[9] & 3) + 1; return null; }
        if (data[1] !== 1) return null;
        const cts = data.readIntBE(2, 3);
        if (lastDts !== null && dts > lastDts) frameMs = frameMs ? frameMs * 0.9 + (dts - lastDts) * 0.1 : dts - lastDts;
        lastDts = dts;
        const pts = dts + cts, ms = frameMs || 1000 / 30;
        let slot = key ? key.slot + Math.round((pts - key.pts) / ms) : 0;
        if ((first >> 4) === 1 || !key) {
            // Time that jumped (a new source's timestamps, back to 0 or far ahead) counts on from the newest picture.
            if (key && (slot < newest - 4 * MARGIN || slot > newest + LATE_MS / ms)) slot = newest + 1;
            key = { pts, slot };
        }
        newest = Math.max(newest, slot);
        const p = tape.get(slot) || cea.NULL_PAIR;
        tape.delete(slot);
        for (const s of tape.keys()) if (s < newest - 4 * MARGIN) tape.delete(s);
        // Before the first slice (NAL types 1…5), after the access unit delimiter and parameter sets.
        let at = 5;
        while (at + lengthSize <= data.length) {
            const n = data.readUIntBE(at, lengthSize);
            if (n === 0 || at + lengthSize + n > data.length) return null;
            const type = data[at + lengthSize] & 0x1f;
            if (type >= 1 && type <= 5) break;
            at += lengthSize + n;
        }
        if (at + lengthSize > data.length) return null;
        const sei = seiNal(p);
        const len = Buffer.alloc(lengthSize);
        len.writeUIntBE(sei.length, 0, lengthSize);
        return Buffer.concat([data.subarray(0, at), len, sei, data.subarray(at)]);
    }

    function stop(err) { broken = true; tape.clear(); log.warn(`[captions] the video goes on without captions: ${err.message}`); }

    function tags(push) {
        if (!headerDone) {
            if (buf.length < 13) return;
            const size = buf.readUInt32BE(5);
            if (buf.toString('latin1', 0, 3) !== 'FLV' || buf.length < size + 4) { if (buf.toString('latin1', 0, 3) !== 'FLV') throw new Error('not FLV'); return; }
            push(buf.subarray(0, size + 4));
            buf = buf.subarray(size + 4);
            headerDone = true;
        }
        while (buf.length >= 11) {
            const size = buf.readUIntBE(1, 3);
            if (buf.length < 11 + size + 4) return;
            const tag = buf.subarray(0, 11 + size + 4);
            buf = buf.subarray(11 + size + 4);
            let data = null;
            try {
                if ((tag[0] & 0x1f) === 9) data = withCaption(tag.subarray(11, 11 + size), (tag[7] << 24 | tag.readUIntBE(4, 3)) >>> 0);
            } catch (err) { stop(err); }
            if (!data) { push(tag); if (broken) { push(buf); buf = Buffer.alloc(0); return; } continue; }
            const out = Buffer.alloc(11 + data.length + 4);
            tag.copy(out, 0, 0, 11);
            out.writeUIntBE(data.length, 1, 3);
            data.copy(out, 11);
            out.writeUInt32BE(11 + data.length, 11 + data.length);
            push(out);
        }
    }

    const stream = new Transform({
        transform(chunk, _enc, done) {
            if (broken) return done(null, chunk);
            buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
            const out = [];
            try { tags((b) => out.push(b)); } catch (err) { stop(err); out.push(buf); buf = Buffer.alloc(0); }
            for (const b of out) this.push(b);
            done();
        },
        flush(done) { done(null, buf.length ? buf : undefined); },
    });
    return { stream, say, get broken() { return broken; } };
}

module.exports = { createCaptionsFlv, seiNal };
