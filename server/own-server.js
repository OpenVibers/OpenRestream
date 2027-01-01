'use strict';
/**
 * A stranger's server: an Owncast or a PeerTube whose address a person typed. Every request to one goes through
 * openvibe-shared/egress, the rule for every such address: https only, no login in the address, a host given as numbers
 * is checked before anything, a name must resolve to public addresses only and the socket connects to the address that
 * was checked (no rebinding), no kept-alive socket is reused, no redirect is followed, and the answer is read up to `max`
 * characters.
 *
 *   publicHttps(raw, { isAllowed })  -> URL, or null (not https, a login in it, a private or internal host)
 *   ownRequest(url, { method, headers, body, lookup, isAllowed, tls, timeoutMs, max }) -> { status, json }
 *     rejects with code EGRESS_DENIED for an address that is not public, ETIMEDOUT with no answer in time.
 *
 * `tls: false` (tests only) speaks http to a fake on loopback; `lookup` and `isAllowed` are the tests' resolver and rule.
 */
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { createSafeLookup, isPublicAddress, isInternalName, EgressDenied } = require('openvibe-shared/egress');

const UA = 'OpenRestream/1.0 (+https://openre.stream)';

function publicHttps(raw, { isAllowed = isPublicAddress } = {}) {
    let u;
    try { u = raw instanceof URL ? raw : new URL(String(raw || '').trim()); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return (net.isIP(host) ? isAllowed(host) : !isInternalName(host)) ? u : null;
}

function ownRequest(url, { method = 'GET', headers = {}, body = null, lookup = dns.lookup, isAllowed = isPublicAddress, tls = true,
    timeoutMs = 5000, max = 65536 } = {}) {
    return new Promise((resolve, reject) => {
        const u = publicHttps(url, { isAllowed });
        if (!u) return reject(new EgressDenied('not a public https address'));
        const data = body == null ? null : JSON.stringify(body);
        let done = false;
        const fail = (err) => { if (!done) { done = true; reject(err); } };
        const req = (tls ? https : http).request(tls ? u : new URL(u.href.replace(/^https:/, 'http:')), {
            // agent false: a connection of its own each time, so no pooled socket ever skips the check.
            method, agent: false, lookup: createSafeLookup({ lookup, isAllowed }), timeout: timeoutMs,
            headers: { Accept: 'application/json', 'User-Agent': UA, ...(data == null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
        }, (res) => {
            let got = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { got += c; if (got.length > max) { res.destroy(); fail(new Error('The server answered too much.')); } });
            res.on('end', () => {
                if (done) return;
                done = true;
                let json = null;
                try { json = got ? JSON.parse(got) : null; } catch { /* not JSON: json stays null */ }
                resolve({ status: res.statusCode, json });
            });
            res.on('error', fail);
        });
        req.on('timeout', () => req.destroy(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT' })));
        req.on('error', fail);
        req.end(data == null ? undefined : data);
    });
}

module.exports = { publicHttps, ownRequest, UA };
