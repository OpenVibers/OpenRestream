'use strict';
// One post when you go live (server/live-post, OPENRE_LIVE_POST): off by default and off for each person until they
// switch a place on; then a public stream that goes live is posted once to their Mastodon, Bluesky or Nostr (picture,
// their words, the link) and edited, taken away or kept at the end. Fakes only: a Mastodon server, a Bluesky directory,
// PDS and sign-in server behind an injected fetch, and a Nostr relay and remote signer on loopback. Nothing real.
const assert = require('assert');
const crypto = require('crypto');
const net = require('net');
const WebSocket = require('ws');
const { schnorr } = require('@noble/curves/secp256k1');
const { bootApi, request, userToken, serviceToken, manualClock, suite, OWNER, OTHER, tmpDir } = require('./helpers');
const { load } = require('../server/config');
const { createCoordinator } = require('../server/coordinator');
const { createLivePoster } = require('../server/live-post');
const { createMastodon, serverOf } = require('../server/live-post/mastodon');
const { createBluesky, tidOf } = require('../server/live-post/bluesky');
const nostr = require('../server/live-post/nostr');
const { createSafeFetch } = require('../server/live-post/web');

const t = suite('live-post');
const dir = tmpDir();
const ON = { OPENRE_LIVE_POST: 'on', OPENRE_LIVE_POST_PLC_URL: 'https://plc.test' };
const NEXT = 'https://openvibe.live/studio/go-live';
const LINK = 'https://openvibe.live/@streamer';
const THUMB = 'https://media.example/live/thumb.jpg';
const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const cookie = (subjectId = OWNER) => `ov_token=${userToken({ subjectId })}`;
const hex = (b) => Buffer.from(b).toString('hex');
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A DPoP proof as a server checks it: signed by the key in its header, for this method and address. */
function checkProof(jwt, method, url, token) {
    const [h, b, s] = jwt.split('.');
    const head = JSON.parse(Buffer.from(h, 'base64url'));
    const body = JSON.parse(Buffer.from(b, 'base64url'));
    const key = crypto.createPublicKey({ key: head.jwk, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${b}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')), 'a DPoP proof that does not verify');
    assert.deepStrictEqual([head.typ, head.alg, body.htm, body.htu], ['dpop+jwt', 'ES256', method, url]);
    assert.ok(!head.jwk.d, 'the private key in a proof');
    if (token) assert.strictEqual(body.ath, crypto.createHash('sha256').update(token).digest('base64url'));
    return { head, body };
}

/** Mastodon (social.example), the Bluesky world and our own Media's thumbnail, as one fetch. */
function fakeWeb() {
    // masto: who the next Mastodon sign-in is (its token names the account); lose: requests done but whose answer is
    // lost (the connection drops after the server did it); onPicture: runs while our thumbnail is being fetched.
    const f = { calls: [], statuses: new Map(), records: new Map(), keys: new Set(), fail: {}, lose: {}, idem: new Map(), owners: new Map(),
        masto: 'masto_token', accounts: { masto_token: { id: '109', username: 'alex', display_name: 'Alex' }, masto_token_b: { id: '207', username: 'bo', display_name: 'Bo' } } };
    const lost = () => { throw Object.assign(new Error('no answer in time'), { name: 'TimeoutError' }); };
    f.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const method = init.method || 'GET';
        const headers = init.headers || {};
        const text = init.body == null ? '' : Buffer.isBuffer(init.body) ? init.body.toString('latin1') : String(init.body);
        const form = /urlencoded/.test(headers['Content-Type'] || '') ? Object.fromEntries(new URLSearchParams(text)) : null;
        const body = /json/.test(headers['Content-Type'] || '') ? JSON.parse(text) : null;
        const call = { method, host: u.host, path: u.pathname, headers, form, body, raw: text };
        f.calls.push(call);
        const key = `${method} ${u.host}${u.pathname}`;
        if (f.fail[key] && f.fail[key]-- > 0) return json(500, { error: 'InternalServerError' });
        const answer = await f.answer(u, key, method, headers, form, body);
        if (answer.ok && f.lose[key] && f.lose[key]-- > 0) lost();
        return answer;
    };
    f.answer = async (u, key, method, headers, form, body) => {
        const url = u.href;
        if (u.host === 'media.example') {
            if (f.onPicture) await f.onPicture();
            return new Response(Buffer.from('JPEGBYTES'), { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        if (u.host === 'social.example') {
            if (key.endsWith('/api/v1/apps')) return json(200, { client_id: `app_${f.calls.filter((c) => c.path === '/api/v1/apps').length}`, client_secret: 'app_secret' });
            if (key.endsWith('/oauth/token')) return json(200, { access_token: f.masto, token_type: 'Bearer', scope: form.scope });
            if (key.endsWith('/oauth/revoke')) return json(200, {});
            const token = String(headers.Authorization || '').replace(/^Bearer /, '');
            if (!f.accounts[token]) return json(401, { error: 'The access token is invalid' });
            if (key.endsWith('/api/v1/accounts/verify_credentials')) return json(200, f.accounts[token]);
            if (key.endsWith('/api/v2/media')) return json(200, { id: 'media_1' });
            if (key.endsWith('/api/v1/statuses')) {
                const k = `${token} ${headers['Idempotency-Key']}`;
                if (!f.idem.has(k)) { f.idem.set(k, `s${f.idem.size + 1}`); f.statuses.set(f.idem.get(k), body); f.owners.set(f.idem.get(k), token); }
                return json(200, { id: f.idem.get(k), url: `https://social.example/@${f.accounts[token].username}/${f.idem.get(k)}` });
            }
            const s = /^\/api\/v1\/statuses\/(\w+)$/.exec(u.pathname);
            // Only its author changes a post: anybody else's is not found.
            if (s && f.owners.get(s[1]) !== token) return json(404, { error: 'Record not found' });
            if (s && method === 'PUT') { f.statuses.set(s[1], body); return json(200, { id: s[1] }); }
            if (s && method === 'DELETE') { f.statuses.delete(s[1]); return json(200, {}); }
        }
        if (url === `https://plc.test/${DID}`) return json(200, { id: DID, alsoKnownAs: ['at://alex.bsky.example'], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] });
        if (url === 'https://pds.example/.well-known/oauth-protected-resource') return json(200, { authorization_servers: ['https://auth.example'] });
        if (url === 'https://auth.example/.well-known/oauth-authorization-server') return json(200, { issuer: 'https://auth.example', pushed_authorization_request_endpoint: 'https://auth.example/oauth/par',
            authorization_endpoint: 'https://auth.example/oauth/authorize', token_endpoint: 'https://auth.example/oauth/token', revocation_endpoint: 'https://auth.example/oauth/revoke' });
        if (u.host === 'auth.example' || u.host === 'pds.example') {
            const { head, body: proof } = checkProof(headers.DPoP, method, `${u.origin}${u.pathname}`, u.host === 'pds.example' ? 'bs_access' : null);
            f.keys.add(head.jwk.x);
            // Each server asks once for a nonce of its own, as atproto's do.
            const nonce = u.host === 'auth.example' ? 'as-nonce' : 'pds-nonce';
            if (proof.nonce !== nonce) return u.host === 'auth.example' ? json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': nonce })
                : json(401, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': nonce, 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"' });
            if (u.pathname === '/oauth/par') { f.par = form; return json(201, { request_uri: 'urn:ietf:params:oauth:request_uri:req-1', expires_in: 300 }); }
            if (u.pathname === '/oauth/token') { f.token = form; return json(200, { access_token: 'bs_access', token_type: 'DPoP', refresh_token: 'bs_refresh', expires_in: 3600, scope: 'atproto', sub: DID }); }
            if (u.pathname === '/oauth/revoke') return json(200, {});
            if (headers.Authorization !== 'DPoP bs_access') return json(401, { error: 'invalid_token' });
            if (u.pathname.endsWith('uploadBlob')) return json(200, { blob: { $type: 'blob', ref: { $link: 'bafkthumb' }, mimeType: headers['Content-Type'], size: 9 } });
            if (u.pathname.endsWith('createRecord')) {
                if (f.records.has(body.rkey)) return json(400, { error: 'InvalidRequest', message: 'Record already exists' });
                f.records.set(body.rkey, body.record);
                return json(200, { uri: `at://${DID}/app.bsky.feed.post/${body.rkey}`, cid: 'bafyrec' });
            }
            if (u.pathname.endsWith('deleteRecord')) { f.records.delete(body.rkey); return json(200, {}); }
        }
        return json(404, {});
    };
    f.resolveTxt = async (name) => (name === '_atproto.alex.bsky.example' ? [[`did=${DID}`]] : []);
    return f;
}

/** A Nostr relay on loopback: keeps events, answers REQ, sends each new event to the subscriptions it matches. */
async function fakeRelay() {
    const wss = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const r = { events: [], url: `ws://127.0.0.1:${wss.address().port}`, subs: new Set() };
    const fits = (f, e) => (!f.kinds || f.kinds.includes(e.kind)) && (!f['#p'] || e.tags.some((x) => x[0] === 'p' && f['#p'].includes(x[1])));
    wss.on('connection', (ws) => ws.on('message', (data) => {
        const m = JSON.parse(data);
        if (m[0] === 'REQ') { r.subs.add({ ws, id: m[1], f: m[2] }); ws.send(JSON.stringify(['EOSE', m[1]])); }
        if (m[0] === 'EVENT') {
            const ok = nostr.valid(m[1]);
            ws.send(JSON.stringify(['OK', m[1].id, ok, ok ? '' : 'invalid: bad signature']));
            if (!ok) return;
            r.events.push(m[1]);
            for (const s of r.subs) if (s.ws.readyState === 1 && fits(s.f, m[1])) s.ws.send(JSON.stringify(['EVENT', s.id, m[1]]));
        }
    }));
    r.close = () => new Promise((res) => { for (const c of wss.clients) c.terminate(); wss.close(res); });
    return r;
}

/** The person's remote signer (NIP-46): its own transport key, and the person's key it never lets go of. */
async function fakeSigner(relay) {
    const s = { sk: crypto.randomBytes(32), userSk: crypto.randomBytes(32), secret: 'bunker-secret', tamper: false, asked: [] };
    s.pk = hex(schnorr.getPublicKey(s.sk));
    s.userPk = hex(schnorr.getPublicKey(s.userSk));
    s.bunker = `bunker://${s.pk}?relay=${encodeURIComponent(relay.url)}&secret=${s.secret}`;
    const ws = new WebSocket(relay.url);
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify(['REQ', 'signer', { kinds: [24133], '#p': [s.pk] }]));
    ws.on('message', (data) => {
        const m = JSON.parse(data);
        if (m[0] !== 'EVENT' || m[2].pubkey === s.pk) return;
        const key = nostr.conversationKey(s.sk, m[2].pubkey);
        const req = JSON.parse(nostr.decrypt(m[2].content, key));
        s.asked.push(req.method);
        let result;
        let error;
        if (req.method === 'connect') { s.rights = req.params[2]; if (req.params[1] === s.secret) result = 'ack'; else error = 'wrong secret'; }
        if (req.method === 'get_public_key') result = s.userPk;
        if (req.method === 'sign_event') {
            const e = JSON.parse(req.params[0]);
            result = JSON.stringify(nostr.signWith(s.userSk, s.tamper ? { ...e, content: 'something else' } : e));
        }
        ws.send(JSON.stringify(['EVENT', nostr.signWith(s.sk, { kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', m[2].pubkey]],
            content: nostr.encrypt(JSON.stringify({ id: req.id, result, error }), key) })]));
    });
    s.close = () => ws.terminate();
    return s;
}

async function setup(env = {}) {
    const clock = manualClock();
    const fake = fakeWeb();
    const relay = await fakeRelay();
    const signer = await fakeSigner(relay);
    const drivers = {};
    const api = await bootApi({ env: { ...ON, ...env }, dir, clock, livePostDrivers: drivers });
    for (const table of ['live_posts', 'live_post_places', 'live_post_apps', 'output_logs', 'outputs', 'recordings', 'ingest_sessions', 'destinations', 'stream_definitions', 'workers', 'leases']) {
        await api.rt.db.prepare(`DELETE FROM ${table}`).run();
    }
    Object.assign(drivers, {
        mastodon: createMastodon({ config: api.config, apps: api.rt.store.livePost.apps, fetchImpl: fake.fetch }),
        bluesky: createBluesky({ config: api.config, fetchImpl: fake.fetch, resolveTxt: fake.resolveTxt, clock }),
        nostr: nostr.createNostr({ tls: false, isAllowed: () => true, answerMs: 3000 }),
        fetchImpl: fake.fetch,
    });
    const coordinator = createCoordinator({ rt: api.rt, media: null, log: { log() {}, warn() {}, error() {} }, livePost: createLivePoster({ rt: api.rt, drivers }) });
    const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await api.rt.store.workers.ready(w.id);
    const worker = await api.rt.store.workers.get(w.id);
    let slots = 0;
    const stream = async ({ visibility = 'public', linked = true } = {}) => {
        const { definition, key } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Speedrun night', playback_visibility: visibility });
        if (linked) {
            await api.rt.store.definitions.addRef(definition.id, { service: 'live', type: 'managed_stream', id: String(++slots), label: LINK });
            await api.rt.db.prepare('UPDATE stream_definitions SET mirror_to_live = 1 WHERE id = ?').run(definition.id);
        }
        return { definition, key };
    };
    const goLive = async (s, { thumb = THUMB } = {}) => {
        const a = await api.rt.store.sessions.admit({ definition: s.definition, key: s.key, protocol: 'rtmp', worker });
        await api.rt.store.sessions.transition(a.session.id, 'live');
        if (thumb) await api.rt.store.sessions.setThumbnail(a.session.id, thumb);
        return a.session.id;
    };
    const end = async (sid) => { await api.rt.store.sessions.transition(sid, 'ending'); await api.rt.store.sessions.transition(sid, 'ended'); };
    // The ingest worker is alive at each tick (its heartbeat renews its sessions' leases), however far the clock moved.
    const tick = async () => { await api.rt.store.workers.heartbeat(w.id); await coordinator.tick(); await coordinator.livePost.flush(); };
    const send = (method, path, body, as = cookie()) => request(api.base, method, path, { cookie: as, body, headers: { Origin: api.base } });
    const posts = async () => (await send('GET', '/api/v1/live-post')).body.recent;
    const close = async () => { await coordinator.stop(); signer.close(); await relay.close(); await api.close(); };
    return { api, clock, fake, relay, signer, coordinator, stream, goLive, end, tick, send, posts, close };
}

/** The browser's way through a sign-in at the person's own server and back. */
async function signIn(s, place, q) {
    const start = await request(s.api.base, 'GET', `/live-post/${place}/connect?${q}&next=${encodeURIComponent(NEXT)}`, { cookie: cookie() });
    assert.strictEqual(start.status, 302, start.text);
    const flow = /ov_live_post_flow=([^;]+)/.exec(start.headers.get('set-cookie') || '')[1];
    const to = new URL(start.headers.get('location'));
    const state = place === 'mastodon' ? to.searchParams.get('state') : s.fake.par.state;
    const back = await request(s.api.base, 'GET', `/live-post/${place}/callback?code=the_code&state=${state}${place === 'bluesky' ? '&iss=https%3A%2F%2Fauth.example' : ''}`,
        { cookie: `${cookie()}; ov_live_post_flow=${flow}` });
    return { start, flow, to, back };
}

t('off by default: no switch, no routes, no poster', async () => {
    assert.strictEqual(load({}).livePost.enabled, false);
    const api = await bootApi({ dir });
    assert.strictEqual((await request(api.base, 'GET', '/api/v1/live-post', { cookie: cookie() })).status, 404);
    assert.strictEqual((await request(api.base, 'GET', '/live-post/mastodon/connect?server=social.example', { cookie: cookie() })).status, 404);
    assert.strictEqual(createCoordinator({ rt: api.rt, media: null }).livePost, null);
    await api.close();
});

t('NIP-44 v2: the spec\'s own vector, its padding, and a changed message refused', () => {
    const one = Buffer.from(`${'0'.repeat(63)}1`, 'hex');
    const key = nostr.conversationKey(one, hex(schnorr.getPublicKey(Buffer.from(`${'0'.repeat(63)}2`, 'hex'))));
    assert.strictEqual(key.toString('hex'), 'c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d');
    const p = nostr.encrypt('a', key, one);
    assert.strictEqual(p, 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAjD35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb');
    assert.strictEqual(nostr.decrypt(p, key), 'a');
    assert.deepStrictEqual([1, 32, 33, 100, 257, 1000].map(nostr.paddedLength), [32, 32, 64, 128, 320, 1024]);
    const b = Buffer.from(p, 'base64');
    b[40] ^= 1;
    assert.throws(() => nostr.decrypt(b.toString('base64'), key), /mac/);
});

t('only public servers: addresses as numbers, private answers and plain http are never contacted', async () => {
    let connections = 0;
    const trap = net.createServer((c) => { connections++; c.destroy(); });
    await new Promise((r) => trap.listen(0, '127.0.0.1', r));
    const port = trap.address().port;
    const safe = createSafeFetch({ lookup: (host, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]) });
    for (const url of [`https://sneaky.example:${port}/x`, `https://127.0.0.1:${port}/`, 'https://10.0.0.8/', 'http://social.example/', 'https://localhost/', 'https://user:pw@social.example/']) {
        await assert.rejects(safe(url), (err) => err.plain === true, url);
    }
    assert.strictEqual(connections, 0);
    await new Promise((r) => trap.close(r));
    assert.deepStrictEqual(['mastodon.social', '@alex@Mastodon.Social', 'https://social.example/@alex'].map(serverOf), ['https://mastodon.social', 'https://mastodon.social', 'https://social.example']);
    assert.deepStrictEqual(['localhost', 'http://social.example', 'https://10.0.0.1', 'social.example:8443', 'nodot'].map(serverOf), [null, null, null, null, null]);
    assert.strictEqual(nostr.relayAddress('ws://relay.example'), null);
    assert.strictEqual(nostr.relayAddress('wss://10.1.2.3'), null);
    assert.strictEqual(nostr.relayAddress('wss://relay.example'), 'wss://relay.example');
    assert.strictEqual(nostr.parseBunker('bunker://abc?relay=wss://relay.example'), null);
    assert.strictEqual(nostr.parseBunker(`bunker://${'a'.repeat(64)}?relay=wss://127.0.0.1`), null);
});

t('Mastodon: our app once a server, sign-in with PKCE, off until switched on, one post with picture and link, edited at the end', async () => {
    const s = await setup();
    const { start, to, back } = await signIn(s, 'mastodon', 'server=social.example');
    assert.match(start.headers.get('set-cookie'), /HttpOnly/i);
    assert.strictEqual(`${to.origin}${to.pathname}`, 'https://social.example/oauth/authorize');
    assert.strictEqual(to.searchParams.get('scope'), 'profile write:statuses write:media');
    assert.strictEqual(to.searchParams.get('code_challenge_method'), 'S256');
    assert.strictEqual(back.headers.get('location'), `${NEXT}?connected=mastodon`);
    const token = s.fake.calls.find((c) => c.path === '/oauth/token').form;
    assert.strictEqual(crypto.createHash('sha256').update(token.code_verifier).digest('base64url'), to.searchParams.get('code_challenge'));
    await signIn(s, 'mastodon', 'server=social.example');
    assert.strictEqual(s.fake.calls.filter((c) => c.path === '/api/v1/apps').length, 1, 'one app a server');

    const list = await s.send('GET', '/api/v1/live-post');
    assert.doesNotMatch(list.text, /masto_token|app_secret|_enc/);
    const m = list.body.places.find((p) => p.place === 'mastodon');
    assert.deepStrictEqual([m.state, m.handle, m.on, m.at_end_choices], ['connected', '@alex@social.example', false, ['edit', 'delete', 'keep']]);
    const row = await s.api.rt.db.prepare('SELECT * FROM live_post_places').get();
    assert.doesNotMatch(JSON.stringify(row), /masto_token/);

    // Connected but not switched on: a go-live posts nothing.
    const a = await s.stream();
    await s.end(await s.goLive(a));
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 0);

    assert.strictEqual((await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, words: 'x'.repeat(251) })).status, 400);
    const set = await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, words: 'Speedrun night! Come say hi', end_words: 'That was fun, the recording is up' });
    assert.deepStrictEqual([set.status, set.body.on, set.body.at_end], [200, true, 'edit']);
    assert.strictEqual((await s.send('GET', '/api/v1/live-post', undefined, cookie(OTHER))).body.places[0].state, 'not_connected', 'nobody else sees it');
    s.clock.advance(1000);
    const sid = await s.goLive(a);
    await s.tick();
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 1, 'once');
    const post = s.fake.statuses.get('s1');
    assert.deepStrictEqual(post, { status: `Speedrun night! Come say hi\n\n${LINK}`, media_ids: ['media_1'], visibility: 'public' });
    const upload = s.fake.calls.find((c) => c.path === '/api/v2/media');
    assert.match(upload.raw, /JPEGBYTES/);
    assert.match(upload.raw, /name="description"\r\n\r\nSpeedrun night\r\n/);
    assert.strictEqual(s.fake.calls.find((c) => c.path === '/api/v1/statuses').headers['Idempotency-Key'], `openre-${sid}`);
    assert.deepStrictEqual((await s.posts())[0], { session_id: sid, place: 'mastodon', state: 'posted', url: 'https://social.example/@alex/s1', message: null, at: (await s.posts())[0].at });

    await s.end(sid);
    await s.tick();
    assert.deepStrictEqual(s.fake.statuses.get('s1'), { status: `That was fun, the recording is up\n\n${LINK}`, media_ids: ['media_1'] });
    assert.strictEqual((await s.posts())[0].state, 'ended');

    // Taken away at the end, when that is the choice; a 401 says "connect again" in plain words.
    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, at_end: 'delete' });
    const sid2 = await s.goLive(a);
    await s.tick();
    await s.end(sid2);
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 1);
    assert.strictEqual((await s.posts())[0].state, 'removed');
    const gone = await s.send('DELETE', '/api/v1/live-post/mastodon');
    assert.strictEqual(gone.body.removed, true);
    assert.strictEqual(s.fake.calls.at(-1).path, '/oauth/revoke');
    await s.close();
});

t('what is never posted: an unlisted stream, one with no public page, one live before the switch, one switched off', async () => {
    const s = await setup();
    await signIn(s, 'mastodon', 'server=social.example');
    const early = await s.stream();
    const earlySid = await s.goLive(early);
    s.clock.advance(1000);
    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true });
    const hidden = await s.goLive(await s.stream({ visibility: 'unlisted' }));
    const unlinked = await s.goLive(await s.stream({ linked: false }));
    await s.tick();
    await s.tick(); // one at a time a person and place
    assert.strictEqual(s.fake.statuses.size, 0);
    const why = Object.fromEntries((await s.posts()).map((p) => [p.session_id, p.message]));
    assert.strictEqual(why[hidden], 'Only public streams are posted.');
    assert.strictEqual(why[unlinked], 'This stream has no public page on OpenVibe Live to link to.');
    assert.strictEqual(why[earlySid], undefined, 'live before the switch: not even considered');

    // No picture yet: it waits for the first thumbnail, then goes without one after a minute.
    const bare = await s.goLive(await s.stream(), { thumb: null });
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 0);
    s.clock.advance(61_000);
    await s.tick();
    assert.deepStrictEqual(s.fake.statuses.get('s1').media_ids, []);
    assert.strictEqual((await s.posts()).find((p) => p.session_id === bare).state, 'posted');

    await s.send('PUT', '/api/v1/live-post/mastodon', { on: false });
    await s.goLive(await s.stream());
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 1);
    const svc = await request(s.api.base, 'GET', '/api/v1/live-post', { token: serviceToken('live', ['openre.stream.read']) });
    assert.strictEqual(svc.status, 403, 'a service names the person');
    await s.close();
});

t('Bluesky: handle to DID to PDS, PAR with PKCE and DPoP (nonces asked), a card post whose retry is the same post, taken away at the end', async () => {
    const s = await setup();
    const meta = await request(s.api.base, 'GET', '/live-post/bluesky/client-metadata.json');
    assert.deepStrictEqual([meta.body.client_id, meta.body.dpop_bound_access_tokens, meta.body.token_endpoint_auth_method],
        [`${s.api.config.baseUrl}/live-post/bluesky/client-metadata.json`, true, 'none']);
    const { to, back, flow } = await signIn(s, 'bluesky', 'handle=@Alex.bsky.example');
    assert.strictEqual(`${to.origin}${to.pathname}`, 'https://auth.example/oauth/authorize');
    assert.strictEqual(to.searchParams.get('request_uri'), 'urn:ietf:params:oauth:request_uri:req-1');
    assert.strictEqual(s.fake.par.login_hint, 'alex.bsky.example');
    assert.strictEqual(s.fake.par.scope, 'atproto repo:app.bsky.feed.post?action=create&action=delete blob:image/*');
    assert.strictEqual(crypto.createHash('sha256').update(s.fake.token.code_verifier).digest('base64url'), s.fake.par.code_challenge);
    assert.strictEqual(back.headers.get('location'), `${NEXT}?connected=bluesky`);
    assert.doesNotMatch(flow, /"d"|verifier/, 'the flow cookie is sealed');
    // An answer that names another sign-in server is refused, and nothing changes.
    const again = await request(s.api.base, 'GET', `/live-post/bluesky/connect?handle=alex.bsky.example&next=${encodeURIComponent(NEXT)}`, { cookie: cookie() });
    const f2 = /ov_live_post_flow=([^;]+)/.exec(again.headers.get('set-cookie'))[1];
    const wrong = await request(s.api.base, 'GET', `/live-post/bluesky/callback?code=c&state=${s.fake.par.state}&iss=https%3A%2F%2Fevil.example`, { cookie: `${cookie()}; ov_live_post_flow=${f2}` });
    assert.strictEqual(wrong.status, 400);
    assert.match(wrong.text, /another sign-in server/);

    assert.strictEqual((await s.send('PUT', '/api/v1/live-post/bluesky', { on: true, at_end: 'edit' })).status, 400, 'Bluesky shows no edits');
    await s.send('PUT', '/api/v1/live-post/bluesky', { on: true, at_end: 'delete' });
    s.clock.advance(1000);
    const sid = await s.goLive(await s.stream());
    s.fake.fail['POST pds.example/xrpc/com.atproto.repo.createRecord'] = 1;
    await s.tick();
    assert.strictEqual(s.fake.records.size, 0);
    assert.strictEqual((await s.posts())[0].message, 'pds.example answered with an error (500).');
    s.clock.advance(61_000);
    await s.tick();
    const rkey = tidOf(Number((await s.api.rt.store.sessions.get(sid)).live_at), sid);
    const rec = s.fake.records.get(rkey);
    assert.ok(rec, 'posted under the session\'s record key');
    assert.strictEqual(rec.text, `Speedrun night\n${LINK}`);
    assert.deepStrictEqual(rec.facets[0].index, { byteStart: 15, byteEnd: 15 + LINK.length });
    assert.deepStrictEqual(rec.embed.external, { uri: LINK, title: 'Speedrun night', description: 'Speedrun night', thumb: { $type: 'blob', ref: { $link: 'bafkthumb' }, mimeType: 'image/jpeg', size: 9 } });
    assert.strictEqual((await s.posts())[0].url, `https://bsky.app/profile/${DID}/post/${rkey}`);
    assert.strictEqual(s.fake.keys.size, 2, 'one DPoP key a sign-in');
    await s.end(sid);
    await s.tick();
    assert.strictEqual(s.fake.records.size, 0);
    assert.strictEqual((await s.posts())[0].state, 'removed');
    await s.close();
});

t('Nostr: a bunker address, a live event signed by the person\'s own signer, status ended at the end; a wrong signature is never sent', async () => {
    const s = await setup();
    assert.strictEqual((await s.send('POST', '/api/v1/live-post/nostr', { bunker: 'nsec1notabunker' })).status, 400);
    const off = await s.send('POST', '/api/v1/live-post/nostr', { bunker: s.signer.bunker, chat: true });
    assert.deepStrictEqual([off.status, off.body.detail], [400, 'writing zap.stream chat with Nostr is off here (OPENRE_LIVE_POST_NOSTR_CHAT)']);
    assert.strictEqual(s.signer.rights, undefined, 'the signer was not asked');
    const bad = await s.send('POST', '/api/v1/live-post/nostr', { bunker: s.signer.bunker.replace('bunker-secret', 'guess') });
    assert.deepStrictEqual([bad.status, bad.body.detail], [400, 'Your Nostr signer said no (wrong secret).']);
    const c = await s.send('POST', '/api/v1/live-post/nostr', { bunker: s.signer.bunker });
    assert.strictEqual(c.status, 201, c.text);
    assert.deepStrictEqual([c.body.state, c.body.on, s.signer.rights], ['connected', false, 'sign_event:30311,sign_event:5']);
    const stored = JSON.parse(s.api.rt.box.open((await s.api.rt.db.prepare("SELECT secret_enc FROM live_post_places WHERE place = 'nostr'").get()).secret_enc));
    assert.strictEqual(stored.pubkey, s.signer.userPk);
    assert.notStrictEqual(stored.client_sk, hex(s.signer.userSk), 'never the person\'s key');

    await s.send('PUT', '/api/v1/live-post/nostr', { on: true, words: 'Live now: speedruns' });
    s.clock.advance(1000);
    const sid = await s.goLive(await s.stream());
    await s.tick();
    const live = s.relay.events.filter((e) => e.kind === 30311);
    assert.strictEqual(live.length, 1);
    assert.strictEqual(live[0].pubkey, s.signer.userPk);
    const tag = (e, k) => (e.tags.find((x) => x[0] === k) || [])[1];
    assert.deepStrictEqual([tag(live[0], 'd'), tag(live[0], 'title'), tag(live[0], 'summary'), tag(live[0], 'image'), tag(live[0], 'r'), tag(live[0], 'status')],
        [sid, 'Speedrun night', 'Live now: speedruns', THUMB, LINK, 'live']);
    await s.end(sid);
    await s.tick();
    const ended = s.relay.events.filter((e) => e.kind === 30311).at(-1);
    assert.deepStrictEqual([tag(ended, 'd'), tag(ended, 'status'), tag(ended, 'summary')], [sid, 'ended', 'The stream has ended: Speedrun night']);
    assert.ok(tag(ended, 'ends'));

    s.signer.tamper = true;
    const before = s.relay.events.filter((e) => e.kind === 30311).length;
    const sid2 = await s.goLive(await s.stream());
    await s.tick();
    assert.strictEqual(s.relay.events.filter((e) => e.kind === 30311).length, before, 'nothing went out');
    const p = (await s.posts()).find((x) => x.session_id === sid2);
    assert.deepStrictEqual([p.state, p.message], ['failed', 'Your Nostr signer signed something else, so nothing was posted.']);
    const gone = await s.send('DELETE', '/api/v1/live-post/nostr');
    assert.strictEqual(gone.body.note, 'Also remove OpenVibe from your Nostr signer.');
    await s.close();
});

t('an answer that never came: a post that went out anyway is ended at the end, never left up; one never tried is never sent', async () => {
    const s = await setup();
    await signIn(s, 'mastodon', 'server=social.example');
    await signIn(s, 'bluesky', 'handle=alex.bsky.example');
    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, at_end: 'delete' });
    await s.send('PUT', '/api/v1/live-post/bluesky', { on: true, at_end: 'delete' });
    s.clock.advance(1000);
    const sid = await s.goLive(await s.stream());
    // Both servers make the post, and the connection drops before their answer: we cannot know it went out.
    s.fake.lose['POST social.example/api/v1/statuses'] = 1;
    s.fake.lose['POST pds.example/xrpc/com.atproto.repo.createRecord'] = 1;
    await s.tick();
    assert.deepStrictEqual([s.fake.statuses.size, s.fake.records.size], [1, 1]);
    assert.deepStrictEqual((await s.posts()).map((p) => p.state), ['waiting', 'waiting']);
    // The stream ends before the next try.
    await s.end(sid);
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 0, 'the Mastodon post that went out is taken away');
    assert.strictEqual(s.fake.records.size, 0, 'and the Bluesky one');
    assert.strictEqual(s.fake.idem.size, 1, 'never a second post');
    assert.deepStrictEqual((await s.posts()).map((p) => p.state).sort(), ['removed', 'removed']);

    // Nothing tried yet (waiting for its picture) when it ends: nothing is sent at all.
    const before = s.fake.calls.length;
    const bare = await s.goLive(await s.stream(), { thumb: null });
    await s.tick();
    await s.end(bare);
    await s.tick();
    assert.deepStrictEqual(s.fake.calls.slice(before).filter((c) => c.host !== 'media.example'), []);
    assert.deepStrictEqual((await s.posts()).filter((p) => p.session_id === bare).map((p) => [p.state, p.message]),
        [['skipped', 'The stream ended before it was posted.'], ['skipped', 'The stream ended before it was posted.']]);

    // Past the hour Mastodon keeps an Idempotency-Key, asking again would make a second post: it stays, in plain words.
    const late = await s.goLive(await s.stream());
    s.fake.lose['POST social.example/api/v1/statuses'] = 1;
    await s.tick();
    s.clock.advance(56 * 60_000);
    await s.end(late);
    const made = s.fake.idem.size;
    await s.tick();
    assert.strictEqual(s.fake.idem.size, made, 'no second post');
    assert.deepStrictEqual((await s.posts()).filter((p) => p.session_id === late && p.place === 'mastodon').map((p) => [p.state, p.message]),
        [['end_failed', 'Mastodon never answered, so a post that went out stays as it is.']]);
    await s.close();
});

t('another account connected while the post was up: the end is never done as that account', async () => {
    const s = await setup();
    await signIn(s, 'mastodon', 'server=social.example');
    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, at_end: 'delete' });
    s.clock.advance(1000);
    const sid = await s.goLive(await s.stream());
    await s.tick();
    assert.strictEqual(s.fake.owners.get('s1'), 'masto_token');
    s.fake.masto = 'masto_token_b';
    await signIn(s, 'mastodon', 'server=social.example');
    const before = s.fake.calls.length;
    await s.end(sid);
    await s.tick();
    assert.deepStrictEqual(s.fake.calls.slice(before).map((c) => c.path), [], 'nothing asked as the other account');
    assert.ok(s.fake.statuses.has('s1'));
    const p = (await s.posts())[0];
    assert.deepStrictEqual([p.state, p.message], ['end_failed', 'You connected another Mastodon account, so the post stays as it is.']);
    const m = (await s.send('GET', '/api/v1/live-post')).body.places.find((x) => x.place === 'mastodon');
    assert.deepStrictEqual([m.state, m.handle], ['connected', '@bo@social.example'], 'the new sign-in is not marked "connect again"');
    await s.close();
});

t('a switch alone keeps the words; empty words are none', async () => {
    const s = await setup();
    await signIn(s, 'mastodon', 'server=social.example');
    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, words: 'Come say hi', end_words: 'Thanks for watching' });
    const off = await s.send('PUT', '/api/v1/live-post/mastodon', { on: false });
    assert.deepStrictEqual([off.status, off.body.on, off.body.words, off.body.end_words], [200, false, 'Come say hi', 'Thanks for watching']);
    const cleared = await s.send('PUT', '/api/v1/live-post/mastodon', { on: true, words: '', end_words: null });
    assert.deepStrictEqual([cleared.body.on, cleared.body.words, cleared.body.end_words], [true, null, null]);
    await s.close();
});

t('switched off, or made private, while the picture was fetched: nothing goes out', async () => {
    const s = await setup();
    await signIn(s, 'mastodon', 'server=social.example');
    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true });
    s.clock.advance(1000);
    const a = await s.goLive(await s.stream());
    s.fake.onPicture = async () => { s.fake.onPicture = null; await s.send('PUT', '/api/v1/live-post/mastodon', { on: false }); };
    await s.tick();
    assert.strictEqual(s.fake.calls.filter((c) => c.host === 'social.example' && c.path !== '/oauth/token' && c.path !== '/api/v1/apps' && c.path !== '/api/v1/accounts/verify_credentials').length, 0);
    assert.deepStrictEqual((await s.posts()).filter((p) => p.session_id === a).map((p) => [p.state, p.message]), [['skipped', 'You switched Mastodon off.']]);

    await s.send('PUT', '/api/v1/live-post/mastodon', { on: true });
    s.clock.advance(1000);
    const st = await s.stream();
    const b = await s.goLive(st);
    s.fake.onPicture = async () => { s.fake.onPicture = null; await s.api.rt.store.definitions.update(st.definition.id, { playback_visibility: 'private' }); };
    await s.tick();
    assert.strictEqual(s.fake.statuses.size, 0);
    assert.deepStrictEqual((await s.posts()).filter((p) => p.session_id === b).map((p) => [p.state, p.message]), [['skipped', 'Only public streams are posted.']]);
    await s.close();
});

t('Nostr with chat (OPENRE_LIVE_POST_NOSTR_CHAT): the signer is asked for sign_event:1311 too, only when the person asks; connecting again without it takes it back', async () => {
    const s = await setup({ OPENRE_LIVE_POST_NOSTR_CHAT: 'on' });
    const place = async () => (await s.send('GET', '/api/v1/live-post')).body.places.find((p) => p.place === 'nostr');
    assert.deepStrictEqual([(await place()).chat, (await place()).connect.chat], [false, true], 'not connected; chat may be asked for');
    assert.strictEqual((await s.send('POST', '/api/v1/live-post/nostr', { bunker: s.signer.bunker, chat: 'yes' })).status, 400);
    const c = await s.send('POST', '/api/v1/live-post/nostr', { bunker: s.signer.bunker, chat: true });
    assert.strictEqual(c.status, 201, c.text);
    assert.strictEqual(s.signer.rights, 'sign_event:30311,sign_event:5,sign_event:1311');
    await s.send('PUT', '/api/v1/live-post/nostr', { on: true });
    const p = await place();
    assert.deepStrictEqual([p.chat, p.on], [true, true]);
    assert.ok(!('secret' in p) && !JSON.stringify(p).includes(s.signer.pk), 'never the connection itself');
    assert.strictEqual((await s.api.rt.store.livePost.account(OWNER, 'nostr')).secret.chat, true);
    const again = await s.send('POST', '/api/v1/live-post/nostr', { bunker: s.signer.bunker });
    assert.strictEqual(again.status, 201);
    assert.strictEqual(s.signer.rights, 'sign_event:30311,sign_event:5');
    assert.deepStrictEqual([(await place()).chat, (await place()).on], [false, true], 'the same npub keeps its switch; chat is gone');
    await s.close();
});

t.run();
