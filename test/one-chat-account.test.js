'use strict';
// One chat everywhere from the connected account alone (store.outputs chatTargets/chatWriteTargets, relay-out, the
// accounts store's chatNeed, GET /api/v1/streams/:id chat_connect, GET /api/v1/accounts chat_writing): a Twitch, Kick or
// YouTube destination that names no channel reads and writes in the owner's own connected account's; a line said on
// OpenVibe goes to every such destination without chat_write (Chat's own switch said yes), a line from another platform
// still needs chat_write; one channel gets a line once; no account with the chat right, nothing written and one plain
// line says which to connect. The real schema (PGlite), the real accounts store, fakes of the platforms' writers.
const assert = require('assert');
const { bootApi, runtime, request, userToken, manualClock, suite, tmpDir, waitFor, OWNER, silent } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { createChat } = require('../server/chat');
const { createRelayOut, connectLine, gather } = require('../server/chat/relay-out');
const { clearedLine } = require('../server/chat/queue');

const t = suite('one-chat-account');
const dir = tmpDir();
const ENV = { OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_RELAY_OUT: 'on', OPENRE_ACCOUNTS: 'on' };
const YT = 'https://www.googleapis.com/auth/youtube';
const CHANNEL = 'UCabcdefgh1234567890';
const owner = userToken({ subjectId: OWNER });

function fakeWriter() {
    const w = { max: 500, links: false, got: [], removed: [], n: 0,
        limits: () => ({ lines: 15, perMs: 30000 }),
        async write(target, text, account) {
            w.got.push({ destination_id: target.destination_id, room: target.room, text, as: account.login });
            return { id: `${target.platform}-${++w.n}` };
        },
        remove: async (target, id) => { w.removed.push(id); return true; },
    };
    return w;
}

const f = {};
async function live() {
    if (f.api) return f;
    f.clock = manualClock();
    f.api = await bootApi({ dir, env: ENV, clock: f.clock });
    const rt = await runtime({ dir, env: ENV, clock: f.clock });
    f.rt = rt;
    f.w = { twitch: fakeWriter(), kick: fakeWriter(), youtube: fakeWriter() };
    // The real accounts store: the writers write as what forDestination hands out.
    f.chat = createChat({ rt, writers: f.w, log: silent, drivers: {} });
    f.coordinator = createCoordinator({ rt, media: null, chat: f.chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'One chat' });
    f.stream = definition.id;
    const dest = (platform, server, over = {}) => rt.store.outputs.createDestination(definition.id, { platform, server_url: server, ...over });
    // As the 61 places moved from Live's Restream tab: no channel, chat_read and chat_write off.
    f.twitch = await dest('twitch', 'rtmps://live.twitch.tv/app');
    f.kick = await dest('kick', 'rtmps://fa723fc1b171.global-contribute.live-video.net/app');
    f.youtube = await dest('youtube', 'rtmp://a.rtmp.youtube.com/live2');
    // The same Twitch channel a second time, named by hand: it gets each line once with the first.
    f.twitch2 = await dest('twitch', 'rtmps://live.twitch.tv/app', { channel_ref: 'Alex_Live', chat_write: true, name: 'Twitch again' });
    await rt.store.accounts.connect(OWNER, 'twitch', { access: 'tw_access', refresh: null, scopes: ['user:write:chat'], expiresIn: null }, { account_id: '1234', login: 'alex_live', name: 'Alex_Live' });
    await rt.store.accounts.connect(OWNER, 'kick', { access: 'kk_access', refresh: null, scopes: ['chat:write', 'user:read'], expiresIn: null }, { account_id: '77', login: 'alex_live', name: 'alex_live' });
    // YouTube connected to read only: no chat right, so nothing is written there.
    await rt.store.accounts.connect(OWNER, 'youtube', { access: 'yt_access', refresh: null, scopes: [`${YT}.readonly`], expiresIn: null }, { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19381, rtmpPlayPort: 19380 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    await tick();
    return f;
}
const tick = async () => { await f.coordinator.tick(); await f.chat.out.flush(); await f.coordinator.tick(); };
const line = (id, over = {}) => ({ id, stream_id: f.stream, born_on: 'openvibe', text: 'hello', writer: { id: 'usr_a', name: 'alex' }, may_go_out: true, ...over });

t('the room of a destination without a channel is the connected account\'s; a channel that is set still wins', async () => {
    await live();
    const rooms = Object.fromEntries((await f.rt.store.outputs.chatWriteTargets()).map((x) => [x.destination_id, [x.room, x.chat_write]]));
    assert.deepStrictEqual(rooms[f.twitch.id], ['alex_live', false]);
    assert.deepStrictEqual(rooms[f.kick.id], ['alex-live', false], "Kick's slug: its name with - for _");
    assert.deepStrictEqual(rooms[f.youtube.id], [CHANNEL, false], 'YouTube: the channel id');
    assert.deepStrictEqual(rooms[f.twitch2.id], ['alex_live', true], 'the channel it names (kept in lower case)');
    // Reading still asks for chat_read, and then reads the account's channel too.
    assert.deepStrictEqual((await f.rt.store.outputs.chatTargets()).map((x) => x.destination_id), []);
    await f.rt.store.outputs.updateDestination(f.twitch.id, { chat_read: true });
    assert.deepStrictEqual((await f.rt.store.outputs.chatTargets()).map((x) => [x.destination_id, x.room]), [[f.twitch.id, 'alex_live']]);
    await f.rt.store.outputs.updateDestination(f.twitch.id, { chat_read: false });
});

t('a line said on OpenVibe goes to every Twitch and Kick with the chat right, once a channel, as the account', async () => {
    await live();
    await f.chat.queue.cleared([line('openvibe:1', { text: 'hi all' })], []);
    await tick();
    // Two destinations on one channel (the account's and the one named by hand): the line once.
    assert.deepStrictEqual(f.w.twitch.got.map((g) => [g.room.toLowerCase(), g.text, g.as]), [['alex_live', 'alex (OpenVibe): hi all', 'alex_live']]);
    assert.deepStrictEqual(f.w.kick.got.map((g) => [g.room, g.text, g.as]), [['alex-live', 'alex (OpenVibe): hi all', 'alex_live']]);
    assert.deepStrictEqual(f.w.youtube.got, [], 'no chat right on YouTube: nothing written');
});

t('a line born on another platform still needs chat_write', async () => {
    await live();
    f.w.twitch.got.length = 0;
    f.w.kick.got.length = 0;
    await f.chat.queue.cleared([line('kick:9', { born_on: 'kick', text: 'from kick' }), line('twitch:9', { born_on: 'twitch', text: 'from twitch' })], []);
    await tick();
    // Only Twitch's second destination has chat_write on; Kick's has it off, so Twitch's line stays on Twitch.
    assert.deepStrictEqual(f.w.twitch.got.map((g) => [g.destination_id, g.text]), [[f.twitch2.id, 'alex (Kick): from kick']]);
    assert.deepStrictEqual(f.w.kick.got, []);
});

t('taken back on OpenVibe: our copies go where the account may delete them', async () => {
    await live();
    await f.rt.store.accounts.connect(OWNER, 'twitch', { access: 'tw_access', refresh: null, scopes: ['user:write:chat', 'moderator:manage:banned_users', 'moderator:manage:chat_messages'], expiresIn: null }, { account_id: '1234', login: 'alex_live', name: 'Alex_Live' });
    await f.chat.queue.cleared([line('openvibe:2', { text: 'oops' })], []);
    await tick();
    const id = `twitch-${f.w.twitch.n}`;
    await f.chat.queue.cleared([], [{ id: 'openvibe:2', stream_id: f.stream }]);
    await tick();
    await f.chat.out.flush();
    assert.ok(f.w.twitch.removed.includes(id));
    assert.ok(f.w.kick.removed.includes(`kick-${f.w.kick.n}`));
});

t('no chat right: the stream and the page say in one plain line which account to connect; accounts say where chat is written', async () => {
    await live();
    const s = await request(f.api.base, 'GET', `/api/v1/streams/${f.stream}`, { token: owner });
    assert.strictEqual(s.status, 200);
    assert.strictEqual(s.body.stream.chat_connect, 'Connect your YouTube account in Go live, with chat, so OpenVibe can write your chat there.');
    const st = (await f.chat.queue.statusOf(f.stream)).find((x) => x.destination_id === f.youtube.id);
    assert.strictEqual(st.write.connect, 'no_right');
    assert.strictEqual(st.write.error, 'Connect YouTube again in Go live and allow chat: the account was connected without it.');
    const page = await request(f.api.base, 'GET', `/streams/${f.stream}`, { cookie: `ov_token=${owner}` });
    assert.match(page.text, /Connect your YouTube account in Go live, with chat/);
    const a = await request(f.api.base, 'GET', '/api/v1/accounts', { token: owner });
    assert.strictEqual(a.status, 200);
    assert.deepStrictEqual(Object.fromEntries(a.body.accounts.map((x) => [x.platform, x.chat_writing])), { twitch: true, kick: true, youtube: false });
});

t('the account only writes in its own channel; with none, the status says connect', async () => {
    const out = createRelayOut({ writers: { twitch: fakeWriter(), kick: fakeWriter() }, log: silent, clock: manualClock(),
        accounts: { forDestination: async () => null, chatNeed: async (x) => (x.room ? 'other_channel' : 'not_connected') } });
    out.sync([
        { session_id: 's', stream_id: 'std_1', destination_id: 'd_tw', platform: 'twitch', room: 'someone_else', chat_write: true },
        { session_id: 's', stream_id: 'std_1', destination_id: 'd_kk', platform: 'kick', room: null, chat_write: false },
    ]);
    assert.strictEqual(out.offer({ id: 'openvibe:1', stream_id: 'std_1', born_on: 'openvibe', text: 'hey', writer: { name: 'a' }, may_go_out: true }), 2);
    await out.flush();
    const by = Object.fromEntries(out.status().map((x) => [x.destination_id, x.connect]));
    assert.deepStrictEqual(by, { d_tw: 'other_channel', d_kk: 'not_connected' });
    assert.strictEqual(connectLine(out.status()), 'Connect your Twitch and Kick accounts in Go live, with chat, so OpenVibe can write your chat there.');
    assert.strictEqual(connectLine([{ platform: 'twitch', connect: 'other_channel' }]), 'Connect the Twitch account of the channel your destinations name, in Go live, so OpenVibe can write your chat there.');
    assert.strictEqual(connectLine([{ platform: 'twitch', connect: null }]), null);
    // An app's own line never goes where chat_write is off.
    assert.deepStrictEqual((await out.say({ stream_id: 'std_1', text: 'x', as: 'streamer' })).map((x) => x.destination_id), ['d_tw']);
});

t('the writer\'s picture is kept (https only) and never becomes a link in the text', async () => {
    const base = { id: 'openvibe:1', stream_id: 'std_1', born_on: 'openvibe', text: 'hi', may_go_out: true };
    assert.strictEqual(clearedLine({ ...base, writer: { name: 'a', picture: 'https://cdn.openvibe.network/a.png' } }).writer.picture, 'https://cdn.openvibe.network/a.png');
    assert.strictEqual(clearedLine({ ...base, writer: { name: 'a', picture: 'http://x.test/a.png' } }).writer.picture, null);
    assert.strictEqual(clearedLine({ ...base, writer: { name: 'a', picture: 'javascript:alert(1)' } }).writer.picture, null);
    const long = (n) => `https://cdn.openvibe.network/${'a'.repeat(n - 29)}`;
    assert.strictEqual(clearedLine({ ...base, writer: { picture: long(498) } }).writer.picture, long(498), 'just inside: 498 characters');
    assert.strictEqual(clearedLine({ ...base, writer: { picture: long(499) } }).writer.picture, null, 'just outside');
    assert.strictEqual(clearedLine({ ...base, writer: { picture: 'https://a.test/x y.png' } }).writer.picture, null, 'no spaces');
    // A writer that takes a name and picture for each line (Discord's webhooks) gets it; the text has no link.
    const one = gather([clearedLine({ ...base, writer: { name: 'alex', picture: 'https://cdn.openvibe.network/a.png' } })], { max: 500, names: true, links: true });
    assert.deepStrictEqual(one, { text: 'hi', used: 1, as: { name: 'alex · OpenVibe', picture: 'https://cdn.openvibe.network/a.png' } });
});

t("an app's line where the room is the account's: written there, once a channel, and the answer says so", async () => {
    await live();
    // Twitch's first destination writes now, and still names no channel: its room is the connected account's, the same
    // channel as the destination named by hand.
    await f.rt.store.outputs.updateDestination(f.twitch.id, { chat_write: true });
    await f.coordinator.tick();
    f.w.twitch.got.length = 0;
    const answer = request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { token: owner, body: { text: 'brb', to: ['twitch'] } });
    await waitFor(async () => (await f.rt.db.prepare("SELECT 1 FROM chat_out WHERE kind = 'say' AND taken_at IS NULL").get()), { what: 'the queued line', timeoutMs: 2500 });
    await tick();
    const r = await answer;
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(f.w.twitch.got.map((g) => [g.room.toLowerCase(), g.text]), [['alex_live', 'brb']], 'one channel: the line once');
    const by = Object.fromEntries(r.body.platforms.map((p) => [p.destination_id, p]));
    assert.strictEqual(by[f.twitch.id].why === 'No channel: add the channel name to this destination.', false, 'the account gives the room');
    assert.deepStrictEqual([by[f.twitch.id].sent, by[f.twitch2.id].sent], [true, true], 'both destinations show the channel where it was written');
    assert.strictEqual(by[f.twitch.id].id, by[f.twitch2.id].id, 'the one copy');
});

t('the end', async () => {
    if (f.coordinator) await f.coordinator.stop();
    if (f.api) await f.api.close();
});

t.run();
