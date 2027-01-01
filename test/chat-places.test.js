'use strict';
// Chat places (server/chat/places.js, server/api/chat-places.js): a Discord channel and a Telegram group belong to a
// stream, their webhook or bot token sealed and never shown; the test sends one line and says what the platform said;
// the coordinator writes the one chat into a Discord place that is on, as the person, beside the destinations; a
// webhook Discord no longer takes says "connect again" on the place. Fakes of Discord and Telegram behind the request
// helper, never the real ones.
const assert = require('assert');
const { bootApi, runtime, request, userToken, serviceToken, manualClock, suite, silent, tmpDir, OWNER, OTHER } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { createChat } = require('../server/chat');
const { connectLine } = require('../server/chat/relay-out');
const { HELLO, egressFetch } = require('../server/chat/places');
const { createWriters } = require('../server/chat/writers');

const t = suite('chat-places');
const ON = { OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_RELAY_OUT: 'on' };
const HOOK = 'https://discord.com/api/webhooks/123456789012/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc';
const BOT = '1234567:AAHfakeFAKEfakeFAKEfakeFAKEfake_tok9';

/** Discord's webhook and Telegram's Bot API as the request helper sees them; records every call. */
function fakePlatforms() {
    const f = { got: [], hookGone: false, privacy: false, n: 0 };
    f.request = async (url, { method, body }) => {
        f.got.push({ url, method, body });
        if (url.startsWith(`${HOOK}?`) || url.startsWith(`${HOOK}/`)) {
            if (f.hookGone) return { status: 404, json: { message: 'Unknown Webhook', code: 10015 } };
            return { status: 200, json: { id: String(900000 + ++f.n) } };
        }
        if (url === `https://api.telegram.org/bot${BOT}/getMe`) return { status: 200, json: { ok: true, result: { username: 'alex_bot', can_read_all_group_messages: !f.privacy } } };
        if (url === `https://api.telegram.org/bot${BOT}/sendMessage`) return { status: 200, json: { ok: true, result: { message_id: ++f.n } } };
        return { status: 401, json: { ok: false, description: 'Unauthorized' } };
    };
    return f;
}

t('off with one chat everywhere; a place keeps its secret sealed, shows a hint only, at most 5 a stream, and only for its owner', async () => {
    const off = await bootApi();
    const d0 = (await off.rt.store.definitions.create({ owner_subject: OWNER })).definition;
    assert.strictEqual((await request(off.base, 'GET', `/api/v1/streams/${d0.id}/chat-places`, { token: userToken() })).body.code, 'openre.chat_places_off');
    await off.close();

    const api = await bootApi({ env: ON, chatPlaceRequest: fakePlatforms().request });
    const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    const me = { token: userToken() };
    const add = (body, as = me) => request(api.base, 'POST', `/api/v1/streams/${d.id}/chat-places`, { ...as, body });
    const r = await add({ platform: 'discord', name: 'My server', secret: HOOK });
    assert.strictEqual(r.status, 201);
    const place = r.body.place;
    assert.deepStrictEqual([place.platform, place.name, place.on, place.room, place.has_secret, place.hint, place.state, place.writes], ['discord', 'My server', false, null, true, '-abc', 'ready', true]);
    assert.ok(!r.text.includes('AbCdEf'), 'the webhook is never in an answer');
    const row = await api.rt.store.chatPlaces.row(place.id);
    assert.ok(row.secret_enc && !row.secret_enc.includes('AbCdEf'), 'sealed in the row');
    assert.strictEqual((await api.rt.store.chatPlaces.accountOf(place.id)).webhook, HOOK);

    // A wrong secret is refused without being said back; Telegram needs its chat; a place keeps its platform.
    const wrong = await add({ platform: 'discord', secret: 'https://example.com/api/webhooks/1/secret-words-here-xyz' });
    assert.deepStrictEqual([wrong.status, wrong.text.includes('secret-words')], [400, false]);
    assert.match((await add({ platform: 'telegram', secret: BOT })).body.detail, /chat id/);
    const tg = await add({ platform: 'telegram', secret: BOT, room: '@alexchat', on: true });
    assert.deepStrictEqual([tg.status, tg.body.place.hint, tg.body.place.writes, tg.text.includes(BOT.slice(0, 20))], [201, 'tok9', false, false]);
    assert.match(tg.body.place.message, /does not write in Telegram chats yet/);
    const moved = await request(api.base, 'PATCH', `/api/v1/chat-places/${place.id}`, { ...me, body: { platform: 'telegram' } });
    assert.strictEqual(moved.status, 400);

    // Changed without its secret: the secret stays.
    const changed = await request(api.base, 'PATCH', `/api/v1/chat-places/${place.id}`, { ...me, body: { on: true, name: 'Lounge' } });
    assert.deepStrictEqual([changed.body.place.on, changed.body.place.name, changed.body.place.hint], [true, 'Lounge', '-abc']);
    assert.strictEqual((await api.rt.store.chatPlaces.accountOf(place.id)).webhook, HOOK);

    for (let i = 0; i < 3; i++) assert.strictEqual((await add({ platform: 'discord', secret: HOOK })).status, 201);
    const sixth = await add({ platform: 'discord', secret: HOOK });
    assert.deepStrictEqual([sixth.status, sixth.body.code], [409, 'openre.too_many_chat_places']);

    // Somebody else, or a service acting for somebody else, sees none of it; a service acting for the owner does.
    const other = { token: userToken({ subjectId: OTHER }) };
    assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${d.id}/chat-places`, other)).status, 404);
    assert.strictEqual((await request(api.base, 'PATCH', `/api/v1/chat-places/${place.id}`, { ...other, body: { on: false } })).status, 404);
    const live = serviceToken('live', ['openre.output.read', 'openre.output.write']);
    assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${d.id}/chat-places`, { token: live, headers: { 'X-OV-Subject': OTHER } })).status, 404);
    const list = await request(api.base, 'GET', `/api/v1/streams/${d.id}/chat-places`, { token: live, headers: { 'X-OV-Subject': OWNER } });
    assert.strictEqual(list.body.places.length, 5);
    assert.ok(!list.text.includes('AbCdEf') && !list.text.includes(BOT));
    assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${d.id}/chat-places`, { token: serviceToken('live', ['openre.stream.read']) })).status, 403);

    assert.strictEqual((await request(api.base, 'DELETE', `/api/v1/chat-places/${tg.body.place.id}`, me)).status, 204);
    assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${d.id}/chat-places`, me)).body.places.length, 4);
    await api.close();
});

t('the test sends one line and says what Discord or Telegram said; a bot in privacy mode is told what to press', async () => {
    const fake = fakePlatforms();
    const api = await bootApi({ env: ON, chatPlaceRequest: fake.request });
    const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    const me = { token: userToken() };
    const add = async (body) => (await request(api.base, 'POST', `/api/v1/streams/${d.id}/chat-places`, { ...me, body })).body.place;
    const test = async (p) => (await request(api.base, 'POST', `/api/v1/chat-places/${p.id}/test`, me)).body;

    const hook = await add({ platform: 'discord', secret: HOOK });
    const ok = await test(hook);
    assert.deepStrictEqual([ok.ok, ok.said], [true, 'Discord posted the line in the channel.']);
    assert.deepStrictEqual(fake.got[0], { url: `${HOOK}?wait=true`, method: 'POST', body: { content: HELLO, allowed_mentions: { parse: [] }, flags: 4, username: 'OpenVibe' } });

    fake.hookGone = true;
    const gone = await test(hook);
    assert.strictEqual(gone.ok, false);
    assert.match(gone.said, /no longer works/);
    assert.strictEqual(gone.place.state, 'connect_again');
    assert.match(gone.place.message, /paste it on the chat place/);
    fake.hookGone = false;
    const back = await test(hook);
    assert.deepStrictEqual([back.ok, back.place.state], [true, 'ready'], 'a test that works again is ready again');
    // An answer about the secret before never marks one pasted meanwhile.
    const before = await api.rt.store.chatPlaces.row(hook.id);
    await api.rt.store.chatPlaces.change(hook.id, { secret: HOOK });
    await api.rt.store.chatPlaces.gone(hook.id, true, before.secret_enc);
    assert.strictEqual((await api.rt.store.chatPlaces.get(hook.id)).state, 'ready');

    const bot = await add({ platform: 'telegram', secret: BOT, room: '-1001234567890' });
    fake.privacy = true;
    const shy = await test(bot);
    assert.deepStrictEqual([shy.ok, shy.reads], [true, false]);
    assert.match(shy.said, /^Telegram posted the line as @alex_bot\. The bot's privacy mode is on, so in a group it sees only commands/);
    assert.match(shy.said, /@BotFather, send \/mybots, pick the bot, press Bot Settings, then Group Privacy, then Turn off/);
    const sent = fake.got.find((g) => g.url.endsWith('/sendMessage'));
    assert.deepStrictEqual(sent.body, { chat_id: '-1001234567890', text: HELLO, disable_notification: true, link_preview_options: { is_disabled: true } });
    fake.privacy = false;
    const all = await test(bot);
    assert.deepStrictEqual([all.said, all.reads], ['Telegram posted the line as @alex_bot.', true]);

    const wrongBot = await api.rt.store.chatPlaces.add(d.id, { platform: 'telegram', secret: '7654321:AAHnotTheRightBotTokenAtAllxxxxxxxxx', room: '@alexchat' });
    const refused = await test(wrongBot);
    assert.deepStrictEqual([refused.ok, refused.place.state], [false, 'connect_again']);
    assert.match(refused.said, /^Telegram does not know this bot any more\. Make a new token with @BotFather/);
    assert.ok(!JSON.stringify(refused).includes('AAHnotTheRight'));
    await api.close();
});

t('Discord and Telegram are reached only through the egress rule: a private address is never asked', async () => {
    const w = createWriters({ fetchImpl: egressFetch(), urls: { telegram: 'https://127.0.0.1' } });
    await assert.rejects(w.telegram.write({ room: '@alexchat' }, HELLO, { token: BOT }), (err) => err.message === 'Could not reach Telegram (no connection).' && !err.message.includes(BOT));
});

t('the coordinator writes the one chat into a Discord place that is on, as the person; a gone webhook says connect again', async () => {
    const clock = manualClock();
    const fake = fakePlatforms();
    const rt = await runtime({ clock, dir: tmpDir(), env: ON });
    const warned = [];
    const log = { ...silent, warn: (m) => warned.push(String(m)) };
    const chat = createChat({ rt, drivers: {}, request: fake.request, log });
    const coordinator = createCoordinator({ rt, media: null, chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    const place = await rt.store.chatPlaces.add(definition.id, { platform: 'discord', secret: HOOK, on: true });
    const off = await rt.store.chatPlaces.add(definition.id, { platform: 'discord', secret: HOOK.replace('123456789012', '123456789013') });
    const tg = await rt.store.chatPlaces.add(definition.id, { platform: 'telegram', secret: BOT, room: '@alexchat', on: true });
    await coordinator.tick();
    assert.deepStrictEqual(chat.out.status(), [], 'nothing before the stream is live');

    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    await coordinator.tick();
    // Off, or Telegram (not written until OpenVibe reads it too): not a target.
    assert.deepStrictEqual(chat.out.status().map((s) => s.destination_id), [place.id]);
    assert.ok(off.id && tg.id);

    const line = (id, over = {}) => ({ id, stream_id: definition.id, born_on: 'twitch', text: 'hello **there** @everyone', writer: { id: '7', name: 'bo', picture: 'https://cdn.example/bo.png' }, may_go_out: true, ...over });
    assert.strictEqual(chat.out.offer(line('twitch:1')), 1);
    assert.strictEqual(chat.out.offer(line('discord:1', { born_on: 'discord' })), 0, 'never back where it was born');
    await chat.out.flush();
    assert.deepStrictEqual(fake.got.map((g) => [g.url, g.body]), [[`${HOOK}?wait=true`, {
        content: 'hello \\*\\*there\\*\\* @everyone', allowed_mentions: { parse: [] }, flags: 4, username: 'bo · Twitch', avatar_url: 'https://cdn.example/bo.png',
    }]]);
    assert.strictEqual(chat.out.status()[0].written, 1);
    // Deleted on OpenVibe: our copy is deleted in Discord too.
    chat.out.deleted(['twitch:1']);
    await chat.out.flush();
    assert.deepStrictEqual([fake.got[1].url, fake.got[1].method], [`${HOOK}/messages/900001`, 'DELETE']);

    fake.hookGone = true;
    chat.out.offer(line('twitch:2'));
    await chat.out.flush();
    let s = chat.out.status()[0];
    assert.deepStrictEqual([s.state, s.dropped], ['error', 1]);
    assert.match(s.error, /Discord webhook no longer works/);
    assert.strictEqual((await rt.store.chatPlaces.get(place.id)).state, 'connect_again');
    const before = fake.got.length;
    chat.out.offer(line('twitch:3'));
    await chat.out.flush();
    s = chat.out.status()[0];
    assert.strictEqual(fake.got.length, before, 'nothing more is sent with a webhook Discord no longer takes');
    assert.deepStrictEqual([s.connect, s.error], ['place_gone', 'The Discord webhook no longer works (deleted or reset in Discord). Make a new one and paste it on the chat place.']);
    assert.strictEqual(connectLine([{ platform: 'discord', connect: s.connect }]), null, 'no account to connect in Go live');
    assert.ok(warned.every((m) => !m.includes('AbCdEf')), 'the webhook is in no log');

    // A new webhook pasted: written again.
    fake.hookGone = false;
    await rt.store.chatPlaces.change(place.id, { secret: HOOK });
    chat.out.offer(line('twitch:4'));
    await chat.out.flush();
    assert.strictEqual(chat.out.status()[0].written, 2);
    chat.out.stopAll();
});

t.run();
