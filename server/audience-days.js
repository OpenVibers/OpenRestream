'use strict';
/**
 * Who came from where over the days (OPENRE_AUDIENCE): GET /api/v1/streams/:id/audience?days=30&tz=Europe/Berlin, read
 * from audience_minutes (server/audience.js) of the stream's sessions in those days.
 *
 *   places   per place (OpenVibe included): streams it was in, minutes with a number, average and peak viewers, minutes
 *            watched (an estimate, and it says so), chat lines, people, wrote before, paid when there were any; a number
 *            the place never gave is null and named in not_given, never guessed; minutes counted from only some of
 *            its destinations are named there as viewers_in_part. People and wrote before count each writer once
 *            over the days (audience_writers: one row a writer of the stream, with its place since migration 0035),
 *            not once a stream; where rows from before 0035 (no place) could be a place's, its people and wrote
 *            before are null with why 'counted_before_places'.
 *   week     7 × 24 (Monday first) in the caller's time zone, checked: the average viewers of all places together in
 *            each hour, the minutes and streams behind it; null for an hour the stream was never counted in.
 *   brought  per title and per category (audience_sessions): streams, average viewers, minutes watched; only with at
 *            least COMPARE streams, else how many are missing.
 *   sessions each counted session, newest first, with its title, category and numbers (the page links them).
 */
const { placeName } = require('./audience');

const MINUTE = 60_000;
const DAY = 24 * 3600_000;
const QUARTER = 15 * MINUTE;   // every time zone's offset is a whole number of quarter hours
const COMPARE = 5;
const MAX_DAYS = 30;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** The time zone asked for as the runtime names it, 'UTC' when none was asked for, or null when it is not one. */
function zoneOf(tz) {
    if (tz === undefined || tz === '') return 'UTC';
    if (typeof tz !== 'string' || tz.length > 64) return null;
    try { return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone; } catch { return null; }
}

/** days=1..30, 30 when left out; null when it is something else. */
function daysOf(v) {
    if (v === undefined || v === '') return MAX_DAYS;
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : null;
}

/** t → [weekday 0 (Monday) … 6, hour 0 … 23] in the time zone, asked of Intl once a quarter hour. */
function slotter(tz) {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', hourCycle: 'h23' });
    const seen = new Map();
    return (t) => {
        const q = Math.floor(t / QUARTER);
        let s = seen.get(q);
        if (!s) {
            const p = Object.fromEntries(fmt.formatToParts(new Date(q * QUARTER)).map((x) => [x.type, x.value]));
            s = [WEEKDAYS.indexOf(p.weekday), Number(p.hour) % 24];
            seen.set(q, s);
        }
        return s;
    };
}

const mean = (sum, n) => (n ? Math.round(sum / n) : null);
const watched = (sum, n) => (n ? { value: sum, estimate: true, sampled_minutes: n } : null);

async function streamAudience(db, d, { days, tz, now }) {
    const from = now - days * DAY;
    const rows = await db.many(`SELECT m.session_id, m.place, m.minute, m.viewers, m.why, m.lines, m.people, m.came_back, m.paid
        FROM audience_minutes m JOIN ingest_sessions s ON s.id = m.session_id WHERE s.definition_id = $1 AND m.minute >= $2 ORDER BY m.minute`, [d.id, from]);
    const kept = new Map((await db.many(`SELECT a.session_id, a.title, a.category, s.live_at FROM audience_sessions a
        JOIN ingest_sessions s ON s.id = a.session_id WHERE a.stream_id = $1`, [d.id])).map((r) => [r.session_id, r]));

    const places = new Map();
    const sessions = new Map();   // session → { minutes: Map(minute → viewers of all places), first }
    for (const r of rows) {
        const p = places.get(r.place) || places.set(r.place, { place: r.place, streams: new Set(), n: 0, sum: 0, peak: null, lines: 0, paid: 0, firstLine: null, why: null, part: 0, partWhy: null }).get(r.place);
        p.streams.add(r.session_id);
        p.lines += Number(r.lines);
        p.paid += Number(r.paid);
        // The first minute in the days with a line there: a writer's row is seen at a minute they wrote in, so none of
        // the place's writers of the days was last seen before it. Not the minutes' people (new to a session only): a
        // writer whose session began before the days still wrote in them, with people 0 in each minute that is left.
        if (Number(r.lines) > 0 && p.firstLine == null) p.firstLine = Number(r.minute);
        const s = sessions.get(r.session_id) || sessions.set(r.session_id, { minutes: new Map(), first: Number(r.minute) }).get(r.session_id);
        if (r.viewers == null) { if (r.why) p.why = r.why; continue; }
        // A count of only some of the place's destinations (one did not say): a part, named as such (server/audience.js).
        if (r.why) { p.part++; p.partWhy = r.why; }
        const v = Number(r.viewers);
        p.n++; p.sum += v; p.peak = Math.max(p.peak ?? 0, v);
        s.minutes.set(Number(r.minute), (s.minutes.get(Number(r.minute)) || 0) + v);
    }

    // Each writer once: a writer who wrote in the days has their row (their last line is in them; a row lives 30 days).
    const writers = new Map((await db.many(`SELECT place, count(*)::int AS people, count(*) FILTER (WHERE came_back_at >= $2)::int AS back, max(seen_at) AS newest
        FROM audience_writers WHERE stream_id = $1 AND seen_at >= $2 GROUP BY place`, [d.id, from])).map((w) => [w.place, w]));
    // Rows from before 0035 have no place. Their writers' last line was at `newest` at the latest, so a place whose first
    // line of the days came after it cannot have any of them; one with lines before could, and is not guessed.
    const placeless = writers.has(null) ? Number(writers.get(null).newest) : null;
    const chatOf = (p) => {
        const w = writers.get(p.place) || { people: 0, back: 0 };
        const unsure = placeless != null && p.firstLine != null && p.firstLine <= placeless;
        return { lines: p.lines, people: unsure ? null : w.people, wrote_before: unsure ? null : w.back, ...(p.paid ? { paid: p.paid } : {}) };
    };

    const slot = slotter(tz);
    const cells = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => null));
    const list = [];
    for (const [id, s] of sessions) {
        let sum = 0;
        let peak = null;
        for (const [m, v] of s.minutes) {
            const [wd, h] = slot(m);
            const c = cells[wd][h] || (cells[wd][h] = { sum: 0, minutes: 0, streams: new Set() });
            c.sum += v; c.minutes++; c.streams.add(id);
            sum += v; peak = Math.max(peak ?? 0, v);
        }
        const k = kept.get(id) || {};
        list.push({
            session_id: id, live_at: new Date(Number(k.live_at) || s.first).toISOString(), title: k.title ?? null, category: k.category ?? null,
            average: mean(sum, s.minutes.size), peak, minutes_watched: watched(sum, s.minutes.size),
        });
    }
    list.sort((a, b) => b.live_at.localeCompare(a.live_at));

    const byOf = (key) => {
        const g = new Map();
        for (const s of list) {
            const x = g.get(s[key]) || g.set(s[key], { [key]: s[key], streams: 0, averages: [], sum: 0, n: 0 }).get(s[key]);
            x.streams++;
            if (s.average != null) x.averages.push(s.average);
            if (s.minutes_watched) { x.sum += s.minutes_watched.value; x.n += s.minutes_watched.sampled_minutes; }
        }
        return [...g.values()].map(({ averages, sum, n, ...x }) => ({ ...x, average: averages.length ? Math.round(averages.reduce((a, b) => a + b, 0) / averages.length) : null, minutes_watched: watched(sum, n) }))
            .sort((a, b) => (b.average ?? -1) - (a.average ?? -1) || b.streams - a.streams);
    };

    return {
        stream_id: d.id, days, time_zone: tz, from: new Date(from).toISOString(), to: new Date(now).toISOString(), streams: list.length,
        places: [...places.values()].map((p) => ({ ...p, chat: p.place === 'openvibe' ? null : chatOf(p) })).map((p) => ({
            place: p.place, name: placeName(p.place), streams: p.streams.size, sampled_minutes: p.n,
            average: mean(p.sum, p.n), peak: p.peak, minutes_watched: watched(p.sum, p.n),
            chat: p.chat,
            not_given: [...(p.n ? [] : [{ what: 'viewers', why: p.why || 'no_sample' }]),
                ...(p.chat && p.chat.people == null ? ['people', 'wrote_before'].map((what) => ({ what, why: 'counted_before_places' })) : []),
                ...(p.part ? [{ what: 'viewers_in_part', why: p.partWhy, minutes: p.part }] : []), ...(p.place === 'openvibe' ? [{ what: 'chat', why: 'counted_by_openvibe_chat' }] : [])],
        })).sort((a, b) => (b.minutes_watched ? b.minutes_watched.value : -1) - (a.minutes_watched ? a.minutes_watched.value : -1)),
        week: {
            first_day: 'monday', weekdays: WEEKDAYS,
            hours: cells.map((row) => row.map((c) => (c ? { average: mean(c.sum, c.minutes), minutes: c.minutes, streams: c.streams.size } : null))),
        },
        brought: list.length >= COMPARE
            ? { given: true, titles: byOf('title'), categories: byOf('category') }
            : { given: false, streams: list.length, needed: COMPARE, missing: COMPARE - list.length },
        sessions: list,
    };
}

module.exports = { streamAudience, zoneOf, daysOf, slotter, COMPARE, MAX_DAYS, WEEKDAYS };
