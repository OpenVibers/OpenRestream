'use strict';
/**
 * Raid anywhere: a streamer who is live picks the next streamer (on OpenVibe or on a platform); a countdown starts
 * and everybody goes there together when it ends. OPENRE_RAID, off by default; one raid a stream at a time.
 *
 *   start(definition, { to: { place, channel, name }, from_name, countdown_s }, by)
 *       the plan (server/raid/plan.js); Twitch's own raid is asked for now, so Twitch shows its own countdown too
 *       (Twitch's raid goes by itself 90 s after it is asked for, so a longer countdown asks 90 s before its end);
 *       openre.raid.counting goes out first: Live shows the countdown to OpenVibe's viewers, the target sees who
 *       comes and from where
 *   stop(definition, by)   during the countdown: nobody goes, Twitch's raid is taken back (every raid asked for, also
 *                          one whose answer failed), openre.raid.stopped
 *   current(id)            the raid of a stream (kept ten minutes after it ended), or null
 *
 * When the countdown ends, and never sooner by this clock: openre.raid.go (Live moves the viewers who saw the
 * countdown of this raid id), then the line in each other platform's chat, as server/chat/writers.js allows it now (a
 * writer whose limits say no lines, YouTube at the end of its day, gets none and says why). The countdown lives in
 * this process: a restart during it forgets the raid, and nobody is moved.
 *
 * What a stop or the end does happens once even when its event cannot go out (the outbox is down): a stop still takes
 * Twitch's raid back, the end still writes its lines. The event is kept on the raid and sent again, by itself every
 * RETRY_MS (RETRIES times) and by the next stop (DELETE) or go; sending it again never does the rest again.
 */
const { StoreError } = require('../store/definitions');
const { TYPES } = require('../events');
const { newId } = require('../ids');
const { targetOf, planRaid } = require('./plan');

const COUNT_MIN_MS = 10_000;
const COUNT_MAX_MS = 120_000;
const KEEP_MS = 10 * 60_000;
const RETRY_MS = 5_000;
const RETRIES = 6;
// Twitch's own raid goes by itself this long after it was asked for: a longer countdown asks for it this long before its end.
const TWITCH_RAID_MS = 90_000;

const later = (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return () => clearTimeout(t); };

function createRaids({ rt, writers, accounts, schedule = later, log = console }) {
    const { store, events, config } = rt;
    const now = () => rt.clock.now();
    const raids = new Map(); // stream id -> raid
    const starting = new Set(); // stream ids between the first check and the counting event: a second start waits its turn
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const actor = (by) => (by && /^usr_/.test(by) ? { type: 'user', id: by } : { type: 'service', id: by ? String(by).replace(/^svc:/, '') : 'openre' });
    const targetFor = (r, p) => ({ platform: p.place, stream_id: r.stream_id, session_id: r.session_id, destination_id: p.destination_id, room: r.rooms[p.destination_id] });

    const show = (r) => r && ({
        id: r.id, stream_id: r.stream_id, state: r.state, to: r.to, from_name: r.from_name, countdown_ms: r.countdown_ms,
        started_at: iso(r.started_at), go_at: iso(r.go_at), ended_at: iso(r.ended_at),
        places: r.places.map(({ place, destination_id, does, why, error, done }) => ({ place, destination_id, does, why, error, done })),
    });
    async function emit(type, r, by) {
        const { places, ...rest } = show(r);
        await events.enqueue({
            event_type: type, actor: actor(by), subject: { type: 'stream', id: r.stream_id }, visibility: 'internal', priority: 'important',
            payload: { ...rest, raid_id: r.id, owner: { type: 'user', id: r.owner }, places: places.map(({ place, does }) => ({ place, does })) },
        });
    }
    // An event that could not go out stays on the raid (r.unsent) until it does; one sender at a time.
    async function announce(r, type, by) {
        try {
            await emit(type, r, by);
            r.unsent = null;
        } catch (err) {
            r.unsent = { type, by };
            if ((r.tries = (r.tries || 0) + 1) <= RETRIES) {
                schedule(() => resend(r).catch((e) => log.warn(`[raid] ${r.id}: ${type} not sent again: ${e && e.message}`)), RETRY_MS);
            }
            throw err;
        }
    }
    async function resend(r) {
        const u = r.unsent;
        if (!u) return;
        r.unsent = null;
        await announce(r, u.type, u.by);
    }
    function prune() {
        for (const [id, r] of raids) if (r.ended_at && now() - r.ended_at > KEEP_MS) raids.delete(id);
    }

    async function start(d, input = {}, by = null) {
        prune();
        if (starting.has(d.id) || (raids.get(d.id) && raids.get(d.id).state === 'counting')) throw new StoreError(409, 'openre.raid_counting', 'a raid is counting down already; stop it first');
        starting.add(d.id);
        try { return await begin(d, input, by); } finally { starting.delete(d.id); }
    }

    async function begin(d, input, by) {
        // A rerun (always on) is not the streamer live: nobody is moved from it, and Twitch is not asked to raid from a
        // channel that is offline there.
        const live = (await store.sessions.openFor(d.id)).find((s) => s.state === 'live' && !s.rerun);
        if (!live) throw new StoreError(409, 'openre.not_live', 'a raid starts while you are live');
        const to = targetOf(input.to, { liveUrl: config.liveUrl });
        if (to.error) throw new StoreError(400, 'openre.invalid_raid_target', to.error);
        const ms = input.countdown_s === undefined ? config.raid.countdownMs : Number(input.countdown_s) * 1000;
        if (!Number.isFinite(ms) || ms < COUNT_MIN_MS || ms > COUNT_MAX_MS) throw new StoreError(400, 'openre.invalid_countdown', 'countdown_s is 10 to 120');
        const dests = (await store.outputs.destinations(d.id)).filter((x) => x.enabled);
        if (dests.some((x) => x.platform === to.place && x.channel_ref === to.channel)) throw new StoreError(400, 'openre.raid_self', 'that is your own channel');

        const rights = {};
        const raidAs = {};
        for (const x of dests) {
            const t = { platform: x.platform, stream_id: d.id, destination_id: x.id, room: x.channel_ref };
            const chat = x.channel_ref ? Boolean(await accounts.forDestination(t)) : false;
            raidAs[x.id] = x.platform === 'twitch' && to.place === 'twitch' && x.channel_ref ? await accounts.forDestination(t, 'raid') : null;
            rights[x.id] = { chat, raid: Boolean(raidAs[x.id]) };
        }
        const at = now();
        const r = {
            id: newId('raid', at), stream_id: d.id, session_id: live.id, owner: d.owner_subject, state: 'counting', to, countdown_ms: ms,
            from_name: String(input.from_name || '').replace(/\s+/g, ' ').trim().slice(0, 40) || null,
            started_at: at, go_at: at + ms, ended_at: null, rooms: Object.fromEntries(dests.map((x) => [x.id, x.channel_ref])),
            places: planRaid({ target: to, destinations: dests, writers, rights }), cancel: null, unsent: null, tries: 0,
            raidAs, cancelAsk: null,
        };
        const askAt = r.go_at - TWITCH_RAID_MS;
        if (askAt <= at) await askTwitch(r, false);
        try {
            await emit(TYPES.raidCounting, r, by);
        } catch (err) {
            // Nobody saw a countdown, so nobody may go: Twitch's raid is taken back too.
            await untwitch(r);
            throw err;
        }
        raids.set(d.id, r);
        r.cancel = schedule(() => go(r).catch((err) => log.warn(`[raid] ${r.id}: ${err && err.message}`)), ms);
        if (askAt > at) r.cancelAsk = schedule(() => askTwitch(r, true).catch((err) => log.warn(`[raid] ${r.id}: ${err && err.message}`)), askAt - at);
        return show(r);
    }

    // Twitch's own raid, for each place that raids. Asked for later (`later`), the account is looked up again then; a
    // raid asked for counts as started even when its answer failed (Twitch may have started it), so a stop takes it back.
    async function askTwitch(r, later) {
        for (const p of r.places.filter((q) => q.does === 'raid' && !q.asked)) {
            if (r.state !== 'counting') return;
            try {
                const a = later ? await accounts.forDestination(targetFor(r, p), 'raid') : r.raidAs[p.destination_id];
                if (!a) throw new Error('Twitch is not connected for raids any more.');
                if (r.state !== 'counting') return;
                r.raidAs[p.destination_id] = a;
                p.asked = true;
                await writers.twitch.raid(r.to.channel, a);
            } catch (err) {
                p.error = err.message;
                p.does = p.text ? 'line' : 'nothing';
            }
            // Stopped while Twitch was asked: its raid is taken back now.
            if (p.asked && r.state === 'stopped') await untwitch(r, [p]);
        }
    }

    async function stop(d, by = null) {
        const r = raids.get(d.id);
        // Stopped already, but its event did not go out: only the event is sent again, Twitch's raid was taken back.
        if (r && r.state === 'stopped' && r.unsent) { await resend(r); return show(r); }
        if (!r || r.state !== 'counting') throw new StoreError(409, 'openre.no_raid', 'no raid is counting down');
        r.state = 'stopped';
        r.ended_at = now();
        if (r.cancel) r.cancel();
        if (r.cancelAsk) r.cancelAsk();
        try {
            await announce(r, TYPES.raidStopped, by);
        } finally {
            // Nobody goes, whether or not the event went out.
            await untwitch(r);
        }
        return show(r);
    }

    // Each raid asked for is taken back, with the account it was asked as when the lookup fails or finds none now.
    async function untwitch(r, list = r.places.filter((q) => q.asked)) {
        for (const p of list) {
            const a = (await accounts.forDestination(targetFor(r, p), 'raid').catch(() => null)) || r.raidAs[p.destination_id];
            if (!a) { p.error = 'Twitch\'s raid could not be taken back: stop it on Twitch.'; continue; }
            await writers.twitch.unraid(a).catch((err) => { p.error = `Twitch's raid could not be taken back: ${err.message}`; });
        }
    }

    async function go(r) {
        // Gone already, but openre.raid.go did not go out: only the event is sent again, the lines were written.
        if (r.state === 'gone' && r.unsent) { await resend(r); return show(r); }
        if (r.state !== 'counting' || raids.get(r.stream_id) !== r) return show(r);
        // Nobody goes before the countdown they saw has ended.
        if (now() < r.go_at) { r.cancel = schedule(() => go(r).catch(() => {}), r.go_at - now()); return show(r); }
        r.state = 'gone';
        r.ended_at = now();
        try {
            await announce(r, TYPES.raidGo, r.owner);
        } finally {
            // The other chats hear where everybody went, whether or not the event went out.
            await writeLines(r);
        }
        return show(r);
    }

    async function writeLines(r) {
        for (const p of r.places) {
            if (p.does === 'raid' || p.does === 'move') { p.done = true; continue; }
            if (p.does !== 'line') continue;
            try {
                const target = targetFor(r, p);
                const a = await accounts.forDestination(target);
                if (!a) throw new Error('Not connected any more.');
                const { lines, why } = writers[p.place].limits(a);
                if (!(lines > 0)) throw new Error(why || 'That chat takes no lines now.');
                await writers[p.place].write(target, p.text, a);
                p.done = true;
            } catch (err) { p.error = err.message; }
        }
    }

    return { start, stop, go: async (id) => (raids.get(id) ? await go(raids.get(id)) : null), current: (id) => { prune(); return show(raids.get(id)) || null; } };
}

module.exports = { createRaids, COUNT_MIN_MS, COUNT_MAX_MS, RETRY_MS, TWITCH_RAID_MS };
