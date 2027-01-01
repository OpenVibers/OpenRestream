'use strict';
// The right version for each place (01-01, the owner): a destination's picture as it is, upright 9:16 or square, cut
// where the streamer placed the crop. As it is stays the codec copy it always was; a shape re-encodes through one crop.
const assert = require('assert');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const ff = require('../workers/restream/ffmpeg-args');
const { OutputRunner } = require('../workers/restream/output-runner');
const { bootApi, request, serviceToken, userToken, suite, hasFfmpeg, OWNER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');

const t = suite('destination-shape');
const FLV = 'http://127.0.0.1:1/live/ses_x.flv';
const DEST = 'rtmp://dest/app/key';
const vf = (args) => args[args.indexOf('-vf') + 1];

t('as it is is the same codec copy; upright and square crop where placed, at the preset\'s size', () => {
    assert.deepStrictEqual(ff.SHAPES, ['as_is', 'upright', 'square']);
    assert.strictEqual(ff.shapeFilter('as_is', 20, ff.QUALITY_PRESETS.medium), null);
    const medium = ff.QUALITY_PRESETS.medium;
    const up = ff.rtmpShapeArgs(FLV, DEST, medium, { shape: 'upright', cropX: 20 });
    assert.ok(!up.includes('copy'), 'a shape is encoded again, never copied');
    assert.strictEqual(up[up.indexOf('-i') + 1], FLV);
    assert.strictEqual(up[up.length - 1], DEST);
    assert.strictEqual(vf(up), "crop=w='2*trunc(min(iw,ih*9/16)/2)':h='2*trunc(min(ih,iw*16/9)/2)':x='(iw-ow)*0.2':y='(ih-oh)/2',scale=720:1280,setsar=1");
    assert.strictEqual(up.filter((a) => a === '-vf').length, 1, 'the shape replaces the preset\'s scale, not beside it');
    assert.match(vf(ff.rtmpShapeArgs(FLV, DEST, ff.QUALITY_PRESETS.ultra, { shape: 'upright' })), /x='\(iw-ow\)\*0\.5'.*scale=1080:1920,/, 'no crop placed: the middle; 1080p presets stay 1080 wide');
    assert.match(vf(ff.rtmpShapeArgs(FLV, DEST, medium, { shape: 'square', cropX: 100 })), /^crop=w='2\*trunc\(min\(iw,ih\)\/2\)'.*x='\(iw-ow\)\*1'.*scale=720:720,/);
    assert.match(ff.shapeFilter('upright', 101, medium), /\*0\.5'/, 'a crop out of range is the middle');
    assert.match(ff.shapeFilter('upright', 0, medium), /\(iw-ow\)\*0'/, 'zero is the left edge, not "none"');
    assert.match(ff.shapeFilter('upright', null, medium), /\*0\.5'/, 'never placed: the middle, not the left edge');
    // WebRTC and JSMPEG re-encode anyway: the shape takes the place of the preset's letterbox.
    assert.match(vf(ff.webrtcArgs('/tmp/x.sdp', DEST, medium, { shape: 'upright', cropX: 70 })), /\*0\.7'.*720:1280/);
    assert.match(vf(ff.jsmpegArgs('http://127.0.0.1:1/tap', DEST, medium, { shape: 'square' })), /720:720/);
    assert.match(vf(ff.webrtcArgs('/tmp/x.sdp', DEST, medium)), /^scale=1280:720:force_original_aspect_ratio=decrease,pad=/, 'without a shape: as before');
});

t('ffmpeg takes the crop and gives the upright and square sizes', () => {
    if (!hasFfmpeg()) { console.log('destination-shape: skipped (no ffmpeg on PATH)'); return; }
    const size = (src, shape, cropX) => {
        const r = spawnSync('ffmpeg', ['-hide_banner', '-f', 'lavfi', '-i', `testsrc=size=${src}:rate=1`, '-frames:v', '1',
            '-vf', ff.shapeFilter(shape, cropX, ff.QUALITY_PRESETS.medium), '-f', 'null', '-'], { encoding: 'utf8', timeout: 20000 });
        assert.strictEqual(r.status, 0, r.stderr);
        const out = r.stderr.slice(r.stderr.indexOf('Output #0'));
        return /Stream #0:0: Video: [^\n]*?(\d+x\d+) \[SAR/.exec(out)[1];
    };
    assert.strictEqual(size('1280x720', 'upright', 0), '720x1280');
    assert.strictEqual(size('1920x1080', 'upright', 100), '720x1280');
    assert.strictEqual(size('1280x720', 'square', 50), '720x720');
    assert.strictEqual(size('720x1280', 'upright', 50), '720x1280', 'a source already upright is not cut to nothing');
});

t('the worker sends an RTMP stream in its destination\'s shape, and as it is unchanged', async () => {
    const started = [];
    const fakeProc = () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
    const run = async (extra) => {
        const runner = new OutputRunner({
            outputId: 'out_1', destinationId: 'dst_1', inputUrl: FLV, source: 'rtmp', sessionId: 'ses_1', log: { log() {}, error() {} },
            store: { outputs: { log: async () => {}, report: async () => ({}), destinationForWorker: async () => ({ platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_shape_1', enabled: 1, ...extra }) } },
            config: { outputs: { allowPrivateHosts: false, ffmpegPath: 'ffmpeg', liveAckTimeoutMs: 60000, restartBaseMs: 200 } },
            lookup: async () => [{ address: '93.184.216.34' }],
            spawnImpl: (bin, args) => { started.push(args); return fakeProc(); },
        });
        await runner.start();
        runner.clearTimers();
        return started[started.length - 1];
    };
    assert.ok((await run({})).includes('copy'), 'a destination from before shapes stays a copy');
    assert.ok((await run({ shape: 'as_is', crop_x: 10 })).includes('copy'));
    const up = await run({ shape: 'upright', crop_x: '30' });
    assert.ok(!up.includes('copy'));
    assert.match(vf(up), /\(iw-ow\)\*0\.3'.*scale=720:1280/, 'the database\'s bigint (a string) still places the crop');
});

t('the API keeps a shape and a crop, refuses others, and a change is a new delivery generation', async () => {
    const api = await bootApi();
    try {
        const token = serviceToken('live', ['openre.output.read', 'openre.output.write']);
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const create = (body) => request(api.base, 'POST', `/api/v1/streams/${def.id}/destinations`, { token, body: { platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_shape_2', ...body } });
        const plain = await create({});
        assert.strictEqual(plain.status, 201, plain.text);
        assert.strictEqual(plain.body.destination.shape, 'as_is', 'off until chosen');
        assert.strictEqual(plain.body.destination.crop_x, null);
        const up = await create({ shape: 'upright', crop_x: 25 });
        assert.strictEqual(up.status, 201, up.text);
        assert.deepStrictEqual([up.body.destination.shape, up.body.destination.crop_x], ['upright', 25]);
        for (const bad of [{ shape: 'tall' }, { crop_x: 101 }, { crop_x: 'left' }, { crop_x: 100.5 }, { crop_x: -0.5 }, { crop_x: '25px' }]) {
            const r = await create(bad);
            assert.strictEqual(r.status, 400, JSON.stringify(bad));
        }
        const id = up.body.destination.id;
        const before = (await api.rt.store.outputs.destinationRow(id)).delivery_generation;
        const patched = await request(api.base, 'PATCH', `/api/v1/destinations/${id}`, { token, body: { shape: 'square', crop_x: '' } });
        assert.strictEqual(patched.status, 200, patched.text);
        assert.deepStrictEqual([patched.body.destination.shape, patched.body.destination.crop_x], ['square', null], 'empty is the middle again');
        assert.ok(Number((await api.rt.store.outputs.destinationRow(id)).delivery_generation) > Number(before), 'another picture is another configuration');
    } finally { await api.close(); }
});

t('the destination page offers the picture and keeps where the crop sits', async () => {
    const api = await bootApi();
    try {
        const user = userToken({ subjectId: OWNER });
        const cookie = `ov_token=${user}`;
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        const add = page.text.slice(page.text.indexOf(`action="/streams/${def.id}/destinations"`));
        const form = add.slice(0, add.indexOf('</form>'));
        assert.match(form, /<legend>Picture<\/legend>/);
        for (const v of ['as_is', 'upright', 'square']) assert.match(form, new RegExp(`<input type="radio" name="shape" value="${v}"`), v);
        assert.match(form, /value="as_is" checked/, 'as it is until another is chosen');
        assert.match(form, /<input type="range" id="dest-crop" name="crop_x" min="0" max="100" step="1" value="50"/);
        assert.match(form, /<label for="dest-crop">Where the crop sits<\/label>/);
        const saved = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: {
            _csrf: csrfFor(user), platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_shape_3', enabled: '1', auto_start: '1', quality_preset: 'auto', shape: 'upright', crop_x: '30' } });
        assert.strictEqual(saved.status, 303, saved.text);
        const [dest] = await api.rt.store.outputs.destinations(def.id);
        assert.deepStrictEqual([dest.shape, dest.crop_x], ['upright', 30]);
        const list = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.match(list.text, /auto-start · upright 9:16/);
        const edit = await request(api.base, 'GET', `/destinations/${dest.id}`, { cookie });
        assert.match(edit.text, /value="upright" checked/);
        assert.match(edit.text, /style="--x:30"/);
        assert.match(edit.text, /name="crop_x" min="0" max="100" step="1" value="30"/);
        const css = await request(api.base, 'GET', '/');
        assert.ok(!/ore-crop-frame[^}]*#[0-9a-f]{3,6}/i.test(css.text), 'the frame uses theme colours only');
    } finally { await api.close(); }
});

t.run();
