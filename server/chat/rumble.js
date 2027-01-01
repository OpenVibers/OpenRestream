'use strict';
/**
 * Rumble chat, read through Rumble's Live Stream API (https://rumble.support/help/how-to-use-rumble-s-live-stream-api,
 * "Rumble's Live Stream API", v1.1, last updated 20 Nov 2025, read 2027-01-01). The streamer makes a private address on
 * rumble.com/account/livestream-api and gives it to "trusted third parties" ("you have full reign on using and
 * implementing the Rumble Live Stream API however you want"); its JSON holds, for each of the streamer's livestreams,
 * chat.recent_messages ({ username, badges, text, created_on }). Reading only: the API has no way to write.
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

/** One of recent_messages as the relay's line. */
function lineOf(m, id) {
    const name = str(m.username);
    const born = Date.parse(m.created_on);
    return {
        id,
        text: m.text,
        writer: { id: name.toLowerCase(), login: name.toLowerCase(), name, color: null, picture: null, owner: false,
            badges: (Array.isArray(m.badges) ? m.badges : []).filter(str).map((b) => ({ id: b, version: null })) },
        emotes: [],
        reply_to: null,
        born_at: Number.isFinite(born) ? born : null,
    };
}

/** Every livestream's chat.recent_messages of an answer, oldest first, each with its id. */
function linesOf(body) {
    const out = [];
    for (const s of Array.isArray(body && body.livestreams) ? body.livestreams : []) {
        const list = s && s.chat && Array.isArray(s.chat.recent_messages) ? s.chat.recent_messages : [];
        const count = new Map();
        for (const m of list) {
            if (!m || !str(m.username) || !str(m.text)) continue;
            const base = crypto.createHash('sha256').update(JSON.stringify([String(s.id ?? ''), m.username, String(m.created_on ?? ''), m.text]))
                .digest('base64url').slice(0, 24);
            const n = count.get(base) || 0;
            count.set(base, n + 1);
            out.push(lineOf(m, n ? `${base}.${n}` : base));
        }
    }
    return out.sort((a, b) => (a.born_at || 0) - (b.born_at || 0));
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
            for (const l of linesOf(body)) {
                if (r.seen.has(l.id)) continue;
                r.seen.set(l.id, true);
                if (r.seen.size > SEEN_MAX) r.seen.delete(r.seen.keys().next().value);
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

module.exports = { createRumbleDriver, rumbleUrl, linesOf, ROOM };
