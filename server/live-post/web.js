'use strict';
/**
 * A fetch for the person's own servers (a Mastodon server, a Bluesky PDS, whatever their handle names): every
 * connection through openvibe-shared/egress (the socket goes to the address that was checked, never a private one; an
 * address written as numbers is checked before anything), https only, no redirect followed, an answer capped at `max`
 * bytes and `timeoutMs`. It answers a standard Response, so the rest reads it as it reads fetch.
 *
 *   safeFetch(url, { method, headers, body, max })
 */
const dns = require('dns');
const https = require('https');
const net = require('net');
const { createSafeLookup, isPublicAddress, isInternalName } = require('openvibe-shared/egress');

const plain = (message, more = {}) => Object.assign(new Error(message), { plain: true, ...more });

function createSafeFetch({ lookup = dns.lookup, isAllowed = isPublicAddress, timeoutMs = 10000, max = 1 << 20 } = {}) {
    const safe = createSafeLookup({ lookup, isAllowed });
    return function safeFetch(url, init = {}) {
        let u;
        try { u = new URL(String(url)); } catch { return Promise.reject(plain('That is not a web address.')); }
        const host = u.hostname.replace(/^\[|\]$/g, '');
        if (u.protocol !== 'https:' || u.username || u.password || (net.isIP(host) ? !isAllowed(host) : isInternalName(host))) {
            return Promise.reject(plain(`${u.hostname || 'That server'} is not a public https server.`, { denied: true }));
        }
        const body = init.body == null ? null : Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body));
        const limit = init.max || max;
        return new Promise((resolve, reject) => {
            const req = https.request(u, { method: init.method || 'GET', lookup: safe, timeout: timeoutMs,
                headers: { ...(init.headers || {}), ...(body ? { 'Content-Length': body.length } : {}) } }, (res) => {
                const chunks = [];
                let size = 0;
                res.on('data', (c) => { size += c.length; if (size > limit) { req.destroy(plain('The server answered with too much.')); return; } chunks.push(c); });
                res.on('end', () => {
                    const headers = new Headers();
                    for (const [k, v] of Object.entries(res.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
                    const status = res.statusCode;
                    resolve(new Response([101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers }));
                });
                res.on('error', reject);
            });
            req.on('timeout', () => req.destroy(Object.assign(new Error('no answer in time'), { name: 'TimeoutError' })));
            req.on('error', (err) => reject(err && err.code === 'EGRESS_DENIED' ? plain(`${u.hostname} is not a public server.`, { denied: true }) : err));
            req.end(body || undefined);
        });
    };
}

module.exports = { createSafeFetch };
