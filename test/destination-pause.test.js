'use strict';
// A destination that kept failing is paused (15 min, 1 h, 6 h, a day). A new key, a new address or turning it on again is
// the owner's answer: the pause starts over at once. A name, the same key again, or any other field does not lift it.
// GET /api/v1/destinations/:id answers one destination as the stream's list does, to its owner and to nobody else.
const assert = require('assert');
const { bootApi, request, userToken, serviceToken, suite, OWNER, OTHER } = require('./helpers');

const t = suite('destination-pause');
const owner = userToken();
let api;
let streamId;

async function paused(body = {}) {
    const r = await request(api.base, 'POST', `/api/v1/streams/${streamId}/destinations`, { token: owner, body: { platform: 'custom', server_url: 'rtmp://ingest.example.org/app', stream_key: 'fixture-key-one', ...body } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const id = r.body.destination.id;
    await api.rt.store.outputs.markDestinationFailure(id, 'the destination rejected the stream key');
    await api.rt.store.outputs.markDestinationFailure(id, 'the destination rejected the stream key');
    return id;
}
const get = async (id, token = owner) => request(api.base, 'GET', `/api/v1/destinations/${id}`, { token });
const patch = async (id, body) => {
    const r = await request(api.base, 'PATCH', `/api/v1/destinations/${id}`, { token: owner, body });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.body.destination;
};
const stillPaused = (d) => { assert.strictEqual(d.consecutive_failures, 2); assert.ok(Date.parse(d.cooldown_until) > Date.now()); };
const lifted = (d) => { assert.strictEqual(d.consecutive_failures, 0); assert.strictEqual(d.cooldown_until, null); };

t('setup', async () => {
    api = await bootApi();
    const r = await request(api.base, 'POST', '/api/v1/streams', { token: owner, body: { title: 'Pauses' } });
    streamId = r.body.stream.id;
});

t('GET /destinations/:id: the one destination as in the list, masked; 404 for anybody else', async () => {
    const id = await paused();
    const one = await get(id);
    assert.strictEqual(one.status, 200, JSON.stringify(one.body));
    const inList = (await request(api.base, 'GET', `/api/v1/streams/${streamId}/destinations`, { token: owner })).body.destinations.find(d => d.id === id);
    const still = ({ cooldown_ms, ...rest }) => rest;   // counts down between the two reads
    assert.deepStrictEqual(still(one.body.destination), still(inList));
    assert.ok(!JSON.stringify(one.body).includes('fixture-key-one'), 'never the key');
    stillPaused(one.body.destination);
    assert.strictEqual((await get(id, userToken({ subjectId: OTHER }))).status, 404);
    assert.strictEqual((await get(id, serviceToken('live', ['openre.output.write']))).status, 403, 'read needs openre.output.read');
    const asLive = await request(api.base, 'GET', `/api/v1/destinations/${id}`, { token: serviceToken('live', ['openre.output.read']), headers: { 'X-OV-Subject': OWNER } });
    assert.strictEqual(asLive.status, 200, 'a service acting for the owner reads it');
    assert.strictEqual((await get('dst_00000000000000000000000000')).status, 404);
});

t('a name, the same key again or quality leave the pause; a new key lifts it and the last error stays to read', async () => {
    const id = await paused();
    stillPaused(await patch(id, { name: 'Renamed', quality_preset: 'high' }));
    stillPaused(await patch(id, { stream_key: 'fixture-key-one' }));
    const d = await patch(id, { stream_key: 'fixture-key-two' });
    lifted(d);
    assert.match(d.last_error, /rejected the stream key/);
});

t('a new address lifts it; the same address again does not', async () => {
    const id = await paused();
    stillPaused(await patch(id, { server_url: 'rtmp://ingest.example.org/app' }));
    lifted(await patch(id, { server_url: 'rtmp://ingest2.example.org/app' }));
});

t('turning it on again lifts it; saving it on while it is on does not', async () => {
    const id = await paused();
    stillPaused(await patch(id, { enabled: true }));
    stillPaused(await patch(id, { enabled: false }));
    lifted(await patch(id, { enabled: true }));
});

t('teardown', async () => { await api.close(); });

t.run();
