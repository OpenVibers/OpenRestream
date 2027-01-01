'use strict';
/**
 * Where Live's one feed may come from when it is not plain RTP: Live's own loopback copy of a stream that came in by
 * RTMP (its HTTP-FLV) or JSMPEG (its MPEG-TS tap), named in OPENRE_LIVE_FEED_SOURCES as host:port (off while empty).
 * Only loopback addresses are kept from that list, and a url is taken only on one of them; nobody's typed address is
 * ever read. The url carries Live's stream key in its path: it is kept in the WebRTC worker's memory only, never in
 * the store, a log, an event or an ffmpeg command line.
 */
const net = require('net');

// The kind Live names → the protocol the session is recorded with (how the stream reached Live).
const KINDS = Object.freeze({ flv: 'rtmp', mpegts: 'jsmpeg' });

function isLoopback(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '');
    return (net.isIPv4(h) && h.startsWith('127.')) || h === '::1';
}

/** OPENRE_LIVE_FEED_SOURCES → ['127.0.0.1:9935', '[::1]:9936']; an entry that is not a loopback address:port is dropped. */
function parseSources(value) {
    const out = [];
    for (const entry of String(value || '').split(',').map((s) => s.trim()).filter(Boolean)) {
        let u;
        try { u = new URL(`http://${entry}/`); } catch { continue; }
        if (u.port && isLoopback(u.hostname) && u.host === entry.toLowerCase() && !out.includes(u.host)) out.push(u.host);
    }
    return out;
}

/**
 * checkSource({ kind, url }, allowed) → { ok: true, kind, url, protocol } | { ok: false, off?, error }.
 * http only, no user, query or fragment, on an allowed host:port, a plain path.
 */
function checkSource(source, allowed) {
    if (!Array.isArray(allowed) || !allowed.length) return { ok: false, off: true, error: 'no feed source is named here (OPENRE_LIVE_FEED_SOURCES)' };
    if (!source || typeof source !== 'object' || !KINDS[source.kind] || typeof source.url !== 'string' || source.url.length > 300) {
        return { ok: false, error: "source: { kind: 'flv' | 'mpegts', url }" };
    }
    let u;
    try { u = new URL(source.url); } catch { return { ok: false, error: 'source.url is not an address' }; }
    if (u.protocol !== 'http:' || u.username || u.password || /[?#]/.test(u.href) || !/^\/[A-Za-z0-9._~/-]{1,200}$/.test(u.pathname)) {
        return { ok: false, error: 'source.url: a plain http address' };
    }
    if (!allowed.includes(u.host) || !isLoopback(u.hostname)) return { ok: false, error: 'source.url is not one of Live\'s named sources' };
    return { ok: true, kind: source.kind, url: u.href, protocol: KINDS[source.kind] };
}

module.exports = { parseSources, checkSource, isLoopback, KINDS };
