'use strict';
/**
 * TURN servers for OpenRestream's browser broadcasters and viewers (plan-streaming-core, the relay-only
 * rule and "TURN over TLS on 443"): the same coturn relay Live and Chat hand out, with the same expiring
 * REST credentials (TURN_AUTH_SECRET) or the static pair, plus the TLS sibling from TURN_TLS_URL so a
 * browser on a network that blocks the plain TURN port can still relay.
 *
 *   OPENRE_WEBRTC_TURN_URL / TURN_URL                 turn:host[:port][?query] or turns:…
 *   OPENRE_WEBRTC_TURN_TLS_URL / TURN_TLS_URL         turns:host[:port] next to a plain turn: URL
 *   OPENRE_WEBRTC_TURN_AUTH_SECRET / TURN_AUTH_SECRET coturn use-auth-secret (same value as Live's)
 *   OPENRE_WEBRTC_TURN_USERNAME / TURN_USERNAME, …_CREDENTIAL / TURN_CREDENTIAL   the static pair
 *
 * Nothing is emitted for a turn: URL without credentials: a browser refuses such an entry outright.
 */
const crypto = require('crypto');

const TTL_SECONDS = 3600;

/** turn:host[:port][?query] or turns:…, no credentials in it; '' when unusable. */
function normalizeTurnUrl(raw) {
    const v = String(raw || '').trim();
    if (!v) return '';
    const m = /^(turns?):(?:\/\/)?([^/?#@\s]+)([?][^#\s]*)?$/i.exec(v);
    if (!m) return '';
    const scheme = m[1].toLowerCase();
    const hostport = m[2];
    const query = m[3] || '';
    const hp = hostport.split('@').pop();
    const portMatch = hp.match(/:(\d+)$/);
    if (portMatch) {
        const port = Number(portMatch[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
    } else if (/:/.test(hp) && !/^\[/.test(hp)) {
        const afterColon = hp.slice(hp.lastIndexOf(':') + 1);
        if (!/^\d+$/.test(afterColon)) return '';
    }
    if (query) {
        const params = new URLSearchParams(query.slice(1));
        const transports = params.getAll('transport');
        for (const val of transports) {
            if (!/^(tcp|udp)$/i.test(val)) return '';
        }
    }
    return `${scheme}:${hostport}${query}`;
}

/** turns:host[:port][?query] — the TURN-over-TLS sibling; '' when it is not a usable turns: URL. */
function normalizeTurnsUrl(raw) {
    const v = String(raw || '').trim();
    const m = /^(turns):(?:\/\/)?([^/?#@\s]+)([?][^#\s]*)?$/i.exec(v);
    if (!m) return '';
    const hostport = m[2];
    const query = m[3] || '';
    const portMatch = hostport.match(/:(\d+)$/);
    if (portMatch) {
        const port = Number(portMatch[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
    } else if (/:/.test(hostport) && !/^\[/.test(hostport)) {
        const afterColon = hostport.slice(hostport.lastIndexOf(':') + 1);
        if (!/^\d+$/.test(afterColon)) return '';
    }
    if (query) {
        const params = new URLSearchParams(query.slice(1));
        const transports = params.getAll('transport');
        for (const val of transports) {
            if (!/^(tcp|udp)$/i.test(val)) return '';
        }
    }
    return `turns:${hostport}${query}`;
}

function turnConfig(env = process.env) {
    return {
        url: normalizeTurnUrl(env.OPENRE_WEBRTC_TURN_URL || env.TURN_URL),
        tlsUrl: normalizeTurnsUrl(env.OPENRE_WEBRTC_TURN_TLS_URL || env.TURN_TLS_URL),
        secret: String(env.OPENRE_WEBRTC_TURN_AUTH_SECRET || env.TURN_AUTH_SECRET || '').trim(),
        username: String(env.OPENRE_WEBRTC_TURN_USERNAME || env.TURN_USERNAME || '').trim(),
        credential: String(env.OPENRE_WEBRTC_TURN_CREDENTIAL || env.TURN_CREDENTIAL || '').trim(),
    };
}

function turnCredentials(tag = 'openre', cfg = turnConfig(), now = Date.now(), ttlSeconds = TTL_SECONDS) {
    if (cfg.secret) {
        const username = `${Math.floor(now / 1000) + ttlSeconds}:${String(tag).replace(/[^A-Za-z0-9_-]/g, '')}`;
        return { username, credential: crypto.createHmac('sha1', cfg.secret).update(username).digest('base64'), ephemeral: true };
    }
    if (cfg.username && cfg.credential) return { username: cfg.username, credential: cfg.credential, ephemeral: false };
    return null;
}

/** [{ urls, username, credential }] for browsers: the plain TURN url (and its tcp fallback) plus the TLS sibling. */
function turnIceServers(env = process.env, { tag = 'openre', now = Date.now(), ttlSeconds = TTL_SECONDS } = {}) {
    const cfg = turnConfig(env);
    if (!cfg.url) return [];
    const creds = turnCredentials(tag, cfg, now, ttlSeconds);
    if (!creds) return [];
    // The fallback replaces an explicit UDP transport rather than adding a second transport parameter
    // (Chromium rejects invalid TURN URIs before it can connect).
    const split = cfg.url.indexOf('?');
    const base = split < 0 ? cfg.url : cfg.url.slice(0, split);
    const query = new URLSearchParams(split < 0 ? '' : cfg.url.slice(split + 1));
    const configuredTcp = query.getAll('transport').length === 1 && query.get('transport').toLowerCase() === 'tcp';
    query.set('transport', 'tcp');
    const tcp = `${base}?${query}`;
    const entries = (configuredTcp ? [cfg.url] : [cfg.url, tcp])
        .map((urls) => ({ urls, username: creds.username, credential: creds.credential }));
    // The same relay over TLS, when one is configured: a turns: URL, never a turn: one, and never a second
    // copy of an address the list already carries.
    const tls = normalizeTurnsUrl(cfg.tlsUrl);
    if (tls && !/^turns:/i.test(cfg.url) && !entries.some((e) => e.urls === tls)) {
        entries.push({ urls: tls, username: creds.username, credential: creds.credential });
    }
    return entries;
}

module.exports = { TTL_SECONDS, normalizeTurnUrl, normalizeTurnsUrl, turnConfig, turnCredentials, turnIceServers };
