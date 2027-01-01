'use strict';
// A person's own machine (OpenVibe.Link, kind restream-own) carries their restreams: signed in with the Link's node
// token, given that person's outputs and nobody else's, keys sealed to it, one place at a time per output.
const assert = require('assert');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');
const { bootApi, request, userToken, manualClock, suite, silent, privateKey, ISSUER, OWNER, OTHER } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { open } = require('../server/own-seal');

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

        // The last machine's lease runs out: the outputs wait for a machine of the person, never for our server.
        clock.advance(rt.config.workers.leaseMs + 1);
        await rt.store.workers.heartbeat(server.id);
        await rt.store.workers.heartbeat(other.id);
        await rt.store.workers.heartbeat(ingest.id);
        await coordinator.syncTick();
        assert.strictEqual((await rt.store.workers.get(b.id)).state, 'lost');
        assert.strictEqual(await count(rt, server.id), 0);
        assert.strictEqual(await count(rt, other.id), 0);
        const c = await register(api, LINK_A, OWNER, 'Home PC');
        await coordinator.syncTick();
        assert.strictEqual(await count(rt, c.id), 12, 'back on the machine once it signs in again');

        const list = await request(api.base, 'GET', '/api/v1/own-machines', { token: me });
        assert.deepStrictEqual(list.body.machines.map((m) => [m.name, m.carries]), [['Home PC', 12]]);
    } finally { await api.close(); }
});

t.run();
