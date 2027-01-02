'use strict';
/**
 * Account export and deletion (ADR-033, openvibe-sdk/account-data): what OpenRestream keeps about a person, given to
 * them when they ask for their data and gone when they delete their account.
 *
 *   POST /internal/events    OpenVibe.Events delivers network.account.export_requested and network.account.deleted,
 *                            signed (X-OpenVibe-Signature-V2 under OPENRE_EVENTS_SECRET), loopback only. Without the
 *                            secret it answers 503 and nothing subscribes (off by default).
 *
 * The export: one file a kind of row (FILES), the person's streams and everything under them. No secret ever goes out:
 * no ingest key hash, no destination key, SRT passphrase or chat token, no chat place webhook or bot token, no sign-in
 * of a connected account or a live post place, no machine's seal key. Each says only that there is one (has_key, …).
 * Chat lines: only the person's own (as the streamer in their own chat, or as their connected account elsewhere);
 * other people's lines are never in it. Who came from where (server/audience.js): their sessions' counts a minute, each
 * counted session's title and category, the last ones sent with one title everywhere, and how many "wrote before"
 * hashes their streams keep, never the hashes (each is somebody else's).
 *
 * The deletion, in this order:
 *   1. their streams are switched off and their ingest keys revoked, so nobody can go live on them again;
 *   2. every open session is asked to end (the worker ends the publish and every restream). While one is still open
 *      the event is answered 503 and Events delivers it again later: nothing is erased under a live stream;
 *   3. their own machines (OpenVibe.Link) are told to stop: the next heartbeat answers "let go, sign in again";
 *   4. their connected Twitch, Kick and YouTube sign-ins and their Mastodon and Bluesky live post places are taken
 *      back at the platform, best effort (Nostr has no way: the signer keeps the connection; Discord webhooks and
 *      Telegram bots are the person's own and stay theirs);
 *   5. every row is erased in one transaction (erase()); other people's rows that only name them (a key they made on
 *      someone else's stream, a poll they started there, an end they asked for) keep the row without their name. Their
 *      "wrote before" hash in other people's streams goes too, made again from their connected accounts.
 * Events already sent stay at OpenVibe.Events, which erases its own copy; our sent copies of them go here, and the few not
 * sent yet are counted as kept until the relay sends them (at most seven days, then the outbox prune).
 *
 * COVERAGE names how every table of the schema is owned; test/account-data.test.js fails on a table it does not
 * name, and on a column that names a person it does not list.
 */
const express = require('express');
const { createAccountData, createNetworkSender } = require('openvibe-sdk/account-data');
const { parseDelivery } = require('openvibe-sdk/events');
const { http: problems } = require('openvibe-contracts');
const { createProviders } = require('./accounts/providers');
const { writerKeys } = require('./audience');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const OPEN = "('starting', 'live', 'ending')";
const OWN_KIND = 'restream-own';

/**
 * How each table is owned. owner: the columns that name a person (usr_… or, for votes, their account on a platform).
 * under: the table it hangs under; its rows go with the parent's. none: why no person is in it.
 */
const COVERAGE = Object.freeze({
    stream_definitions: { owner: ['owner_subject'] },
    external_refs: { under: 'stream_definitions' },
    definition_lineage: { under: 'stream_definitions' },
    ingest_keys: { under: 'stream_definitions', owner: ['created_by'] },
    destinations: { under: 'stream_definitions' },
    chat_places: { under: 'stream_definitions' },
    stream_sources: { under: 'stream_definitions' },
    always_on_plans: { under: 'stream_definitions' },
    migration_map: { under: 'stream_definitions' },
    ingest_sessions: { under: 'stream_definitions', owner: ['end_requested_by'] },
    session_transitions: { under: 'ingest_sessions', owner: ['actor'] },
    outputs: { under: 'ingest_sessions' },
    output_delivery_receipts: { under: 'outputs' },
    output_logs: { under: 'destinations' },
    recordings: { under: 'ingest_sessions' },
    polls: { under: 'stream_definitions', owner: ['created_by'] },
    poll_votes: { under: 'polls', owner: ['voter'] },
    chat_out: { under: 'stream_definitions', owner: ['body'] },
    chat_status: { under: 'stream_definitions' },
    event_outbox: { under: 'stream_definitions', owner: ['envelope'] },
    connected_accounts: { owner: ['owner_subject'] },
    workers: { owner: ['owner_subject'] },
    live_post_places: { owner: ['owner_subject'] },
    live_posts: { owner: ['owner_subject'] },
    openre_control_log: { owner: ['owner_subject'] },
    telemetry_samples: { owner: ['subject'] },
    audience_minutes: { under: 'ingest_sessions' },
    audience_writers: { under: 'stream_definitions', owner: ['writer_key'] },
    audience_sessions: { under: 'ingest_sessions' },
    session_captions: { under: 'ingest_sessions' },
    audience_channel: { under: 'stream_definitions' },
    leases: { none: 'which process holds the coordinator lease; never a person' },
    live_post_apps: { none: 'our own app at a Mastodon server, one a server, shared by everybody there' },
    account_data_events: { none: 'the ledger of export and deletion requests themselves (openvibe-sdk/account-data)' },
    ov_migrations: { none: 'which migrations ran (openvibe-sdk/db)' },
});

// What each export file carries: their streams and what hangs under them, never a row of somebody else's stream (a key
// they made there, an end they asked for: those rows only lose their name at the deletion). $1 is the person's subjects, $2 their stream ids, $3 their session ids, $4 their
// destination ids, $5 their accounts on platforms as "<platform>:<account id>". Secrets: only whether there is one.
const FILES = [
    ['streams.json', 'SELECT * FROM stream_definitions WHERE id = ANY($2) ORDER BY created_at DESC'],
    ['stream_links.json', 'SELECT * FROM external_refs WHERE definition_id = ANY($2) ORDER BY created_at DESC'],
    ['stream_lineage.json', 'SELECT * FROM definition_lineage WHERE definition_id = ANY($2) ORDER BY checked_at DESC'],
    ['stream_keys.json', `SELECT id, definition_id, hint, status, created_by, created_at, grace_until, revoked_at, revoked_reason, last_used_at
        FROM ingest_keys WHERE definition_id = ANY($2) ORDER BY created_at DESC`],
    ['destinations.json', `SELECT id, definition_id, platform, name, channel_ref, server_url, key_hint, srt_latency_ms, enabled, auto_start,
        quality_preset, custom_video_bitrate, custom_audio_bitrate, custom_fps, custom_encoder_preset, shape, crop_x, shape_fit, crop_y, chat_read, chat_write, captions, captions_lang,
        key_source, key_note, hold_reason, consecutive_failures, cooldown_until, last_error, last_failed_at, checked_at, created_at, updated_at,
        stream_key_enc IS NOT NULL AS has_key, srt_passphrase_enc IS NOT NULL AS has_srt_passphrase, chat_token_enc IS NOT NULL AS has_chat_token, chat_url_enc IS NOT NULL AS has_chat_url,
        captions_url_enc IS NOT NULL AS has_captions_url
        FROM destinations WHERE definition_id = ANY($2) ORDER BY created_at DESC`],
    ['chat_places.json', `SELECT id, definition_id, platform, name, enabled, room, secret_hint, gone_at, created_at, updated_at,
        secret_enc IS NOT NULL AS has_secret FROM chat_places WHERE definition_id = ANY($2) ORDER BY created_at DESC`],
    ['stream_sources.json', `SELECT id, definition_id, kind, name, url_shown, has_login, auto, wanted, session_id, last_error, created_at, updated_at
        FROM stream_sources WHERE definition_id = ANY($2) ORDER BY created_at DESC`],
    ['always_on.json', 'SELECT * FROM always_on_plans WHERE definition_id = ANY($2) ORDER BY updated_at DESC'],
    ['from_live.json', 'SELECT * FROM migration_map WHERE target_id = ANY($2) ORDER BY imported_at DESC'],
    ['sessions.json', 'SELECT * FROM ingest_sessions WHERE id = ANY($3) ORDER BY created_at DESC'],
    ['session_changes.json', 'SELECT * FROM session_transitions WHERE session_id = ANY($3) ORDER BY id DESC'],
    ['outputs.json', 'SELECT * FROM outputs WHERE session_id = ANY($3) OR destination_id = ANY($4) ORDER BY created_at DESC'],
    ['output_receipts.json', 'SELECT * FROM output_delivery_receipts WHERE session_id = ANY($3) OR destination_id = ANY($4) ORDER BY output_id DESC'],
    ['output_logs.json', 'SELECT * FROM output_logs WHERE destination_id = ANY($4) ORDER BY id DESC'],
    ['recordings.json', 'SELECT * FROM recordings WHERE session_id = ANY($3) ORDER BY created_at DESC'],
    // Their own words as captions, kept a minute only (server/captions/lines.js).
    ['captions.json', 'SELECT session_id, lang, at, text, kept_at FROM session_captions WHERE session_id = ANY($3) ORDER BY id DESC'],
    ['audience.json', 'SELECT * FROM audience_minutes WHERE session_id = ANY($3) ORDER BY minute DESC, place'],
    ['audience_sessions.json', 'SELECT * FROM audience_sessions WHERE session_id = ANY($3) ORDER BY session_id DESC'],
    ['audience_titles.json', 'SELECT * FROM audience_channel WHERE stream_id = ANY($2) ORDER BY stream_id'],
    ['audience_wrote_before.json', `SELECT stream_id, count(*)::int AS people_kept, max(seen_at) AS newest FROM audience_writers
        WHERE stream_id = ANY($2) GROUP BY stream_id ORDER BY stream_id`],
    ['polls.json', 'SELECT * FROM polls WHERE stream_id = ANY($2) OR created_by = ANY($1) ORDER BY created_at DESC'],
    // Only their own votes: who voted in their polls is other people's (and is gone at each poll's end).
    ['votes.json', 'SELECT poll_id, choice, platform, at FROM poll_votes WHERE voter = ANY($1) OR voter = ANY($5) ORDER BY at DESC'],
    ['chat_status.json', 'SELECT * FROM chat_status WHERE stream_id = ANY($2) ORDER BY updated_at DESC'],
    ['connected_accounts.json', `SELECT platform, account_id, login, name, scopes, expires_at, state, error, source, created_at, updated_at,
        access_enc IS NOT NULL AS has_sign_in FROM connected_accounts WHERE owner_subject = ANY($1) ORDER BY created_at DESC`],
    ['own_machines.json', `SELECT id, kind, link_id, host, release, fits, state, started_at, ready_at, heartbeat_at, stopped_at, stop_reason
        FROM workers WHERE owner_subject = ANY($1) ORDER BY started_at DESC`],
    ['live_post_places.json', `SELECT place, server, account_id, handle, name, state, error, on_live, on_at, words, end_words, at_end,
        created_at, updated_at, secret_enc IS NOT NULL AS has_sign_in FROM live_post_places WHERE owner_subject = ANY($1) ORDER BY created_at DESC`],
    ['live_posts.json', 'SELECT * FROM live_posts WHERE owner_subject = ANY($1) OR session_id = ANY($3) ORDER BY created_at DESC'],
    ['control_requests.json', `SELECT caller, idempotency_key, response, created_at FROM openre_control_log
        WHERE owner_subject = ANY($1) ORDER BY created_at DESC`],
    // Their own chat lines the relay still keeps (at most seven days, in the outbox; a few minutes in chat_out).
    ['chat_lines.json', `SELECT envelope->'payload'->>'platform' AS platform, envelope->'payload'->>'stream_id' AS stream_id,
        envelope->'payload'->>'id' AS id, envelope->'payload'->>'text' AS text, envelope->'payload'->>'born_at' AS born_at,
        envelope->'payload'->'writer'->>'name' AS name, id AS kept_as FROM event_outbox
        WHERE envelope->>'event_type' = 'openre.chat.message' AND ${ownLine("envelope->'payload'", "envelope->'payload'->>'platform'")}
        ORDER BY id DESC`],
    ['chat_lines_waiting.json', `SELECT kind, body::jsonb AS line, created_at FROM chat_out
        WHERE kind = 'line' AND ${ownLine('body::jsonb', "body::jsonb->>'born_on'")} ORDER BY id DESC`],
];

/** A chat line is the person's: theirs in their own chat, or written as one of their accounts (OpenVibe's is a usr_). */
function ownLine(p, platform) {
    return `((${p}->>'stream_id' = ANY($2) AND (${p}->'writer'->>'owner')::boolean IS TRUE)
        OR ${p}->'writer'->>'id' = ANY($1) OR (${platform} || ':' || (${p}->'writer'->>'id')) = ANY($5))`;
}

/** The person's streams, sessions, destinations and platform accounts, the keys every export file and erase goes by. */
async function scopeOf(q, subjects) {
    const col = async (sql, args) => (await q.many(sql, args)).map((r) => r.v);
    const streams = await col('SELECT id AS v FROM stream_definitions WHERE owner_subject = ANY($1)', [subjects]);
    return {
        subjects,
        streams,
        sessions: await col('SELECT id AS v FROM ingest_sessions WHERE definition_id = ANY($1)', [streams]),
        destinations: await col('SELECT id AS v FROM destinations WHERE definition_id = ANY($1)', [streams]),
        accounts: await col("SELECT platform || ':' || account_id AS v FROM connected_accounts WHERE owner_subject = ANY($1)", [subjects]),
    };
}
const argsOf = (s) => [s.subjects, s.streams, s.sessions, s.destinations, s.accounts];
/** Every statement given argsOf() types all five, as PostgreSQL refuses a parameter it cannot type (one left unused). */
const typed = (sql) => `WITH _args AS (SELECT $1::text[] AS s, $2::text[] AS d, $3::text[] AS n, $4::text[] AS o, $5::text[] AS a) ${sql}`;

/** Rows out of the JSON text columns, so the file reads as data, not as strings of JSON. */
function readable(row) {
    const out = {};
    for (const [k, v] of Object.entries(row)) {
        if (typeof v === 'string' && /^[[{]/.test(v) && ['protocols', 'media_info', 'progress', 'plan', 'options', 'result', 'response', 'status'].includes(k)) {
            try { out[k] = JSON.parse(v); continue; } catch { /* kept as it is */ }
        }
        out[k] = v;
    }
    return out;
}

async function exportFiles(db, subject, { rowLimit }) {
    const scope = await scopeOf(db, [subject]);
    const files = [];
    for (const [name, sql] of FILES) {
        const rows = await db.many(typed(`${sql} LIMIT ${Number(rowLimit) + 1}`), argsOf(scope));
        if (!rows.length) continue;
        files.push({ name, content: rows.slice(0, rowLimit).map(readable), truncated: rows.length > rowLimit });
    }
    return files;
}

/** A person's usr_ anywhere in a free-text actor ("usr_…", "key_rotation:usr_…"). */
const NAMES_THEM = (col) => `EXISTS (SELECT 1 FROM unnest($1::text[]) AS u(s) WHERE position(u.s IN ${col}) > 0)`;

/**
 * Inside the erase transaction, children first: most links to a stream or a session do not cascade. A session still
 * open here (it began ending but has not ended) throws, so nothing is erased and Events delivers the deletion again.
 */
async function eraseRows(t, subjects, { erased, retained, add }, { writerKey = null } = {}) {
    const s = await scopeOf(t, subjects);
    const args = argsOf(s);
    const [subj, streams, sessions, dests] = args;
    const open = Number(await t.value(`SELECT count(*)::int FROM ingest_sessions WHERE id = ANY($1) AND state IN ${OPEN}`, [sessions]));
    if (open) throw new Error(`${open} of the person's sessions are still open; erased once they ended`);
    const gone = async (kind, sql, a = args) => add(erased, kind, await t.exec(a === args ? typed(sql) : sql, a));
    const kept = async (kind, sql, a) => add(retained, kind, await t.exec(sql, a));
    // Chat: their streams' lines, and their own lines anywhere else.
    await gone('chat_lines', `DELETE FROM chat_out WHERE body::jsonb->>'stream_id' = ANY($2) OR ${ownLine('body::jsonb', "body::jsonb->>'born_on'")}`);
    await gone('chat_status', 'DELETE FROM chat_status WHERE stream_id = ANY($2)');
    // Our sent copies of events about them or their streams; Events keeps and erases its own. One not sent yet stays
    // until the relay sends it (the outbox prune takes it seven days later).
    const about = `(envelope->'payload'->>'stream_id' = ANY($2) OR envelope->'actor'->>'id' = ANY($1)
        OR envelope->'payload'->'owner'->>'id' = ANY($1) OR (envelope->>'event_type' = 'openre.chat.message' AND ${ownLine("envelope->'payload'", "envelope->'payload'->>'platform'")}))`;
    await gone('events', `DELETE FROM event_outbox WHERE sent_at IS NOT NULL AND ${about}`);
    add(retained, 'events_not_sent_yet', Number(await t.value(typed(`SELECT count(*)::int FROM event_outbox WHERE ${about}`), args)));
    await gone('votes', 'DELETE FROM poll_votes WHERE voter = ANY($1) OR voter = ANY($5)');
    await gone('polls', 'DELETE FROM polls WHERE stream_id = ANY($1)', [streams]);
    await kept('tombstones', 'UPDATE polls SET created_by = NULL WHERE created_by = ANY($1)', [subj]);
    await gone('output_logs', 'DELETE FROM output_logs WHERE destination_id = ANY($1)', [dests]);
    await gone('outputs', 'DELETE FROM outputs WHERE session_id = ANY($1) OR destination_id = ANY($2)', [sessions, dests]);
    await gone('recordings', 'DELETE FROM recordings WHERE session_id = ANY($1)', [sessions]);
    await gone('captions', 'DELETE FROM session_captions WHERE session_id = ANY($1)', [sessions]);
    await gone('audience', 'DELETE FROM audience_minutes WHERE session_id = ANY($1)', [sessions]);
    await gone('audience_sessions', 'DELETE FROM audience_sessions WHERE session_id = ANY($1) OR stream_id = ANY($2)', [sessions, streams]);
    await gone('audience_titles', 'DELETE FROM audience_channel WHERE stream_id = ANY($1)', [streams]);
    await gone('audience_wrote_before', 'DELETE FROM audience_writers WHERE stream_id = ANY($1)', [streams]);
    // Their own "wrote before" in other streams: the keyed hash of each stream and connected account (platform:id), under
    // the current key and, while OPENRE_SECRETS_KEY_PREVIOUS is set, the previous one (rows written before a rotation).
    if (writerKey && args[4].length) {
        const mine = [];
        const hashes = writerKey.all || ((...x) => [writerKey(...x)]);
        for (const { stream_id: st } of await t.many('SELECT DISTINCT stream_id FROM audience_writers')) {
            for (const a of args[4]) { const i = a.indexOf(':'); mine.push(...hashes(st, a.slice(0, i), a.slice(i + 1))); }
        }
        await gone('audience_wrote_before', 'DELETE FROM audience_writers WHERE writer_key = ANY($1)', [mine]);
    }
    await gone('live_posts', 'DELETE FROM live_posts WHERE owner_subject = ANY($1) OR session_id = ANY($2)', [subj, sessions]);
    await gone('session_changes', 'DELETE FROM session_transitions WHERE session_id = ANY($1)', [sessions]);
    await gone('sessions', 'DELETE FROM ingest_sessions WHERE id = ANY($1)', [sessions]);
    await kept('tombstones', `UPDATE session_transitions SET actor = NULL WHERE ${NAMES_THEM('actor')}`, [subj]);
    await kept('tombstones', `UPDATE ingest_sessions SET end_requested_by = NULL WHERE ${NAMES_THEM('end_requested_by')}`, [subj]);
    await gone('from_live', 'DELETE FROM migration_map WHERE target_id = ANY($1)', [streams]);
    // Keys, destinations, chat places, sources, links, lineage and the rerun plan go with their stream (ON DELETE CASCADE).
    for (const [kind, table] of [['stream_keys', 'ingest_keys'], ['destinations', 'destinations'], ['chat_places', 'chat_places'], ['stream_sources', 'stream_sources']]) {
        add(erased, kind, Number(await t.value(`SELECT count(*)::int FROM ${table} WHERE definition_id = ANY($1)`, [streams])));
    }
    await gone('streams', 'DELETE FROM stream_definitions WHERE id = ANY($1)', [streams]);
    await kept('tombstones', 'UPDATE ingest_keys SET created_by = NULL WHERE created_by = ANY($1)', [subj]);
    await gone('connected_accounts', 'DELETE FROM connected_accounts WHERE owner_subject = ANY($1)', [subj]);
    await gone('own_machines', 'DELETE FROM workers WHERE owner_subject = ANY($1)', [subj]);
    await gone('live_post_places', 'DELETE FROM live_post_places WHERE owner_subject = ANY($1)', [subj]);
    await gone('control_requests', 'DELETE FROM openre_control_log WHERE owner_subject = ANY($1)', [subj]);
}

/**
 * Steps 1–4 of a deletion, before anything is erased (see the header). → the number of sessions still open: while it is
 * not 0 the event is answered 503 and delivered again. Each step finds nothing the second time, so a redelivery is safe.
 */
function createStopFirst({ rt, livePostDrivers = null, log = console }) {
    const { db, store, box, config, clock } = rt;
    const providers = createProviders({ config, fetchImpl: rt.fetchImpl });
    const now = () => clock.now();
    return async function stopFirst(subjects) {
        const streams = (await db.many('SELECT id FROM stream_definitions WHERE owner_subject = ANY($1)', [subjects])).map((r) => r.id);
        await db.exec("UPDATE stream_definitions SET state = 'disabled', revision = revision + 1, updated_at = $2 WHERE id = ANY($1) AND state = 'active'", [streams, now()]);
        await db.exec(`UPDATE ingest_keys SET status = 'revoked', revoked_at = $2, revoked_reason = 'account_deleted', grace_until = NULL
            WHERE definition_id = ANY($1) AND status <> 'revoked'`, [streams, now()]);
        const open = await db.many(`SELECT id FROM ingest_sessions WHERE definition_id = ANY($1) AND state IN ${OPEN}`, [streams]);
        for (const o of open) await store.sessions.requestEnd(o.id, 'account_deleted');
        if (open.length) return open.length;
        // Their machines: stopped, and what they carried goes back (a new epoch), as when a machine says stop itself.
        for (const w of await db.many(`SELECT id FROM workers WHERE owner_subject = ANY($1) AND kind = '${OWN_KIND}' AND state IN ('starting', 'ready', 'draining')`, [subjects])) {
            await db.tx(async () => { if (await store.workers.stop(w.id, 'account_deleted')) await store.outputs.release(w.id); });
        }
        for (const a of await db.many('SELECT platform, access_enc FROM connected_accounts WHERE owner_subject = ANY($1) AND access_enc IS NOT NULL', [subjects])) {
            if (!providers.configured(a.platform)) continue;
            try { await providers.revoke(a.platform, box.open(a.access_enc)); } catch { log.warn(`[account-data] a ${a.platform} sign-in could not be taken back there`); }
        }
        const posts = await db.many("SELECT owner_subject, place FROM live_post_places WHERE owner_subject = ANY($1) AND place IN ('mastodon', 'bluesky')", [subjects]);
        if (posts.length) {
            const drivers = livePostDrivers || require('./live-post').createDrivers({ config, store });
            for (const p of posts) {
                try {
                    const acct = await store.livePost.account(p.owner_subject, p.place);
                    if (p.place === 'mastodon') await drivers.mastodon.revoke(acct.secret, acct.server);
                    else await drivers.bluesky.revoke(acct.secret);
                } catch { log.warn(`[account-data] a ${p.place} sign-in could not be taken back there`); }
            }
        }
        return 0;
    };
}

/** The account data of OpenRestream: the SDK's export, ledger and confirmation, with OpenRestream's files and erase. */
function createOpenReAccountData({ db, config = null, log = console }) {
    const writerKey = writerKeys(config && config.secretsKey, config && config.secretsKeyPrevious);
    return createAccountData({ db, service: 'openre', tables: [], extraExport: exportFiles, extraErase: (t, s, acc) => eraseRows(t, s, acc, { writerKey }), log, requireColumns: true });
}

/**
 * POST /internal/events. A deletion first runs stopFirst (the sessions, the machines, the sign-ins); while a session is
 * still open it answers 503 and Events delivers it again. Everything else is the SDK's consumer: the signature, the
 * loopback check, the ledger (a redelivery erases nothing twice) and the confirmation to Network.
 */
function createAccountDataRoute({ rt, secrets, send, accountData = createOpenReAccountData({ db: rt.db, config: rt.config }), livePostDrivers, log = console }) {
    const consumer = accountData.consumer({ secrets, send: send || (async () => { throw new Error('OV_OAUTH_CLIENT_SECRET is not set: nothing can be sent to Network'); }) });
    const stopFirst = createStopFirst({ rt, livePostDrivers, log });
    const keys = secrets.filter((k) => typeof k === 'string' && k.length >= 32);
    const router = express.Router();
    router.post('/internal/events', express.raw({ type: () => true, limit: '256kb' }), async (req, res, next) => {
        try {
            if (!Buffer.isBuffer(req.body)) req.body = Buffer.alloc(0);   // no body: the consumer answers 401, never waits on a read stream
            const proxied = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip'];
            let delivery = null;
            for (const k of proxied ? [] : keys) { delivery = parseDelivery(req.body, req.headers, k, { requireV2: true }); if (delivery) break; }
            const ev = delivery && delivery.event;
            const p = (ev && ev.payload) || {};
            if (ev && ev.event_type === 'network.account.deleted' && ev.source === 'network' && SUBJECT_RE.test(String(p.subject || ''))) {
                const subjects = [p.subject, ...(Array.isArray(p.aliases) ? p.aliases.filter((x) => SUBJECT_RE.test(String(x))) : [])];
                const open = await stopFirst(subjects);
                if (open) return problems.sendProblem(res.set('Retry-After', '60'), 503, 'openre.sessions_ending', { detail: `${open} live session(s) of this account are ending; deliver again`, ctx: req.ov });
            }
            return await consumer(req, res);
        } catch (err) { return next(err); }
    });
    return router;
}

/** The sender of parts and confirmations to Network, with OpenRestream's own client; null without its secret. */
function networkSender(config, fetchImpl) {
    if (!config.oauth.clientSecret) return null;
    return createNetworkSender({ networkInternalUrl: config.networkInternalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl });
}

module.exports = { COVERAGE, FILES, createOpenReAccountData, createAccountDataRoute, createStopFirst, networkSender, exportFiles, eraseRows };
