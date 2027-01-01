'use strict';
/**
 * Always on: a stream's rerun plan (one row a stream, migrations/0010), the recordings it may choose from and how busy
 * the server is. The plan is checked by server/always-on.js before it is written here.
 */
function createAlwaysOn({ db, clock }) {
    const q = {
        get: db.prepare('SELECT plan, updated_at FROM always_on_plans WHERE definition_id = ?'),
        put: db.prepare(`INSERT INTO always_on_plans (definition_id, plan, updated_at) VALUES (?, ?, ?)
            ON CONFLICT (definition_id) DO UPDATE SET plan = excluded.plan, updated_at = excluded.updated_at`),
        // The stream's own finished recordings in Media: the streamer's to play again, never a copy of the files.
        recordings: db.prepare(`SELECT r.id, r.media_app, r.media_vod_id, s.live_at, s.ended_at FROM recordings r
            JOIN ingest_sessions s ON s.id = r.session_id
            WHERE s.definition_id = ? AND r.state = 'finalized' AND r.mode = 'vod' AND r.media_vod_id IS NOT NULL
            ORDER BY s.live_at DESC LIMIT 100`),
        open: db.prepare(`SELECT count(*) AS n FROM ingest_sessions WHERE state IN ('starting', 'live')`),
    };
    return {
        async get(definitionId) {
            const row = await q.get.get(definitionId);
            return row ? { ...JSON.parse(row.plan), updated_at: Number(row.updated_at) } : null;
        },
        async put(definitionId, plan) { await q.put.run(definitionId, JSON.stringify(plan), clock.now()); },
        recordings: async (definitionId) => (await q.recordings.all(definitionId)).map((r) => ({ ...r, live_at: Number(r.live_at), ended_at: r.ended_at == null ? null : Number(r.ended_at) })),
        /** Streams open on this server right now: while they fill the room, reruns wait (real streams first). */
        openSessions: async () => Number((await q.open.get()).n) || 0,
    };
}

module.exports = { createAlwaysOn };
