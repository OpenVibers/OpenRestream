'use strict';
/**
 * Always on (the owner, 2027-01-01: "a channel that plays its best when nobody is live"). A stream's plan says whether it
 * is on, which of its own recordings play (in that order) and when; this module checks a plan and answers, for right
 * now, whether a rerun would play and why not, and which places would carry it. Reruns go to OpenVibe.Live and to the
 * places whose catalogue entry allows them (catalogue.rerunsOf); on the others they are off, with the reason.
 * A rerun plays only while nobody is live on the stream and the server has room: real streams first.
 */
const { rerunsOf } = require('./catalogue');
const { StoreError } = require('./store/definitions');

const MAX_RECORDINGS = 50;
const MAX_HOURS = 14;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const OFF = Object.freeze({ on: false, recordings: [], hours: [], time_zone: 'UTC', updated_at: null });

const bad = (detail) => new StoreError(400, 'openre.invalid_field', detail);
const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
function validZone(tz) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

/**
 * The plan as stored, from a request body: { on, recordings: [rec_…], hours: [{ days: [1…7, Monday 1], from, to }],
 * time_zone }. Only the stream's own finished recordings may be chosen. No hours: any time nobody is live.
 */
function checkPlan(b, own) {
    if (typeof b.on !== 'boolean') throw bad('on must be true or false');
    const recordings = b.recordings == null ? [] : b.recordings;
    if (!Array.isArray(recordings) || recordings.length > MAX_RECORDINGS) throw bad(`recordings: a list of at most ${MAX_RECORDINGS}`);
    const mine = new Set(own);
    for (const id of recordings) if (typeof id !== 'string' || !mine.has(id)) throw bad(`recordings: ${String(id).slice(0, 40)} is not a finished recording of this stream`);
    if (new Set(recordings).size !== recordings.length) throw bad('recordings: each one once');
    const hours = b.hours == null ? [] : b.hours;
    if (!Array.isArray(hours) || hours.length > MAX_HOURS) throw bad(`hours: a list of at most ${MAX_HOURS}`);
    const clean = hours.map((h) => {
        const days = h && Array.isArray(h.days) ? [...new Set(h.days)].sort((x, y) => x - y) : [];
        if (!days.length || !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw bad('hours: days are 1 (Monday) to 7 (Sunday)');
        if (!HHMM.test(h.from) || !HHMM.test(h.to) || h.from === h.to) throw bad('hours: from and to are two different times, as 18:00');
        return { days, from: h.from, to: h.to };
    });
    const tz = b.time_zone == null ? 'UTC' : b.time_zone;
    if (typeof tz !== 'string' || !validZone(tz)) throw bad('time_zone: a time zone such as Europe/Berlin');
    return { on: b.on, recordings, hours: clean, time_zone: tz };
}

/** The weekday (1 Monday … 7 Sunday) and minute of the day at `ms` in the time zone. */
function localTime(ms, tz) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
    const part = (t) => parts.find((p) => p.type === t).value;
    return { day: WEEK.indexOf(part('weekday')) + 1, minute: Number(part('hour')) * 60 + Number(part('minute')) };
}

/** Whether `ms` falls in the plan's hours; a window whose end is before its start runs over midnight. */
function inHours(plan, ms) {
    if (!plan.hours.length) return true;
    const { day, minute } = localTime(ms, plan.time_zone);
    const before = day === 1 ? 7 : day - 1;
    return plan.hours.some((h) => {
        const from = minutes(h.from);
        const to = minutes(h.to);
        if (from < to) return h.days.includes(day) && minute >= from && minute < to;
        return (h.days.includes(day) && minute >= from) || (h.days.includes(before) && minute < to);
    });
}

/** The day a recording was made, as the title and the picture's mark say it: "20 December 2026". */
const recordedDay = (ms, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(ms));

/** What a rerun is called everywhere it plays: never taken for live, with the day it was recorded. */
function label(title, recording, tz) {
    return `Rerun · recorded ${recordedDay(recording.live_at, tz)} · ${title}`.slice(0, 140);
}

/** The places a rerun of this stream would go, and for each whether it does and why. */
function places(definition, destinations) {
    const out = definition.mirror_to_live ? [{ place: 'openvibe-live', name: 'OpenVibe.Live', reruns: true, why: 'OpenVibe.Live shows it with a Rerun mark and the day it was recorded.' }] : [];
    for (const d of destinations) {
        if (!d.enabled) continue;
        const r = rerunsOf(d);
        out.push({ place: d.platform, destination_id: d.id, name: d.name || d.platform, reruns: r.allowed, why: r.why });
    }
    return out;
}

/**
 * Right now: { plays, why, next }. `open` is this stream's open sessions, `busy` the server's, `room` how many open
 * sessions leave room for reruns.
 */
function decide({ plan, definition, recordings, places: where, open, busy, room, now }) {
    const no = (why) => ({ plays: false, why, next: null });
    if (!plan.on) return no('Always on is off.');
    if (open.length) return no('You are live, so your own stream plays.');
    if (definition.recording_visibility === 'private') return no('Your recordings of this stream are private, so none is played.');
    const chosen = plan.recordings.map((id) => recordings.find((r) => r.id === id)).filter(Boolean);
    if (!chosen.length) return no('Choose a recording to play.');
    if (!where.some((p) => p.reruns)) return no('None of your places takes reruns.');
    if (!inHours(plan, now)) return no('It is outside the hours you chose.');
    if (busy >= room) return no('The server is full with live streams; reruns wait until there is room.');
    const next = { recording_id: chosen[0].id, title: label(definition.title, chosen[0], plan.time_zone) };
    const n = where.filter((p) => p.reruns).length;
    return { plays: true, why: `Up next: “${next.title}” on ${n === 1 ? 'one place' : `${n} places`}.`, next };
}

module.exports = { OFF, MAX_RECORDINGS, checkPlan, inHours, recordedDay, label, places, decide };
