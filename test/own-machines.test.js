'use strict';
// A person's own machine (OpenVibe.Link, kind restream-own) carries their restreams: signed in with the Link's node
// token, given that person's outputs and nobody else's, keys sealed to it, one place at a time per output.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { serviceAuth } = require('openvibe-contracts');
const { bootApi, request, userToken, serviceToken, manualClock, suite, silent, sleep, privateKey, ISSUER, OWNER, OTHER } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { open } = require('../server/own-seal');
const { createToldStop } = require('../server/api/own-machines');
const { progressWords } = require('../server/ui/routes');

const t = suite('own-machines');
const LINK_A = 'lnk_01J0000000000000000000000A';
const LINK_B = 'lnk_01J0000000000000000000000B';
const LINK_C = 'lnk_01J0000000000000000000000C';

function linkToken(link, owner, { cap = ['openre.output.write'] } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({
        iss: ISSUER, sub: `link:${link}`, actor_type: 'link', aud: ['openvibe.openre'], cap, ns: [], iat: now, exp: now + 300,
        jti: `tok_${crypto.randomBytes(8).toString('hex')}`, ...(owner ? { on_behalf_of: owner } : {}),
    }, privateKey);
}

function sealPair() {
    const kp = crypto.generateKeyPairSync('x25519');
    return { privateKey: kp.privateKey, seal_key: kp.publicKey.export({ format: 'jwk' }).x };
}

async function register(api, link, owner, name) {
    const pair = sealPair();
    const token = linkToken(link, owner);
    const r = await request(api.base, 'POST', '/api/v1/own-machine/register', { token, body: { seal_key: pair.seal_key, name } });
    assert.strictEqual(r.status, 201, r.text);
    return { ...pair, token, id: r.body.machine.id };
}

const count = async (rt, workerId) => (await rt.store.outputs.forWorker(workerId)).length;

t('off by default: no machine signs in and no stream moves to one', async () => {
    const api = await bootApi();
    try {
        const pair = sealPair();
        const r = await request(api.base, 'POST', '/api/v1/own-machine/register', { token: linkToken(LINK_A, OWNER), body: { seal_key: pair.seal_key } });
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.code, 'openre.own_machines_off');
        const s = await request(api.base, 'POST', '/api/v1/streams', { token: userToken(), body: { title: 'x', show_on_live: false } });
        const p = await request(api.base, 'PATCH', `/api/v1/streams/${s.body.stream.id}`, { token: userToken(), body: { where: 'own' } });
        assert.strictEqual(p.status, 409);
        assert.strictEqual(p.body.code, 'openre.own_machines_off');
        assert.strictEqual(s.body.stream.where, 'server');
    } finally { await api.close(); }
});

t('a person\'s machines carry all of their places, share them, and see nobody else\'s', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const coordinator = createCoordinator({ rt, media: null, log: silent });
        const me = userToken();
        const s = await request(api.base, 'POST', '/api/v1/streams', { token: me, body: { title: 'Mine', show_on_live: false } });
        const id = s.body.stream.id;
        assert.strictEqual((await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { where: 'own' } })).body.stream.where, 'own');
        // More than OpenVibe's server's 10 places: on the person's own machine there is no number from us.
        const keys = [];
        for (let i = 0; i < 12; i++) {
            keys.push(`live_key_${i}_${crypto.randomBytes(6).toString('hex')}`);
            const d = await request(api.base, 'POST', `/api/v1/streams/${id}/destinations`, { token: me, body: { platform: 'custom', name: `Place ${i}`, server_url: 'rtmp://127.0.0.1:19350/app', stream_key: keys[i] } });
            assert.strictEqual(d.status, 201, d.text);
        }
        const back = await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { where: 'server' } });
        assert.strictEqual(back.status, 409, 'our server carries 10 places, so 12 stay on the machine');
        assert.strictEqual(back.body.code, 'openre.too_many_destinations');

        // Refusals: a machine token opens no stream route, a person's token is no machine, a token without an owner is refused.
        assert.strictEqual((await request(api.base, 'GET', '/api/v1/streams', { token: linkToken(LINK_A, OWNER) })).body.code, 'openre.machine_only');
        assert.strictEqual((await request(api.base, 'POST', '/api/v1/own-machine/register', { token: me, body: { seal_key: sealPair().seal_key } })).status, 401);
        assert.strictEqual((await request(api.base, 'POST', '/api/v1/own-machine/register', { token: linkToken(LINK_A, null), body: { seal_key: sealPair().seal_key } })).status, 403);
        assert.strictEqual((await request(api.base, 'POST', '/api/v1/own-machine/register', { token: linkToken(LINK_A, OWNER), body: { seal_key: 'nope' } })).status, 400);

        const a = await register(api, LINK_A, OWNER, 'Home PC');
        const b = await register(api, LINK_B, OWNER, 'VPS');
        const other = await register(api, LINK_C, OTHER, 'Not yours');
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const ingest = await rt.store.workers.register({ kind: 'rtmp-ingest' });
        await rt.store.workers.ready(ingest.id);
        const admitted = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(id), key: null, protocol: 'rtmp', worker: await rt.store.workers.get(ingest.id) });
        await rt.store.sessions.transition(admitted.session.id, 'live');
        await coordinator.syncTick();
        assert.deepStrictEqual([await count(rt, a.id), await count(rt, b.id)], [6, 6], 'two machines of one person share the work');
        assert.strictEqual(await count(rt, server.id), 0, 'our server takes none of a where: own stream');
        assert.strictEqual(await count(rt, other.id), 0, 'nobody else\'s machine takes any');

        // The heartbeat hands each output over with its key sealed to this machine for this run, never in the clear.
        const hb = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token });
        assert.strictEqual(hb.status, 200, hb.text);
        assert.strictEqual(hb.body.outputs.length, 6);
        for (const k of keys) assert.ok(!hb.text.includes(k), 'no stream key in the clear');
        const first = hb.body.outputs[0];
        const context = `${a.id}/${first.id}/${first.epoch}/stream_key`;
        const opened = open(first.sealed.stream_key, a.privateKey, context);
        assert.ok(keys.includes(opened));
        assert.throws(() => open(first.sealed.stream_key, b.privateKey, context), 'another machine cannot open it');
        assert.strictEqual(first.desired, 'run');
        assert.strictEqual(first.destination.platform, 'custom');

        // Every call checks the machine: another person's machine, or another Link, does not reach this one.
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: other.token })).status, 404);
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: b.token })).status, 404);
        const foreign = (await rt.store.outputs.forWorker(b.id))[0];
        const stolen = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${foreign.id}/report`, { token: a.token, body: { epoch: foreign.delivery_epoch, state: 'failed' } });
        assert.strictEqual(stolen.body.applied, false, 'a machine reports only what it carries');
        assert.strictEqual((await rt.store.outputs.outputRow(foreign.id)).state, 'pending');

        const live = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${first.id}/report`, { token: a.token, body: { epoch: first.epoch, state: 'live', progress: { fps: 30, kbps: 6000, cmd: 'x' } } });
        assert.strictEqual(live.body.applied, true);
        const row = await rt.store.outputs.outputRow(first.id);
        assert.strictEqual(row.state, 'live');
        assert.deepStrictEqual(JSON.parse(row.progress), { fps: 30, kbps: 6000 });

        // The machine says stop: its outputs get a new epoch and go to the person's other machine; a late report of
        // the old epoch changes nothing.
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/stop`, { token: a.token })).status, 204);
        const late = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${first.id}/report`, { token: a.token, body: { epoch: first.epoch, state: 'live' } });
        assert.strictEqual(late.status, 404, 'a stopped machine signs in again');
        assert.strictEqual(await rt.store.outputs.report(first.id, { state: 'live' }, { workerId: a.id, outputEpoch: first.epoch }), null);
        const released = await rt.store.outputs.outputRow(first.id);
        assert.strictEqual(released.state, 'pending');
        assert.ok(released.delivery_epoch > first.epoch);
        // A machine read as ready just before it said stop gets nothing: the write itself checks it is still ready.
        const stale = { ...(await rt.store.workers.get(a.id)), state: 'ready', carries: 0 };
        assert.strictEqual(await rt.store.outputs.assignOwn(async () => [stale]), 0);
        await coordinator.syncTick();
        assert.strictEqual(await count(rt, b.id), 12);
        assert.strictEqual(await count(rt, server.id), 0);

        // The last machine's lease runs out: the place that was live is empty now, so our server takes it at once; the
        // others wait for a machine of the person (our server takes them only after OPENRE_OWN_TAKEOVER_MS, below).
        clock.advance(rt.config.workers.leaseMs + 1);
        await rt.store.workers.heartbeat(server.id);
        await rt.store.workers.heartbeat(other.id);
        await rt.store.workers.heartbeat(ingest.id);
        await coordinator.syncTick();
        assert.strictEqual((await rt.store.workers.get(b.id)).state, 'lost');
        assert.deepStrictEqual((await rt.store.outputs.forWorker(server.id)).map((o) => o.id), [first.id]);
        assert.strictEqual(await count(rt, other.id), 0);
        const c = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        assert.strictEqual(await count(rt, c.id), 11, 'the rest are back on the machine once it signs in again');

        const list = await request(api.base, 'GET', '/api/v1/own-machines', { token: me });
        assert.deepStrictEqual(list.body.machines.map((m) => [m.name, m.carries]), [['Home PC', 11]]);
    } finally { await api.close(); }
});

/** A live where: own stream of OWNER with n places (with a clock: each a millisecond after the last), and the coordinator. */
async function ownLive(api, n, { endpoints, clock } = {}) {
    const { rt } = api;
    const coordinator = createCoordinator({ rt, media: null, log: silent });
    const me = userToken();
    const id = (await request(api.base, 'POST', '/api/v1/streams', { token: me, body: { title: 'Mine', show_on_live: false } })).body.stream.id;
    await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { where: 'own' } });
    const dests = [];
    for (let i = 0; i < n; i++) {
        if (clock) clock.advance(1);
        const d = await request(api.base, 'POST', `/api/v1/streams/${id}/destinations`, { token: me, body: { platform: 'custom', name: `Place ${i}`, server_url: 'rtmp://127.0.0.1:19350/app', stream_key: `live_key_${i}` } });
        assert.strictEqual(d.status, 201, d.text);
        dests.push(d.body.destination.id);
    }
    const ingest = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints });
    await rt.store.workers.ready(ingest.id);
    const admitted = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(id), key: null, protocol: 'rtmp', worker: await rt.store.workers.get(ingest.id) });
    await rt.store.sessions.transition(admitted.session.id, 'live');
    return { coordinator, me, id, dests, sessionId: admitted.session.id, ingestId: ingest.id };
}

t('the same Link signing in again (a retry whose reply was lost) ends its earlier run: nothing waits on a ghost', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock: manualClock() });
    const { rt } = api;
    try {
        const { coordinator, me } = await ownLive(api, 4);
        const first = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        assert.strictEqual(await count(rt, first.id), 4);
        const epochs = new Map((await rt.store.outputs.forWorker(first.id)).map((o) => [o.id, o.delivery_epoch]));
        // The reply to that sign-in never arrived; the Link signs in again with this run's new key.
        const again = await register(api, LINK_A, OWNER, 'Home PC');
        assert.strictEqual((await rt.store.workers.get(first.id)).state, 'stopped');
        assert.strictEqual((await rt.store.workers.get(first.id)).stop_reason, 'signed_in_again');
        await coordinator.syncTick();
        assert.strictEqual(await count(rt, first.id), 0, 'the earlier run carries nothing');
        const now = await rt.store.outputs.forWorker(again.id);
        assert.strictEqual(now.length, 4, 'every place is on the run that answers');
        for (const o of now) assert.ok(o.delivery_epoch > epochs.get(o.id), 'a new epoch: the earlier run\'s reports change nothing');
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${first.id}/heartbeat`, { token: first.token })).status, 404);
        const list = await request(api.base, 'GET', '/api/v1/own-machines', { token: me });
        assert.deepStrictEqual(list.body.machines.map((m) => m.id), [again.id], 'one Link, one machine');
        // Two sign-ins of one Link at the same moment leave one run.
        const both = await Promise.all([register(api, LINK_A, OWNER, 'Home PC'), register(api, LINK_A, OWNER, 'Home PC')]);
        const alive = (await rt.store.workers.ofOwner(OWNER)).map((w) => w.id);
        assert.strictEqual(alive.length, 1, JSON.stringify(alive));
        assert.ok(both.some((b) => b.id === alive[0]));
    } finally { await api.close(); }
});

t('each machine says which Link it is and how many places its own upload test says it carries', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' } });
    try {
        const me = userToken();
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        const b = await register(api, LINK_B, OWNER, 'Laptop');
        const list = async () => (await request(api.base, 'GET', '/api/v1/own-machines', { token: me })).body.machines.map((m) => [m.name, m.link_id, m.fits]);
        assert.deepStrictEqual(await list(), [['Home PC', LINK_A, null], ['Laptop', LINK_B, null]], 'no upload test said yet');
        const beat = async (m, body) => {
            const r = await request(api.base, 'POST', `/api/v1/own-machine/${m.id}/heartbeat`, { token: m.token, body });
            assert.strictEqual(r.status, 200, r.text);
            return r.body.machine;
        };
        assert.strictEqual((await beat(a, { fits: 7 })).fits, 7);
        assert.strictEqual((await beat(a, undefined)).fits, 7, 'a heartbeat without it keeps the last one');
        // Not a whole number from 0 to 1000: not kept, and the heartbeat (the lease) still counts.
        for (const bad of [1001, -1, 2.5, '7', null, true]) assert.strictEqual((await beat(a, { fits: bad })).fits, 7, JSON.stringify(bad));
        assert.strictEqual((await beat(b, { fits: 0 })).fits, 0, 'an upload that carries no place says so');
        assert.deepStrictEqual(await list(), [['Home PC', LINK_A, 7], ['Laptop', LINK_B, 0]]);
        // Only for the person's machines: our restream worker's heartbeat keeps no fits.
        const server = await api.rt.store.workers.register({ kind: 'restream' });
        assert.strictEqual((await api.rt.store.workers.heartbeat(server.id, { fits: 3 })).fits, null);
    } finally { await api.close(); }
});

t('a seal key no secret comes of (a low-order X25519 point) is refused at sign-in', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' } });
    try {
        const token = linkToken(LINK_A, OWNER);
        for (const first of [0, 1]) {
            const k = Buffer.concat([Buffer.from([first]), Buffer.alloc(31)]).toString('base64url');
            const r = await request(api.base, 'POST', '/api/v1/own-machine/register', { token, body: { seal_key: k } });
            assert.strictEqual(r.status, 400, r.text);
            assert.strictEqual(r.body.code, 'openre.invalid_seal_key');
        }
        assert.deepStrictEqual(await api.rt.store.workers.ofOwner(OWNER), []);
        assert.strictEqual((await request(api.base, 'POST', '/api/v1/own-machine/register', { token, body: { seal_key: sealPair().seal_key } })).status, 201);
    } finally { await api.close(); }
});

t('a place whose key cannot be opened fails alone; the machine\'s other places still go out', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock: manualClock() });
    const { rt } = api;
    try {
        const { coordinator, dests } = await ownLive(api, 3);
        // Sealed under a key this server no longer has (a rotation without OPENRE_SECRETS_KEY_PREVIOUS).
        await rt.db.prepare('UPDATE destinations SET stream_key_enc = ? WHERE id = ?').run('v1.gone.AAAA.AAAA.AAAA', dests[1]);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const hb = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token });
        assert.strictEqual(hb.status, 200, hb.text);
        assert.deepStrictEqual(hb.body.outputs.map((o) => o.destination.id).sort(), [dests[0], dests[2]].sort());
        const bad = (await rt.db.prepare('SELECT * FROM outputs WHERE destination_id = ?').all(dests[1]))[0];
        assert.strictEqual(bad.state, 'failed');
        assert.match(bad.last_error, /cannot be opened/);
    } finally { await api.close(); }
});

t('a person\'s machines are theirs: not in the staff worker list nor the public readiness', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' } });
    const { rt } = api;
    try {
        await register(api, LINK_A, OWNER, 'Alice\'s PC');
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        // A service acting for another person (X-OV-Subject) sees no machine, no owner and no machine name of this one.
        const w = await request(api.base, 'GET', '/api/v1/workers', { token: serviceToken('live', ['openre.session.read']), headers: { 'X-OV-Subject': OTHER } });
        assert.strictEqual(w.status, 200, w.text);
        assert.ok(w.body.workers.some((x) => x.id === server.id));
        assert.ok(!w.text.includes(OWNER) && !w.text.includes(LINK_A) && !w.text.includes('Alice'), w.text);
        const ready = await request(api.base, 'GET', '/api/ready');
        assert.ok(!ready.text.includes('restream-own'), ready.text);
        // The person still sees their own.
        const mine = await request(api.base, 'GET', '/api/v1/own-machines', { token: userToken() });
        assert.deepStrictEqual(mine.body.machines.map((m) => m.name), ['Alice\'s PC']);
    } finally { await api.close(); }
});

/** An ingest worker's loopback HTTP-FLV: an FLV header, then a little every 50 ms, for every path it is asked. */
async function fakeFlv() {
    const asked = [];
    const server = http.createServer((req, res) => {
        asked.push(req.url);
        res.writeHead(200, { 'Content-Type': 'video/x-flv' });
        res.write(Buffer.from('FLV\x01\x05\x00\x00\x00\x09', 'latin1'));
        const timer = setInterval(() => res.write(Buffer.alloc(64)), 50);
        res.on('close', () => clearInterval(timer));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { asked, port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

/** A pull of a feed as the machine makes it: the token in the header, the bytes read as they come. */
async function pullFeed(api, path, token) {
    const res = await fetch(api.base + path, { headers: { Authorization: `Bearer ${token}` } });
    const reader = res.body.getReader();
    const first = await reader.read();
    return {
        res, first: first.value ? Buffer.from(first.value) : null,
        /** True once the feed has ended (within ms). */
        async ended(ms = 3000) {
            const until = Date.now() + ms;
            while (Date.now() < until) {
                const r = await Promise.race([reader.read().catch(() => ({ done: true })), sleep(until - Date.now()).then(() => null)]);
                if (!r || r.done) return Boolean(r);
            }
            return false;
        },
        cancel: () => reader.cancel().catch(() => {}),
    };
}

t('a machine fetches the one feed of the session it carries, and it ends with the machine, the lease and the session', async () => {
    const clock = manualClock();
    const flv = await fakeFlv();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1', OPENRE_WORKER_HEARTBEAT_MS: '100' }, clock });
    const { rt } = api;
    const open = [];
    try {
        const { coordinator, me, sessionId, ingestId } = await ownLive(api, 2, { endpoints: { flvPort: flv.port } });
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const idle = await register(api, LINK_B, OWNER, 'VPS');
        const other = await register(api, LINK_C, OTHER, 'Not yours');
        const path = `/api/v1/own-machine/${a.id}/sessions/${sessionId}/feed`;

        // The heartbeat names the feed of each output: this machine's own route, the same for one session.
        const hb = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token });
        assert.deepStrictEqual(hb.body.outputs.map((o) => o.feed), [path, path]);

        // Only the machine that carries an output of that session reaches it.
        const status = async (p, token) => (await request(api.base, 'GET', p, { token })).status;
        assert.strictEqual(await status(path, idle.token), 404, 'another machine of the person');
        assert.strictEqual(await status(`/api/v1/own-machine/${idle.id}/sessions/${sessionId}/feed`, idle.token), 404, 'a machine that carries none of it');
        assert.strictEqual(await status(`/api/v1/own-machine/${other.id}/sessions/${sessionId}/feed`, other.token), 404, 'somebody else\'s machine');
        assert.strictEqual(await status(path, me), 401, 'a person\'s token is no machine');
        assert.strictEqual(await status(`/api/v1/own-machine/${a.id}/sessions/ses_nope/feed`, a.token), 404);
        assert.deepStrictEqual(flv.asked, [], 'no refused pull reached the ingest worker');

        const first = await pullFeed(api, path, a.token);
        open.push(first);
        assert.strictEqual(first.res.status, 200);
        assert.strictEqual(first.res.headers.get('content-type'), 'video/x-flv');
        assert.strictEqual(first.first.subarray(0, 3).toString(), 'FLV');
        assert.deepStrictEqual(flv.asked, [`/live/${sessionId}.flv`], 'the session\'s internal HTTP-FLV, nothing else');

        // Counted per machine: a second pull of the same session ends the first, so a machine holds one a session.
        const second = await pullFeed(api, path, a.token);
        open.push(second);
        assert.ok(await first.ended(), 'the older pull ends');
        await sleep(120);
        const mine = (await request(api.base, 'GET', '/api/v1/own-machines', { token: me })).body.machines;
        const feeds = mine.find((m) => m.id === a.id).feeds;
        assert.strictEqual(feeds.open, 1);
        assert.ok(feeds.bytes > 0);
        assert.deepStrictEqual(mine.find((m) => m.id === idle.id).feeds, { open: 0, bytes: 0 });

        // The machine is let go: its feed ends at once, and it is not given again. (The idle machine goes too, so the
        // places come back to this Link below.)
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${idle.id}/stop`, { token: idle.token })).status, 204);
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/stop`, { token: a.token })).status, 204);
        assert.ok(await second.ended(), 'a stopped machine\'s feed ends');
        assert.strictEqual(await status(path, a.token), 404);

        // Its lease runs out (no coordinator needed): the feed ends within a heartbeat.
        const again = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const lapsing = await pullFeed(api, `/api/v1/own-machine/${again.id}/sessions/${sessionId}/feed`, again.token);
        open.push(lapsing);
        assert.strictEqual(lapsing.res.status, 200);
        assert.ok(!(await lapsing.ended(300)), 'a live feed keeps going');
        clock.advance(rt.config.workers.leaseMs + 1);
        assert.ok(await lapsing.ended(), 'the feed of a machine whose lease ran out ends');

        // The session ends: so does its feed. (Its ingest worker stays alive through the jump of the clock.)
        await rt.store.workers.heartbeat(ingestId);
        const last = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const lastPath = `/api/v1/own-machine/${last.id}/sessions/${sessionId}/feed`;
        const ending = await pullFeed(api, lastPath, last.token);
        open.push(ending);
        assert.strictEqual(ending.res.status, 200);
        await rt.store.sessions.transition(sessionId, 'ending');
        assert.ok(await ending.ended(), 'the feed ends with the session');
        assert.strictEqual(await status(lastPath, last.token), 404);
    } finally {
        for (const p of open) await p.cancel();
        await api.close();
        flv.close();
    }
});

t('the heartbeat gives each place its shape from its quality, and the platform\'s usual server when it names none', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock: manualClock() });
    const { rt } = api;
    try {
        const { coordinator, dests } = await ownLive(api, 4);
        const set = (id, sql, ...args) => rt.db.prepare(`UPDATE destinations SET ${sql} WHERE id = ?`).run(...args, id);
        // Twitch saved without a server, low, upright with its crop to the left; YouTube on auto (high) with its own
        // bitrate and rate; a custom place as it is (medium); Kick without a server (its address is on its key page).
        await set(dests[0], "platform = 'twitch', server_url = '', quality_preset = 'low', shape = 'upright', crop_x = 30");
        await set(dests[1], "platform = 'youtube', quality_preset = 'auto', custom_video_bitrate = 5000, custom_fps = 60");
        await set(dests[3], "platform = 'kick', server_url = '', quality_preset = 'source'");
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const hb = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token });
        assert.strictEqual(hb.status, 200, hb.text);
        const by = Object.fromEntries(hb.body.outputs.map((o) => [o.destination.id, o.destination]));
        assert.strictEqual(by[dests[0]].server_url, 'rtmps://live.twitch.tv/app', 'Twitch\'s own nearest-server name');
        assert.deepStrictEqual(by[dests[0]].shape, { picture: 'upright', fit: 'crop', crop_x: 30, crop_y: null, width: 720, height: 1280, fps: 30, video_kbps: 1500, audio_kbps: 96, encoder_preset: 'ultrafast', keyframe_frames: 60 });
        assert.strictEqual(by[dests[1]].server_url, 'rtmp://127.0.0.1:19350/app', 'a saved server stays');
        assert.deepStrictEqual(by[dests[1]].shape, { picture: 'as_is', fit: 'crop', crop_x: null, crop_y: null, width: 1280, height: 720, fps: 60, video_kbps: 5000, audio_kbps: 160, encoder_preset: 'superfast', keyframe_frames: 60 });
        assert.deepStrictEqual(by[dests[2]].shape, { picture: 'as_is', fit: 'crop', crop_x: null, crop_y: null, width: 1280, height: 720, fps: 30, video_kbps: 2500, audio_kbps: 128, encoder_preset: 'ultrafast', keyframe_frames: 60 });
        assert.strictEqual(by[dests[3]].server_url, null, 'no usual server: the machine says so, it never guesses');
        assert.deepStrictEqual(by[dests[3]].shape, { picture: 'as_is', fit: 'crop', crop_x: null, crop_y: null, width: null, height: null, fps: null, video_kbps: 8000, audio_kbps: 192, encoder_preset: 'fast', keyframe_frames: 60 });
    } finally { await api.close(); }
});

t('an ended place is closed: told stop at one heartbeat, stopped at the next, and the machine carries nothing', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock: manualClock() });
    const { rt } = api;
    try {
        const { coordinator, me, sessionId } = await ownLive(api, 2);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const hb = (await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token })).body.outputs;
        for (const o of hb) {
            const r = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${o.id}/report`, { token: a.token, body: { epoch: o.epoch, state: 'live' } });
            assert.strictEqual(r.body.applied, true);
        }
        // The session ends: desired goes to stop, and that raised the epoch Link 0.98.0 holds.
        await rt.store.sessions.transition(sessionId, 'ending');
        await rt.store.sessions.transition(sessionId, 'ended');
        const told = (await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token })).body.outputs;
        assert.deepStrictEqual(told.map((o) => o.desired), ['stop', 'stop']);
        for (const o of told) {
            // Link 0.98.0 stops the output and reports it for the epoch it held: that changes nothing.
            const old = hb.find((x) => x.id === o.id);
            assert.ok(o.epoch > old.epoch);
            const r = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${o.id}/report`, { token: a.token, body: { epoch: old.epoch, state: 'stopped' } });
            assert.strictEqual(r.body.applied, false);
            assert.strictEqual((await rt.store.outputs.outputRow(o.id)).state, 'live', 'never closed in the heartbeat that told the stop');
        }
        const next = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token });
        assert.deepStrictEqual(next.body.outputs, [], 'nothing left to carry');
        for (const o of told) {
            const row = await rt.store.outputs.outputRow(o.id);
            assert.strictEqual(row.state, 'stopped');
            assert.ok(row.ended_at);
        }
        const list = await request(api.base, 'GET', '/api/v1/own-machines', { token: me });
        assert.deepStrictEqual(list.body.machines.map((m) => m.carries), [0]);
    } finally { await api.close(); }
});

t('what was told to stop is kept for one answer a machine, and forgotten for a machine that never asks again', () => {
    const told = createToldStop(15000);
    told.told('m1', [{ id: 'o1', epoch: 2 }], 1000);
    told.told('m2', [], 1000);
    assert.strictEqual(told.size(), 1, 'a machine told no stop is not kept');
    told.told('m3', [{ id: 'o3', epoch: 5 }], 20000);
    assert.strictEqual(told.size(), 1, 'm1 never asked again within a lease: let go');
    assert.deepStrictEqual(told.take('m3'), [{ id: 'o3', epoch: 5 }]);
    assert.deepStrictEqual(told.take('m3'), [], 'each stop is closed once');
    assert.strictEqual(told.size(), 0);
});

/** The clock moves on by ms while our workers (not the person's machines) keep their heartbeats. */
async function later(rt, clock, ms, ...workers) {
    clock.advance(ms);
    for (const id of workers) await rt.store.workers.heartbeat(id);
}

/** Where the outputs of a session are now: [on our server, on the machine, waiting]. */
async function where(rt, sessionId, serverIds, machineIds) {
    const rows = (await rt.store.outputs.outputsOfSession(sessionId)).filter((o) => o.state !== 'stopped');
    return [
        rows.filter((o) => o.worker && serverIds.includes(o.worker.id)).length,
        rows.filter((o) => o.worker && machineIds.includes(o.worker.id)).length,
        rows.filter((o) => !o.worker).length,
    ];
}

t('the machine goes away: after the wait our server takes the first 10 places over, and keeps them until the end', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, me, id, dests, sessionId, ingestId } = await ownLive(api, 12, { clock });
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${id}`, { token: me })).body.stream.own_fallback, true, 'on by default');
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const held = new Map((await rt.store.outputs.forWorker(a.id)).map((o) => [o.id, o.delivery_epoch]));
        assert.strictEqual(held.size, 12);

        // The machine goes silent: lost after its lease, and its places wait OPENRE_OWN_TAKEOVER_MS for it.
        await later(rt, clock, rt.config.workers.leaseMs + 1, server.id, ingestId);
        await coordinator.syncTick();
        assert.strictEqual((await rt.store.workers.get(a.id)).state, 'lost');
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [0, 0, 12]);
        await later(rt, clock, rt.config.outputs.ownTakeoverMs - 1, server.id, ingestId);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [0, 0, 12], 'not before the wait');
        await later(rt, clock, 1, server.id, ingestId);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [10, 0, 2], 'our server carries 10 places');
        const outs = (await request(api.base, 'GET', `/api/v1/sessions/${sessionId}/outputs`, { token: me })).body.outputs;
        const runsOn = Object.fromEntries(outs.map((o) => [o.destination_id, o.runs_on]));
        assert.deepStrictEqual(dests.map((d) => runsOn[d]), [...Array(10).fill('server'), 'own', 'own'], 'the first 10 in their order');
        assert.ok(outs.filter((o) => o.runs_on === 'server').every((o) => o.taken_over));
        const places = (await request(api.base, 'GET', '/api/v1/own-machines', { token: me })).body.places;
        assert.deepStrictEqual(places.map((p) => p.runs_on), [...Array(10).fill('server'), 'own', 'own']);
        assert.ok(places.every((p) => p.stream_id === id && p.machine === null));
        // The route shows where they really run: our restream worker, beside the person's machine that is away.
        const route = (await request(api.base, 'GET', `/api/v1/streams/${id}/route`, { token: me })).body;
        assert.deepStrictEqual(route.devices.map((x) => [x.id, x.kind, x.up]), [[server.id, 'server', true]]);
        assert.deepStrictEqual(route.places.map((x) => (x.device ? x.device.id : null)), [...Array(10).fill(server.id), null, null]);
        assert.strictEqual(route.places[0].words, 'Place 0 stays on OpenVibe\'s server.');
        // Our restream worker runs them as any of its own.
        assert.strictEqual(await count(rt, server.id), 10);

        // The machine comes back: nothing our server took moves, the 2 waiting places go to it, and the epoch it held
        // is gone (its report changes nothing, so it stops).
        const b = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [b.id]), [10, 2, 0]);
        const gone = (await rt.store.outputs.forWorker(server.id))[0];
        const r = await request(api.base, 'POST', `/api/v1/own-machine/${b.id}/outputs/${gone.id}/report`, { token: b.token, body: { epoch: held.get(gone.id), state: 'live' } });
        assert.strictEqual(r.body.applied, false);
        // Never back and forth: a place our server lets go (its worker drains, say) goes back to our server.
        assert.strictEqual(await rt.store.outputs.release(server.id), 10);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [b.id]), [10, 2, 0]);

        // A new place of this session goes to the machine, and so does the whole next session.
        await request(api.base, 'POST', `/api/v1/streams/${id}/destinations`, { token: me, body: { platform: 'custom', name: 'Place 12', server_url: 'rtmp://127.0.0.1:19350/app', stream_key: 'live_key_12' } });
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [b.id]), [10, 3, 0]);
        await rt.store.sessions.transition(sessionId, 'ending');
        await rt.store.sessions.transition(sessionId, 'ended');
        const next = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(id), key: null, protocol: 'rtmp', worker: await rt.store.workers.get(ingestId) });
        await rt.store.sessions.transition(next.session.id, 'live');
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, next.session.id, [server.id], [b.id]), [0, 13, 0]);
    } finally { await api.close(); }
});

t('own_fallback off: the places wait for the machine, however long', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, me, id, sessionId, ingestId } = await ownLive(api, 12);
        const bad = await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { own_fallback: 'yes' } });
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(bad.body.code, 'openre.invalid_field');
        const off = await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { own_fallback: false } });
        assert.strictEqual(off.body.stream.own_fallback, false);
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        await later(rt, clock, rt.config.workers.leaseMs + 1, server.id, ingestId);
        await coordinator.syncTick();
        await later(rt, clock, rt.config.outputs.ownTakeoverMs * 6, server.id, ingestId);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [0, 0, 12]);
    } finally { await api.close(); }
});

t('a machine away for less than the wait gets every place back', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, sessionId, ingestId } = await ownLive(api, 12);
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        await later(rt, clock, rt.config.workers.leaseMs + 1, server.id, ingestId);
        await coordinator.syncTick();
        await later(rt, clock, rt.config.outputs.ownTakeoverMs - 1000, server.id, ingestId);
        const b = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id, b.id]), [0, 12, 0]);
        // Alive and well past the wait: nothing moves to our server.
        await later(rt, clock, rt.config.outputs.ownTakeoverMs, server.id, ingestId, b.id);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [b.id]), [0, 12, 0]);
    } finally { await api.close(); }
});

t('two coordinators at once never both give one place away, nor more than 10', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, sessionId, ingestId } = await ownLive(api, 12);
        const other = createCoordinator({ rt, media: null, log: silent, holder: 'coordinator:other' });
        const one = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(one.id);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        await later(rt, clock, rt.config.workers.leaseMs + 1, one.id, ingestId);
        await coordinator.syncTick();
        // A newer restream generation starts meanwhile: each side may pick another worker.
        const two = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(two.id);
        await later(rt, clock, rt.config.outputs.ownTakeoverMs, one.id, two.id, ingestId);
        const given = await Promise.all([rt.store.outputs.takeOver(await rt.store.workers.get(one.id)), other.syncTick(), rt.store.outputs.takeOver(await rt.store.workers.get(two.id)), coordinator.syncTick()]);
        const taken = given[0] + given[1].outputsTakenOver + given[2] + given[3].outputsTakenOver;
        assert.strictEqual(taken, 10, JSON.stringify(given));
        assert.deepStrictEqual(await where(rt, sessionId, [one.id, two.id], [a.id]), [10, 0, 2]);
        const rows = await rt.db.prepare('SELECT COUNT(*) AS n FROM outputs WHERE session_id = ? AND taken_at IS NOT NULL').get(sessionId);
        assert.strictEqual(Number(rows.n), 10);
    } finally { await api.close(); }
});

/** The machine's heartbeat through the API, and each place it is given reported live. */
async function sending(api, m) {
    const hb = await request(api.base, 'POST', `/api/v1/own-machine/${m.id}/heartbeat`, { token: m.token });
    assert.strictEqual(hb.status, 200, hb.text);
    for (const o of hb.body.outputs) {
        const r = await request(api.base, 'POST', `/api/v1/own-machine/${m.id}/outputs/${o.id}/report`, { token: m.token, body: { epoch: o.epoch, state: 'live' } });
        assert.strictEqual(r.body.applied, true);
    }
    return hb.body.outputs;
}

const addPlace = async (api, me, id, name) => assert.strictEqual((await request(api.base, 'POST', `/api/v1/streams/${id}/destinations`, { token: me,
    body: { platform: 'custom', name, server_url: 'rtmp://127.0.0.1:19350/app', stream_key: `live_key_${name}` } })).status, 201);

t('a machine silent for more than two beats is not given a new place, whatever its lease says', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, me, id, ingestId } = await ownLive(api, 1);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const b = await register(api, LINK_B, OWNER, 'Laptop');
        // b carries nothing, so it would be the first pick; but it is silent for two beats and a bit, a keeps beating.
        await later(rt, clock, 2 * rt.config.workers.heartbeatMs + 1, ingestId, a.id);
        assert.strictEqual((await rt.store.workers.get(b.id)).state, 'ready', 'its lease has not run out');
        await addPlace(api, me, id, 'second');
        await coordinator.syncTick();
        assert.deepStrictEqual([await count(rt, a.id), await count(rt, b.id)], [2, 0]);
        // Heard from again: it is picked as before.
        await later(rt, clock, 0, b.id);
        await addPlace(api, me, id, 'third');
        await coordinator.syncTick();
        assert.deepStrictEqual([await count(rt, a.id), await count(rt, b.id)], [2, 1]);
    } finally { await api.close(); }
});

/** Steps the clock a second at a time (our workers and the awake machines beating) until pred, at most `max` seconds. */
async function secondsUntil(rt, clock, coordinator, awake, pred, max = 60) {
    for (let s = 1; s <= max; s++) {
        await later(rt, clock, 1000, ...awake);
        await coordinator.syncTick();
        if (await pred()) return s;
    }
    return null;
}

t('after one failed machine the next try is our server, not the person\'s other machine, and in the same tick', async () => {
    for (const fallback of [true, false]) {
        const clock = manualClock();
        const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
        const { rt } = api;
        try {
            const { coordinator, me, id, sessionId, ingestId } = await ownLive(api, 2);
            if (!fallback) await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { own_fallback: false } });
            const server = await rt.store.workers.register({ kind: 'restream' });
            await rt.store.workers.ready(server.id);
            const a = await register(api, LINK_A, OWNER, 'Home PC');
            await coordinator.syncTick();
            const held = await sending(api, a);
            assert.strictEqual(held.length, 2);
            const b = await register(api, LINK_B, OWNER, 'Laptop');
            // a is cut off without a word; b beats on.
            const s = await secondsUntil(rt, clock, coordinator, [server.id, ingestId, b.id], async () => (await rt.store.workers.get(a.id)).state === 'lost');
            assert.strictEqual(s, Math.floor(rt.config.workers.leaseMs / 1000) + 1, 'lost once its lease ran out');
            if (!fallback) {
                assert.deepStrictEqual(await where(rt, sessionId, [server.id], [b.id]), [0, 2, 0], 'own_fallback off: the person\'s other machine');
                continue;
            }
            assert.deepStrictEqual(await where(rt, sessionId, [server.id], [b.id]), [2, 0, 0], 'on our server in the tick a was lost');
            // a comes back: told to sign in again before anything else, and what it held is no longer its epoch.
            assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token })).status, 404);
            for (const o of held) {
                assert.strictEqual(await rt.store.outputs.report(o.id, { state: 'live' }, { workerId: a.id, outputEpoch: o.epoch }), null);
                assert.ok((await rt.store.outputs.outputRow(o.id)).delivery_epoch > o.epoch);
            }
        } finally { await api.close(); }
    }
});

t('two machines lost in one tick: our server takes the first 10 places of the session in their order, not the first machine\'s', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, me, dests, sessionId, ingestId } = await ownLive(api, 12, { clock });
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        const b = await register(api, LINK_B, OWNER, 'Laptop');
        await coordinator.syncTick();
        const heldA = await sending(api, a);
        const heldB = await sending(api, b);
        assert.deepStrictEqual([heldA.length, heldB.length], [6, 6]);
        // Each machine sends one of the last two places, so a cap spent machine by machine would keep one of them.
        const destOf = new Map((await rt.store.outputs.outputsOfSession(sessionId)).map((o) => [o.id, o.destination_id]));
        const last = new Set(dests.slice(10));
        for (const held of [heldA, heldB]) assert.strictEqual(held.filter((o) => last.has(destOf.get(o.id))).length, 1);
        // Both are cut off together; our worker and the ingest beat on.
        const s = await secondsUntil(rt, clock, coordinator, [server.id, ingestId], async () => (await rt.store.workers.get(a.id)).state === 'lost');
        assert.strictEqual(s, Math.floor(rt.config.workers.leaseMs / 1000) + 1);
        assert.strictEqual((await rt.store.workers.get(b.id)).state, 'lost', 'in the same tick');
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id, b.id]), [10, 0, 2]);
        const outs = (await request(api.base, 'GET', `/api/v1/sessions/${sessionId}/outputs`, { token: me })).body.outputs;
        const runsOn = Object.fromEntries(outs.map((o) => [o.destination_id, o.runs_on]));
        assert.deepStrictEqual(dests.map((d) => runsOn[d]), [...Array(10).fill('server'), 'own', 'own'], 'the first 10 in their order');
        const places = (await request(api.base, 'GET', '/api/v1/own-machines', { token: me })).body.places;
        assert.deepStrictEqual(places.map((p) => [p.destination_id, p.runs_on]), dests.map((d, i) => [d, i < 10 ? 'server' : 'own']));
        assert.ok(places.slice(10).every((p) => p.machine === null), 'the last two wait without a sender');
    } finally { await api.close(); }
});

t('a place that was live is taken over at once; one that never went live still waits OPENRE_OWN_TAKEOVER_MS', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, sessionId, ingestId } = await ownLive(api, 2);
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const hb = (await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token })).body.outputs;
        await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${hb[0].id}/report`, { token: a.token, body: { epoch: hb[0].epoch, state: 'live' } });
        // The machine says stop (Link quits): both places are pending with nobody, and none of the person's machines is there.
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/stop`, { token: a.token })).status, 204);
        await coordinator.syncTick();
        assert.deepStrictEqual((await rt.store.outputs.forWorker(server.id)).map((o) => o.id), [hb[0].id], 'the live one, with no wait');
        await later(rt, clock, rt.config.outputs.ownTakeoverMs - 1, server.id, ingestId);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [1, 0, 1]);
        await later(rt, clock, 1, server.id, ingestId);
        await coordinator.syncTick();
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [2, 0, 0]);
    } finally { await api.close(); }
});

t('a 10 s hiccup at home changes nothing: the machine keeps its places and epochs, and its lease is not shortened', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock });
    const { rt } = api;
    try {
        const { coordinator, sessionId, ingestId } = await ownLive(api, 2);
        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const pair = sealPair();
        const token = linkToken(LINK_A, OWNER);
        const signIn = await request(api.base, 'POST', '/api/v1/own-machine/register', { token, body: { seal_key: pair.seal_key } });
        const a = { id: signIn.body.machine.id, token };
        // Link stops its senders itself at lease − 2 beats after its last answered heartbeat: after a 10 s hiccup, and
        // before we may give its places to anybody else.
        const { lease_ms: lease, heartbeat_ms: beat } = signIn.body;
        assert.ok(lease - 2 * beat > 10000 && lease - 2 * beat < lease, `lease ${lease}, beat ${beat}`);
        await coordinator.syncTick();
        const held = await sending(api, a);
        // 10 s without a word, and the beat after it.
        for (let s = 0; s < 12; s++) {
            await later(rt, clock, 1000, server.id, ingestId);
            await coordinator.syncTick();
        }
        assert.strictEqual((await rt.store.workers.get(a.id)).state, 'ready');
        assert.deepStrictEqual(await where(rt, sessionId, [server.id], [a.id]), [0, 2, 0]);
        const back = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token });
        assert.deepStrictEqual(back.body.outputs.map((o) => [o.id, o.epoch, o.desired]), held.map((o) => [o.id, o.epoch, 'run']));
    } finally { await api.close(); }
});

t('a copied stream\'s progress (ffmpeg 6, -c copy: frame 0, fps 0) shows time and bytes sent, never 0 fps', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' }, clock: manualClock() });
    const { rt } = api;
    try {
        const { coordinator } = await ownLive(api, 1);
        const a = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        const [o] = (await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/heartbeat`, { token: a.token })).body.outputs;
        const r = await request(api.base, 'POST', `/api/v1/own-machine/${a.id}/outputs/${o.id}/report`, { token: a.token,
            body: { epoch: o.epoch, state: 'live', progress: { frames: 0, fps: 0, kbps: 2500, out_ms: 61000, bytes: 19000000, speed: -1 } } });
        assert.strictEqual(r.body.applied, true);
        const kept = JSON.parse((await rt.store.outputs.outputRow(o.id)).progress);
        assert.deepStrictEqual(kept, { kbps: 2500, out_ms: 61000, bytes: 19000000 });
        assert.strictEqual(progressWords(kept), '2500 kbit/s · 1:01 sent · 19.0 MB');
    } finally { await api.close(); }
    // Our own worker's progress as before; a count of none says nothing, not "0 fps" or "?".
    assert.strictEqual(progressWords({ frame: 900, fps: 30, bitrate_kbps: 6000, speed: 1, out_ms: 3723000 }), '30 fps · 6000 kbit/s · 1:02:03 sent · speed 1');
    assert.strictEqual(progressWords({ frame: 0, fps: 0, speed: 0 }), '');
    assert.strictEqual(progressWords(null), '');
});

t.run();
