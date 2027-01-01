'use strict';
/**
 * Per-destination live viewer counts (12-16, the owner: viewers by destination).
 *
 * A destination knows its platform and, optionally, the channel it feeds (`channel_ref`: a Twitch login, a
 * Kick slug, a YouTube channel id — destinations.channel_ref). With that, the count is the platform's own:
 *   twitch   Helix GET /streams?user_login=… with an app access token (client credentials from
 *            TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET; public data, no per-person token involved)
 *   kick     the public channel read (no auth): data.livestream.viewer_count, absent livestream = 0
 *   youtube  Data API v3 with YOUTUBE_API_KEY: search.list (eventType=live) finds the broadcast,
 *            videos.list answers liveStreamingDetails.concurrentViewers (public streams, API key only).
 *            Quota: search.list costs 100 units, videos.list 1, against a default 10,000/day — so the
 *            search runs once per channel (retrying at most every 10 minutes until a broadcast is found),
 *            the found id is cached and only videos.list polls each minute, and the id is dropped (back
 *            to the 10-minute search retry) when the video reports itself ended.
 *   owncast  the server's own public GET /api/status viewerCount (channel_ref is its web address, offline = 0), through
 *            the address check of every server a person types (server/own-server.js: public https only, no redirect)
 * Without a channel reference, without the platform credentials, or on a custom destination there is no
 * honest number, so the answer is viewers:null with a reason (no_channel / no_credentials /
 * unsupported_platform / unavailable) — never a guessed zero. A platform saying "not live" IS a zero.
 *
 * Every answer is cached 60 seconds per destination *within one broadcast* (failures too, so a down
 * platform is not hammered): the cache key carries the live session id, so restarting a stream within
 * the minute never serves the previous broadcast's count — and the found YouTube broadcast id is dropped
 * with it (a new session searches afresh, once, then polls videos.list as before). The Twitch app token
 * is cached until shortly before it expires, across broadcasts, as it should be.
 */
const CACHE_MS = 60_000;
const FETCH_TIMEOUT_MS = 5000;
const YT_SEARCH_RETRY_MS = 10 * 60_000;
const { ownRequest } = require('./own-server');
const { ownAddress } = require('./chat/owncast');

/** `own`: { lookup, isAllowed, tls } for the tests' fake Owncast; the real address check otherwise. */
function createDestinationViewers({ fetchImpl = null, env = process.env, now = () => Date.now(), own = {} } = {}) {
    const cache = new Map();        // `${destination id}@${session id}` -> { until, value }
    const ytVideo = new Map();      // `${channel id}@${session id}` -> { until, videoId }
    // Entries from a previous broadcast of the same destination/channel are dropped as the new one is
    // stored, so neither map grows one entry per broadcast (12-17).
    const pruneOthers = (map, keepKey) => {
        const prefix = keepKey.slice(0, keepKey.lastIndexOf('@') + 1);
        for (const k of map.keys()) if (k !== keepKey && k.startsWith(prefix)) map.delete(k);
    };
    let twitchToken = null;         // { token, until }

    const doFetch = (url, init = {}) => {
        const f = fetchImpl || globalThis.fetch;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
        return Promise.resolve()
            .then(() => f(url, { ...init, signal: ctrl.signal }))
            .finally(() => clearTimeout(timer));
    };
    const num = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
    };

    async function twitch(login) {
        const id = env.TWITCH_CLIENT_ID;
        const secret = env.TWITCH_CLIENT_SECRET;
        if (!id || !secret) return { viewers: null, reason: 'no_credentials' };
        if (!twitchToken || twitchToken.until <= now()) {
            const r = await doFetch('https://id.twitch.tv/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'client_credentials' }),
            });
            if (!r.ok) return { viewers: null, reason: 'unavailable' };
            const j = await r.json().catch(() => null);
            if (!j || !j.access_token) return { viewers: null, reason: 'unavailable' };
            twitchToken = { token: j.access_token, until: now() + Math.max(60, (Number(j.expires_in) || 3600) - 60) * 1000 };
        }
        const r = await doFetch(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login)}`, {
            headers: { 'Client-Id': id, Authorization: `Bearer ${twitchToken.token}` },
        });
        if (!r.ok) return { viewers: null, reason: 'unavailable' };
        const j = await r.json().catch(() => null);
        const stream = j && Array.isArray(j.data) ? j.data[0] : null;
        if (!stream) return { viewers: 0 };
        const v = num(stream.viewer_count);
        return v == null ? { viewers: null, reason: 'unavailable' } : { viewers: v };
    }

    async function kick(slug) {
        const r = await doFetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
            headers: { Accept: 'application/json', 'User-Agent': 'OpenRestream/1.0 (+https://openre.stream)' },
        });
        if (!r.ok) return { viewers: null, reason: 'unavailable' };
        const j = await r.json().catch(() => null);
        const live = j && (j.data && j.data.livestream !== undefined ? j.data.livestream : j.livestream);
        if (live == null) return { viewers: 0 };
        const v = num(live.viewer_count != null ? live.viewer_count : live.viewers);
        return v == null ? { viewers: null, reason: 'unavailable' } : { viewers: v };
    }

    // The broadcast id is cached until the video says it ended (pollVideo drops it then); a channel with
    // nothing live is re-searched at most every YT_SEARCH_RETRY_MS. Search failures are not cached here
    // (the 60 s result cache above already dampens the retry).
    async function pollVideo(channelId, videoId, key, ytKey) {
        const r = await doFetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(key)}`);
        if (!r.ok) return { viewers: null, reason: 'unavailable' };
        const j = await r.json().catch(() => null);
        const item = j && Array.isArray(j.items) ? j.items[0] : null;
        const ended = !item || (item.snippet && item.snippet.liveBroadcastContent !== 'live')
            || !!(item.liveStreamingDetails && item.liveStreamingDetails.actualEndTime);
        if (ended) {
            ytVideo.set(ytKey, { videoId: null, until: now() + YT_SEARCH_RETRY_MS });
            return { viewers: 0 };
        }
        const v = num(item.liveStreamingDetails && item.liveStreamingDetails.concurrentViewers);
        return v == null ? { viewers: null, reason: 'unavailable' } : { viewers: v };
    }

    async function youtube(channelId, sessionKey = null) {
        const key = env.YOUTUBE_API_KEY;
        if (!key) return { viewers: null, reason: 'no_credentials' };
        // Keyed by broadcast: a restart drops the old video id (it is the previous broadcast's), so the
        // new broadcast searches afresh instead of polling the old video's concurrentViewers (12-17).
        const ytKey = sessionKey ? `${channelId}@${sessionKey}` : channelId;
        const hit = ytVideo.get(ytKey);
        if (hit && hit.until > now()) {
            if (!hit.videoId) return { viewers: 0 };
            return await pollVideo(channelId, hit.videoId, key, ytKey);
        }
        const r = await doFetch(`https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(channelId)}&eventType=live&type=video&key=${encodeURIComponent(key)}`);
        if (!r.ok) return { viewers: null, reason: 'unavailable' };
        const j = await r.json().catch(() => null);
        const videoId = j && Array.isArray(j.items) && j.items[0] && j.items[0].id ? j.items[0].id.videoId : null;
        if (!videoId) {
            ytVideo.set(ytKey, { videoId: null, until: now() + YT_SEARCH_RETRY_MS });
            if (sessionKey) pruneOthers(ytVideo, ytKey);
            return { viewers: 0 };
        }
        ytVideo.set(ytKey, { videoId, until: Number.POSITIVE_INFINITY });
        if (sessionKey) pruneOthers(ytVideo, ytKey);
        return await pollVideo(channelId, videoId, key, ytKey);
    }

    async function owncast(address) {
        const room = ownAddress(address, own);
        if (!room) return { viewers: null, reason: 'unavailable' };
        const r = await ownRequest(`${room}/api/status`, { ...own, timeoutMs: FETCH_TIMEOUT_MS, max: 16384 });
        const j = r.status === 200 && r.json && typeof r.json === 'object' ? r.json : null;
        if (!j) return { viewers: null, reason: 'unavailable' };
        if (j.online === false) return { viewers: 0 };
        const v = num(j.viewerCount);
        return v == null ? { viewers: null, reason: 'unavailable' } : { viewers: v };
    }

    async function viewersFor(dest, sessionKey = null) {
        if (!dest) return null;
        const t = now();
        // Keyed by broadcast (session): a restart within the cache minute fetches fresh and can never
        // serve — or be peaked from — the previous broadcast's answer (12-17).
        const cacheKey = sessionKey ? `${dest.id}@${sessionKey}` : dest.id;
        const hit = cache.get(cacheKey);
        if (hit && hit.until > t) return hit.value;
        const at = new Date(t).toISOString();
        let value;
        try {
            if (dest.platform === 'twitch' && dest.channel_ref) value = { platform: 'twitch', ...(await twitch(dest.channel_ref)), at };
            else if (dest.platform === 'kick' && dest.channel_ref) value = { platform: 'kick', ...(await kick(dest.channel_ref)), at };
            else if (dest.platform === 'youtube' && dest.channel_ref) value = { platform: 'youtube', ...(await youtube(dest.channel_ref, sessionKey)), at };
            else if (dest.platform === 'owncast' && dest.channel_ref) value = { platform: 'owncast', ...(await owncast(dest.channel_ref)), at };
            else if (dest.channel_ref || dest.platform === 'custom') value = { platform: dest.platform, viewers: null, at, reason: 'unsupported_platform' };
            else value = { platform: dest.platform, viewers: null, at, reason: 'no_channel' };
        } catch {
            value = { platform: dest.platform, viewers: null, at, reason: 'unavailable' };
        }
        cache.set(cacheKey, { until: t + CACHE_MS, value });
        if (sessionKey) pruneOthers(cache, cacheKey);
        return value;
    }

    return { viewersFor, CACHE_MS };
}

module.exports = { createDestinationViewers, CACHE_MS };
