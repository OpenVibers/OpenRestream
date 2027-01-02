'use strict';
/**
 * The chat of outside platforms (design "One system for every outside platform", step ORRELAY): one driver a
 * platform, one bridge a (live session, destination), every line out to OpenVibe.Events. Moved from OpenVibe.Live
 * server/integrations/chat-relay-service.js (00cd997f), which keeps running until it is switched off there.
 *
 * A driver is { connect(room, on) -> { close() } } and calls
 *   on.open(note?)             joined the room; the backoff starts again from the base (note: a plain-words warning
 *                              that stays on the status while connected, as Telegram's privacy mode)
 *   on.line(line)              { id, text, writer: { id, login, name, color, picture, badges, owner }, emotes,
 *                              reply_to, born_at, paid?, gift?, member_months? } (the last three: server/chat/paid.js)
 *   on.deleted(what)           { ids } one or more lines, { writer_id, writer_login } one person, { all: true }
 *   on.closed(error)           the connection went away (error in plain words); the relay reconnects, Live's
 *                              backoff: base, ×1.5 a failure, at most the max
 *   on.ended(error)            the driver gave up for this session (YouTube's page after 5 tries): stopped, no reconnect
 *   on.viewers(v)              { count, live } the platform's own viewer count (Kick), null when it is not known
 * and is given the whole target as a third argument (the YouTube driver asks for the owner's sign-in with it).
 * The relay runs in the session coordinator while it holds the lease, so one process reads each chat, and a
 * destination is read for its newest live session only (Live's relay could hold two bridges for one channel and
 * doubled every line). Lines are never logged; a bridge keeps counts and the last error only.
 *
 * Events (source openre, visibility internal: OpenVibe.Chat decides what is shown and what may go out):
 *   openre.chat.message   one line                          subject chat_line "<platform>:<platform's id>"
 *   openre.chat.deleted   the platform took lines away      subject destination
 *   openre.chat.status    connected | reconnecting | stopped, with the error in plain words   subject destination
 */
const catalogue = require('../catalogue');   // may this platform's chat be read: the one list says so
const { TYPES } = require('../events');
const { marksOf, forChat } = require('./paid');

const TEXT_MAX = 500;
const LIST_MAX = 100;
const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);

/**
 * A driver's line as the event carries it: bounded strings and lists, a born_at in ISO. Null when it has no text.
 * iso (OPENRE_CHAT_PAID_ISO4217): a paid amount in ISO 4217's digits; else in those Chat main reads (paid.js forChat).
 */
function cleanLine(l, at, { iso = false } = {}) {
    const text = str(l && l.text, TEXT_MAX);
    if (!text || !str(l.id, 100)) return null;
    const w = l.writer || {};
    // A time the platform sent that no Date can hold (Twitch's tmi-sent-ts is only a string of digits) would throw in
    // toISOString inside the socket's handler and end the coordinator; the line is then dated when it came in.
    const born = Number(l.born_at);
    const bornOk = Number.isFinite(born) && born > 0 && !Number.isNaN(new Date(born).getTime());
    const marks = marksOf(l);
    const paid = forChat(marks.paid, iso).paid;
    if (paid) marks.paid = paid;
    else delete marks.paid;
    return {
        id: str(l.id, 100),
        text,
        writer: {
            id: str(w.id, 100), login: str(w.login, 100), name: str(w.name, 100) || str(w.login, 100) || 'someone',
            color: str(w.color, 20), picture: str(w.picture, 500), owner: w.owner === true,
            badges: (Array.isArray(w.badges) ? w.badges : []).slice(0, 20).map((b) => ({ id: str(b && b.id, 40), version: str(b && b.version, 40) })).filter((b) => b.id),
        },
        emotes: (Array.isArray(l.emotes) ? l.emotes : []).slice(0, LIST_MAX)
            .map((e) => ({ id: str(e && e.id, 100), name: str(e && e.name, 100), start: e && e.start, end: e && e.end }))
            .filter((e) => e.id && Number.isInteger(e.start) && Number.isInteger(e.end)),
        reply_to: str(l.reply_to, 100),
        born_at: new Date(bornOk ? born : at).toISOString(),
        // paid, gift and member_months only when the platform said them and they are whole; left out otherwise.
        ...marks,
    };
}

function createChatRelay({ config, events, drivers = {}, out = null, votes = null, clock = { now: () => Date.now() }, log = console }) {
    let audience = null;   // who came from where (server/audience.js): counts of the lines read, set by the coordinator
    const { reconnectBaseMs, reconnectMaxMs, maxLinesPerMinute } = config.chat;
    // amount_minor by ISO 4217 only with Chat's reader of the same digits (OPENRE_CHAT_PAID_ISO4217, off): paid.js forChat.
    const iso = config.chat.paidIso4217 === true;
    const bridges = new Map(); // "<session id>:<destination id>" -> bridge
    const now = () => clock.now();
    const writing = new Set();
    // The coordinator's lease runs until this time (hold(until)). Past it another coordinator may already read the
    // same chats, so nothing is written any more until a tick renews it: a line is never sent by two processes.
    let holdUntil = Infinity;
    const holding = () => now() < holdUntil;

    // One chain a bridge: its events are written in the order the platform sent them.
    function emit(b, type, subject, payload, priority = 'low', version = 1) {
        const t = b.target;
        b.chain = b.chain.then(() => holding() && events.enqueue({
            event_type: type, ...(version === 1 ? {} : { version }), actor: { type: 'service', id: 'openre' }, subject, visibility: 'internal', priority,
            payload: { session_id: t.session_id, stream_id: t.stream_id, destination_id: t.destination_id, platform: t.platform, room: t.room, ...payload },
        })).catch((err) => log.warn(`[chat] ${t.platform} ${t.destination_id}: event not written (${err && err.message})`));
        const p = b.chain;
        writing.add(p);
        p.finally(() => writing.delete(p));
    }

    function setState(b, state, why = null) {
        const error = str(why, 300);
        if (b.state === state && b.error === error) return;
        b.state = state;
        b.error = error;
        if (error) b.lastError = { text: error, at: now() };
        emit(b, TYPES.chatStatus, { type: 'destination', id: b.target.destination_id }, { state, error }, state === 'reconnecting' ? 'important' : 'low');
    }

    function onLine(b, raw) {
        const t = now();
        if (t - b.window.start >= 60000) b.window = { start: t, n: 0 };
        if (b.window.n >= maxLinesPerMinute) { b.heldBack++; return; }
        const line = cleanLine(raw, t, { iso });
        if (!line) return;
        b.window.n++;
        // Our own copy coming back (server/chat/relay-out.js): Chat hides it and it never goes out again.
        const echo = Boolean(out && out.isEcho(b.target, line));
        // Chat clears the line by its id alone: relay-out keeps what was paid to name it where it writes the line, in
        // ISO 4217's digits whatever Chat reads (paidWords).
        const paid = marksOf(raw).paid;
        if (out && !echo && paid) out.paid(`${b.target.platform}:${line.id}`, paid);
        // Version 2: the amount is by ISO 4217, so a reader tells it from one sent before the switch (paid.js ISO_VERSION).
        emit(b, TYPES.chatMessage, { type: 'chat_line', id: `${b.target.platform}:${line.id}` }, { ...line, echo }, 'low', forChat(line.paid, iso).version);
        // A vote in a running poll (server/polls.js) counts from every chat; our own copies never do.
        if (votes && !echo && holding()) votes.line(b.target, line);
        if (audience && !echo && holding()) audience.line(b.target, line);
    }

    function onDeleted(b, d) {
        const ids = Array.isArray(d && d.ids) ? d.ids.map((x) => str(x, 100)).filter(Boolean).slice(0, LIST_MAX) : [];
        const what = d && d.all === true ? { all: true } : ids.length ? { ids } : (d && (d.writer_id || d.writer_login))
            ? { writer: { id: str(d.writer_id, 100), login: str(d.writer_login, 100) } } : null;
        if (out && ids.length) out.deleted(ids.map((id) => `${b.target.platform}:${id}`));
        // A ban, a timeout or a clear takes the lines away too: their copies waiting or out elsewhere follow.
        else if (out && what) out.deletedFrom({ stream_id: b.target.stream_id, platform: b.target.platform, ...(what.all ? { all: true } : { writer_id: what.writer.id, writer_login: what.writer.login }) });
        if (what) emit(b, TYPES.chatDeleted, { type: 'destination', id: b.target.destination_id }, { ids: [], writer: null, all: false, ...what }, 'important');
    }

    /** A line the relay cannot handle is dropped with a warning (never its words); it must not end the coordinator. */
    function guard(b, fn) {
        try { fn(); } catch (err) { log.warn(`[chat] ${b.target.platform} ${b.target.destination_id}: a line was dropped (${err && err.message})`); }
    }

    function connect(b) {
        if (b.stopped) return;
        const conn = {};
        b.conn = conn;
        const mine = () => !b.stopped && b.conn === conn;
        const closed = (error) => {
            if (!mine()) return;
            b.conn = null;
            b.handle = null;
            b.viewers = null;
            setState(b, 'reconnecting', error || 'The chat connection closed.');
            const wait = b.delay;
            b.delay = Math.min(Math.round(b.delay * 1.5), reconnectMaxMs);
            b.timer = setTimeout(() => connect(b), wait);
            if (b.timer.unref) b.timer.unref();
        };
        try {
            b.handle = drivers[b.target.platform].connect(b.target.room, {
                open: (note) => { if (mine()) { b.delay = reconnectBaseMs; setState(b, 'connected', typeof note === 'string' ? note : null); } },
                line: (l) => { if (mine()) guard(b, () => onLine(b, l)); },
                deleted: (d) => { if (mine()) guard(b, () => onDeleted(b, d)); },
                viewers: (v) => {
                    if (!mine()) return;
                    const n = Number(v && v.count);
                    b.viewers = v && Number.isInteger(n) && n >= 0 ? { count: n, live: v.live !== false, at: now() } : null;
                },
                ended: (error) => { if (mine()) { b.conn = null; b.viewers = null; setState(b, 'stopped', error); } },
                closed,
            }, { ...b.target });
        } catch (err) {
            closed(`Could not open the chat (${err && err.message}).`);
        }
    }

    function stop(key) {
        const b = bridges.get(key);
        if (!b) return;
        bridges.delete(key);
        b.stopped = true;
        clearTimeout(b.timer);
        try { if (b.handle) b.handle.close(); } catch { /* already gone */ }
        setState(b, 'stopped');
    }

    /**
     * Read exactly these targets ({ session_id, stream_id, destination_id, platform, room, secret_tag? }, oldest session
     * first). A target whose room or secret_tag (a chat place's secret, server/chat/places.js) changed starts again now.
     */
    function sync(targets) {
        const byDest = new Map();
        for (const t of targets) if (drivers[t.platform] && catalogue.can(t.platform, 'chat_read') && t.room) byDest.set(t.destination_id, t);
        const want = new Map([...byDest.values()].map((t) => [`${t.session_id}:${t.destination_id}`, t]));
        // Another room, or another secret pasted on a chat place (a new bot token): read again at once, with the new one.
        const moved = (t, b) => t.room !== b.target.room || (t.secret_tag || null) !== (b.target.secret_tag || null);
        for (const [key, b] of bridges) if (!want.has(key) || moved(want.get(key), b)) stop(key);
        for (const [key, target] of want) {
            if (bridges.has(key)) continue;
            const b = { target, state: null, error: null, lastError: null, delay: reconnectBaseMs, window: { start: now(), n: 0 },
                heldBack: 0, chain: Promise.resolve(), stopped: false, conn: null, handle: null, timer: null, viewers: null };
            bridges.set(key, b);
            connect(b);
        }
    }

    return {
        out,
        votes,
        sync,
        /** The caller's lease ends at `until` (ms, the relay's clock): nothing is written from then on until it is renewed. */
        hold: (until) => { holdUntil = until; },
        /** Lines read (not our echoes) are counted there too: { line(target, line) }. */
        count: (a) => { audience = a; },
        stopAll: () => { for (const key of [...bridges.keys()]) stop(key); },
        /** Every event asked for so far is written (tests, shutdown). */
        flush: async () => { while (writing.size) await Promise.all([...writing]); },
        status: () => [...bridges.values()].map((b) => ({
            ...b.target, state: b.state, error: b.error, last_error: b.lastError && { text: b.lastError.text, at: new Date(b.lastError.at).toISOString() },
            lines_this_minute: now() - b.window.start < 60000 ? b.window.n : 0, held_back: b.heldBack,
            viewers: b.viewers && { count: b.viewers.count, live: b.viewers.live, at: new Date(b.viewers.at).toISOString() },
        })),
    };
}

module.exports = { createChatRelay, cleanLine };
