'use strict';
/**
 * Captions to YouTube by HTTP POST (docs/captions.md): the broadcast's "Captions ingestion URL" (liveStream
 * contentDetails.closedCaptionsIngestionUrl, shown in Studio when closed captions are "POST captions to URL").
 *
 *   const yt = createYouTubeCaptions({ url })   url: the ingestion URL, a secret (it is the stream's caption key)
 *   await yt.say({ at, text }) -> { sent, status?, why? }
 *
 * One POST a line, as YouTube's caption software does: `?seq=` counting up from 1, text/plain, each cue of the line
 * (wrapped as for 608: 32 characters, two rows, rows joined by <br>) on its own "YYYY-MM-DDTHH:MM:SS.mmm" line in UTC,
 * the next cue after the first has been read. YouTube takes a time within 60 s of its own; an older line is left out.
 * Only to upload.youtube.com, through openvibe-shared/egress (the socket goes to the address that was checked, no
 * redirect followed); an answer is not waited for longer than 5 s. A failure is an answer, never a throw.
 */
const dns = require('dns');
const http = require('http');
const https = require('https');
const { createSafeLookup, isPublicAddress } = require('openvibe-shared/egress');
const cea = require('./cea608');
const { UA } = require('../own-server');

const HOSTS = ['upload.youtube.com'];
const WINDOW_MS = 60000;
const TIMEOUT_MS = 5000;

const stamp = (ms) => new Date(ms).toISOString().slice(0, -1);

/** The POST's body for one line said at `at` (ms). */
function bodyOf(at, text) {
    let t = at;
    return cea.wrap(String(text || '').replace(/\s+/g, ' ').trim()).map((rows) => {
        const s = `${stamp(t)}\n${rows.join('<br>')}\n`;
        t += cea.readMs(rows);
        return s;
    }).join('');
}

/** The ingestion URL when it is YouTube's (http or https, as Studio gives it), else null. */
function ingestionUrl(raw, hosts = HOSTS) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || !hosts.includes(u.hostname.toLowerCase())) return null;
    return u;
}

function createYouTubeCaptions({ url, hosts = HOSTS, lookup = dns.lookup, isAllowed = isPublicAddress, now = () => Date.now(), timeoutMs = TIMEOUT_MS } = {}) {
    const base = ingestionUrl(url, hosts);
    let seq = 0;
    function post(body) {
        const u = new URL(base.href);
        u.searchParams.set('seq', String(++seq));
        return new Promise((resolve) => {
            const req = (u.protocol === 'https:' ? https : http).request(u, {
                method: 'POST', agent: false, timeout: timeoutMs, lookup: createSafeLookup({ lookup, isAllowed }),
                headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'User-Agent': UA },
            }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300 ? { sent: true, status: res.statusCode } : { sent: false, status: res.statusCode, why: 'refused' }));
            });
            req.on('timeout', () => req.destroy(new Error('no answer in time')));
            req.on('error', (err) => resolve({ sent: false, why: err.code === 'EGRESS_DENIED' ? 'address not allowed' : 'no answer' }));
            req.end(body);
        });
    }
    async function say({ at, text } = {}) {
        if (!base) return { sent: false, why: 'not a YouTube captions address' };
        const ms = at === undefined ? now() : +new Date(at);
        if (!Number.isFinite(ms) || now() - ms > WINDOW_MS) return { sent: false, why: 'too late' };
        const body = bodyOf(Math.min(ms, now()), text);
        return body ? post(body) : { sent: false, why: 'empty' };
    }
    return { say, get ok() { return Boolean(base); } };
}

module.exports = { createYouTubeCaptions, bodyOf, ingestionUrl };
