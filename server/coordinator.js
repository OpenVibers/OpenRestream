'use strict';
/**
 * The session coordinator (unit openre-session-coordinator). Stateless between ticks: everything it
 * knows is in the database, so it can restart at any time without touching a transport.
 *
 * Each tick:
 *   1. lease         only one coordinator acts at a time (a deploy overlap is harmless)
 *   2. liveness      workers without a heartbeat for leaseMs are 'lost'; their open sessions fail
 *                    (worker_lost) and their outputs go back to pending for another worker
 *   3. orphans       open sessions whose lease expired with no live worker fail too
 *   4. generations   per kind, every ready worker older than the newest ready generation drains
 *                    (deadline = now + drainMaxMs). New sessions then only reach the newest one.
 *   5. outputs       live sessions get their auto-start outputs; pending outputs are assigned to
 *                    the newest ready restream generation, or (where: own) to one of the owner's machines; with
 *                    none of them ready for OPENRE_OWN_TAKEOVER_MS, our server takes over (own_fallback on); a place
 *                    that was live, or that a machine that went away was sending, is taken over at once
 *   6. keys          grace periods that ended become revocations; with OPENRE_ACCOUNT_KEYS a destination with no
 *                    key typed gets its connected account's (server/accounts/stream-keys.js, not waited for)
 *   7. recordings    live sessions get a recording request; requests advance (Media calls)
 *   8. live post     with OPENRE_LIVE_POST a stream that went live is posted once to the owner's Mastodon, Bluesky and
 *                    Nostr they switched on, and edited or taken away when it ends (server/live-post, not waited for)
 *   9. audience      with OPENRE_AUDIENCE each live session's places and chat lines are written once a minute
 *                    (server/audience.js, not waited for)
 * The event relay (outbox → OpenVibe.Events) runs in this process too, and so does the chat relay (server/chat/relay.js,
 * OPENRE_CHAT_RELAY): it reads the chats of the live sessions' destinations while this coordinator holds the lease, and
 * lets them all go when it loses the lease or stops, so only one process ever reads a chat.
 */
const { KINDS, OWN_KIND } = require('./store/workers');
const { assertNotDrill } = require('./config');
const { createKeyFiller } = require('./accounts/stream-keys');
const { createLivePoster } = require('./live-post');
const { createAudience } = require('./audience');
const { createDestinationViewers } = require('./destination-viewers');

// With the relay out off, whatever the API queued anyway is passed on to nothing (and an app is told no chat took it).
const NO_OUT = { offer: () => 0, deleted: () => {}, say: async () => [] };

/** Each destination's chat as the stream page shows it: reading and writing, counts and the last error, never a line. */
function chatStatus(chat) {
    const byDest = new Map();
    const entry = (s) => byDest.get(s.destination_id) || byDest.set(s.destination_id, { destination_id: s.destination_id, stream_id: s.stream_id, platform: s.platform, read: null, write: null }).get(s.destination_id);
    for (const s of chat.status()) entry(s).read = { state: s.state, error: s.error, last_error: s.last_error, lines_a_minute: s.lines_this_minute, held_back: s.held_back };
    for (const s of chat.out ? chat.out.status() : []) entry(s).write = { state: s.state, error: s.error, connect: s.connect || null, last_error: s.last_error, waiting: s.waiting, written: s.written, gathered: s.gathered, dropped: s.dropped };
    return [...byDest.values()];
}

function createCoordinator({ rt, media, lineage = null, chat = null, log = console, holder = `coordinator:${process.pid}`,
    keys = rt.config.accounts.enabled && rt.config.accounts.keys ? createKeyFiller({ store: rt.store, config: rt.config, fetchImpl: rt.fetchImpl, clock: rt.clock, log }) : null,
    livePost = rt.config.livePost.enabled ? createLivePoster({ rt, log }) : null,
    // Without OPENRE_SECRETS_KEY nobody could be told apart from before: nothing is counted, rather than a wrong 0.
    audience = rt.config.whoCame.enabled && rt.config.secretsKey ? createAudience({ rt, viewersFor: createDestinationViewers({ fetchImpl: rt.fetchImpl || null }).viewersFor,
        relayViewers: () => (chat ? chat.status() : []), log }) : null }) {
    const { db, store, config, clock } = rt;
    if (chat && audience && chat.count) chat.count(audience);
    assertNotDrill(config, 'The session coordinator');
    const now = () => clock.now();
    const lease = {
        take: db.prepare(`INSERT INTO leases (name, holder, expires_at) VALUES ('coordinator', @holder, @exp)
            ON CONFLICT(name) DO UPDATE SET holder = @holder, expires_at = @exp WHERE leases.holder = @holder OR leases.expires_at < @now`),
        release: db.prepare("DELETE FROM leases WHERE name = 'coordinator' AND holder = ?"),
    };
    let timer = null;
    let running = false;
    let ticking = null;
    const stats = { ticks: 0, lastTickAt: null, lastError: null, holdsLease: false };

    async function takeLease() {
        const exp = now() + config.workers.leaseMs;
        const ok = (await lease.take.run({ holder, exp, now: now() })).changes > 0;
        stats.holdsLease = ok;
        // The chat relay writes nothing once this lease could have passed to another coordinator (a tick that hangs on
        // Media or the database must not leave two processes sending the same lines).
        if (ok && chat) chat.hold(exp);
        return ok;
    }

    async function failSessionsOf(worker, reason) {
        let n = 0;
        for (const s of await store.sessions.ofWorker(worker.id)) {
            const r = await store.sessions.transition(s.id, 'failed', { reason, actor: 'coordinator' });
            if (r.ok) n++;
        }
        return n;
    }

    /** The synchronous part of a tick (everything but Media calls and the relay). */
    async function syncTick() {
        const out = { lost: 0, failed: 0, drained: 0, outputsCreated: 0, outputsAssigned: 0, keysRevoked: 0, recordingsCreated: 0 };
        // 2. liveness
        const sending = [];
        for (const w of await store.workers.stale(now() - config.workers.leaseMs)) {
            if (await store.workers.lose(w.id, 'heartbeat_missed')) {
                out.lost++;
                out.failed += await failSessionsOf(w, 'worker_lost');
                if (w.kind === OWN_KIND) sending.push(...await store.outputs.releaseSending(w.id));
                else await store.outputs.release(w.id);
                log.warn(`[coordinator] worker ${w.kind}#${w.generation} (${w.id}) lost; sessions failed, outputs released`);
            }
        }
        // The person's machines that went away: the places they were sending go to our server in this tick (own_fallback
        // on), not to another of the person's machines; the rest wait as before. All of this tick's machines together, so
        // the cap keeps the first places of a session in its order, not the first machine's.
        const server = sending.length && config.outputs.ownMachines ? await store.workers.newestReady('restream') : null;
        if (server) out.outputsTakenOver = await store.outputs.takeOver(server, { failed: sending });
        // 3. orphans (lease expired, worker not alive)
        for (const s of await store.sessions.expiredLeases()) {
            const w = s.worker_id ? await store.workers.get(s.worker_id) : null;
            if (w && ['starting', 'ready', 'draining'].includes(w.state) && w.heartbeat_at >= now() - config.workers.leaseMs) continue;
            if ((await store.sessions.transition(s.id, 'failed', { reason: 'lease_expired', actor: 'coordinator' })).ok) out.failed++;
        }
        // 4. generations
        for (const kind of KINDS) {
            const newest = await store.workers.newestReady(kind);
            if (!newest) continue;
            for (const old of await store.workers.olderReady(kind, newest.generation)) {
                if (await store.workers.drain(old.id, now() + config.workers.drainMaxMs)) {
                    out.drained++;
                    log.log(`[coordinator] ${kind}#${old.generation} drains (newest ready is #${newest.generation})`);
                }
            }
        }
        // 5. outputs
        out.outputsCreated = await store.outputs.ensureAutoOutputs();
        const restream = await store.workers.newestReady('restream');
        if (restream) out.outputsAssigned = await store.outputs.assignPending(restream);
        // Outputs of streams with where: own go to their owner's own machines only (OpenVibe.Link, kind restream-own).
        out.outputsAssigned += await store.outputs.assignOwn((owner) => store.workers.ownReady(owner));
        // The machine went away (own_fallback on): after OPENRE_OWN_TAKEOVER_MS our server takes the waiting places over.
        if (restream && config.outputs.ownMachines) out.outputsTakenOver = (out.outputsTakenOver || 0) + await store.outputs.takeOver(restream);
        await store.outputs.stopOrphans();
        // 6. keys
        out.keysRevoked = await store.definitions.expireGraceKeys();
        // 7. recordings (requests only; the Media calls are async below)
        if (media && media.configured) out.recordingsCreated = await store.recordings.ensureRequests();
        return out;
    }

    async function tick() {
        if (ticking) return ticking;
        ticking = (async () => {
            try {
                if (!await takeLease()) {
                    if (chat) chat.stopAll();
                    if (chat && chat.out) chat.out.stopAll();
                    return { skipped: 'lease held by another coordinator' };
                }
                const out = await syncTick();
                // Keys from connected accounts (OPENRE_ACCOUNT_KEYS): started, never waited for; a key that arrives
                // gets its output at the next tick, and nothing else of the stream waits for it.
                if (keys) keys.sync(await store.outputs.keyTargets());
                // Chat places (server/chat/places.js) switched on are written beside the destinations, and a Telegram
                // place is read too: only here, under the lease, so one process polls each bot.
                const places = chat && chat.out ? await store.chatPlaces.targets() : [];
                if (chat) chat.sync([...await store.outputs.chatTargets(), ...places]);
                if (chat && chat.out) chat.out.sync([...await store.outputs.chatWriteTargets(), ...places]);
                // Everybody plays: polls whose time is up end (final counts as openre.poll.result); the rest count votes.
                if (config.polls.enabled) out.pollsEnded = await store.polls.endDue();
                // Captions are kept a minute (server/captions/lines.js), switch on or off; a fault here stops nothing.
                out.captionsDeleted = await store.captions.prune().catch(() => 0);
                if (chat && chat.votes) chat.votes.sync(await store.polls.open());
                // What the API queued (Chat's cleared lines and deletions, an app's lines) goes to the writers now that
                // they know this tick's destinations; the page's status comes back the same way (server/chat/queue.js).
                if (chat && chat.queue) {
                    await chat.queue.pass(chat.out || NO_OUT);
                    await chat.queue.writeStatus(chatStatus(chat));
                }
                // One post when you go live: started, never waited for.
                if (livePost) await livePost.sync();
                // Who came from where: the minute that ended is written, started, never waited for.
                if (audience) audience.tick();
                if (media) out.recordingSteps = await store.recordings.process(media);
                if (lineage) out.lineage = await lineage.refresh();
                stats.ticks++;
                stats.lastTickAt = now();
                stats.lastError = null;
                return out;
            } catch (err) {
                stats.lastError = err.message;
                log.error(`[coordinator] tick failed: ${err.stack || err}`);
                return { error: err.message };
            }
        })().finally(() => { ticking = null; });
        return ticking;
    }

    function schedule() {
        if (!running) return;
        timer = setTimeout(async () => { await tick(); schedule(); }, config.workers.coordinatorIntervalMs);
    }

    return {
        tick,
        syncTick,
        start() { if (!running) { running = true; rt.events.start(); tick().finally(schedule); } },
        async stop() {
            running = false;
            clearTimeout(timer);
            if (ticking) await ticking.catch(() => {});
            if (chat) { chat.stopAll(); await chat.flush(); }
            if (chat && chat.out) { chat.out.stopAll(); await chat.out.flush(); }
            if (chat && chat.votes) await chat.votes.flush();
            if (keys) await keys.flush();
            if (livePost) await livePost.flush();
            if (audience) await audience.idle();
            await rt.events.stop();
            await lease.release.run(holder);
        },
        keys,
        livePost,
        audience,
        stats: () => ({ ...stats, lineage: lineage ? lineage.stats() : null, chat: chat ? chat.status() : null }),
    };
}

module.exports = { createCoordinator };
