'use strict';
// The stream that never drops (OPENRE_HOLD) at the door: who may take a live session over, a reconnect that leaves
// while it is being admitted, a store that fails on the way back, and a generation that drains. Real ffmpeg encoders
// against the real RTMP ingest.
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const nmsContext = require('node-media-server/src/node_core_ctx');
const { createRtmpIngest } = require('../workers/rtmp-ingest');
const { flvParser } = require('../workers/hold-relay');
const { runtime, freePort, waitFor, suite, hasFfmpeg, silent, OWNER } = require('./helpers');

if (!hasFfmpeg()) {
    console.log('hold-admission: skipped (no ffmpeg on PATH)');
    process.exit(0);
}

const t = suite('hold-admission');
const procs = [];
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } } });

function source(url) {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15', '-c:a', 'aac', '-b:a', '64k', '-f', 'flv', url], { stdio: ['ignore', 'ignore', 'ignore'] });
    p.exited = new Promise(r => p.on('exit', (code, signal) => r({ code, signal })));
    procs.push(p);
    return p;
}

function reader(url) {
    const m = { video: 0, ended: false };
    const feed = flvParser((tag) => { if (tag.type === 9) m.video++; });
    http.get(url, (res) => { res.on('data', feed); res.on('end', () => { m.ended = true; }); }).on('error', () => { m.ended = true; });
    return m;
}

const exited = (p, what) => waitFor(() => p.exitCode !== null || p.signalCode !== null, { what, timeoutMs: 20000 });
const rtmpSessions = () => [...nmsContext.sessions.keys()];

let rt;
let ingest;
let rtmpPort;
const url = (k) => `rtmp://127.0.0.1:${rtmpPort}/live/${k}`;
const get = async (id) => await rt.store.sessions.get(id);
const liveOf = async (definitionId) => (await rt.store.sessions.openFor(definitionId)).find(s => s.state === 'live') || null;

async function goLive(definition, k) {
    const p = source(url(k));
    const s = await waitFor(() => liveOf(definition.id), { what: 'session live', timeoutMs: 25000 });
    await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'relay on the source', timeoutMs: 20000 });
    return { p, s };
}

async function held(definition, k) {
    const { p, s } = await goLive(definition, k);
    p.kill('SIGKILL');
    await waitFor(() => ingest.holdState(s.id) === 'card', { what: 'the card', timeoutMs: 20000 });
    await waitFor(() => !ingest.publishers().some(x => x.sessionId === s.id), { what: 'publisher gone', timeoutMs: 20000 });
    return s;
}

t('setup: an RTMP ingest with the hold on', async () => {
    rtmpPort = await freePort();
    const min = 20000 + Math.floor(Math.random() * 20000);
    rt = await runtime({ env: {
        OPENRE_HOLD: '1', OPENRE_HOLD_STALL_MS: '3000', OPENRE_RTMP_PORT: String(rtmpPort), OPENRE_RTMP_BIND: '127.0.0.1',
        OPENRE_RTMP_INTERNAL_PORT_MIN: String(min), OPENRE_RTMP_INTERNAL_PORT_MAX: String(min + 20), OPENRE_WORKER_HEARTBEAT_MS: '250',
    } });
    ingest = createRtmpIngest({ rt, log: silent, exit: () => {} });
    await ingest.start();
});

t('a second publisher with a valid key cannot take over a source that is still sending (a leaked key after a rotation)', async () => {
    const { definition, key: leaked } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Leaked' });
    // The owner rotates because the key leaked, with a grace so the encoder can be updated: the old key still publishes.
    const { key: fresh } = await rt.store.definitions.rotateKey(definition.id, { grace_seconds: 3600 });
    const { p: owner, s } = await goLive(definition, fresh.key);
    const ownerPublisher = ingest.publishers().find(x => x.sessionId === s.id);
    const m = reader(`http://127.0.0.1:${ingest.endpoints().flvPort}/live/${s.id}.flv`);
    await waitFor(() => m.video > 10, { what: 'pictures', timeoutMs: 20000 });

    const intruder = source(url(leaked.key));
    await exited(intruder, 'the intruder refused'); // refused: duplicate_publisher, as without the hold

    assert.strictEqual(owner.exitCode, null, 'the owner\'s encoder is still connected');
    assert.deepStrictEqual(ingest.publishers().filter(x => x.sessionId === s.id), [ownerPublisher], 'the owner\'s publisher is the one on the session');
    assert.strictEqual(ingest.holdState(s.id), 'source');
    const before = m.video;
    await waitFor(() => m.video > before + 10, { what: 'the owner\'s pictures keep coming', timeoutMs: 20000 });
    assert.strictEqual((await get(s.id)).state, 'live');
    owner.kill('SIGINT');
    await waitFor(async () => (await get(s.id)).state === 'ended', { what: 'ended', timeoutMs: 20000 });
});

t('a reconnect that leaves while it is admitted keeps the held session held (no end, no orphaned card)', async () => {
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Blip' });
    const s = await held(definition, key.key);

    // The store answers slowly while the reconnect waits; the reconnect's connection drops meanwhile.
    const realOpenFor = rt.store.sessions.openFor;
    let release;
    let hit = false;
    const gate = new Promise(r => { release = r; });
    rt.store.sessions.openFor = async (...a) => { hit = true; rt.store.sessions.openFor = realOpenFor; await gate; return await realOpenFor(...a); };
    const before = new Set(rtmpSessions());
    const blip = source(url(key.key));
    await waitFor(() => hit, { what: 'reconnect in admission', timeoutMs: 20000 });
    const blipId = rtmpSessions().find(id => !before.has(id));
    assert.ok(blipId, 'the reconnect\'s RTMP session');
    blip.kill('SIGKILL');
    await waitFor(() => !nmsContext.sessions.has(blipId), { what: 'reconnect gone', timeoutMs: 20000 });
    release();

    // The next reconnect goes on in the same session.
    const back = source(url(key.key));
    await waitFor(() => ingest.publishers().some(x => x.sessionId === s.id), { what: 'the next reconnect resumes the session', timeoutMs: 20000 });
    await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'relay back on the source', timeoutMs: 20000 });
    assert.deepStrictEqual((await rt.store.sessions.openFor(definition.id)).map(x => x.id), [s.id]);
    back.kill('SIGINT');
    await waitFor(async () => (await get(s.id)).state === 'ended', { what: 'ended', timeoutMs: 20000 });
    assert.strictEqual(ingest.holdState(s.id), null, 'no relay left behind');
});

t('a store that fails when the source comes back does not leave the card on over a live source', async () => {
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Flaky' });
    const s = await held(definition, key.key);
    const realSetSourceLost = rt.store.sessions.setSourceLost;
    rt.store.sessions.setSourceLost = async (id, lost) => {
        if (!lost) { rt.store.sessions.setSourceLost = realSetSourceLost; throw new Error('could not serialize access'); }
        return await realSetSourceLost(id, lost);
    };
    const first = source(url(key.key));
    await exited(first, 'the publisher closed'); // closed so the encoder tries again, instead of publishing under the card
    assert.strictEqual((await get(s.id)).state, 'live', 'still held');
    const again = source(url(key.key));
    await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'the retry resumes', timeoutMs: 20000 });
    assert.deepStrictEqual((await rt.store.sessions.openFor(definition.id)).map(x => x.id), [s.id]);
    again.kill('SIGINT');
    await waitFor(async () => (await get(s.id)).state === 'ended', { what: 'ended', timeoutMs: 20000 });
});

t('while held: a disabled stream or a revoked key refuses the reconnect, and an end request ends the hold', async () => {
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Changed' });
    let s = await held(definition, key.key);
    await rt.store.definitions.update(definition.id, { state: 'disabled' });
    await exited(source(url(key.key)), 'refused: stream disabled');
    assert.ok(!ingest.publishers().some(x => x.sessionId === s.id));
    await rt.store.definitions.update(definition.id, { state: 'active' });
    const back = source(url(key.key));
    await waitFor(() => ingest.holdState(s.id) === 'source', { what: 'resumed once active again', timeoutMs: 20000 });
    back.kill('SIGKILL');
    await waitFor(() => ingest.holdState(s.id) === 'card', { what: 'held again', timeoutMs: 20000 });
    await rt.store.definitions.rotateKey(definition.id, { grace_seconds: 0 });
    await exited(source(url(key.key)), 'refused: key revoked');
    assert.ok(!ingest.publishers().some(x => x.sessionId === s.id));
    await rt.store.sessions.requestEnd(s.id, 'usr_test');
    s = await waitFor(async () => { const x = await get(s.id); return x.state === 'ended' ? x : null; }, { what: 'ended on request', timeoutMs: 20000 });
    assert.strictEqual(s.end_reason, 'end_requested');
    assert.strictEqual(ingest.holdState(s.id), null);
});

t('a draining generation holds nothing: its reconnects land on the new generation, which must be able to admit them', async () => {
    const one = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Held at drain' });
    const two = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Lost after drain' });
    const heldAtDrain = await held(one.definition, one.key.key);
    const { p, s: live } = await goLive(two.definition, two.key.key);

    await ingest.drain('test');
    await waitFor(async () => (await get(heldAtDrain.id)).state === 'ended', { what: 'the held session ends at the drain', timeoutMs: 20000 });
    p.kill('SIGKILL');
    await waitFor(async () => (await get(live.id)).state === 'ended', { what: 'a source lost while draining ends at once', timeoutMs: 20000 });
    const worker = { id: 'wrk_01J0000000000000000000NEXT', kind: 'rtmp-ingest', generation: 99 };
    for (const d of [one, two]) {
        const a = await rt.store.sessions.admit({ definition: d.definition, key: d.key, protocol: 'rtmp', worker });
        assert.ok(a.session, `the new generation admits the reconnect (${a.error || 'ok'})`);
    }
});

t('teardown', async () => {
    ingest.runtime.stop();
    await ingest.close();
    for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* */ } }
});

t.run();
