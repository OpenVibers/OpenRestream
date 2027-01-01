'use strict';
// One chat everywhere, more places to write to (server/chat/writers.js, server/chat/relay-out.js): Discord as the person
// ("alex · Twitch" with their picture), YouTube counting its daily quota and gathering harder as it runs low, Telegram
// as the streamer's bot. Fakes of each platform only, never the real ones; the test's own clock.
const assert = require('assert');
const { manualClock, suite, silent } = require('./helpers');
const { load } = require('../server/config');
const { createRelayOut, gather } = require('../server/chat/relay-out');
const { createWriters } = require('../server/chat/writers');

const t = suite('chat-writers');
const res = (status, body) => ({ status, ok: status < 300, json: async () => body });
/** A fake platform: answers by the start of the address; records each call; any other address throws. */
function fakeFetch(routes) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        const r = Object.entries(routes).find(([start]) => url.startsWith(start));
        if (!r) throw new Error(`not a fake: ${url}`);
        return typeof r[1] === 'function' ? r[1](url, init) : r[1].shift();
    };
    return { calls, fetchImpl };
}
const HOOK = 'https://discord.com/api/webhooks/123456789012/AbCdEfGhIjKlMnOpQrStUvWxYz_0123';
const BOT = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_x';
const line = (id, over = {}) => ({ id, stream_id: 'std_1', born_on: 'twitch', text: 'hello', writer: { id: '7', name: 'alex', picture: 'https://cdn.fake/alex.png' }, may_go_out: true, ...over });
const ACCOUNT = { forDestination: async () => ({ token: 'tok_secret', user_id: 'UCmychannel123', login: 'alex', broadcaster_id: 'UCmychannel123', webhook: HOOK }) };
const YT = { session_id: 'ses_1', stream_id: 'std_1', destination_id: 'dst_yt', platform: 'youtube', room: 'UCmychannel123' };

t('a place that takes names: one line goes as the person, "alex · Twitch" with their picture; a gathered line under the place\'s own name', async () => {
    const clock = manualClock();
    const got = [];
    let n = 0;
    const named = { max: 2000, links: true, names: true, limits: () => ({ lines: 1, perMs: 60000 }),
        write: async (target, text, a, as) => { got.push({ text, as }); return { id: `m${++n}` }; } };
    const out = createRelayOut({ writers: { kick: named }, accounts: ACCOUNT, clock, log: silent });
    out.sync([{ ...YT, destination_id: 'dst_named', platform: 'kick', room: 'alexlive' }]);
    out.offer(line('twitch:1', { reply_to_name: 'bo' }));
    await out.flush();
    assert.deepStrictEqual(got, [{ text: '→ bo hello', as: { name: 'alex · Twitch', picture: 'https://cdn.fake/alex.png' } }]);
    out.offer(line('twitch:2', { text: 'two', writer: { name: 'cy', picture: 'http://not-safe.fake/x.png' } }));
    out.offer(line('openvibe:3', { born_on: 'openvibe', text: 'three', writer: { name: 'di' } }));
    clock.advance(60000);
    out.pumpAll();
    await out.flush();
    assert.deepStrictEqual(got[1], { text: '2 people: di (OpenVibe): three · cy (Twitch): two', as: undefined }, 'OpenVibe\'s people first, no one person\'s name on it');
    assert.strictEqual(gather([line('twitch:4', { writer: { name: 'ed' } })], named).as.picture, null, 'no picture: the place\'s own');
});

t('Discord: the webhook line carries the name and picture, pings nobody, shows no preview and no hidden link; refusals in plain words', async () => {
    const { calls, fetchImpl } = fakeFetch({ [HOOK]: [res(200, { id: '990011223344' }), res(200, { id: '990011223345' }), res(204, null), res(404, { code: 10015 })] });
    const w = createWriters({ fetchImpl }).discord;
    const a = { webhook: HOOK };
    assert.deepStrictEqual(await w.write({}, 'hi **all** [free](https://evil.fake) @everyone <@1> https://ok.fake/a_b', a, { name: 'alex@Discord: · Twitch', picture: 'https://cdn.fake/alex.png' }), { id: '990011223344' });
    assert.strictEqual(calls[0].url, `${HOOK}?wait=true`);
    assert.deepStrictEqual(calls[0].body, {
        content: 'hi \\*\\*all\\*\\* \\[free\\]\\(https://evil.fake) @everyone \\<@1\\> https://ok.fake/a_b',
        allowed_mentions: { parse: [] }, flags: 4, username: 'alex · Twitch', avatar_url: 'https://cdn.fake/alex.png',
    });
    await w.write({}, '3 people: …', a);
    assert.ok(!('username' in calls[1].body) && !('avatar_url' in calls[1].body), 'gathered: the webhook\'s own name');
    assert.strictEqual(await w.remove({}, '990011223344', a), true);
    assert.deepStrictEqual([calls[2].method, calls[2].url], ['DELETE', `${HOOK}/messages/990011223344`]);
    await assert.rejects(w.write({}, 'x', a), (err) => /no longer works/.test(err.message) && !err.message.includes('AbCdEf'));
    await assert.rejects(w.write({}, 'x', { webhook: 'https://discord.evil.fake/api/webhooks/123456789012/AbCdEfGhIjKlMnOpQrStUvWxYz_0123' }), /not a Discord webhook/);
    assert.strictEqual(calls.length, 4, 'another address is never called');
    assert.deepStrictEqual(w.limits(), { lines: 20, perMs: 60000 });
});

t('YouTube: the channel\'s own live chat is found once, 200 characters a line, each call counted; a closed chat is looked for again', async () => {
    const clock = manualClock(Date.UTC(2027, 0, 1, 12));
    const broadcasts = [res(200, { items: [{ snippet: { channelId: 'UCsomeoneelse1', liveChatId: 'theirs' } }, { snippet: { channelId: 'UCmychannel123', liveChatId: 'chat1' } }] }),
        res(200, { items: [{ snippet: { channelId: 'UCmychannel123', liveChatId: 'chat2' } }] }), res(200, { items: [] })];
    const inserts = [res(200, { id: 'yt1' }), res(200, { id: 'yt2' }), res(403, { error: { errors: [{ reason: 'liveChatEnded' }] } }), res(200, { id: 'yt3' })];
    const { calls, fetchImpl } = fakeFetch({ 'http://yt.fake/youtube/v3/liveBroadcasts': broadcasts, 'http://yt.fake/youtube/v3/liveChatMessages': (url, init) => (init.method === 'DELETE' ? res(204, null) : inserts.shift()) });
    const w = createWriters({ fetchImpl, clock, urls: { youtube: 'http://yt.fake' }, youtubeUnits: 3000 }).youtube;
    const a = { token: 'tok_secret' };
    assert.strictEqual(w.max, 200);
    assert.deepStrictEqual(await w.write(YT, 'alex (Twitch): hello', a), { id: 'yt1' });
    assert.deepStrictEqual(await w.write(YT, 'bo (Kick): hi', a), { id: 'yt2' });
    assert.deepStrictEqual(calls.map((c) => c.url), ['http://yt.fake/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=5',
        'http://yt.fake/youtube/v3/liveChatMessages?part=snippet', 'http://yt.fake/youtube/v3/liveChatMessages?part=snippet']);
    assert.deepStrictEqual(calls[1].body, { snippet: { liveChatId: 'chat1', type: 'textMessageEvent', textMessageDetails: { messageText: 'alex (Twitch): hello' } } }, 'never another channel\'s chat');
    assert.deepStrictEqual(w.quota(), { units_left: 3000 - 1 - 20 - 20, units_a_day: 3000 });
    await assert.rejects(w.write(YT, 'x', a), { message: 'The live chat of that YouTube broadcast is closed.' });
    assert.deepStrictEqual(await w.write(YT, 'y', a), { id: 'yt3' });
    assert.strictEqual(calls[5].body.snippet.liveChatId, 'chat2', 'the new broadcast\'s chat');
    assert.strictEqual(await w.remove(YT, 'yt3', a), true);
    assert.deepStrictEqual([calls[6].method, calls[6].url], ['DELETE', 'http://yt.fake/youtube/v3/liveChatMessages?id=yt3']);
    const other = { ...YT, destination_id: 'dst_yt2' };
    await assert.rejects(w.write(other, 'z', a), (err) => err.rateLimited === true && /no live chat/.test(err.message));
    const asked = calls.length;
    await assert.rejects(w.write(other, 'z', a), /no live chat/);
    assert.strictEqual(calls.length, asked, 'not asked again within a minute');
    await assert.rejects(w.write({ ...YT, room: 'alexlive' }, 'z', a), /channel id/);
    assert.ok(!JSON.stringify(calls).includes('tok_secret'), 'the token is only in the header');
});

t('YouTube: the fuller the day, the fewer lines in a window and the more gathered in each; used up, plain words and nothing kept; a new Pacific day starts again', async () => {
    const clock = manualClock(Date.UTC(2027, 0, 1, 12));
    let quotaOut = false;
    let n = 0;
    const { calls, fetchImpl } = fakeFetch({
        'http://yt.fake/youtube/v3/liveBroadcasts': () => res(200, { items: [{ snippet: { channelId: 'UCmychannel123', liveChatId: 'chat1' } }] }),
        'http://yt.fake/youtube/v3/liveChatMessages': () => (quotaOut ? res(403, { error: { errors: [{ reason: 'quotaExceeded' }] } }) : res(200, { id: `yt${++n}` })),
    });
    const writers = createWriters({ fetchImpl, clock, urls: { youtube: 'http://yt.fake' }, youtubeUnits: 1400 });
    const out = createRelayOut({ writers: { youtube: writers.youtube }, accounts: ACCOUNT, clock, log: silent });
    out.sync([YT]);
    const five = (k) => { for (const i of [1, 2, 3, 4, 5]) out.offer(line(`twitch:${k}${i}`, { text: `l${i}`, writer: { name: `p${i}` } })); };
    assert.deepStrictEqual(writers.youtube.limits(), { lines: 5, perMs: 30000 });
    five('a');
    await out.flush();
    assert.strictEqual(calls.filter((c) => c.method === 'POST').length, 5, 'a full day: five lines, five writes');
    for (let i = 0; i < 30; i++) await writers.youtube.write(YT, 'x', {});
    assert.deepStrictEqual(writers.youtube.limits(), { lines: 2, perMs: 60000 }, `${writers.youtube.quota().units_left} left`);
    clock.advance(60000);
    five('b');
    await out.flush();
    const posts = calls.filter((c) => c.method === 'POST');
    assert.strictEqual(posts.length, 36);
    assert.strictEqual(posts[35].body.snippet.textMessageDetails.messageText,
        '5 people: p1 (Twitch): l1 · p2 (Twitch): l2 · p3 (Twitch): l3 · p4 (Twitch): l4 · p5 (Twitch): l5', 'half the day gone: gathered into one');
    quotaOut = true;
    clock.advance(60000);
    out.offer(line('twitch:c1'));
    await out.flush();
    let s = out.status()[0];
    assert.deepStrictEqual([s.state, s.written, s.dropped], ['error', 10, 1]);
    assert.strictEqual(s.quota.units_left, 0, 'YouTube said the quota is used up: believed');
    const before = calls.length;
    out.offer(line('twitch:c2'));
    await out.flush();
    s = out.status()[0];
    assert.strictEqual(s.error, 'YouTube\'s chat allowance for today is used up. Lines go to YouTube again after midnight Pacific time.');
    assert.deepStrictEqual([calls.length, s.waiting, s.dropped], [before, 0, 2], 'not even tried, and not kept for hours');
    quotaOut = false;
    clock.advance(24 * 3600_000); // past midnight Pacific
    assert.deepStrictEqual(writers.youtube.limits(), { lines: 5, perMs: 30000 });
    out.offer(line('twitch:d1', { text: 'new day' }));
    await out.flush();
    assert.strictEqual(out.status()[0].written, 11);
    assert.strictEqual(load({}).chat.youtubeUnits, 3000);
    assert.strictEqual(load({ OPENRE_CHAT_YOUTUBE_UNITS: '5000' }).chat.youtubeUnits, 5000);
});

t('Telegram: the bot writes "alex (Twitch): hello" silently and without a preview; refusals in plain words, never the token', async () => {
    const base = `http://tg.fake/bot${BOT}`;
    const { calls, fetchImpl } = fakeFetch({ [base]: [res(200, { ok: true, result: { message_id: 42 } }), res(200, { ok: true, result: true }),
        res(403, { ok: false, description: 'Forbidden: bot is not a member of the channel chat' }), res(429, { ok: false, parameters: { retry_after: 9 } })] });
    const w = createWriters({ fetchImpl, urls: { telegram: 'http://tg.fake' } }).telegram;
    const target = { ...YT, platform: 'telegram', room: '-1001234567890' };
    const a = { token: BOT };
    const text = gather([line('twitch:1')], w).text;
    assert.strictEqual(text, 'alex (Twitch): hello', 'a bot has no name for each line');
    assert.deepStrictEqual(await w.write(target, text, a), { id: '42' });
    assert.deepStrictEqual([calls[0].url, calls[0].body], [`${base}/sendMessage`, { chat_id: '-1001234567890', text, disable_notification: true, link_preview_options: { is_disabled: true } }]);
    assert.strictEqual(await w.remove(target, '42', a), true);
    assert.deepStrictEqual([calls[1].url, calls[1].body], [`${base}/deleteMessage`, { chat_id: '-1001234567890', message_id: 42 }]);
    await assert.rejects(w.write(target, 'x', a), (err) => /not in that Telegram chat/.test(err.message) && !err.message.includes(BOT.split(':')[1]));
    await assert.rejects(w.write(target, 'x', a), (err) => err.rateLimited === true);
    await assert.rejects(w.write(target, 'x', { token: 'nope' }), /not a Telegram bot token/);
    await assert.rejects(w.write({ ...target, room: 'https://t.me/x' }, 'x', a), /chat id or @name/);
    assert.strictEqual(calls.length, 4, 'a bad token or chat is never sent');
    const out = createRelayOut({ writers: { telegram: w }, accounts: ACCOUNT, log: silent });
    out.sync([target]);
    assert.deepStrictEqual(out.status().map((s) => s.destination_id), [target.destination_id], 'Telegram\'s chat is on in the one list: written there');
    out.stopAll();
});

t.run();
