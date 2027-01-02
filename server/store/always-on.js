'use strict';
/**
 * Always on: a stream's rerun plan (one row a stream, migrations/0016), the recordings it may choose from and how busy
 * the server is. The plan is checked by server/always-on.js before it is written here.
 */
const { shapeOf } = require('../always-on');
const { parseJson } = require('./definitions');
const live = require('../live-recordings');

// Each with its shape as it was streamed (the session's media_info: codecs, size, rate), which says whether it is copied.
const ELIGIBLE = `SELECT r.id, r.media_app, r.media_vod_id, s.live_at, s.ended_at, s.media_info FROM recordings r
    JOIN ingest_sessions s ON s.id = r.session_id
    WHERE s.definition_id = ? AND r.state = 'finalized' AND r.mode = 'vod' AND r.media_vod_id IS NOT NULL`;
const row = ({ media_info: info, ...r }) => ({ ...r, live_at: Number(r.live_at), ended_at: r.ended_at == null ? null : Number(r.ended_at), shape: shapeOf(parseJson(info, null)) });

function createAlwaysOn({ db, clock }) {
    const q = {
        get: db.prepare('SELECT plan, updated_at FROM always_on_plans WHERE definition_id = ?'),
        put: db.prepare(`INSERT INTO always_on_plans (definition_id, plan, updated_at) VALUES (?, ?, ?)
            ON CONFLICT (definition_id) DO UPDATE SET plan = excluded.plan, updated_at = excluded.updated_at`),
        // The stream's own finished recordings in Media: the streamer's to play again, never a copy of the files. The
        // newest 100 fill the picker only; a chosen one is looked up by itself (one), however old, so it never falls off.
        recordings: db.prepare(`${ELIGIBLE} ORDER BY s.live_at DESC LIMIT 100`),
        one: db.prepare(`${ELIGIBLE} AND r.id = ?`),
        open: db.prepare(`SELECT count(*) AS n FROM ingest_sessions WHERE state IN ('starting', 'live')`),
        // Whose Live recordings the stream may play: its owner, its live: slots and Live's lineage answer (server/live-recordings.js).
        owner: db.prepare('SELECT owner_subject FROM stream_definitions WHERE id = ?'),
        slots: db.prepare(`SELECT service, type, ref_id AS id FROM external_refs WHERE definition_id = ? AND service = 'live' AND type = 'managed_stream'`),
        lineage: db.prepare('SELECT resolution, checked_at FROM definition_lineage WHERE definition_id = ?'),
        on: db.prepare(`SELECT definition_id, plan FROM always_on_plans WHERE (plan::jsonb ->> 'on') = 'true' ORDER BY updated_at LIMIT 500`),
    };
    const store = {
        async get(definitionId) {
            const row = await q.get.get(definitionId);
            return row ? { ...JSON.parse(row.plan), updated_at: Number(row.updated_at) } : null;
        },
        async put(definitionId, plan) { await q.put.run(definitionId, JSON.stringify(plan), clock.now()); },
        /** The picker: the newest 100 of the stream's finished recordings. */
        recordings: async (definitionId) => (await q.recordings.all(definitionId)).map(row),
        /** Whose recordings of OpenVibe.Live this stream may play: { owner: { user_id, slot } } or { why }. */
        liveOwner: async (definitionId) => {
            const d = await q.owner.get(definitionId);
            if (!d) return { why: 'no such stream' };
            return live.ownerOf({ owner_subject: d.owner_subject, external_refs: await q.slots.all(definitionId) }, (await q.lineage.get(definitionId)) || null, clock.now());
        },
        /**
         * Of `ids`, those that are finished recordings of this stream, whatever their age: what a plan is checked against
         * and what plays. The caller passes at most the plan's limit (server/always-on.js MAX_RECORDINGS). A recording
         * OpenVibe.Live made (live:vod:…) comes with its owner while Live confirms the stream is theirs; Media is asked
         * about it right before it plays (workers/rerun.js), and without that confirmation it is left out.
         */
        eligible: async (definitionId, ids) => {
            const out = [];
            let owner;
            for (const id of new Set(ids)) {
                if (typeof id !== 'string') continue;
                if (live.vodOf(id)) {
                    owner ??= (await store.liveOwner(definitionId)).owner || null;
                    if (owner) out.push(live.entryOf(live.vodOf(id), owner));
                    continue;
                }
                const r = await q.one.get(definitionId, id);
                if (r) out.push(row(r));
            }
            return out;
        },
        /** The plans switched on, the oldest first: what the ingest worker may play (workers/rerun-sessions.js). */
        plansOn: async () => (await q.on.all()).map((r) => ({ definition_id: r.definition_id, plan: JSON.parse(r.plan) })),
        /** Streams open on this server right now, reruns too: while they fill the room, reruns wait (real streams first). */
        openSessions: async () => Number((await q.open.get()).n) || 0,
    };
    return store;
}

module.exports = { createAlwaysOn };
