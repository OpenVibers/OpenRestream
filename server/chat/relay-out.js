'use strict';
/**
 * One chat everywhere (design "One system for every outside platform", step 5, RELAYOUT): a line OpenVibe.Chat cleared
 * goes to every OTHER platform of the same stream whose destination has chat_write on, once. A line said on OpenVibe also
 * goes to each Twitch, Kick and YouTube destination with chat_write off (target.chat_write false): Chat sends such lines
 * only while the streamer has one chat everywhere on, so that switch is not asked for a second time. A destination that
 * names no channel writes in the owner's own connected account's (store.outputs.chatWriteTargets); two destinations on
 * the same channel get a line once.
 *
 *   offer(line)   { id: '<born platform>:<its id>', stream_id, born_on: 'openvibe' | platform, text,
 *                   writer: { id, name, bot, picture }, emotes: [{ name, start, end }], reply_to_name, picture_url,
 *                   may_go_out, echo }
 *     Chat's answer decides: without may_go_out === true nothing goes (held, hidden, deleted, slurs and what the
 *     platform forbids, whatever the streamer's own nudge says). Commands (! or /) and bot lines stay home. A line
 *     never goes back to the platform it was born on, and an id offered twice (Live or Chat restarted) goes once.
 *   deleted(ids)  a line waiting is dropped; a copy already out is deleted where the platform and the right allow.
 *   deletedFrom({ stream_id, platform, writer_id, writer_login } | { stream_id, platform, all: true })
 *                 the platform took a person's lines away (a ban or timeout) or all of them (a clear): the same for
 *                 every line of theirs born there for that stream, waiting or out.
 *   isEcho(target, line)  the reader asks: is this our own copy coming back? Known by the id the platform gave us,
 *                 else by our account plus the exact text within a minute; each copy is recognised once, so
 *                 somebody typing the same words is a real line. The reader marks it echo: Chat hides it and it
 *                 is never offered again.
 *
 * Names: Twitch, Kick, YouTube and Telegram take no name for each line, so one line from the streamer's connected account,
 * "alex (Twitch): hello", emotes as their names, a reply as "→ name". Where a platform takes a name and picture for each
 * line (Discord's webhooks), the line goes as the person, "alex · Twitch" with their picture; a gathered line goes
 * under the place's own name. Limits are each platform's own with room to
 * spare; when more waits than fits, the lines are gathered into one ("3 people: …") instead of lost, and
 * OpenVibe's own people go first. Accounts come from `accounts.forDestination(target)`; without one the platform
 * says "Not connected" and nothing is written; a sign-in the platform refused (401) is marked "connect again" at once
 * (`accounts.refused(account)`). Without an account, `accounts.chatNeed(target)` says why (not_connected, no_right,
 * connect_again, other_channel): it is the status's `connect`, and connectLine() makes one plain line of them for the
 * stream page and the API. A paid line the relay read (`paid(id, paid)`, kept for the last SEEN_MAX of them) is named
 * in words where it goes, as no chat written to has a field for it: "alex (Twitch): gave 500 bits: hi",
 * "bob (Rumble): $5.00 rant: hi". Lines are never logged.
 */
const catalogue = require('../catalogue');
const { goneWords, placeWrites } = require('./places');
const { paidWords } = require('./paid');

const ECHO_MS = 60_000;
const COPY_MS = 10 * 60_000;
const QUEUE_MAX = 200;
const ACCOUNT_RETRY_MS = 5000;
const SEEN_MAX = 5000;
const NAME_MAX = 25;
// What the reader keeps of a line (server/chat/relay.js TEXT_MAX, UTF-16 units): a longer copy would come back cut and
// no longer be known as ours by its text.
const READ_MAX = 500;
// Where the owner's connected account is the room when the destination names none (store.outputs ROOM_OF_ACCOUNT).
const ACCOUNT_ROOMS = new Set(['twitch', 'kick', 'youtube']);
// A destination writes where the catalogue allows it; a chat place as server/chat/places.js placeWrites says.
const mayWrite = (t) => (t.place === true ? placeWrites(t.platform) : catalogue.can(t.platform, 'chat_write'));
const channelKey = (t) => `${t.platform}:${String(t.room).toLowerCase().replace(/[^a-z0-9]/g, '')}`;

const placeName = (p) => (p === 'openvibe' ? 'OpenVibe' : (catalogue.entry(p) || {}).name || p);
const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0]);
const NEED = {
    not_connected: (p) => `Connect your ${p} account in Go live: OpenVibe writes your chat there as you.`,
    no_right: (p) => `Connect ${p} again in Go live and allow chat: the account was connected without it.`,
    connect_again: (p) => `${p} took the sign-in back: connect ${p} again in Go live.`,
    other_channel: (p) => `The connected ${p} account is not the channel this destination names: connect that channel's account in Go live.`,
    // Owncast has no account to connect: the streamer pastes an access token on the destination (not a Go live account).
    no_token: (p) => `Paste an access token from ${p}'s admin (Integrations, Access tokens, allowed to send chat messages) on the destination, so OpenVibe can write your chat there.`,
    // A chat place whose webhook or bot token the platform no longer takes: a new one is pasted on the place.
    place_gone: (p, platform) => goneWords(platform),
    // zap.stream writing is not switched on here (OPENRE_LIVE_POST_NOSTR_CHAT).
    writes_off: (p) => `OpenVibe does not write in ${p} chat on this server yet.`,
};
// zap.stream is written with the person's own Nostr signer, connected in Go live's live post, not a platform account.
const NOSTR_NEED = {
    not_connected: () => 'Connect Nostr in Go live and allow chat: OpenVibe writes your zap.stream chat with your own signer.',
    no_right: () => 'Connect Nostr again in Go live and allow chat: your signer was asked for live posts only.',
    connect_again: () => 'Connect Nostr again in Go live: your signer no longer answers.',
    other_channel: () => 'The Nostr account connected in Go live is not the npub this destination names: connect that account.',
};
const needWords = (why, platform) => (platform === 'zap-stream' && NOSTR_NEED[why] ? NOSTR_NEED[why]() : NEED[why](placeName(platform), platform));

/**
 * One plain line for the stream page and GET /api/v1/streams/:id from the write statuses ({ platform, connect }): which
 * accounts to connect so that OpenVibe can write the chat there, or null when none is missing.
 */
function connectLine(statuses) {
    const need = (statuses || []).filter((s) => s && NEED[s.connect] && !['no_token', 'place_gone', 'writes_off'].includes(s.connect));
    if (!need.length) return null;
    const names = [...new Set(need.map((s) => (s.platform === 'zap-stream' ? 'Nostr' : placeName(s.platform))))];
    if (need.every((s) => s.connect === 'other_channel')) return `Connect the ${and(names)} account${names.length > 1 ? 's' : ''} of the channel${names.length > 1 ? 's' : ''} your destinations name, in Go live, so OpenVibe can write your chat there.`;
    return `Connect your ${and(names)} account${names.length > 1 ? 's' : ''} in Go live, with chat, so OpenVibe can write your chat there.`;
}
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => [...s].slice(0, n).join('');
const writerName = (l) => (l.writer && typeof l.writer === 'object' ? l.writer.name : null);
const picture = (l) => (l.writer && typeof l.writer === 'object' && /^https:\/\/\S+$/.test(l.writer.picture || '') ? l.writer.picture : null);

/** The text with each emote as its name (places count code points), a reply as "→ name", a picture only as a link. */
function render(line, links) {
    const chars = [...String(line.text || '')];
    const emotes = (Array.isArray(line.emotes) ? line.emotes : []).filter((e) => e && typeof e === 'object');
    for (const e of [...emotes].sort((a, b) => b.start - a.start)) {
        if (Number.isInteger(e.start) && Number.isInteger(e.end) && e.end >= e.start && e.name) chars.splice(e.start, e.end - e.start + 1, e.name);
    }
    let text = oneLine(chars.join(''));
    const paid = paidWords(line.paid);
    if (paid) text = `${paid}: ${text}`;
    if (line.reply_to_name) text = `→ ${clip(oneLine(line.reply_to_name), NAME_MAX)} ${text}`;
    if (links && /^https:\/\//.test(line.picture_url || '')) text += ` ${line.picture_url}`;
    return text;
}

// `plain` (Twitch: its simulcast rules want no other service named or linked in a chat there): the name alone, and a link
// in the text becomes "[link]".
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|tv|gg|io|live|chat|stream|video|me|co|app|dev|be|link|ly)\b(?:\/\S*)?/gi;
const named = (line, { links, plain }) => {
    const text = render(line, links && !plain);
    return `${clip(oneLine(writerName(line)), NAME_MAX) || 'someone'}${plain ? '' : ` (${placeName(line.born_on)})`}: ${plain ? text.replace(LINK, '[link]') : text}`;
};
/** At most `max` UTF-16 units (never more code points either), a pair never split, "…" when cut. */
function cut(s, max) {
    if (s.length <= max) return s;
    let out = '';
    for (const c of s) { if (out.length + c.length > max - 1) break; out += c; }
    return `${out}…`;
}

/** As many waiting lines as fit in one platform line: { text, used, as } (as: the person, where the platform takes names). */
function gather(queue, writer) {
    const max = Math.min(writer.max, READ_MAX);
    const one = (l) => (writer.names
        ? { text: cut(render(l, writer.links), max), used: 1, as: { name: `${clip(oneLine(writerName(l)), NAME_MAX) || 'someone'} · ${placeName(l.born_on)}`, picture: picture(l) } }
        : { text: cut(named(l, writer), max), used: 1 });
    if (queue.length === 1) return one(queue[0]);
    let used = 0;
    let body = '';
    for (const l of queue) {
        const next = body ? `${body} · ${named(l, writer)}` : named(l, writer);
        const people = new Set(queue.slice(0, used + 1).map(writerName)).size;
        if (used && `${people} people: ${next}`.length > max) break;
        body = next;
        used++;
    }
    if (used === 1) return one(queue[0]);
    const people = new Set(queue.slice(0, used).map(writerName)).size;
    return { text: cut(people > 1 ? `${people} people: ${body}` : body, max), used };
}

function createRelayOut({ writers = {}, accounts = { forDestination: async () => null }, clock = { now: () => Date.now() }, log = console }) {
    const now = () => clock.now();
    const dests = new Map(); // destination id -> { target, queue, sent, echoes, ids, … }
    const seen = new Map(); // line id -> at (once)
    const paidOf = new Map(); // line id -> what the relay read it was paid with
    const copies = new Map(); // line id -> { at, list: [{ d, id }] }
    const gone = new Map(); // line ids deleted -> { at, streams: the streams it was deleted on, null for every stream }
    const running = new Set();

    const setError = (d, text) => {
        d.error = text;
        d.lastError = { text, at: now() };
    };
    // Oldest first (a Map keeps the order things were put in), so the first young one ends the pruning.
    const prune = (map, ms) => { const t = now(); for (const [k, v] of map) if (t - (typeof v === 'number' ? v : v.at) > ms) map.delete(k); else break; };

    function sync(targets) {
        const want = new Map();
        // A destination with no room stays listed (it writes nothing) so that its status can say which account to connect.
        for (const t of targets) if (writers[t.platform] && mayWrite(t) && (t.room || ACCOUNT_ROOMS.has(t.platform))) want.set(t.destination_id, t);
        for (const [id, d] of dests) if (!want.has(id) || want.get(id).room !== d.target.room) dests.delete(id);
        for (const [id, target] of want) {
            if (dests.has(id)) { dests.get(id).target = target; continue; }
            dests.set(id, { target, queue: [], sent: [], echoes: [], ids: new Map(), busy: false, timer: null,
                error: null, lastError: null, connect: null, written: 0, gathered: 0, dropped: 0 });
        }
    }

    function offer(line) {
        if (!line || line.may_go_out !== true || line.echo === true || !line.id || !line.stream_id || !line.born_on) return 0;
        if (!oneLine(line.text) || line.writer?.bot === true || /^[!/]/.test(oneLine(line.text))) return 0;
        if (seen.has(line.id) || isGone(line)) return 0;
        seen.set(line.id, now());
        while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
        if (paidOf.has(line.id)) { line = { ...line, paid: paidOf.get(line.id) }; paidOf.delete(line.id); }
        let n = 0;
        const home = line.born_on === 'openvibe';
        const channels = new Set();
        for (const d of dests.values()) {
            if (d.target.stream_id !== line.stream_id || d.target.platform === line.born_on) continue;
            // chat_write off: only what was said on OpenVibe (Chat's own switch said yes to it).
            if (d.target.chat_write === false && !home) continue;
            if (d.target.room) {
                if (channels.has(channelKey(d.target))) continue;
                channels.add(channelKey(d.target));
            }
            const at = home ? d.queue.findIndex((l) => l.born_on !== 'openvibe') : -1;
            d.queue.splice(at < 0 ? d.queue.length : at, 0, line);
            if (d.queue.length > QUEUE_MAX) {
                const outside = d.queue.findIndex((l) => l.born_on !== 'openvibe');
                d.queue.splice(outside < 0 ? 0 : outside, 1);
                d.dropped++;
            }
            n++;
            pump(d);
        }
        return n;
    }

    function pump(d) {
        if (d.busy || !d.queue.length || !dests.has(d.target.destination_id)) return;
        d.busy = true;
        const p = send(d).catch((err) => log.warn(`[chat-out] ${d.target.platform} ${d.target.destination_id}: ${err && err.message}`))
            .finally(() => { d.busy = false; running.delete(p); });
        running.add(p);
    }

    async function send(d) {
        const writer = writers[d.target.platform];
        while (d.queue.length && dests.get(d.target.destination_id) === d) {
            let account;
            try {
                account = await accounts.forDestination(d.target);
            } catch {
                // Not "not connected" and not fine either: the lines wait and we ask again shortly.
                setError(d, `Could not check the connected ${placeName(d.target.platform)} account; the lines wait and we try again.`);
                later(d, ACCOUNT_RETRY_MS);
                return;
            }
            if (!account) {
                const why = accounts.chatNeed ? await Promise.resolve(accounts.chatNeed(d.target)).catch(() => null) : null;
                d.connect = NEED[why] ? why : null;
                setError(d, NEED[why] ? needWords(why, d.target.platform)
                    : `Not connected: sign in to ${placeName(d.target.platform)} from Go live to let OpenVibe write in that chat.`);
                d.dropped += d.queue.length;
                d.queue.length = 0;
                return;
            }
            const { lines: limit, perMs, why } = writer.limits(account);
            if (!(limit > 0)) {
                // Nothing may go there now (YouTube's day is used up): said plainly, and nothing kept for hours.
                setError(d, why || `${placeName(d.target.platform)} takes no lines now.`);
                d.dropped += d.queue.length;
                d.queue.length = 0;
                return;
            }
            const t = now();
            d.sent = d.sent.filter((x) => t - x < perMs);
            if (d.sent.length >= limit) {
                later(d, Math.max(50, perMs - (t - d.sent[0])));
                return;
            }
            const batch = d.queue.length > limit - d.sent.length ? gather(d.queue, writer) : gather(d.queue.slice(0, 1), writer);
            const lines = d.queue.splice(0, batch.used);
            d.sent.push(t);
            // Known before the platform answers: a slow answer can come after the copy was already read back.
            const echo = { text: batch.text, sender: String(account.user_id ?? ''), login: String(account.login || '').toLowerCase(), bot: account.bot_echo === true, at: t };
            d.echoes.push(echo);
            let res;
            try {
                res = await writer.write(d.target, batch.text, account, batch.as);
            } catch (err) {
                setError(d, String((err && err.message) || 'The line was not written.').slice(0, 300));
                if (err && err.rateLimited) {
                    // The platform refused it (429), so it was not posted: it waits again, unless it was deleted
                    // meanwhile, and nothing more is written until the whole window has passed.
                    d.echoes = d.echoes.filter((e) => e !== echo);
                    d.queue.unshift(...lines.filter((l) => !isGone(l)));
                    d.sent = Array(limit).fill(now());
                    continue;
                }
                if (err && err.signInGone) {
                    // The platform took the sign-in back (401): the account says "connect again" now, and the lines
                    // waiting here cannot go anywhere either, so the plain words stay the last error.
                    d.dropped += lines.length + d.queue.length;
                    d.queue.length = 0;
                    d.echoes = d.echoes.filter((e) => e !== echo);
                    if (accounts.refused) await Promise.resolve(accounts.refused(account)).catch((e) => log.warn(`[chat-out] ${d.target.platform}: could not mark the sign-in (${e && e.message})`));
                    return;
                }
                // Not tried again: a timeout may have posted it, and a second copy is worse than one line missing.
                d.dropped += lines.length;
                continue;
            }
            d.error = null;
            d.connect = null;
            d.written += lines.length;
            if (lines.length > 1) d.gathered += lines.length;
            if (!res || !res.id) continue;
            d.ids.set(String(res.id), now());
            for (const l of lines) copies.set(l.id, { at: now(), line: l, list: [...((copies.get(l.id) || {}).list || []), { d, id: String(res.id) }] });
            if (lines.some((l) => isGone(l))) removeCopy(d, String(res.id));
        }
    }

    function later(d, ms) {
        clearTimeout(d.timer);
        d.timer = setTimeout(() => pump(d), ms);
        if (d.timer.unref) d.timer.unref();
    }

    /**
     * An app's own line (POST /api/v1/streams/:id/chat) in each writable chat of the stream, now or not at all:
     * { text, as: 'streamer' | a name, to: [platform] } -> [{ platform, destination_id, sent: true, id } | { …, sent: false, why }].
     * It shares each platform's limit with the relayed lines, is never queued (the app asked now), and its copy coming
     * back is an echo like theirs. The platform's own rules hold as for relayed lines: no link where it is `plain`
     * (Twitch), a name of its own where it takes `names`, nothing when its limit says no lines now.
     */
    async function say({ stream_id: streamId, text, as, to = null }) {
        // An app's line goes only where chat_write is on (a destination listed for OpenVibe's own lines alone takes none).
        const list = [...dests.values()].filter((d) => d.target.stream_id === streamId && d.target.chat_write !== false && (!to || to.includes(d.target.platform)));
        return await Promise.all(list.map((d) => sayOne(d, oneLine(text), as)));
    }

    async function sayOne(d, body, as) {
        const place = placeName(d.target.platform);
        const base = { platform: d.target.platform, destination_id: d.target.destination_id };
        const held = (why) => ({ ...base, sent: false, why });
        const writer = writers[d.target.platform];
        let account;
        try {
            account = await accounts.forDestination(d.target);
        } catch {
            return held(`Could not check the connected ${place} account; try again in a few seconds.`);
        }
        if (!account) return held(`Not connected: sign in to ${place} from Go live to let OpenVibe write in that chat.`);
        const { lines: limit, perMs, why: none } = writer.limits(account);
        if (!(limit > 0)) return held(none || `${place} takes no lines now.`);
        const t = now();
        d.sent = d.sent.filter((x) => t - x < perMs);
        if (d.sent.length >= limit) return held(`${place} is busy: too many lines in the last ${perMs / 1000} s. Try again in ${Math.ceil((perMs - (t - d.sent[0])) / 1000)} s.`);
        const words = writer.plain ? body.replace(LINK, '[link]') : body;
        const name = as === 'streamer' ? null : clip(oneLine(as), NAME_MAX);
        const text = cut(!name || writer.names ? words : `${name}: ${words}`, Math.min(writer.max, READ_MAX));
        d.sent.push(t);
        const echo = { text, sender: String(account.user_id ?? ''), login: String(account.login || '').toLowerCase(), bot: account.bot_echo === true, at: t };
        d.echoes.push(echo);
        let res;
        try {
            res = await writer.write(d.target, text, account, name && writer.names ? { name, picture: null } : undefined);
        } catch (err) {
            const why = String((err && err.message) || 'The line was not written.').slice(0, 300);
            setError(d, why);
            if (err && err.rateLimited) {
                // Refused, so not posted: no echo to wait for, and nothing more goes there until the window has passed.
                d.echoes = d.echoes.filter((e) => e !== echo);
                d.sent = Array(limit).fill(now());
            }
            return held(why);
        }
        d.error = null;
        d.written++;
        if (res && res.id) d.ids.set(String(res.id), now());
        return { ...base, sent: true, id: res && res.id ? String(res.id) : null };
    }

    function removeCopy(d, id) {
        const writer = writers[d.target.platform];
        if (!writer.remove) return;
        const p = accounts.forDestination(d.target).then((a) => a && writer.remove(d.target, id, a))
            .catch((err) => setError(d, String((err && err.message) || 'The copy was not deleted.').slice(0, 300)))
            .finally(() => running.delete(p));
        running.add(p);
    }

    /**
     * `stream` (the chat API, for a caller who may act on that stream alone): only that stream's lines and copies go,
     * and the same id on another stream is still offered. Without it (the platform's own deletion, OpenVibe.Chat for
     * every stream) the id goes everywhere.
     */
    function deleted(ids, { stream_id: stream = null } = {}) {
        const set = new Set((ids || []).filter(Boolean));
        const ours = (l) => !stream || (l && l.stream_id === stream);
        for (const id of set) {
            const was = gone.get(id);
            const streams = !stream || (was && !was.streams) ? null : new Set([...(was ? was.streams : []), stream]);
            gone.delete(id); // a Map keeps the order things were put in: this one is now the youngest
            gone.set(id, { at: now(), streams });
        }
        prune(gone, COPY_MS);
        for (const d of dests.values()) d.queue = d.queue.filter((l) => !set.has(l.id) || !ours(l));
        for (const id of set) {
            const c = copies.get(id);
            if (!c || !ours(c.line)) continue;
            for (const x of c.list) if (dests.get(x.d.target.destination_id) === x.d) removeCopy(x.d, x.id);
            copies.delete(id);
        }
        prune(copies, COPY_MS);
    }
    const isGone = (l) => { const g = gone.get(l.id); return Boolean(g && (!g.streams || g.streams.has(l.stream_id))); };

    /** The platform took a person's lines (writer_id / writer_login) or all lines (all) of a stream away. */
    function deletedFrom(what) {
        if (!what || !what.stream_id || !what.platform) return;
        const id = what.writer_id ? String(what.writer_id) : null;
        const login = what.writer_login ? String(what.writer_login).toLowerCase() : null;
        if (what.all !== true && !id && !login) return;
        const theirs = (l) => l && l.stream_id === what.stream_id && l.born_on === what.platform && (what.all === true
            || (id && l.writer && String(l.writer.id ?? '') === id)
            || (login && l.writer && String(l.writer.login || '').toLowerCase() === login));
        const ids = new Set();
        for (const d of dests.values()) for (const l of d.queue) if (theirs(l)) ids.add(l.id);
        for (const [lineId, c] of copies) if (theirs(c.line)) ids.add(lineId);
        if (ids.size) deleted([...ids]);
    }

    function isEcho(target, line) {
        const d = target && dests.get(target.destination_id);
        if (!d || !line) return false;
        const t = now();
        d.echoes = d.echoes.filter((e) => t - e.at < ECHO_MS);
        prune(d.ids, COPY_MS);
        if (line.id && d.ids.has(String(line.id))) {
            d.ids.delete(String(line.id));
            const i = d.echoes.findIndex((e) => e.text === line.text);
            if (i >= 0) d.echoes.splice(i, 1);
            return true;
        }
        const w = line.writer || {};
        const i = d.echoes.findIndex((e) => e.text === line.text
            && ((e.sender && String(w.id ?? '') === e.sender) || (e.login && String(w.login || '').toLowerCase() === e.login)
                // Owncast gives no id and no login for our token's user: the same text from a bot, within the minute, once.
                || (e.bot && Array.isArray(w.badges) && w.badges.some((b) => b && b.id === 'bot'))));
        if (i < 0) return false;
        d.echoes.splice(i, 1);
        return true;
    }

    return {
        sync,
        offer,
        say,
        deleted,
        deletedFrom,
        isEcho,
        paid(id, p) { paidOf.delete(id); paidOf.set(id, p); while (paidOf.size > SEEN_MAX) paidOf.delete(paidOf.keys().next().value); },
        pumpAll: () => { for (const d of dests.values()) pump(d); },
        stopAll: () => { for (const d of dests.values()) clearTimeout(d.timer); dests.clear(); },
        flush: async () => { while (running.size) await Promise.all([...running]); },
        status: () => [...dests.values()].map((d) => ({
            destination_id: d.target.destination_id, stream_id: d.target.stream_id, platform: d.target.platform,
            state: d.error ? 'error' : 'ready', error: d.error, connect: d.connect,
            last_error: d.lastError && { text: d.lastError.text, at: new Date(d.lastError.at).toISOString() },
            waiting: d.queue.length, written: d.written, gathered: d.gathered, dropped: d.dropped,
            ...(writers[d.target.platform].quota ? { quota: writers[d.target.platform].quota() } : {}),
        })),
    };
}

module.exports = { createRelayOut, render, gather, placeName, connectLine };
