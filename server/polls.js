'use strict';
/**
 * Everybody plays (design "One system for every outside platform", Further 2; OPENRE_POLLS, off by default): one
 * question for a stream, counted from every chat OpenRestream reads (Twitch today, Kick and YouTube next) and from a
 * button on OpenVibe. A vote is "!1", "1", "!left", "left" or an emote whose name is a choice. Each person counts once:
 * a chat viewer is "<platform>:<their id>", or their usr_… when they connected that account to OpenVibe, so somebody
 * known on two platforms is one vote; a new vote replaces their old one until the end. At the end the counts are kept
 * and who voted is deleted. Lines are never logged.
 *
 * An anon on OpenVibe (no account) counts too: a service that votes for people names them "anon:<opaque>". Their row's
 * voter is "~anon:" + a hash of it, a key no chat voter ("<platform>:<id>") or person (usr_…) can be; at most
 * OPENRE_POLL_ANONS of them a poll. The poll says how many of its total are anons (`anons`), never which.
 *
 * Events (source openre, visibility internal):
 *   openre.poll.started   a poll opened                        subject poll
 *   openre.poll.result    a poll ended, with the final counts   subject poll
 * The live counts go over GET /api/v1/polls/:id/live (server/api/polls.js).
 */
const crypto = require('crypto');
const { TYPES } = require('./events');
const { newId } = require('./ids');
const { StoreError } = require('./store/definitions');

const OPTIONS_MIN = 2;
const OPTIONS_MAX = 10;
const LABEL_MAX = 40;
const QUESTION_MAX = 200;
const SECONDS_MIN = 10;
const SECONDS_MAX = 3600;
const ANON_KEY = '~anon:';
const ANONS_MAX = 2000;

/** The row key of an anon's opaque id: hashed, so the id Live gave is not kept even while the poll runs. */
const anonKey = (opaque) => ANON_KEY + crypto.createHash('sha256').update(String(opaque)).digest('base64url');

const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** The choice (0-based) a chat line votes for, or null: a number, or a choice's words, with or without "!". */
function choiceOf(text, options) {
    let t = norm(text);
    if (t.startsWith('!')) t = t.slice(1).trim();
    if (!t) return null;
    if (/^\d{1,2}$/.test(t)) return Number(t) >= 1 && Number(t) <= options.length ? Number(t) - 1 : null;
    const i = options.findIndex((o) => norm(o) === t);
    return i >= 0 ? i : null;
}

/** A poll as the start form sends it, checked; throws a StoreError in plain words. */
function checkPoll(body) {
    const question = typeof body.question === 'string' ? body.question.replace(/\s+/g, ' ').trim() : '';
    if (!question || question.length > QUESTION_MAX) throw new StoreError(400, 'openre.poll_invalid', `Write a question of at most ${QUESTION_MAX} characters.`);
    const options = (Array.isArray(body.options) ? body.options : []).map((o) => (typeof o === 'string' ? o.replace(/\s+/g, ' ').trim() : ''));
    if (options.length < OPTIONS_MIN || options.length > OPTIONS_MAX || options.some((o) => !o || o.length > LABEL_MAX)) {
        throw new StoreError(400, 'openre.poll_invalid', `Give ${OPTIONS_MIN} to ${OPTIONS_MAX} choices of at most ${LABEL_MAX} characters each.`);
    }
    if (new Set(options.map(norm)).size !== options.length) throw new StoreError(400, 'openre.poll_invalid', 'Two choices are the same.');
    const seconds = body.seconds === undefined ? 60 : Number(body.seconds);
    if (!Number.isInteger(seconds) || seconds < SECONDS_MIN || seconds > SECONDS_MAX) {
        throw new StoreError(400, 'openre.poll_invalid', `A poll runs ${SECONDS_MIN} to ${SECONDS_MAX} seconds.`);
    }
    return { question, options, seconds };
}

function createPolls({ db, events, clock = { now: () => Date.now() }, anonsMax = ANONS_MAX }) {
    const now = () => clock.now();
    const q = {
        insert: db.prepare(`INSERT INTO polls (id, stream_id, question, options, created_by, created_at, ends_at)
            VALUES (@id, @stream, @question, @options, @by, @now, @ends)`),
        get: db.prepare('SELECT * FROM polls WHERE id = ?'),
        openOf: db.prepare("SELECT * FROM polls WHERE stream_id = ? AND state = 'open'"),
        latestOf: db.prepare('SELECT * FROM polls WHERE stream_id = ? ORDER BY id DESC LIMIT 1'),
        open: db.prepare("SELECT id, stream_id, options FROM polls WHERE state = 'open' AND ends_at > ?"),
        due: db.prepare("SELECT id FROM polls WHERE state = 'open' AND ends_at <= ?"),
        // Newest wins: a person's vote is replaced. A viewer known to OpenVibe by a connected account is their usr_.
        vote: db.prepare(`INSERT INTO poll_votes (poll_id, voter, choice, platform, at)
            SELECT @poll, COALESCE((SELECT owner_subject FROM connected_accounts WHERE platform = @platform AND account_id = @account
                AND state = 'connected' LIMIT 1), @voter), @choice, @platform, @now
            WHERE EXISTS (SELECT 1 FROM polls WHERE id = @poll AND state = 'open' AND ends_at > @now)
            ON CONFLICT (poll_id, voter) DO UPDATE SET choice = excluded.choice, platform = excluded.platform, at = excluded.at`),
        // An anon's vote: never mapped to an account; room checked in the same transaction (at most anonsMax a poll).
        anonVote: db.prepare(`INSERT INTO poll_votes (poll_id, voter, choice, platform, at) VALUES (@poll, @voter, @choice, 'openvibe', @now)
            ON CONFLICT (poll_id, voter) DO UPDATE SET choice = excluded.choice, at = excluded.at`),
        isOpen: db.prepare("SELECT 1 AS ok FROM polls WHERE id = ? AND state = 'open' AND ends_at > ?"),
        hasVoted: db.prepare('SELECT 1 AS ok FROM poll_votes WHERE poll_id = ? AND voter = ?'),
        anons: db.prepare(`SELECT count(*) AS n FROM poll_votes WHERE poll_id = ? AND voter LIKE '${ANON_KEY}%'`),
        tally: db.prepare(`SELECT choice, platform, CASE WHEN voter LIKE '${ANON_KEY}%' THEN 1 ELSE 0 END AS anon, count(*) AS n
            FROM poll_votes WHERE poll_id = ? GROUP BY choice, platform, anon`),
        end: db.prepare("UPDATE polls SET state = 'ended', ended_at = ?, result = ? WHERE id = ? AND state = 'open'"),
        forget: db.prepare('DELETE FROM poll_votes WHERE poll_id = ?'),
    };

    const counted = (rows, options) => {
        const votes = options.map(() => 0);
        const byPlatform = {};
        let anons = 0;
        for (const r of rows) {
            if (votes[r.choice] === undefined) continue;
            votes[r.choice] += Number(r.n);
            byPlatform[r.platform] = (byPlatform[r.platform] || 0) + Number(r.n);
            if (Number(r.anon)) anons += Number(r.n);
        }
        return { votes, by_platform: byPlatform, total: votes.reduce((a, b) => a + b, 0), anons };
    };

    /** The poll with its counts: live while it runs, kept ones after. */
    async function view(p) {
        if (!p) return null;
        const options = JSON.parse(p.options);
        const c = p.result ? JSON.parse(p.result) : counted(await q.tally.all(p.id), options);
        const open = p.state === 'open' && Number(p.ends_at) > now();
        return {
            id: p.id, stream_id: p.stream_id, question: p.question, state: open ? 'open' : 'ended',
            options: options.map((label, i) => ({ n: i + 1, label, votes: c.votes[i] })),
            total: c.total, anons: c.anons || 0, by_platform: c.by_platform,
            ends_at: new Date(Number(p.ends_at)).toISOString(), ended_at: p.ended_at ? new Date(Number(p.ended_at)).toISOString() : null,
        };
    }

    // The events' schema (openvibe-contracts) has no `anons` yet: it stays on the poll, out of the payload.
    const envelope = (type, v, priority) => ({
        event_type: type, actor: { type: 'service', id: 'openre' }, subject: { type: 'poll', id: v.id },
        visibility: 'internal', priority, payload: (({ id, anons, ...rest }) => ({ poll_id: id, ...rest }))(v),
    });

    /** Ends a running poll now: the counts are kept, who voted is deleted, openre.poll.result goes out. */
    async function end(id) {
        return await db.tx(async () => {
            const p = await q.get.get(id);
            if (!p || p.state !== 'open') return await view(p);
            const c = counted(await q.tally.all(id), JSON.parse(p.options));
            if (!(await q.end.run(Math.min(now(), Number(p.ends_at)), JSON.stringify(c), id)).changes) return await view(await q.get.get(id));
            await q.forget.run(id);
            const v = await view(await q.get.get(id));
            await events.enqueue(envelope(TYPES.pollResult, v, 'important'));
            return v;
        });
    }

    async function start(streamId, body, by) {
        const { question, options, seconds } = checkPoll(body);
        const running = await q.openOf.get(streamId);
        if (running && Number(running.ends_at) <= now()) await end(running.id);
        else if (running) throw new StoreError(409, 'openre.poll_running', 'A poll is running on this stream: end it first.');
        const id = newId('poll', now());
        return await db.tx(async () => {
            await q.insert.run({ id, stream: streamId, question, options: JSON.stringify(options), by, now: now(), ends: now() + seconds * 1000 });
            const v = await view(await q.get.get(id));
            await events.enqueue(envelope(TYPES.pollStarted, v, 'low'));
            return v;
        });
    }

    return {
        start,
        end,
        view,
        get: async (id) => await q.get.get(id),
        current: async (streamId) => await view(await q.latestOf.get(streamId)),
        /** Every running poll ({ id, stream_id, options }) for the chat counter. */
        open: async () => (await q.open.all(now())).map((p) => ({ id: p.id, stream_id: p.stream_id, options: JSON.parse(p.options) })),
        /** Ends the polls whose time is up (the coordinator's tick). */
        endDue: async () => { let n = 0; for (const p of await q.due.all(now())) { await end(p.id); n++; } return n; },
        /** { platform: 'openvibe' | a chat's, account: their id there (a usr_ on OpenVibe), choice } → true when counted. */
        vote: async (id, { platform, account, choice }) => (await q.vote.run({
            poll: id, platform, account, voter: platform === 'openvibe' ? account : `${platform}:${account}`, choice, now: now(),
        })).changes > 0,
        /**
         * An anon on OpenVibe votes (opaque: what follows "anon:"): true when counted, false when the poll has ended;
         * a StoreError 429 when the poll already counts anonsMax anons and this one is new.
         */
        anonVote: async (id, { opaque, choice }) => await db.tx(async () => {
            const voter = anonKey(opaque);
            if (!(await q.isOpen.get(id, now()))) return false;
            if (!(await q.hasVoted.get(id, voter)) && Number((await q.anons.get(id)).n) >= anonsMax) {
                throw new StoreError(429, 'openre.poll_anons_full', `This poll counts at most ${anonsMax} votes from people without an account. Sign in to vote.`);
            }
            await q.anonVote.run({ poll: id, voter, choice, now: now() });
            return true;
        }),
    };
}

/**
 * The chat half, in the coordinator: each line of a stream with a running poll that is a vote is counted, in order.
 * sync(polls) with store.open() on each tick; line(target, line) from the relay.
 */
function createPollCounter({ polls, log = console }) {
    let byStream = new Map();
    let chain = Promise.resolve();
    return {
        sync(list) {
            const next = new Map(list.map((p) => [p.stream_id, { ...p, last: byStream.get(p.stream_id)?.id === p.id ? byStream.get(p.stream_id).last : new Map() }]));
            byStream = next;
        },
        line(target, line) {
            const p = byStream.get(target.stream_id);
            const who = line.writer && (line.writer.id || line.writer.login);
            if (!p || !who) return;
            const choice = choiceOf(line.text, p.options);
            const key = `${target.platform}:${who}`;
            if (choice === null || p.last.get(key) === choice) return;
            p.last.set(key, choice);
            // Not written: forgotten here too, so the same vote typed again is tried again.
            chain = chain.then(() => polls.vote(p.id, { platform: target.platform, account: who, choice }))
                .catch((err) => { if (p.last.get(key) === choice) p.last.delete(key); log.warn(`[polls] ${p.id}: a vote was not counted (${err && err.message})`); });
        },
        flush: async () => { let c; do { c = chain; await c; } while (c !== chain); },
    };
}

module.exports = { createPolls, createPollCounter, choiceOf, checkPoll };
