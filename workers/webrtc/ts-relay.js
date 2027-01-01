'use strict';
/**
 * Live's MPEG-TS tap of a JSMPEG stream, read once by the worker that holds Live's feed and handed on to every reader
 * (the restream outputs) in whole 188-byte packets, so a reader that joins later starts on a packet. Never through a
 * redirect: anything but a 200 is no source. createTsRelay({ url }) -> { attach, subscribe, close, lastSourceAt, reading }
 */
const http = require('http');

const PACKET = 188;
const SYNC = 0x47;
const MAX_QUEUED = 8 * 1024 * 1024; // a reader this far behind is cut off rather than held in memory

function createTsRelay({ url, now = Date.now }) {
    const subs = new Set();
    let req = null;
    let open = false;
    let closed = false;
    let rest = Buffer.alloc(0);
    let sourceAt = 0;

    function onData(chunk) {
        const all = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        const at = all.indexOf(SYNC);
        if (at < 0) { rest = Buffer.alloc(0); return; }
        const buf = all.subarray(at);
        const n = buf.length - (buf.length % PACKET);
        rest = Buffer.from(buf.subarray(n));
        if (!n) return;
        sourceAt = now();
        const out = buf.subarray(0, n);
        for (const res of subs) {
            if (res.writableLength > MAX_QUEUED) { res.destroy(); subs.delete(res); } else res.write(out);
        }
    }

    /** Read the tap (again after it ended). */
    function attach() {
        if (closed) return;
        if (req) req.destroy();
        rest = Buffer.alloc(0);
        open = true;
        const r = http.get(url, { agent: false }, (res) => {   // its own connection: a stream, never a pooled socket
            if (res.statusCode !== 200) { res.resume(); if (req === r) open = false; return; }
            res.on('data', (c) => { if (req === r) onData(c); });
            res.on('close', () => { if (req === r) open = false; });   // ended, or cut off (no 'end' then)
        });
        r.on('error', () => { if (req === r) open = false; });
        req = r;
    }

    function subscribe(res) {
        if (closed) { res.end(); return; }
        subs.add(res);
        res.on('close', () => subs.delete(res));
    }

    function close() {
        closed = true;
        open = false;
        if (req) req.destroy();
        for (const res of subs) res.end();
        subs.clear();
    }

    return { attach, subscribe, close, lastSourceAt: () => sourceAt, reading: () => open, readers: () => subs.size };
}

module.exports = { createTsRelay };
