'use strict';
// YouTube chat (server/chat/youtube.js) over fake HTTP (never the real YouTube): the official liveChat API with the
// newest broadcast, its backlog skipped, a rotated broadcast followed, polls and re-resolves that slow as the quota fills,
// discovery that backs off, an ended chat left for good, a refused sign-in in plain words; without a sign-in the page
// scrape with pictures, emotes and deletions, and its limit of 5 tries in a row. Timers are the test's own: each wait
// is read as a number, nothing here waits for YouTube's real seconds.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { suite, silent, waitFor, manualClock, ROOT } = require('./helpers');
const { load } = require('../server/config');
const { createChatRelay } = require('../server/chat/relay');
const { createYouTubeDriver, createQuota, fromApi, fromPage } = require('../server/chat/youtube');

const t = suite('chat-youtube');
const ajv = addFormats(new Ajv({ strict: false }));
const messageSchema = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', 'openre.chat.message.v1.json'), 'utf8')));
const U = (c) => c.repeat(26);
const TARGET = { session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'youtube', room: 'UCabcdefghij0123456789' };
const API = 'https://api.yt.test';
const SITE = 'https://site.yt.test';

/** Timers the test runs by hand: each wait asked for is kept with its length. */
function manualTimers() {
    const q = [];
    return {
        q,
        set: (fn, ms) => { const h = { fn, ms, done: false }; q.push(h); return h; },
        clear: (h) => { h.done = true; },
        pending: () => q.filter((h) => !h.done),
        /** Run the waits pending now (or those of length ms) and let what they started settle. */
        async run(ms = null) {
            for (const h of q.filter((x) => !x.done && (ms === null || x.ms === ms))) { h.done = true; h.fn(); }
            await settle();
        },
    };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** YouTube's API and site as one fake; anything else is refused, so no test reaches the real one. */
function fakeYouTube() {
    const y = { calls: [], broadcasts: { active: [], upcoming: [] }, chats: {}, status: {}, page: {}, auth: 'Bearer tok_1' };
    y.fetchImpl = async (url, init = {}) => {
        y.calls.push(url);
        const u = new URL(url);
        if (url.startsWith(API)) {
            if ((init.headers || {}).Authorization !== y.auth) return new Response('{}', { status: 401 });
            if (u.pathname === '/youtube/v3/liveBroadcasts') return Response.json({ items: y.broadcasts[u.searchParams.get('broadcastStatus')] });
            if (u.pathname === '/youtube/v3/liveChat/messages') {
                const id = u.searchParams.get('liveChatId');
                if (y.status[id]) return new Response('{}', { status: y.status[id] });
                const pages = y.chats[id] || [];
                const n = Number(u.searchParams.get('pageToken') || 0);
                return Response.json({ items: pages[n] || [], nextPageToken: String(Math.min(n + 1, pages.length)), pollingIntervalMillis: y.interval || 3000 });
            }
        }
        if (url.startsWith(SITE) && y.page[u.pathname] !== undefined) {
            const p = y.page[u.pathname];
            return typeof p === 'string' ? new Response(p) : Response.json(typeof p === 'function' ? p(JSON.parse(init.body)) : p);
        }
        throw new Error(`the test reached ${url}`);
    };
    return y;
}

const item = (id, text, author = {}) => ({ id, snippet: { type: 'textMessageEvent', publishedAt: '2027-01-01T10:00:00Z', displayMessage: text },
    authorDetails: { channelId: 'UCsomeone', displayName: 'Some One', profileImageUrl: 'https://yt3.ggpht.test/p.jpg', isChatOwner: false, isChatSponsor: true, ...author } });
const broadcast = (chat, started) => ({ snippet: { liveChatId: chat, actualStartTime: started } });

function relayWith(driver) {
    const events = [];
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { youtube: driver }, log: silent });
    const of = async (type) => { await relay.flush(); return events.filter((e) => e.event_type === type).map((e) => e.payload); };
    return { relay, of };
}

function apiDriver(y, { pressure = 0 } = {}) {
    const timers = manualTimers();
    const units = [];
    const tokenFor = [];
    const driver = createYouTubeDriver({ fetchImpl: y.fetchImpl, urls: { api: API, site: SITE }, timers, log: silent,
        token: async (target) => { tokenFor.push(target.destination_id); return 'tok_1'; },
        quota: { note: (n) => units.push(n), pressure: () => pressure } });
    return { driver, timers, units, tokenFor };
}

t('an API item and a page action as lines: pictures, badges, custom emotes as names, Unicode emoji as text, deletions', () => {
    const a = fromApi(item('y-1', 'hi', { isChatOwner: true, isVerified: true })).line;
    assert.deepStrictEqual(a.writer, { id: 'UCsomeone', login: null, name: 'Some One', color: null, picture: 'https://yt3.ggpht.test/p.jpg',
        badges: [{ id: 'owner', version: null }, { id: 'member', version: null }, { id: 'verified', version: null }], owner: true });
    assert.strictEqual(fromApi(item('y-2', 'x', { profileImageUrl: 'javascript:alert(1)' })).line.writer.picture, null, 'a picture is an https address or none');
    assert.deepStrictEqual(fromApi({ snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: 'y-1' } } }), { deleted: { ids: ['y-1'] } });
    assert.deepStrictEqual(fromApi({ snippet: { type: 'userBannedEvent', userBannedDetails: { bannedUserDetails: { channelId: 'UCbad' } } } }), { deleted: { writer_id: 'UCbad' } });
    const p = fromPage({ addChatItemAction: { item: { liveChatTextMessageRenderer: {
        id: 'p-1', timestampUsec: '1798790400000000', authorName: { simpleText: 'Some One' }, authorExternalChannelId: 'UCsomeone',
        authorPhoto: { thumbnails: [{ url: 'https://yt3.test/s.jpg' }, { url: 'https://yt3.test/l.jpg' }] },
        authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' } } }, { liveChatAuthorBadgeRenderer: { customThumbnail: {} } }],
        message: { runs: [{ text: 'hey ' }, { emoji: { emojiId: '🎉' } }, { text: ' ' }, { emoji: { emojiId: 'UC/abc', isCustomEmoji: true, shortcuts: [':wave:'] } }] },
    } } } }).line;
    assert.strictEqual(p.text, 'hey 🎉 :wave:');
    assert.deepStrictEqual(p.emotes, [{ id: 'UC/abc', name: ':wave:', start: 6, end: 11 }], 'places count code points');
    assert.deepStrictEqual(p.writer.badges, [{ id: 'moderator', version: null }, { id: 'member', version: null }]);
    assert.strictEqual(p.writer.picture, 'https://yt3.test/l.jpg');
    assert.strictEqual(p.born_at, 1798790400000);
    assert.deepStrictEqual(fromPage({ markChatItemAsDeletedAction: { targetItemId: 'p-1' } }), { deleted: { ids: ['p-1'] } });
    assert.deepStrictEqual(fromPage({ markChatItemsByAuthorAsDeletedAction: { externalChannelId: 'UCbad' } }), { deleted: { writer_id: 'UCbad' } });
});

t('with a sign-in: the newest active broadcast\'s chat, its backlog skipped, then each line; a rotated broadcast is followed', async () => {
    const y = fakeYouTube();
    y.broadcasts.active = [broadcast('chat-old', '2027-01-01T08:00:00Z'), broadcast('chat-new', '2027-01-01T09:00:00Z')];
    y.broadcasts.upcoming = [broadcast('chat-later', '2027-01-02T09:00:00Z')];
    y.chats['chat-new'] = [[item('y-0', 'from before')], [item('y-1', 'hello'), { snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: 'y-1' } } }]];
    const { driver, timers, units, tokenFor } = apiDriver(y);
    const { relay, of } = relayWith(driver);
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    await settle();
    assert.deepStrictEqual(tokenFor, [TARGET.destination_id], 'the sign-in is asked for this destination');
    assert.ok(!y.calls.some((u) => u.includes('broadcastStatus=upcoming')), 'an active broadcast: upcoming is not asked');
    assert.ok(y.calls.some((u) => u.includes('liveChatId=chat-new')) && !y.calls.some((u) => u.includes('liveChatId=chat-old')));
    assert.deepStrictEqual(await of('openre.chat.message'), [], 'the backlog is not relayed');
    assert.deepStrictEqual(timers.pending().map((h) => h.ms).sort((a, b) => a - b), [3000, 90000], 'YouTube\'s interval; a re-resolve in 90 s');
    await timers.run(3000);
    const lines = await of('openre.chat.message');
    assert.deepStrictEqual(lines.map((l) => [l.id, l.text, l.writer.picture]), [['y-1', 'hello', 'https://yt3.ggpht.test/p.jpg']]);
    assert.ok(messageSchema(lines[0]), JSON.stringify(messageSchema.errors));
    assert.deepStrictEqual((await of('openre.chat.deleted')).map((d) => d.ids), [['y-1']]);
    assert.deepStrictEqual(units, [1, 5, 5], 'one list, two polls of 5 units each');

    y.broadcasts.active = [broadcast('chat-new', '2027-01-01T09:00:00Z'), broadcast('chat-rotated', '2027-01-01T11:00:00Z')];
    y.chats['chat-rotated'] = [[item('r-0', 'the new chat\'s backlog')], [item('r-1', 'on the new chat')]];
    await timers.run(90000);
    await timers.run(3000);
    await timers.run(3000);
    assert.deepStrictEqual((await of('openre.chat.message')).map((l) => l.id), ['y-1', 'r-1'], 'followed, and its backlog skipped');
    relay.stopAll();
    assert.deepStrictEqual(timers.pending(), [], 'stopping leaves no wait behind');
});

t('the quota: polls and re-resolves slow down as it fills, and near its end the broadcast is not asked again', async () => {
    for (const [pressure, poll, resolve] of [[0.6, 12000, 300000], [0.9, 20000, 600000]]) {
        const y = fakeYouTube();
        y.broadcasts.active = [broadcast('chat-1', '2027-01-01T09:00:00Z')];
        y.interval = 1000;
        const { driver, timers } = apiDriver(y, { pressure });
        const { relay } = relayWith(driver);
        relay.sync([TARGET]);
        await waitFor(() => timers.pending().length === 2, { what: 'polling' });
        assert.deepStrictEqual(timers.pending().map((h) => h.ms).sort((a, b) => a - b), [poll, resolve], `pressure ${pressure}`);
        const lists = y.calls.filter((u) => u.includes('liveBroadcasts')).length;
        await timers.run(resolve);
        assert.strictEqual(y.calls.filter((u) => u.includes('liveBroadcasts')).length, lists + (pressure < 0.85 ? 1 : 0));
        relay.stopAll();
    }
    {
        const y = fakeYouTube();
        y.broadcasts.active = [broadcast('chat-1', '2027-01-01T09:00:00Z')];
        y.interval = 60000;
        const { driver, timers } = apiDriver(y, { pressure: 0.7 });
        const { relay } = relayWith(driver);
        relay.sync([TARGET]);
        await waitFor(() => timers.pending().length === 2, { what: 'polling' });
        assert.ok(timers.pending().some((h) => h.ms === 30000), 'a long hint is capped at 30 s under pressure');
        relay.stopAll();
    }
    const clock = manualClock(Date.parse('2027-01-01T12:00:00Z'));
    const q = createQuota({ dailyUnits: 100, clock });
    q.note(60);
    assert.strictEqual(q.pressure(), 0.6);
    clock.advance(24 * 3600 * 1000);
    assert.strictEqual(q.pressure(), 0, 'a new day starts from nothing');
});

t('no live chat yet: asked again after 15 s, 30 s, 1 min … at most 5 min; still "not connected", not reconnecting', async () => {
    const y = fakeYouTube();
    const { driver, timers } = apiDriver(y);
    const { relay } = relayWith(driver);
    relay.sync([TARGET]);
    const waits = [];
    for (let i = 0; i < 7; i++) {
        await waitFor(() => timers.pending().length === 1, { what: `wait ${i}` });
        waits.push(timers.pending()[0].ms);
        await timers.run();
    }
    assert.deepStrictEqual(waits, [15000, 30000, 60000, 120000, 240000, 300000, 300000]);
    assert.strictEqual(y.calls.filter((u) => u.includes('liveBroadcasts')).length, 16, 'active and upcoming each time');
    assert.strictEqual(relay.status()[0].state, null);
    relay.stopAll();
});

t('a chat that ended (403) is left for good and the next broadcast looked for; a refused sign-in says to connect again', async () => {
    const y = fakeYouTube();
    y.broadcasts.active = [broadcast('chat-1', '2027-01-01T09:00:00Z')];
    y.status['chat-1'] = 403;
    const { driver, timers } = apiDriver(y);
    const { relay } = relayWith(driver);
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].last_error, { what: 'an error' });
    assert.strictEqual(relay.status()[0].last_error.text, 'The YouTube live chat ended, or we may no longer read it.');
    await waitFor(() => timers.pending().length === 1, { what: 'looking for the next broadcast' });
    assert.strictEqual(y.calls.filter((u) => u.includes('liveChatId=chat-1')).length, 1, 'the ended chat is not polled again');
    y.broadcasts.active.push(broadcast('chat-2', '2027-01-01T10:00:00Z'));
    y.chats['chat-2'] = [[]];
    await timers.run();
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'on the next chat' });
    y.auth = 'Bearer tok_2'; // YouTube took the sign-in back
    await timers.run(3000);
    await waitFor(() => relay.status()[0].last_error.text !== 'The YouTube live chat ended, or we may no longer read it.', { what: 'the refusal' });
    assert.strictEqual(relay.status()[0].last_error.text, 'YouTube no longer accepts the sign-in. Connect YouTube again.');
    relay.stopAll();
});

const chatPage = (cont) => `<html><script>window.ytInitialData = ${JSON.stringify({ contents: { liveChatRenderer: { continuations: [{ invalidationContinuationData: { continuation: cont } }] } } })};</script></html>`;

t('without a sign-in: the page scrape, lines with pictures and emotes, deletions, the next poll when YouTube says', async () => {
    const y = fakeYouTube();
    const timers = manualTimers();
    y.page[`/channel/${TARGET.room}/live`] = '<link rel="canonical" href="https://www.youtube.com/watch?v=abcdefghijk">';
    y.page['/live_chat'] = chatPage('c-1');
    const asked = [];
    y.page['/youtubei/v1/live_chat/get_live_chat'] = (body) => {
        asked.push(body.continuation);
        return { continuationContents: { liveChatContinuation: {
            actions: body.continuation === 'c-1' ? [
                { addChatItemAction: { item: { liveChatTextMessageRenderer: { id: 'p-1', timestampUsec: '1798790400000000', authorName: { simpleText: 'Some One' },
                    authorExternalChannelId: 'UCsomeone', authorPhoto: { thumbnails: [{ url: 'https://yt3.test/s.jpg' }] }, message: { runs: [{ text: 'hi ' }, { emoji: { emojiId: 'x', isCustomEmoji: true, shortcuts: [':yt:'] } }] } } } } },
                { removeChatItemByAuthorAction: { externalChannelId: 'UCsomeone' } },
            ] : [],
            continuations: [{ timedContinuationData: { continuation: 'c-2', timeoutMs: 4321 } }],
        } } };
    };
    const { relay, of } = relayWith(createYouTubeDriver({ fetchImpl: y.fetchImpl, urls: { api: API, site: SITE }, timers, log: silent }));
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    await settle();
    assert.ok(y.calls.includes(`${SITE}/live_chat?v=abcdefghijk&pbj=1`));
    assert.ok(!y.calls.some((u) => u.startsWith(API)), 'no sign-in: the API is never asked');
    const [line] = await of('openre.chat.message');
    assert.deepStrictEqual([line.id, line.text, line.writer.picture, line.emotes], ['p-1', 'hi :yt:', 'https://yt3.test/s.jpg', [{ id: 'x', name: ':yt:', start: 3, end: 6 }]]);
    assert.ok(messageSchema(line), JSON.stringify(messageSchema.errors));
    assert.deepStrictEqual((await of('openre.chat.deleted')).map((d) => d.writer), [{ id: 'UCsomeone', login: null }]);
    assert.deepStrictEqual(timers.pending().map((h) => h.ms), [4321]);
    await timers.run();
    assert.deepStrictEqual(asked, ['c-1', 'c-2']);
    relay.stopAll();
});

t('the page scrape stops after 5 tries in a row that found no chat, says so, and asks no sixth time', async () => {
    const y = fakeYouTube();
    y.page[`/channel/${TARGET.room}/live`] = '<html>offline</html>';
    const { relay } = relayWith(createYouTubeDriver({ fetchImpl: y.fetchImpl, urls: { api: API, site: SITE }, timers: manualTimers(), log: silent }));
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].state === 'stopped', { what: 'stopped' });
    assert.strictEqual(relay.status()[0].error, 'We stopped reading this YouTube chat after 5 tries in a row (YouTube did not show a live video on the channel) until the next time you go live.');
    await new Promise((r) => setTimeout(r, 200)); // the relay's reconnect wait here is 20 ms: a sixth try would have come
    assert.strictEqual(y.calls.length, 5);
    relay.stopAll();
});

t.run();
