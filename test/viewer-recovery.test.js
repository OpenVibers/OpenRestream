'use strict';
// A viewer's recovery messages (Live's ov-viewer-health ladder), over the real signaling socket with a fake SFU. Until
// 12-09 OpenRestream dropped them: a robot's picture that froze on the owner's phone never came back, because the
// player closed its receive transport for the restart and no sfu-viewer-ready followed.
//   - sfu-viewer-keyframe asks the viewer's video consumers for a keyframe and answers sfu-keyframe-requested, at most
//     one ask per consumer every 2 s (the second ask right after is throttled);
//   - sfu-viewer-restart drops the viewer's consumers and transports and answers a fresh sfu-viewer-ready;
//   - sfu-viewer-telemetry is taken quietly (no error).
//   node test/viewer-recovery.test.js
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');
const { createSignaling } = require('../workers/webrtc/signaling');
const { viewerKeyframes } = require('../workers/webrtc/sfu');

const SESSION = 'ses_01M9EGR069VB1R44D1DXS30FE7';
const silent = { log() {}, warn() {}, error() {} };

// A fake SFU around one room; the keyframe asks go through sfu.js's own viewerKeyframes.
function fakeSfu() {
    const asks = [];
    const closed = [];
    const consumers = new Map();
    const consumer = (id, kind) => ({ id, kind, closed: false, requestKeyFrame: async () => { asks.push(id); } });
    return {
        asks, closed,
        addConsumers(peerId) {
            consumers.set('c-video', { consumer: consumer('c-video', 'video'), peerId });
            consumers.set('c-audio', { consumer: consumer('c-audio', 'audio'), peerId });
            consumers.set('c-other', { consumer: consumer('c-other', 'video'), peerId: 'vw-someone-else' });
        },
        hasRouter: (id) => id === SESSION,
        hasProducers: () => true,
        getRouterCapabilities: async () => ({ codecs: [{ kind: 'video', mimeType: 'video/H264' }] }),
        getProducers: () => [{ id: 'p-video', kind: 'video', paused: false, dtlsState: 'connected', iceState: 'connected' }],
        getViewerCount: () => 1,
        closePeer: (sessionId, peerId) => { closed.push(peerId); for (const [k, e] of [...consumers]) if (e.peerId === peerId) consumers.delete(k); },
        requestViewerKeyframes: (sessionId, peerId, opts) => viewerKeyframes(consumers, peerId, opts),
    };
}

(async () => {
    const sfu = fakeSfu();
    const signaling = createSignaling({ sfu, iceServers: [], admit: async () => ({ error: 'no' }), log: silent });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => { signaling.handleUpgrade(req, socket, head); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/w/${SESSION}`);
    const inbox = [];
    ws.on('message', (d) => inbox.push(JSON.parse(String(d))));
    await new Promise((ok, fail) => { ws.once('open', ok); ws.once('error', fail); });
    const next = async (type, ms = 3000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const i = inbox.findIndex((m) => m.type === type); if (i >= 0) return inbox.splice(i, 1)[0]; await new Promise((r) => setTimeout(r, 10)); }
        throw new Error(`no ${type} (got ${inbox.map((m) => m.type).join(', ')})`);
    };
    const welcome = await next('welcome');
    sfu.addConsumers(welcome.peerId);

    ws.send(JSON.stringify({ type: 'sfu-viewer-keyframe' }));
    let r = await next('sfu-keyframe-requested');
    assert.deepStrictEqual([r.asked, r.throttled], [1, 0], 'one video consumer asked (not the audio one, not another viewer\'s)');
    ws.send(JSON.stringify({ type: 'sfu-viewer-keyframe' }));
    r = await next('sfu-keyframe-requested');
    assert.deepStrictEqual([r.asked, r.throttled], [0, 1], 'asked again at once: throttled');

    ws.send(JSON.stringify({ type: 'sfu-viewer-telemetry', streamId: '3264', data: { framesDecoded: 10 } }));
    ws.send(JSON.stringify({ type: 'sfu-viewer-restart' }));
    const ready = await next('sfu-viewer-ready');
    assert.deepStrictEqual(ready.producers, [{ id: 'p-video', kind: 'video' }], 'a fresh sfu-viewer-ready with the live producers');
    assert.deepStrictEqual(sfu.closed, [welcome.peerId], 'the viewer\'s old consumers and transports were dropped');
    assert.ok(!inbox.some((m) => m.type === 'sfu-viewer-error'), 'telemetry is taken quietly');

    ws.close();
    server.close();
    signaling.closeAll();
    console.log('viewer-recovery: keyframe asks (throttled), a restart answered with a fresh ready, telemetry taken: passed');
})().catch((e) => { console.error(e); process.exit(1); });
