'use strict';
// Twenty OBS streams through the RTMP door at once, and Live away for 20 s (docs/rtmp-door.md, "The push"): what it
// costs in memory and processor time (printed), OBS kept connected throughout, every stream back at Live within 3 s of
// Live's return, and the reconnects a little apart, not all in the same moment. Each publisher is a real loopback
// HTTP-FLV feed (the worker's own, as the door reads it: 30 fps, OBS's key frame every 250 frames, about 3 Mb/s, and
// sound); Live's RTMP server is a stand-in ffmpeg that takes a push while Live is up and fails at once while it is away.
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { Writable } = require('stream');
const { load } = require('../server/config');
const { createDoorPush } = require('../workers/rtmp-door');
const { flvTag } = require('../workers/hold-relay');
const { waitFor, sleep, suite } = require('./helpers');

const t = suite('rtmp-door-many');
const N = 20;
const AWAY_MS = 20000;
const FRAME = Buffer.alloc(12500); // 3 Mb/s at 30 fps
const SOUND = Buffer.alloc(180);
const quiet = { log() {}, warn() {}, error() {} };

/** The publishers' feeds: one timer writes a frame (and sound) to each every 33 ms, a key frame every 250. */
function sources() {
    const feeds = Array.from({ length: N }, () => ({ res: null, closed: 0 }));
    let frame = 0;
    const server = http.createServer((req, res) => {
        const i = Number(/s(\d+)\.flv$/.exec(req.url)[1]);
        res.writeHead(200);
        res.write(Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0]));
        res.write(flvTag(9, 0, Buffer.from([0x17, 0, 0, 0, 0, 1, 0x64, 0, 0x1f])));
        res.write(flvTag(8, 0, Buffer.from([0xaf, 0, 0x12, 0x10])));
        feeds[i].res = res;
        res.on('close', () => { feeds[i].closed++; feeds[i].res = null; });
    });
    const tick = setInterval(() => {
        const ts = Math.round(frame * 1000 / 30);
        const video = Buffer.concat([Buffer.from([frame % 250 ? 0x27 : 0x17, 1, 0, 0, 0]), FRAME]);
        const audio = Buffer.concat([Buffer.from([0xaf, 1]), SOUND]);
        for (const f of feeds) if (f.res) { f.res.write(flvTag(9, ts, video)); f.res.write(flvTag(8, ts, audio)); }
        frame++;
    }, 33);
    return { server, feeds, close: () => { clearInterval(tick); server.closeAllConnections(); server.close(); } };
}

/** Live's RTMP server: while up, a push stays and takes what it gets; while away (restarting), a push fails at once. */
function fakeLive() {
    const live = { up: true, spawns: [], procs: new Set() };
    live.spawnImpl = (_cmd, args) => {
        const p = new EventEmitter();
        p.stream = Number(/s(\d+)$/.exec(args[args.length - 1])[1]);
        p.at = Date.now();
        p.firstWrite = null;
        let gone = false;
        const exit = (code) => { if (gone) return; gone = true; live.procs.delete(p); setImmediate(() => p.emit('exit', code)); };
        p.stdin = new Writable({ write(_c, _e, cb) { p.firstWrite ??= Date.now(); cb(); } });
        p.stdin.on('finish', () => exit(0));
        p.kill = () => exit(null);
        live.spawns.push(p);
        if (live.up) live.procs.add(p); else setTimeout(() => exit(1), 30);
        return p;
    };
    live.away = () => { live.up = false; for (const p of [...live.procs]) p.kill(); };
    live.back = () => { live.up = true; };
    return live;
}

t(`${N} publishers at once, Live away for ${AWAY_MS / 1000} s: bounded cost, all back within 3 s of Live's return, apart`, async () => {
    const src = sources();
    await new Promise(r => src.server.listen(0, '127.0.0.1', r));
    const live = fakeLive();
    const config = load({ OPENRE_RTMP_DOOR: '1' });
    const c = config.rtmpDoor;
    let gaveUp = 0;
    const pushes = Array.from({ length: N }, (_, i) => createDoorPush({
        rawUrl: `http://127.0.0.1:${src.server.address().port}/raw/live/s${i}.flv`, liveUrl: `rtmp://127.0.0.1:1937/live/s${i}`,
        holdS: 120, config, log: quiet, spawnImpl: live.spawnImpl, onGiveUp: () => { gaveUp++; }, onRefused: (w) => assert.fail(`refused: ${w.reason}`),
    }));
    try {
        for (const p of pushes) p.start();
        await waitFor(() => pushes.every(p => p.stats().pushing), { what: 'every stream at Live', timeoutMs: 10000 });
        await sleep(3000); // frames kept since the key frame, as in a running stream

        // Live goes (an update): every push drops; OBS stays connected to the door.
        global.gc?.();
        const mem0 = process.memoryUsage();
        const cpu0 = process.cpuUsage();
        const wall0 = Date.now();
        const spawns0 = live.spawns.length;
        live.away();
        let maxRss = mem0.rss;
        let maxBuffers = mem0.arrayBuffers;
        let maxKept = 0;
        for (let waited = 0; waited < AWAY_MS; waited += 500) {
            await sleep(500);
            const m = process.memoryUsage();
            maxRss = Math.max(maxRss, m.rss);
            maxBuffers = Math.max(maxBuffers, m.arrayBuffers);
            maxKept = Math.max(maxKept, pushes.reduce((n, p) => n + p.stats().buffered_bytes, 0));
        }
        const cpu = process.cpuUsage(cpu0);
        const awayWall = Date.now() - wall0;
        const tries = live.spawns.length - spawns0;
        // A try may be under way right now (it fails 30 ms after its start, later on a busy machine): away is what counts,
        // and Live took no push while it was away.
        assert.ok(pushes.every(p => p.stats().away), 'each push knows Live is away');
        assert.strictEqual(live.procs.size, 0, 'no push reached Live while it was away');
        assert.ok(src.feeds.every(f => f.res && !f.closed), 'OBS stays connected: no feed was closed');
        assert.strictEqual(gaveUp, 0);

        // Live is back.
        const back = Date.now();
        live.back();
        await waitFor(() => pushes.every(p => p.stats().pushing), { what: 'every stream at Live again', timeoutMs: 5000 });
        const first = Array.from({ length: N }, (_, i) => live.spawns.find(p => p.stream === i && p.at >= back));
        const starts = first.map(p => p.at - back).sort((a, b) => a - b);
        const backIn = first.map(p => p.firstWrite - back);
        const cpuMs = (cpu.user + cpu.system) / 1000;
        console.log(`  ${N} streams, Live away ${(awayWall / 1000).toFixed(1)} s: ${(cpuMs / awayWall * 100).toFixed(1)} % of one processor `
            + `(${cpuMs.toFixed(0)} ms), ${tries} tries to push (${(tries / awayWall * 1000).toFixed(1)} a second), kept at most `
            + `${(maxKept / 1048576).toFixed(1)} MB of frames; memory ${(mem0.rss / 1048576).toFixed(0)} → at most ${(maxRss / 1048576).toFixed(0)} MB `
            + `(buffers ${(mem0.arrayBuffers / 1048576).toFixed(0)} → ${(maxBuffers / 1048576).toFixed(0)} MB)`);
        console.log(`  back at Live ${Math.min(...backIn)}-${Math.max(...backIn)} ms after its return; reconnects started ${starts[0]}-${starts[N - 1]} ms after it`);

        assert.ok(backIn.every(ms => ms >= 0 && ms < 3000), `every stream back within 3 s: ${backIn.join(', ')}`);
        assert.ok(starts[N - 1] - starts[0] >= 250, `reconnects apart, not all at once: ${starts.join(', ')}`);
        assert.ok(tries <= N * (AWAY_MS / c.retryMaxMs + 2), `at most about one try a stream every ${c.retryMaxMs} ms while away (${tries})`);
        assert.ok(maxKept <= N * c.bufferBytes, `the kept frames are bounded (${maxKept} bytes)`);
        assert.ok(maxBuffers - mem0.arrayBuffers < 256 * 1048576, `buffers grew ${((maxBuffers - mem0.arrayBuffers) / 1048576).toFixed(0)} MB`);
        assert.ok(cpuMs < awayWall * 0.5, `under half a processor while Live was away (${cpuMs.toFixed(0)} ms in ${awayWall} ms)`);
        assert.ok(src.feeds.every(f => !f.closed), 'OBS never noticed');
    } finally {
        for (const p of pushes) p.end();
        src.close();
    }
});

t.run();
