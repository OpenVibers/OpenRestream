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
 *            videos.list answers liveStreamingDetails.concurrentViewers (public streams, API key only)
 * Without a channel reference, without the platform credentials, or on a custom destination there is no
 * honest number, so the answer is viewers:null with a reason (no_channel / no_credentials /
 * unsupported_platform / unavailable) — never a guessed zero. A platform saying "not live" IS a zero.
 *
 * Every answer is cached 60 seconds per destination (failures too, so a down platform is not hammered);
 * the Twitch app token is cached until shortly before it expires, and a found YouTube broadcast id is
 * cached 15 minutes (search.list is the expensive call; concurrentViewers itself is cheap).
 */
const CACHE_MS = 60_000;
const FETCH_TIMEOUT_MS = 5000;
const YT_VIDEO_CACHE_MS = 15 * 60_000;

function createDestinationViewers({ fetchImpl = null, env = process.env, now = () => Date.now() } = {}) {
    const cache = new Map();        // destination id -> { until, value }
    const ytVideo = new Map();      // channel id -> { until, videoId }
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

    async function youtube(channelId) {
        const key = env.YOUTUBE_API_KEY;
        if (!key) return { viewers: null, reason: 'no_credentials' };
        let videoId = null;
        const hit = ytVideo.get(channelId);
        if (hit && hit.videoId && hit.until > now()) videoId = hit.videoId;
        else {
            const r = await doFetch(`https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(channelId)}&eventType=live&type=video&key=${encodeURIComponent(key)}`);
            if (!r.ok) return { viewers: null, reason: 'unavailable' };
            const j = await r.json().catch(() => null);
            videoId = j && Array.isArray(j.items) && j.items[0] && j.items[0].id ? j.items[0].id.videoId : null;
            if (videoId) ytVideo.set(channelId, { until: now() + YT_VIDEO_CACHE_MS, videoId });
        }
        if (!videoId) return { viewers: 0 };
        const r = await doFetch(`https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(key)}`);
        if (!r.ok) return { viewers: null, reason: 'unavailable' };
        const j = await r.json().catch(() => null);
        const d = j && Array.isArray(j.items) && j.items[0] ? j.items[0].liveStreamingDetails : null;
        const v = d ? num(d.concurrentViewers) : null;
        return v == null ? { viewers: null, reason: 'unavailable' } : { viewers: v };
    }

    async function viewersFor(dest) {
        if (!dest) return null;
        const t = now();
        const hit = cache.get(dest.id);
        if (hit && hit.until > t) return hit.value;
        const at = new Date(t).toISOString();
        let value;
        try {
            if (dest.platform === 'twitch' && dest.channel_ref) value = { platform: 'twitch', ...(await twitch(dest.channel_ref)), at };
            else if (dest.platform === 'kick' && dest.channel_ref) value = { platform: 'kick', ...(await kick(dest.channel_ref)), at };
            else if (dest.platform === 'youtube' && dest.channel_ref) value = { platform: 'youtube', ...(await youtube(dest.channel_ref)), at };
            else if (dest.channel_ref || dest.platform === 'custom') value = { platform: dest.platform, viewers: null, at, reason: 'unsupported_platform' };
            else value = { platform: dest.platform, viewers: null, at, reason: 'no_channel' };
        } catch {
            value = { platform: dest.platform, viewers: null, at, reason: 'unavailable' };
        }
        cache.set(dest.id, { until: t + CACHE_MS, value });
        return value;
    }

    return { viewersFor, CACHE_MS };
}

module.exports = { createDestinationViewers, CACHE_MS };
