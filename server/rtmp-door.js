'use strict';
/**
 * The RTMP door (OPENRE_RTMP_DOOR, off by default; docs/rtmp-door.md): a publish on app `live` with a key OpenRestream
 * does not know is asked of OpenVibe.Live, and the ingest worker that holds OBS's connection passes the stream on to
 * Live's own RTMP server on this machine (workers/rtmp-door.js). So an update of Live never cuts OBS.
 *
 *   ask(key, address) → { ok: true, answer: { stream_ref, slot_ref, user_ref, live_url, hold_s, video } } | { ok: false, error }
 *   refused(stream_ref, { reason, video, words }): the video Live cannot take, told to Live (once a minute)
 *
 * POST <OV_LIVE_INTERNAL_URL>/internal/openre/rtmp-key { key, address } with OpenRestream's service token for Live.
 * The key lives only in this request and in memory as a SHA-256 (of the key and the address): never logged, never
 * stored. Answers (yes and no) count for cacheMs; while Live does not answer, the last yes counts for staleMs since it came.
 */
const crypto = require('crypto');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { isLoopback } = require('./feed-source');

const REF = /^[A-Za-z0-9:_.-]{1,80}$/;
const VIDEO = ['avc', 'hevc', 'av1'];
const hashOf = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

/** Live's yes, checked: refs are plain, live_url is plain RTMP on this machine, hold_s whole seconds (10 to 3600). */
function checkAnswer(b) {
    if (!b || !REF.test(String(b.stream_ref || ''))) return null;
    let u;
    try { u = new URL(String(b.live_url || '')); } catch { return null; }
    if (u.protocol !== 'rtmp:' || u.username || u.password || u.search || u.hash || !isLoopback(u.hostname) || !/^\/[A-Za-z0-9._~/-]{1,200}$/.test(u.pathname)) return null;
    const ref = (v) => (v == null ? null : REF.test(String(v)) ? String(v) : null);
    const hold = Number.isInteger(b.hold_s) ? Math.min(3600, Math.max(10, b.hold_s)) : 120;
    // The video Live's server takes, of what the door passes on (avc, hevc, av1); left out or none of them: AVC only.
    const video = Array.isArray(b.video) ? VIDEO.filter(v => b.video.includes(v)) : [];
    return { stream_ref: String(b.stream_ref), slot_ref: ref(b.slot_ref), user_ref: ref(b.user_ref), live_url: u.href, hold_s: hold, video: video.length ? video : ['avc'] };
}

/**
 * Whether the door is on: the one answer the worker, the routes, health and metrics read. OPENRE_RTMP_DOOR alone is not
 * enough: without OV_OAUTH_CLIENT_SECRET nothing can ask Live, and a restore drill (OPENRE_DRILL) takes no streams.
 */
const doorOn = (config) => Boolean(config.rtmpDoor.enabled && config.oauth.clientSecret && !config.drill);
/** A door stream's own places from the door's feed (OPENRE_RTMP_DOOR_PLACES): only with the door itself on. */
const doorPlacesOn = (config) => Boolean(doorOn(config) && config.rtmpDoor.places);

function createRtmpDoor({ config, fetchImpl = globalThis.fetch, now = Date.now, log = console }) {
    const c = config.rtmpDoor;
    const enabled = doorOn(config);
    const tokens = enabled ? createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, audience: 'openvibe.live', fetch: fetchImpl }) : null;
    const answers = new Map(); // hash → { at, result }
    const good = new Map(); // hash → { at, answer }: the last yes
    const pending = new Map(); // hash → the question in flight

    function prune(t) {
        for (const [h, a] of answers) if (t - a.at >= c.cacheMs) answers.delete(h);
        for (const [h, g] of good) if (t - g.at >= c.staleMs) good.delete(h);
    }

    async function askLive(key, address) {
        const res = await fetchImpl(`${c.liveUrl}/internal/openre/rtmp-key`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
            body: JSON.stringify({ key, address }),
            signal: AbortSignal.timeout(c.askTimeoutMs),
        });
        if (res.status === 401 && tokens.invalidate) tokens.invalidate();
        if (res.status === 403 || res.status === 404) { res.body?.cancel?.(); return { ok: false, error: res.status === 403 ? 'refused_by_live' : 'unknown_key' }; }
        if (!res.ok) { res.body?.cancel?.(); return null; }
        const answer = checkAnswer(await res.json().catch(() => null));
        if (!answer) log.warn('[door] Live answered a key with an answer that is not usable');
        return answer ? { ok: true, answer } : { ok: false, error: 'bad_answer' };
    }

    async function ask(key, address) {
        if (!enabled) return { ok: false, error: 'door_off' };
        if (typeof key !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(key)) return { ok: false, error: 'malformed_key' };
        // By the key and the address together: a ban of an address is never skipped by another address's yes.
        const h = hashOf(`${key}\n${address || ''}`);
        prune(now());
        const hit = answers.get(h);
        if (hit) return hit.result;
        // Two publishes at once share one question, so a late answer never overwrites a newer one.
        if (!pending.has(h)) pending.set(h, settle(h, key, String(address || '')).finally(() => pending.delete(h)));
        return await pending.get(h);
    }

    async function settle(h, key, address) {
        let result;
        try { result = await askLive(key, address); } catch (err) { log.warn(`[door] Live did not answer (${err.name || 'error'})`); result = null; }
        const t = now();
        if (!result) {
            // Live away (restarting): its last yes counts, and is not cached as a new answer.
            const g = good.get(h);
            return g ? { ok: true, answer: g.answer, stale: true } : { ok: false, error: 'live_away' };
        }
        if (answers.size >= c.maxCached) answers.delete(answers.keys().next().value);
        answers.set(h, { at: t, result });
        good.delete(h);
        if (result.ok) { if (good.size >= c.maxCached) good.delete(good.keys().next().value); good.set(h, { at: t, answer: result.answer }); }
        return result;
    }

    /** Live ended, kicked or banned this stream: its answers are forgotten, so the next publish is asked of Live again. */
    function forget(streamRef) {
        for (const [h, a] of answers) if (a.result.ok && a.result.answer.stream_ref === streamRef) answers.delete(h);
        for (const [h, g] of good) if (g.answer.stream_ref === streamRef) good.delete(h);
    }

    /**
     * OBS sent video Live's server cannot take (or no picture): Live is told, so it says it to the streamer in plain words.
     * POST <live>/internal/openre/rtmp-door/refused { stream_ref, reason, video, words }; once a minute a stream and reason.
     */
    const told = new Map(); // `${stream_ref} ${reason}` → when
    async function refused(streamRef, { reason, video, words }) {
        if (!enabled) return false;
        const t = now();
        for (const [k, at] of told) if (t - at >= c.tellMs) told.delete(k);
        const k = `${streamRef} ${reason}`;
        if (told.has(k) || told.size >= c.maxCached) return false;
        told.set(k, t);
        try {
            const res = await fetchImpl(`${c.liveUrl}/internal/openre/rtmp-door/refused`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
                body: JSON.stringify({ stream_ref: streamRef, reason, video: video || null, words }),
                signal: AbortSignal.timeout(c.askTimeoutMs),
            });
            res.body?.cancel?.();
            if (!res.ok) log.warn(`[door] Live did not take the refusal of ${streamRef} (${res.status})`);
            return res.ok;
        } catch (err) { log.warn(`[door] Live did not hear the refusal of ${streamRef} (${err.name || 'error'})`); return false; }
    }

    return { enabled, places: doorPlacesOn(config), ask, forget, refused };
}

const SLOT_REF = /^live:managed_stream:([1-9][0-9]{0,19})$/;
const USER_REF = /^live:user:([1-9][0-9]{0,19})$/;

/**
 * The OpenRestream stream of a door stream (OPENRE_RTMP_DOOR_PLACES): Live's stream_ref names its slot
 * (live:managed_stream:<id>), the stream's own live:managed_stream ref. Only an active one, and when the stream names
 * its Live user, only for that user (Live's user_ref): a slot id alone never feeds somebody else's places.
 */
async function definitionFor(store, answer) {
    const slot = SLOT_REF.exec(String(answer && answer.stream_ref || ''));
    if (!slot) return null;
    const d = await store.definitions.findByRef('live', 'managed_stream', slot[1]);
    if (!d || d.state !== 'active') return null;
    const user = (d.external_refs || []).find(r => r.service === 'live' && r.type === 'user');
    const named = USER_REF.exec(String(answer.user_ref || ''));
    if (user && (!named || named[1] !== String(user.id))) return null;
    return d;
}

module.exports = { createRtmpDoor, checkAnswer, definitionFor, doorOn, doorPlacesOn, REF };
