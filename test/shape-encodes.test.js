'use strict';
// One encode for each shape (OPENRE_SHAPES, the one system idea 6): the places of a session with the same shape and size
// share one ffmpeg on our worker and each copies it on; at most OPENRE_SHAPES_ROOM such encodes run at once, and a place
// of another shape in a full room waits with the reason in words and is never sent in another shape.
const assert = require('assert');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const ff = require('../workers/restream/ffmpeg-args');
const { createShapeEncodes, roomFullWords } = require('../workers/restream/shape-encodes');
const { OutputRunner } = require('../workers/restream/output-runner');
const { load } = require('../server/config');
const { suite, hasFfmpeg, freePort, waitFor, sleep } = require('./helpers');

const t = suite('shape-encodes');
const low = ff.QUALITY_PRESETS.low;

t('the room is OPENRE_SHAPES_ROOM, 2 unless set; the words name the room and the own machine', () => {
    assert.strictEqual(load({}).outputs.shapesRoom, 2);
    assert.strictEqual(load({ OPENRE_SHAPES_ROOM: '3' }).outputs.shapesRoom, 3);
    assert.strictEqual(roomFullWords(2), 'Our server makes 2 pictures in another shape at once, and all are in use. '
        + 'This place starts as soon as one is free, and is never sent in another shape. Your own machine has no such limit: send this stream from it with OpenVibe.Link.');
    const enc = ff.shapeEncodeArgs('rtmp', 'http://127.0.0.1:1/live/s.flv', low, { shape: 'upright', cropX: 0 });
    assert.deepStrictEqual(enc.slice(-5), ['-f', 'mpegts', '-mpegts_flags', '+resend_headers', 'pipe:1'], 'the shape goes out once, on stdout');
    assert.match(enc[enc.indexOf('-vf') + 1], /^crop=.*scale=720:1280/);
    assert.deepStrictEqual(ff.shareCopyArgs('http://127.0.0.1:2/shape/a.ts', 'rtmp://x/app/k').slice(3, 11), ['-rw_timeout', '10000000', '-f', 'mpegts', '-i', 'http://127.0.0.1:2/shape/a.ts', '-c', 'copy']);
    assert.ok(!ff.shareCopyArgs('http://127.0.0.1:2/shape/a.ts', 'rtmp://x/app/k').includes('-vf'), 'a place of a shared shape encodes nothing');
});

// What a reader of a shape's loopback address gets, until `ms` after its first byte.
function read(url, ms) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let first = 0;
        const req = http.get(url, { agent: false }, (res) => {
            if (res.statusCode !== 200) { res.resume(); reject(new Error(`status ${res.statusCode}`)); return; }
            res.on('data', (c) => { chunks.push(c); if (!first) { first = Date.now(); setTimeout(() => { req.destroy(); resolve(Buffer.concat(chunks)); }, ms); } });
        });
        req.on('error', (err) => (first ? null : reject(err)));
    });
}

// The first picture of MPEG-TS bytes, as grey bytes.
function firstFrame(ts) {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'mpegts', '-i', 'pipe:0', '-frames:v', '1', '-vf', 'format=gray', '-f', 'rawvideo', '-'],
        { input: ts, timeout: 20000, maxBuffer: 1 << 24 });
    assert.strictEqual(r.status, 0, String(r.stderr));
    return r.stdout;
}

t('real ffmpeg: two places of one shape read one encode from a source that serves a single reader; the room is full for a third', async () => {
    if (!hasFfmpeg()) { console.log('shape-encodes: skipped (no ffmpeg on PATH)'); return; }
    const port = await freePort();
    // The session's loopback FLV stand-in: ffmpeg -listen serves one reader only, so two places can only both see it
    // through one encode. A white marker at the left; real time and at most 30 s.
    const src = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'color=c=black:size=640x360:rate=30,drawbox=x=20:y=150:w=80:h=60:color=white:t=fill',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '30', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '30', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-f', 'flv', '-listen', '1', `http://127.0.0.1:${port}/live/s.flv`], { stdio: 'ignore' });
    let spawned = 0;
    const shapes = createShapeEncodes({ room: 1, spawnImpl: (...a) => { spawned++; return spawn(...a); }, log: { error() {} } });
    try {
        await sleep(300);
        const args = ff.shapeEncodeArgs('rtmp', `http://127.0.0.1:${port}/live/s.flv`, low, { shape: 'upright', cropX: 0 });
        const key = 'ses_1|' + JSON.stringify(ff.shapeOf({ shape: 'upright', crop_x: 0, quality_preset: 'low' }));
        const a = await shapes.acquire(key, args);
        const b = await shapes.acquire(key, args);
        assert.ok(a && b && a.url === b.url, 'the second place joins the first one\'s encode');
        assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/shape\/[0-9a-f]{32}\.ts$/);
        assert.strictEqual(await shapes.acquire('ses_1|square', ff.shapeEncodeArgs('rtmp', 'http://127.0.0.1:1/x.flv', low, { shape: 'square' })), null, 'another shape: the room is full');
        assert.strictEqual(spawned, 1, 'one encode');
        const [one, two] = await Promise.all([read(a.url, 1500), read(b.url, 1500)]);
        for (const [name, ts] of [['first', one], ['second', two]]) {
            assert.strictEqual(ts.length % 188, 0, `${name} place: whole packets`);
            const pic = firstFrame(ts);
            assert.strictEqual(pic.length, 720 * 1280, `${name} place: upright 720×1280`);
            let sum = 0;
            for (let y = 560; y < 720; y++) for (let x = 100; x < 330; x++) sum += pic[y * 720 + x];
            assert.ok(sum / (160 * 230) > 200, `${name} place: the marker is inside the crop placed on the left`);
        }
        const proc = shapes.processes()[0];
        a.release();
        assert.strictEqual(shapes.inUse(), 1, 'one place left: the encode goes on');
        b.release();
        assert.strictEqual(shapes.inUse(), 0, 'the last place gone: the room is free');
        await waitFor(() => proc.exitCode !== null || proc.signalCode !== null, { what: 'the encode to stop' });
    } finally { shapes.close(); src.kill('SIGKILL'); }
});

/** A stand-in ffmpeg: it runs until killed. */
function fakeSpawn(log) {
    return (bin, args) => {
        const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null,
            kill() { if (p.exitCode === null) { p.exitCode = 0; setImmediate(() => p.emit('close', null)); } } });
        log.push({ args, p });
        return p;
    };
}

t('the worker: places of one shape copy one encode, another shape waits in words and is never sent, as it is stays a copy', async () => {
    const spawned = [];
    const spawnImpl = fakeSpawn(spawned);
    const shapes = createShapeEncodes({ room: 1, spawnImpl, log: { error() {} } });
    const reports = {};
    const config = { outputs: { allowPrivateHosts: false, ffmpegPath: 'ffmpeg', liveAckTimeoutMs: 60000, restartBaseMs: 200, shapesRoom: 1, shapesRoomRetryMs: 30 } };
    const runner = (id, dest) => new OutputRunner({
        outputId: id, destinationId: `dst_${id}`, inputUrl: 'http://127.0.0.1:1/live/ses_x.flv', source: 'rtmp', sessionId: 'ses_1', log: { log() {}, error() {} }, config, spawnImpl, shapes,
        store: { outputs: { log: async () => {}, report: async (_, c) => { (reports[id] ||= []).push(c); return {}; },
            destinationForWorker: async () => ({ platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: `sk_${id}_1`, enabled: 1, ...dest }) } },
        lookup: async () => [{ address: '93.184.216.34' }],
    });
    const encoders = () => spawned.filter((s) => s.args.at(-1) === 'pipe:1');
    const copies = () => spawned.filter((s) => s.args.at(-1) !== 'pipe:1');
    const up = { shape: 'upright', crop_x: '10', quality_preset: 'low' };
    const [one, two, square, wide] = [runner('o1', up), runner('o2', { ...up, platform: 'kick' }), runner('o3', { shape: 'square' }), runner('o4', {})];
    try {
        await one.start();
        await two.start();
        assert.strictEqual(encoders().length, 1, 'two places of one shape: one encode');
        assert.match(encoders()[0].args[encoders()[0].args.indexOf('-vf') + 1], /x='\(iw-ow\)\*0\.1'.*scale=720:1280/, 'in their shape');
        assert.strictEqual(copies().length, 2);
        for (const c of copies()) {
            assert.match(c.args[c.args.indexOf('-i') + 1], /^http:\/\/127\.0\.0\.1:\d+\/shape\/[0-9a-f]{32}\.ts$/, 'each place reads the shared shape');
            assert.ok(!c.args.includes('-vf') && c.args.includes('copy'), 'and copies it');
        }
        await square.start();
        assert.strictEqual(spawned.length, 3, 'a full room: nothing is started for the square place, in no shape');
        assert.deepStrictEqual(reports.o3.at(-1), { state: 'error', last_error: roomFullWords(1), next_restart_at: reports.o3.at(-1).next_restart_at });
        await wide.start();
        assert.strictEqual(wide.proc && spawned.at(-1).args[spawned.at(-1).args.indexOf('-c') + 1], 'copy', 'as it is: a copy of the source, no room needed');
        assert.strictEqual(spawned.at(-1).args[spawned.at(-1).args.indexOf('-i') + 1], 'http://127.0.0.1:1/live/ses_x.flv');
        one.stop('test');
        assert.strictEqual(encoders()[0].p.exitCode, null, 'one place stopped: the other keeps the encode');
        two.stop('test');
        assert.strictEqual(encoders()[0].p.exitCode, 0, 'the last place of the shape stopped: its encode stops');
        await waitFor(() => encoders().length === 2, { what: 'the square place to get the room', timeoutMs: 3000 });
        assert.match(encoders()[1].args[encoders()[1].args.indexOf('-vf') + 1], /scale=720:720/, 'and it is made square');
        assert.ok(square.proc, 'the square place is sent');
    } finally { for (const r of [one, two, square, wide]) r.stop('end'); shapes.close(); }
});

t('switch off (no shape encodes): each place makes its own shape, as before', async () => {
    const spawned = [];
    const r = new OutputRunner({
        outputId: 'o9', destinationId: 'dst_9', inputUrl: 'http://127.0.0.1:1/live/ses_x.flv', source: 'rtmp', sessionId: 'ses_1', log: { log() {}, error() {} },
        config: { outputs: { allowPrivateHosts: false, ffmpegPath: 'ffmpeg', liveAckTimeoutMs: 60000, restartBaseMs: 200 } }, spawnImpl: fakeSpawn(spawned),
        store: { outputs: { log: async () => {}, report: async () => ({}), destinationForWorker: async () => ({ platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_o9_1', enabled: 1, shape: 'upright' }) } },
        lookup: async () => [{ address: '93.184.216.34' }],
    });
    await r.start();
    r.stop('end');
    assert.strictEqual(spawned.length, 1);
    assert.match(spawned[0].args[spawned[0].args.indexOf('-vf') + 1], /scale=720:1280/);
});

t.run();
