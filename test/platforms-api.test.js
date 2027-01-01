'use strict';
// GET /api/v1/platforms (plan new 66): one public, typed destination-platform list for Live and the SDK, with each
// platform's usual server, channel format, transports and the settings the platform itself controls.
const assert = require('assert');
const { bootApi, request } = require('./helpers');
const { PLATFORMS: STORE_PLATFORMS } = require('../server/store/outputs');

(async () => {
    const h = await bootApi();
    try {
        const res = await request(h.base, 'GET', '/api/v1/platforms', {
            headers: { Origin: 'https://reader.example', Cookie: 'ov_token=fixture' },
        });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(res.headers.get('content-type'), /application\/json/);
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=60, must-revalidate');
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(res.headers.has('access-control-allow-credentials'), false);
        assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');

        const body = res.body;
        assert.ok(body && Array.isArray(body.platforms), 'answer is { platforms: [...] }');
        assert.deepStrictEqual(body.platforms.map((p) => p.id), ['twitch', 'youtube', 'kick', 'custom']);
        // RobotStreamer is listed only with OPENRE_ROBOTSTREAMER on (test/robotstreamer-destination.test.js).
        assert.deepStrictEqual(new Set(body.platforms.map((p) => p.id)), new Set(STORE_PLATFORMS.filter((p) => p !== 'robotstreamer')), 'matches the store platforms');
        for (const p of body.platforms) {
            assert.strictEqual(typeof p.id, 'string');
            assert.strictEqual(typeof p.name, 'string');
            assert.ok(p.usual_server === null || typeof p.usual_server === 'string', `${p.id} usual_server`);
            assert.ok(Array.isArray(p.transports) && p.transports.length && p.transports.every((t) => ['rtmp', 'rtmps', 'srt'].includes(t)), `${p.id} transports`);
            assert.ok(Array.isArray(p.controls), `${p.id} controls`);
            if (p.id === 'custom') assert.strictEqual(p.channel_format, null);
            else {
                assert.strictEqual(typeof p.channel_format.label, 'string');
                assert.ok(new RegExp(p.channel_format.pattern).test(p.id === 'youtube' ? 'UCabcdefghijkl' : 'Some_One'), `${p.id} pattern accepts`);
            }
        }
        const byId = Object.fromEntries(body.platforms.map((p) => [p.id, p]));
        assert.strictEqual(byId.twitch.usual_server, 'rtmps://live.twitch.tv/app');
        assert.strictEqual(byId.youtube.usual_server, 'rtmp://a.rtmp.youtube.com/live2');
        assert.strictEqual(byId.kick.usual_server, null);
        assert.strictEqual(byId.custom.usual_server, null);
        assert.deepStrictEqual(byId.twitch.transports, ['rtmp', 'rtmps']);
        assert.deepStrictEqual(byId.youtube.transports, ['rtmp', 'rtmps']);
        assert.deepStrictEqual(byId.kick.transports, ['rtmps']);
        assert.deepStrictEqual(byId.custom.transports, ['rtmp', 'rtmps', 'srt']);
        assert.deepStrictEqual(byId.twitch.controls, ['recording', 'visibility']);
        assert.deepStrictEqual(byId.youtube.controls, ['recording', 'visibility']);
        assert.deepStrictEqual(byId.kick.controls, ['recording', 'visibility']);
        assert.deepStrictEqual(byId.custom.controls, []);
        assert.strictEqual(byId.twitch.channel_format.normalize, 'lowercase');
        assert.strictEqual(byId.kick.channel_format.normalize, 'lowercase');
        assert.ok(!new RegExp(byId.youtube.channel_format.pattern).test('not-a-channel-id'));
        assert.ok(!new RegExp(byId.twitch.channel_format.pattern).test('has space'));
        const text = JSON.stringify(body);
        assert.ok(!/stream_key|passphrase|secret/i.test(text), 'metadata only, no secrets');

        const head = await request(h.base, 'HEAD', '/api/v1/platforms', { headers: { Origin: 'https://reader.example' } });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(head.text, '');

        const opt = await request(h.base, 'OPTIONS', '/api/v1/platforms', { headers: {
            Origin: 'https://reader.example', 'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'accept, content-type',
        } });
        assert.strictEqual(opt.status, 204);
        assert.strictEqual(opt.headers.get('access-control-allow-origin'), '*');
        assert.match(opt.headers.get('access-control-allow-methods') || '', /GET/);
        const badOpt = await request(h.base, 'OPTIONS', '/api/v1/platforms', { headers: {
            Origin: 'https://reader.example', 'Access-Control-Request-Method': 'POST',
        } });
        assert.strictEqual(badOpt.status, 403);

        for (const [method, p] of [['GET', '/api/v1/platforms/sibling'], ['POST', '/api/v1/platforms']]) {
            const other = await request(h.base, method, p, { headers: { Origin: 'https://reader.example' } });
            assert.notStrictEqual(other.status, 200, `${method} ${p} is not public`);
            assert.strictEqual(other.headers.has('access-control-allow-origin'), false);
        }
    } finally {
        await h.close();
    }
    console.log('platforms list: typed public destination platforms with servers, channel formats, transports and platform controls');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
