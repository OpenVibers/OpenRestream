'use strict';
// Telegram groups read back (server/chat/telegram.js): getUpdates long polling as the place's own bot, one poller a bot
// for every place with that token, only the place's chat, text, captions and replies; what Telegram kept from before is
// not read; a bot in privacy mode, another program polling the bot (409) and a token Telegram no longer takes are said
// in plain words; the coordinator that holds the lease is the only one that polls, and the place shows what its reader
// says. A fake Bot API behind the request helper, never the real one.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { bootApi, request, userToken, suite, silent, waitFor, sleep, OWNER, ROOT } = require('./helpers');
const { load } = require('../server/config');
const { createChatRelay } = require('../server/chat/relay');
const { createChat, WRITES } = require('../server/chat');
const { createCoordinator } = require('../server/coordinator');
const { createTelegramDriver, OTHER_POLLER, WEBHOOK_SET } = require('../server/chat/telegram');
const { PRIVACY_ON, goneWords } = require('../server/chat/places');
const catalogue = require('../server/catalogue');

const t = suite('chat-telegram');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}
const BOT = '1234567:AAHfakeFAKEfakeFAKEfakeFAKEfake_tok9';
const BOT2 = '7654321:AAHnewNEWnewNEWnewNEWnewNEWnew_tokZ';
const U = (c) => c.repeat(26);
const ON = { OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_RELAY_OUT: 'on' };

/**
 * Telegram's Bot API as the request helper sees it. An idle getUpdates waits until an update is pushed, at most 100 ms
 * (the fake's own long poll); counts how many are out at once.
 */
function fakeBotApi() {
    const f = { got: [], updates: [], waiting: [], privacy: false, conflict: null, gone: false, n: 0, out: 0, mostOut: 0, tokens: new Set([BOT]) };
    const ok = (result) => ({ status: 200, json: { ok: true, result } });
    f.push = (...u) => { f.updates.push(...u); for (const w of f.waiting.splice(0)) w(); };
    f.request = async (url, { body }) => {
        f.got.push({ url, body });
        const [, token, method] = /\/bot([^/]+)\/(\w+)$/.exec(url);
        if (f.gone || !f.tokens.has(token)) return { status: 401, json: { ok: false, description: 'Unauthorized' } };
        if (method === 'getMe') return ok({ username: 'alex_bot', can_read_all_group_messages: !f.privacy });
        if (method === 'sendMessage') return ok({ message_id: ++f.n });
        if (method !== 'getUpdates') return { status: 404, json: { ok: false } };
        if (f.conflict) return { status: 409, json: { ok: false, description: f.conflict } };
        f.mostOut = Math.max(f.mostOut, ++f.out);
        try {
            if (!f.updates.some((u) => u.update_id >= body.offset)) await new Promise((r) => { f.waiting.push(r); setTimeout(r, 100); });
            return ok(f.updates.filter((u) => u.update_id >= body.offset));
        } finally { f.out--; }
    };
    return f;
}

const sec = () => Math.floor(Date.now() / 1000);
const msg = (id, chat, over = {}) => ({ message_id: id, date: sec(), chat, from: { id: 77, is_bot: false, first_name: 'Bo', last_name: 'Lee', username: 'bolee' }, text: `line ${id}`, ...over });

t('one poller a bot reads only each place\'s chat: text, captions and replies; privacy mode, 409 and a gone token in plain words', async () => {
    const fake = fakeBotApi();
    const A = { session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `chp_${U('3')}`, platform: 'telegram', room: '-1001' };
    const B = { ...A, destination_id: `chp_${U('4')}`, room: '@AlexChat' };
    const accounts = { [A.destination_id]: { token: BOT, place: A.destination_id, sealed: 'a' }, [B.destination_id]: { token: BOT, place: B.destination_id, sealed: 'b' } };
    const refused = [];
    const driver = createTelegramDriver({ request: fake.request, account: async (x) => accounts[x.destination_id] || null,
        refused: (a) => { refused.push(a.place); delete accounts[a.place]; } });
    const events = [];
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20' }), events: { enqueue: async (e) => { events.push(e); } }, drivers: { telegram: driver }, log: silent });
    relay.sync([A, B]);
    await waitFor(() => relay.status().every((s) => s.state === 'connected'), { what: 'both places read' });
    assert.deepStrictEqual(relay.status().map((s) => s.error), [null, null], 'privacy mode off: no warning');

    fake.push(
        { update_id: 10, message: msg(1, { id: -1001, type: 'supergroup' }, { date: sec() - 120, text: 'said before we polled' }) },
        { update_id: 11, message: msg(2, { id: -1001, type: 'supergroup' }, { text: 'hello from the group' }) },
        { update_id: 12, message: msg(5, { id: -1002, type: 'supergroup', username: 'alexchat' }, { text: undefined, caption: 'a picture', reply_to_message: { message_id: 2 } }) },
        { update_id: 13, message: msg(3, { id: -1009, type: 'group' }, { text: 'another group the bot is in' }) },
        { update_id: 14, message: msg(4, { id: -1001, type: 'supergroup' }, { text: undefined, sticker: { file_id: 'x' } }) },
        { update_id: 15, edited_message: msg(2, { id: -1001, type: 'supergroup' }, { text: 'edited' }) },
    );
    await waitFor(() => fake.got.some((g) => g.url.endsWith('/getUpdates') && g.body.offset === 16), { what: 'the updates confirmed' });
    await relay.flush();
    const lines = events.filter((e) => e.event_type === 'openre.chat.message');
    assert.deepStrictEqual(lines.map((e) => [e.payload.destination_id, e.payload.id, e.payload.text, e.payload.reply_to, e.payload.writer.name, e.payload.writer.login]), [
        [A.destination_id, '-1001:2', 'hello from the group', null, 'Bo Lee', 'bolee'],
        [B.destination_id, '-1002:5', 'a picture', '-1002:2', 'Bo Lee', 'bolee'],
    ], 'only each place\'s chat (its id or its @name), text or a caption; nothing from before, no sticker, no edit');
    for (const e of events) assert.ok(schemaOf[e.event_type](e.payload), `${e.event_type}: ${JSON.stringify(schemaOf[e.event_type].errors)}`);
    assert.strictEqual(fake.mostOut, 1, 'one getUpdates at a time for the bot');
    const polls = fake.got.filter((g) => g.url.endsWith('/getUpdates')).map((g) => g.body);
    assert.deepStrictEqual(polls[0], { offset: 0, limit: 100, timeout: 0, allowed_updates: ['message', 'channel_post'] }, 'the first answers at once');
    assert.strictEqual(polls[1].timeout, 50, 'then long polling');
    assert.ok(fake.got.every((g) => g.url.startsWith(`https://api.telegram.org/bot${BOT}/`)));

    // Another program polls the bot: each place says so, and reads again once it stops.
    fake.conflict = 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running';
    await waitFor(() => relay.status().every((s) => s.error === OTHER_POLLER), { what: 'the conflict said' });
    assert.match(OTHER_POLLER, /^Another program is reading this bot's messages/);
    fake.conflict = "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first";
    await waitFor(() => relay.status().every((s) => s.error === WEBHOOK_SET), { what: 'the webhook said' });
    fake.conflict = null;
    fake.privacy = true;
    await waitFor(() => relay.status().every((s) => s.state === 'connected' && s.error === PRIVACY_ON), { what: 'read again, privacy mode said' });

    // A token Telegram no longer takes: the places say connect again, and nothing more is asked with it.
    fake.gone = true;
    await waitFor(() => refused.length === 2 && relay.status().every((s) => s.error === goneWords('telegram')), { what: 'connect again' });
    assert.deepStrictEqual(refused.sort(), [A.destination_id, B.destination_id].sort());
    assert.ok(!JSON.stringify(events).includes(BOT.split(':')[1]) && !JSON.stringify(relay.status()).includes(BOT.split(':')[1]), 'the token is in no event or status');
    relay.stopAll();
    await waitFor(() => driver.pollers() === 0, { what: 'the poller ends' });
});

t('the coordinator with the lease reads a Telegram place of a live stream; the catalogue writes there; the place shows its reader', async () => {
    assert.deepStrictEqual(['chat_read', 'chat_write', 'log'].map((a) => catalogue.can('telegram', a)), [true, true, true]);
    assert.ok(!WRITES.includes('telegram'), 'written as a chat place, never as a destination\'s chat');
    const fake = fakeBotApi();
    const api = await bootApi({ env: ON, chatPlaceRequest: fake.request });
    const { rt } = api;
    const chat = createChat({ rt, request: fake.request, log: silent });
    const coordinator = createCoordinator({ rt, media: null, chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    const place = await rt.store.chatPlaces.add(definition.id, { platform: 'telegram', secret: BOT, room: '-1001', on: true });
    assert.deepStrictEqual([place.writes, place.message], [true, null]);
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');

    // Another coordinator without the lease polls nothing.
    await coordinator.tick();
    const other = createChat({ rt, request: fake.request, log: silent });
    assert.deepStrictEqual((await createCoordinator({ rt, media: null, chat: other, log: silent, holder: 'coordinator:other' }).tick()).skipped, 'lease held by another coordinator');
    assert.deepStrictEqual(other.status(), []);

    await waitFor(() => chat.status()[0] && chat.status()[0].state === 'connected', { what: 'the place read' });
    assert.deepStrictEqual(chat.status().map((s) => [s.destination_id, s.platform, s.room]), [[place.id, 'telegram', '-1001']]);
    fake.push({ update_id: 1, message: msg(9, { id: -1001, type: 'supergroup' }, { text: 'hi from Telegram' }) });
    await waitFor(() => chat.status()[0].lines_this_minute === 1, { what: 'the line read' });

    // Written there too, never what came from Telegram.
    const line = (id, bornOn) => ({ id, stream_id: definition.id, born_on: bornOn, text: 'hello', writer: { id: '7', name: 'bo' }, may_go_out: true });
    assert.strictEqual(chat.out.offer(line('telegram:-1001:9', 'telegram')), 0, 'never back where it was born');
    assert.strictEqual(chat.out.offer(line('twitch:1', 'twitch')), 1);
    await chat.out.flush();
    assert.deepStrictEqual(fake.got.filter((g) => g.url.endsWith('/sendMessage')).map((g) => [g.body.chat_id, g.body.text]), [['-1001', 'bo (Twitch): hello']]);

    // 409 on the place, in plain words, as the coordinator last saw it.
    fake.conflict = 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running';
    await waitFor(() => chat.status()[0].error === OTHER_POLLER, { what: 'the conflict' });
    await coordinator.tick();
    const list = await request(api.base, 'GET', `/api/v1/streams/${definition.id}/chat-places`, { token: userToken() });
    assert.deepStrictEqual(list.body.places[0].read, { state: 'reconnecting', error: OTHER_POLLER });
    assert.ok(!list.text.includes(BOT));
    chat.stopAll();
    chat.out.stopAll();
    await chat.flush();
    await api.close();
});

t('a new bot token pasted on a place being read is read with at once; the stream page shows each place and its read line', async () => {
    const fake = fakeBotApi();
    fake.tokens.add(BOT2);
    // A reconnect would come only after a minute: the new token must not wait for one.
    const api = await bootApi({ env: { ...ON, OPENRE_CHAT_RECONNECT_BASE_MS: '60000' }, chatPlaceRequest: fake.request });
    const { rt } = api;
    const chat = createChat({ rt, request: fake.request, log: silent });
    const coordinator = createCoordinator({ rt, media: null, chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    const place = await rt.store.chatPlaces.add(definition.id, { platform: 'telegram', name: 'Group', secret: BOT, room: '-1001', on: true });
    const hook = await rt.store.chatPlaces.add(definition.id, { platform: 'discord', name: 'Lounge', secret: 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_wxyz' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    await coordinator.tick();
    await waitFor(() => chat.status()[0] && chat.status()[0].state === 'connected', { what: 'read as the first bot' });
    const asked = (token, method) => fake.got.filter((g) => g.url === `https://api.telegram.org/bot${token}/${method}`).length;
    assert.strictEqual(asked(BOT2, 'getMe'), 0);

    // The streamer pastes another bot (its privacy mode on): the next tick reads with it, not the next reconnect.
    fake.privacy = true;
    await rt.store.chatPlaces.change(place.id, { secret: BOT2 });
    await coordinator.tick();
    await waitFor(() => chat.status()[0] && chat.status()[0].state === 'connected' && chat.status()[0].error === PRIVACY_ON, { what: 'read as the new bot' });
    assert.strictEqual(asked(BOT2, 'getMe'), 1);
    fake.push({ update_id: 1, message: msg(9, { id: -1001, type: 'supergroup' }, { text: 'hi to the new bot' }) });
    await waitFor(() => chat.status()[0].lines_this_minute === 1, { what: 'the new bot\'s line' });
    // The first bot's poller ends once the answer it waited for comes (the fake's long poll is at most 100 ms).
    const before = asked(BOT, 'getUpdates');
    await sleep(300);
    assert.strictEqual(asked(BOT, 'getUpdates'), before, 'the first bot is no longer polled');
    assert.ok(!JSON.stringify(chat.status()).includes(BOT2.split(':')[1]), 'the token is in no status');

    // The stream page: each place with its read line, never the token.
    await coordinator.tick();
    const page = await request(api.base, 'GET', `/streams/${definition.id}`, { cookie: `ov_token=${userToken()}` });
    const card = /<div class="card ore-chat">[\s\S]*?<h3>Chat places<\/h3>([\s\S]*)/.exec(page.text);
    assert.ok(card, 'the places in the Chat card');
    const part = card[1].split('<div class="card">')[0];
    const [tg, dc] = part.split('<div class="ore-chat-one">').slice(1);
    assert.match(tg, /<strong>Group<\/strong> <span class="muted">Telegram<\/span> <span class="pill ok">Connected<\/span> <span class="muted">1 lines a minute<\/span>/);
    assert.match(tg, /Bot token …tokZ · chat -1001\./);
    assert.ok(tg.includes(`<p role="status">${PRIVACY_ON.replace(/'/g, '&#39;')}</p>`), 'the read line: privacy mode and what to press in BotFather');
    assert.match(dc, /<strong>Lounge<\/strong> <span class="muted">Discord<\/span> <span class="pill pending">Off<\/span>/);
    assert.match(dc, /Webhook …wxyz\./);
    assert.ok(!page.text.includes(BOT2) && !page.text.includes(BOT2.split(':')[1]) && !page.text.includes('abcdefghijklmnop'), 'no secret on the page');
    assert.doesNotMatch(part, /style=|#[0-9a-f]{3}\b/i, 'theme tokens only');

    // 409 on the new bot: its read line says another program reads it.
    fake.conflict = 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running';
    await waitFor(() => chat.status()[0].error === OTHER_POLLER, { what: 'the conflict' });
    await coordinator.tick();
    const again = await request(api.base, 'GET', `/streams/${definition.id}`, { cookie: `ov_token=${userToken()}` });
    assert.match(again.text, /<span class="pill error">Reconnecting<\/span>[\s\S]*<p role="status">Another program is reading this bot/);
    chat.stopAll();
    chat.out.stopAll();
    await chat.flush();
    await api.close();
});

t.run();
