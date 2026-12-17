'use strict';
// Per-destination viewer counts (12-16): each platform's own answer through a stubbed fetch, the
// honest nulls (no channel, no credentials, unsupported, unavailable) and the 60 s cache. No network.
const assert = require('assert');
const { createDestinationViewers } = require('../server/destination-viewers');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

(async () => {
    let now = 1_700_000_000_000;
    const calls = [];
    let twitchLive = true;
    const fetchImpl = async (url) => {
        calls.push(String(url));
        const u = String(url);
        if (u.startsWith('https://id.twitch.tv/oauth2/token')) return json({ access_token: 'tok', expires_in: 3600 });
        if (u.startsWith('https://api.twitch.tv/helix/streams')) return json({ data: twitchLive ? [{ viewer_count: 42 }] : [] });
        if (u.startsWith('https://kick.com/api/v2/channels/liveone')) return json({ data: { livestream: { viewer_count: 7 } } });
        if (u.startsWith('https://kick.com/api/v2/channels/offone')) return json({ data: { livestream: null } });
        if (u.includes('youtube/v3/search')) return json({ items: [{ id: { videoId: 'vid1' } }] });
        if (u.includes('youtube/v3/videos')) return json({ items: [{ snippet: { liveBroadcastContent: 'live' }, liveStreamingDetails: { concurrentViewers: '13' } }] });
        if (u.includes('youtube/v3/videos')) return json({ items: [] });
        throw new Error(`unexpected fetch ${u}`);
    };
    const env = { TWITCH_CLIENT_ID: 'cid', TWITCH_CLIENT_SECRET: 'sec', YOUTUBE_API_KEY: 'key' };
    const viewers = createDestinationViewers({ fetchImpl, env, now: () => now });
    const count = (prefix) => calls.filter(c => c.startsWith(prefix)).length;

    const tw = { id: 'dst_tw', platform: 'twitch', channel_ref: 'someone' };
    assert.deepStrictEqual(await viewers.viewersFor(tw), { platform: 'twitch', viewers: 42, at: new Date(now).toISOString() }, 'twitch live count from Helix');
    await viewers.viewersFor(tw);
    assert.strictEqual(count('https://api.twitch.tv/helix/streams'), 1, 'the 60 s cache serves the repeat');
    const tw2 = { id: 'dst_tw2', platform: 'twitch', channel_ref: 'otherone' };
    await viewers.viewersFor(tw2);
    assert.strictEqual(count('https://id.twitch.tv/oauth2/token'), 1, 'the app token is cached across destinations');
    now += 61_000;
    twitchLive = false;
    assert.strictEqual((await viewers.viewersFor(tw)).viewers, 0, 'twitch not live is an honest zero');

    assert.strictEqual((await viewers.viewersFor({ id: 'dst_k1', platform: 'kick', channel_ref: 'liveone' })).viewers, 7, 'kick live count');
    assert.strictEqual((await viewers.viewersFor({ id: 'dst_k2', platform: 'kick', channel_ref: 'offone' })).viewers, 0, 'kick offline is an honest zero');
    assert.strictEqual((await viewers.viewersFor({ id: 'dst_y1', platform: 'youtube', channel_ref: 'UCabcdefghijklmnopqrst' })).viewers, 13, 'youtube concurrentViewers');

    const before = calls.length;
    assert.deepStrictEqual(
        { viewers: (await viewers.viewersFor({ id: 'dst_nc', platform: 'twitch', channel_ref: null })).viewers,
          reason: (await viewers.viewersFor({ id: 'dst_nc2', platform: 'kick', channel_ref: null })).reason },
        { viewers: null, reason: 'no_channel' }, 'no channel reference, no fetch, no guessed zero');
    assert.strictEqual((await viewers.viewersFor({ id: 'dst_cu', platform: 'custom', channel_ref: null })).reason, 'unsupported_platform');
    assert.strictEqual(calls.length, before, 'no platform call is made for either');

    const bare = createDestinationViewers({ fetchImpl, env: {}, now: () => now });
    assert.strictEqual((await bare.viewersFor({ id: 'dst_b1', platform: 'twitch', channel_ref: 'x' })).reason, 'no_credentials', 'twitch without app credentials');
    assert.strictEqual((await bare.viewersFor({ id: 'dst_b2', platform: 'youtube', channel_ref: 'UCabcdefghijklmnopqrst' })).reason, 'no_credentials', 'youtube without an API key');

    const down = createDestinationViewers({ fetchImpl: async () => { throw new Error('down'); }, env, now: () => now });
    assert.strictEqual((await down.viewersFor({ id: 'dst_d1', platform: 'kick', channel_ref: 'liveone' })).reason, 'unavailable', 'a platform outage is null, never a throw');

    // ── YouTube quota: search once (100 units), then videos.list only (1 unit); the id drops on ended ──
    {
        let t = 1_700_000_100_000;
        let searches = 0;
        let polls = 0;
        let ended = false;
        let found = true;
        const quotaFetch = async (url) => {
            const u = String(url);
            if (u.includes('youtube/v3/search')) { searches++; return json({ items: found ? [{ id: { videoId: 'vid9' } }] : [] }); }
            if (u.includes('youtube/v3/videos')) {
                polls++;
                return json({ items: [ended
                    ? { snippet: { liveBroadcastContent: 'none' }, liveStreamingDetails: { actualEndTime: '2026-12-16T00:00:00Z' } }
                    : { snippet: { liveBroadcastContent: 'live' }, liveStreamingDetails: { concurrentViewers: '5' } }] });
            }
            throw new Error(`unexpected fetch ${u}`);
        };
        const qv = createDestinationViewers({ fetchImpl: quotaFetch, env: { YOUTUBE_API_KEY: 'key' }, now: () => t });
        const dest = { id: 'dst_q1', platform: 'youtube', channel_ref: 'UCabcdefghijklmnopqrst' };
        assert.strictEqual((await qv.viewersFor(dest)).viewers, 5);
        assert.deepStrictEqual([searches, polls], [1, 1], 'one search finds the broadcast, one poll reads it');
        t += 61_000;
        assert.strictEqual((await qv.viewersFor(dest)).viewers, 5);
        assert.deepStrictEqual([searches, polls], [1, 2], 'a minute later only videos.list polls again, no new search');
        t += 61_000;
        await qv.viewersFor(dest);
        assert.deepStrictEqual([searches, polls], [1, 3], 'and again, still no search while the broadcast lives');
        ended = true;
        t += 61_000;
        assert.strictEqual((await qv.viewersFor(dest)).viewers, 0, 'the video says it ended: no viewers');
        assert.strictEqual(searches, 1, 'ending drops the id without an immediate re-search');
        t += 61_000;
        assert.strictEqual((await qv.viewersFor(dest)).viewers, 0);
        assert.strictEqual(searches, 1, 'the 10-minute retry window holds after the end');
        ended = false;
        t += 10 * 60_000;
        assert.strictEqual((await qv.viewersFor(dest)).viewers, 5, 'after the retry window a fresh search finds the next broadcast');
        assert.strictEqual(searches, 2);
        // Nothing live: the search itself retries at most every 10 minutes.
        found = false;
        const dest2 = { id: 'dst_q2', platform: 'youtube', channel_ref: 'UCponmlkjihgfedcba0987654321' };
        const beforeSearches = searches;
        assert.strictEqual((await qv.viewersFor(dest2)).viewers, 0);
        t += 61_000;
        assert.strictEqual((await qv.viewersFor(dest2)).viewers, 0);
        assert.strictEqual(searches, beforeSearches + 1, 'not found: one search, then the 10-minute retry holds');
        t += 10 * 60_000;
        await qv.viewersFor(dest2);
        assert.strictEqual(searches, beforeSearches + 2, 'after 10 minutes it may search again');
    }

    // ── A broadcast restart within the minute (12-17): nothing carries over ──
    // The old broadcast had 42 YouTube viewers; the new one (same destination, new session, seconds
    // later) has 2. Neither the 60 s result cache nor the found-video cache may serve the 42 into it,
    // and an upstream outage on the new broadcast answers null, never the previous broadcast's count.
    {
        let t = 1_700_000_300_000;
        let searches = 0;
        let outage = false;
        const fetch = async (url) => {
            const u = String(url);
            if (outage) throw new Error('down');
            if (u.includes('youtube/v3/search')) { searches++; return json({ items: [{ id: { videoId: searches === 1 ? 'vidOld' : 'vidNew' } }] }); }
            if (u.includes('youtube/v3/videos')) {
                const viewers = u.includes('vidOld') ? '42' : '2';
                return json({ items: [{ snippet: { liveBroadcastContent: 'live' }, liveStreamingDetails: { concurrentViewers: viewers } }] });
            }
            throw new Error(`unexpected fetch ${u}`);
        };
        const v = createDestinationViewers({ fetchImpl: fetch, env: { YOUTUBE_API_KEY: 'key' }, now: () => t });
        const dest = { id: 'dst_r1', platform: 'youtube', channel_ref: 'UCabcdefghijklmnopqrst' };
        assert.strictEqual((await v.viewersFor(dest, 'ses_1')).viewers, 42, 'the first broadcast reads its 42');
        assert.strictEqual((await v.viewersFor(dest, 'ses_1')).viewers, 42, 'within the broadcast the cache serves');
        assert.strictEqual(searches, 1, 'one search for the first broadcast');
        assert.strictEqual((await v.viewersFor(dest, 'ses_2')).viewers, 2, 'a restart seconds later reads the new broadcast (2), never the cached 42 or the old video');
        assert.strictEqual(searches, 2, 'the new broadcast searched afresh (its video id is not the old broadcast\'s)');
        outage = true;
        assert.deepStrictEqual(await v.viewersFor(dest, 'ses_3'),
            { platform: 'youtube', viewers: null, reason: 'unavailable', at: new Date(t).toISOString() },
            'an outage on a new broadcast is an honest null, never the previous broadcast\'s count');
    }

    console.log('destination-viewers: ok');
})().catch((err) => { console.error(err); process.exit(1); });
