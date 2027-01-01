'use strict';
// TwitCasting chat (server/chat/twitcasting.js): a TwitCasting destination saved with its user id, read as this
// server's app over a fake TwitCasting API v2 on loopback (never the real one). The shapes are apiv2-doc.twitcasting.tv's
// own examples (Get Current Live, Get Comments, the Error object) with made-up people: the live, lines after we came,
// the streamer, a live that ends, a password live, a refused app, and the rate limit's reset.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { runtime, suite, silent, waitFor, OWNER, ROOT } = require('./helpers');
const { load } = require('../server/config');
const catalogue = require('../server/catalogue');
const { createChatRelay } = require('../server/chat/relay');
const { driversFor, readsFor, CHAT_PLATFORMS } = require('../server/chat');
const { createTwitCastingDriver, userRef, lineOf } = require('../server/chat/twitcasting');

const t = suite('chat-twitcasting');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}
const KEYS = { clientId: 'made-up-client', clientSecret: 'made-up-secret' };
const MOVIE = '189037369';
const person = (id, screen_id, name, image = 'https://example.com/a.png') => ({ id, screen_id, name, image, profile: '', level: 3,
    last_movie_id: null, is_live: false, supporter_count: 0, supporting_count: 0, created: 0 });
const STREAMER = person('182224938', 'streamer_a', 'Streamer A');
const comment = (id, message, from, created = 1798761600) => ({ id, message, from_user: from, created });

/** TwitCasting on loopback: current_live while `s.live`, comments newest first (after slice_id, which ignores offset, as
 * the doc says; else from offset), at most 50; errors as the doc says. `spent` replies say none are left (all, unset). */
async function fakeTwitCasting(s = {}) {
    const state = { live: true, comments: [], refuse: null, reset: null, spent: Infinity, bare: null, ...s };
    const asked = [];
    const server = http.createServer((req, res) => {
        asked.push({ url: req.url, auth: req.headers.authorization, version: req.headers['x-api-version'], at: Date.now() });
        const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json', 'X-RateLimit-Limit': '60',
            'X-RateLimit-Remaining': state.reset && state.spent-- > 0 ? '0' : '59', 'X-RateLimit-Reset': String(state.reset || 0) }).end(JSON.stringify(body));
        if (state.refuse) return json(state.refuse[0], { error: { code: state.refuse[1], message: 'made up' } });
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/users/streamer_a/current_live' || u.pathname === '/users/streamer_b/current_live') {
            return state.live ? json(200, { movie: { id: MOVIE, user_id: STREAMER.id, title: 'ライブ', is_live: true, current_view_count: 20, comment_count: 1 }, broadcaster: STREAMER, tags: [] })
                : json(404, { error: { code: 404, message: 'Not Found' } });
        }
        if (u.pathname === `/movies/${MOVIE}/comments`) {
            // `bare(query)`: a 200 that is not the comments list (a gateway's page, a changed shape), once each time it says so.
            if (state.bare && state.bare(u.search)) return json(200, { movie_id: MOVIE });
            const slice = u.searchParams.get('slice_id');
            const from = slice ? 0 : Number(u.searchParams.get('offset') || 0);
            const list = state.comments.filter((c) => !slice || BigInt(c.id) > BigInt(slice)).reverse()
                .slice(from, from + Math.min(50, Number(u.searchParams.get('limit') || 10)));
            return json(200, { movie_id: MOVIE, all_count: state.comments.length, comments: list });
        }
        return json(404, { error: { code: 404, message: 'Not Found' } });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { state, asked, api: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
const U = (c) => c.repeat(26);
const target = (room) => ({ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'twitcasting', room });
const fast = (tc, extra = {}) => createTwitCastingDriver({ ...KEYS, api: tc.api, gapMs: 1, pollMs: 20, checkMs: 150, ...extra });

t('a user id is what twitcasting.tv/<id> says; a comment is the usual line', () => {
    assert.strictEqual(userRef(' https://twitcasting.tv/streamer_a/ '), 'streamer_a');
    assert.strictEqual(userRef('c:streamer_a'), 'c:streamer_a');
    for (const bad of ['', 'a b', '../users', 'https://evil.example/streamer_a', 'x'.repeat(51)]) assert.strictEqual(userRef(bad), null, bad);
    const l = lineOf(comment('7134775954', 'モイ！', person('1', 'viewer_one', 'Viewer One', 'http://example.com/a.png')), STREAMER.id);
    assert.deepStrictEqual(l, { id: '7134775954', text: 'モイ！', writer: { id: '1', login: 'viewer_one', name: 'Viewer One', color: null, picture: null, badges: [], owner: false },
        emotes: [], reply_to: null, born_at: 1798761600000 });
    assert.strictEqual(lineOf(comment('1', 'x', STREAMER), STREAMER.id).writer.owner, true);
});

t('TwitCasting chat is offered only with the client id and secret; a destination keeps its user id', async () => {
    assert.strictEqual(catalogue.can('twitcasting', 'chat_read'), true);
    assert.strictEqual(catalogue.can('twitcasting', 'chat_write'), false, 'reading only');
    assert.ok(CHAT_PLATFORMS.includes('twitcasting'));
    assert.deepStrictEqual(readsFor(load({ OPENRE_CHAT_PLATFORMS: 'twitcasting' })), [], 'no client id: not offered');
    assert.deepStrictEqual(readsFor(load({ OPENRE_CHAT_PLATFORMS: 'twitcasting', TWITCASTING_CLIENT_ID: 'x' })), [], 'both are needed');
    const on = load({ OPENRE_CHAT_PLATFORMS: 'twitcasting', TWITCASTING_CLIENT_ID: 'x', TWITCASTING_CLIENT_SECRET: 'y' });
    assert.deepStrictEqual(readsFor(on), ['twitcasting']);
    assert.deepStrictEqual(readsFor(load({ TWITCASTING_CLIENT_ID: 'x', TWITCASTING_CLIENT_SECRET: 'y' })), ['twitch'], 'off by default');
    assert.deepStrictEqual(Object.keys(driversFor(['twitcasting'], silent)), [], 'no driver without them');
    assert.strictEqual(driversFor(['twitcasting'], silent, null, null, on).twitcasting.platform, 'twitcasting');
    assert.throws(() => createTwitCastingDriver({}), /TWITCASTING_CLIENT_ID/);
    const rt = await runtime();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'twitcasting', server_url: 'rtmp://ingest.example.net/live', channel_ref: 'https://twitcasting.tv/streamer_a' });
    assert.deepStrictEqual([d.platform, d.channel_ref, d.chat_read], ['twitcasting', 'streamer_a', false]);
    await assert.rejects(rt.store.outputs.updateDestination(d.id, { channel_ref: 'a b' }), /channel_ref for twitcasting is your user id/);
});

t('a live is read after we came, as the app, the streamer marked, within the limit; its end is said; nothing logged', async () => {
    const tc = await fakeTwitCasting({ comments: [comment('100', 'said before we came', person('5', 'early', 'Early'))] });
    const events = [];
    const logged = [];
    const log = { info: (...a) => logged.push(a.join(' ')), warn: (...a) => logged.push(a.join(' ')), error: (...a) => logged.push(a.join(' ')) };
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '50' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { twitcasting: fast(tc) }, log });
    relay.sync([target('streamer_a')]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    tc.state.comments.push(comment('101', 'first line', person('1', 'viewer_one', 'Viewer One')), comment('102', 'hello all', STREAMER, 1798761601));
    await waitFor(() => events.filter((e) => e.event_type === 'openre.chat.message').length === 2, { what: 'two lines' });
    tc.state.comments.push(comment('103', 'one more', person('1', 'viewer_one', 'Viewer One')));
    await waitFor(() => events.filter((e) => e.event_type === 'openre.chat.message').length === 3, { what: 'a third' });
    const lines = events.filter((e) => e.event_type === 'openre.chat.message');
    for (const l of lines) assert.ok(schemaOf['openre.chat.message'](l.payload), JSON.stringify(schemaOf['openre.chat.message'].errors));
    assert.deepStrictEqual(lines.map((l) => l.subject.id), ['twitcasting:101', 'twitcasting:102', 'twitcasting:103'], 'oldest first, never the one before');
    assert.deepStrictEqual(lines.map((l) => [l.payload.writer.login, l.payload.writer.owner]), [['viewer_one', false], ['streamer_a', true], ['viewer_one', false]]);
    assert.strictEqual(lines[1].payload.born_at, '2027-01-01T00:00:01.000Z');
    const auth = `Basic ${Buffer.from('made-up-client:made-up-secret').toString('base64')}`;
    assert.ok(tc.asked.every((a) => a.auth === auth && a.version === '2.0'), 'as the app, API 2.0');
    assert.ok(tc.asked.some((a) => a.url === `/movies/${MOVIE}/comments?limit=1`) && tc.asked.some((a) => a.url === `/movies/${MOVIE}/comments?slice_id=102&limit=50`));
    await waitFor(() => relay.status()[0].viewers, { what: 'viewers' });
    assert.strictEqual(relay.status()[0].viewers.count, 20);
    tc.state.live = false;
    await waitFor(() => relay.status()[0].state === 'reconnecting', { what: 'the live ended' });
    assert.strictEqual(relay.status()[0].error, 'Nobody is live on this TwitCasting channel now.');
    relay.stopAll();
    await relay.flush();
    for (const e of events.filter((x) => x.event_type === 'openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](e.payload), JSON.stringify(schemaOf['openre.chat.status'].errors));
    assert.ok(!logged.some((x) => /first line|hello all|one more|made-up-secret/.test(x)), 'no line or secret is logged');
    await tc.close();
});

t('a password live, a refused app and a wrong id stop the reader; a spent limit waits for its reset', async () => {
    const tc = await fakeTwitCasting({ refuse: [403, 2002] });
    const got = [];
    const on = { open: () => got.push(['open']), line() {}, deleted() {}, closed: (w) => got.push(['closed', w]), ended: (w) => got.push(['ended', w]) };
    fast(tc).connect('streamer_a', on);
    await waitFor(() => got.length === 1, { what: 'protected' });
    tc.state.refuse = [401, 1000];
    fast(tc).connect('streamer_a', on);
    await waitFor(() => got.length === 2, { what: 'refused' });
    const before = tc.asked.length;
    fast(tc).connect('not an id', on);
    await waitFor(() => got.length === 3, { what: 'not an id' });
    assert.deepStrictEqual(got, [['ended', 'This TwitCasting live has a password, so its chat is not read.'],
        ['ended', 'TwitCasting did not take this server\'s client id and secret.'], ['ended', 'This is not a TwitCasting user id, so its chat is not read.']]);
    assert.strictEqual(tc.asked.length, before, 'nothing asked for a wrong id');
    // The limit is spent: the next request of any room waits for X-RateLimit-Reset (a made-up clock 150 ms before it).
    tc.state.refuse = null;
    tc.state.reset = 1798761600;
    got.length = 0;
    const base = Date.now();
    const driver = fast(tc, { now: () => Date.now() - base + 1798761599850 });
    const h = driver.connect('streamer_a', on);
    await waitFor(() => got.length === 1, { what: 'open' });
    h.close();
    const [, b] = tc.asked.slice(-2);
    assert.ok(b.at - base >= 150, `sent at +${b.at - base} ms, before the reset at +150 ms`);
    await tc.close();
});


t('queued-reset: a room queued behind a spent limit waits for its reset, not only for the gap', async () => {
    // Two rooms start together, 100 ms apart; the first reply says none are left until a reset 300 ms from the start
    // (a made-up clock on whole seconds). The second room's first request goes at the reset, not after the gap.
    const tc = await fakeTwitCasting({ reset: 1798761600, spent: 1 });
    const base = Date.now();
    const driver = createTwitCastingDriver({ ...KEYS, api: tc.api, gapMs: 100, pollMs: 20, checkMs: 60000, now: () => Date.now() - base + 1798761599700 });
    const opened = [];
    const on = (room) => ({ open: () => opened.push(room), line() {}, deleted() {}, closed() {}, ended() {} });
    const a = driver.connect('streamer_a', on('a'));
    const b = driver.connect('streamer_b', on('b'));
    await waitFor(() => opened.length === 2, { what: 'both rooms open' });
    a.close();
    b.close();
    const [first, second] = tc.asked;
    assert.strictEqual(first.url, '/users/streamer_a/current_live');
    assert.strictEqual(second.url, '/users/streamer_b/current_live');
    assert.ok(second.at - base >= 300, `second request at +${second.at - base} ms, before the reset at +300 ms`);
    const gaps = tc.asked.slice(1).map((x, i) => x.at - tc.asked[i].at);
    assert.ok(gaps.every((g) => g >= 99), `one at a time, the gap apart: ${gaps}`);
    await tc.close();
});

t('burst-51: a burst larger than a page is said whole, once, in order', async () => {
    const early = person('5', 'early', 'Early');
    const tc = await fakeTwitCasting({ comments: [comment('100', 'before', early)] });
    const seen = [];
    const on = { open() {}, line: (l) => seen.push(l.id), deleted() {}, closed() {}, ended() {} };
    const opened = new Promise((r) => { on.open = r; });
    const h = fast(tc).connect('streamer_a', on);
    await opened;
    for (let i = 101; i <= 151; i += 1) tc.state.comments.push(comment(String(i), `line ${i}`, early));
    const ids = (a, z) => Array.from({ length: z - a + 1 }, (_, i) => String(a + i));
    await waitFor(() => seen.length >= 51 && tc.asked.some((x) => x.url === `/movies/${MOVIE}/comments?slice_id=151&limit=50`), { what: '101–151' });
    assert.deepStrictEqual(seen, ids(101, 151), '101–151 once, in order');
    // Exactly a page (50): 152–201, one more page read by offset reaches the cursor, nothing lost or said twice.
    for (let i = 152; i <= 201; i += 1) tc.state.comments.push(comment(String(i), `line ${i}`, early));
    await waitFor(() => tc.asked.some((x) => x.url === `/movies/${MOVIE}/comments?slice_id=201&limit=50`), { what: '152–201' });
    h.close();
    assert.deepStrictEqual(seen, ids(101, 201));
    assert.ok(tc.asked.some((x) => x.url === `/movies/${MOVIE}/comments?offset=50&limit=50`), 'older page by offset');
    await tc.close();
});

t('bare-answer: a 200 without the comments list is no answer: the live\'s older comments never come, no page is skipped', async () => {
    const early = person('5', 'early', 'Early');
    const before = Array.from({ length: 5 }, (_, i) => comment(String(100 + i), `said before we came ${i}`, early));
    // The start (limit=1) answers without its list: read as "no comments", the next poll asked for the newest 50 and
    // said the five from before we came as new lines.
    let once = true;
    const tc = await fakeTwitCasting({ comments: before, bare: (q) => q === '?limit=1' && once && !(once = false) });
    const events = [];
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { twitcasting: fast(tc) }, log: silent });
    relay.sync([target('streamer_a')]);
    await waitFor(() => tc.asked.filter((a) => a.url === `/movies/${MOVIE}/comments?limit=1`).length === 2 && relay.status()[0].state === 'connected', { what: 'a new start after the bare answer' });
    tc.state.comments.push(comment('105', 'after we came', early));
    await waitFor(() => events.some((e) => e.event_type === 'openre.chat.message'), { what: 'the new line' });
    await waitFor(() => tc.asked.some((a) => a.url === `/movies/${MOVIE}/comments?slice_id=105&limit=50`), { what: 'a poll after it' });
    relay.stopAll();
    await relay.flush();
    assert.deepStrictEqual(events.filter((e) => e.event_type === 'openre.chat.message').map((e) => e.subject.id), ['twitcasting:105'], 'only the line after we came');
    assert.ok(events.some((e) => e.event_type === 'openre.chat.status' && e.payload.state === 'reconnecting'
        && e.payload.error === 'TwitCasting did not answer with the comments.'), 'said, and started again');
    await tc.close();

    // A backfill page (offset=50) answers without its list: read as an empty page, the cursor moved past 101–110, never
    // said. Now it is an error as a 5xx is: nothing past the cursor is said from that poll, and it is said.
    const tc2 = await fakeTwitCasting({ comments: [comment('100', 'before', early)] });
    const seen = [];
    const got = [];
    const on = { open() {}, line: (l) => seen.push(l.id), deleted() {}, closed: (w) => got.push(w), ended: (w) => got.push(w) };
    const opened = new Promise((r) => { on.open = r; });
    fast(tc2).connect('streamer_a', on);
    await opened;
    tc2.state.bare = (q) => q.startsWith('?offset=');
    for (let i = 101; i <= 160; i += 1) tc2.state.comments.push(comment(String(i), `line ${i}`, early));
    await waitFor(() => got.length === 1, { what: 'the poll failed' });
    assert.deepStrictEqual(got, ['TwitCasting did not answer with the comments.']);
    assert.deepStrictEqual(seen, [], 'no page said with a hole under it');
    await tc2.close();
});

t.run();
