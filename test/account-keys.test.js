'use strict';
// The stream key comes by itself (server/accounts/stream-keys.js, OPENRE_ACCOUNT_KEYS): at go-live a Twitch, Kick or
// YouTube destination with no key typed gets the owner's connected account's, sealed like a typed one and never shown,
// logged or answered; a typed key always wins; what the connection does not allow is a plain sentence on the
// destination, and nothing else of the stream waits for it. Fakes of Twitch, Kick and YouTube only.
const assert = require('assert');
const { runtime, bootApi, request, userToken, manualClock, suite, OWNER, tmpDir, outboxEnvelopes } = require('./helpers');
const { load } = require('../server/config');
const { createCoordinator } = require('../server/coordinator');

const t = suite('account-keys');
const dir = tmpDir();
const ON = { OPENRE_ACCOUNTS: 'on', OPENRE_ACCOUNT_KEYS: 'on', TWITCH_CLIENT_ID: 'tw_client', TWITCH_CLIENT_SECRET: 'tw_secret',
    KICK_CLIENT_ID: 'kk_client', KICK_CLIENT_SECRET: 'kk_secret', GOOGLE_CLIENT_ID: 'gg_client', GOOGLE_CLIENT_SECRET: 'gg_secret' };
const RESET = ['output_logs', 'outputs', 'recordings', 'ingest_sessions', 'destinations', 'connected_accounts', 'stream_definitions', 'workers', 'event_outbox', 'leases'];
const YT = 'https://www.googleapis.com/auth/youtube';
const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const KEYS = { twitch: 'live_1234_twitchSECRETkey', kick: 'sk_us-west-2_kickSECRETkey', youtube: 'abcd-efgh-ijkl-mnop-ytSECRET', reset: 'live_1234_resetKEY' };

/** Twitch, Kick and YouTube as fakes: every call recorded; `hold` keeps an answer back, `answer` changes one. */
function fakePlatforms() {
    const f = { calls: [], hold: null, answer: {}, streams: [{ id: 'yt_stream_1', cdn: { ingestionType: 'rtmp', ingestionInfo: { streamName: KEYS.youtube } } }], broadcasts: [] };
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    f.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const method = init.method || 'GET';
        f.calls.push({ method, url: `${u.origin}${u.pathname}`, query: Object.fromEntries(u.searchParams), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
        if (f.hold) await f.hold;
        const own = f.answer[`${method} ${u.pathname}`];
        if (own) return own(u);
        if (u.pathname === '/helix/streams/key') return json(200, { data: [{ stream_key: KEYS.twitch }] });
        if (u.pathname === '/public/v1/channels') return json(200, { data: [{ broadcaster_user_id: 777, slug: 'alexlive', stream: { url: 'rtmps://kick.example/app', key: KEYS.kick } }] });
        if (u.pathname === '/youtube/v3/liveStreams' && method === 'GET') return json(200, { items: f.streams });
        if (u.pathname === '/youtube/v3/liveStreams') { f.streams = [{ id: 'yt_stream_new', cdn: { ingestionType: 'rtmp', ingestionInfo: { streamName: KEYS.youtube } } }]; return json(200, f.streams[0]); }
        if (u.pathname === '/youtube/v3/liveBroadcasts' && method === 'GET') return json(200, { items: u.searchParams.get('broadcastStatus') === 'upcoming' ? f.broadcasts : [] });
        if (u.pathname === '/youtube/v3/liveBroadcasts') return json(200, { id: 'yt_broadcast_1' });
        if (u.pathname === '/youtube/v3/liveBroadcasts/bind') return json(200, { id: 'yt_broadcast_1' });
        return json(404, {});
    };
    return f;
}

async function setup({ env = ON, fake = fakePlatforms() } = {}) {
    const clock = manualClock();
    const said = [];
    const log = { log: (m) => said.push(String(m)), warn: (m) => said.push(String(m)), error: (m) => said.push(String(m)) };
    const rt = await runtime({ clock, dir, env, fetchImpl: fake.fetch });
    for (const table of RESET) await rt.db.prepare(`DELETE FROM ${table}`).run();
    const coordinator = createCoordinator({ rt, media: null, log });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Speedrun night', playback_visibility: 'unlisted' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const worker = await rt.store.workers.get(w.id);
    const goLive = async () => {
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker });
        await rt.store.sessions.transition(a.session.id, 'live');
        return a.session.id;
    };
    const connect = (platform, scopes, who) => rt.store.accounts.connect(OWNER, platform, { access: `${platform}_access`, refresh: `${platform}_refresh`, scopes, expiresIn: 3600_000 }, who);
    const dest = (input) => rt.store.outputs.createDestination(definition.id, input);
    const outputsOf = async (sid) => (await rt.store.outputs.outputsOfSession(sid)).map((o) => o.destination_id).sort();
    /** A tick, then the keys it started. */
    const tick = async () => { const out = await coordinator.tick(); if (coordinator.keys) await coordinator.keys.flush(); return out; };
    return { rt, clock, fake, said, coordinator, definition, goLive, connect, dest, outputsOf, tick };
}

const TWITCH = { account_id: '1234', login: 'alexlive', name: 'AlexLive' };
const twitchDest = { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'alexlive' };

/** Nothing anybody can read carries a key: the answers, the logs, the events, the raw row. */
async function keyNowhere(s) {
    const shown = JSON.stringify([await s.rt.store.outputs.destinations(s.definition.id), s.said, await outboxEnvelopes(s.rt.db)]);
    const rows = JSON.stringify(await s.rt.db.prepare('SELECT * FROM destinations').all());
    for (const k of Object.values(KEYS)) {
        assert.ok(!shown.includes(k) && !shown.includes(k.slice(0, -4)), 'a key in an answer, a log or an event');
        assert.ok(!rows.includes(k), 'a key unsealed in the database');
    }
}

t('off by default: no OPENRE_ACCOUNT_KEYS, no key is fetched and a keyless place sends nothing', async () => {
    assert.strictEqual(load({}).accounts.keys, false);
    const s = await setup({ env: { ...ON, OPENRE_ACCOUNT_KEYS: 'off' } });
    assert.strictEqual(s.coordinator.keys, null);
    await s.connect('twitch', ['channel:read:stream_key'], TWITCH);
    const d = await s.dest(twitchDest);
    assert.strictEqual(await s.rt.store.outputs.canSend(s.definition.id), false);
    await s.goLive();
    await s.tick();
    assert.deepStrictEqual(await s.rt.store.outputs.keyTargets(), []);
    assert.strictEqual((await s.rt.store.outputs.getDestination(d.id)).has_stream_key, false);
    assert.strictEqual(s.fake.calls.length, 0);
});

t('Twitch: the key comes from Helix at go-live, sealed, never shown; the other places go out without waiting for it', async () => {
    const s = await setup();
    await s.connect('twitch', ['channel:read:stream_key'], TWITCH);
    const keyless = await s.dest(twitchDest);
    const typed = await s.dest({ platform: 'custom', server_url: 'rtmp://ingest.example.com/live', stream_key: 'my_own_typed_key' });
    assert.strictEqual(await s.rt.store.outputs.canSend(s.definition.id), true);
    const sid = await s.goLive();

    // Twitch is slow: the first tick starts its key and does not wait; the typed place goes out at once.
    let release;
    s.fake.hold = new Promise((r) => { release = r; });
    const first = await s.coordinator.tick();
    assert.strictEqual(first.outputsCreated, 1);
    assert.deepStrictEqual(await s.outputsOf(sid), [typed.id]);
    assert.strictEqual(s.coordinator.keys.busy(), 1);
    release();
    s.fake.hold = null;
    await s.coordinator.keys.flush();

    const call = s.fake.calls.find((c) => c.url === 'https://api.twitch.tv/helix/streams/key');
    assert.deepStrictEqual(call.query, { broadcaster_id: '1234' });
    assert.strictEqual(call.headers.Authorization, 'Bearer twitch_access');
    assert.strictEqual(call.headers['Client-Id'], 'tw_client');
    const shown = await s.rt.store.outputs.getDestination(keyless.id);
    assert.strictEqual(shown.has_stream_key, true);
    assert.strictEqual(shown.stream_key_from, 'account');
    assert.strictEqual(shown.stream_key_hint, `****${KEYS.twitch.slice(-4)}`);
    assert.strictEqual(shown.stream_key_note, null);
    assert.strictEqual((await s.rt.store.outputs.getDestination(typed.id)).stream_key_from, 'typed');
    assert.strictEqual((await s.rt.store.outputs.destinationForWorker(keyless.id)).stream_key, KEYS.twitch, 'the worker opens it like a typed one');

    await s.tick();
    assert.deepStrictEqual(await s.outputsOf(sid), [keyless.id, typed.id].sort());
    const calls = s.fake.calls.length;
    await s.tick();
    assert.strictEqual(s.fake.calls.length, calls, 'once a go-live');
    await keyNowhere(s);
});

t('a key the person typed always wins: never a target, and one typed while the account answers is kept', async () => {
    const s = await setup();
    await s.connect('twitch', ['channel:read:stream_key'], TWITCH);
    const d = await s.dest(twitchDest);
    await s.goLive();
    let release;
    s.fake.hold = new Promise((r) => { release = r; });
    await s.coordinator.tick();
    await s.rt.store.outputs.updateDestination(d.id, { stream_key: 'typed_while_fetching' });
    release();
    s.fake.hold = null;
    await s.coordinator.keys.flush();
    assert.strictEqual((await s.rt.store.outputs.destinationForWorker(d.id)).stream_key, 'typed_while_fetching');
    assert.strictEqual((await s.rt.store.outputs.getDestination(d.id)).stream_key_from, 'typed');
    assert.deepStrictEqual(await s.rt.store.outputs.keyTargets(), []);

    // An account key is replaced by a typed one, and emptying it lets the account give it again at the next go-live.
    await s.rt.store.outputs.updateDestination(d.id, { stream_key: '' });
    assert.strictEqual((await s.rt.store.outputs.keyTargets()).length, 1);
});

t('a new go-live fetches again; the same key is left as it is, a changed one replaces it', async () => {
    const s = await setup();
    await s.connect('twitch', ['channel:read:stream_key'], TWITCH);
    const d = await s.dest(twitchDest);
    const first = await s.goLive();
    await s.tick();
    const sealed = async () => (await s.rt.db.prepare('SELECT stream_key_enc FROM destinations WHERE id = ?').get(d.id)).stream_key_enc;
    const before = await sealed();
    await s.rt.store.sessions.transition(first, 'ending');
    await s.rt.store.sessions.transition(first, 'ended');
    await s.goLive();
    await s.tick();
    assert.strictEqual(s.fake.calls.filter((c) => c.url.endsWith('/helix/streams/key')).length, 2);
    assert.strictEqual(await sealed(), before, 'no new destination configuration for the same key');
    const ended = (await s.rt.store.sessions.list({ definition_id: s.definition.id, state: 'live', limit: 1 }))[0];
    await s.rt.store.sessions.transition(ended.id, 'ending');
    await s.rt.store.sessions.transition(ended.id, 'ended');
    s.fake.answer['GET /helix/streams/key'] = () => ({ ok: true, status: 200, json: async () => ({ data: [{ stream_key: KEYS.reset }] }) });
    await s.goLive();
    await s.tick();
    assert.strictEqual((await s.rt.store.outputs.destinationForWorker(d.id)).stream_key, KEYS.reset);
});

t('Kick: the key of the account\'s own channel', async () => {
    const s = await setup();
    await s.connect('kick', ['user:read', 'channel:read', 'streamkey:read'], { account_id: '777', login: 'alexlive', name: 'alexlive' });
    const d = await s.dest({ platform: 'kick', server_url: 'rtmps://kick.example/app', channel_ref: 'alexlive' });
    await s.goLive();
    await s.tick();
    assert.strictEqual((await s.rt.store.outputs.destinationForWorker(d.id)).stream_key, KEYS.kick);
    assert.strictEqual(s.fake.calls[0].url, 'https://api.kick.com/public/v1/channels');

    // A channel list without the account's own channel gives nothing, in plain words.
    const k = await setup();
    await k.connect('kick', ['user:read', 'channel:read', 'streamkey:read'], { account_id: '999', login: 'alexlive', name: 'alexlive' });
    const e = await k.dest({ platform: 'kick', server_url: 'rtmps://kick.example/app' });
    await k.goLive();
    await k.tick();
    const shown = await k.rt.store.outputs.getDestination(e.id);
    assert.strictEqual(shown.has_stream_key, false);
    assert.strictEqual(shown.stream_key_note, 'Kick gave no stream key. We try again in a few minutes.');
    await keyNowhere(k);
});

t('YouTube with force-ssl: liveStreams.list, a stream made where there is none, a broadcast bound to it with the stream\'s privacy', async () => {
    const fake = fakePlatforms();
    fake.streams = [];
    const s = await setup({ fake });
    await s.connect('youtube', [`${YT}.force-ssl`], { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    const d = await s.dest({ platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2', channel_ref: CHANNEL });
    await s.goLive();
    await s.tick();
    const steps = fake.calls.map((c) => `${c.method} ${c.url.replace('https://www.googleapis.com/youtube/v3', '')}${c.query.broadcastStatus ? ` ${c.query.broadcastStatus}` : ''}`);
    assert.deepStrictEqual(steps, ['GET /liveStreams', 'POST /liveStreams', 'GET /liveBroadcasts active', 'GET /liveBroadcasts upcoming', 'POST /liveBroadcasts', 'POST /liveBroadcasts/bind']);
    assert.strictEqual(fake.calls[0].query.mine, 'true');
    const made = fake.calls[4].body;
    assert.strictEqual(made.snippet.title, 'Speedrun night');
    assert.strictEqual(made.status.privacyStatus, 'unlisted', 'the stream\'s own playback visibility, never public by itself');
    assert.deepStrictEqual(made.contentDetails, { enableAutoStart: true, enableAutoStop: true });
    assert.deepStrictEqual(fake.calls[5].query, { id: 'yt_broadcast_1', part: 'id', streamId: 'yt_stream_new' });
    const shown = await s.rt.store.outputs.getDestination(d.id);
    assert.strictEqual(shown.stream_key_from, 'account');
    assert.strictEqual(shown.stream_key_note, null);

    // A broadcast already upcoming on that stream is used: nothing new is made.
    const again = fakePlatforms();
    again.broadcasts = [{ id: 'yt_b_upcoming', contentDetails: { boundStreamId: 'yt_stream_1' } }];
    const r = await setup({ fake: again });
    await r.connect('youtube', [YT], { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    await r.dest({ platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2' });
    await r.goLive();
    await r.tick();
    assert.deepStrictEqual(again.calls.filter((c) => c.method === 'POST'), []);
    await keyNowhere(r);
});

t('YouTube read-only: the key, and in plain words that no broadcast is started; with no stream yet, no key and why', async () => {
    const s = await setup();
    await s.connect('youtube', [`${YT}.readonly`], { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    const d = await s.dest({ platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2', channel_ref: CHANNEL });
    await s.goLive();
    await s.tick();
    let shown = await s.rt.store.outputs.getDestination(d.id);
    assert.strictEqual(shown.has_stream_key, true);
    assert.match(shown.stream_key_note, /^Your YouTube connection may not start a broadcast/);
    assert.deepStrictEqual(s.fake.calls.map((c) => c.method), ['GET']);

    const fake = fakePlatforms();
    fake.streams = [];
    const r = await setup({ fake });
    await r.connect('youtube', [`${YT}.readonly`], { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    const e = await r.dest({ platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2' });
    await r.goLive();
    await r.tick();
    shown = await r.rt.store.outputs.getDestination(e.id);
    assert.strictEqual(shown.has_stream_key, false);
    assert.match(shown.stream_key_note, /has no stream key yet, and your connection may only read/);
    assert.deepStrictEqual(fake.calls.map((c) => c.method), ['GET'], 'nothing is made without the right to');
});

t('what the connection does not allow is said on the destination; the rest of the stream goes out', async () => {
    const s = await setup();
    const typed = await s.dest({ platform: 'custom', server_url: 'rtmp://ingest.example.com/live', stream_key: 'my_own_typed_key' });
    const tw = await s.dest(twitchDest);
    const kk = await s.dest({ platform: 'kick', server_url: 'rtmps://kick.example/app' });
    const yt = await s.dest({ platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2', channel_ref: 'UCsomebodyElsesChannel00' });
    await s.connect('kick', ['user:read', 'chat:write'], { account_id: '777', login: 'alexlive', name: 'alexlive' });
    await s.connect('youtube', [`${YT}.readonly`], { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    const sid = await s.goLive();
    await s.tick();
    const note = async (d) => (await s.rt.store.outputs.getDestination(d.id)).stream_key_note;
    assert.strictEqual(await note(tw), 'No stream key yet: connect Twitch in Go live, or paste the key here.');
    assert.strictEqual(await note(kk), 'Your Kick connection may not read the stream key. Connect Kick again in Go live and allow it, or paste the key here.');
    assert.strictEqual(await note(yt), 'The YouTube account you connected is not this destination\'s channel. Paste this channel\'s key here, or connect that account.');
    assert.deepStrictEqual(await s.outputsOf(sid), [typed.id]);
    assert.strictEqual(s.fake.calls.length, 0, 'nothing asked of a platform without the right');
    // The stream's page says it beside the destination, and where an account's key came from.
    const kickRow = { destination_id: kk.id, session_id: sid, platform: 'kick', room: null };
    assert.strictEqual(await s.rt.store.outputs.keyFromAccount({ ...kickRow, room: 'someoneelse' }, { key: KEYS.kick }), false, 'moved to another channel meanwhile');
    assert.strictEqual(await s.rt.store.outputs.keyFromAccount({ ...kickRow, platform: 'twitch' }, { key: KEYS.kick }), false, 'moved to another platform meanwhile');
    assert.strictEqual(await s.rt.store.outputs.keyFromAccount(kickRow, { key: 'bad key\n' }), false, 'checked as a typed key is');
    assert.strictEqual(await note(kk), 'The platform gave a stream key we cannot use. Paste the key here.');
    assert.strictEqual(await s.rt.store.outputs.keyFromAccount(kickRow, { key: KEYS.kick, note: null }), true);
    const api = await bootApi({ dir, env: ON, fetchImpl: s.fake.fetch });
    const page = (await request(api.base, 'GET', `/streams/${s.definition.id}`, { cookie: `ov_token=${userToken({ subjectId: OWNER })}` })).text;
    await api.close();
    assert.ok(page.includes('No stream key yet: connect Twitch in Go live, or paste the key here.'));
    assert.ok(page.includes(`key ****${KEYS.kick.slice(-4)} · from your Kick account`));
    assert.ok(!page.includes(KEYS.kick));

    // Tried again after a few minutes while the stream is live, not at every tick.
    await s.tick();
    assert.deepStrictEqual(await s.rt.store.outputs.keyTargets(), []);
    s.clock.advance(5 * 60_000 + 1);
    assert.strictEqual((await s.rt.store.outputs.keyTargets()).length, 2, 'the Kick key came meanwhile');
});

t('a 401 while fetching: the account says "connect again" at once, and the destination says so', async () => {
    const fake = fakePlatforms();
    fake.answer['GET /helix/streams/key'] = () => ({ ok: false, status: 401, json: async () => ({ message: 'invalid access token twitch_access' }) });
    const s = await setup({ fake });
    await s.connect('twitch', ['channel:read:stream_key'], TWITCH);
    const d = await s.dest(twitchDest);
    await s.goLive();
    await s.tick();
    assert.strictEqual((await s.rt.store.accounts.get(OWNER, 'twitch')).state, 'connect_again');
    assert.strictEqual((await s.rt.store.outputs.getDestination(d.id)).stream_key_note, 'Twitch no longer accepts the sign-in. Connect Twitch again in Go live, or paste the key here.');
    assert.ok(!JSON.stringify(s.said).includes('twitch_access'), 'no token in a log');
    // At this go-live it already said why: a Live feed is not kept for it.
    assert.strictEqual(await s.rt.store.outputs.canSend(s.definition.id), false);
});

t.run();
