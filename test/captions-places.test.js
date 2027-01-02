'use strict';
// Captions on other platforms, step 3 (docs/captions.md, OPENRE_CAPTIONS, off by default): a `captions` switch with its
// language on each place, YouTube's captions ingestion URL sealed like the key, and the restream worker putting the
// session's lines on the places: CEA-608 in the copied video (read back with ffmpeg from what a real RTMP place got) or
// one POST a line to a fake YouTube. A fault in the captions never stops the output; words and the URL are never logged.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { OutputRunner } = require('../workers/restream/output-runner');
const { createCaptionFeed } = require('../workers/restream/captions-feed');
const { bootApi, runtime, request, serviceToken, userToken, suite, tmpDir, hasFfmpeg, freePort, waitFor, sleep, OWNER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');

const t = suite('captions-places');
const x264 = hasFfmpeg() && /libx264/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '');
const YT_URL = 'http://upload.youtube.com/closedcaption?cid=yt-caption-key-7';
const token = serviceToken('live', ['openre.output.read', 'openre.output.write']);

async function liveSession(rt) {
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { publicPort: 1936, rtmpPlayPort: 19370, flvPort: 19371 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(definition.id), key: null, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    return a.session.id;
}

/** A runner over a fake store; `said` collects every note and log line, to prove no words reach them. */
function runnerFor({ dest, inputUrl = 'http://127.0.0.1:1/live/ses_x.flv', captions, on = true, spawnImpl, extra = {} }) {
    const said = [];
    const log = { log: (m) => said.push(m), warn: (m) => said.push(m), error: (m) => said.push(m) };
    const runner = new OutputRunner({
        outputId: 'out_c', destinationId: 'dst_c', inputUrl, source: 'rtmp', sessionId: extra.sessionId || 'ses_c', log, captions, spawnImpl,
        store: { outputs: { log: async (_o, _d, _l, m) => { said.push(m); }, report: async () => ({}), destinationForWorker: async () => ({ enabled: 1, stream_key: 'sinkkey', ...dest }),
            destinationRow: async () => ({ enabled: 1, ...dest, captions_url: undefined, captions_url_enc: dest.captions_url ? 'v1.sealed' : null }) } },
        config: { outputs: { allowPrivateHosts: true, ffmpegPath: 'ffmpeg', liveAckTimeoutMs: 30000, restartBaseMs: 200, restartMaxMs: 400, maxRestarts: 0, rapidCrashMs: 1, rapidCrashGiveUp: 99, stableMs: 60000 },
            captions: { enabled: on, youtube: { hosts: ['127.0.0.1'] } } },
    });
    runner.captionsRecheckMs = 40;
    return { runner, said };
}

const fakeProc = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });

t('the switch: a place that takes captions and its language, YouTube\'s address sealed; a place that takes none says why', async () => {
    const off = await bootApi();
    try {
        const { definition: def } = await off.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const r = await request(off.base, 'POST', `/api/v1/streams/${def.id}/destinations`, { token, body: { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'sk_c0', captions: true, captions_lang: 'en' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.ok(!('captions' in r.body.destination), 'off: not answered');
        assert.strictEqual(Number((await off.rt.db.prepare('SELECT captions FROM destinations WHERE id = ?').get(r.body.destination.id)).captions), 0, 'off: not kept');
        const form = await request(off.base, 'GET', `/streams/${def.id}`, { cookie: `ov_token=${userToken({ subjectId: OWNER })}` });
        assert.ok(!form.text.includes('<legend>Captions</legend>'), 'off: not offered');
    } finally { await off.close(); }

    const api = await bootApi({ env: { OPENRE_CAPTIONS: 'on' } });
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const servers = { twitch: 'rtmps://live.twitch.tv/app', youtube: 'rtmp://a.rtmp.youtube.com/live2', kick: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app' };
        const create = (body) => request(api.base, 'POST', `/api/v1/streams/${def.id}/destinations`, { token, body: { stream_key: 'sk_c1', server_url: servers[body.platform], ...body } });
        const plain = await create({ platform: 'twitch' });
        assert.deepStrictEqual([plain.body.destination.captions, plain.body.destination.captions_lang, plain.body.destination.has_captions_url], [false, null, false], 'off until chosen');
        assert.strictEqual((await create({ platform: 'twitch', captions: true })).status, 400, 'on needs its language');
        assert.strictEqual((await create({ platform: 'twitch', captions: true, captions_lang: 'english' })).status, 400);
        const kick = await create({ platform: 'kick', captions: true, captions_lang: 'en' });
        assert.strictEqual(kick.status, 400);
        assert.strictEqual(kick.body.code, 'openre.captions_not_here');
        assert.match(kick.body.detail, /Kick/, 'the catalogue\'s reason');
        const tw = await create({ platform: 'twitch', captions: true, captions_lang: 'en-us' });
        assert.strictEqual(tw.status, 201, tw.text);
        assert.deepStrictEqual([tw.body.destination.captions, tw.body.destination.captions_lang], [true, 'en-US']);
        assert.strictEqual((await create({ platform: 'twitch', captions_url: YT_URL })).status, 400, 'the address is YouTube\'s only');
        assert.strictEqual((await create({ platform: 'youtube', captions_url: 'https://upload.youtube.com.evil.example/closedcaption' })).status, 400);

        const yt = await create({ platform: 'youtube', captions: true, captions_lang: 'en', captions_url: YT_URL });
        assert.strictEqual(yt.status, 201, yt.text);
        assert.strictEqual(yt.body.destination.has_captions_url, true);
        assert.ok(!yt.text.includes('yt-caption-key-7'), 'never answered');
        const id = yt.body.destination.id;
        const row = await api.rt.db.prepare('SELECT captions_url_enc FROM destinations WHERE id = ?').get(id);
        assert.ok(row.captions_url_enc && !row.captions_url_enc.includes('yt-caption-key-7'), 'sealed like the key');
        assert.strictEqual((await api.rt.store.outputs.destinationForWorker(id)).captions_url, YT_URL, 'the worker opens it');
        const listed = await request(api.base, 'GET', `/api/v1/streams/${def.id}/destinations`, { token });
        assert.ok(!listed.text.includes('yt-caption-key-7'));

        // To Twitch: the address goes (Twitch has no POST way), captions stay on; to Kick they go off, not refused.
        const patch = (body) => request(api.base, 'PATCH', `/api/v1/destinations/${id}`, { token, body });
        const toTwitch = await patch({ platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app' });
        assert.strictEqual(toTwitch.status, 200, toTwitch.text);
        assert.deepStrictEqual([toTwitch.body.destination.captions, toTwitch.body.destination.has_captions_url], [true, false]);
        const toKick = await patch({ platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app' });
        assert.strictEqual(toKick.status, 200, toKick.text);
        assert.strictEqual(toKick.body.destination.captions, false);
        assert.strictEqual((await patch({ captions: true })).status, 400, 'asked for on Kick: refused with why');

        // The form: the switch, the language and the address, kept as the API keeps them.
        const user = userToken({ subjectId: OWNER });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie: `ov_token=${user}` });
        assert.match(page.text, /<legend>Captions<\/legend>/);
        assert.match(page.text, /<input type="checkbox" name="captions" value="1">/);
        assert.match(page.text, /<label for="dest-captions-lang">Language of the captions<\/label>/);
        assert.match(page.text, /<input type="password" id="dest-captions-url" name="captions_url"/);
        const saved = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie: `ov_token=${user}`, form: {
            _csrf: csrfFor(user), platform: 'youtube', stream_key: 'sk_c2', enabled: '1', auto_start: '1', quality_preset: 'auto',
            captions: '1', captions_lang: 'es', captions_url: YT_URL } });
        assert.strictEqual(saved.status, 303, saved.text);
        const mine = (await api.rt.store.outputs.destinations(def.id)).find((d) => d.platform === 'youtube');
        assert.deepStrictEqual([mine.captions, mine.captions_lang, mine.has_captions_url], [true, 'es', true]);
        const edit = await request(api.base, 'GET', `/destinations/${mine.id}`, { cookie: `ov_token=${user}` });
        assert.match(edit.text, /name="captions" value="1" checked/);
        assert.match(edit.text, /empty keeps the one you saved/);
        assert.ok(!edit.text.includes('yt-caption-key-7'), 'the page never shows it');
    } finally { await api.close(); }
});

t('off, or a place whose video is encoded: the same copy as always, no captions', async () => {
    const started = [];
    const spawnImpl = (bin, args, opts) => { started.push({ args, opts }); return fakeProc(); };
    const feed = { follow: () => { throw new Error('must not be asked'); } };
    for (const [on, dest] of [[false, { platform: 'twitch', captions: 1, captions_lang: 'en' }], [true, { platform: 'twitch', captions: 0, captions_lang: 'en' }],
        [true, { platform: 'twitch', captions: 1, captions_lang: 'en', shape: 'upright' }], [true, { platform: 'kick', captions: 1, captions_lang: 'en' }]]) {
        const { runner } = runnerFor({ dest: { server_url: 'rtmp://127.0.0.1:1/app', ...dest }, captions: feed, on, spawnImpl });
        await runner.start();
        runner.stop();
        const { args, opts } = started.pop();
        assert.strictEqual(args[args.indexOf('-i') + 1], 'http://127.0.0.1:1/live/ses_x.flv', JSON.stringify(dest));
        assert.strictEqual(opts.stdio[0], 'ignore');
    }
});

t('a fault in the captions never stops or changes the output: the bytes go on as they came', async () => {
    const bytes = Buffer.from('not an FLV at all, but the place must still get every byte');
    const src = http.createServer((req, res) => { res.writeHead(200); res.end(bytes); });
    await new Promise((r) => src.listen(0, '127.0.0.1', r));
    try {
        let proc;
        const spawnImpl = (bin, args) => { proc = fakeProc(); proc.args = args; return proc; };
        // The lines cannot be read: the place still runs, from the same source.
        const feed = createCaptionFeed({ lines: { after: async () => { throw Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }); } }, log: { warn() {} }, everyMs: 20 });
        const { runner, said } = runnerFor({ dest: { platform: 'twitch', server_url: 'rtmp://127.0.0.1:1/app', captions: 1, captions_lang: 'en' }, inputUrl: `http://127.0.0.1:${src.address().port}/live/ses_c.flv`, captions: feed, spawnImpl });
        await runner.start();
        assert.strictEqual(proc.args[proc.args.indexOf('-i') + 1], 'pipe:0');
        assert.strictEqual(proc.args[proc.args.indexOf('-c') + 1], 'copy', 'the video stays a copy');
        const got = [];
        proc.stdin.on('data', (b) => got.push(b));
        await new Promise((r) => proc.stdin.on('end', r));
        assert.deepStrictEqual(Buffer.concat(got), bytes, 'passed on unchanged');
        await sleep(80);
        assert.notStrictEqual(runner.status, 'failed');
        assert.ok(said.every((m) => !/boom/.test(m)));
        runner.stop();
        feed.close();
    } finally { src.close(); }
});

t('YouTube\'s http way: one POST a line of the place\'s language, a refusal said without the address, never the words', async () => {
    const seen = [];
    let answer = 200;
    const yt = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { seen.push({ url: req.url, body }); res.writeHead(answer); res.end(); });
    });
    await new Promise((r) => yt.listen(0, '127.0.0.1', r));
    const rt = await runtime({ env: { OPENRE_CAPTIONS: 'on' } });
    const feed = createCaptionFeed({ lines: rt.store.captions, log: { warn() {} }, everyMs: 30 });
    try {
        const sessionId = await liveSession(rt);
        const url = `http://127.0.0.1:${yt.address().port}/closedcaption?cid=yt-caption-key-7`;
        const dest = { platform: 'youtube', server_url: 'rtmp://127.0.0.1:1/live2', captions: 1, captions_lang: 'en', captions_url: url };
        const { runner, said } = runnerFor({ dest, captions: feed, spawnImpl: () => fakeProc(), extra: { sessionId } });
        await runner.start();
        await rt.store.captions.take(sessionId, [{ at: Date.now() - 20000, text: 'said before the place started', lang: 'en' },
            { at: Date.now(), text: 'Hello YouTube viewers', lang: 'en-GB' }, { at: Date.now(), text: 'Bonjour', lang: 'fr' }]);
        await waitFor(() => seen.length >= 1, { what: 'the first POST' });
        assert.match(seen[0].body, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}\nHello YouTube viewers\n$/);
        assert.strictEqual(new URL(seen[0].url, 'http://x').searchParams.get('seq'), '1');
        answer = 403;
        await rt.store.captions.take(sessionId, [{ at: Date.now(), text: 'Refused words', lang: 'en' }]);
        await waitFor(() => said.some((m) => /captions to YouTube: refused \(403\)/.test(m)), { what: 'the refusal said' });
        await sleep(100);
        assert.strictEqual(seen.length, 2, 'the older line and the French one were never sent');
        // Switched off while the place runs: no more lines go, within a recheck.
        answer = 200;
        dest.captions = 0;
        await sleep(150);
        await rt.store.captions.take(sessionId, [{ at: Date.now(), text: 'After the switch went off', lang: 'en' }]);
        await sleep(200);
        assert.strictEqual(seen.length, 2, 'off means off, before the place restarts');
        assert.ok(said.every((m) => !/yt-caption-key|Hello YouTube|Refused words|Bonjour/.test(m)), said.join('\n'));
        runner.stop();
        assert.strictEqual(feed.size, 0, 'a stopped place stops reading');
    } finally { feed.close(); yt.close(); await rt.close?.(); }
});

t('a real encoder through the worker: the CEA-608 words read back from what the RTMP place got, every picture there', async () => {
    if (!x264) return console.log('  (skipped: no ffmpeg with libx264)');
    const dir = tmpDir();
    const [srcFile, outFile] = [path.join(dir, 'source.flv'), path.join(dir, 'received.flv')];
    // The RTMP worker's loopback FLV: a live x264 stream (B-frames, as OBS sends), at its own pace.
    const src = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'video/x-flv' });
        const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440',
            '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '60', '-c:a', 'aac', '-f', 'flv', 'pipe:1'], { stdio: ['ignore', 'pipe', 'inherit'] });
        enc.stdout.pipe(fs.createWriteStream(srcFile));
        enc.stdout.pipe(res);
        req.on('close', () => enc.kill('SIGKILL'));
    });
    await new Promise((r) => src.listen(0, '127.0.0.1', r));
    const sinkPort = await freePort();
    const sink = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${sinkPort}/app/sinkkey`, '-c', 'copy', '-f', 'flv', '-y', outFile], { stdio: 'ignore' });
    const sinkDone = new Promise((r) => sink.on('exit', r));
    const rt = await runtime({ env: { OPENRE_CAPTIONS: 'on' } });
    const feed = createCaptionFeed({ lines: rt.store.captions, log: { warn() {} }, everyMs: 100 });
    try {
        const sessionId = await liveSession(rt);
        await sleep(300);
        await rt.store.captions.take(sessionId, [{ at: Date.now(), text: 'Hello YouTube, these words came from the session', lang: 'en' },
            { at: Date.now() + 1, text: 'Pas pour cette place', lang: 'fr' }]);
        // YouTube without its captions address takes them in the video (Twitch would be rtmps, which this sink is not).
        const { runner, said } = runnerFor({ dest: { platform: 'youtube', server_url: `rtmp://127.0.0.1:${sinkPort}/app`, captions: 1, captions_lang: 'en' },
            inputUrl: `http://127.0.0.1:${src.address().port}/live/${sessionId}.flv`, captions: feed, spawnImpl: spawn, extra: { sessionId } });
        await runner.start();
        await sleep(2500);
        await rt.store.captions.take(sessionId, [{ at: Date.now(), text: 'And a second line later on', lang: 'en-US' }]);
        assert.notStrictEqual(await Promise.race([sinkDone, sleep(30000).then(() => 'timeout')]), 'timeout', 'the place got the whole stream');
        runner.stop();
        const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `movie=${outFile}[out0+subcc]`, '-map', '0:s', '-f', 'srt', '-'], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
        const texts = r.stdout.split(/\r?\n\r?\n/).filter(Boolean).map((b) => b.split(/\r?\n/).slice(2).join(' ').replace(/<[^>]+>|\{\\an\d\}/g, ''));
        assert.deepStrictEqual(texts, ['Hello YouTube, these words came from the session', 'And a second line later on']);
        const count = (f) => spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout.trim();
        assert.ok(Number(count(srcFile)) >= 170, `about six seconds at 30 frames (${count(srcFile)})`);
        assert.strictEqual(count(outFile), count(srcFile), 'every picture reached the place');
        assert.ok(said.every((m) => !/Hello YouTube|second line|Pas pour/.test(m)), said.join('\n'));
    } finally { feed.close(); sink.kill('SIGKILL'); src.closeAllConnections(); src.close(); await rt.close?.(); }
});

t.run();
