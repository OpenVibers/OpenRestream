'use strict';
// GET /api/v1/streaming/capabilities (Streaming Core order step 8): OpenRestream describes what its workers accept
// (WebRTC/WHIP, RTMP, JSMPEG) and serve (WebRTC viewers, HTTP-FLV/MSE, JSMPEG) in the contract shape, anonymously
// and CORS-open, with no keys/secrets and no endpoint from a localhost/non-TLS broad configuration.
const assert = require('assert');
const express = require('express');
const contracts = require('openvibe-contracts');
const { capabilities, mountPublicCapabilities, PATH, REF } = require('../server/streaming-capabilities');
const { bootApi, request } = require('./helpers');

const baseConfig = {
    baseUrl: 'https://openre.stream',
    rtmp: { publicHost: 'ingest.openre.example', publicPort: 1936 },
    webrtc: {
        publicHost: 'ingest.openre.example', publicPort: 443,
        media: { mediaCodecs: [
            { mimeType: 'audio/opus' }, { mimeType: 'video/VP8' }, { mimeType: 'video/H264' },
            { mimeType: 'video/H264' }, { mimeType: 'video/bad codec' },
        ] },
    },
    jsmpeg: { publicHost: 'ingest.openre.example', publicPort: 9736 },
};
const valid = (doc) => contracts.validate(REF, doc).valid === true;

(async () => {
    // Pure shape: configured public endpoints and router codecs only.
    const doc = capabilities(baseConfig);
    assert.deepStrictEqual(doc, {
        service: 'openre',
        ingest: [
            { kind: 'webrtc', codecs: ['opus', 'vp8', 'h264'], url: 'wss://ingest.openre.example/b', enabled: true },
            { kind: 'whip', codecs: ['opus', 'vp8', 'h264'], url: 'https://ingest.openre.example/whip', enabled: true },
            { kind: 'rtmp', url: 'rtmp://ingest.openre.example:1936/live', enabled: true },
            { kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], enabled: true },
        ],
        egress: [
            { tech: 'webrtc', codecs: ['opus', 'vp8', 'h264'], latency_class: 'realtime', enabled: true },
            { tech: 'mse', latency_class: 'low', enabled: true },
            { tech: 'jsmpeg', codecs: ['mpeg1', 'mp2'], latency_class: 'low', enabled: true },
        ],
        transcode: { allowed: false, targets: [] },
    });
    assert.strictEqual(valid(doc), true);
    assert.ok(!/secret|passphrase|key=|stream_key/i.test(JSON.stringify(doc)), 'no credentials in the capability document');

    // 1935 is the default RTMP port and is omitted from the advertised URL.
    assert.strictEqual(capabilities({ ...baseConfig, rtmp: { publicHost: 'ingest.openre.example', publicPort: 1935 } })
        .ingest.find((x) => x.kind === 'rtmp').url, 'rtmp://ingest.openre.example/live');

    // Unsuitable authorities never become public endpoints; the kind is still described (schema allows no URL).
    for (const bad of [
        { publicHost: 'localhost', publicPort: 1936 },
        { publicHost: '127.0.0.1', publicPort: 1936 },
        { publicHost: 'ingest.openre.example:1936', publicPort: 1936 },
        { publicHost: 'ingest.openre.example', publicPort: 0 },
    ]) {
        const c = capabilities({ ...baseConfig, rtmp: bad });
        assert.strictEqual('url' in c.ingest.find((x) => x.kind === 'rtmp'), false, JSON.stringify(bad));
        assert.strictEqual(valid(c), true);
    }
    for (const bad of [
        { publicHost: 'localhost', publicPort: 443 },
        { publicHost: '10.0.0.1', publicPort: 443 },
        { publicHost: 'ingest.openre.example', publicPort: 9936 },
        { publicHost: 'ingest.openre.example/path', publicPort: 443 },
    ]) {
        const c = capabilities({ ...baseConfig, webrtc: { ...baseConfig.webrtc, ...bad } });
        for (const kind of ['webrtc', 'whip']) assert.strictEqual('url' in c.ingest.find((x) => x.kind === kind), false, `${kind}: ${JSON.stringify(bad)}`);
        assert.strictEqual(valid(c), true);
    }
    // No configured router codecs: the kinds remain, without an invented codec list.
    const bare = capabilities({ ...baseConfig, webrtc: { publicHost: 'ingest.openre.example', publicPort: 443 } });
    assert.strictEqual('codecs' in bare.ingest.find((x) => x.kind === 'webrtc'), false);
    assert.strictEqual(valid(bare), true);

    // Mounted in the real API before credentialed /api/v1: anonymous GET/HEAD/OPTIONS and contract validation.
    const h = await bootApi({ env: {
        OPENRE_RTMP_PUBLIC_HOST: 'ingest.openre.example', OPENRE_RTMP_PUBLIC_PORT: '1936',
        OPENRE_WEBRTC_PUBLIC_HOST: 'ingest.openre.example', OPENRE_WEBRTC_PUBLIC_PORT: '443',
        OPENRE_JSMPEG_PUBLIC_HOST: 'ingest.openre.example', OPENRE_JSMPEG_PUBLIC_PORT: '9736',
    } });
    try {
        const res = await request(h.base, 'GET', PATH, { headers: { Cookie: 'ov_token=fixture', Origin: 'https://reader.example' } });
        assert.strictEqual(res.status, 200);
        assert.match(res.headers.get('content-type'), /application\/json/);
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=60, must-revalidate');
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(res.headers.has('access-control-allow-credentials'), false);
        assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.deepStrictEqual(res.body, doc);
        assert.strictEqual(valid(res.body), true);

        const head = await request(h.base, 'HEAD', PATH, { headers: { Origin: 'https://reader.example' } });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(head.text, '');

        const opt = await request(h.base, 'OPTIONS', PATH, { headers: {
            Origin: 'https://reader.example', 'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'accept, content-type',
        } });
        assert.strictEqual(opt.status, 204);
        assert.strictEqual(opt.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(opt.headers.has('access-control-allow-credentials'), false);
        assert.match(opt.headers.get('access-control-allow-methods') || '', /GET/);
        for (const badHeaders of [{ 'Access-Control-Request-Method': 'POST' }, { 'Access-Control-Request-Headers': 'Authorization' }]) {
            const bad = await request(h.base, 'OPTIONS', PATH, { headers: { Origin: 'https://reader.example', ...badHeaders } });
            assert.strictEqual(bad.status, 403);
            assert.strictEqual(bad.headers.has('access-control-allow-origin'), false);
        }
        // Only the exact path/methods are public; the sibling and POST still go through credentialed /api/v1.
        for (const [method, p] of [['GET', PATH + '/sibling'], ['POST', PATH]]) {
            const other = await request(h.base, method, p, { headers: { Origin: 'https://reader.example' } });
            assert.notStrictEqual(other.status, 200, `${method} ${p} is not public`);
            assert.strictEqual(other.headers.has('access-control-allow-origin'), false);
        }
    } finally { await h.close(); }

    // A missing/broken contract registry fails closed (503), never serving an unvalidated shape.
    const app = express();
    mountPublicCapabilities(app, { config: baseConfig, contracts: { resolve() { throw new Error('no contract'); } } });
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${PATH}`);
        assert.strictEqual(res.status, 503);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
    } finally { await new Promise((resolve) => server.close(resolve)); }

    console.log('streaming capabilities: OpenRestream advertises contract-valid anonymous capabilities, safe public URLs only, CORS GET/HEAD/OPTIONS and 503 without a validator');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
