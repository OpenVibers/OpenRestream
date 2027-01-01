'use strict';
/**
 * Owncast chat (the owner, 2027-01-01, "the open web too"), read as Owncast's own page reads it: one anonymous chat user,
 * registered once (POST /api/chat/register, named "OpenVibe"), then wss://<server>/ws?accessToken=… brings the lines
 * (CHAT), the lines a moderator hid (VISIBILITY-UPDATE) and a server that will not have us (ERROR_…). Owncast may send
 * several messages in one frame, one a line.
 *
 * The room is the server's web address (destinations.channel_ref, https, a public host: ownAddress). It is the person's
 * own server, so every request and socket goes through openvibe-shared/egress (the socket connects to the address that
 * was checked, never a private one; an address as numbers is checked first) and no redirect is followed. The token is
 * kept for the process, one chat user a server and not one a reconnect, and forgotten when Owncast asks us to register
 * again. Owncast's line is HTML: its emoji pictures become their names with places in code points, tags go, the words
 * stay. Owncast has no pictures, colours or replies in chat: they stay null. No line is logged.
 */
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const WebSocket = require('ws');
const { createSafeLookup, isPublicAddress, isInternalName } = require('openvibe-shared/egress');

const NAME = 'OpenVibe';
const TOKENS_MAX = 5000;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const str = (v) => (typeof v === 'string' && v ? v : null);

/** "https://Owncast.Example.org/" → "https://owncast.example.org"; null for anything else (http, a path, a login, a private host). */
function ownAddress(raw, { isAllowed = isPublicAddress } = {}) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) ? !isAllowed(host) : isInternalName(host)) return null;
    return u.origin;
}

const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
const attr = (tag, name) => { const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag); return m ? decode(m[2] ?? m[3]) : null; };

/**
 * An Owncast body ("hi <img class="emoji" alt=":wave:" src="/img/emoji/wave.gif">") → { text: 'hi wave', emotes }: spaces
 * are squeezed while the text is built, so every emote's place (code points, as Twitch) is where its name is.
 */
function parseBody(body) {
    const chars = [];
    const emotes = [];
    const add = (s) => {
        for (const c of s) {
            if (!/\s/.test(c)) chars.push(c);
            else if (chars.length && chars[chars.length - 1] !== ' ') chars.push(' ');
        }
    };
    for (const part of String(body || '').split(/(<[^>]*>)/)) {
        if (!part.startsWith('<')) { add(decode(part)); continue; }
        if (/^<br\b/i.test(part) || /^<\/p>/i.test(part)) { add(' '); continue; }
        if (!/^<img\b/i.test(part)) continue;
        const name = (attr(part, 'alt') || attr(part, 'title') || '').replace(/^:|:$/g, '').trim();
        if (!name) continue;
        const start = chars.length;
        add(name);
        emotes.push({ id: (attr(part, 'src') || name).slice(0, 100), name: chars.slice(start).join(''), start, end: chars.length - 1 });
    }
    while (chars.length && chars[chars.length - 1] === ' ') chars.pop();
    return { text: chars.join(''), emotes };
}

/** A CHAT message as the relay's line. */
function lineOf(m) {
    const u = (m && m.user) || {};
    const scopes = Array.isArray(u.scopes) ? u.scopes : [];
    const { text, emotes } = parseBody(m.body);
    return {
        id: str(m.id),
        text,
        writer: { id: str(u.id), login: null, name: str(u.displayName), color: null, picture: null, owner: false,
            badges: [...(scopes.includes('MODERATOR') ? [{ id: 'moderator', version: null }] : []), ...(u.isBot ? [{ id: 'bot', version: null }] : [])] },
        emotes,
        reply_to: null,
        born_at: Date.parse(m.timestamp) || null,
    };
}

const REFUSED = {
    ERROR_NEEDS_REGISTRATION: 'Owncast asked us to join its chat again.',
    ERROR_USER_DISABLED: 'This Owncast server has blocked OpenVibe\'s chat reader.',
    ERROR_MAX_CONNECTIONS_EXCEEDED: 'This Owncast server has too many chat connections right now.',
};

/**
 * `tls: false` (tests only) speaks http and ws to a fake on loopback. A server that does not let us in within answerMs,
 * or goes quiet for quietMs and then does not answer a ping within answerMs, is given up so the relay reconnects.
 */
function createOwncastDriver({ lookup = dns.lookup, isAllowed = isPublicAddress, tls = true, WebSocketImpl = WebSocket,
    answerMs = 15000, quietMs = 120000 } = {}) {
    const safe = createSafeLookup({ lookup, isAllowed });
    const tokens = new Map(); // room -> our chat user's token on that server
    const web = (room) => (tls ? room : room.replace(/^https:/, 'http:'));

    function register(room) {
        return new Promise((resolve, reject) => {
            const body = JSON.stringify({ displayName: NAME });
            const req = (tls ? https : http).request(`${web(room)}/api/chat/register`, { method: 'POST', lookup: safe, timeout: answerMs,
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
                let got = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { got += c; if (got.length > 16384) res.destroy(); });
                res.on('end', () => {
                    let j = null;
                    try { j = JSON.parse(got); } catch { /* not Owncast */ }
                    if (res.statusCode === 200 && j && str(j.accessToken)) return resolve(j.accessToken);
                    reject(new Error(res.statusCode === 200 ? 'This server did not answer as Owncast does.' : `Owncast did not let us into its chat (it answered ${res.statusCode}).`));
                });
            });
            req.on('timeout', () => req.destroy(new Error('Owncast did not answer in time.')));
            req.on('error', reject);
            req.end(body);
        });
    }

    function connect(room, on) {
        let done = false;
        let ws = null;
        let timer = null;
        let joined = false;
        let asked = false;
        let error = null;
        const end = (why) => { clearTimeout(timer); if (!done) { done = true; on.closed(why); } };
        const giveUp = (why) => { error = error || why; try { ws.terminate(); } catch { /* already gone */ } };
        const watch = () => {
            clearTimeout(timer);
            if (done) return;
            timer = setTimeout(() => {
                if (done) return;
                if (!joined) giveUp('Owncast chat did not answer in time.');
                else if (asked) giveUp('Owncast chat stopped answering.');
                else { asked = true; try { ws.ping(); } catch { /* closing */ } watch(); }
            }, joined && !asked ? quietMs : answerMs);
            if (timer.unref) timer.unref();
        };
        const heard = () => { asked = false; if (joined) watch(); };
        const address = ownAddress(room, { isAllowed });
        if (!address) {
            // Never a private or odd address, and trying again would not change it.
            setImmediate(() => { if (!done) { done = true; (on.ended || on.closed)('This Owncast address is not a public https server, so its chat is not read.'); } });
            return { close() { done = true; } };
        }
        (async () => {
            let token = tokens.get(address);
            if (!token) {
                token = await register(address);
                if (tokens.size >= TOKENS_MAX) tokens.delete(tokens.keys().next().value);
                tokens.set(address, token);
            }
            if (done) return;
            const wsBase = web(address).replace(/^http/, 'ws');
            ws = new WebSocketImpl(`${wsBase}/ws?accessToken=${encodeURIComponent(token)}`, { lookup: safe, followRedirects: false, maxPayload: 1 << 20, handshakeTimeout: answerMs });
            watch();
            ws.on('message', (data) => {
                for (const raw of data.toString().split('\n')) {
                    let m = null;
                    try { m = raw.trim() ? JSON.parse(raw) : null; } catch { /* not a message */ }
                    if (!m || typeof m.type !== 'string') continue;
                    if (REFUSED[m.type]) {
                        if (m.type === 'ERROR_NEEDS_REGISTRATION') tokens.delete(address);
                        error = REFUSED[m.type];
                        ws.close();
                        return;
                    }
                    if (!joined) { joined = true; on.open(); }
                    if (m.type === 'CHAT' && m.visible !== false) on.line(lineOf(m));
                    else if (m.type === 'VISIBILITY-UPDATE' && m.visible === false && Array.isArray(m.ids)) on.deleted({ ids: m.ids.filter((x) => typeof x === 'string') });
                }
                heard();
            });
            ws.on('pong', heard);
            ws.on('ping', heard);
            ws.on('error', (err) => { error = error || (err && err.code === 'EGRESS_DENIED' ? 'This Owncast address is not a public server, so its chat is not read.' : `Could not reach the Owncast server (${(err && (err.code || err.message)) || 'no answer'}).`); });
            ws.on('close', () => end(error || 'Owncast chat closed the connection.'));
        })().catch((err) => end(err && err.code === 'EGRESS_DENIED' ? 'This Owncast address is not a public server, so its chat is not read.'
            : err && /^(Owncast|This server)/.test(err.message) ? err.message : `Could not reach the Owncast server (${(err && (err.code || err.message)) || 'no answer'}).`));
        return {
            close() {
                done = true;
                clearTimeout(timer);
                try { if (ws) ws.close(1000); } catch { /* not open yet */ }
            },
        };
    }
    return { platform: 'owncast', connect };
}

module.exports = { createOwncastDriver, ownAddress, parseBody, lineOf };
