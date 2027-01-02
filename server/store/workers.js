'use strict';
/**
 * Transport worker registry: which process of which kind and generation is alive, and which
 * generation takes new sessions.
 *
 *   register()   a worker process starts: it gets the next generation number for its kind
 *   ready()      it can take new sessions; the coordinator then drains every older generation
 *   heartbeat()  every few seconds; the same write renews the lease of every session it owns
 *   draining     set by the coordinator: take no new sessions, keep the running ones until they
 *                end or the drain deadline passes
 *   stopped      the worker exited cleanly (idle after a drain, or never had a session)
 *   lost         no heartbeat within the lease: the coordinator fails its sessions
 *
 * Generation numbers are per kind and only ever grow, so "the newest ready generation" is one
 * indexed read and two releases can run side by side without guessing which is newer.
 */
const os = require('os');
const { newId } = require('../ids');
const { parseJson } = require('./definitions');

// T4 decision 2: one kind per transport. The 'webrtc-ingest' and 'sfu' kinds collapsed into the one
// 'webrtc' worker (migration 0002 rewrites any stored rows).
const KINDS = Object.freeze(['rtmp-ingest', 'restream', 'webrtc', 'jsmpeg']);
// A person's own machine (OpenVibe.Link) is not one of our generations: it belongs to one person, carries only that
// person's outputs, and never drains another person's machine. It is kept out of KINDS (the coordinator's drain loop).
const OWN_KIND = 'restream-own';
const ALIVE = "('starting', 'ready', 'draining')";

function createWorkers({ db, config, clock }) {
    const now = () => clock.now();
    const q = {
        maxGen: db.prepare('SELECT COALESCE(MAX(generation), 0) AS g FROM workers WHERE kind = ?'),
        insert: db.prepare(`INSERT INTO workers (id, kind, generation, release, pid, host, state, endpoints, started_at, heartbeat_at)
            VALUES (@id, @kind, @generation, @release, @pid, @host, 'starting', @endpoints, @now, @now)`),
        get: db.prepare('SELECT * FROM workers WHERE id = ?'),
        heartbeat: db.prepare(`UPDATE workers SET heartbeat_at = ? WHERE id = ? AND state IN ${ALIVE}`),
        setFits: db.prepare(`UPDATE workers SET fits = ? WHERE id = ? AND kind = '${OWN_KIND}' AND state IN ${ALIVE}`),
        renewLeases: db.prepare("UPDATE ingest_sessions SET lease_expires_at = ? WHERE worker_id = ? AND state IN ('starting', 'live', 'ending')"),
        setReady: db.prepare("UPDATE workers SET state = 'ready', ready_at = ?, heartbeat_at = ? WHERE id = ? AND state = 'starting'"),
        setEndpoints: db.prepare('UPDATE workers SET endpoints = ? WHERE id = ?'),
        drain: db.prepare(`UPDATE workers SET state = 'draining', drain_started_at = ?, drain_deadline = ? WHERE id = ? AND state IN ('starting', 'ready')`),
        stop: db.prepare(`UPDATE workers SET state = 'stopped', stopped_at = ?, stop_reason = ? WHERE id = ? AND state IN ${ALIVE}`),
        lose: db.prepare(`UPDATE workers SET state = 'lost', stopped_at = ?, stop_reason = ? WHERE id = ? AND state IN ${ALIVE}`),
        newestReady: db.prepare("SELECT * FROM workers WHERE kind = ? AND state = 'ready' ORDER BY generation DESC LIMIT 1"),
        stale: db.prepare(`SELECT * FROM workers WHERE state IN ${ALIVE} AND heartbeat_at < ?`),
        olderReady: db.prepare("SELECT * FROM workers WHERE kind = ? AND state IN ('starting', 'ready') AND generation < ?"),
        // Our transport workers (readiness, the staff list): a person's machine is theirs, listed only to them (ofOwner).
        alive: db.prepare(`SELECT * FROM workers WHERE state IN ${ALIVE} AND kind <> '${OWN_KIND}' ORDER BY kind, generation`),
        recent: db.prepare(`SELECT * FROM workers WHERE kind <> '${OWN_KIND}' ORDER BY started_at DESC LIMIT ?`),
        insertOwn: db.prepare(`INSERT INTO workers (id, kind, generation, release, host, state, endpoints, started_at, ready_at, heartbeat_at,
            owner_subject, link_id, seal_key) VALUES (@id, '${OWN_KIND}', @generation, @release, @host, 'ready', '{}', @now, @now, @now, @owner, @link, @sealKey)`),
        // The person's ready machines, the least loaded first (two machines of one person share the work).
        ownReady: db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM outputs o WHERE o.worker_id = w.id AND o.state IN ('pending', 'starting', 'live', 'error')) AS carries
            FROM workers w WHERE w.kind = '${OWN_KIND}' AND w.owner_subject = ? AND w.state = 'ready' AND w.heartbeat_at >= ? ORDER BY carries, w.generation`),
        ofOwner: db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM outputs o WHERE o.worker_id = w.id AND o.state IN ('pending', 'starting', 'live', 'error')) AS carries
            FROM workers w WHERE w.kind = '${OWN_KIND}' AND w.owner_subject = ? AND w.state IN ${ALIVE} ORDER BY w.started_at`),
        ofLink: db.prepare(`SELECT * FROM workers WHERE kind = '${OWN_KIND}' AND link_id = ? AND state IN ${ALIVE}`),
    };

    const shape = (w) => (w ? { ...w, endpoints: parseJson(w.endpoints, {}) } : null);

    async function register({ kind, release = config.release, pid = process.pid, host = os.hostname(), endpoints = {} }) {
        if (!KINDS.includes(kind)) throw new Error(`unknown worker kind ${kind}`);
        const id = newId('worker', now());
        await db.tx(async () => {
            const generation = (await q.maxGen.get(kind)).g + 1;
            await q.insert.run({ id, kind, generation, release, pid, host, endpoints: JSON.stringify(endpoints), now: now() });
        });
        return shape(await q.get.get(id));
    }

    /** A person's machine signs in: it is ready at once, and only ever theirs. */
    async function registerOwn({ owner, link, sealKey, release = null, host = null }) {
        const id = newId('worker', now());
        await db.tx(async () => {
            const generation = (await q.maxGen.get(OWN_KIND)).g + 1;
            await q.insertOwn.run({ id, generation, release, host, owner, link, sealKey, now: now() });
        });
        return shape(await q.get.get(id));
    }

    return {
        KINDS,
        OWN_KIND,
        register,
        registerOwn,
        /** The person's machines that may be given a place: ready, and heard from within two beats. */
        ownReady: async (owner) => (await q.ownReady.all(owner, now() - config.workers.ownFreshMs)).map(shape),
        ofOwner: async (owner) => (await q.ofOwner.all(owner)).map(shape),
        /** The Link's machine rows still alive (one Link is one machine: a new sign-in ends the earlier run). */
        ofLink: async (link) => (await q.ofLink.all(link)).map(shape),
        get: async (id) => shape(await q.get.get(id)),
        ready: async (id) => (await q.setReady.run(now(), now(), id)).changes > 0,
        setEndpoints: async (id, endpoints) => await q.setEndpoints.run(JSON.stringify(endpoints), id),
        /**
         * Heartbeat + renew the leases of every session this worker owns, in one transaction. A person's machine may say
         * how many places it carries by its own upload test (fits); left out, the last one it said stays.
         */
        async heartbeat(id, { fits } = {}) {
            return await db.tx(async () => {
                const alive = (await q.heartbeat.run(now(), id)).changes > 0;
                if (alive) await q.renewLeases.run(now() + config.workers.leaseMs, id);
                if (alive && fits !== undefined) await q.setFits.run(fits, id);
                return shape(await q.get.get(id));
            });
        },
        drain: async (id, deadline) => (await q.drain.run(now(), deadline, id)).changes > 0,
        stop: async (id, reason) => (await q.stop.run(now(), reason || 'exit', id)).changes > 0,
        lose: async (id, reason) => (await q.lose.run(now(), reason || 'lease_expired', id)).changes > 0,
        newestReady: async (kind) => shape(await q.newestReady.get(kind)),
        stale: async (before) => (await q.stale.all(before)).map(shape),
        olderReady: async (kind, generation) => (await q.olderReady.all(kind, generation)).map(shape),
        alive: async () => (await q.alive.all()).map(shape),
        recent: async (limit = 50) => (await q.recent.all(limit)).map(shape),
    };
}

module.exports = { createWorkers, KINDS, OWN_KIND };
