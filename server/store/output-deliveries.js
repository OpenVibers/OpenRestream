'use strict';

/** Internal only. A receipt describes one FFmpeg attempt, never the desired configuration on its own. */
function createOutputDeliveries({ db, config, clock }) {
    // Compare both generations and both identities. A worker's still-running old process is not proof of an edit,
    // stop/start, or reassignment; the original OpenRestream ingest session must still be live and leased.
    const joined = `JOIN ingest_sessions s ON s.id = o.session_id
        JOIN stream_definitions sd ON sd.id = s.definition_id
        JOIN destinations d ON d.id = o.destination_id AND d.definition_id = sd.id
        JOIN workers w ON w.id = o.worker_id AND w.generation = o.worker_generation`;
    const eligible = `o.desired = 'run' AND s.state = 'live' AND s.desired_state = 'run'
        AND s.lease_expires_at > @now AND sd.state = 'active' AND sd.record_to IS NULL
        AND d.enabled = 1 AND d.hold_reason IS NULL
        AND w.kind = 'restream' AND w.state IN ('ready', 'draining') AND w.heartbeat_at >= @workerSince`;
    const current = `p.session_id = o.session_id AND p.output_epoch = o.delivery_epoch
        AND p.destination_id = d.id AND p.destination_generation = d.delivery_generation
        AND p.worker_id = w.id AND p.worker_generation = w.generation
        AND p.platform = d.platform AND p.channel_ref IS NOT DISTINCT FROM d.channel_ref`;
    const begin = db.prepare(`INSERT INTO output_delivery_receipts
        (output_id, session_id, output_epoch, destination_id, destination_generation, worker_id, worker_generation,
         attempt_id, platform, channel_ref)
        SELECT o.id, s.id, o.delivery_epoch, d.id, d.delivery_generation, w.id, w.generation,
               @attemptId, d.platform, d.channel_ref FROM outputs o ${joined}
        WHERE o.id = @outputId AND s.id = @sessionId AND o.delivery_epoch = @outputEpoch
          AND d.id = @destinationId AND d.delivery_generation = @destinationGeneration
          AND d.platform = @platform AND d.channel_ref IS NOT DISTINCT FROM @channelRef
          AND w.id = @workerId AND w.generation = @workerGeneration AND ${eligible}
        ON CONFLICT (output_id) DO UPDATE SET session_id = EXCLUDED.session_id, output_epoch = EXCLUDED.output_epoch,
            destination_id = EXCLUDED.destination_id, destination_generation = EXCLUDED.destination_generation,
            worker_id = EXCLUDED.worker_id, worker_generation = EXCLUDED.worker_generation, attempt_id = EXCLUDED.attempt_id,
            platform = EXCLUDED.platform, channel_ref = EXCLUDED.channel_ref, acknowledged_at = NULL
        WHERE output_delivery_receipts.output_epoch <= EXCLUDED.output_epoch`);
    // The acknowledgement is the time the worker saw the progress (never in the future), not when this write ran:
    // a write that waited on registration or the database must not make an older frame look fresh.
    const acknowledge = db.prepare(`UPDATE output_delivery_receipts p
        SET acknowledged_at = GREATEST(p.acknowledged_at, LEAST(CAST(@observedAt AS bigint), CAST(@now AS bigint)))
        WHERE p.output_id = @outputId AND p.attempt_id = @attemptId AND LEAST(CAST(@observedAt AS bigint), CAST(@now AS bigint)) >= @ackSince AND EXISTS (
            SELECT 1 FROM outputs o ${joined}
             WHERE o.id = p.output_id AND o.state IN ('pending', 'starting', 'live', 'error') AND ${current} AND ${eligible}
        )`);
    const end = db.prepare('DELETE FROM output_delivery_receipts WHERE output_id = ? AND attempt_id = ?');
    const active = db.prepare(`SELECT p.output_id, p.destination_id, p.destination_generation, p.attempt_id,
            p.worker_generation, p.platform, p.channel_ref, p.acknowledged_at
        FROM output_delivery_receipts p JOIN outputs o ON o.id = p.output_id ${joined}
        WHERE s.id = @sessionId AND sd.owner_subject = @ownerSubject AND o.state = 'live'
          AND EXISTS (SELECT 1 FROM external_refs x WHERE x.definition_id = sd.id
                     AND x.service = 'live' AND x.type = 'managed_stream' AND x.ref_id = @slotId)
          AND p.acknowledged_at >= @ackSince AND p.acknowledged_at <= @now AND ${current} AND ${eligible}
        ORDER BY p.output_id`);

    function time() {
        const now = clock.now();
        return { now, workerSince: now - config.workers.leaseMs, ackSince: now - config.outputs.liveAckTimeoutMs };
    }

    function channelRef(platform, ref) {
        if (typeof ref !== 'string') return null;
        if (platform === 'kick' && /^[a-z0-9_-]{1,40}$/.test(ref)) return ref;
        if (platform === 'twitch' && /^[a-z0-9_]{1,25}$/.test(ref)) return ref;
        if (platform === 'youtube' && /^UC[a-zA-Z0-9_-]{8,62}$/.test(ref)) return ref;
        return null;
    }

    return {
        begin: async (attempt) => (await begin.run({ ...attempt, ...time() })).changes === 1,
        acknowledge: async ({ outputId, attemptId, observedAt }) => {
            const t = time();
            const seen = Number.isFinite(observedAt) ? observedAt : t.now;
            return (await acknowledge.run({ outputId, attemptId, ...t, observedAt: seen })).changes === 1;
        },
        end: async ({ outputId, attemptId }) => (await end.run(outputId, attemptId)).changes === 1,
        currentForSession: async (sessionId, ownerSubject, slotId) =>
            (await active.all({ sessionId, ownerSubject, slotId, ...time() })).map((row) => ({
                output_id: row.output_id,
                destination_id: row.destination_id,
                destination_generation: row.destination_generation,
                output_attempt_id: row.attempt_id,
                worker_generation: row.worker_generation,
                platform: row.platform,
                channel_ref: channelRef(row.platform, row.channel_ref),
                acknowledged_at: new Date(row.acknowledged_at).toISOString(),
            })),
    };
}

module.exports = { createOutputDeliveries };
