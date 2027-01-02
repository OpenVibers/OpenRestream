'use strict';
/**
 * Always on: the recordings OpenVibe.Live made of a stream (through OpenVibe.Media, app 'live'), beside the ones
 * OpenRestream made itself. A plan names one as `live:vod:<Media's id>`.
 *
 * OpenRestream never guesses whose a recording is. A person can type any live: reference on their own stream, so a ref
 * proves nothing alone. Two answers must agree, each from the one that knows:
 * - OpenVibe.Live, through the lineage OpenRestream already asks it for (server/lineage.js, live.lineage.resolve, kept in
 *   definition_lineage by the coordinator): the stream's one live:managed_stream slot and its owner's Network subject
 *   name the same Live account, and that account is linked to this stream's owner. It gives the Live user id. An answer
 *   older than an hour counts as none.
 * - OpenVibe.Media, asked with OpenRestream's own service token: the recording is in app 'live', made by that Live user
 *   on that slot, finished, and shown in public (server/always-on.js notPlayable, the same rules as our own recordings).
 * Media answers the list and each recording only with the grant media.object.read (namespace live); see README "Always on".
 */
const { notPlayable, notTheirs, recordedDay, label, LIVE_APP } = require('./always-on');

const ID = /^live:vod:([1-9][0-9]{0,19})$/;
const FRESH_MS = 60 * 60 * 1000;
const KEEP_MS = 60 * 1000;
const WAIT_MS = 3000;
const OUTCOME = ['decided', 'agrees'];

const vodOf = (id) => { const m = ID.exec(String(id)); return m ? m[1] : null; };

/** When a Media answer says the recording began ('YYYY-MM-DD HH:MM:SS' is UTC), as ms; null when it does not say. */
function startOf(vod) {
    const s = String((vod && (vod.started_at || vod.created_at)) || '');
    const ms = Date.parse(/^\d{4}-\d\d-\d\d \d/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Whose recordings of Live this stream may play: { owner: { user_id, slot } }, or { why } in plain words. `lineage` is
 * the definition_lineage row ({ resolution, checked_at }) or null.
 */
function ownerOf(definition, lineage, now) {
    const slots = (definition.external_refs || []).filter((r) => r.service === 'live' && r.type === 'managed_stream');
    if (!slots.length) return { why: 'This stream is not on your OpenVibe.Live channel, so Live made no recordings of it.' };
    if (slots.length > 1) return { why: 'This stream names more than one OpenVibe.Live slot, so Live\'s recordings of it are not played.' };
    let r = null;
    try { r = lineage && now - Number(lineage.checked_at) < FRESH_MS ? JSON.parse(lineage.resolution) : null; } catch { r = null; }
    const checked = (r && Array.isArray(r.checked)) ? r.checked : [];
    const agrees = (input) => checked.some((c) => c && c.input === input && OUTCOME.includes(c.outcome));
    const user = r && r.channel && r.channel.legacy_ids ? Number(r.channel.legacy_ids.live_user_id) : NaN;
    if (!r || r.status !== 'resolved' || !r.channel || r.channel.owner_subject !== definition.owner_subject || !agrees('slot_id') || !agrees('owner_subject')
        || !Number.isInteger(user) || user <= 0) {
        return { why: 'OpenVibe.Live has not confirmed that this stream\'s slot is yours, so none of Live\'s recordings of it is offered.' };
    }
    return { owner: { user_id: String(user), slot: String(slots[0].id) } };
}

/** The recording as the plan and the player know it: a Live one is played from Media's app 'live'. */
const entryOf = (vodId, owner, vod = null) => ({
    id: `live:vod:${vodId}`, kind: 'live', media_app: LIVE_APP, media_vod_id: String(vodId), owner,
    live_at: startOf(vod), ended_at: null, shape: null,
});

function createLiveRecordings({ media, clock = { now: () => Date.now() }, keepMs = KEEP_MS, waitMs = WAIT_MS }) {
    const kept = new Map(); // `${user}/${slot}` → { at, got }
    const m = () => media.forApp(LIVE_APP);

    /**
     * The owner's finished, public recordings of the slot in Media, newest first (at most 100):
     * { listed: true, recordings: [{ entry, vod }] } or { listed: false, why }. Kept a minute; a slow Media is not waited for.
     */
    async function list(owner) {
        if (!media.configured) return { listed: false, why: 'Media is not connected here, so Live\'s recordings cannot be listed.' };
        const k = `${owner.user_id}/${owner.slot}`;
        const c = kept.get(k);
        if (c && clock.now() - c.at < keepMs) return c.got;
        let timer;
        const late = new Promise((ok) => { timer = setTimeout(() => ok(null), waitMs); timer.unref?.(); });
        let answer;
        try {
            answer = await Promise.race([m().listVods({ user_id: owner.user_id, managed_stream_id: owner.slot, order: 'newest', limit: 100 }).catch(() => null), late]);
        } finally { clearTimeout(timer); }
        if (!answer || !Array.isArray(answer.vods)) return { listed: false, why: 'Media could not be asked just now for Live\'s recordings; try again in a minute.' };
        const recordings = answer.vods
            .filter((v) => v && vodOf(`live:vod:${v.id}`) && !notTheirs(v, owner) && v.visibility === 'public' && v.status === 'ready' && !v.is_recording)
            .map((vod) => ({ entry: entryOf(vod.id, owner, vod), vod }));
        const got = { listed: true, recordings };
        kept.set(k, { at: clock.now(), got });
        if (kept.size > 1000) kept.delete(kept.keys().next().value);
        return got;
    }

    /**
     * May the owner add these new Live ids to a plan? → { ok: true } | { ok: false, status, detail }. Each is asked of
     * Media now (never from a list kept): theirs, finished and public, or it is refused.
     */
    async function check(ids, owner) {
        for (const id of ids) {
            if (!owner) return { ok: false, status: 400, detail: `recordings: ${id.slice(0, 40)} cannot be chosen: OpenVibe.Live has not confirmed this stream is yours` };
            if (!media.configured) return { ok: false, status: 503, detail: 'Media is not connected here, so a recording of OpenVibe.Live cannot be added' };
            let vod = null;
            try { vod = await m().getVod(vodOf(id)); } catch (err) {
                if (err.status !== 404) return { ok: false, status: 503, detail: 'Media could not be asked just now, so a recording of OpenVibe.Live cannot be added; try again in a minute' };
            }
            const no = notTheirs(vod, owner) || notPlayable(vod);
            if (no) return { ok: false, status: 400, detail: `recordings: ${id} cannot be chosen. ${no}` };
        }
        return { ok: true };
    }

    return { list, check };
}

/** One Live recording in the always-on answer, as our own are: id, day, length, title, picture. */
function viewOf({ entry, vod }, title, tz, owner) {
    const no = notPlayable(vod, owner);
    return {
        id: entry.id, kind: 'live', recorded_at: entry.live_at == null ? null : new Date(entry.live_at).toISOString(),
        day: entry.live_at == null ? null : recordedDay(entry.live_at, tz),
        duration_seconds: Number(vod.duration_seconds) > 0 ? Math.round(Number(vod.duration_seconds)) : null,
        title: label(vod.title || title, entry, tz), picture: /^https:\/\//.test(String(vod.thumbnail_url || '')) ? vod.thumbnail_url : null,
        media: { app: LIVE_APP, vod_id: entry.media_vod_id }, offered: !no, why_not: no,
        views: Number.isFinite(Number(vod.view_count)) ? Number(vod.view_count) : null, copied: false,
    };
}

module.exports = { LIVE_APP, ID, vodOf, startOf, ownerOf, notTheirs, entryOf, createLiveRecordings, viewOf };
