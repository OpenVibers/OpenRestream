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
        if (u.includes('youtube/v3/videos')) return json({ items: [{ liveStreamingDetails: { concurrentViewers: '13' } }] });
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

    console.log('destination-viewers: ok');
})().catch((err) => { console.error(err); process.exit(1); });
