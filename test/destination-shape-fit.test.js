'use strict';
// Each place in its own shape (the one system, idea 6): with OPENRE_SHAPES a destination's `shape` is { kind, fit, x, y };
// blurred sides shows the whole picture over its own copy blurred from a small picture; y places the crop from the top.
// Real ffmpeg cuts a test picture with a white marker, and the marker is found inside the crop or not at all.
const assert = require('assert');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const ff = require('../workers/restream/ffmpeg-args');
const { OutputRunner } = require('../workers/restream/output-runner');
const { bootApi, request, serviceToken, userToken, suite, hasFfmpeg, OWNER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');

const t = suite('destination-shape-fit');
const medium = ff.QUALITY_PRESETS.medium;
const ON = { OPENRE_SHAPES: 'on' };

t('blurred sides blurs a small copy only; y places the crop from the top; the cut of before is unchanged', () => {
    assert.deepStrictEqual(ff.FITS, ['crop', 'blurred_sides']);
    const blur = ff.shapeFilter('upright', 20, medium, { fit: 'blurred_sides' });
    assert.strictEqual(blur, 'split=2[bg][fg];[bg]scale=46:80:force_original_aspect_ratio=increase,crop=46:80,boxblur=4:2,scale=720:1280[b];'
        + '[fg]scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2[f];[b][f]overlay=(W-w)/2:(H-h)/2,setsar=1');
    const bg = blur.slice(0, blur.indexOf('[b];'));
    assert.ok(bg.indexOf('scale=46:80') < bg.indexOf('boxblur') && bg.indexOf('boxblur') < bg.indexOf('scale=720:1280'), 'down, blur, up');
    assert.strictEqual((blur.match(/blur/g) || []).length, 1, 'one blur, and it is on the small picture');
    assert.match(ff.shapeFilter('square', null, ff.QUALITY_PRESETS.ultra, { fit: 'blurred_sides' }), /scale=68:68.*scale=1080:1080\[b\]/);
    assert.match(ff.shapeFilter('square', null, medium, { cropY: 100 }), /:y='\(ih-oh\)\*1',/);
    assert.match(ff.shapeFilter('square', null, medium, { cropY: 0 }), /:y='\(ih-oh\)\*0',/, 'zero is the top, not "none"');
    assert.match(ff.shapeFilter('square', null, medium, { cropY: 101 }), /:y='\(ih-oh\)\/2',/, 'out of range: the middle');
    assert.strictEqual(ff.shapeFilter('upright', 20, medium, { fit: 'crop', cropY: null }), ff.shapeFilter('upright', 20, medium));
    assert.strictEqual(ff.shapeFilter('as_is', 20, medium, { fit: 'blurred_sides' }), null, 'as it is stays as it is');
    const up = ff.rtmpShapeArgs('http://127.0.0.1:1/x.flv', 'rtmp://dest/app/key', medium, { shape: 'upright', fit: 'blurred_sides' });
    assert.match(up[up.indexOf('-vf') + 1], /^split=2/);
    assert.strictEqual(up[up.indexOf('-pix_fmt') + 1], 'yuv420p', 'the overlay goes out as plain 4:2:0');
});

// One frame of a black picture with a white box, through the filter, as grey bytes: [width, height, bytes].
function frame(src, box, filter) {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=black:size=${src}:rate=1,drawbox=${box}:color=white:t=fill`,
        '-frames:v', '1', '-vf', `${filter},format=gray`, '-f', 'rawvideo', '-'], { timeout: 20000, maxBuffer: 1 << 24 });
    assert.strictEqual(r.status, 0, String(r.stderr));
    return r.stdout;
}
// The brightest, the mean and the number of greys of a region [x0, y0, x1, y1] of a w-wide frame.
function region(buf, w, [x0, y0, x1, y1]) {
    let sum = 0, n = 0, max = 0;
    const greys = new Set();
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const v = buf[y * w + x]; sum += v; n++; greys.add(v); if (v > max) max = v; }
    return { mean: sum / n, max, greys: greys.size };
}

t('real ffmpeg: the size is the shape, and the marker is inside the crop or outside it', () => {
    if (!hasFfmpeg()) { console.log('destination-shape-fit: skipped (no ffmpeg on PATH)'); return; }
    const all = [0, 0, 720, 1280];
    const box = 'x=40:y=300:w=160:h=120';
    // Upright from a wide source, the crop on the left edge: the marker is in it ((40..200)*720/405, (300..420)*16/9).
    const left = frame('1280x720', box, ff.shapeFilter('upright', 0, medium));
    assert.strictEqual(left.length, 720 * 1280, 'upright is 720×1280');
    assert.ok(region(left, 720, [90, 560, 330, 720]).mean > 200, 'crop on the left: the marker is there');
    assert.ok(region(frame('1280x720', box, ff.shapeFilter('upright', 100, medium)), 720, all).max < 40, 'crop on the right: no marker at all');
    // Blurred sides: the whole picture, 720×405 in the middle (y 437..842), the marker at its left edge; the copy behind it.
    // A second box in the middle top of the source shows in the copy above the picture, soft (many greys, none white).
    const blurred = frame('1280x720', `${box}:color=white:t=fill,drawbox=x=600:y=20:w=80:h=150`, ff.shapeFilter('upright', 100, medium, { fit: 'blurred_sides' }));
    assert.strictEqual(blurred.length, 720 * 1280);
    assert.ok(region(blurred, 720, [30, 615, 105, 665]).mean > 200, 'blurred sides: the marker is kept, wherever x was');
    const sides = region(blurred, 720, [0, 0, 720, 420]);
    assert.ok(sides.max > 60 && sides.max < 240, `the copy is there, blurred (brightest ${sides.max})`);
    assert.ok(sides.greys > 60, `its edges are soft (${sides.greys} greys; a plain scale has about 18)`);
    // Square from an upright source, the crop placed at the bottom (y 1) or the top (y 0): the marker near the bottom.
    const low = 'x=200:y=1100:w=200:h=100';
    const bottom = frame('720x1280', low, ff.shapeFilter('square', null, medium, { cropY: 100 }));
    assert.strictEqual(bottom.length, 720 * 720, 'square is 720×720');
    assert.ok(region(bottom, 720, [210, 550, 390, 630]).mean > 200, 'crop at the bottom: the marker is there');
    assert.ok(region(frame('720x1280', low, ff.shapeFilter('square', null, medium, { cropY: 0 })), 720, [0, 0, 720, 720]).max < 40, 'crop at the top: no marker');
});

t('the worker makes a destination\'s blurred sides and its height', async () => {
    const started = [];
    const run = async (extra) => {
        const runner = new OutputRunner({
            outputId: 'out_1', destinationId: 'dst_1', inputUrl: 'http://127.0.0.1:1/live/ses_x.flv', source: 'rtmp', sessionId: 'ses_1', log: { log() {}, error() {} },
            store: { outputs: { log: async () => {}, report: async () => ({}), destinationForWorker: async () => ({ platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_fit_1', enabled: 1, ...extra }) } },
            config: { outputs: { allowPrivateHosts: false, ffmpegPath: 'ffmpeg', liveAckTimeoutMs: 60000, restartBaseMs: 200 } },
            lookup: async () => [{ address: '93.184.216.34' }],
            spawnImpl: (bin, args) => { started.push(args); return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} }); },
        });
        await runner.start();
        runner.clearTimers();
        const args = started[started.length - 1];
        return args[args.indexOf('-vf') + 1];
    };
    assert.match(await run({ shape: 'upright', shape_fit: 'blurred_sides', crop_x: '10' }), /boxblur=4:2,scale=720:1280/);
    assert.match(await run({ shape: 'square', shape_fit: 'crop', crop_y: '80' }), /:y='\(ih-oh\)\*0\.8',scale=720:720/, 'the database\'s bigint (a string) places it');
});

t('OPENRE_SHAPES: the API reads and writes the shape object, checked; a key left out keeps what is saved', async () => {
    const api = await bootApi({ env: ON });
    try {
        const token = serviceToken('live', ['openre.output.read', 'openre.output.write']);
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const create = (body) => request(api.base, 'POST', `/api/v1/streams/${def.id}/destinations`, { token, body: { platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_fit_2', ...body } });
        const plain = await create({});
        assert.strictEqual(plain.status, 201, plain.text);
        assert.deepStrictEqual(plain.body.destination.shape, { kind: 'same', fit: 'crop', x: 0.5, y: 0.5 }, 'nothing chosen: as it is');
        const up = await create({ shape: { kind: 'upright', fit: 'blurred_sides', x: 0.333, y: 0 } });
        assert.strictEqual(up.status, 201, up.text);
        assert.deepStrictEqual(up.body.destination.shape, { kind: 'upright', fit: 'blurred_sides', x: 0.33, y: 0 }, 'kept to a hundredth; 0 is the top');
        assert.strictEqual(up.body.destination.crop_x, 33, 'the word of before still says where it sits');
        for (const bad of [{ kind: 'tall' }, { fit: 'zoom' }, { x: 1.2 }, { x: -0.1 }, { y: '0.5' }, { x: true }, { kind: 'upright', zoom: 2 }, ['upright']]) {
            const r = await create({ shape: bad });
            assert.strictEqual(r.status, 400, JSON.stringify(bad));
        }
        const id = up.body.destination.id;
        const gen = async () => Number((await api.rt.store.outputs.destinationRow(id)).delivery_generation);
        const before = await gen();
        const patched = await request(api.base, 'PATCH', `/api/v1/destinations/${id}`, { token, body: { shape: { fit: 'crop', y: null } } });
        assert.strictEqual(patched.status, 200, patched.text);
        assert.deepStrictEqual(patched.body.destination.shape, { kind: 'upright', fit: 'crop', x: 0.33, y: 0.5 }, 'kind and x kept, y the middle again');
        assert.ok(await gen() > before, 'another fit or height is another configuration');
        const word = await request(api.base, 'PATCH', `/api/v1/destinations/${id}`, { token, body: { shape: 'square' } });
        assert.deepStrictEqual(word.body.destination.shape, { kind: 'square', fit: 'crop', x: 0.33, y: 0.5 }, 'the word of before is still taken');
        const got = await request(api.base, 'GET', `/api/v1/destinations/${id}`, { token });
        assert.deepStrictEqual(got.body.destination.shape, word.body.destination.shape);
        const platforms = await request(api.base, 'GET', '/api/v1/platforms');
        const likes = Object.fromEntries(platforms.body.platforms.map((p) => [p.id, p.shape]));
        assert.deepStrictEqual([likes.tiktok, likes.instagram, likes.twitch, likes.youtube], ['upright', 'upright', 'same', 'same']);
    } finally { await api.close(); }
});

t('switch off: nothing changes, the object is refused and shape stays the word', async () => {
    const api = await bootApi();
    try {
        const token = serviceToken('live', ['openre.output.read', 'openre.output.write']);
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const create = (body) => request(api.base, 'POST', `/api/v1/streams/${def.id}/destinations`, { token, body: { platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_fit_3', ...body } });
        assert.strictEqual((await create({ shape: { kind: 'upright' } })).status, 400);
        const up = await create({ shape: 'upright', crop_x: 40 });
        assert.deepStrictEqual([up.body.destination.shape, up.body.destination.crop_x], ['upright', 40]);
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie: `ov_token=${userToken({ subjectId: OWNER })}` });
        assert.ok(!/data-shape=|name="shape_fit"|dest-shape-hint/.test(page.text), 'the form is the one of before');
    } finally { await api.close(); }
});

t('OPENRE_SHAPES: the form offers the fit, marks the shape a platform likes, and keeps a y set in the API', async () => {
    const api = await bootApi({ env: ON });
    try {
        const user = userToken({ subjectId: OWNER });
        const cookie = `ov_token=${user}`;
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.match(page.text, /value="tiktok"[^>]*data-shape="upright" data-name="TikTok"/);
        assert.match(page.text, /value="instagram"[^>]*data-shape="upright"/);
        assert.ok(!/value="twitch"[^>]*data-shape/.test(page.text), 'Twitch likes the picture as it is');
        assert.match(page.text, /<p class="ore-shape-hint" id="dest-shape-hint" role="status" hidden>/, 'proposed only once a platform that likes another is picked');
        assert.match(page.text, /value="as_is" checked/, 'never switched by itself');
        assert.match(page.text, /<input type="radio" name="shape_fit" value="crop" checked>/);
        assert.match(page.text, /<input type="radio" name="shape_fit" value="blurred_sides">/);
        const saved = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: {
            _csrf: csrfFor(user), platform: 'tiktok', server_url: 'rtmp://push.example.com/live', stream_key: 'sk_fit_4', enabled: '1', auto_start: '1', quality_preset: 'auto',
            shape: 'upright', shape_fit: 'blurred_sides', crop_x: '30' } });
        assert.strictEqual(saved.status, 303, saved.text);
        const [dest] = await api.rt.store.outputs.destinations(def.id);
        assert.deepStrictEqual(dest.shape, { kind: 'upright', fit: 'blurred_sides', x: 0.3, y: 0.5 });
        await api.rt.store.outputs.updateDestination(dest.id, { shape: { y: 0.8 } });
        const edit = await request(api.base, 'GET', `/destinations/${dest.id}`, { cookie });
        assert.match(edit.text, /name="shape_fit" value="blurred_sides" checked/);
        const again = await request(api.base, 'POST', `/destinations/${dest.id}`, { cookie, form: {
            _csrf: csrfFor(user), platform: 'custom', from_platform: 'custom', from_server: 'rtmp://push.example.com/live', from_channel: '', name: 'TikTok',
            server_url: 'rtmp://push.example.com/live', enabled: '1', auto_start: '1', quality_preset: 'auto', shape: 'upright', shape_fit: 'crop', crop_x: '30' } });
        assert.strictEqual(again.status, 303, again.text);
        assert.deepStrictEqual((await api.rt.store.outputs.destinations(def.id))[0].shape, { kind: 'upright', fit: 'crop', x: 0.3, y: 0.8 }, 'the page leaves y as set');
        const list = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.match(list.text, /auto-start · upright 9:16/);
    } finally { await api.close(); }
});

t.run();
