'use strict';
// The shape's frame in a real browser (OPENRE_SHAPES): at 390 and 1280 px, dark and light, the upright frame on the
// newest still is as wide as 9:16 of it, a mouse drag puts it on the left edge, a touch drag in the middle, the arrow
// keys, Home and End move it one or all the way; the result beside it follows (object-position, no filter), square
// makes the frame wider, the cost line is there, and nothing scrolls sideways.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken, OWNER } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('shape-frame-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

// A 16:9 still with a white marker at the left, served as the session's thumbnail.
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#222"/><rect x="40" y="300" width="160" height="120" fill="#fff"/></svg>';
const state = `JSON.stringify((() => { const s = document.querySelector('.ore-frame-still').getBoundingClientRect(), b = document.querySelector('.ore-frame-box').getBoundingClientRect(),
    r = document.querySelector('.ore-frame-result'), img = document.querySelector('.ore-frame-still img');
    return { loaded: img.complete && img.naturalWidth === 1280, ratio: b.width / s.width, left: b.left - s.left, right: s.right - b.right, tall: b.height,
        x: document.querySelector('input[name=crop_x]').value, now: document.querySelector('.ore-frame-box').getAttribute('aria-valuenow'),
        at: getComputedStyle(r.querySelector('img')).objectPosition, result: r.checkVisibility() && r.getBoundingClientRect().width > 40,
        cost: document.querySelector('#dest-shape-cost').checkVisibility() ? document.querySelector('#dest-shape-cost').textContent : null,
        focus: document.activeElement === document.querySelector('.ore-frame-box'), over: document.documentElement.scrollWidth - innerWidth }; })())`;
const read = async (p) => JSON.parse(await p.evaluate(state));
const click = (p, sel) => p.evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
const rect = async (p, sel) => JSON.parse(await p.evaluate(`JSON.stringify(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`));
const key = (p, k, code) => p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: code })
    .then(() => p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: code }));

(async () => {
    const still = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end(SVG); });
    await new Promise((r) => still.listen(0, '127.0.0.1', r));
    const api = await bootApi({ env: { OPENRE_SHAPES: 'on' } });
    const { definition: def, key: ingest } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
    const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await api.rt.store.workers.ready(w.id);
    const a = await api.rt.store.sessions.admit({ definition: def, key: ingest, protocol: 'rtmp', worker: await api.rt.store.workers.get(w.id) });
    await api.rt.store.sessions.transition(a.session.id, 'live');
    await api.rt.store.sessions.setThumbnail(a.session.id, `http://127.0.0.1:${still.address().port}/still.svg`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-shape-frame-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            await p.goto(api.base + '/');
            await p.evaluate(`document.cookie = 'ov_token=${userToken({ subjectId: OWNER })}; path=/'`);
            for (const theme of ['abyss', 'gruvbox-light']) {
                await p.goto(`${api.base}/streams/${def.id}?ov-try=${theme}`);
                assert.strictEqual(await p.evaluate(`new Promise((r) => { const s = Date.now(); const tick = () => document.documentElement.getAttribute('data-ov-trying') === '${theme}' ? r(true) : Date.now() - s > 8000 ? r(false) : setTimeout(tick, 50); tick(); })`), true, `${theme} applied`);
                const at = `${width} ${theme}`;
                await click(p, 'input[name=shape][value=upright]');
                await p.evaluate('document.querySelector(".ore-frame").scrollIntoView({ block: "center" })');
                let s = await read(p);
                assert.ok(s.loaded, `${at}: the still is there`);
                assert.ok(Math.abs(s.ratio - 0.3164) < 0.01, `${at}: upright is 9:16 of a 16:9 still (${s.ratio})`);
                assert.ok(s.result, `${at}: the result shows beside it`);
                assert.strictEqual(s.cost, 'Free. Our server makes this shape once for all your places with the same shape and size, up to 2 shapes at once.', at);
                assert.ok(s.over <= 0, `${at}: no sideways scroll (${s.over} px over)`);
                // The mouse: from the frame's middle to past the still's left edge.
                const f = await rect(p, '.ore-frame-box');
                const st = await rect(p, '.ore-frame-still');
                const y = f.y + f.height / 2;
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: f.x + f.width / 2, y, button: 'left', buttons: 1, clickCount: 1 });
                for (const x of [st.x + st.width * 0.3, st.x + 2, st.x - 30]) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: st.x - 30, y, button: 'left', buttons: 0, clickCount: 1 });
                s = await read(p);
                assert.deepStrictEqual([s.x, s.now, s.focus], ['0', '0', true], `${at}: dragged to the left edge, and the frame has the focus`);
                assert.ok(Math.abs(s.left) < 3, `${at}: the frame is on the left (${s.left})`);
                assert.match(s.at, /^0%/, `${at}: the result shows the left`);
                // The keys.
                for (let i = 0; i < 3; i++) await key(p, 'ArrowRight', 39);
                assert.strictEqual((await read(p)).x, '3', `${at}: three steps right`);
                await key(p, 'End', 35);
                s = await read(p);
                assert.deepStrictEqual([s.x, s.at.startsWith('100%')], ['100', true], `${at}: End, all the way right`);
                assert.ok(Math.abs(s.right) < 3, `${at}: the frame is on the right (${s.right})`);
                await key(p, 'ArrowLeft', 37);
                assert.strictEqual((await read(p)).x, '99', `${at}: one step back`);
                // A finger: on the still's middle, moved a little.
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                const mid = st.x + st.width / 2;
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: mid - 20, y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: mid, y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: false });
                s = await read(p);
                assert.ok(Math.abs(Number(s.x) - 50) <= 1, `${at}: a finger puts it in the middle (${s.x})`);
                assert.ok(s.tall >= 44, `${at}: the frame is a target of at least 44 px (${s.tall})`);
                await click(p, 'input[name=shape][value=square]');
                assert.ok(Math.abs((await read(p)).ratio - 0.5625) < 0.01, `${at}: square is 1:1 of the still`);
                await click(p, 'input[name=shape][value=as_is]');
                assert.strictEqual((await read(p)).cost, null, `${at}: as it is costs nothing to say`);
                assert.deepStrictEqual(await p.evaluate(`[...document.querySelectorAll('.ore-shape, .ore-shape *')].filter((e) => { const c = getComputedStyle(e); return c.filter !== 'none' || c.backdropFilter !== 'none'; }).map((e) => e.className)`), [], `${at}: no filter`);
            }
            await p.close();
        }
        console.log('shape-frame-chrome: 390 and 1280, dark and light: mouse, touch and keys move the frame, the result follows, no sideways scroll');
    } finally { await b.close(); await api.close(); still.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
