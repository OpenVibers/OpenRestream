'use strict';
// One title everywhere (server/channel/info.js): one title, category and tags set once go to the streamer's connected
// Twitch and Kick, each under its own name for the category from our one map; an unknown name is never guessed (the
// platform's own choices come back); a missing right says how to get it; the streamer only, never staff by themselves.
// Fakes of Twitch and Kick only, never the real ones.
const assert = require('assert');
const { bootApi, request, serviceToken, userToken, suite, tmpDir, OWNER, OTHER } = require('./helpers');
const { load } = require('../server/config');
const { search, cleanTags, createChannelInfo } = require('../server/channel/info');
const { PURPOSES, scopesFor } = require('../server/accounts/providers');

const t = suite('one-title');
const dir = tmpDir();
const ON = { OPENRE_ACCOUNTS: 'on', OPENRE_CHANNEL_INFO: 'on', TWITCH_CLIENT_ID: 'tw_client', TWITCH_CLIENT_SECRET: 'tw_secret', KICK_CLIENT_ID: 'kk_client', KICK_CLIENT_SECRET: 'kk_secret' };
const TW = ['user:write:chat', 'channel:manage:broadcast'];
const KK = ['user:read', 'chat:write', 'channel:write'];

/** Twitch's and Kick's category and channel APIs as a fake: each call recorded; `answer` may replace one. */
function fakePlatforms() {
    const f = { calls: [], answer: null };
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    const twitchGames = { 'Just Chatting': '509658', 'Counter-Strike': '32399' };
    const kickCats = [{ id: 15, name: 'Just Chatting' }, { id: 20, name: 'Counter-Strike 2' }, { id: 21, name: 'Counter-Strike: Source' }];
    f.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const call = { method: init.method || 'GET', url: `${u.origin}${u.pathname}`, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null, headers: init.headers || {} };
        f.calls.push(call);
        const custom = f.answer && f.answer(call);
        if (custom) return custom;
        if (u.pathname === '/helix/games') {
            const id = twitchGames[u.searchParams.get('name')];
            return json(200, { data: id ? [{ id, name: u.searchParams.get('name') }] : [] });
        }
        if (u.pathname === '/helix/search/categories') return json(200, { data: [{ id: '1', name: 'Bongo Cat' }, { id: '2', name: 'Bongo Cat Mver' }] });
        if (u.pathname === '/helix/channels' && call.method === 'PATCH') return json(204, null);
        if (u.pathname === '/public/v2/categories') {
            const q = u.searchParams.get('name').toLowerCase();
            return json(200, { data: kickCats.filter((c) => c.name.toLowerCase().includes(q.split(' ')[0])) });
        }
        if (u.pathname === '/public/v1/channels' && call.method === 'PATCH') return json(204, null);
        return json(404, {});
    };
    return f;
}

async function boot({ env = ON, twitch = TW, kick = KK } = {}) {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env, fetchImpl: fake.fetch });
    await api.rt.db.prepare('DELETE FROM connected_accounts').run();
    const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    if (twitch) await api.rt.store.accounts.connect(OWNER, 'twitch', { access: 'tw_access', refresh: null, scopes: twitch, expiresIn: null }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    if (kick) await api.rt.store.accounts.connect(OWNER, 'kick', { access: 'kk_access', refresh: null, scopes: kick, expiresIn: null }, { account_id: '777', login: 'alex_live', name: 'Alex_Live' });
    const set = (body, { as = `ov_token=${userToken({ subjectId: OWNER })}`, token, headers = {} } = {}) => request(api.base, 'PUT', `/api/v1/streams/${definition.id}/channel-info`,
        { body, cookie: token ? undefined : as, token, headers: { Origin: api.base, ...headers } });
    return { api, fake, set, stream: definition.id };
}
const on = (r, platform) => r.body.platforms.find((p) => p.platform === platform);
const patches = (fake) => fake.calls.filter((c) => c.method === 'PATCH');

t('off by default: without OPENRE_CHANNEL_INFO no channel is changed and there is no category search', async () => {
    assert.strictEqual(load({}).channelInfo.enabled, false);
    const { api, fake, set } = await boot({ env: { ...ON, OPENRE_CHANNEL_INFO: 'off' } });
    assert.strictEqual((await set({ title: 'Hello' })).status, 404);
    assert.strictEqual((await request(api.base, 'GET', '/api/v1/categories?q=cs', { cookie: `ov_token=${userToken()}` })).status, 404);
    assert.deepStrictEqual(fake.calls, []);
    await api.close();
});

t('one title, category and tags reach Twitch and Kick, each under its own name for the category', async () => {
    const { api, fake, set } = await boot();
    const r = await set({ title: '  Ranked   games\u0007 with you ', category: 'cs2', tags: ['English', 'no spoilers!', 'english', 'Chill'] });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.tags, ['English', 'nospoilers', 'Chill']);
    assert.deepStrictEqual(r.body.platforms.map((p) => [p.platform, p.state]), [['twitch', 'set'], ['kick', 'set']]);
    assert.deepStrictEqual(on(r, 'twitch').category, { id: '32399', name: 'Counter-Strike' });
    assert.deepStrictEqual(on(r, 'kick').category, { id: '20', name: 'Counter-Strike 2' });
    assert.strictEqual(on(r, 'twitch').message, 'Twitch has the new title, category and tags.');

    const [tw, kk] = patches(fake);
    assert.deepStrictEqual([tw.url, tw.query, tw.body, tw.headers.Authorization, tw.headers['Client-Id']], ['https://api.twitch.tv/helix/channels', { broadcaster_id: '1234' },
        { title: 'Ranked games with you', game_id: '32399', tags: ['English', 'nospoilers', 'Chill'] }, 'Bearer tw_access', 'tw_client']);
    assert.deepStrictEqual([kk.url, kk.body, kk.headers.Authorization], ['https://api.kick.com/public/v1/channels',
        { stream_title: 'Ranked games with you', category_id: 20, custom_tags: ['English', 'nospoilers', 'Chill'] }, 'Bearer kk_access']);
    assert.doesNotMatch(r.text, /tw_access|kk_access/, 'no token in the answer');

    // During the stream: only the title changes; the category and tags stay as they are there.
    fake.calls.length = 0;
    const again = await set({ title: 'Last game' });
    assert.deepStrictEqual(patches(fake).map((c) => c.body), [{ title: 'Last game' }, { stream_title: 'Last game' }]);
    assert.ok(!fake.calls.some((c) => c.method === 'GET'), 'no category looked up when none is asked');
    assert.strictEqual(on(again, 'kick').message, 'Kick has the new title.');
    await api.close();
});

t('a category the platform does not have is never guessed: its own choices come back, and the pick is sent by id', async () => {
    const { api, fake, set } = await boot();
    const r = await set({ title: 'Cat time', category: 'Bongo Cat Game' });
    assert.strictEqual(on(r, 'twitch').state, 'set');
    assert.strictEqual(on(r, 'twitch').category, null);
    assert.deepStrictEqual(on(r, 'twitch').unsure, { asked: 'Bongo Cat Game', choices: [{ id: '1', name: 'Bongo Cat' }, { id: '2', name: 'Bongo Cat Mver' }] });
    assert.match(on(r, 'twitch').message, /^Twitch has the new title\. It has no category called "Bongo Cat Game": pick one of its own\.$/);
    assert.deepStrictEqual(patches(fake)[0].body, { title: 'Cat time' }, 'the title goes, the category stays');

    // Only a category, and unsure: nothing at all is sent there.
    fake.calls.length = 0;
    const only = await set({ category: 'Bongo Cat Game' });
    assert.deepStrictEqual(only.body.platforms.map((p) => p.state), ['unsure', 'unsure']);
    assert.deepStrictEqual(patches(fake), []);

    // The streamer picks Twitch's "Bongo Cat": sent by its id, Kick is left alone.
    fake.calls.length = 0;
    const picked = await set({ category_ids: { twitch: '1' } });
    assert.deepStrictEqual(picked.body.platforms.map((p) => p.state), ['set', 'unchanged']);
    assert.deepStrictEqual(patches(fake).map((c) => [c.url, c.body]), [['https://api.twitch.tv/helix/channels', { game_id: '1' }]]);
    await api.close();
});

t('kick-id-round-trip: a picked Kick id goes out exactly as given, or is refused before anything is written', async () => {
    const { api, fake, set } = await boot();
    for (const id of ['20', '9007199254740991']) {
        fake.calls.length = 0;
        const r = await set({ category_ids: { kick: id } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(on(r, 'kick').category, { id, name: null });
        const sent = patches(fake);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(JSON.stringify(sent[0].body), `{"category_id":${id}}`, 'the same digits go to Kick');
    }
    // Past 2^53 a JSON number names another category (…993 would go out as …992); a leading zero or 0 is no id.
    for (const id of ['9007199254740993', '9007199254740992', '12345678901234567890', '020', '0']) {
        fake.calls.length = 0;
        const r = await set({ title: 'Hello', category_ids: { kick: id } });
        assert.strictEqual(r.status, 400, id);
        assert.strictEqual(r.body.code, 'validation.category_ids');
        assert.deepStrictEqual(fake.calls, [], `nothing at all is sent for ${id}`);
    }
    // Twitch's ids are strings and stay strings, whatever their length.
    fake.calls.length = 0;
    const tw = await set({ category_ids: { twitch: '9007199254740993' } });
    assert.deepStrictEqual(on(tw, 'twitch').category, { id: '9007199254740993', name: null });
    assert.deepStrictEqual(patches(fake).map((c) => c.body), [{ game_id: '9007199254740993' }]);

    // A Kick category whose id has already lost digits in JSON is never offered or sent.
    fake.calls.length = 0;
    fake.answer = (c) => (c.url.endsWith('/public/v2/categories') ? { ok: true, status: 200, json: async () => ({ data: [{ id: 2 ** 53, name: 'Counter-Strike 2' }, { id: 21, name: 'Counter-Strike: Source' }] }) } : null);
    const looked = await set({ category: 'cs2' });
    assert.strictEqual(on(looked, 'kick').state, 'unsure');
    assert.deepStrictEqual(on(looked, 'kick').unsure.choices, [{ id: '21', name: 'Counter-Strike: Source' }]);
    assert.ok(!patches(fake).some((c) => c.url.includes('kick')), 'no Kick write');
    await api.close();

    // Called directly, without the route's check: still no write with a wrong id.
    const calls = [];
    const direct = createChannelInfo({ accounts: { forChannel: async () => ({ account: { token: 't', broadcaster_id: '1' } }) },
        fetchImpl: async (url, init) => { calls.push([url, init.method]); return { ok: true, status: 204, json: async () => ({}) }; } });
    const r = await direct.set(OWNER, { category_ids: { kick: '9007199254740993' } });
    assert.strictEqual(r.platforms.find((p) => p.platform === 'kick').state, 'failed');
    assert.ok(!calls.some(([url]) => url.includes('kick.com')), 'no Kick write');
});

t('a missing right or account says how to get it, and a platform failing stops no other', async () => {
    const { api, fake, set } = await boot({ kick: ['user:read', 'chat:write'] });
    fake.answer = (c) => (c.method === 'PATCH' && c.url.includes('twitch') ? { ok: false, status: 403, json: async () => ({}) } : null);
    const r = await set({ title: 'Hello' });
    assert.deepStrictEqual(r.body.platforms.map((p) => p.state), ['failed', 'no_right']);
    assert.strictEqual(on(r, 'twitch').message, 'Twitch does not let this account change the channel. Nothing changed there.');
    assert.strictEqual(on(r, 'kick').message, 'Kick is connected without the right to change the channel. Connect Kick again and allow it.');
    assert.strictEqual(on(r, 'kick').connect_url, `${api.config.baseUrl}/accounts/kick/connect?for=channel`);
    await api.rt.db.prepare("DELETE FROM connected_accounts WHERE platform = 'kick'").run();
    assert.strictEqual(on(await set({ title: 'Hello' }), 'kick').state, 'not_connected');
    assert.ok(!fake.calls.some((c) => c.url.startsWith('https://api.kick.com')), 'Kick is never called without the right');

    // The connect link asks for the one more right and keeps the ones given.
    assert.ok(PURPOSES.includes('channel'));
    assert.deepStrictEqual(scopesFor('kick', ['chat', 'channel']), ['user:read', 'chat:write', 'channel:write']);
    assert.deepStrictEqual(scopesFor('twitch', ['channel']), ['channel:manage:broadcast']);
    await api.close();
});

t('the streamer, or a service naming the streamer; staff and other people never; bad input refused', async () => {
    const { api, fake, set } = await boot();
    assert.strictEqual((await set({ title: 'x' }, { as: `ov_token=${userToken({ subjectId: OTHER })}` })).status, 404);
    assert.strictEqual((await set({ title: 'x' }, { as: `ov_token=${userToken({ subjectId: OTHER, role: 'admin' })}` })).status, 404);
    const svc = serviceToken('live', ['openre.stream.write']);
    assert.strictEqual((await set({ title: 'x' }, { token: svc })).status, 404, 'a service naming nobody');
    assert.deepStrictEqual(patches(fake), []);
    assert.strictEqual((await set({ title: 'From Live' }, { token: svc, headers: { 'X-OV-Subject': OWNER } })).status, 200);

    for (const [body, code] of [[{}, 'validation.empty'], [{ title: '' }, 'validation.title'], [{ title: 'x'.repeat(141) }, 'validation.title'],
        [{ category_ids: { youtube: '1' } }, 'validation.category_ids'], [{ category_ids: { twitch: '1; DROP' } }, 'validation.category_ids'],
        [{ tags: 'chill' }, 'validation.tags'], [{ category: 5 }, 'validation.category']]) {
        const r = await set(body);
        assert.strictEqual(r.status, 400, JSON.stringify(body));
        assert.strictEqual(r.body.code, code);
    }
    await api.close();
});

t('our one map: other spellings find the category, best match first, with each platform\'s name', async () => {
    assert.deepStrictEqual(search('CSGO')[0], { id: 'counter-strike', name: 'Counter-Strike', twitch: 'Counter-Strike', kick: 'Counter-Strike 2' });
    assert.strictEqual(search('coding')[0].id, 'software');
    assert.deepStrictEqual(search('zzzz'), []);
    assert.deepStrictEqual(cleanTags(Array.from({ length: 15 }, (_, i) => `tag${i}`)).length, 10);
    assert.strictEqual(cleanTags(['a'.repeat(40)])[0].length, 25);
    const { api } = await boot();
    const r = await request(api.base, 'GET', '/api/v1/categories?q=talk', { cookie: `ov_token=${userToken()}` });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.categories.map((c) => c.id), ['just-chatting', 'podcasts']);
    await api.close();
});

t('with ban once from main: one account holds both rights, each feature finds its own, connecting for one keeps the other', async () => {
    assert.deepStrictEqual(PURPOSES, ['chat', 'video', 'moderate', 'channel']);
    assert.deepStrictEqual(scopesFor('twitch', ['moderate', 'channel']), ['moderator:manage:banned_users', 'moderator:manage:chat_messages', 'channel:manage:broadcast']);
    const both = ['user:write:chat', 'moderator:manage:banned_users', 'moderator:manage:chat_messages', 'channel:manage:broadcast'];
    const { api } = await boot({ env: { ...ON, OPENRE_CHAT_MODERATION: 'on' }, twitch: both, kick: null });
    assert.deepStrictEqual((await api.rt.store.accounts.get(OWNER, 'twitch')).can, ['chat', 'moderate', 'channel']);
    assert.strictEqual((await api.rt.store.accounts.forChannel(OWNER, 'twitch')).account.broadcaster_id, '1234');
    assert.strictEqual((await api.rt.store.accounts.forModeration(OWNER, 'twitch')).account.broadcaster_id, '1234');
    // Asking for the channel right again asks for the moderate rights the account already has.
    const start = await request(api.base, 'GET', '/accounts/twitch/connect?for=channel', { cookie: `ov_token=${userToken({ subjectId: OWNER })}` });
    assert.strictEqual(start.status, 302);
    const scope = new URL(start.headers.get('location')).searchParams.get('scope').split(' ');
    for (const s of both.slice(1)) assert.ok(scope.includes(s), s);
    await api.close();
});

t.run();
