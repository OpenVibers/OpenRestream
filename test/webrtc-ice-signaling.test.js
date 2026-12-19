'use strict';

// Exercise the real broadcaster/viewer WebSocket handlers on loopback. Only admission and
// the SFU transport are fixtures: this tests the ICE configuration on the wire, not playback.
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const { load } = require('../server/config');
const { createSignaling } = require('../workers/webrtc/signaling');

const SESSION = 'ses_00000000000000000000000000';
const CANDIDATES = [{ foundation: '1', ip: '127.0.0.1', port: 10200, protocol: 'udp', type: 'host' }];

function message(ws, type) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${type}`)), 4000);
        const fail = (err) => finish(err);
        const closed = () => finish(new Error(`Socket closed before ${type}`));
        function read(data) {
            let body;
            try { body = JSON.parse(data); } catch (err) { return finish(err); }
            if (body.type === type) finish(null, body);
        }
        function finish(err, body) {
            clearTimeout(timer);
            ws.off('message', read);
            ws.off('error', fail);
            ws.off('close', closed);
            if (err) reject(err);
            else resolve(body);
        }
        ws.on('message', read);
        ws.once('error', fail);
        ws.once('close', closed);
    });
}

async function check(env, expectedIce) {
    const sockets = [];
    const { webrtc } = load(env);
    const sfu = {
        hasRouter: (id) => id === SESSION,
        getViewerCount: () => 0,
        createTransport: async (id) => {
            assert.equal(id, SESSION);
            return { id: 'fixture-transport', iceCandidates: CANDIDATES };
        },
        closePeer() {},
    };
    const signaling = createSignaling({ sfu, iceServers: webrtc.stunUrls, admit: async () => ({ sessionId: SESSION }) });
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    server.on('upgrade', (req, socket, head) => {
        signaling.handleUpgrade(req, socket, head)
            .then((handled) => { if (!handled) socket.destroy(); })
            .catch(() => socket.destroy());
    });
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const base = `ws://127.0.0.1:${server.address().port}`;
        for (const [role, path, prefix] of [
            ['broadcaster', '/b/fixture-encoder', 'sfu'],
            ['viewer', `/w/${SESSION}`, 'sfu-viewer'],
        ]) {
            const ws = new WebSocket(base + path);
            sockets.push(ws);
            const welcome = await message(ws, 'welcome');
            assert.equal(welcome.role, role);
            assert.deepEqual(welcome.iceServers, expectedIce, `${role} welcome ICE`);
            const transport = message(ws, `${prefix}-transport-created`);
            ws.send(JSON.stringify({ type: `${prefix}-create-transport` }));
            const created = await transport;
            assert.equal(created.id, 'fixture-transport');
            assert.deepEqual(created.iceServers, expectedIce, `${role} transport ICE`);
            assert.deepEqual(created.iceCandidates, CANDIDATES, `${role} still receives the SFU candidate`);
        }
    } finally {
        for (const ws of sockets) {
            ws.on('error', () => {});
            ws.terminate();
        }
        signaling.closeAll();
        if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
}

(async () => {
    await check({}, []);
    await check({ OPENRE_WEBRTC_STUN: '' }, []);
    await check({ OPENRE_WEBRTC_STUN: ' stun:fixture.invalid:3478, turns:fixture.invalid:443 ' }, [
        { urls: 'stun:fixture.invalid:3478' },
        { urls: 'turns:fixture.invalid:443' },
    ]);
    console.log('webrtc-ice-signaling: publisher and viewer have no default ICE servers and preserve explicit overrides');
})().catch((err) => { console.error(err); process.exitCode = 1; });
