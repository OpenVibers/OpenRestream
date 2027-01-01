'use strict';
// Connected accounts (server/accounts): Twitch and Kick connected once with the platform's own sign-in and the least
// right (user:write:chat, chat:write), tokens sealed, renewed by themselves, "connect again" in plain words when the
// platform takes one back, handed to the chat relay as accounts.forDestination; Live's accounts come over sealed with
// a dry run first and numbers only. Fakes of Twitch and Kick only, never the real ones.
const assert = require('assert');
const crypto = require('crypto');
const { bootApi, runtime, request, serviceToken, userToken, manualClock, suite, silent, tmpDir, OWNER, OTHER } = require('./helpers');
const { load } = require('../server/config');
const { createChat } = require('../server/chat');
const { bringFromLive } = require('../scripts/accounts-from-live');

const t = suite('accounts');
const dir = tmpDir();
const ON = { OPENRE_ACCOUNTS: 'on', TWITCH_CLIENT_ID: 'tw_client', TWITCH_CLIENT_SECRET: 'tw_secret', KICK_CLIENT_ID: 'kk_client', KICK_CLIENT_SECRET: 'kk_secret',
    GOOGLE_CLIENT_ID: 'gg_client', GOOGLE_CLIENT_SECRET: 'gg_secret' };
const YT = 'https://www.googleapis.com/auth/youtube';
const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const cookie = (subjectId = OWNER) => `ov_token=${userToken({ subjectId })}`;

/** Twitch's and Kick's sign-in and API as a fake: each call recorded; `renew` decides what a renewal answers. */
function fakePlatforms() {
    const f = { calls: [], n: 0, renew: null, hold: null };
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    f.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const form = Object.fromEntries(new URLSearchParams(String(init.body || '')));
        f.calls.push({ url: `${u.origin}${u.pathname}`, form, headers: init.headers || {} });
        if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/token') {
            if (form.grant_type === 'refresh_token') return json(200, { access_token: `gg_renewed_${++f.n}`, expires_in: 3599, scope: f.googleScope || `${YT}.force-ssl` });
            return json(200, { access_token: 'gg_access_plain', refresh_token: 'gg_refresh_plain', expires_in: 3599, scope: f.googleScope || `${YT}.force-ssl` });
        }
        if (u.pathname === '/youtube/v3/channels') return json(200, { items: [{ id: CHANNEL, snippet: { title: 'Alex Live', customUrl: '@AlexLive' } }] });
        if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/revoke') return json(200, {});
        if (u.pathname === '/oauth2/token' || u.pathname === '/oauth/token') {
            const kick = u.hostname === 'id.kick.com';
            if (form.grant_type === 'refresh_token') {
                if (f.hold) await f.hold;
                return f.renew ? f.renew(form) : json(200, { access_token: `renewed_${++f.n}`, refresh_token: `refresh_${f.n}`, expires_in: 14400, scope: ['user:write:chat'] });
            }
            return json(200, { access_token: kick ? 'kk_access_plain' : 'tw_access_plain', refresh_token: kick ? 'kk_refresh_plain' : 'tw_refresh_plain', expires_in: 14400,
                scope: kick ? 'user:read chat:write' : ['user:write:chat'] });
        }
        if (u.pathname === '/oauth2/validate') return json(200, { client_id: 'tw_client', login: 'alexlive', user_id: '1234', scopes: ['user:write:chat'] });
        if (u.pathname === '/public/v1/users') return json(200, { data: [{ user_id: 777, name: 'Alex_Live' }] });
        if (u.pathname === '/oauth2/revoke' || u.pathname === '/oauth/revoke') return json(200, {});
        return json(404, {});
    };
    return f;
}

/** Start a sign-in and come back from the platform: { start, back }. */
async function connect(api, platform, { next = 'https://openvibe.live/studio/go-live', as = cookie(), state } = {}) {
    const start = await request(api.base, 'GET', `/accounts/${platform}/connect?next=${encodeURIComponent(next)}`, { cookie: as });
    const flow = /ov_account_flow=([^;]+)/.exec(start.headers.get('set-cookie') || '');
    const to = new URL(start.headers.get('location'));
    const back = await request(api.base, 'GET', `/accounts/${platform}/callback?code=the_code&state=${encodeURIComponent(state || to.searchParams.get('state'))}`,
        { cookie: `${as}; ov_account_flow=${flow && flow[1]}` });
    return { start, to, back };
}

t('off by default: no OPENRE_ACCOUNTS, no sign-in pages and no accounts API', async () => {
    assert.strictEqual(load({}).accounts.enabled, false);
    const api = await bootApi({ dir, fetchImpl: fakePlatforms().fetch });
    assert.strictEqual((await request(api.base, 'GET', '/accounts/twitch/connect', { cookie: cookie() })).status, 404);
    assert.strictEqual((await request(api.base, 'GET', '/api/v1/accounts', { cookie: cookie() })).status, 404);
    await api.close();
});

t('a platform that refuses the sign-in: our own page in plain words, never a 502 (Cloudflare shows its own page over that)', async () => {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env: ON, fetchImpl: async (url, init) => (/\/oauth2?\/token$/.test(new URL(url).pathname)
        ? { ok: false, status: 500, json: async () => ({}) } : fake.fetch(url, init)) });
    const warn = console.warn, said = [];
    console.warn = (...a) => said.push(a.join(' '));
    try {
        const { back } = await connect(api, 'twitch');
        assert.strictEqual(back.status, 400);
        assert.match(back.text, /Twitch answered with an error \(500\)\. Start it again; nothing changed\./);
    } finally { console.warn = warn; }
    assert.ok(said.some((l) => /twitch sign-in not finished/.test(l)) && !said.join().includes('the_code'), 'the log says it, never the code');
    await api.close();
});

t('a platform whose sign-in is not set up here is not offered: no connect address', async () => {
    const { KICK_CLIENT_SECRET, GOOGLE_CLIENT_ID, ...some } = ON;
    const api = await bootApi({ dir, env: some, fetchImpl: fakePlatforms().fetch });
    const list = await request(api.base, 'GET', '/api/v1/accounts', { cookie: cookie() });
    assert.deepStrictEqual(list.body.accounts.map((a) => [a.platform, a.connect_url]),
        [['twitch', `${api.config.baseUrl}/accounts/twitch/connect`], ['kick', null], ['youtube', null]]);
    await api.close();
});

t('Twitch: the official sign-in with user:write:chat only, back to Live\'s Go live panel, the tokens sealed', async () => {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env: ON, fetchImpl: fake.fetch });
    const signedOut = await request(api.base, 'GET', '/accounts/twitch/connect?next=%2Fstreams');
    assert.strictEqual(signedOut.status, 302);
    assert.strictEqual(signedOut.headers.get('location'), `/auth/login?next=${encodeURIComponent('/accounts/twitch/connect?next=%2Fstreams')}`);

    const { start, to, back } = await connect(api, 'twitch');
    assert.strictEqual(start.status, 302);
    assert.strictEqual(`${to.origin}${to.pathname}`, 'https://id.twitch.tv/oauth2/authorize');
    assert.strictEqual(to.searchParams.get('scope'), 'user:write:chat');
    assert.strictEqual(to.searchParams.get('redirect_uri'), `${api.config.baseUrl}/accounts/twitch/callback`);
    assert.match(start.headers.get('set-cookie'), /HttpOnly/i);
    assert.strictEqual(back.status, 302);
    assert.strictEqual(back.headers.get('location'), 'https://openvibe.live/studio/go-live?connected=twitch');
    const exchange = fake.calls.find((c) => c.form.grant_type === 'authorization_code');
    assert.deepStrictEqual([exchange.form.code, exchange.form.client_secret], ['the_code', 'tw_secret']);

    const row = await api.rt.db.prepare("SELECT * FROM connected_accounts WHERE owner_subject = ? AND platform = 'twitch'").get(OWNER);
    assert.doesNotMatch(JSON.stringify(row), /tw_access_plain|tw_refresh_plain/);
    assert.strictEqual(api.rt.box.open(row.access_enc), 'tw_access_plain');
    const list = await request(api.base, 'GET', '/api/v1/accounts', { cookie: cookie() });
    assert.doesNotMatch(list.text, /plain|_enc/);
    const twitch = list.body.accounts.find((a) => a.platform === 'twitch');
    assert.deepStrictEqual([twitch.state, twitch.login, twitch.can], ['connected', 'alexlive', ['chat']]);
    assert.strictEqual(list.body.accounts.find((a) => a.platform === 'kick').state, 'not_connected');
    // Connecting again for chat keeps what the account could already do (an account brought from Live restreams).
    await api.rt.db.prepare("UPDATE connected_accounts SET scopes = 'channel:read:stream_key' WHERE owner_subject = ?").run(OWNER);
    const again = await request(api.base, 'GET', '/accounts/twitch/connect?for=chat', { cookie: cookie() });
    assert.strictEqual(new URL(again.headers.get('location')).searchParams.get('scope'), 'user:write:chat channel:read:stream_key');
    // Live asks for the person (X-OV-Subject); a service without one is refused.
    const live = await request(api.base, 'GET', '/api/v1/accounts', { token: serviceToken('live', ['openre.stream.read']), headers: { 'X-OV-Subject': OWNER } });
    assert.strictEqual(live.body.accounts[0].state, 'connected');
    assert.strictEqual((await request(api.base, 'GET', '/api/v1/accounts', { token: serviceToken('live', ['openre.stream.read']) })).status, 403);
    await api.close();
});

t('Kick: PKCE, user:read and chat:write only; a stranger\'s next goes home; a wrong state or another person changes nothing', async () => {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env: ON, fetchImpl: fake.fetch });
    const { to, back } = await connect(api, 'kick', { next: 'https://evil.example/steal', as: cookie(OTHER) });
    assert.strictEqual(to.searchParams.get('scope'), 'user:read chat:write');
    const verifier = fake.calls.find((c) => c.form.grant_type === 'authorization_code').form.code_verifier;
    assert.strictEqual(crypto.createHash('sha256').update(verifier).digest('base64url'), to.searchParams.get('code_challenge'));
    assert.strictEqual(back.headers.get('location'), '/?connected=kick');
    assert.strictEqual((await api.rt.store.accounts.get(OTHER, 'kick')).login, 'alex_live');

    const before = fake.calls.length;
    const forged = await connect(api, 'kick', { state: 'not-the-state' });
    assert.strictEqual(forged.back.status, 400);
    assert.match(forged.back.text, /Start it again; nothing changed/);
    const start = await request(api.base, 'GET', '/accounts/kick/connect', { cookie: cookie(OWNER) });
    const flow = /ov_account_flow=([^;]+)/.exec(start.headers.get('set-cookie'))[1];
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const swapped = await request(api.base, 'GET', `/accounts/kick/callback?code=x&state=${state}`, { cookie: `${cookie(OTHER)}; ov_account_flow=${flow}` });
    assert.strictEqual(swapped.status, 400);
    assert.strictEqual(fake.calls.length, before, 'no code was exchanged');
    assert.strictEqual(await api.rt.store.accounts.get(OWNER, 'kick'), null);
    const said = await request(api.base, 'GET', `/accounts/kick/callback?error=access_denied&state=${state}`, { cookie: `${cookie()}; ov_account_flow=${flow}` });
    assert.strictEqual(said.headers.get('location'), '/?connect=cancelled');
    await api.close();
});

async function accountsRuntime(fake, clock = manualClock()) {
    const rt = await runtime({ dir, clock, env: ON, fetchImpl: fake.fetch });
    await rt.db.prepare('DELETE FROM connected_accounts').run();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const who = { account_id: '1234', login: 'alexlive', name: 'AlexLive' };
    await rt.store.accounts.connect(OWNER, 'twitch', { access: 'tw_access_plain', refresh: 'tw_refresh_plain', scopes: ['user:write:chat'], expiresIn: 3600_000 }, who);
    const target = { destination_id: 'dst_1', stream_id: definition.id, platform: 'twitch', room: 'AlexLive' };
    return { rt, clock, target };
}

t('forDestination: the owner\'s own channel only, renewed once a minute before it ends, the old sign-in never written back', async () => {
    const fake = fakePlatforms();
    const { rt, clock, target } = await accountsRuntime(fake);
    const a = await rt.store.accounts.forDestination(target);
    assert.deepStrictEqual(a, { token: 'tw_access_plain', user_id: '1234', login: 'alexlive', broadcaster_id: '1234', moderator: true, can_delete: false });
    assert.strictEqual(await rt.store.accounts.forDestination({ ...target, room: 'someoneelse' }), null);
    assert.strictEqual(await rt.store.accounts.forDestination({ ...target, platform: 'kick' }), null);

    clock.advance(3600_000 - 30_000);
    const both = await Promise.all([rt.store.accounts.forDestination(target), rt.store.accounts.forDestination(target)]);
    assert.deepStrictEqual(both.map((x) => x.token), ['renewed_1', 'renewed_1']);
    assert.strictEqual(fake.calls.filter((c) => c.form.grant_type === 'refresh_token').length, 1);
    assert.strictEqual(fake.calls.find((c) => c.form.grant_type === 'refresh_token').form.refresh_token, 'tw_refresh_plain');

    // A renewal still out when the person connects again: its tokens are neither written over the new sign-in nor
    // handed out (it may have been another account).
    clock.advance(4 * 3600_000);
    let release;
    fake.hold = new Promise((r) => { release = r; });
    const slow = rt.store.accounts.forDestination(target);
    await new Promise((r) => setTimeout(r, 20));
    await rt.store.accounts.connect(OWNER, 'twitch', { access: 'fresh_access', refresh: 'fresh_refresh', scopes: ['user:write:chat'], expiresIn: 3600_000 }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    release();
    assert.strictEqual(await slow, null);
    fake.hold = null;
    assert.strictEqual((await rt.store.accounts.forDestination(target)).token, 'fresh_access');
});

t('a platform that takes the sign-in back: "connect again" in plain words, nothing written as that account', async () => {
    const fake = fakePlatforms();
    const { rt, clock, target } = await accountsRuntime(fake);
    clock.advance(3600_000);
    // A platform that does not answer is tried at the next need: the account stays connected.
    fake.renew = () => { throw new TypeError('fetch failed'); };
    assert.strictEqual(await rt.store.accounts.forDestination(target), null);
    assert.strictEqual((await rt.store.accounts.get(OWNER, 'twitch')).state, 'connected');
    fake.renew = () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) });
    assert.strictEqual(await rt.store.accounts.forDestination(target), null);
    const a = await rt.store.accounts.get(OWNER, 'twitch');
    assert.strictEqual(a.state, 'connect_again');
    assert.strictEqual(a.message, 'Twitch took the sign-in back. Connect Twitch again in Go live.');
    fake.renew = null;
    assert.strictEqual(await rt.store.accounts.forDestination(target), null, 'not renewed again until the person connects');
    assert.strictEqual(fake.calls.filter((c) => c.form.grant_type === 'refresh_token').length, 2);
});

t('the chat relay writes as the connected account (createChat hands it accounts.forDestination)', async () => {
    const fake = fakePlatforms();
    const { rt, target } = await accountsRuntime(fake);
    const got = [];
    const writer = { max: 500, links: false, limits: () => ({ lines: 15, perMs: 30000 }), write: async (d, text, acc) => { got.push({ text, as: acc.login, token: acc.token }); return { id: 'm1' }; } };
    const chat = createChat({ rt: { ...rt, config: { ...rt.config, chat: { ...rt.config.chat, relayOut: true } } }, drivers: {}, writers: { twitch: writer }, log: silent });
    chat.out.sync([{ ...target, session_id: 'ses_1' }]);
    chat.out.offer({ id: 'openvibe:1', stream_id: target.stream_id, born_on: 'openvibe', text: 'hello', writer: { id: 'usr_a', name: 'sam' }, may_go_out: true });
    await chat.out.flush();
    assert.deepStrictEqual(got, [{ text: 'sam (OpenVibe): hello', as: 'alexlive', token: 'tw_access_plain' }]);
});

t('disconnect forgets the account here and at the platform', async () => {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env: ON, fetchImpl: fake.fetch });
    await connect(api, 'twitch');
    const gone = await request(api.base, 'DELETE', '/api/v1/accounts/twitch', { cookie: cookie(), headers: { Origin: api.base } });
    assert.deepStrictEqual(gone.body, { platform: 'twitch', removed: true });
    assert.strictEqual(fake.calls.filter((c) => c.url === 'https://id.twitch.tv/oauth2/revoke').length, 1);
    assert.strictEqual(await api.rt.store.accounts.get(OWNER, 'twitch'), null);
    await api.close();
});

t('Live\'s accounts come over sealed: a dry run first, numbers only, never over one connected here, safe to re-run', async () => {
    const rt = await runtime({ dir, env: ON, fetchImpl: fakePlatforms().fetch });
    await rt.db.prepare('DELETE FROM connected_accounts').run();
    await rt.store.accounts.connect(OTHER, 'twitch', { access: 'here', refresh: null, scopes: ['user:write:chat'], expiresIn: null }, { account_id: '9', login: 'other', name: 'other' });
    const S = 'usr_01J0000000000000000000000C';
    const rows = [
        { platform: 'twitch', platform_user_id: '1', platform_username: 'AlexLive', access_token: 'live_access_plain', refresh_token: 'live_refresh_plain', token_expires_at: Date.now() + 1000, scope: 'channel:read:stream_key', subject_id: OWNER },
        { platform: 'kick', platform_user_id: '2', platform_username: 'alex', access_token: 'k', refresh_token: 'r', token_expires_at: null, scope: 'user:read channel:read streamkey:read', subject_id: S },
        { platform: 'twitch', platform_user_id: '3', platform_username: 'x', access_token: 'a', refresh_token: null, token_expires_at: null, scope: '', subject_id: OTHER },
        { platform: 'twitch', platform_user_id: '4', platform_username: 'y', access_token: 'a', refresh_token: null, token_expires_at: null, scope: '', subject_id: null },
        { platform: 'youtube', platform_user_id: 'UC1', platform_username: 'z', access_token: 'a', refresh_token: 'r', token_expires_at: null, scope: '', subject_id: OWNER },
    ];
    const liveDb = { prepare: () => ({ all: async () => rows }) };
    const dry = await bringFromLive({ liveDb, accounts: rt.store.accounts, apply: false });
    assert.deepStrictEqual(dry, { seen: 5, brought: 2, already_here: 1, no_subject: 1, no_token: 1, can_chat: 0, can_read: 0, can_video: 2 });
    assert.strictEqual((await rt.db.prepare('SELECT count(*) AS n FROM connected_accounts').get()).n, 1, 'a dry run writes nothing');
    assert.deepStrictEqual(await bringFromLive({ liveDb, accounts: rt.store.accounts, apply: true }), dry);
    const row = await rt.db.prepare("SELECT * FROM connected_accounts WHERE owner_subject = ? AND platform = 'twitch'").get(OWNER);
    assert.doesNotMatch(JSON.stringify(row), /live_access_plain|live_refresh_plain/);
    assert.deepStrictEqual([row.source, rt.box.open(row.refresh_enc), (await rt.store.accounts.get(OWNER, 'twitch')).can], ['live', 'live_refresh_plain', ['video']]);
    assert.strictEqual(rt.box.open((await rt.db.prepare("SELECT access_enc FROM connected_accounts WHERE owner_subject = ? AND platform = 'twitch'").get(OTHER)).access_enc), 'here');
    assert.strictEqual((await bringFromLive({ liveDb, accounts: rt.store.accounts, apply: true })).already_here, 3);
});

t('YouTube: Google\'s sign-in with youtube.force-ssl for chat (offline, PKCE), the channel is who, only its own chat is written', async () => {
    const fake = fakePlatforms();
    const api = await bootApi({ dir, env: ON, fetchImpl: fake.fetch });
    await api.rt.db.prepare('DELETE FROM connected_accounts').run();
    const { to, back } = await connect(api, 'youtube');
    assert.strictEqual(`${to.origin}${to.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.strictEqual(to.searchParams.get('scope'), `${YT}.force-ssl`);
    assert.deepStrictEqual(['access_type', 'prompt'].map((k) => to.searchParams.get(k)), ['offline', 'consent']);
    const exchange = fake.calls.find((c) => c.form.grant_type === 'authorization_code');
    assert.strictEqual(crypto.createHash('sha256').update(exchange.form.code_verifier).digest('base64url'), to.searchParams.get('code_challenge'));
    assert.strictEqual(back.headers.get('location'), 'https://openvibe.live/studio/go-live?connected=youtube');
    const row = await api.rt.db.prepare("SELECT * FROM connected_accounts WHERE owner_subject = ? AND platform = 'youtube'").get(OWNER);
    assert.doesNotMatch(JSON.stringify(row), /gg_access_plain|gg_refresh_plain/);
    const list = await request(api.base, 'GET', '/api/v1/accounts', { cookie: cookie() });
    const yt = list.body.accounts.find((a) => a.platform === 'youtube');
    // force-ssl reads the chat too; the stream key needs readonly, which force-ssl carries.
    assert.deepStrictEqual([yt.state, yt.login, yt.name, yt.can], ['connected', 'alexlive', 'Alex Live', ['chat', 'read', 'video']]);
    // Reading only: the read-only right, nothing more; a right YouTube has none of here is left out.
    await api.rt.db.prepare('DELETE FROM connected_accounts').run();
    const read = await request(api.base, 'GET', '/accounts/youtube/connect?for=read,moderate', { cookie: cookie() });
    assert.strictEqual(new URL(read.headers.get('location')).searchParams.get('scope'), `${YT}.readonly`);
    await connect(api, 'youtube');

    const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    const target = { destination_id: 'dst_yt', stream_id: definition.id, platform: 'youtube', room: CHANNEL };
    const a = await api.rt.store.accounts.forDestination(target);
    assert.deepStrictEqual([a.token, a.user_id, a.broadcaster_id], ['gg_access_plain', CHANNEL, CHANNEL]);
    assert.strictEqual(await api.rt.store.accounts.forReading(target), 'gg_access_plain');
    // Another channel is never written in nor read as them, not even one whose id only differs in case.
    for (const room of ['UCsomeoneelse0000000000', CHANNEL.toLowerCase(), 'alexlive']) {
        assert.strictEqual(await api.rt.store.accounts.forDestination({ ...target, room }), null);
        assert.strictEqual(await api.rt.store.accounts.forReading({ ...target, room }), null);
    }
    // Reading only (youtube.readonly): read, never write.
    await api.rt.db.prepare(`UPDATE connected_accounts SET scopes = '${YT}.readonly' WHERE owner_subject = ?`).run(OWNER);
    assert.strictEqual(await api.rt.store.accounts.forDestination(target), null);
    assert.strictEqual(await api.rt.store.accounts.forReading(target), 'gg_access_plain');
    assert.strictEqual(await api.rt.store.accounts.forReading({ ...target, platform: 'twitch' }), null, 'Twitch and Kick chats are read without a sign-in');

    const gone = await request(api.base, 'DELETE', '/api/v1/accounts/youtube', { cookie: cookie(), headers: { Origin: api.base } });
    assert.strictEqual(gone.body.removed, true);
    assert.strictEqual(fake.calls.filter((c) => c.url === 'https://oauth2.googleapis.com/revoke').length, 1);
    await api.close();
});

t('Live\'s YouTube connections come over with the whole youtube right: chat, reading and the key at once', async () => {
    const rt = await runtime({ dir, env: ON, fetchImpl: fakePlatforms().fetch });
    await rt.db.prepare('DELETE FROM connected_accounts').run();
    const rows = [{ platform: 'youtube', platform_user_id: CHANNEL, platform_username: 'Alex Live', access_token: 'yt_live_plain', refresh_token: 'yt_refresh_plain', token_expires_at: null, scope: YT, subject_id: OWNER }];
    const liveDb = { prepare: () => ({ all: async () => rows }) };
    assert.deepStrictEqual(await bringFromLive({ liveDb, accounts: rt.store.accounts, apply: true }),
        { seen: 1, brought: 1, already_here: 0, no_subject: 0, no_token: 0, can_chat: 1, can_read: 1, can_video: 1 });
    const a = await rt.store.accounts.get(OWNER, 'youtube');
    assert.deepStrictEqual([a.login, a.name, a.can], [null, 'Alex Live', ['chat', 'read', 'video']]);
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    assert.strictEqual(await rt.store.accounts.forReading({ destination_id: 'd', stream_id: definition.id, platform: 'youtube', room: CHANNEL }), 'yt_live_plain');
});

t('a writer that gets 401 marks that sign-in "connect again" at once; a newer connect is never marked', async () => {
    const fake = fakePlatforms();
    const { rt, target } = await accountsRuntime(fake);
    const writer = { max: 500, links: false, limits: () => ({ lines: 15, perMs: 30000 }),
        write: async () => { throw Object.assign(new Error('Twitch no longer accepts the sign-in. Connect Twitch again in Go live.'), { signInGone: true }); } };
    const chat = createChat({ rt: { ...rt, config: { ...rt.config, chat: { ...rt.config.chat, relayOut: true } } }, drivers: {}, writers: { twitch: writer }, log: silent });
    chat.out.sync([{ ...target, session_id: 'ses_1' }]);
    for (const n of [1, 2]) chat.out.offer({ id: `openvibe:${n}`, stream_id: target.stream_id, born_on: 'openvibe', text: `hello ${n}`, writer: { id: 'usr_a', name: 'sam' }, may_go_out: true });
    await chat.out.flush();
    const a = await rt.store.accounts.get(OWNER, 'twitch');
    assert.deepStrictEqual([a.state, a.message], ['connect_again', 'Twitch no longer accepts the sign-in. Connect Twitch again in Go live.']);
    assert.strictEqual(await rt.store.accounts.forDestination(target), null);
    assert.strictEqual(fake.calls.filter((c) => c.form.grant_type === 'refresh_token').length, 0, 'marked without waiting for a renewal');
    const status = chat.out.status().find((d) => d.destination_id === target.destination_id);
    assert.match(status.error, /Connect Twitch again/);

    // An account handed out before the person connected again: its 401 leaves the new sign-in alone.
    await rt.store.accounts.connect(OWNER, 'twitch', { access: 'fresh', refresh: null, scopes: ['user:write:chat'], expiresIn: null }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    const old = await rt.store.accounts.forDestination(target);
    await rt.store.accounts.connect(OWNER, 'twitch', { access: 'newer', refresh: null, scopes: ['user:write:chat'], expiresIn: null }, { account_id: '1234', login: 'alexlive', name: 'AlexLive' });
    assert.strictEqual(await rt.store.accounts.refused(old), false);
    assert.strictEqual((await rt.store.accounts.get(OWNER, 'twitch')).state, 'connected');
    assert.strictEqual(await rt.store.accounts.refused({ token: 'made up' }), false);
    // Renewed since it was handed out: the 401 was the old token's, the renewed one is tried next.
    const before = await rt.store.accounts.forDestination(target);
    await rt.db.prepare("UPDATE connected_accounts SET access_enc = ? WHERE owner_subject = ? AND platform = 'twitch'").run(rt.box.seal('renewed_meanwhile'), OWNER);
    assert.strictEqual(await rt.store.accounts.refused(before), false);
    assert.strictEqual((await rt.store.accounts.get(OWNER, 'twitch')).state, 'connected');
});

t('with accounts on, YouTube chat is read with the official liveChat API as the owner\'s connected account', async () => {
    const fake = fakePlatforms();
    const rt = await runtime({ dir, env: { ...ON, OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_PLATFORMS: 'youtube' }, fetchImpl: fake.fetch });
    await rt.db.prepare('DELETE FROM connected_accounts').run();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    await rt.store.accounts.connect(OWNER, 'youtube', { access: 'yt_read_plain', refresh: null, scopes: [`${YT}.readonly`], expiresIn: null }, { account_id: CHANNEL, login: 'alexlive', name: 'Alex Live' });
    const asked = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        asked.push({ url: String(url), auth: (init.headers || {}).Authorization || null });
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
    };
    let chat;
    try {
        chat = createChat({ rt, writers: {}, log: silent });
        chat.sync([{ session_id: 'ses_1', stream_id: definition.id, destination_id: 'dst_yt', platform: 'youtube', room: CHANNEL }]);
        for (let i = 0; i < 50 && !asked.length; i++) await new Promise((r) => setTimeout(r, 10));
    } finally {
        globalThis.fetch = real;
        if (chat) chat.stopAll();
    }
    assert.match(asked[0].url, /^https:\/\/www\.googleapis\.com\/youtube\/v3\/liveBroadcasts\?/);
    assert.strictEqual(asked[0].auth, 'Bearer yt_read_plain');
    assert.ok(!asked.some((c) => c.url.startsWith('https://www.youtube.com/')), 'the public page is not scraped');
});

t.run();
