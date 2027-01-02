'use strict';
/**
 * Anything in, HLS (OPENRE_SOURCES, off by default; workers/pull-sessions.js). ffmpeg never fetches anything: we fetch
 * the playlist and each segment ourselves and give ffmpeg the segments one after the other on its stdin, one MPEG-TS.
 * - Every address is reached under the egress rule (server/sources.js ruleOf: public only, never this server): the one
 *   typed, the media playlist a master playlist names, every segment, and every redirect (at most REDIRECTS, each
 *   checked again). Only http and https; numbers are checked here, a name by the socket's own lookup.
 * - A login in the typed address goes (Basic) only to that same origin, never to another host a playlist names; a
 *   login written into a named address is dropped.
 * - A master playlist leads to one media playlist (the best at most MAX_BANDWIDTH), never to a further list. Only
 *   MPEG-TS segments: encrypted (EXT-X-KEY) or MP4 (EXT-X-MAP) segments are said in words and not read.
 * - Bounded: a playlist at most playlistMax bytes and entriesMax entries, a segment at most segmentMax bytes, each
 *   request within its deadline. At most two segments wait for ffmpeg here: the next is fetched only once ffmpeg has
 *   taken the one before, so a server that sends faster than ffmpeg reads fills nothing here. A live playlist starts near its live edge,
 *   is read again each target duration, skips ahead when we fall behind, and ends the pull when it gains nothing for
 *   three target durations (at least timeoutMs). A finished playlist (EXT-X-ENDLIST) is played to its end.
 * The TS's own table says the codecs (workers/pull-relay.js tsReader); its first picture must come within timeoutMs.
 *
 *   openHls(url, { rule, timeoutMs, limits }) -> { video, audio (null: no sound), first, out, close(), done }
 *   parsePlaylist(text, entriesMax) -> { master, variants, segments, target, ended } | { error }
 */
const http = require('http');
const https = require('https');
const net = require('net');
const { PassThrough } = require('stream');
const { isInternalName } = require('openvibe-shared/egress');
const { tsReader } = require('./pull-relay');
const { UA } = require('../server/own-server');

const fail = (message) => Object.assign(new Error(message), { code: 'OPENRE_SOURCE' });
const REDIRECTS = 3;
const MAX_BANDWIDTH = 8e6; // the best variant at most 8 Mb/s, else the smallest
const FIRST_MAX = 8 * 1024 * 1024;
const LIMITS = Object.freeze({ playlistMax: 256 * 1024, entriesMax: 2000, segmentMax: 16 * 1024 * 1024, liveStart: 3, liveQueue: 10 });
const sizeOf = (n) => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MB` : `${Math.round(n / 1024)} KB`);
const UNREADABLE = 'The playlist names an address that cannot be read.';

/** An address a playlist named (or a redirect gave), checked before anything reaches it. */
function checked(href, base, rule) {
    let u;
    try { u = new URL(href, base); } catch { throw fail(UNREADABLE); }
    if (!['http:', 'https:'].includes(u.protocol)) throw fail('The playlist names an address that is not http or https.');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const denied = !host || (!net.isIP(host) && isInternalName(host)) ? Object.assign(new Error('not public'), { code: 'EGRESS_DENIED' })
        : net.isIP(host) ? rule.refusal(host) : null;
    if (denied) throw denied;
    return u;
}

/** One GET → { body, url (where it came from at last, after redirects) }; rejects in words, never naming the address. */
function get(href, { rule, login, max, deadlineMs, onReq }) {
    return new Promise((resolve, reject) => {
        let done = false;
        let req = null;
        const stop = (err) => { if (done) return; done = true; clearTimeout(timer); if (req) req.destroy(); reject(err); };
        const timer = setTimeout(() => stop(fail(`The address did not answer within ${Math.round(deadlineMs / 1000)} s.`)), deadlineMs);
        const one = (u, hops) => {
            const bare = new URL(u.href);
            bare.username = '';
            bare.password = '';
            const auth = login && bare.origin === login.origin ? { Authorization: login.header } : {};
            req = (bare.protocol === 'https:' ? https : http).get(bare, { agent: false, lookup: rule.lookup, ...(bare.protocol === 'https:' ? rule.tls : {}),
                headers: { 'User-Agent': UA, ...auth } }, (res) => {
                res.on('error', () => {});
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    if (hops >= REDIRECTS) return stop(fail(`The address moved more than ${REDIRECTS} times.`));
                    let next;
                    try { next = checked(res.headers.location, bare, rule); } catch (err) { return stop(err); }
                    return one(next, hops + 1);
                }
                if (res.statusCode !== 200) { res.resume(); return stop(fail(`The address answered HTTP ${res.statusCode}.`)); }
                const tooBig = () => stop(fail(`A part of the stream is bigger than the ${sizeOf(max)} OpenRestream reads.`));
                if (Number(res.headers['content-length']) > max) return tooBig();
                const chunks = [];
                let size = 0;
                res.on('data', (c) => { size += c.length; if (size > max) return tooBig(); chunks.push(c); });
                res.on('end', () => { if (done) return; done = true; clearTimeout(timer); resolve({ body: Buffer.concat(chunks), url: bare }); });
                res.on('close', () => { if (!res.complete) stop(fail('The address stopped in the middle of an answer.')); });
            });
            onReq(req);
            req.on('error', stop);
        };
        try { one(checked(href, undefined, rule), 0); } catch (err) { stop(err); }
    });
}

/** The parts of a playlist OpenRestream reads: its variants (a master playlist) or its segments, in order. */
function parsePlaylist(text, entriesMax = LIMITS.entriesMax) {
    if (!/^\uFEFF?#EXTM3U/.test(text)) return { error: 'The address does not send an HLS playlist.' };
    const out = { master: false, variants: [], segments: [], target: 6, sequence: 0, ended: false };
    let inf = null;
    for (const raw of text.split(/\r?\n/)) {
        const l = raw.trim();
        if (!l) continue;
        if (l.startsWith('#EXT-X-STREAM-INF:')) { out.master = true; inf = { bandwidth: Number((/(?:^|[:,])BANDWIDTH=(\d+)/.exec(l) || [])[1]) || 0 }; }
        else if (l.startsWith('#EXT-X-TARGETDURATION:')) out.target = Math.min(Math.max(Number(l.slice(22)) || 6, 1), 30);
        else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) out.sequence = Math.max(0, Math.floor(Number(l.slice(22)) || 0));
        else if (l.startsWith('#EXT-X-ENDLIST')) out.ended = true;
        else if (l.startsWith('#EXT-X-KEY:') && !/METHOD=NONE(,|$)/.test(l)) return { error: 'The playlist is encrypted, and OpenRestream cannot read it.' };
        else if (l.startsWith('#EXT-X-MAP:')) return { error: 'The playlist\'s parts are MP4; OpenRestream reads HLS made of MPEG-TS parts only.' };
        else if (l.startsWith('#')) continue;
        else if (inf) { out.variants.push({ ...inf, uri: l }); inf = null; } else out.segments.push(l);
        if (out.variants.length + out.segments.length > entriesMax) return { error: 'The playlist is longer than OpenRestream reads.' };
    }
    out.segments = out.segments.map((uri, i) => ({ seq: out.sequence + i, uri }));
    return out;
}

const pickVariant = (vs) => [...vs].sort((a, b) => b.bandwidth - a.bandwidth).find((v) => v.bandwidth <= MAX_BANDWIDTH) || [...vs].sort((a, b) => a.bandwidth - b.bandwidth)[0];

function openHls(url, { rule, timeoutMs, limits = {} }) {
    const L = { ...LIMITS, ...limits };
    const login = url.username || url.password
        ? { origin: url.origin, header: `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}` } : null;
    const out = new PassThrough({ highWaterMark: 256 * 1024 });
    let closed = false;
    let req = null;
    let timer = null;
    let nap = null; // { timer, wake } while the loop waits for the playlist to grow
    let resolveDone;
    const done = new Promise((ok) => { resolveDone = ok; });
    const fetch = (href, max, deadlineMs = timeoutMs) => get(href, { rule, login, max, deadlineMs, onReq: (r) => { req = r; } });
    const finish = (err) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        if (nap) { clearTimeout(nap.timer); nap.wake(); }
        if (req) req.destroy();
        resolveDone(err || null); // first, so the reason is known when ffmpeg sees the end
        out.end();
    };
    const close = () => { finish(null); out.destroy(); };
    const sleep = (ms) => new Promise((wake) => { nap = { timer: setTimeout(wake, ms), wake }; }).finally(() => { nap = null; });
    const drained = () => new Promise((ok) => { const f = () => { out.off('drain', f); out.off('close', f); ok(); }; out.on('drain', f); out.on('close', f); });
    const playlist = async (href) => {
        const r = await fetch(href, L.playlistMax);
        const p = parsePlaylist(r.body.toString('utf8'), L.entriesMax);
        if (p.error) throw fail(p.error);
        return { ...p, base: r.url };
    };

    return new Promise((resolve, reject) => {
        const first = [];
        let size = 0;
        let codecs = null;
        let said = false;
        const read = tsReader((t) => { codecs = t; });
        timer = setTimeout(() => { if (!said) finish(fail(`No picture came from the address within ${Math.round(timeoutMs / 1000)} s.`)); }, timeoutMs);
        const emit = async (body) => {
            if (said) { if (!out.write(body)) await drained(); return; }
            first.push(body);
            size += body.length;
            read(body);
            if (codecs) {
                if (!codecs.video) throw fail('The address sends no picture.');
                said = true;
                clearTimeout(timer);
                resolve({ video: codecs.video, audio: codecs.audio, first, out, close, done });
            } else if (size > FIRST_MAX) throw fail('No picture came in the first 8 MB.');
        };

        async function run() {
            let pl = await playlist(url.href);
            let media = url.href;
            if (pl.master) {
                if (!pl.variants.length) throw fail('The playlist names no stream.');
                media = checked(pickVariant(pl.variants).uri, pl.base, rule).href;
                pl = await playlist(media);
                if (pl.master) throw fail('The playlist leads to another list of playlists; OpenRestream follows only one.');
            }
            const queue = [];
            let last = -1;
            let grew = Date.now();
            let reloadAt = 0;
            const take = (p) => {
                if (p.segments.length && p.segments[p.segments.length - 1].seq < last) last = -1; // its numbers began again
                let fresh = p.segments.filter((s) => s.seq > last);
                if (last < 0 && !p.ended) fresh = fresh.slice(-L.liveStart); // live: start near the live edge
                for (const s of fresh) { queue.push(checked(s.uri, p.base, rule).href); last = s.seq; }
                if (!p.ended) queue.splice(0, Math.max(0, queue.length - L.liveQueue)); // behind: skip ahead
                if (fresh.length) grew = Date.now();
                reloadAt = Date.now() + p.target * (fresh.length ? 1000 : 500);
            };
            take(pl);
            while (!closed) {
                if (!queue.length) {
                    if (pl.ended) return fail('The playlist came to its end.');
                    const quiet = Math.max(3 * pl.target * 1000, timeoutMs);
                    if (Date.now() - grew > quiet) return fail(`The playlist gained nothing for ${Math.round(quiet / 1000)} s.`);
                    await sleep(Math.max(0, reloadAt - Date.now()));
                    if (closed) return null;
                    take(pl = await playlist(media));
                    continue;
                }
                const seg = await fetch(queue.shift(), L.segmentMax, Math.max(timeoutMs, 2 * pl.target * 1000));
                if (closed) return null;
                await emit(seg.body);
                if (!closed && !pl.ended && Date.now() >= reloadAt) take(pl = await playlist(media));
            }
            return null;
        }

        run().catch((err) => err).then((why) => {
            finish(why);
            if (!said) reject(why || fail('The address stopped before it sent a picture.'));
        });
        done.then((err) => { if (!said) reject(err || fail('The address stopped before it sent a picture.')); });
    });
}

module.exports = { openHls, parsePlaylist, LIMITS };
