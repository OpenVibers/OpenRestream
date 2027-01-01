'use strict';
/**
 * Rumble chat, read through Rumble's Live Stream API (https://rumble.support/help/how-to-use-rumble-s-live-stream-api,
 * "Rumble's Live Stream API", v1.1, last updated 20 Nov 2025, read 2027-01-01). The streamer makes a private address on
 * rumble.com/account/livestream-api and gives it to "trusted third parties" ("you have full reign on using and
 * implementing the Rumble Live Stream API however you want"); its JSON holds, for each of the streamer's livestreams,
 * chat.recent_messages ({ username, badges, text, created_on }), chat.recent_rants (the paid ones: the same and
 * amount_cents, amount_dollars, expires_on) and watching_now. Reading only: the API has no way to write.
 *
 * The address is a secret (whoever holds it reads the streamer's followers and subs): it is sealed on the destination
 * (chat_url, like the stream key; never shown, never logged, never in an event, whose room is only ROOM) and asked of
 * the store before each poll, so a new one pasted is used at the next poll. Each poll is one request through
 * openvibe-shared/egress (server/own-server.js: https, the address that was checked, no redirect), to rumble.com only.
 *
 * Rumble gives a line no id: a line is told apart by its livestream, writer, time and text (a hash of them; the same
 * words by the same person in the same second twice in one list are "<hash>.1" the second time). The ids seen are kept
 * for the room (the destination) for the process, so a reconnect sends nothing twice; on a room's first poll only the
 * lines of the last BACKLOG_S seconds by Rumble's own clock ("now") are sent, older ones are only remembered. The
 * documents state no limit: one request every pollMs while it answers; a failure closes, and the relay's growing pause
 * comes before the next. Rumble says nothing of lines taken away, pictures, colours, emotes or replies: none are taken
 * (a line taken away there stays here). Badges are Rumble's own names ("admin", "premium", "whale-blue"). No line is
 * logged.
 *
 * A rant (a paid line) is a line of its own: its text starts with its amount in dollars ("Rant $5: …"; Rumble gives it
 * in US dollars only), it carries a badge { id: 'rant', version: <amount in cents> } a chat can show it apart by, and
 * its id is told apart from a plain line's. The same words by the same person at the same time in recent_messages are
 * that rant again, and are left out. The events have no field for an amount yet, so it travels in these two places.
 * The viewers are the sum of watching_now of the livestreams that are live (none live: 0, not live), sent to the
 * relay's status (on.viewers) after each answer.
 */
const crypto = require('crypto');
const { publicHttps, ownRequest } = require('../own-server');

const HOSTS = new Set(['rumble.com', 'www.rumble.com']);
const ROOM = 'live-stream-api';
const BACKLOG_S = 30;
const SEEN_MAX = 1000;
const ROOMS_MAX = 5000;
const URL_MAX = 2000;
const ANSWER_MAX = 1 << 20;
const str = (v) => (typeof v === 'string' && v ? v : null);
const GONE = 'Rumble no longer takes this Live Stream API address. Make a new one on rumble.com/account/livestream-api and paste it on this destination.';

/** A Live Stream API address as Rumble gives it (https://rumble.com/…); null for anything else. `net`: the tests' resolver rule. */
function rumbleUrl(raw, net = {}) {
    const s = String(raw || '').trim();
    if (!s || s.length > URL_MAX) return null;
    const u = publicHttps(s, net);
    return u && HOSTS.has(u.hostname.toLowerCase()) && !u.hash ? u.href : null;
}

/** A rant's amount in cents (amount_cents, else amount_dollars), or null when it gives none. */
function centsOf(m) {
    const c = Number(m.amount_cents);
    if (Number.isInteger(c) && c > 0) return c;
    const d = Math.round(Number(m.amount_dollars) * 100);
    return Number.isInteger(d) && d > 0 ? d : null;
}

/** "$5" or "$5.50". */
const dollars = (c) => `$${c % 100 ? (c / 100).toFixed(2) : String(c / 100)}`;

/** One of recent_messages (or of recent_rants, with its amount in cents or null) as the relay's line. */
function lineOf(m, id, cents) {
    const name = str(m.username);
    const born = Date.parse(m.created_on);
    const badges = (Array.isArray(m.badges) ? m.badges : []).filter(str).map((b) => ({ id: b, version: null }));
    const rant = cents !== undefined;
    return {
        id,
        text: rant ? `Rant${cents ? ` ${dollars(cents)}` : ''}${str(m.text) ? `: ${m.text}` : ''}` : m.text,
        writer: { id: name.toLowerCase(), login: name.toLowerCase(), name, color: null, picture: null, owner: false,
            badges: rant ? [{ id: 'rant', version: cents ? String(cents) : null }, ...badges] : badges },
        emotes: [],
        reply_to: null,
        born_at: Number.isFinite(born) ? born : null,
    };
}

/**
 * Every livestream's chat.recent_messages and recent_rants of an answer, oldest first, each with its id. The ids of the
 * plain copies left out for being a rant go in `twins` (a Set) when one is given: a rant leaves recent_rants when it
 * expires while its copy can stay in recent_messages, and that copy is the rant again, never a new line.
 */
function linesOf(body, twins = null) {
    const out = [];
    const hash = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 24);
    for (const s of Array.isArray(body && body.livestreams) ? body.livestreams : []) {
        const chat = (s && s.chat) || {};
        const count = new Map();
        const once = (base) => { const n = count.get(base) || 0; count.set(base, n + 1); return n ? `${base}.${n}` : base; };
        const said = (m) => [String(s.id ?? ''), m.username, String(m.created_on ?? ''), String(m.text ?? '')];
        const ranted = new Set();
        for (const m of Array.isArray(chat.recent_rants) ? chat.recent_rants : []) {
            if (!m || !str(m.username)) continue;
            const cents = centsOf(m);
            ranted.add(JSON.stringify(said(m)));
            // 'r' and 23 characters of another hash: never a plain line's id.
            out.push(lineOf(m, once(`r${hash(['rant', ...said(m), cents]).slice(0, 23)}`), cents));
        }
        for (const m of Array.isArray(chat.recent_messages) ? chat.recent_messages : []) {
            if (!m || !str(m.username) || !str(m.text)) continue;
            const id = once(hash(said(m)));
            if (!ranted.has(JSON.stringify(said(m)))) out.push(lineOf(m, id));
            else if (twins) twins.add(id);
        }
    }
    return out.sort((a, b) => (a.born_at || 0) - (b.born_at || 0));
}

/**
 * The viewers of an answer: the sum of watching_now of its live livestreams; none live is 0, not live; null when one of
 * the live ones does not say its number (a sum without it would be too few, said as if known).
 */
function viewersOf(list) {
    const live = list.filter((s) => s && s.is_live !== false);
    if (!live.length) return { count: 0, live: false };
    const w = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);
    const counts = live.map((s) => w(s.watching_now));
    return counts.every((n) => Number.isInteger(n) && n >= 0) ? { count: counts.reduce((a, b) => a + b, 0), live: true } : null;
}

/**
 * `urlOf(target)` answers the destination's sealed address, opened (store.outputs.chatUrlOf). `request` and `net` are
 * server/own-server.js's request and the tests' resolver, rule and plain http.
 */
function createRumbleDriver({ urlOf = async () => null, request = ownRequest, net = {}, pollMs = 5000, timeoutMs = 10000,
    clock = { now: () => Date.now() } } = {}) {
    const rooms = new Map(); // destination id -> { seen: Map of line ids, primed }

    function roomOf(key) {
        let r = rooms.get(key);
        if (!r) {
            if (rooms.size >= ROOMS_MAX) rooms.delete(rooms.keys().next().value);
            r = { seen: new Map(), primed: false };
            rooms.set(key, r);
        }
        return r;
    }

    function connect(room, on, target = {}) {
        let done = false;
        let open = false;
        let timer = null;
        const r = roomOf(target.destination_id || room);
        const close = (why) => { clearTimeout(timer); if (!done) { done = true; on.closed(why); } };

        async function poll() {
            if (done) return;
            const url = rumbleUrl(await urlOf(target), net);
            if (done) return;
            if (!url) return close('No Rumble Live Stream API address is saved on this destination.');
            let res;
            try {
                res = await request(url, { ...net, timeoutMs, max: ANSWER_MAX });
            } catch (err) {
                // Only the error's code: a message could carry the address.
                return close(`Could not reach Rumble's Live Stream API (${err && err.code === 'ETIMEDOUT' ? 'no answer in time' : (err && err.code) || 'no answer'}).`);
            }
            if (done) return;
            const body = res.json;
            if ([401, 403, 404, 410].includes(res.status)) return close(GONE);
            if (res.status === 429) return close('Rumble asked us to ask less often.');
            if (res.status !== 200) return close(`Rumble's Live Stream API answered ${res.status}.`);
            if (!body || typeof body !== 'object' || !Array.isArray(body.livestreams)) return close('This address did not answer as Rumble\'s Live Stream API does.');
            const nowS = Number(body.now);
            const since = (Number.isFinite(nowS) && nowS > 0 ? nowS * 1000 : clock.now()) - BACKLOG_S * 1000;
            if (!open) { open = true; on.open(); }
            if (on.viewers) on.viewers(viewersOf(body.livestreams));
            const twins = new Set();
            const lines = linesOf(body, twins);
            // A rant's plain copy is that rant: seen with it, so it is not a new line once the rant has expired.
            const see = (id) => { r.seen.set(id, true); if (r.seen.size > SEEN_MAX) r.seen.delete(r.seen.keys().next().value); };
            for (const id of twins) if (!r.seen.has(id)) see(id);
            for (const l of lines) {
                if (r.seen.has(l.id)) continue;
                see(l.id);
                if (r.primed || (l.born_at !== null && l.born_at >= since)) on.line(l);
                if (done) return;
            }
            r.primed = true;
            timer = setTimeout(() => poll().catch(() => close('Could not read the Rumble chat.')), pollMs);
            if (timer.unref) timer.unref();
        }
        setImmediate(() => poll().catch(() => close('Could not read the Rumble chat.')));
        return { close() { done = true; clearTimeout(timer); } };
    }
    return { platform: 'rumble', connect };
}

module.exports = { createRumbleDriver, rumbleUrl, linesOf, viewersOf, ROOM };
