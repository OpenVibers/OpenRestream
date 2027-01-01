'use strict';
/**
 * PeerTube chat (the owner, 2027-01-01, "the open web too"): the chat of peertube-plugin-livechat, read as its own page
 * reads it when nobody is signed in, as an anon. The room is the live's public watch address (destinations.channel_ref,
 * https://<server>/w/<id>: watchAddress). Then, always on that same server:
 *   GET /api/v1/videos/<id>                                  the video's uuid
 *   GET /plugins/livechat/router/api/configuration/room/<uuid>   its chat: the room, the anon host, the WebSocket
 *   the WebSocket (XMPP, RFC 7395): SASL ANONYMOUS on the anon host, a bind, then the room as "OpenVibe", no history.
 * Lines (groupchat bodies; history is never read back), lines a moderator or their writer took back (XEP-0424/0425)
 * and moderators' badges go out as the usual openre.chat.* events. It is somebody else's server: every request and the
 * socket go through openvibe-shared/egress (server/own-server.js), the socket is only ever on the server of the watch
 * address (a WebSocket the plugin names elsewhere is refused), and no redirect is followed. A chat on another server
 * (a federated video), one closed to anons or one without a WebSocket is said in plain words and not retried.
 * No line is logged.
 */
const dns = require('dns');
const crypto = require('crypto');
const WebSocket = require('ws');
const { createSafeLookup, isPublicAddress } = require('openvibe-shared/egress');
const { publicHttps, ownRequest } = require('../own-server');
const { decode } = require('./owncast');

const NAME = 'OpenVibe';
const ORIGINS_MAX = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT = /^[1-9A-HJ-NP-Za-km-z]{16,24}$/;
const NS = { framing: 'urn:ietf:params:xml:ns:xmpp-framing', sasl: 'urn:ietf:params:xml:ns:xmpp-sasl', bind: 'urn:ietf:params:xml:ns:xmpp-bind',
    muc: 'http://jabber.org/protocol/muc', mucUser: 'http://jabber.org/protocol/muc#user', sid: 'urn:xmpp:sid:0', ping: 'urn:xmpp:ping' };

/** "https://Tube.Example.org/videos/watch/<uuid>?start=1" → "https://tube.example.org/w/<uuid>"; null for anything else. */
function watchAddress(raw, { isAllowed = isPublicAddress } = {}) {
    const u = publicHttps(raw, { isAllowed });
    const m = u && /^\/(?:w|videos\/watch)\/([^/]+)\/?$/.exec(u.pathname);
    const id = m && (UUID.test(m[1]) ? m[1].toLowerCase() : SHORT.test(m[1]) ? m[1] : null);
    return id ? `${u.origin}/w/${id}` : null;
}

// ── A stanza as a tree ──────────────────────────────────────
// RFC 7395: one WebSocket message is one whole element. No DTD, no entities of its own: anything else is not XMPP.
const TOKEN = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|(<)/g;
function parseXml(src) {
    const root = { children: [] };
    const stack = [root];
    TOKEN.lastIndex = 0;
    let m;
    while ((m = TOKEN.exec(src))) {
        const top = stack[stack.length - 1];
        if (m[7]) return null;   // a comment, a declaration or a stray "<": not a stanza
        if (m[1] !== undefined || m[6] !== undefined) { if (top !== root) top.text += m[1] !== undefined ? m[1] : decode(m[6]); continue; }
        if (m[2]) { if (top === root || top.name !== m[2]) return null; stack.pop(); continue; }
        const attrs = {};
        for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] ?? a[3]);
        const el = { name: m[3], local: m[3].slice(m[3].indexOf(':') + 1), attrs, children: [], text: '' };
        top.children.push(el);
        if (!m[5]) { if (stack.length > 24) return null; stack.push(el); }
    }
    return stack.length === 1 && root.children.length === 1 ? root.children[0] : null;
}
const kid = (el, local, ns) => (el ? el.children.find((c) => c.local === local && (!ns || c.attrs.xmlns === ns)) : null) || null;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const bare = (jid) => String(jid || '').split('/')[0];
const nickOf = (jid) => { const i = String(jid || '').indexOf('/'); return i < 0 ? null : jid.slice(i + 1); };

/** A groupchat message as the relay's line, or null (no body, history). `mods` is the set of moderators' nicks. */
function lineOf(el, room, mods) {
    const body = kid(el, 'body');
    const nick = nickOf(el.attrs.from);
    if (!body || !nick || kid(el, 'delay')) return null;
    const sid = el.children.find((c) => c.local === 'stanza-id' && c.attrs.xmlns === NS.sid && c.attrs.by === room);
    const occupant = kid(el, 'occupant-id');
    const reply = kid(el, 'reply');
    return {
        id: (sid && sid.attrs.id) || el.attrs.id || null,
        text: body.text.replace(/\s+/g, ' ').trim(),
        writer: { id: (occupant && occupant.attrs.id) || nick, login: null, name: nick, color: null, picture: null, owner: false,
            badges: mods.has(nick) ? [{ id: 'moderator', version: null }] : [] },
        emotes: [],
        reply_to: (reply && reply.attrs.id) || null,
        born_at: null,
    };
}

/** What a message takes back: { ids, by: 'room' | nick } (XEP-0425 as a moderator, XEP-0424 as its writer), or null. */
function takenBack(el) {
    const v1 = kid(el, 'retract', 'urn:xmpp:message-retract:1');
    const fasten = kid(el, 'apply-to', 'urn:xmpp:fasten:0');
    const id = v1 ? v1.attrs.id : fasten && (kid(fasten, 'retract') || kid(fasten, 'moderated')) ? fasten.attrs.id : null;
    if (!id) return null;
    const moderated = Boolean(kid(v1 || fasten, 'moderated'));
    return { id, by: moderated ? 'room' : nickOf(el.attrs.from) };
}

const CONDITION = {
    forbidden: 'OpenVibe is banned from this PeerTube chat.',
    'registration-required': 'This PeerTube chat is for members only, so OpenVibe cannot read it.',
    'not-authorized': 'This PeerTube chat asks for a password, so OpenVibe cannot read it.',
};

/**
 * `tls: false` (tests only) speaks http and ws to a fake on loopback. A server that does not let us in within answerMs,
 * or goes quiet for quietMs and then does not answer a ping within answerMs, is given up so the relay reconnects.
 */
function createPeerTubeDriver({ lookup = dns.lookup, isAllowed = isPublicAddress, tls = true, WebSocketImpl = WebSocket,
    answerMs = 15000, quietMs = 120000 } = {}) {
    const safe = createSafeLookup({ lookup, isAllowed });
    const get = (url) => ownRequest(url, { lookup, isAllowed, tls, timeoutMs: answerMs, max: 65536 });

    /** The chat of a watch address: { ws, anon, room }, or throws { message, final }. */
    async function chatOf(address) {
        const u = new URL(address);
        const final = (message) => Object.assign(new Error(message), { final: true });
        const video = await get(`${u.origin}/api/v1/videos/${encodeURIComponent(u.pathname.slice(3))}`);
        if (video.status === 404) throw final('PeerTube has no video at this address.');
        const uuid = video.status === 200 && video.json && typeof video.json.uuid === 'string' && UUID.test(video.json.uuid) ? video.json.uuid : null;
        if (!uuid) throw new Error(`PeerTube did not say which video this is (it answered ${video.status}).`);
        const c = await get(`${u.origin}/plugins/livechat/router/api/configuration/room/${uuid}`);
        if (c.status === 404) throw final('This PeerTube live has no chat (the livechat plugin is not on for it).');
        if (c.status === 403) throw final('This PeerTube chat is closed to anons, so OpenVibe cannot read it.');
        const j = c.status === 200 && c.json && typeof c.json === 'object' ? c.json : null;
        if (!j) throw new Error(`PeerTube's chat did not answer (it answered ${c.status}).`);
        if (j.isRemoteChat) throw final('This live\'s chat is on another PeerTube server: use the watch address on the server the live comes from.');
        if (typeof j.localAnonymousJID !== 'string' || !/^[a-z0-9.-]{1,200}$/i.test(j.localAnonymousJID)) throw final('This PeerTube chat is closed to anons, so OpenVibe cannot read it.');
        if (typeof j.room !== 'string' || !/^[^@\s/"'<>&]{1,200}@[a-z0-9.-]{1,200}$/i.test(j.room)) throw new Error('PeerTube\'s chat did not name its room.');
        let ws = null;
        try { ws = typeof j.localWebsocketServiceUrl === 'string' ? new URL(j.localWebsocketServiceUrl, u.origin.replace(/^https:/, 'wss:')) : null; } catch { /* no address */ }
        // Only ever the server of the watch address, and never http: the plugin's answer does not choose where we connect.
        if (!ws || ws.protocol !== 'wss:' || ws.host !== u.host || ws.username || ws.password) throw final('This PeerTube server\'s chat has no WebSocket of its own, so OpenVibe cannot read it.');
        return { ws: tls ? ws.href : ws.href.replace(/^wss:/, 'ws:'), anon: j.localAnonymousJID.toLowerCase(), room: j.room };
    }

    function connect(address, on) {
        let done = false;
        let ws = null;
        let timer = null;
        let joined = false;
        let asked = false;
        let error = null;
        let nick = NAME;
        const mods = new Set();
        const origins = new Map(); // "<nick> <their own id>" -> our line id, for a writer taking their line back
        const end = (why, final = false) => {
            clearTimeout(timer);
            if (!done) { done = true; (final && on.ended ? on.ended : on.closed)(why); }
        };
        const giveUp = (why, final = false) => {
            error = error || { why, final };
            try { ws.terminate(); } catch { /* already gone */ }
        };
        const watch = () => {
            clearTimeout(timer);
            if (done) return;
            timer = setTimeout(() => {
                if (done) return;
                if (!joined) giveUp('PeerTube chat did not answer in time.');
                else if (asked) giveUp('PeerTube chat stopped answering.');
                else { asked = true; send(`<iq type="get" id="ping" xmlns="jabber:client"><ping xmlns="${NS.ping}"/></iq>`); watch(); }
            }, joined && !asked ? quietMs : answerMs);
            if (timer.unref) timer.unref();
        };
        const send = (s) => { try { ws.send(s); } catch { /* closing */ } };
        const room = watchAddress(address, { isAllowed });
        if (!room) {
            setImmediate(() => end('This PeerTube address is not a public https watch page (…/w/…), so its chat is not read.', true));
            return { close() { done = true; } };
        }

        (async () => {
            const chat = await chatOf(room);
            if (done) return;
            const join = () => send(`<presence to="${esc(`${chat.room}/${nick}`)}" xmlns="jabber:client"><x xmlns="${NS.muc}"><history maxstanzas="0"/></x></presence>`);
            const open = () => send(`<open xmlns="${NS.framing}" to="${esc(chat.anon)}" version="1.0"/>`);
            let stage = 'auth';
            ws = new WebSocketImpl(chat.ws, 'xmpp', { lookup: safe, followRedirects: false, maxPayload: 1 << 20, handshakeTimeout: answerMs });
            watch();
            ws.on('open', open);
            ws.on('message', (data) => {
                const el = parseXml(data.toString());
                asked = false;
                if (joined) watch();
                if (!el) return;
                if (el.local === 'close' || el.local === 'error') return giveUp(`PeerTube chat ended the connection${el.children[0] ? ` (${el.children[0].local})` : ''}.`);
                if (el.local === 'features') {
                    const anon = kid(el, 'mechanisms', NS.sasl);
                    if (stage === 'bind' && kid(el, 'bind', NS.bind)) send(`<iq type="set" id="bind" xmlns="jabber:client"><bind xmlns="${NS.bind}"/></iq>`);
                    else if (stage === 'auth' && anon && anon.children.some((c) => c.text.trim() === 'ANONYMOUS')) send(`<auth xmlns="${NS.sasl}" mechanism="ANONYMOUS"/>`);
                    else if (stage === 'auth') giveUp('This PeerTube chat is closed to anons, so OpenVibe cannot read it.', true);
                } else if (el.local === 'success') { stage = 'bind'; open(); } else if (el.local === 'failure') giveUp('This PeerTube chat is closed to anons, so OpenVibe cannot read it.', true);
                else if (el.local === 'iq') {
                    if (el.attrs.type === 'result' && el.attrs.id === 'bind') join();
                    else if (el.attrs.type === 'get' && kid(el, 'ping', NS.ping)) send(`<iq type="result" id="${esc(el.attrs.id || '')}"${el.attrs.from ? ` to="${esc(el.attrs.from)}"` : ''} xmlns="jabber:client"/>`);
                } else if (el.local === 'presence' && bare(el.attrs.from) === chat.room) {
                    const who = nickOf(el.attrs.from);
                    if (el.attrs.type === 'error') {
                        const e = kid(el, 'error');
                        const cond = e && e.children.find((c) => c.attrs.xmlns === 'urn:ietf:params:xml:ns:xmpp-stanzas');
                        // Somebody already has our name: once more with a number after it.
                        if (cond && cond.local === 'conflict' && nick === NAME) { nick = `${NAME}-${crypto.randomInt(1000, 10000)}`; return join(); }
                        return giveUp(CONDITION[cond && cond.local] || `PeerTube chat did not let OpenVibe in (${(cond && cond.local) || 'no reason given'}).`, Boolean(cond && CONDITION[cond.local]));
                    }
                    const item = kid(kid(el, 'x', NS.mucUser), 'item');
                    if (el.attrs.type === 'unavailable' || !item || item.attrs.role !== 'moderator') mods.delete(who);
                    else mods.add(who);
                    if (who === nick && el.attrs.type !== 'unavailable' && !joined) { joined = true; on.open(); watch(); }
                } else if (el.local === 'message' && el.attrs.type === 'groupchat' && bare(el.attrs.from) === chat.room) {
                    const back = takenBack(el);
                    if (back) {
                        const id = back.by === 'room' ? back.id : origins.get(`${back.by} ${back.id}`);
                        if (id) on.deleted({ ids: [id] });
                        return;
                    }
                    const line = nickOf(el.attrs.from) === nick ? null : lineOf(el, chat.room, mods);
                    if (!line || !line.id || !line.text) return;
                    const own = kid(el, 'origin-id', NS.sid);
                    if (origins.size >= ORIGINS_MAX) origins.delete(origins.keys().next().value);
                    origins.set(`${line.writer.name} ${(own && own.attrs.id) || el.attrs.id}`, line.id);
                    on.line(line);
                }
            });
            ws.on('error', (err) => { error = error || { why: err && err.code === 'EGRESS_DENIED' ? 'This PeerTube address is not a public server, so its chat is not read.' : `Could not reach the PeerTube chat (${(err && (err.code || err.message)) || 'no answer'}).` }; });
            ws.on('close', () => end(error ? error.why : 'PeerTube chat closed the connection.', Boolean(error && error.final)));
        })().catch((err) => end(err && err.code === 'EGRESS_DENIED' ? 'This PeerTube address is not a public server, so its chat is not read.'
            : err && /^(PeerTube|This)/.test(err.message) ? err.message : `Could not reach the PeerTube server (${(err && (err.code || err.message)) || 'no answer'}).`, Boolean(err && err.final)));
        return {
            close() {
                done = true;
                clearTimeout(timer);
                if (ws && ws.readyState === 1) send(`<close xmlns="${NS.framing}"/>`);
                try { if (ws) ws.close(1000); } catch { /* not open yet */ }
            },
        };
    }
    return { platform: 'peertube', connect };
}

module.exports = { createPeerTubeDriver, watchAddress, parseXml, lineOf };
