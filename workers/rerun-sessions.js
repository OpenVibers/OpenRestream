'use strict';
/**
 * Always on, the sessions (OPENRE_ALWAYS_ON, off by default): the RTMP ingest worker starts a rerun session for each stream
 * whose plan says a rerun plays now (server/always-on.js decide), and ends it when that is no longer so. The player is
 * workers/rerun.js; its relay is what the session's readers get at /live/<session id>.flv, as for a live stream.
 *
 * A rerun session is a session like any other, with media_info.source 'rerun': every answer and event says `rerun: true`,
 * it is never recorded or posted as live, and its outputs go only to the places whose catalogue entry allows reruns.
 * Each time a recording starts, its id and day are written into the session's media_info (`recording_id`, `recorded_at`:
 * that recording's start), in order, so OpenVibe.Live's chip and cards say the recording's day, not the rerun's.
 * Real streams first:
 * - the streamer goes live over RTMP on this worker: handOver() gives them this very session (store.sessions.takeOver),
 *   so every place keeps its one connection and their picture takes over at its first keyframe (workers/rtmp-ingest.js);
 * - the streamer goes live anywhere else (another protocol or worker): store.sessions.admit ends the rerun in the same
 *   transaction, and our player of it is let go at the next beat (2 s);
 * - the server is full (OPENRE_ALWAYS_ON_ROOM open sessions, reruns too): no rerun starts, and the newest rerun ends
 *   while there are more than that;
 * - outside the plan's hours, the plan switched off, or nothing left that may play: it ends (the last: that stream rests
 *   10 minutes before it is tried again);
 * - the worker drains: its reruns end at once (the newest generation starts them again), one that was starting at the
 *   next beat; the worker counts them (active()) until each session is written ended, so it never exits mid-end.
 */
const alwaysOn = require('../server/always-on');
const { createRerunPlayer } = require('./rerun');

const OPEN = ['starting', 'live'];
const REST_MS = 10 * 60 * 1000;

function createRerunSessions({ rt, runtime, media, rawUrlOf, log = console, createPlayer = createRerunPlayer, spawnImpl }) {
    const { store, config, clock } = rt;
    const running = new Map(); // session id → { definitionId, player }
    const resting = new Map(); // stream id → until when it is not tried again
    let ending = 0; // ends whose session is not written yet: the worker waits for them before it exits
    let opening = 0; // starts under way (a session may be open before it is in `running`): the same
    let ticking = null;
    const actor = () => `worker:${runtime.me ? runtime.me.id : 'unknown'}`;

    /** What the plan says now for the stream, with `busy` the other open sessions on the server. */
    async function verdict(definitionId, plan, busy) {
        const d = await store.definitions.get(definitionId);
        if (!d || d.state === 'archived' || d.record_to) return { d, v: { plays: false, why: 'gone' }, reason: 'rerun_off', recordings: [], limits: [] };
        const [destinations, open, recordings] = await Promise.all([
            store.outputs.destinations(d.id), store.sessions.openFor(d.id), store.alwaysOn.eligible(d.id, plan.recordings || []),
        ]);
        const live = open.filter((s) => !s.rerun);
        const now = clock.now();
        const v = alwaysOn.decide({ plan, definition: d, recordings, places: alwaysOn.places(d, destinations), open: live, busy, room: config.alwaysOn.room, now });
        const reason = !plan.on ? 'rerun_off' : live.length ? 'streamer_live' : !alwaysOn.inHours(plan, now) ? 'rerun_hours' : busy >= config.alwaysOn.room ? 'rerun_room' : 'rerun_over';
        return { d, v, reason, recordings, limits: alwaysOn.rerunLimits(destinations) };
    }

    /** The session ends (its outputs with it) and its player stops; a session that is not open any more stays as it is. */
    async function end(sessionId, reason) {
        const r = running.get(sessionId);
        running.delete(sessionId);
        // Nothing (more) may play: that stream is not tried again for a while, so no session is opened every beat.
        if (r && reason === 'rerun_over') resting.set(r.definitionId, clock.now() + REST_MS);
        if (r && r.player) r.player.stop();
        ending++;
        let f;
        try { f = await store.sessions.finish(sessionId, { reason, actor: actor() }); } finally { ending--; }
        if (f.ok) log.log(`[rerun] session ${sessionId} ended (${reason})`);
        return Boolean(r);
    }

    async function start(d, plan, recordings, limits) {
        opening++;
        try { return await begin(d, plan, recordings, limits); } finally { opening--; }
    }

    async function begin(d, plan, recordings, limits) {
        const a = await store.sessions.admit({ definition: d, key: null, protocol: 'rtmp', worker: runtime.me, source: 'rerun' });
        if (a.error) return false; // somebody is live, or another generation plays it
        const id = a.session.id;
        const r = { definitionId: d.id, player: null, limits, told: Promise.resolve() };
        running.set(id, r);
        r.player = createPlayer({
            sessionId: id, rawUrl: rawUrlOf(id), recordings, timeZone: plan.time_zone, media, config, log, ...(spawnImpl ? { spawnImpl } : {}),
            // Copied, never encoded, when it fits every place that takes the rerun now (their limits, read each beat).
            copyOf: (rec) => alwaysOn.copies(rec.shape, r.limits),
            // One write after the other, so the recording that started last is the one the session says.
            onPlay: (rec) => {
                r.told = r.told.then(() => store.sessions.setRerunPlaying(id, rec))
                    .catch((err) => log.error(`[rerun] ${id}: which recording plays not written: ${err.message}`));
            },
            onEnd: (why) => {
                if (running.get(id) !== r) return;
                log.log(`[rerun] ${id}: ${why}`);
                end(id, 'rerun_over').catch((err) => log.error(`[rerun] end ${id}: ${err.message}`));
            },
        });
        let p;
        try { p = await r.player.start(); } catch (err) { p = { why: `Media could not be asked: ${err.message}` }; }
        if (running.get(id) !== r) return false; // the streamer went live meanwhile
        if (!p.playing) { await end(id, 'rerun_over'); log.log(`[rerun] ${id}: ${p.why}`); return false; }
        await r.told; // the first recording's day is in the session before it is live
        const t = await store.sessions.transition(id, 'live', { reason: 'rerun_playing', actor: actor() });
        if (!t.ok) { await end(id, 'rerun_over'); return false; }
        log.log(`[rerun] session ${id} plays for ${d.id}`);
        return true;
    }

    async function pass() {
        let busy = await store.alwaysOn.openSessions();
        // The ones that play, the newest first (it gives its room up first): still wanted?
        for (const [id, r] of [...running].reverse()) {
            const s = await store.sessions.get(id);
            if (!s || !OPEN.includes(s.state)) { running.delete(id); r.player.stop(); continue; } // ended elsewhere (the streamer is live)
            // Draining: one that was starting while the drain came (endAll did not see it yet) ends now too.
            if (runtime.draining) { await end(id, 'drain'); busy--; continue; }
            const plan = (await store.alwaysOn.get(r.definitionId)) || alwaysOn.OFF;
            const { v, reason, limits } = await verdict(r.definitionId, plan, busy - 1);
            if (running.get(id) !== r) continue; // handed over to the streamer meanwhile
            if (!v.plays) { await end(id, reason); busy--; } else r.limits = limits;
        }
        if (runtime.draining || !runtime.me || runtime.me.state !== 'ready' || !media.configured) return;
        const playing = new Set([...running.values()].map((r) => r.definitionId));
        for (const { definition_id: id, plan } of await store.alwaysOn.plansOn()) {
            if (busy >= config.alwaysOn.room) return;
            if (playing.has(id) || (resting.get(id) || 0) > clock.now()) continue;
            const { d, v, recordings, limits } = await verdict(id, plan, busy);
            if (v.plays && await start(d, plan, recordings, limits)) busy++;
        }
    }

    return {
        /** Every beat: end what may no longer play, start what may. One pass at a time. */
        tick() {
            if (!config.alwaysOn.enabled) return Promise.resolve();
            if (!ticking) ticking = pass().catch((err) => log.error(`[rerun] pass failed: ${err.stack || err}`)).finally(() => { ticking = null; });
            return ticking;
        },
        /**
         * The streamer of `definition` goes live over RTMP on this worker: a rerun of it that plays here becomes their
         * session (→ { sessionId, player }, the player handed over to the caller and no longer ours), or null when none
         * plays here or it could not be taken over (it is ended then, streamer_live, before the streamer is admitted).
         * source: the session's media_info.source from now on ('door': a stream through the RTMP door, key null).
         */
        async handOver(definition, key, source = null) {
            for (const [id, r] of [...running]) {
                if (r.definitionId !== definition.id) continue;
                const t = r.player ? await store.sessions.takeOver(id, { key, worker: runtime.me, source }) : { ok: false };
                if (running.get(id) !== r) return null; // it ended meanwhile
                if (!t.ok) { await end(id, 'streamer_live'); return null; }
                running.delete(id);
                log.log(`[rerun] session ${id}: the streamer takes it over`);
                return { sessionId: id, player: r.player };
            }
            return null;
        },
        has: (sessionId) => running.has(sessionId),
        /** What the worker still carries: the reruns that play, and the ends not written yet (its activeCount). */
        active: () => running.size + ending + opening,
        end,
        /** The relay readers of a rerun session subscribe to, or null. */
        relay: (sessionId) => (running.has(sessionId) && running.get(sessionId).player ? running.get(sessionId).player.relay : null),
        /** The worker drains: its reruns end now, so they start again on the newest generation. */
        async endAll(reason) { for (const id of [...running.keys()]) await end(id, reason); },
        /** The worker goes (its sessions are failed already, or ended): the players stop, nothing is written. */
        close() { for (const r of running.values()) if (r.player) r.player.stop(); running.clear(); },
        sessions: () => [...running.keys()],
    };
}

module.exports = { createRerunSessions };
