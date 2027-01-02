'use strict';
// Captions on every platform (docs/captions.md): the 608 screen (32 characters, two rows, whole words), the pairs in the
// copied H.264 of a real encoder's FLV read back by ffmpeg with the video's frames and timestamps unchanged, a fault
// that never stops the video, and the POST form YouTube takes, against a fake YouTube. No real platform is called.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { suite, tmpDir, hasFfmpeg } = require('./helpers');
const cea = require('../server/captions/cea608');
const { createCaptionsFlv, seiNal } = require('../workers/restream/captions-flv');
const { createYouTubeCaptions, bodyOf } = require('../server/captions/youtube-post');

const t = suite('captions');
const x264 = hasFfmpeg() && /libx264/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '');
const run = (bin, args) => spawnSync(bin, args, { encoding: 'utf8' });
const packets = (file, s) => run('ffprobe', ['-v', 'error', '-select_streams', s, '-show_entries', 'packet=pts,dts,flags', '-of', 'csv=p=0', file]).stdout.trim().split('\n');
const srtOf = (file, out) => {
    const r = run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `movie=${file}[out0+subcc]`, '-map', '0:s', '-y', out]);
    assert.strictEqual(r.status, 0, r.stderr);
    return fs.readFileSync(out, 'utf8');
};
const cues = (srt) => srt.split(/\r?\n\r?\n/).filter(Boolean).map((b) => {
    const [, time, ...text] = b.split(/\r?\n/);
    return { from: time.split(' --> ')[0], text: text.join('\n').replace(/<[^>]+>|\{\\an\d\}/g, '') };
});

t('a line fills the 608 screen: 32 characters, two rows, never cut inside a word, long enough to read', () => {
    const text = 'Hello everybody and welcome to the stream, today we are building captions for every platform at once';
    const screens = cea.wrap(text);
    assert.ok(screens.every((rows) => rows.length <= 2 && rows.every((r) => r.length <= 32)), JSON.stringify(screens));
    assert.strictEqual(screens.flat().join(' '), text, 'every word, in order, none cut');
    assert.deepStrictEqual(cea.wrap('a'.repeat(40)), [['a'.repeat(32), 'a'.repeat(8)]], 'only a word longer than a row is cut');
    assert.strictEqual(cea.readMs(['Hi']), 1500, 'a short one stays 1.5 s');
    assert.strictEqual(cea.readMs(['x'.repeat(32), 'y'.repeat(32)]), 4333, '15 characters a second');
    assert.ok(cea.fits('Ça marche très bien') && cea.fits('Schön, daß du da bist'));
    assert.ok(!cea.fits('こんにちは、みなさん') && !cea.fits('Привет всем'), '608 has Latin letters only: such a line is not sent');
    for (const [hi, lo] of cea.cuePairs(['Hé*'])) for (const b of [hi, lo]) assert.strictEqual([...b.toString(2)].filter((c) => c === '1').length % 2, 1, 'odd parity');
    assert.deepStrictEqual([...seiNal([0x80, 0x80])].slice(0, 3), [0x06, 0x04, 14], 'an SEI, user data registered by ITU-T T.35');
});

t('a real encoder stream: the captions read back from the copy, the video\'s frames and timestamps unchanged', async () => {
    if (!x264) return console.log('  (skipped: no ffmpeg with libx264)');
    const dir = tmpDir();
    const [src, out] = [path.join(dir, 'source.flv'), path.join(dir, 'captioned.flv')];
    const c = createCaptionsFlv({ log: { warn() {} } });
    assert.strictEqual(c.say({ at: Date.now(), text: 'Hello everybody and welcome to the stream, today we build captions for Twitch.' }), true);
    assert.strictEqual(c.say({ at: Date.now(), text: 'Ça marche très bien: á é ñ ü ß' }), true);
    assert.strictEqual(c.say({ at: Date.now() - 60000, text: 'said a minute ago' }), false, 'a late line is left out');
    assert.strictEqual(c.say({ at: Date.now(), text: 'こんにちは' }), false, 'a line 608 cannot write is left out');
    // B-frames on, as OBS's x264 sends them: pictures come out of order and the letters must not.
    const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '60', '-c:a', 'aac', '-f', 'flv', 'pipe:1'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const copy = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'flv', '-i', 'pipe:0', '-c', 'copy', '-f', 'flv', '-y', out], { stdio: ['pipe', 'ignore', 'inherit'] });
    enc.stdout.pipe(fs.createWriteStream(src));
    enc.stdout.pipe(c.stream).pipe(copy.stdin);
    assert.strictEqual(await new Promise((r) => copy.on('close', r)), 0);
    assert.strictEqual(c.broken, false);
    const got = cues(srtOf(out, path.join(dir, 'out.srt')));
    assert.deepStrictEqual(got.map((x) => x.text), [
        'Hello everybody and welcome to\nthe stream, today we build', 'captions for Twitch.', 'Ça marche très bien: á é ñ ü ß',
    ]);
    assert.ok(got[0].from < '00:00:02', `the first is on screen within 2 s (${got[0].from})`);
    const [v, a] = [packets(src, 'v'), packets(src, 'a')];
    assert.strictEqual(v.length, 360, 'twelve seconds at 30 frames');
    assert.deepStrictEqual(packets(out, 'v'), v, 'every picture, with its pts, dts and key flag, as it was');
    assert.deepStrictEqual(packets(out, 'a'), a, 'the sound as it was');
    assert.strictEqual(cues(srtOf(src, path.join(dir, 'src.srt'))).length, 0, 'the source had none');
});

t('a fault in the captions never stops the video: it goes on unchanged', async () => {
    const through = async (chunks, c = createCaptionsFlv({ log: { warn() {} } })) => {
        const got = [];
        c.stream.on('data', (b) => got.push(b));
        const done = new Promise((r) => c.stream.on('end', r));
        for (const b of chunks) c.stream.write(b);
        c.stream.end();
        await done;
        return { c, out: Buffer.concat(got) };
    };
    const junk = Buffer.from('this is not an FLV stream at all, just bytes');
    const a = await through([junk.subarray(0, 20), junk.subarray(20)]);
    assert.ok(a.c.broken && a.out.equals(junk), 'not FLV: every byte as it came');
    // An AVC picture whose NAL length runs past its tag: that tag as it is, the next tags too.
    const header = Buffer.from([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]);
    const tag = (data) => { const b = Buffer.alloc(15 + data.length); b[0] = 9; b.writeUIntBE(data.length, 1, 3); Buffer.from(data).copy(b, 11); b.writeUInt32BE(11 + data.length, 11 + data.length); return b; };
    const bad = tag([0x17, 1, 0, 0, 0, 0, 0, 0, 0x40, 0x65]);
    const b = await through([header, bad, bad]);
    assert.ok(b.out.equals(Buffer.concat([header, bad, bad])));
});

t('timestamps that jump back to 0 (a new source) do not strand the lines: they show on the next pictures', async () => {
    const c = createCaptionsFlv({ log: { warn() {} } });
    const pairs = [];
    c.stream.on('data', (b) => { const i = b.indexOf('GA94'); if (i > 0) pairs.push([b[i + 8], b[i + 9]].map((x) => x & 0x7f)); });
    const frame = (dts) => { const d = [0x17, 1, 0, 0, 0, 0, 0, 0, 2, 0x65, 0x88]; const b = Buffer.alloc(15 + d.length); b[0] = 9; b.writeUIntBE(d.length, 1, 3);
        b.writeUIntBE(dts & 0xffffff, 4, 3); Buffer.from(d).copy(b, 11); b.writeUInt32BE(11 + d.length, 11 + d.length); return b; };
    c.stream.write(Buffer.from([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]));
    for (let i = 0; i < 300; i++) c.stream.write(frame(600000 + i * 33));
    for (let i = 0; i < 100; i++) { if (i === 1) c.say({ text: 'Hi' }); c.stream.write(frame(i * 33)); }
    assert.strictEqual(pairs.length, 400, 'every picture carries its pair');
    const text = pairs.slice(300).filter(([hi]) => hi >= 0x20).map((p) => String.fromCharCode(...p)).join('');
    assert.strictEqual(text, 'Hi', 'the line after the jump is on screen within 100 pictures');
});

t('YouTube by HTTP POST: one POST a line, seq counting up, its time and rows as YouTube takes them', async () => {
    const seen = [];
    let answer = 200;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => { seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], body }); res.statusCode = answer; res.end('2027-01-01T12:00:00.000\n'); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/closedcaption?cid=fake-caption-key`;
    const now = Date.parse('2027-01-01T12:00:05.250Z');
    try {
        const yt = createYouTubeCaptions({ url, hosts: ['127.0.0.1'], now: () => now });
        assert.deepStrictEqual(await yt.say({ at: now - 1000, text: 'Hello YouTube' }), { sent: true, status: 200 });
        assert.strictEqual((await yt.say({ at: now, text: 'Hello everybody and welcome to the stream, today we are building captions for every platform at once' })).sent, true);
        assert.deepStrictEqual(await yt.say({ at: now - 61000, text: 'too old for YouTube' }), { sent: false, why: 'too late' });
        answer = 403;
        assert.deepStrictEqual(await yt.say({ at: now, text: 'refused' }), { sent: false, status: 403, why: 'refused' });
        assert.deepStrictEqual(seen.map((s) => [s.method, new URL(s.url, 'http://x').searchParams.get('seq'), s.type]), [
            ['POST', '1', 'text/plain; charset=utf-8'], ['POST', '2', 'text/plain; charset=utf-8'], ['POST', '3', 'text/plain; charset=utf-8'],
        ]);
        assert.strictEqual(new URL(seen[0].url, 'http://x').searchParams.get('cid'), 'fake-caption-key');
        assert.strictEqual(seen[0].body, '2027-01-01T12:00:04.250\nHello YouTube\n');
        const blocks = seen[1].body.trim().split('\n');
        assert.deepStrictEqual(blocks.filter((_, i) => i % 2 === 1), ['Hello everybody and welcome to<br>the stream, today we are', 'building captions for every<br>platform at once']);
        assert.strictEqual(blocks[0], '2027-01-01T12:00:05.250');
        assert.strictEqual(Date.parse(`${blocks[2]}Z`) - now, cea.readMs(cea.wrap(seen[1].body.split('\n')[1].replace('<br>', ' '))[0]), 'the next screen once the first is read');
        assert.strictEqual(bodyOf(now, '   '), '');
        // Only YouTube's own address, in production.
        assert.deepStrictEqual(await createYouTubeCaptions({ url }).say({ text: 'x' }), { sent: false, why: 'not a YouTube captions address' });
        assert.strictEqual(createYouTubeCaptions({ url: 'http://upload.youtube.com/closedcaption?cid=abc' }).ok, true);
        assert.strictEqual(createYouTubeCaptions({ url: 'https://upload.youtube.com.evil.example/closedcaption' }).ok, false);
        // A YouTube that never answers: an answer within the time, never a throw.
        const silent = http.createServer(() => {});
        await new Promise((r) => silent.listen(0, '127.0.0.1', r));
        const slow = createYouTubeCaptions({ url: `http://127.0.0.1:${silent.address().port}/closedcaption`, hosts: ['127.0.0.1'], timeoutMs: 200 });
        assert.deepStrictEqual(await slow.say({ text: 'anyone there?' }), { sent: false, why: 'no answer' });
        silent.closeAllConnections();
        silent.close();
    } finally { server.close(); }
});

t.run();
