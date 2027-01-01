'use strict';
// Ban once (server/chat/moderation.js): a ban, a time-out or its lift carried to every platform where the streamer's
// connected account may moderate, for the same person: their known accounts for sure, the same name only as a
// suggestion; what was done where and why not; the undo; the streamer only, never staff by themselves. Fakes of Twitch
// and Kick only, never the real ones.
const assert = require('assert');
const { bootApi, request, serviceToken, userToken, suite, tmpDir, OWNER, OTHER } = require('./helpers');
const { load } = require('../server/config');

const t = suite('ban-once');
const dir = tmpDir();
const ON = { OPENRE_ACCOUNTS: 'on', OPENRE_CHAT_MODERATION: 'on', TWITCH_CLIENT_ID: 'tw_client', TWITCH_CLIENT_SECRET: 'tw_secret', KICK_CLIENT_ID: 'kk_client', KICK_CLIENT_SECRET: 'kk_secret' };
const TW_MOD = ['user:write:chat', 'moderator:manage:banned_users', 'moderator:manage:chat_messages'];
const KK_MOD = ['user:read', 'chat:write', 'moderation:ban', 'moderation:chat_message:manage'];

/** Twitch's and Kick's moderation APIs as a fake: each call recorded; `answer` may replace one. */
function fakePlatforms() {
    const f = { calls: [], answer: null };
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    f.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const call = { method: init.method || 'GET', url: `${u.origin}${u.pathname}`, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null, auth: (init.headers || {}).Authorization };
        f.calls.push(call);
        const custom = f.answer && f.answer(call);
        if (custom) return custom;
        if (u.pathname === '/helix/users') return json(200, { data: u.searchParams.get('login') === 'sam' ? [{ id: '555', login: 'sam' }] : [] });
        if (u.pathname === '/helix/moderation/bans') return json(call.method === 'DELETE' ? 204 : 200, { data: [{}] });
        const kick = { sam_k: 9090, alex_live: 777 }[u.searchParams.get('slug')];
        if (u.pathname === '/public/v1/channels') return json(200, { data: kick ? [{ broadcaster_user_id: kick }] : [] });
        if (u.pathname === '/public/v1/moderation/bans') return json(200, { data: {} });
        return json(404, {});
    };
    return f;
}

async function boot({ env = ON, twitch = TW_MOD, kick = KK_MOD } = {}) {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env, fetchImpl: fake.fetch });
    await api.rt.db.prepare('DELETE FROM connected_accounts').run();
    const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    if (twitch) await api.rt.store.accounts.connect(OWNER, 'twitch', { access: 'tw_access', refresh: null, scopes: twitch, expiresIn: null }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    if (kick) await api.rt.store.accounts.connect(OWNER, 'kick', { access: 'kk_access', refresh: null, scopes: kick, expiresIn: null }, { account_id: '777', login: 'alex_live', name: 'Alex_Live' });
    const act = (body, { as = `ov_token=${userToken({ subjectId: OWNER })}`, token, headers = {} } = {}) => request(api.base, 'POST', `/api/v1/streams/${definition.id}/moderation`,
        { body, cookie: token ? undefined : as, token, headers: { Origin: api.base, ...headers } });
    return { api, fake, act, stream: definition.id };
}
const place = (r, platform) => r.body.places.filter((p) => p.platform === platform);
const moderationCalls = (fake) => fake.calls.filter((c) => /moderation\/bans$/.test(c.url));

t('off by default: without OPENRE_CHAT_MODERATION nothing is carried anywhere', async () => {
    assert.strictEqual(load({}).chat.moderation, false);
    const { api, fake, act } = await boot({ env: { ...ON, OPENRE_CHAT_MODERATION: 'off' } });
    const r = await act({ act: 'ban', person: [{ platform: 'twitch', id: '555' }] });
    assert.strictEqual(r.status, 404);
    assert.deepStrictEqual(fake.calls, []);
    await api.close();
});

t('one ban reaches Twitch and Kick for the same person; YouTube and Discord say why not; the undo lifts it everywhere', async () => {
    const { api, fake, act } = await boot();
    // Every platform reads its account at once, so which platform is asked first is not fixed: on PostgreSQL Kick's
    // answer came back first (main at e112a16b). Twitch's read is made slow here, so the test cannot count on an order.
    const accounts = api.rt.store.accounts;
    const forModeration = accounts.forModeration;
    accounts.forModeration = async (owner, platform) => {
        if (platform === 'twitch') await new Promise((done) => setTimeout(done, 30));
        return forModeration(owner, platform);
    };
    const r = await act({ act: 'ban', reason: 'slurs', person: [{ platform: 'twitch', login: 'Sam' }, { platform: 'kick', login: 'sam_k' }] });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.places.map((p) => [p.platform, p.done]), [['twitch', true], ['kick', true], ['youtube', false], ['discord', false]]);
    assert.match(place(r, 'youtube')[0].why, /cannot sign in to YouTube yet/);
    assert.match(place(r, 'discord')[0].why, /cannot sign in to Discord yet/);
    assert.deepStrictEqual(r.body.suggestions, []);

    const calls = moderationCalls(fake);
    assert.strictEqual(calls.length, 2);
    const tw = calls.find((c) => c.url.startsWith('https://api.twitch.tv/'));
    const kk = calls.find((c) => c.url.startsWith('https://api.kick.com/'));
    assert.deepStrictEqual([tw.method, tw.url, tw.query, tw.body, tw.auth], ['POST', 'https://api.twitch.tv/helix/moderation/bans',
        { broadcaster_id: '1234', moderator_id: '1234' }, { data: { user_id: '555', reason: 'slurs' } }, 'Bearer tw_access']);
    assert.deepStrictEqual([kk.method, kk.url, kk.body, kk.auth], ['POST', 'https://api.kick.com/public/v1/moderation/bans',
        { broadcaster_user_id: 777, user_id: 9090, reason: 'slurs' }, 'Bearer kk_access']);
    assert.doesNotMatch(r.text, /tw_access|kk_access/, 'no token in the answer');

    // "Take it back everywhere": the undo, sent as it is, lifts exactly what was done.
    assert.deepStrictEqual(r.body.undo, { act: 'lift', person: [{ platform: 'twitch', id: '555', login: 'sam' }, { platform: 'kick', id: '9090', login: 'sam_k' }] });
    fake.calls.length = 0;
    const back = await act(r.body.undo);
    assert.deepStrictEqual(back.body.places.filter((p) => p.done).map((p) => p.platform), ['twitch', 'kick']);
    assert.strictEqual(back.body.undo, null);
    assert.deepStrictEqual(moderationCalls(fake).map((c) => [new URL(c.url).host, c.method, c.query.user_id || (c.body && c.body.user_id)]).sort(),
        [['api.kick.com', 'DELETE', 9090], ['api.twitch.tv', 'DELETE', '555']]);
    assert.ok(!fake.calls.some((c) => /users|channels/.test(c.url)), 'known ids are not looked up again');
    await api.close();
});

t('the same name elsewhere is only a suggestion: nothing happens there until the moderator confirms it', async () => {
    const { api, fake, act } = await boot();
    const r = await act({ act: 'timeout', minutes: 10, person: [{ platform: 'twitch', id: '555', login: 'sam_k' }] });
    assert.deepStrictEqual(place(r, 'twitch').map((p) => p.done), [true]);
    assert.deepStrictEqual(moderationCalls(fake)[0].body, { data: { user_id: '555', reason: '', duration: 600 } });
    assert.strictEqual(place(r, 'kick')[0].done, false);
    assert.match(place(r, 'kick')[0].why, /No linked Kick account\. The same name is suggested/);
    assert.deepStrictEqual(r.body.suggestions, [{ platform: 'kick', login: 'sam_k' }]);
    assert.ok(!fake.calls.some((c) => c.url.startsWith('https://api.kick.com')), 'Kick is not asked before the confirmation');

    const confirmed = await act({ act: 'timeout', minutes: 10, person: [{ platform: 'kick', login: 'sam_k' }] });
    assert.strictEqual(place(confirmed, 'kick')[0].done, true);
    assert.strictEqual(moderationCalls(fake).at(-1).body.duration, 10);
    await api.close();
});

t('what could not be done says why, in plain words, and the rest still happens', async () => {
    // Kick connected for chat only; Twitch answers 403.
    const { api, fake, act } = await boot({ kick: ['user:read', 'chat:write'] });
    fake.answer = (c) => (c.url.endsWith('/helix/moderation/bans') ? { ok: false, status: 403, json: async () => ({ message: 'x' }) } : null);
    const r = await act({ act: 'ban', person: [{ platform: 'twitch', id: '555' }, { platform: 'kick', id: '9090' }] });
    assert.strictEqual(place(r, 'twitch')[0].why, 'Twitch does not let this account moderate that chat.');
    assert.strictEqual(place(r, 'kick')[0].why, 'Kick is connected without the right to moderate. Connect Kick again and allow moderation.');
    assert.strictEqual(r.body.undo, null);
    await api.close();

    const none = await boot({ twitch: null });
    const n = await none.act({ act: 'timeout', minutes: 10081, person: [{ platform: 'twitch', id: '555' }, { platform: 'kick', id: '9090' }, { platform: 'kick', login: 'alex_live' }, { platform: 'kick', login: 'nobody' }] });
    assert.strictEqual(place(n, 'twitch')[0].why, 'Twitch is not connected. Connect Twitch in Go live to moderate there.');
    assert.deepStrictEqual(place(n, 'kick').map((p) => p.why), ['Kick times out for at most 7 days.']);
    const own = await none.act({ act: 'ban', person: [{ platform: 'kick', login: 'alex_live' }, { platform: 'kick', login: 'nobody' }] });
    assert.deepStrictEqual(place(own, 'kick').map((p) => [p.login, p.why]).sort(), [['alex_live', 'That is your own account.'], ['nobody', 'No Kick account is called nobody.']]);
    assert.strictEqual(moderationCalls(none.fake).length, 0);
    assert.strictEqual((await none.act({ act: 'timeout', minutes: 0, person: [{ platform: 'kick', id: '1' }] })).status, 400);
    assert.strictEqual((await none.act({ act: 'ban', person: [{ platform: 'rumble', id: '1' }] })).status, 400);
    assert.strictEqual((await none.act({ act: 'ban', person: [{ platform: 'kick', login: 'a b' }] })).status, 400);
    await none.api.close();
});

t('who may: the streamer, or a service naming the streamer; never staff by themselves or another person', async () => {
    const { api, fake, act } = await boot();
    const body = { act: 'ban', person: [{ platform: 'twitch', id: '555' }] };
    assert.strictEqual((await act(body, { as: `ov_token=${userToken({ subjectId: OTHER })}` })).status, 404);
    assert.strictEqual((await act(body, { as: `ov_token=${userToken({ subjectId: 'usr_01STAFF0000000000000000000', role: 'admin' })}` })).status, 404);
    assert.strictEqual((await act(body, { token: serviceToken('chat', ['openre.stream.write']), headers: { 'X-OV-Subject': OWNER } })).status, 403);
    const chat = serviceToken('chat', ['openre.chat.moderate']);
    assert.strictEqual((await act(body, { token: chat })).status, 404, 'a service naming nobody is nobody');
    assert.strictEqual((await act(body, { token: chat, headers: { 'X-OV-Subject': OTHER } })).status, 404);
    assert.strictEqual(moderationCalls(fake).length, 0);
    assert.strictEqual((await act(body, { token: chat, headers: { 'X-OV-Subject': OWNER } })).status, 200);
    assert.strictEqual(moderationCalls(fake).length, 1);
    assert.strictEqual((await act(body)).status, 200);
    await api.close();
});

t('the sign-in asks for the moderate rights only when asked, and with them a deleted line\'s copies are deleted too', async () => {
    const { api } = await boot({ twitch: null, kick: null });
    const start = await request(api.base, 'GET', '/accounts/twitch/connect?for=chat,moderate', { cookie: `ov_token=${userToken({ subjectId: OWNER })}` });
    assert.strictEqual(new URL(start.headers.get('location')).searchParams.get('scope'), TW_MOD.join(' '));
    const plain = await request(api.base, 'GET', '/accounts/kick/connect', { cookie: `ov_token=${userToken({ subjectId: OWNER })}` });
    assert.strictEqual(new URL(plain.headers.get('location')).searchParams.get('scope'), 'user:read chat:write');

    const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    const target = { destination_id: 'dst_1', stream_id: definition.id, platform: 'twitch', room: 'alexlive' };
    await api.rt.store.accounts.connect(OWNER, 'twitch', { access: 'a', refresh: null, scopes: ['user:write:chat'], expiresIn: null }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    assert.strictEqual((await api.rt.store.accounts.forDestination(target)).can_delete, false);
    await api.rt.store.accounts.connect(OWNER, 'twitch', { access: 'a', refresh: null, scopes: TW_MOD, expiresIn: null }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    assert.strictEqual((await api.rt.store.accounts.forDestination(target)).can_delete, true);
    assert.deepStrictEqual((await api.rt.store.accounts.get(OWNER, 'twitch')).can, ['chat', 'moderate']);
    await api.close();
});

t.run();
