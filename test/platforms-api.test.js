'use strict';
// GET /api/v1/platforms: the one list of outside platforms for every OpenVibe site (the whole catalogue), with what
// OpenVibe may do on each, the other spellings and the channel address; the four fields of the first list (plan new 66:
// usual server, channel format, transports, the settings the platform itself controls) stay for its readers; an ETag,
// a day of caching and ?can= to keep the places that can do something.
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const { bootApi, request } = require('./helpers');
const { PLATFORMS: STORE_PLATFORMS } = require('../server/store/outputs');
const catalogue = require('../server/catalogue');

(async () => {
    const h = await bootApi();
    try {
        const res = await request(h.base, 'GET', '/api/v1/platforms', {
            headers: { Origin: 'https://reader.example', Cookie: 'ov_token=fixture' },
        });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(res.headers.get('content-type'), /application\/json/);
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=86400', 'a day of caching');
        const etag = res.headers.get('etag');
        assert.match(etag || '', /^"[A-Za-z0-9_-]{27}"$/, 'a strong ETag');
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(res.headers.has('access-control-allow-credentials'), false);
        assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');

        const body = res.body;
        assert.ok(body && Array.isArray(body.platforms), 'answer is { platforms: [...] }');
        assert.deepStrictEqual(body.abilities, ['video', 'chat_read', 'chat_write', 'log', 'controls', 'link']);
        assert.deepStrictEqual(body.platforms.map((p) => p.id), catalogue.CATALOGUE.map((p) => p.id), 'the whole catalogue, in its order');
        assert.ok(body.platforms.length > 100, `${body.platforms.length} places`);
        for (const id of STORE_PLATFORMS) assert.ok(body.platforms.some((p) => p.id === id), `${id} (saved destinations) is listed`);
        for (const p of body.platforms) {
            assert.deepStrictEqual(Object.keys(p.can), body.abilities, `${p.id} states every ability`);
            assert.ok(Object.values(p.can).every((v) => typeof v === 'boolean'), `${p.id} abilities are true or false`);
            assert.ok(Array.isArray(p.aka), `${p.id} other spellings`);
            assert.ok(p.colour === null || /^#[0-9A-F]{6}$/.test(p.colour), `${p.id} colour`);
            assert.strictEqual(typeof p.offered, 'boolean', `${p.id} offered`);
            if (p.channel) assert.match(p.channel.url, /^https:\/\/.+\{channel\}$/, `${p.id} channel address`);
            assert.strictEqual(typeof p.id, 'string');
            assert.strictEqual(typeof p.name, 'string');
            assert.ok(p.usual_server === null || typeof p.usual_server === 'string', `${p.id} usual_server`);
            assert.ok(Array.isArray(p.transports) && p.transports.length && p.transports.every((t) => ['rtmp', 'rtmps', 'srt', 'webrtc'].includes(t)), `${p.id} transports`);
            assert.ok(Array.isArray(p.controls), `${p.id} controls`);
            if (!['twitch', 'youtube', 'kick'].includes(p.id)) assert.ok(p.channel_format === null || p.id === 'robotstreamer', `${p.id} channel_format`);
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
        assert.deepStrictEqual(byId.twitch.channel_format, { label: 'channel name', pattern: '^[A-Za-z0-9_]{1,25}$', normalize: 'lowercase' }, 'the first list\'s shape');
        assert.strictEqual(byId.twitch.channel.url, 'https://www.twitch.tv/{channel}');
        assert.deepStrictEqual(byId.robotstreamer.can, { video: true, chat_read: false, chat_write: false, log: false, controls: true, link: true });
        assert.strictEqual(byId.robotstreamer.offered, false, 'RobotStreamer waits for its setting');
        assert.strictEqual(byId.twitch.offered, true);
        assert.ok(byId.youtube.aka.includes('YT'), 'other spellings');
        assert.strictEqual(byId.twitch.colour, '#9146FF');
        const text = JSON.stringify(body);
        assert.ok(!/stream_key|passphrase|secret/i.test(text), 'metadata only, no secrets');

        const again = await request(h.base, 'GET', '/api/v1/platforms', { headers: { 'If-None-Match': etag } });
        assert.strictEqual(again.status, 304, 'the same ETag: not modified');
        assert.strictEqual(again.text, '');

        const video = await request(h.base, 'GET', '/api/v1/platforms?can=video');
        assert.strictEqual(video.status, 200);
        assert.strictEqual(video.body.platforms.length, body.platforms.length, 'every place takes video');
        const chat = await request(h.base, 'GET', '/api/v1/platforms?can=chat_read,log');
        assert.strictEqual(chat.status, 200);
        assert.deepStrictEqual(chat.body.platforms.map((p) => p.id), body.platforms.filter((p) => p.can.chat_read && p.can.log).map((p) => p.id));
        assert.ok(chat.body.platforms.length >= 3 && !chat.body.platforms.some((p) => p.id === 'robotstreamer'), 'RobotStreamer\'s chat is never read or kept');
        assert.notStrictEqual(chat.headers.get('etag'), etag, 'each answer its own ETag');
        const repeated = await request(h.base, 'GET', '/api/v1/platforms?can=log&can=chat_read');
        assert.strictEqual(repeated.headers.get('etag'), chat.headers.get('etag'), 'the same question, the same answer');
        const controls = await request(h.base, 'GET', '/api/v1/platforms?can=controls');
        assert.deepStrictEqual(controls.body.platforms.map((p) => p.id), ['robotstreamer']);
        const bad = await request(h.base, 'GET', '/api/v1/platforms?can=chat');
        assert.strictEqual(bad.status, 400, 'an unknown ability is refused');
        assert.match(bad.headers.get('content-type'), /application\/problem\+json/);

        const { platformsDocument } = require('../server/platforms');
        assert.strictEqual(platformsDocument({ robotstreamer: true }).platforms.find((p) => p.id === 'robotstreamer').offered, true, 'offered with its setting on');
        const sdk = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'platforms-json.js')], { encoding: 'utf8' });
        assert.deepStrictEqual(JSON.parse(sdk), body, 'the script writes the same list for openvibe-sdk');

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
    console.log('platforms list: the whole catalogue with abilities, spellings, channel addresses, the first list\'s fields, an ETag and ?can=');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
