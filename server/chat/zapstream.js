'use strict';
/**
 * zap.stream chat, read as any Nostr client reads a live stream's chat. zap.stream's chat is the open standard and
 * nothing of its own (https://zap.stream/faq, read 2027-01-01): NIP-53 live activities
 * (https://github.com/nostr-protocol/nips/blob/master/53.md, read 2027-01-01: "Event kind:1311 is live chat's channel
 * message. Clients MUST include the a tag of the activity"), spoken over NIP-01 relays (01.md, read 2027-01-01).
 *
 *   1. The room: the destination's channel_ref is the stream's NIP-19 naddr (19.md, read 2027-01-01: kind 30311, its
 *      author, its d and the relays it names), pasted as naddr1…, nostr:naddr1… or zap.stream's https://zap.stream/naddr1…
 *      page address. It is saved encoded again with the wss relays on public hosts it names (at most 3, fewer where the
 *      chat events' 200 characters for a room would be passed).
 *   2. One socket a relay of that naddr, each through openvibe-shared/egress (the socket goes to the address that was
 *      checked, never a private one), no redirect. One REQ asks for kind 1311 with #a = 30311:<author>:<d> from the time
 *      we connected, and the live event itself (its p tags marked Host are the streamer). A second REQ follows the people
 *      who wrote (at most 200, asked again at most every whoMs): their kind 0 profile (name, picture) and their kind 5
 *      deletions. NIP-09 (09.md, read 2027-01-01): a deletion takes a line away only when its author wrote that line.
 *   3. Every event's signature is checked (live-post's valid); the same line from two relays comes once. A deletion that
 *      comes before its line (from a faster relay) is kept (the last 1000, by line and author) and that line never shows.
 * NIP-30 custom emoji (30.md, read 2027-01-01): ":shortcode:" with an "emoji" tag of that shortcode keeps its name in the
 * text and gets its place (code points, as Twitch); the picture's https address is its id. Nostr has no badges, colours
 * or logins: they stay empty; a writer without a profile yet is named by the start of their npub. The connection is in
 * once one relay said EOSE; it is gone when every relay is. No line is logged.
 *
 * Following the streamer (the room an nprofile): the destination names the streamer's npub (npub1…, nostr:npub1…,
 * https://zap.stream/p/npub1…, or an nprofile1… with its relays; an npub alone is read on OPENRE_CHAT_ZAPSTREAM_RELAYS,
 * and without them refused). It is saved as an nprofile (19.md) with the public wss relays that fit 200. A third REQ,
 * "live", asks for the kind 30311 events the npub signed and those that name it (#p); the newest with status live
 * whose streamer it is, is followed: its chat is asked for (CLOSE and REQ "chat" again) whenever a newer live stream
 * takes its place, so a new naddr needs no new paste. Whose stream it is, as NIP-53 says ("Proof of Agreement to
 * Participate", to keep a stranger from naming a streamer Host of their own chat): one the npub signed itself; one
 * naming it Host with its proof (the npub's signature of the SHA-256 of the a tag); or one naming it Host from a
 * publisher the operator lists (OPENRE_CHAT_ZAPSTREAM_PUBLISHERS: zap.stream signs its streams with its own key and
 * names the streamer `["p", <pubkey>, "", "host"]` without a proof, v0l/zap-stream-core overseer.rs, read 2027-01-01).
 *
 * Writing (createZapStreamWriter, OPENRE_LIVE_POST_NOSTR_CHAT): a kind 1311 line signed by the streamer's own NIP-46
 * signer (live-post's Nostr connection, made again with the right sign_event:1311), sent to the room's relays; our copy
 * is taken away with a NIP-09 deletion (sign_event:5, already asked for). Only where the connected npub is the stream's:
 * the room's npub, or a Host (else the author) of the naddr's live event, and only while that stream's newest event says
 * live (an ended one is never written to); looked up at most once a minute a live session and room, again as soon as
 * the session changes, and every try while it is not live.
 * NIP-53 sets no chat limit: 10 lines in 30 s, as the other chats without one.
 */
const crypto = require('crypto');
const dns = require('dns');
const WebSocket = require('ws');
const { createSafeLookup, isPublicAddress } = require('openvibe-shared/egress');
const { schnorr } = require('@noble/curves/secp256k1');
const { relayAddress, valid } = require('../live-post/nostr');

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const HEX64 = /^[0-9a-f]{64}$/;
const SHORTCODE = /:([A-Za-z0-9_-]{1,64}):/g;
const ROOM_MAX = 200;
const RELAYS_MAX = 3;
const SEEN_MAX = 5000;
const WRITERS_MAX = 200;
const EARLY_MAX = 1000;
// The relay's openre.chat.deleted carries at most 100 ids (relay.js LIST_MAX, the schema's maxItems): a deletion naming
// more is said in batches, or the rest would be marked gone here and never taken away anywhere.
const IDS_MAX = 100;
const str = (v, max) => (typeof v === 'string' && v && v.length <= max ? v : null);

// ── NIP-19 naddr: bech32 (BIP-173) around type-length-value fields ──
function polymod(values) {
    let chk = 1;
    for (const v of values) {
        const top = chk >>> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ v;
        for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
    }
    return chk >>> 0;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function regroup(data, from, to, pad) {
    let acc = 0;
    let bits = 0;
    const out = [];
    for (const v of data) {
        acc = (acc << from) | v;
        bits += from;
        while (bits >= to) { bits -= to; out.push((acc >> bits) & ((1 << to) - 1)); }
    }
    if (pad && bits) out.push((acc << (to - bits)) & ((1 << to) - 1));
    else if (!pad && (bits >= from || ((acc << (to - bits)) & ((1 << to) - 1)))) return null;
    return out;
}
function bech32Encode(hrp, bytes) {
    const data = regroup(bytes, 8, 5, true);
    const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
    const sum = [0, 1, 2, 3, 4, 5].map((i) => (pm >>> (5 * (5 - i))) & 31);
    return `${hrp}1${[...data, ...sum].map((v) => CHARSET[v]).join('')}`;
}
function bech32Decode(s) {
    if (s.length > 1000 || s !== s.toLowerCase()) return null;
    const at = s.lastIndexOf('1');
    if (at < 1 || s.length - at < 7) return null;
    const values = [...s.slice(at + 1)].map((c) => CHARSET.indexOf(c));
    if (values.includes(-1) || polymod([...hrpExpand(s.slice(0, at)), ...values]) !== 1) return null;
    const bytes = regroup(values.slice(0, -6), 5, 8, false);
    return bytes && { hrp: s.slice(0, at), bytes: Buffer.from(bytes) };
}

/** naddr1… (also nostr:naddr1… and https://zap.stream/naddr1…) → { kind, author, d, relays } or null. */
function parseNaddr(raw, opts = {}) {
    let s = String(raw || '').trim();
    const page = /^https:\/\/zap\.stream\/(naddr1[0-9a-z]+)\/?$/i.exec(s);
    s = (page ? page[1] : s.replace(/^nostr:/i, '')).toLowerCase();
    const b = s.startsWith('naddr1') ? bech32Decode(s) : null;
    if (!b || b.hrp !== 'naddr') return null;
    const f = { d: null, relays: [], author: null, kind: null };
    for (let i = 0; i < b.bytes.length;) {
        const [type, len] = [b.bytes[i], b.bytes[i + 1]];
        const v = b.bytes.subarray(i + 2, i + 2 + len);
        if (len === undefined || v.length !== len) return null;
        if (type === 0 && f.d === null) f.d = v.toString('utf8');
        else if (type === 1) f.relays.push(v.toString('utf8'));
        else if (type === 2 && len === 32) f.author = v.toString('hex');
        else if (type === 3 && len === 4) f.kind = v.readUInt32BE(0);
        i += 2 + len;
    }
    if (f.kind !== 30311 || !f.author || f.d === null) return null;
    f.relays = [...new Set(f.relays.map((r) => relayAddress(r, opts)).filter(Boolean))].slice(0, RELAYS_MAX);
    return f;
}
function encodeNaddr({ kind = 30311, author, d, relays = [] }) {
    const tlv = (type, v) => Buffer.concat([Buffer.from([type, v.length]), v]);
    const k = Buffer.alloc(4);
    k.writeUInt32BE(kind);
    return bech32Encode('naddr', Buffer.concat([tlv(0, Buffer.from(d, 'utf8')), ...relays.map((r) => tlv(1, Buffer.from(r, 'utf8'))), tlv(2, Buffer.from(author, 'hex')), tlv(3, k)]));
}
/**
 * npub1… / nprofile1… (also nostr:… and https://zap.stream/p/…) → { pubkey, relays } or null. An npub names no relays:
 * it gets `opts.relays` (OPENRE_CHAT_ZAPSTREAM_RELAYS); an nprofile keeps its own.
 */
function parseProfile(raw, opts = {}) {
    let s = String(raw || '').trim();
    const page = /^https:\/\/zap\.stream\/(?:p\/)?((?:npub|nprofile)1[0-9a-z]+)\/?$/i.exec(s);
    s = (page ? page[1] : s.replace(/^nostr:/i, '')).toLowerCase();
    const b = /^(npub|nprofile)1/.test(s) ? bech32Decode(s) : null;
    if (!b) return null;
    let pubkey = null;
    let relays = [];
    if (b.hrp === 'npub' && b.bytes.length === 32) [pubkey, relays] = [b.bytes.toString('hex'), opts.relays || []];
    else if (b.hrp === 'nprofile') {
        for (let i = 0; i < b.bytes.length;) {
            const [type, len] = [b.bytes[i], b.bytes[i + 1]];
            const v = b.bytes.subarray(i + 2, i + 2 + len);
            if (len === undefined || v.length !== len) return null;
            if (type === 0 && len === 32 && !pubkey) pubkey = v.toString('hex');
            else if (type === 1) relays.push(v.toString('utf8'));
            i += 2 + len;
        }
    }
    if (!pubkey) return null;
    return { pubkey, relays: [...new Set(relays.map((r) => relayAddress(r, opts)).filter(Boolean))].slice(0, RELAYS_MAX) };
}
function encodeProfile({ pubkey, relays = [] }) {
    const tlv = (type, v) => Buffer.concat([Buffer.from([type, v.length]), v]);
    return bech32Encode('nprofile', Buffer.concat([tlv(0, Buffer.from(pubkey, 'hex')), ...relays.map((r) => tlv(1, Buffer.from(r, 'utf8')))]));
}
/** A saved room: one stream (an naddr: { author, d, relays }) or the streamer followed (an nprofile: { pubkey, relays, follow }). */
function parseRoom(room, opts) {
    const a = parseNaddr(room, opts);
    if (a) return { ...a, follow: false };
    const p = /^nprofile1/.test(String(room || '')) ? parseProfile(room, opts) : null;
    return p && { ...p, follow: true };
}

/**
 * What a zap.stream destination saves as its channel_ref: the naddr again, or the streamer's nprofile, with the relays
 * that fit; null without one. `opts.relays`: where an npub alone is read.
 */
function zapRoom(raw, opts) {
    const f = parseNaddr(raw, opts);
    const p = f ? null : parseProfile(raw, opts);
    for (let n = f ? f.relays.length : p ? p.relays.length : 0; n > 0; n--) {
        const room = f ? encodeNaddr({ ...f, relays: f.relays.slice(0, n) }) : encodeProfile({ ...p, relays: p.relays.slice(0, n) });
        if (room.length <= ROOM_MAX) return room;
    }
    return null;
}

/** The hosts a live event names (its p tags marked Host), else its author. */
function hostsOf(e) {
    const named = e.tags.filter((t) => t[0] === 'p' && HEX64.test(t[1]) && /^host$/i.test(t[3] || '')).map((t) => t[1]);
    return new Set(named.length ? named : [e.pubkey]);
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
/**
 * The address of a live kind 30311 event whose streamer `pk` is (the head comment says who may say so), or null.
 * `publishers`: the keys trusted to name a Host without a proof.
 */
function followed(e, pk, publishers = []) {
    const d = (e.tags.find((t) => t[0] === 'd') || [])[1];
    if (typeof d !== 'string' || !e.tags.some((t) => t[0] === 'status' && t[1] === 'live')) return null;
    const addr = `30311:${e.pubkey}:${d}`;
    if (e.pubkey === pk) return addr;
    const host = e.tags.find((t) => t[0] === 'p' && t[1] === pk && /^host$/i.test(t[3] || ''));
    if (!host) return null;
    if (publishers.includes(e.pubkey)) return addr;
    try { return /^[0-9a-f]{128}$/.test(host[4] || '') && schnorr.verify(host[4], sha256(addr), pk) ? addr : null; } catch { return null; }
}
/** What asks for the streamer's live events: those they signed and those naming them. */
const liveFilters = (pk) => [{ kinds: [30311], authors: [pk] }, { kinds: [30311], '#p': [pk] }];

/** "hi :wave:" with ["emoji", "wave", "https://…/wave.png"] → { text: 'hi wave', emotes: [{ id: 'https://…', name: 'wave', start: 3, end: 6 }] }. */
function emojify(content, tags) {
    const pics = new Map();
    for (const t of tags) if (t[0] === 'emoji' && /^[A-Za-z0-9_-]{1,64}$/.test(t[1]) && /^https:\/\//.test(t[2] || '') && !pics.has(t[1])) pics.set(t[1], t[2]);
    const emotes = [];
    let text = '';
    let at = 0;
    let last = 0;
    for (const m of content.matchAll(SHORTCODE)) {
        if (!pics.has(m[1])) continue;
        const before = content.slice(last, m.index);
        text += before + m[1];
        at += [...before].length;
        emotes.push({ id: pics.get(m[1]).length <= 100 ? pics.get(m[1]) : m[1], name: m[1], start: at, end: at + m[1].length - 1 });
        at += m[1].length;
        last = m.index + m[0].length;
    }
    return { text: text + content.slice(last), emotes };
}

const npubOf = (pk) => `${bech32Encode('npub', Buffer.from(pk, 'hex')).slice(0, 16)}…`;
const tagged = (e, name, value) => e.tags.some((t) => t[0] === name && t[1] === value);
const shaped = (e) => Boolean(e && typeof e === 'object' && HEX64.test(e.id) && HEX64.test(e.pubkey) && Number.isInteger(e.created_at)
    && typeof e.content === 'string' && Array.isArray(e.tags) && e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string')));

/** A kind 1311 event as the relay's line; `who` the writer's profile, if one came; `hosts` the stream's hosts. */
function lineOf(e, who, hosts) {
    const { text, emotes } = emojify(e.content, e.tags);
    const reply = e.tags.find((t) => t[0] === 'e' && HEX64.test(t[1]));
    return {
        id: e.id,
        text,
        writer: { id: e.pubkey, login: null, name: (who && who.name) || npubOf(e.pubkey), color: null, picture: (who && who.picture) || null,
            badges: [], owner: hosts.has(e.pubkey) },
        emotes,
        reply_to: reply ? reply[1] : null,
        born_at: e.created_at * 1000,
    };
}

/**
 * `tls: false` and `isAllowed` (tests only) speak ws:// to fakes on loopback. A relay that has not said EOSE within
 * answerMs, or goes quiet for quietMs and then does not answer a ping within answerMs, is given up. `publishers`: the
 * keys trusted to name a followed streamer Host without a proof (OPENRE_CHAT_ZAPSTREAM_PUBLISHERS).
 */
function createZapStreamDriver({ lookup = dns.lookup, isAllowed = isPublicAddress, tls = true, WebSocketImpl = WebSocket,
    clock = { now: () => Date.now() }, answerMs = 15000, quietMs = 120000, whoMs = 5000, publishers = [] } = {}) {
    const safe = createSafeLookup({ lookup, isAllowed });
    const opts = { isAllowed, tls };

    function connect(room, on) {
        const s = parseRoom(room, opts);
        if (!s || !s.relays.length) {
            setImmediate(() => (on.ended || on.closed)('This is not a zap.stream address with its relays, so its chat is not read.'));
            return { close() {} };
        }
        // Following the streamer: no stream until their live event came (liveAt: its created_at).
        let addr = s.follow ? null : `30311:${s.author}:${s.d}`;
        let liveAt = -1;
        const first = s.follow ? 'live' : 'chat'; // the REQ whose EOSE says the connection is in
        const since = Math.floor(clock.now() / 1000);
        const seen = new Map(); // line id -> its author ('' once taken away)
        // A deletion can come (from another relay) before its line: `${line id}:${author}` kept until that line comes.
        const early = new Set();
        const writers = new Map(); // pubkey -> { name, picture, at } or null before their profile came
        let hosts = new Set([s.follow ? s.pubkey : s.author]);
        let hostsAt = -1;
        let done = false;
        let opened = false;
        let whoTimer = null;
        const sockets = [];
        const who = () => (writers.size ? ['REQ', 'who', { kinds: [0], authors: [...writers.keys()] }, { kinds: [5], authors: [...writers.keys()], since }] : null);
        const askWho = () => { whoTimer = null; const m = who(); if (m && !done) for (const x of sockets) x.send(m); };
        const meet = (pk) => {
            if (writers.has(pk)) { const w = writers.get(pk); writers.delete(pk); writers.set(pk, w); return; }
            if (writers.size >= WRITERS_MAX) writers.delete(writers.keys().next().value);
            writers.set(pk, null);
            if (!whoTimer) { whoTimer = setTimeout(askWho, whoMs); if (whoTimer.unref) whoTimer.unref(); }
        };
        const chatReq = () => ['REQ', 'chat', { kinds: [1311], '#a': [addr], since }, ...(s.follow ? [] : [{ kinds: [30311], authors: [s.author], '#d': [s.d] }])];
        const stopAll = () => { done = true; clearTimeout(whoTimer); for (const x of sockets) x.stop(); };

        function event(e) {
            if (!shaped(e)) return;
            if (e.kind === 1311) {
                // Only lines from the time we connected, as the REQ asked: a relay that ignores `since` would bring the
                // chat's history again at every reconnect (seen starts empty), out to every other chat and into polls.
                if (seen.has(e.id) || e.created_at < since || !tagged(e, 'a', addr) || !valid(e)) return;
                if (seen.size >= SEEN_MAX) seen.delete(seen.keys().next().value);
                const gone = early.delete(`${e.id}:${e.pubkey}`);
                seen.set(e.id, gone ? '' : e.pubkey);
                if (gone) return;
                meet(e.pubkey);
                on.line(lineOf(e, writers.get(e.pubkey), hosts));
            } else if (e.kind === 5) {
                const ids = [...new Set(e.tags.filter((t) => t[0] === 'e' && seen.get(t[1]) === e.pubkey).map((t) => t[1]))];
                const later = e.tags.filter((t) => t[0] === 'e' && HEX64.test(t[1]) && !seen.has(t[1])).map((t) => `${t[1]}:${e.pubkey}`);
                if ((!ids.length && !later.some((k) => !early.has(k))) || !valid(e)) return;
                for (const k of later.slice(0, EARLY_MAX)) {
                    early.delete(k);
                    if (early.size >= EARLY_MAX) early.delete(early.values().next().value);
                    early.add(k);
                }
                if (!ids.length) return;
                for (const id of ids) seen.set(id, '');
                for (let i = 0; i < ids.length; i += IDS_MAX) on.deleted({ ids: ids.slice(i, i + IDS_MAX) });
            } else if (e.kind === 0) {
                const w = writers.get(e.pubkey);
                if (w === undefined || (w && w.at >= e.created_at) || !valid(e)) return;
                let p = null;
                try { p = JSON.parse(e.content); } catch { return; }
                if (!p || typeof p !== 'object') return;
                const name = (str(p.display_name, 100) || str(p.name, 100) || '').trim() || null;
                writers.set(e.pubkey, { name, picture: /^https:\/\//.test(p.picture || '') ? str(p.picture, 500) : null, at: e.created_at });
            } else if (e.kind === 30311 && s.follow) {
                // The newest live stream that is theirs; another one newer takes its place, and its chat is asked for.
                const next = followed(e, s.pubkey, publishers);
                if (!next || e.created_at <= liveAt || !valid(e)) return;
                liveAt = e.created_at;
                hosts = new Set([s.pubkey, ...hostsOf(e)]);
                if (next === addr) return;
                addr = next;
                // The same subscription id again: NIP-01 relays put the new filters in place of the old.
                for (const x of sockets) x.send(chatReq());
            } else if (e.kind === 30311) {
                if (e.pubkey !== s.author || !tagged(e, 'd', s.d) || e.created_at <= hostsAt || !valid(e)) return;
                hosts = hostsOf(e);
                hostsAt = e.created_at;
            }
        }

        function open(url) {
            const ws = new WebSocketImpl(url, { lookup: safe, handshakeTimeout: answerMs, maxPayload: 1 << 18, followRedirects: false });
            const x = { alive: true, eose: false, asked: false, timer: null, why: null,
                send(m) { if (ws.readyState === 1) { try { ws.send(JSON.stringify(m)); } catch { /* closing */ } } },
                stop() { clearTimeout(x.timer); try { ws.terminate(); } catch { /* gone */ } } };
            const giveUp = (why) => { x.why = x.why || why; x.stop(); };
            const watch = () => {
                clearTimeout(x.timer);
                if (done) return;
                x.timer = setTimeout(() => {
                    if (!x.eose) giveUp('The Nostr relay did not answer in time.');
                    else if (x.asked) giveUp('The Nostr relay stopped answering.');
                    else { x.asked = true; try { ws.ping(); } catch { /* closing */ } watch(); }
                }, x.eose && !x.asked ? quietMs : answerMs);
                if (x.timer.unref) x.timer.unref();
            };
            ws.on('open', () => {
                if (s.follow) x.send(['REQ', 'live', ...liveFilters(s.pubkey)]);
                if (addr) x.send(chatReq());
                const m = who();
                if (m) x.send(m);
            });
            ws.on('message', (raw) => {
                let m = null;
                try { m = JSON.parse(raw.toString()); } catch { /* not NIP-01 */ }
                if (!Array.isArray(m) || done) return;
                x.asked = false;
                if (m[0] === 'EVENT') event(m[2]);
                else if (m[0] === 'EOSE' && m[1] === first && !x.eose) { x.eose = true; if (!opened) { opened = true; on.open(); } }
                else if (m[0] === 'CLOSED' && (m[1] === 'chat' || m[1] === first)) giveUp(`The Nostr relay would not send this chat${typeof m[2] === 'string' && m[2] ? ` (${m[2].slice(0, 200)})` : ''}.`);
                if (x.eose) watch();
            });
            ws.on('pong', () => { x.asked = false; if (x.eose) watch(); });
            ws.on('error', (err) => { x.why = x.why || `Could not reach the Nostr relay (${(err && (err.code || err.message)) || 'no answer'}).`; });
            ws.on('close', () => {
                x.alive = false;
                clearTimeout(x.timer);
                if (done || sockets.some((y) => y.alive)) return;
                const why = x.why || 'The Nostr relays closed the connection.';
                stopAll();
                on.closed(why);
            });
            watch();
            return x;
        }
        for (const r of s.relays) sockets.push(open(r));
        return { close: stopAll };
    }
    return { platform: 'zap-stream', connect };
}

const WRITE_LOOK_MS = 60_000;
const isLive = (e) => tagged(e, 'status', 'live');
/**
 * Of kind 30311 events, the one each address holds now (NIP-01: a replaceable event's newest replaces the rest; a relay
 * may still send the older ones). At the same second, a stream that is not live wins: live-post's ended is never
 * followed by live again at one address (nostr.js liveEvent, d = the session), so an end is never read as live.
 */
function latest(events) {
    const best = new Map();
    for (const e of events) {
        const d = e.kind === 30311 && (e.tags.find((t) => t[0] === 'd') || [])[1];
        if (typeof d !== 'string') continue;
        const k = `${e.pubkey}:${d}`;
        const had = best.get(k);
        if (!had || e.created_at > had.created_at || (e.created_at === had.created_at && isLive(had) && !isLive(e))) best.set(k, e);
    }
    return [...best.values()];
}
const NOT_LIVE = 'Your zap.stream stream is not live on Nostr now, so nothing is written there. We look again shortly.';
const NOT_YOURS = 'The Nostr account connected in Go live is not a host of this zap.stream stream, so nothing is written there.';

/**
 * The writer server/chat/relay-out.js writes zap.stream chat with; an account is { nostr: live-post's connection,
 * user_id: its pubkey }. `nostr`: server/live-post/nostr.js createNostr (its chat, unchat and query).
 */
function createZapStreamWriter({ nostr, publishers = [], clock = { now: () => Date.now() }, opts = {} }) {
    const streams = new Map(); // session + room -> { at, addr, relays, hosts }
    async function streamOf(target) {
        const { room } = target;
        const s = parseRoom(room, opts);
        if (!s || !s.relays.length) throw new Error('This is not a zap.stream address with its relays, so nothing is written there.');
        // A new live session on the same destination (same room) is a new stream: what was looked up for the last
        // one (its address, now ended) is never written to again.
        const key = `${target.session_id || ''}\n${room}`;
        const had = streams.get(key);
        if (had && clock.now() - had.at < WRITE_LOOK_MS) return had;
        streams.delete(key);
        while (streams.size >= 500) streams.delete(streams.keys().next().value);
        let got;
        if (s.follow) {
            const live = latest(await nostr.query(s.relays, liveFilters(s.pubkey))).filter((e) => followed(e, s.pubkey, publishers))
                .sort((a, b) => b.created_at - a.created_at)[0];
            got = live ? { addr: followed(live, s.pubkey, publishers), hosts: new Set([s.pubkey]) } : null;
        } else {
            const e = latest((await nostr.query(s.relays, [{ kinds: [30311], authors: [s.author], '#d': [s.d] }]))
                .filter((x) => x.pubkey === s.author && tagged(x, 'd', s.d)))[0];
            got = e && isLive(e) ? { addr: `30311:${s.author}:${s.d}`, hosts: hostsOf(e) } : null;
        }
        // Not live (yet, or any more): nothing is kept, so the next try looks again.
        if (!got) return { addr: null, hosts: new Set(), relays: s.relays };
        const out = { ...got, relays: s.relays, at: clock.now() };
        streams.set(key, out);
        return out;
    }
    async function mine(target, a) {
        const st = await streamOf(target);
        // Not live yet: not written, and tried again after a window (the relay keeps the lines).
        if (!st.addr) throw Object.assign(new Error(NOT_LIVE), { rateLimited: true });
        if (!a || !a.nostr || !st.hosts.has(a.nostr.pubkey)) throw new Error(NOT_YOURS);
        return st;
    }
    return {
        max: 500,
        links: true,
        limits: () => ({ lines: 10, perMs: 30_000 }),
        async write(target, text, a) {
            const st = await mine(target, a);
            return { id: await nostr.chat(a.nostr, st, text) };
        },
        // Our own line, by its id: a NIP-09 deletion counts only from its author, so the room's relays are all it needs.
        async remove(target, id, a) {
            const s = parseRoom(target.room, opts);
            if (!HEX64.test(String(id)) || !s || !s.relays.length || !a || !a.nostr) return false;
            await nostr.unchat(a.nostr, { relays: s.relays }, id);
            return true;
        },
    };
}

module.exports = { createZapStreamDriver, createZapStreamWriter, parseNaddr, encodeNaddr, parseProfile, encodeProfile, parseRoom, zapRoom, followed, emojify, lineOf };
