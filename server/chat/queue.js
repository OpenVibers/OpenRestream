'use strict';
/**
 * The chat between openre-api and the session coordinator (migrations/0021_chat_out.sql). No process depends on another
 * at runtime: the API writes here and answers from here, the coordinator (which holds the platform writers and the
 * lease) takes from here. Chat text stays only until it is passed on.
 *
 *   API           cleared(lines, deleted)    what OpenVibe.Chat cleared (may_go_out) and what OpenVibe deleted:
 *                                            deleted [{ id, stream_id }], stream_id null for every stream
 *                 say(body)                  an app's own line: { answers } per platform, or { state: 'not_taken' }
 *                                            (no coordinator took it in time: it never goes out) or 'no_answer'
 *                 feed(stream, after)        the relay's lines of one stream (the outbox rows it wrote), for the SSE
 *                 statusOf(stream)           each destination's chat as the coordinator last saw it
 *                 writingOf(owner)           the platforms where the relay writes an owner's chat now (GET /api/v1/accounts)
 *   coordinator   pass(out)                  waiting rows to out.offer / out.deleted / out.say, oldest first
 *                 writeStatus(list)          the relay's counts, each tick
 */
const catalogue = require('../catalogue');

const TAKE_MS = 3000; // a say the coordinator has not taken by then is given up (the API says so)
const ANSWER_MS = 15000; // the platform writers time out at 5 s; room for the account and a slow database
const KEEP_MS = 10 * 60_000;
// A cleared line the coordinator finds later than this (it was away, or the release beside it does not pass the queue)
// is dropped unsent: a chat line minutes late answers nothing and reads as new. A deletion is passed whenever it comes.
const LINE_MS = 60_000;
// The coordinator writes each chat's status every tick; older than this, nobody writes that chat now.
const FRESH_MS = 30_000;
const PICTURE = /^https:\/\/[^\s"'<>]{1,490}$/;
// Where a line can be born: OpenVibe, or a platform whose chat OpenVibe may read (catalogue.can).
const BORN = new Set(['openvibe', ...catalogue.CATALOGUE.filter((p) => catalogue.can(p.id, 'chat_read')).map((p) => p.id)]);
const CHAT_EVENTS = ['openre.chat.message', 'openre.chat.deleted', 'openre.chat.status'];

const str = (v, max) => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);
const json = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A line from Chat as relay-out's offer() takes it, bounded; null when it may not go out or is not whole. */
function clearedLine(l) {
    if (!l || l.may_go_out !== true || l.echo === true) return null;
    const line = { id: str(l.id, 120), stream_id: str(l.stream_id, 64), born_on: str(l.born_on, 20), text: str(l.text, 500) };
    if (!line.id || !line.stream_id || !line.text || !BORN.has(line.born_on)) return null;
    const w = l.writer || {};
    return {
        ...line, may_go_out: true,
        // The writer's picture (openre.chat-lines-request writer.picture): a writer that takes one for each line (Discord)
        // shows it; nobody else gets it, and it never becomes a link in the text as picture_url does.
        writer: { id: str(String(w.id ?? ''), 100), name: str(w.name, 100) || 'someone', bot: w.bot === true,
            picture: typeof w.picture === 'string' && PICTURE.test(w.picture) ? w.picture : null },
        emotes: (Array.isArray(l.emotes) ? l.emotes : []).slice(0, 100)
            .filter((e) => e && str(e.name, 100) && Number.isInteger(e.start) && Number.isInteger(e.end))
            .map((e) => ({ name: e.name.slice(0, 100), start: e.start, end: e.end })),
        reply_to_name: str(l.reply_to_name, 100),
        picture_url: str(l.picture_url, 500),
    };
}

function createChatQueue({ db, clock = { now: () => Date.now() }, log = console, pollMs = 100 }) {
    const now = () => clock.now();
    const q = {
        put: db.prepare('INSERT INTO chat_out (kind, body, created_at) VALUES (?, ?, ?) RETURNING id'),
        waiting: db.prepare('SELECT id, kind, body, created_at FROM chat_out WHERE taken_at IS NULL ORDER BY id LIMIT 500'),
        take: db.prepare('UPDATE chat_out SET taken_at = ? WHERE id = ? AND taken_at IS NULL'),
        drop: db.prepare('DELETE FROM chat_out WHERE id = ?'),
        answer: db.prepare('UPDATE chat_out SET answer = ? WHERE id = ?'),
        get: db.prepare('SELECT taken_at, answer FROM chat_out WHERE id = ?'),
        prune: db.prepare('DELETE FROM chat_out WHERE created_at < ?'),
        newest: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM event_outbox'),
        feed: db.prepare(`SELECT id, envelope FROM event_outbox WHERE id > ? AND envelope->>'event_type' IN (${CHAT_EVENTS.map(() => '?').join(', ')})
            AND envelope->'payload'->>'stream_id' = ? ORDER BY id LIMIT 200`),
        status: db.prepare(`INSERT INTO chat_status (destination_id, stream_id, status, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (destination_id) DO UPDATE SET stream_id = EXCLUDED.stream_id, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`),
        statusOf: db.prepare('SELECT destination_id, status, updated_at FROM chat_status WHERE stream_id = ?'),
        ofOwner: db.prepare(`SELECT cs.status FROM chat_status cs JOIN stream_definitions sd ON sd.id = cs.stream_id
            WHERE sd.owner_subject = ? AND cs.updated_at > ?`),
    };

    async function cleared(lines = [], deleted = []) {
        let accepted = 0;
        for (const l of lines) {
            const line = clearedLine(l);
            if (!line) continue;
            await q.put.get('line', JSON.stringify(line), now());
            accepted++;
        }
        // One row a stream: a deletion goes only where the caller may act (relay-out's deleted(ids, { stream_id })).
        const byStream = new Map();
        for (const x of deleted) {
            const id = str(x && x.id, 120);
            if (!id) continue;
            const stream = (x.stream_id && str(x.stream_id, 64)) || null;
            byStream.set(stream, (byStream.get(stream) || new Set()).add(id));
        }
        let n = 0;
        for (const [stream, ids] of byStream) {
            await q.put.get('deleted', JSON.stringify({ ids: [...ids], stream_id: stream }), now());
            n += ids.size;
        }
        return { accepted, ignored: lines.length - accepted, deleted: n };
    }

    /** Waits for the coordinator's answers; gives the line up (it then never goes out) when nobody took it in TAKE_MS. */
    async function say(body) {
        const id = Number((await q.put.get('say', JSON.stringify(body), now())).id);
        const start = Date.now();
        for (;;) {
            const row = await q.get.get(id);
            if (row && row.answer) return { answers: json(row.answer) };
            const waited = Date.now() - start;
            if (row && row.taken_at == null && waited > TAKE_MS && (await q.take.run(-1, id)).changes) return { state: 'not_taken' };
            if (!row || waited > ANSWER_MS) return { state: 'no_answer' };
            await sleep(pollMs);
        }
    }

    async function pass(out) {
        const t = now();
        for (const r of await q.waiting.all()) {
            const body = json(r.body);
            if (r.kind !== 'say') {
                // Taken by deleting it: a coordinator whose lease lapsed mid-pass cannot pass the same line a second time.
                if (!(await q.drop.run(r.id)).changes) continue;
                if (r.kind === 'line') { if (t - Number(r.created_at) <= LINE_MS) out.offer(body); }
                else if (r.kind === 'deleted') out.deleted(body.ids, body.stream_id ? { stream_id: body.stream_id } : undefined);
                continue;
            }
            // Too old: the API has stopped waiting, so the line is not written behind the app's back.
            if (t - Number(r.created_at) > TAKE_MS) { await q.take.run(-1, r.id); continue; }
            if (!(await q.take.run(t, r.id)).changes) continue;
            out.say(body).then((answers) => q.answer.run(JSON.stringify(answers), r.id))
                .catch((err) => log.warn(`[chat] an app's line was not answered (${err && err.message})`));
        }
        await q.prune.run(t - KEEP_MS);
    }

    return {
        cleared,
        say,
        pass,
        newest: async () => Number((await q.newest.get()).id),
        /**
         * The relay's events of one stream after outbox id `after`: { events: [{ id, type, payload }], cursor, full }.
         * Our own copies coming back are left out (the cursor still moves past them).
         */
        feed: async (streamId, after) => {
            const rows = await q.feed.all(after, ...CHAT_EVENTS, streamId);
            const events = rows.map((r) => {
                const e = json(r.envelope);
                return { id: Number(r.id), type: e.event_type, payload: e.payload || {} };
            }).filter((e) => !(e.type === 'openre.chat.message' && e.payload.echo === true));
            return { events, cursor: rows.length ? Number(rows[rows.length - 1].id) : after, full: rows.length === 200 };
        },
        writeStatus: async (list) => { for (const s of list) await q.status.run(s.destination_id, s.stream_id, JSON.stringify(s), now()); },
        statusOf: async (streamId) => (await q.statusOf.all(streamId)).map((r) => ({ ...json(r.status), updated_at: Number(r.updated_at) })),
        /** Fresh statuses only: each chat's `write` with lines written and no error now. */
        writingOf: async (owner) => new Set((await q.ofOwner.all(owner, now() - FRESH_MS)).map((r) => json(r.status))
            .filter((s) => s && s.write && s.write.state === 'ready' && s.write.written > 0).map((s) => s.platform)),
    };
}

module.exports = { createChatQueue, clearedLine, CHAT_EVENTS, FRESH_MS };
