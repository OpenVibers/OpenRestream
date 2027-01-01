'use strict';
// Kick chat (server/chat/kick.js): read over a fake Pusher server on loopback and a fake kick.com (never the real Kick).
// Lines with emotes, badges and replies, deletions, bans and clears, viewer counts, the Pusher key kept six hours and
// forgotten on a 4001, the chatroom kept when Kick's API is walled off, reconnects, and our own copies known as echoes.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { manualClock, suite, silent, waitFor, ROOT } = require('./helpers');
const { load } = require('../server/config');
const { createChatRelay } = require('../server/chat/relay');
const { createRelayOut } = require('../server/chat/relay-out');
const { driversFor } = require('../server/chat');
const { createKickDriver, parseEmotes, lineOf, KICK_PUSHER_FALLBACK } = require('../server/chat/kick');

const t = suite('chat-kick');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}
const U = (c) => c.repeat(26);
const TARGET = { session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'kick', room: 'alexlive' };
const KEY = 'a'.repeat(20); // a Pusher key as Kick hands it out: 16 to 40 hex digits

/** A Pusher server on loopback: says hello, confirms subscriptions when asked (unless quiet), records what it got. */
async function fakePusher({ confirm = true } = {}) {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const conns = [];
    wss.on('connection', (ws, req) => {
        const c = { ws, url: req.url, got: [], send: (event, data, channel) => ws.send(JSON.stringify({ event, channel, data: JSON.stringify(data) })) };
        conns.push(c);
        ws.on('message', (d) => {
            const m = JSON.parse(d.toString());
            c.got.push(m);
            if (m.event === 'pusher:subscribe' && confirm) c.send('pusher_internal:subscription_succeeded', {}, m.data.channel);
        });
        c.send('pusher:connection_established', { socket_id: '1.2', activity_timeout: 120 });
    });
    await new Promise((r) => wss.on('listening', r));
    const port = wss.address().port;
    return { conns, wsUrl: (k) => `ws://127.0.0.1:${port}/app/${k.key}?cluster=${k.cluster}`,
        close: () => new Promise((r) => { for (const c of conns) c.ws.terminate(); wss.close(r); }) };
}

/** kick.com and web.kick.com as fakes: anything else is refused, so no test reaches a real server. */
function fakeKick({ channel = 200, realtime = 200 } = {}) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push(url);
        if (url === 'https://kick.test/api/v2/channels/alexlive') {
            return channel === 200 ? Response.json({ id: 7, slug: 'alexlive', chatroom: { id: 99 } }) : new Response('walled', { status: channel });
        }
        if (url.startsWith('https://web.kick.test/api/v1/realtime/')) {
            assert.deepStrictEqual(JSON.parse(init.body).capabilities, { accepted_providers: [{ provider: 'pusher' }] });
            if (realtime !== 200) return new Response('no', { status: realtime });
            return Response.json({ data: { connections: [{ provider: 'other', credentials: {} }, { provider: 'pusher', credentials: { app_key: KEY, cluster: 'eu1' } }] } });
        }
        throw new Error(`the test reached ${url}`);
    };
    return { calls, fetchImpl, set: (o) => { channel = o.channel ?? channel; realtime = o.realtime ?? realtime; } };
}

function relayWith(driver, { out = null } = {}) {
    const events = [];
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { kick: driver }, out, log: silent });
    const of = async (type) => { await relay.flush(); return events.filter((e) => e.event_type === type); };
    return { relay, events, of };
}

const message = (id, content, sender = {}, extra = {}) => ({ id, chatroom_id: 99, content, type: 'message', created_at: '2027-01-01T10:00:00Z',
    sender: { id: 555, username: 'Some_One', slug: 'some_one', identity: { color: '#75FD46', badges: [{ type: 'subscriber', text: 'Subscriber', count: 3 }] }, ...sender }, ...extra });

t('Kick lines: emotes become their names with places in code points, badges, replies, the owner by badge or by slug', () => {
    assert.deepStrictEqual(parseEmotes('🎉 [emote:37226:KEKW] hi [emote:1:Pog]'),
        { text: '🎉 KEKW hi Pog', emotes: [{ id: '37226', name: 'KEKW', start: 2, end: 5 }, { id: '1', name: 'Pog', start: 10, end: 12 }] });
    const l = lineOf(message('m-1', 'hello', {}, { type: 'reply', metadata: { original_message: { id: 'm-0' } } }), 'alexlive');
    assert.deepStrictEqual(l.writer, { id: '555', login: 'some_one', name: 'Some_One', color: '#75FD46', picture: null, badges: [{ id: 'subscriber', version: '3' }], owner: false });
    assert.strictEqual(l.reply_to, 'm-0');
    assert.strictEqual(l.born_at, Date.parse('2027-01-01T10:00:00Z'));
    assert.strictEqual(lineOf(message('m-2', 'x', { slug: 'AlexLive', identity: {} }), 'alexlive').writer.owner, true, 'the channel\'s own slug');
    assert.strictEqual(lineOf(message('m-3', 'x', { identity: { badges: [{ type: 'broadcaster' }] } }), 'alexlive').writer.owner, true);
});

t('a Kick chat is read through Pusher: lines, deletions, bans, clears and status as events, viewer counts in the status', async () => {
    const pusher = await fakePusher();
    const kick = fakeKick();
    const { relay, of } = relayWith(createKickDriver({ fetchImpl: kick.fetchImpl, urls: { site: 'https://kick.test', web: 'https://web.kick.test' }, wsUrl: pusher.wsUrl, log: silent }));
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    const c = pusher.conns[0];
    assert.ok(c.url.startsWith(`/app/${KEY}?cluster=eu1`), 'the key and cluster Kick named');
    assert.deepStrictEqual(c.got.filter((m) => m.event === 'pusher:subscribe').map((m) => m.data.channel), ['chatrooms.99.v2', 'channel.7']);
    c.send('App\\Events\\ChatMessageEvent', message('m-1', 'hi [emote:5:Pog]'), 'chatrooms.99.v2');
    c.send('App\\Events\\MessageDeletedEvent', { id: 'd-1', message: { id: 'm-1' } }, 'chatrooms.99.v2');
    c.send('App\\Events\\UserBannedEvent', { id: 'b-1', user: { id: 555, username: 'Some_One', slug: 'some_one' } }, 'chatrooms.99.v2');
    c.send('App\\Events\\ChatroomClearEvent', { id: 'c-1' }, 'chatrooms.99.v2');
    c.send('App\\Events\\LivestreamUpdated', { livestream: { viewer_count: 42 } }, 'channel.7');
    c.send('pusher:ping', {});
    await waitFor(() => relay.status()[0].viewers, { what: 'a viewer count' });
    await waitFor(() => c.got.some((m) => m.event === 'pusher:pong'), { what: 'a pong' });
    const [line] = await of('openre.chat.message');
    assert.ok(schemaOf['openre.chat.message'](line.payload), JSON.stringify(schemaOf['openre.chat.message'].errors));
    assert.deepStrictEqual(line.subject, { type: 'chat_line', id: 'kick:m-1' });
    assert.strictEqual(line.payload.text, 'hi Pog');
    assert.deepStrictEqual(line.payload.emotes, [{ id: '5', name: 'Pog', start: 3, end: 5 }]);
    const deleted = (await of('openre.chat.deleted')).map((e) => e.payload);
    for (const d of deleted) assert.ok(schemaOf['openre.chat.deleted'](d), JSON.stringify(schemaOf['openre.chat.deleted'].errors));
    assert.deepStrictEqual(deleted.map((d) => [d.ids, d.writer, d.all]), [[['m-1'], null, false], [[], { id: '555', login: 'some_one' }, false], [[], null, true]]);
    assert.deepStrictEqual({ count: relay.status()[0].viewers.count, live: relay.status()[0].viewers.live }, { count: 42, live: true });
    c.send('App\\Events\\StopStreamBroadcast', {}, 'channel.7');
    await waitFor(() => relay.status()[0].viewers.live === false, { what: 'stream stopped' });
    assert.strictEqual(relay.status()[0].viewers.count, 0);

    c.ws.terminate(); // Kick drops us: the relay says why and reads again, with the chatroom and key it already has
    await waitFor(() => pusher.conns.length === 2 && relay.status()[0].state === 'connected', { what: 'connected again' });
    assert.strictEqual(relay.status()[0].last_error.text, 'Kick chat closed the connection.');
    assert.strictEqual(relay.status()[0].viewers, null, 'a count from before the drop is not served');
    assert.strictEqual(kick.calls.filter((u) => u.includes('/realtime/')).length, 1, 'the key is kept');
    for (const s of await of('openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](s.payload));
    relay.stopAll();
    await pusher.close();
});

t('the key: kept six hours, asked again after, forgotten on a 4001; the last known key when Kick does not answer', async () => {
    const pusher = await fakePusher();
    const kick = fakeKick();
    const clock = manualClock();
    const driver = createKickDriver({ fetchImpl: kick.fetchImpl, urls: { site: 'https://kick.test', web: 'https://web.kick.test' }, wsUrl: pusher.wsUrl, clock, log: silent });
    const keys = () => pusher.conns.map((c) => c.url.split('/')[2].split('?')[0]);
    const once = async (n) => {
        const closed = [];
        const h = driver.connect('alexlive', { open() {}, line() {}, deleted() {}, closed: (why) => closed.push(why) });
        await waitFor(() => pusher.conns.length === n, { what: `connection ${n}` });
        return { h, closed };
    };
    (await once(1)).h.close();
    clock.advance(5 * 3600 * 1000);
    (await once(2)).h.close();
    assert.strictEqual(kick.calls.filter((u) => u.includes('/realtime/')).length, 1, 'five hours on, the same key');
    clock.advance(3600 * 1000 + 1);
    kick.set({ realtime: 503 });
    const third = await once(3);
    assert.deepStrictEqual(keys(), [KEY, KEY, KEY], 'Kick did not answer: the last key seen working');
    pusher.conns[2].send('pusher:error', { code: 4001, message: 'App key not in this cluster' });
    await waitFor(() => third.closed.length === 1, { what: 'closed on 4001' });
    assert.strictEqual(third.closed[0], 'Kick chat refused the connection (4001).');
    (await once(4)).h.close();
    assert.strictEqual(keys()[3], KICK_PUSHER_FALLBACK.key, 'after a 4001 and no answer: the built-in key, not the refused one');
    await pusher.close();
});

t('the chatroom: kept when Kick\'s API is walled off; never found says so in plain words and the relay tries again', async () => {
    const pusher = await fakePusher();
    const kick = fakeKick();
    const opts = { fetchImpl: kick.fetchImpl, urls: { site: 'https://kick.test', web: 'https://web.kick.test' }, wsUrl: pusher.wsUrl, log: silent };
    const driver = createKickDriver(opts);
    const on = { open() {}, line() {}, deleted() {}, closed() {} };
    const first = driver.connect('alexlive', on);
    await waitFor(() => pusher.conns.length === 1, { what: 'first' });
    first.close();
    kick.set({ channel: 403 });
    const h = driver.connect('AlexLive', on);
    await waitFor(() => pusher.conns.length === 2, { what: 'second, from the kept room' });
    await waitFor(() => pusher.conns[1].got.some((m) => m.data && m.data.channel === 'chatrooms.99.v2'), { what: 'subscribed' });
    h.close();

    const { relay } = relayWith(createKickDriver(opts));
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].last_error, { what: 'an error' });
    assert.strictEqual(relay.status()[0].last_error.text, 'Kick did not tell us the chat room of this channel (it answered 403).');
    kick.set({ channel: 200 });
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected once Kick answers' });
    relay.stopAll();
    await pusher.close();
});

t('a Pusher server that never confirms the room is given up in plain words', async () => {
    const pusher = await fakePusher({ confirm: false });
    const kick = fakeKick();
    const closed = [];
    createKickDriver({ fetchImpl: kick.fetchImpl, urls: { site: 'https://kick.test', web: 'https://web.kick.test' }, wsUrl: pusher.wsUrl, answerMs: 50, log: silent })
        .connect('alexlive', { open() { throw new Error('not joined'); }, line() {}, deleted() {}, closed: (w) => closed.push(w) });
    await waitFor(() => closed.length, { what: 'given up' });
    assert.deepStrictEqual(closed, ['Kick chat did not answer in time.']);
    await pusher.close();
});

t('one reader for the relay and its echoes: our copy written to Kick comes back marked, somebody else\'s same words do not', async () => {
    const pusher = await fakePusher();
    const kick = fakeKick();
    const writer = { max: 500, links: false, limits: () => ({ lines: 15, perMs: 30000 }), got: [], write: async (target, text) => { writer.got.push(text); return { id: 'kick-our-1' }; }, remove: async () => true };
    const out = createRelayOut({ writers: { kick: writer }, accounts: { forDestination: async () => ({ token: 'tok', user_id: '900', login: 'alexlive', broadcaster_id: '7' }) }, log: silent });
    out.sync([TARGET]);
    const { relay, of } = relayWith(createKickDriver({ fetchImpl: kick.fetchImpl, urls: { site: 'https://kick.test', web: 'https://web.kick.test' }, wsUrl: pusher.wsUrl, log: silent }), { out });
    relay.sync([TARGET]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    out.offer({ id: 'openvibe:1', stream_id: TARGET.stream_id, born_on: 'openvibe', text: 'hello', writer: { id: 'usr_a', name: 'alex' }, may_go_out: true });
    await out.flush();
    assert.deepStrictEqual(writer.got, ['alex (OpenVibe): hello']);
    const c = pusher.conns[0];
    c.send('App\\Events\\ChatMessageEvent', message('kick-our-1', 'alex (OpenVibe): hello', { id: 900, username: 'AlexLive', slug: 'alexlive' }), 'chatrooms.99.v2');
    c.send('App\\Events\\ChatMessageEvent', message('m-9', 'alex (OpenVibe): hello'), 'chatrooms.99.v2');
    await waitFor(async () => (await of('openre.chat.message')).length === 2, { what: 'two lines' });
    assert.deepStrictEqual((await of('openre.chat.message')).map((e) => [e.payload.id, e.payload.echo]), [['kick-our-1', true], ['m-9', false]]);
    relay.stopAll();
    out.stopAll();
    await pusher.close();
});

t('Kick and YouTube are read only when OPENRE_CHAT_PLATFORMS names them; RobotStreamer never gets a driver', () => {
    assert.deepStrictEqual(load({}).chat.platforms, ['twitch']);
    assert.deepStrictEqual(Object.keys(driversFor(load({}).chat.platforms, silent)), ['twitch']);
    assert.deepStrictEqual(Object.keys(driversFor(load({ OPENRE_CHAT_PLATFORMS: 'Kick, youtube, robotstreamer' }).chat.platforms, silent)), ['kick', 'youtube']);
});

t.run();
