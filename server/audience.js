'use strict';
/**
 * Who came from where (design idea 13, OPENRE_AUDIENCE, off by default): what each place brought to a live session.
 *
 * Kept, and only this (migration 0032):
 *   audience_minutes  a row a session, place and minute: the place's viewers (null when it did not say, with why), the
 *                     chat lines read there, the people whose first line of the session came that minute, how many of
 *                     them wrote in this stream's chat in the 30 days before, the paid lines. No name, no text.
 *   audience_writers  for "wrote before" only: HMAC(key, stream + platform + the writer's id there) with their last session
 *                     and when, deleted 30 days after that. The key comes from OPENRE_SECRETS_KEY and is never stored.
 * The places: OpenVibe (Live's own viewers of the stream's slot; its chat is OpenVibe.Chat's and not counted here, so its
 * chat numbers are null and named) and each platform a live session sends to (the platform's viewers from
 * server/destination-viewers.js, else the chat relay's own count; chat lines from the relay, our own echoes left out).
 * The coordinator calls tick() under its lease; a minute is written once, at its first tick of the next minute.
 */
const crypto = require('crypto');
const catalogue = require('./catalogue');
const { TYPES } = require('./events');

const MINUTE = 60_000;
const LIFE_MS = 30 * 24 * 3600_000;
const PAID = new Set(['rant']);   // Rumble's rants (server/chat/rumble.js); no other reader marks a paid line yet
const KEYS_A_MINUTE = 5000;

/** (stream, platform, writer id) → its keyed hash, or null without OPENRE_SECRETS_KEY. */
function writerKeys(secret) {
    if (!secret) return null;
    const key = Buffer.from(crypto.hkdfSync('sha256', String(secret), Buffer.alloc(0), 'openre audience writers', 32));
    return (stream, platform, id) => crypto.createHmac('sha256', key).update(`${stream}\0${platform}\0${id}`).digest('base64url');
}

/** OpenVibe's place: Live's count of its own viewers of the stream's slot ({ viewers, why }). */
async function liveViewers(d, { base, fetchImpl }) {
    const slot = (d.external_refs || []).find((r) => r.service === 'live' && r.type === 'managed_stream');
    const name = slot && /\/@([A-Za-z0-9_.-]{1,60})/.exec(slot.label || '');
    if (!name) return { viewers: null, why: 'no_channel' };
    try {
        const r = await fetchImpl(`${base}/api/streams/channel/${encodeURIComponent(name[1])}/viewers?slot=${encodeURIComponent(slot.id)}`, { signal: AbortSignal.timeout(5000) });
        const j = r.ok ? await r.json() : null;
        const n = Number(((j && Array.isArray(j.places) ? j.places : []).find((p) => p && p.key === 'openvibe') || {}).count);
        return Number.isInteger(n) && n >= 0 ? { viewers: n, why: null } : { viewers: null, why: 'unavailable' };
    } catch { return { viewers: null, why: 'unavailable' }; }
}

function createAudience({ rt, viewersFor, relayViewers = () => [], env = process.env, log = console }) {
    const { db, store, config, clock } = rt;
    const keyOf = writerKeys(config.secretsKey);
    const live = { base: String(env.OV_LIVE_INTERNAL_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''), fetchImpl: rt.fetchImpl || globalThis.fetch };
    const floor = (t) => Math.floor(t / MINUTE) * MINUTE;
    let minute = floor(clock.now());
    let pending = new Map();
    let busy = null;

    /** A line the relay read (never an echo): counted for its session and platform; only its writer's keyed hash is kept. */
    function line(t, l) {
        if (!t || !t.session_id || !l) return;
        const k = `${t.session_id}\0${t.platform}`;
        const p = pending.get(k) || pending.set(k, { session_id: t.session_id, stream_id: t.stream_id, place: t.platform, lines: 0, paid: 0, keys: new Set() }).get(k);
        p.lines++;
        if (l.writer && (l.writer.badges || []).some((b) => b && PAID.has(b.id))) p.paid++;
        const who = l.writer && (l.writer.id || l.writer.login);
        if (who && keyOf && p.keys.size < KEYS_A_MINUTE) p.keys.add(keyOf(t.stream_id, t.platform, who));
    }

    async function write(at, lines) {
        const rows = new Map();
        const row = (s, place) => rows.get(`${s}\0${place}`) || rows.set(`${s}\0${place}`, { s, place, viewers: null, why: null, lines: 0, people: 0, back: 0, paid: 0 }).get(`${s}\0${place}`);
        const relay = new Map(relayViewers().filter((v) => v.viewers).map((v) => [v.destination_id, v.viewers]));
        for (const s of await store.sessions.live()) {
            const d = await store.definitions.get(s.definition_id);
            // The session is counted, under the title and category it has now (the last minute's wins).
            if (d) {
                await db.exec(`INSERT INTO audience_sessions (session_id, stream_id, title, category)
                    SELECT $1, $2, COALESCE(c.title, $3), c.category FROM (SELECT 1) AS one LEFT JOIN audience_channel c ON c.stream_id = $2
                    ON CONFLICT (session_id) DO UPDATE SET title = EXCLUDED.title, category = EXCLUDED.category`, [s.id, d.id, d.title]);
            }
            if (d && d.mirror_to_live) Object.assign(row(s.id, 'openvibe'), await liveViewers(d, live));
            for (const o of (await store.outputs.outputsOfSession(s.id)).filter((x) => x.desired === 'run')) {
                const dest = await store.outputs.destinationRow(o.destination_id);
                if (!dest) continue;
                const v = await viewersFor(dest, s.id);
                const rv = relay.get(dest.id);
                const n = v && v.viewers != null ? v.viewers : rv && at - Date.parse(rv.at) < 2 * MINUTE ? rv.count : null;
                const r = row(s.id, dest.platform);
                if (n != null) Object.assign(r, { viewers: (r.viewers || 0) + n, why: null });
                else if (r.viewers == null) r.why = (v && v.reason) || 'unavailable';
            }
        }
        for (const p of lines.values()) {
            const r = row(p.session_id, p.place);
            r.lines += p.lines;
            r.paid += p.paid;
            if (!p.keys.size) continue;
            const keys = [...p.keys];
            const had = new Map((await db.many('SELECT writer_key, session_id, seen_at FROM audience_writers WHERE stream_id = $1 AND writer_key = ANY($2)', [p.stream_id, keys])).map((h) => [h.writer_key, h]));
            for (const k of keys) {
                const h = had.get(k);
                if (h && h.session_id === p.session_id) continue;
                r.people++;
                if (h && Number(h.seen_at) >= at - LIFE_MS) r.back++;
            }
            await db.exec(`INSERT INTO audience_writers (stream_id, writer_key, session_id, seen_at) SELECT $1, k, $3, $4 FROM unnest($2::text[]) AS k
                ON CONFLICT (stream_id, writer_key) DO UPDATE SET session_id = EXCLUDED.session_id, seen_at = EXCLUDED.seen_at`, [p.stream_id, keys, p.session_id, at]);
        }
        for (const r of rows.values()) {
            await db.exec(`INSERT INTO audience_minutes (session_id, place, minute, viewers, why, lines, people, came_back, paid) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT (session_id, place, minute) DO UPDATE SET viewers = COALESCE(EXCLUDED.viewers, audience_minutes.viewers),
                    why = CASE WHEN COALESCE(EXCLUDED.viewers, audience_minutes.viewers) IS NULL THEN EXCLUDED.why END, lines = audience_minutes.lines + EXCLUDED.lines,
                    people = audience_minutes.people + EXCLUDED.people, came_back = audience_minutes.came_back + EXCLUDED.came_back, paid = audience_minutes.paid + EXCLUDED.paid`,
            [r.s, r.place, at, r.viewers, r.viewers == null ? r.why : null, r.lines, r.people, r.back, r.paid]);
        }
        await db.exec('DELETE FROM audience_writers WHERE seen_at < $1', [at - LIFE_MS]);
    }

    /**
     * At the first tick of a new minute the last one is written (started, never waited for by the coordinator). After
     * ticks that did not come, the sample is of the last whole minute; the minutes between have none (a gap, null).
     */
    function tick() {
        const m = floor(clock.now());
        if (busy || m === minute) return busy || Promise.resolve();
        const at = Math.max(minute, m - MINUTE);
        const lines = pending;
        minute = m;
        pending = new Map();
        busy = write(at, lines).catch((err) => log.warn(`[audience] minute not written (${err && err.message})`))
            .then(() => recap(m)).catch((err) => log.warn(`[audience] totals not sent (${err && err.message})`))
            .finally(() => { busy = null; });
        return busy;
    }

    /**
     * openre.session.audience: once a counted session ended and its last minute is written (it ended before `upTo`, the
     * start of the minute not written yet), its totals go out once, for Live's recap card. A session never counted has none.
     */
    async function recap(upTo) {
        const due = await db.many(`SELECT a.session_id FROM audience_sessions a JOIN ingest_sessions s ON s.id = a.session_id
            WHERE a.told_at IS NULL AND s.state IN ('ended', 'failed') AND s.ended_at <= $1 ORDER BY s.ended_at LIMIT 20`, [upTo]);
        for (const { session_id: id } of due) {
            const s = await store.sessions.get(id);
            const d = s && await store.definitions.row(s.definition_id);
            if (!d) continue;
            const au = await sessionAudience(db, s, clock.now());
            await db.tx(async () => {
                if (!await db.exec('UPDATE audience_sessions SET told_at = $2 WHERE session_id = $1 AND told_at IS NULL', [id, clock.now()])) return;
                await rt.events.enqueue({
                    event_type: TYPES.sessionAudience, actor: { type: 'service', id: 'openre' }, subject: { type: 'ingest_session', id },
                    visibility: 'internal', priority: 'low', payload: recapPayload(au, d),
                });
            });
        }
    }

    return { line, tick, recap, idle: () => busy || Promise.resolve() };
}

/** The event's payload: each place's totals (no minute by minute), the same numbers and nulls as the session's answer. */
function recapPayload(au, d) {
    return {
        session_id: au.session_id, stream_id: au.stream_id, owner: { type: 'user', id: d.owner_subject },
        live_at: au.live_at, ended_at: au.ended_at, minutes: au.minutes,
        places: au.places.map(({ viewers, ...totals }) => totals),
    };
}

const placeName = (p) => (p === 'openvibe' ? 'OpenVibe' : (catalogue.entry(p) || {}).name || p);

/**
 * GET /api/v1/sessions/:id/audience: per place, the viewers of each minute from the first sampled one (null where there
 * is no sample, or the place did not say), average, peak, minutes watched (an estimate, and it says so), and the chat.
 */
async function sessionAudience(db, s, now) {
    const rows = await db.many('SELECT place, minute, viewers, why, lines, people, came_back, paid FROM audience_minutes WHERE session_id = $1 ORDER BY minute', [s.id]);
    const minutes = rows.map((r) => Number(r.minute));
    const start = minutes.length ? Math.min(...minutes) : null;
    const span = minutes.length ? (Math.max(...minutes) - start) / MINUTE + 1 : 0;
    const by = new Map();
    for (const r of rows) (by.get(r.place) || by.set(r.place, []).get(r.place)).push(r);
    const places = [...by].map(([place, list]) => {
        const viewers = new Array(span).fill(null);
        for (const r of list) if (r.viewers != null) viewers[(Number(r.minute) - start) / MINUTE] = Number(r.viewers);
        const seen = viewers.filter((v) => v != null);
        const sum = (k) => list.reduce((n, r) => n + Number(r[k]), 0);
        const why = list.filter((r) => r.viewers == null && r.why).map((r) => r.why).pop() || 'no_sample';
        const notGiven = [...(seen.length ? [] : [{ what: 'viewers', why }]), ...(place === 'openvibe' ? [{ what: 'chat', why: 'counted_by_openvibe_chat' }] : [])];
        return {
            place, name: placeName(place), viewers,
            average: seen.length ? Math.round(seen.reduce((a, b) => a + b, 0) / seen.length) : null,
            peak: seen.length ? Math.max(...seen) : null,
            minutes_watched: seen.length ? { value: seen.reduce((a, b) => a + b, 0), estimate: true, sampled_minutes: seen.length } : null,
            chat: place === 'openvibe' ? null : { lines: sum('lines'), people: sum('people'), wrote_before: sum('came_back'), ...(sum('paid') ? { paid: sum('paid') } : {}) },
            not_given: notGiven,
        };
    });
    const iso = (t) => (t == null ? null : new Date(t).toISOString());
    return {
        session_id: s.id, stream_id: s.definition_id, state: s.state, live_at: iso(Number(s.live_at) || null), ended_at: iso(Number(s.ended_at) || null),
        start: iso(start), step_seconds: 60, minutes: span, places, at: iso(now),
    };
}

module.exports = { createAudience, sessionAudience, recapPayload, writerKeys, liveViewers, placeName, LIFE_MS, MINUTE };
