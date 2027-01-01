'use strict';
// GET /api/v1/streams/:id/route: which device carries each place of a stream and why, in plain words, and what would
// change with other limits (a dry run of server/routing/plan.js over the same world; nothing moves).
const assert = require('assert');
const { bootApi, request, userToken, suite, OTHER } = require('./helpers');
const { inCatalogue, kbpsOf } = require('../server/routing/world');

const t = suite('routing-route');

t('a place at a catalogue server can go out from a home line; a typed-in address cannot', () => {
    assert.strictEqual(inCatalogue({ platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app' }), true);
    assert.strictEqual(inCatalogue({ platform: 'custom', server_url: 'rtmp://127.0.0.1:19350/app' }), false);
    assert.strictEqual(inCatalogue({ platform: 'twitch', server_url: 'rtmp://somebody.example.net/app' }), false);
    assert.strictEqual(kbpsOf({ platform: 'twitch', quality_preset: 'auto' }), 2628);
    assert.strictEqual(kbpsOf({ platform: 'kick', quality_preset: 'low', custom_video_bitrate: 900 }), 996);
});

t('the route says where each place goes and why, and what a smaller limit would change', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' } });
    const { rt } = api;
    try {
        const me = userToken();
        const s = await request(api.base, 'POST', '/api/v1/streams', { token: me, body: { title: 'Mine', show_on_live: false } });
        const id = s.body.stream.id;
        for (const body of [
            { platform: 'twitch', name: 'Twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_abc' },
            { platform: 'youtube', name: 'YouTube', server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'yt_abc' },
        ]) assert.strictEqual((await request(api.base, 'POST', `/api/v1/streams/${id}/destinations`, { token: me, body })).status, 201);

        const none = await request(api.base, 'GET', `/api/v1/streams/${id}/route`, { token: me });
        assert.strictEqual(none.status, 200, none.text);
        assert.deepStrictEqual(none.body.places.map((x) => [x.name, x.device, x.words]), [
            ['Twitch', null, 'Twitch waits: no device can carry it now.'],
            ['YouTube', null, 'YouTube waits: no device can carry it now.'],
        ]);

        const server = await rt.store.workers.register({ kind: 'restream' });
        await rt.store.workers.ready(server.id);
        const r = await request(api.base, 'GET', `/api/v1/streams/${id}/route`, { token: me });
        assert.deepStrictEqual(r.body.places.map((x) => [x.device.id, x.reason.code, x.kbps, x.words]), [
            [server.id, 'start', 2628, 'Twitch goes through OpenVibe\'s server.'],
            [server.id, 'start', 4160, 'YouTube goes through OpenVibe\'s server.'],
        ]);
        assert.strictEqual(r.body.where, 'server');
        assert.deepStrictEqual(r.body.devices.map((x) => [x.name, x.kind, x.up, x.places]), [['OpenVibe\'s server', 'server', true, 2]]);
        assert.strictEqual(r.body.what_if, null);
        assert.ok(!r.text.includes('live_abc') && !r.text.includes('yt_abc'), 'no key in the plan');

        // Dragging the limit: one place at most on our server, then 3 Mbit/s. Only the places that would change.
        const one = await request(api.base, 'GET', `/api/v1/streams/${id}/route?device=${server.id}&places=1`, { token: me });
        assert.deepStrictEqual(one.body.what_if.limits, { places: 1 });
        assert.deepStrictEqual(one.body.what_if.places.map((x) => [x.name, x.device, x.words]),
            [['YouTube', null, 'YouTube waits: OpenVibe\'s server carries at most 1 place.']]);
        const slow = await request(api.base, 'GET', `/api/v1/streams/${id}/route?device=${server.id}&kbps=3000`, { token: me });
        assert.deepStrictEqual(slow.body.what_if.places.map((x) => x.words), ['YouTube waits: OpenVibe\'s server would need 6.8 Mbit/s; its limit is 3 Mbit/s.']);
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${id}/route`, { token: me })).body.places[1].device.id, server.id, 'a dry run moves nothing');

        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${id}/route?device=wrk_nope`, { token: me })).status, 400);
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${id}/route?device=${server.id}&kbps=-1`, { token: me })).status, 400);
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${id}/route`, { token: userToken({ subjectId: OTHER }) })).status, 404, 'nobody else\'s');

        // On the person's own machines: those are the devices, never our server.
        await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: me, body: { where: 'own' } });
        await rt.store.workers.registerOwn({ owner: s.body.stream.owner.id, link: 'lnk_01J0000000000000000000000A', sealKey: 'x', host: 'Home PC' });
        const own = await request(api.base, 'GET', `/api/v1/streams/${id}/route`, { token: me });
        assert.deepStrictEqual(own.body.devices.map((x) => x.name), ['Home PC']);
        assert.deepStrictEqual(own.body.places.map((x) => x.words), ['Twitch goes through Home PC.', 'YouTube goes through Home PC.']);
    } finally { await api.close(); }
});

t.run();
