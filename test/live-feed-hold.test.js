'use strict';
// The hold of Live's one feed from an FLV (a stream that came to Live by RTMP) is the streamer's own (server/hold.js),
// as an RTMP ingest's is: the card in their colours, none when they chose no hold. And the hold relay keeps the rule of
// our own RTMP ingests: an encoder that connects and never sends gets the card (and its hold time) too; only Live's
// feed, which ends such a source itself, opts out. No real ffmpeg: a stand-in "ffmpeg" writes down the card's
// arguments, and a stand-in Live serves FLV tags.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { createHoldRelay, flvTag } = require('../workers/hold-relay');
const { createWebrtc } = require('../workers/webrtc');
const { bootApi, request, serviceToken, freePort, waitFor, suite, silent, tmpDir, OWNER } = require('./helpers');

const t = suite('live-feed-hold');
const FLV_HEAD = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9, 0, 0, 0, 0]);
const keyframe = (ts) => flvTag(9, ts, Buffer.from([0x17, 0x01, 0, 0, 0, 1, 2, 3]));
let live;
let livePort;
const listeners = new Set();
let dir;
let fakeFfmpeg;

/** Live's stand-in: /live/x.flv answers the FLV header and then whatever send() writes. */
t('setup: the stand-in Live and the stand-in ffmpeg', async () => {
    live = http.createServer((req, res) => {
        if (!req.url.startsWith('/live/')) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': 'video/x-flv' });
        res.write(FLV_HEAD);
        listeners.add(res);
        res.on('close', () => listeners.delete(res));
        return undefined;
    });
    await new Promise(r => live.listen(0, '127.0.0.1', r));
    livePort = live.address().port;
    dir = tmpDir();
    fakeFfmpeg = path.join(dir, 'ffmpeg');
    fs.writeFileSync(fakeFfmpeg, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/card-args"\nexec sleep 30\n`, { mode: 0o755 });
});
let ts = 0;
function send(count) { for (let i = 0; i < count; i++) { ts += 33; for (const res of listeners) res.write(keyframe(ts)); } }
const drop = () => { for (const res of listeners) res.destroy(); };
const cardArgs = () => { try { return fs.readFileSync(path.join(dir, 'card-args'), 'utf8'); } catch { return null; } };

t('the hold relay: a source that never sends gets the card and its hold time (as before); cardFirst: false gets none', async () => {
    for (const cardFirst of [true, false]) {
        const spawned = [];
        let lost = 0;
        const spawnImpl = () => { const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {}; spawned.push(p); return p; };
        const relay = createHoldRelay({ sessionId: 'ses_test', rawUrl: `http://127.0.0.1:${livePort}/live/quiet.flv`, params: () => ({}), config: { hold: { stallMs: 300 }, outputs: { ffmpegPath: 'ffmpeg' } },
            log: silent, spawnImpl, cardFirst, onLost: () => { lost++; } });
        relay.attach();
        await waitFor(() => listeners.size === 1, { what: 'the relay reading' });
        if (cardFirst) {
            await waitFor(() => relay.state() === 'card', { what: 'the card for an encoder that sends nothing', timeoutMs: 3000 });
            assert.strictEqual(spawned.length, 1);
            assert.strictEqual(lost, 1, 'its hold time starts');
        } else {
            // It stops before it ever sent (the stall would come to the same place, later): nothing of the card.
            for (const res of listeners) res.end();
            await waitFor(() => !relay.reading(), { what: 'the source over' });
            assert.strictEqual(relay.state(), 'waiting');
            assert.strictEqual(spawned.length, 0, 'no card');
            assert.strictEqual(lost, 0);
        }
        relay.close();
        drop();
        await waitFor(() => listeners.size === 0, { what: 'the stand-in let go' });
    }
});

/** The API and a WebRTC worker (a stand-in SFU) taking Live's FLV; a stream on Live slot `slot` with its own hold. */
async function feedOn(slot, env, hold) {
    const egress = await freePort();
    const api = await bootApi({ env: {
        OPENRE_LIVE_FEED: 'on', OPENRE_LIVE_FEED_SOURCES: `127.0.0.1:${livePort}`, OPENRE_LIVE_LINK: 'off', OPENRE_THUMBNAILS: 'off',
        OPENRE_WEBRTC_PORT: String(await freePort()), OPENRE_WEBRTC_BIND: '127.0.0.1', OPENRE_WORKER_HEARTBEAT_MS: '60000', OPENRE_FFMPEG_PATH: fakeFfmpeg,
        OPENRE_WEBRTC_INTERNAL_PORT_MIN: String(egress), OPENRE_WEBRTC_INTERNAL_PORT_MAX: String(egress + 20), ...env,
    } });
    const sfu = Object.assign(new EventEmitter(), { available: true, init: async () => {}, setAnnouncedIp() {}, closeSession() {}, closeAll() {}, getViewerCount: () => 0, findProducerByKind: () => null, hasProducers: () => false, getProducers: () => [], closePlainConsumer() {} });
    const worker = createWebrtc({ rt: api.rt, log: silent, exit: () => {}, sfuImpl: sfu });
    await worker.start();
    const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'], title: `Slot ${slot}`, external_refs: [{ service: 'live', type: 'managed_stream', id: slot }] });
    await api.rt.store.definitions.update(definition.id, { hold });
    await api.rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmp://127.0.0.1:1/app', stream_key: 'fixture-dest-key' });
    const as = { token: serviceToken('live', ['openre.stream.write', 'openre.session.read', 'openre.session.end']), headers: { 'X-OV-Subject': OWNER } };
    const r = await request(api.base, 'POST', '/api/v1/live-feeds', { ...as, body: { live_slot_id: slot, live_stream_id: '9103', source: { kind: 'flv', url: `http://127.0.0.1:${livePort}/live/obs-${slot}.flv` } } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const id = r.body.feed.session_id;
    await waitFor(() => listeners.size === 1, { what: 'the worker reading Live\'s FLV' });
    const session = async () => (await request(api.base, 'GET', `/api/v1/sessions/${id}`, as)).body.session;
    const close = async () => { await worker.runtime.stop(); await worker.close(); await api.close(); };
    return { api, worker, as, id, session, close };
}

t('an FLV feed that stops is held on the card in the streamer\'s own colours', async () => {
    const f = await feedOn('86', { OPENRE_HOLD: 'on', OPENRE_HOLD_STALL_MS: '500', OPENRE_WEBRTC_MEDIA_STALL_MS: '20000' }, { minutes: 15, background: '#ffeecc', text: '#112233' });
    send(3);
    await waitFor(async () => (await f.session()).state === 'live', { what: 'live on the first tags' });
    // Live's copy stays open and sends nothing: the card after the stall, in the stream's colours.
    const args = await waitFor(cardArgs, { what: 'the card started', timeoutMs: 5000 });
    assert.match(args, /color=c=0xffeecc:/, 'the streamer\'s background');
    assert.match(args, /fontcolor=0x112233:/, 'the streamer\'s words');
    await waitFor(async () => (await f.session()).media_info.source_lost_at, { what: 'the source held as lost' });
    assert.strictEqual((await f.session()).state, 'live');
    await request(f.api.base, 'POST', `/api/v1/sessions/${f.id}/end`, f.as);
    drop();
    await f.close();
});

t('an FLV feed of a streamer who chose no hold: no card, it ends as feed_stopped', async () => {
    fs.rmSync(path.join(dir, 'card-args'), { force: true });
    const f = await feedOn('87', { OPENRE_HOLD: 'on', OPENRE_HOLD_STALL_MS: '500', OPENRE_WEBRTC_MEDIA_STALL_MS: '3000' }, { minutes: 0 });
    send(3);
    await waitFor(async () => (await f.session()).state === 'live', { what: 'live' });
    const ended = await waitFor(async () => { const x = await f.session(); return x.state === 'ended' ? x : null; }, { what: 'ended', timeoutMs: 12000 });
    assert.strictEqual(ended.end_reason, 'feed_stopped');
    assert.strictEqual(ended.media_info.source_lost_at || null, null, 'never held');
    assert.strictEqual(cardArgs(), null, 'no card');
    drop();
    await f.close();
});

t('teardown', async () => { drop(); live.close(); });

t.run();
