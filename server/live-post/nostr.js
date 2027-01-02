'use strict';
/**
 * Nostr for the live post: a NIP-53 live event (kind 30311) signed by the person's own remote signer (NIP-46: a
 * bunker:// address from nsec.app, Amber or any signer), so OpenVibe never holds their private key. We hold one key of
 * our own a connection (the "client" key NIP-46 talks with), sealed like a stream key.
 *
 *   parseBunker(text)           bunker://<signer>?relay=wss://…&secret=… → { signer, relays, secret } or null
 *   connect(bunker, { chat })   NIP-46 connect + get_public_key → { client_sk, signer, relays, pubkey, chat }; with
 *                               chat (OPENRE_LIVE_POST_NOSTR_CHAT) the signer is asked for sign_event:1311 too
 *   live(conn, post)            signs and sends the live event (status live); its d tag is the session, so a retry
 *                               replaces it and never makes a second one → { id: its address 30311:<pubkey>:<d> }
 *   ended(conn, post)           the same event, status ended (Nostr's edit: an addressable event replaced)
 *   remove(conn, post)          a NIP-09 deletion of it (kind 5, its `a` address)
 *   chat(conn, stream, text)    a NIP-53 chat line (kind 1311, the stream's `a` address) to the stream's relays → its id
 *   unchat(conn, stream, id)    a NIP-09 deletion of that line (kind 5, its `e` id), to the same relays
 *   query(relays, filters)      the valid events the relays hold for the filters, once every relay said EOSE
 *
 * Every socket goes through openvibe-shared/egress (a relay is anybody's address). A signed event is checked before it
 * goes out: the person's key, our kind, tags and words, and a valid signature. Messages to the signer are NIP-44 v2.
 */
const crypto = require('crypto');
const dns = require('dns');
const WebSocket = require('ws');
const { schnorr, secp256k1 } = require('@noble/curves/secp256k1');
const { createSafeLookup, isPublicAddress, isInternalName } = require('openvibe-shared/egress');

const HEX64 = /^[0-9a-f]{64}$/;
// What the NIP-46 connection asks the signer for (NIP-46 `connect`'s third parameter, a comma-separated list).
const RIGHTS = 'sign_event:30311,sign_event:5';
const RIGHTS_CHAT = `${RIGHTS},sign_event:1311`;
const plain = (message, more = {}) => Object.assign(new Error(message), { plain: true, ...more });
const hex = (b) => Buffer.from(b).toString('hex');

// ── NIP-44 v2 ─────────────────────────────────────────────
const hmac = (key, ...parts) => { const h = crypto.createHmac('sha256', key); for (const p of parts) h.update(p); return h.digest(); };
function expand(prk, info, length) {
    const out = [];
    let t = Buffer.alloc(0);
    for (let i = 1; Buffer.concat(out).length < length; i++) { t = hmac(prk, t, info, Buffer.from([i])); out.push(t); }
    return Buffer.concat(out).subarray(0, length);
}
const conversationKey = (sk, pk) => hmac(Buffer.from('nip44-v2'), Buffer.from(secp256k1.getSharedSecret(sk, `02${pk}`)).subarray(1, 33));
function paddedLength(n) {
    if (n <= 32) return 32;
    const next = 1 << (Math.floor(Math.log2(n - 1)) + 1);
    const chunk = next <= 256 ? 32 : next / 8;
    return chunk * (Math.floor((n - 1) / chunk) + 1);
}
const chacha = (key, nonce, data) => { const c = crypto.createCipheriv('chacha20', key, Buffer.concat([Buffer.alloc(4), nonce])); return Buffer.concat([c.update(data), c.final()]); };
function encrypt(text, key, nonce = crypto.randomBytes(32)) {
    const raw = Buffer.from(text, 'utf8');
    if (raw.length < 1 || raw.length > 65535) throw new Error('nip44: 1 to 65535 bytes');
    const padded = Buffer.alloc(2 + paddedLength(raw.length));
    padded.writeUInt16BE(raw.length, 0);
    raw.copy(padded, 2);
    const k = expand(key, nonce, 76);
    const ct = chacha(k.subarray(0, 32), k.subarray(32, 44), padded);
    return Buffer.concat([Buffer.from([2]), nonce, ct, hmac(k.subarray(44, 76), nonce, ct)]).toString('base64');
}
function decrypt(payload, key) {
    const b = Buffer.from(String(payload || ''), 'base64');
    if (b.length < 99 || b[0] !== 2) throw new Error('nip44: not version 2');
    const nonce = b.subarray(1, 33);
    const ct = b.subarray(33, b.length - 32);
    const k = expand(key, nonce, 76);
    if (!crypto.timingSafeEqual(hmac(k.subarray(44, 76), nonce, ct), b.subarray(b.length - 32))) throw new Error('nip44: bad mac');
    const padded = chacha(k.subarray(0, 32), k.subarray(32, 44), ct);
    const n = padded.readUInt16BE(0);
    if (n < 1 || padded.length !== 2 + paddedLength(n)) throw new Error('nip44: bad padding');
    return padded.subarray(2, 2 + n).toString('utf8');
}

// ── Events ────────────────────────────────────────────────
const eventId = (e) => crypto.createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest('hex');
function signWith(sk, e) {
    const ev = { ...e, pubkey: hex(schnorr.getPublicKey(sk)) };
    ev.id = eventId(ev);
    ev.sig = hex(schnorr.sign(ev.id, sk));
    return ev;
}
function valid(e) {
    try { return HEX64.test(e.id) && HEX64.test(e.pubkey) && e.id === eventId(e) && schnorr.verify(e.sig, e.id, e.pubkey); } catch { return false; }
}

/** A relay address we may open: wss, a public host name (an address as numbers is checked too). */
function relayAddress(raw, { isAllowed = isPublicAddress, tls = true } = {}) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    if (u.protocol !== (tls ? 'wss:' : 'ws:') || u.username || u.password || u.hash) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (require('net').isIP(host) ? !isAllowed(host) : isInternalName(host)) return null;
    return u.href.replace(/\/$/, '');
}

function parseBunker(text, opts) {
    let u;
    try { u = new URL(String(text || '').trim()); } catch { return null; }
    const signer = u.protocol === 'bunker:' ? (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase() : '';
    const relays = [...new Set(u.searchParams.getAll('relay').map((r) => relayAddress(r, opts)).filter(Boolean))].slice(0, 3);
    if (!HEX64.test(signer) || !relays.length) return null;
    return { signer, relays, secret: u.searchParams.get('secret') || null };
}

/**
 * `tls: false` (tests only) speaks ws:// to fakes on loopback. answerMs: how long a signer or a relay has to answer.
 */
function createNostr({ lookup = dns.lookup, isAllowed = isPublicAddress, tls = true, answerMs = 30000, publishTo = [] } = {}) {
    const safe = createSafeLookup({ lookup, isAllowed });
    const opts = { isAllowed, tls };

    /** Opens the relays, runs fn(send, onEvent) until it settles or answerMs passes, then closes them all. */
    function withRelays(relays, fn) {
        const sockets = relays.map((r) => new WebSocket(r, { lookup: safe, handshakeTimeout: answerMs, maxPayload: 1 << 20, followRedirects: false }));
        const listeners = new Set();
        let timer;
        const send = (msg) => { for (const ws of sockets) if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
        const opened = Promise.all(sockets.map((ws) => new Promise((resolve) => {
            ws.on('open', resolve);
            ws.on('error', resolve);
            ws.on('close', resolve);
            ws.on('message', (data) => { let m; try { m = JSON.parse(data); } catch { return; } for (const l of listeners) l(m, ws); });
        })));
        const run = (async () => {
            await opened;
            if (!sockets.some((ws) => ws.readyState === 1)) throw plain('No Nostr relay could be reached.', { retry: true, unreached: true });
            return await fn(send, (l) => listeners.add(l), sockets.filter((ws) => ws.readyState === 1).length);
        })();
        const out = Promise.race([run, new Promise((_, reject) => { timer = setTimeout(() => reject(plain('Nostr did not answer in time.', { retry: true })), answerMs); })]);
        return out.finally(() => { clearTimeout(timer); for (const ws of sockets) { try { ws.terminate(); } catch { /* gone */ } } });
    }

    /** One NIP-46 request to the signer, answered over the same relays. */
    function ask(conn, method, params) {
        const sk = Buffer.from(conn.client_sk, 'hex');
        const me = hex(schnorr.getPublicKey(sk));
        const key = conversationKey(sk, conn.signer);
        const id = crypto.randomBytes(8).toString('hex');
        return withRelays(conn.relays, (send, on) => new Promise((resolve, reject) => {
            on((m) => {
                if (m[0] !== 'EVENT' || !m[2] || m[2].kind !== 24133 || m[2].pubkey !== conn.signer || !valid(m[2])) return;
                let r;
                try { r = JSON.parse(decrypt(m[2].content, key)); } catch { return; }
                if (!r || r.id !== id || r.result === 'auth_url') return; // the signer asks the person first; its answer comes later
                if (r.error) reject(plain(`Your Nostr signer said no (${String(r.error).slice(0, 100)}).`));
                else resolve(r.result);
            });
            send(['REQ', id, { kinds: [24133], '#p': [me], since: Math.floor(Date.now() / 1000) - 10 }]);
            send(['EVENT', signWith(sk, { kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', conn.signer]], content: encrypt(JSON.stringify({ id, method, params }), key) })]);
        }));
    }

    async function connect(bunker, { chat = false } = {}) {
        const b = typeof bunker === 'string' ? parseBunker(bunker, opts) : bunker;
        if (!b) throw plain('That is not a bunker address. Copy it from your Nostr signer: it starts with bunker://.');
        const conn = { client_sk: hex(secp256k1.utils.randomPrivateKey()), signer: b.signer, relays: b.relays };
        // The live post's two rights; chat lines (kind 1311) only when the person asked for them.
        await ask(conn, 'connect', [b.signer, b.secret || '', chat ? RIGHTS_CHAT : RIGHTS]);
        const pubkey = String(await ask(conn, 'get_public_key', []) || '').toLowerCase();
        if (!HEX64.test(pubkey)) throw plain('Your Nostr signer did not say who you are.');
        return { ...conn, pubkey, chat: Boolean(chat) };
    }

    /** The signer signs `e` as the person; anything but exactly that, signed validly, is refused. */
    async function sign(conn, e) {
        let got;
        try { got = JSON.parse(await ask(conn, 'sign_event', [JSON.stringify(e)])); } catch (err) { throw err && err.plain ? err : plain('Your Nostr signer sent something we cannot read.'); }
        const same = got && got.pubkey === conn.pubkey && got.kind === e.kind && got.content === e.content && got.created_at === e.created_at && JSON.stringify(got.tags) === JSON.stringify(e.tags);
        if (!same || !valid(got)) throw plain('Your Nostr signer signed something else, so nothing was posted.');
        return got;
    }

    /** Sends a signed event to the signer's relays and ours (or to `to`); posted when at least one relay takes it. */
    function publish(conn, ev, to = null) {
        const relays = to || [...new Set([...conn.relays, ...publishTo.map((r) => relayAddress(r, opts)).filter(Boolean)])];
        return withRelays(relays, (send, on) => new Promise((resolve) => {
            on((m) => { if (m[0] === 'OK' && m[1] === ev.id && m[2] === true) resolve(ev.id); });
            send(['EVENT', ev]);
        }));
    }

    /** The valid events the relays hold for `filters`, each once, when every relay reached said EOSE (or CLOSED). */
    function query(relays, filters) {
        const sub = crypto.randomBytes(8).toString('hex');
        return withRelays(relays, (send, on, open) => new Promise((resolve) => {
            const got = new Map();
            const done = new Set();
            on((m, ws) => {
                if (m[1] !== sub) return;
                if (m[0] === 'EVENT' && m[2] && typeof m[2] === 'object' && !got.has(m[2].id) && valid(m[2])) got.set(m[2].id, m[2]);
                else if ((m[0] === 'EOSE' || m[0] === 'CLOSED') && done.add(ws).size >= open) resolve([...got.values()]);
            });
            send(['REQ', sub, ...filters]);
        }));
    }
    // A chat line needs the right to sign kind 1311: a connection made without it is never asked to.
    const chatting = (conn) => {
        if (!conn || conn.chat !== true) throw plain('Connect Nostr again in Go live and allow chat: your signer was asked for live posts only.');
        return conn;
    };

    const at = (ms) => String(Math.floor(ms / 1000));
    const liveEvent = (p, status, text) => ({
        kind: 30311, created_at: Math.floor(Date.now() / 1000), content: '',
        tags: [['d', p.session_id], ['title', p.title], ['summary', text], ...(p.picture_url ? [['image', p.picture_url]] : []), ['r', p.link],
            ['status', status], ['starts', at(p.live_at)], ...(status === 'ended' ? [['ends', at(p.ended_at || Date.now())]] : []),
            ['alt', `Live: ${p.title} ${p.link}`]],
    });
    const address = (conn, p) => `30311:${conn.pubkey}:${p.session_id}`;

    return {
        parseBunker: (text) => parseBunker(text, opts),
        connect,
        async live(conn, p) {
            const ev = await sign(conn, liveEvent(p, 'live', p.text));
            // A relay reached that did not say OK in time may have taken it (`sent`).
            try { await publish(conn, ev); } catch (err) { throw Object.assign(err, { sent: !err.unreached }); }
            return { id: address(conn, p), url: null };
        },
        async ended(conn, p) { await publish(conn, await sign(conn, liveEvent(p, 'ended', p.end_text))); },
        async chat(conn, s, text) {
            const ev = await sign(chatting(conn), { kind: 1311, created_at: Math.floor(Date.now() / 1000), content: text, tags: [['a', s.addr, s.relays[0] || '']] });
            await publish(conn, ev, s.relays);
            return ev.id;
        },
        async unchat(conn, s, id) {
            await publish(conn, await sign(chatting(conn), { kind: 5, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['e', id], ['k', '1311']] }), s.relays);
        },
        query,
        async remove(conn, p) { await publish(conn, await sign(conn, { kind: 5, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['a', address(conn, p)], ['k', '30311']] })); },
    };
}

module.exports = { RIGHTS, RIGHTS_CHAT, createNostr, parseBunker, relayAddress, encrypt, decrypt, conversationKey, paddedLength, signWith, valid, eventId };
