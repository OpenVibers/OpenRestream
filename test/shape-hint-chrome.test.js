'use strict';
// The shape a platform likes, in a real browser (OPENRE_SHAPES): at 390 and 1280 px, dark and light, picking TikTok
// says "TikTok likes upright pictures." with a 44 px button and switches nothing by itself; the button picks upright
// (and the line goes), Twitch says nothing, and the fit choice hides the crop for blurred sides. No sideways scroll, and
// no CSS filter in the picture choice.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken, OWNER } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('shape-hint-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const state = `JSON.stringify((() => { const hint = document.querySelector('#dest-shape-hint'), b = hint.querySelector('button').getBoundingClientRect();
    return { shown: hint.checkVisibility(), text: hint.querySelector('span').textContent, button: hint.querySelector('button').textContent, tall: b.height >= 44,
        shape: document.querySelector('input[name=shape]:checked').value, crop: document.querySelector('.ore-frame').checkVisibility(),
        over: document.documentElement.scrollWidth - innerWidth }; })())`;
const click = (p, sel) => p.evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
(async () => {
    const api = await bootApi({ env: { OPENRE_SHAPES: 'on' } });
    const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-shape-hint-'));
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
                let s = JSON.parse(await p.evaluate(state));
                assert.deepStrictEqual([s.shown, s.shape], [false, 'as_is'], `${at}: Twitch likes it as it is: no line`);
                await click(p, 'input[name=platform][value=tiktok]');
                s = JSON.parse(await p.evaluate(state));
                assert.deepStrictEqual([s.shown, s.text, s.button, s.tall, s.shape], [true, 'TikTok likes upright pictures.', 'Use upright', true, 'as_is'], `${at}: proposed, not switched`);
                assert.ok(s.over <= 0, `${at}: no sideways scroll (${s.over} px over)`);
                await click(p, '#dest-shape-hint button');
                s = JSON.parse(await p.evaluate(state));
                assert.deepStrictEqual([s.shown, s.shape, s.crop], [false, 'upright', true], `${at}: the button picks upright, the crop shows`);
                await click(p, 'input[name=shape_fit][value=blurred_sides]');
                s = JSON.parse(await p.evaluate(state));
                assert.strictEqual(s.crop, false, `${at}: blurred sides shows it all, no crop to place`);
                await click(p, 'input[name=shape][value=as_is]');
                assert.strictEqual(JSON.parse(await p.evaluate(state)).shown, true, `${at}: back to as it is, TikTok's line is back`);
                await click(p, 'input[name=platform][value=twitch]');
                assert.strictEqual(JSON.parse(await p.evaluate(state)).shown, false, `${at}: another platform, the line goes`);
                assert.deepStrictEqual(await p.evaluate(`[...document.querySelectorAll('.ore-shape, .ore-shape *')].filter((e) => { const c = getComputedStyle(e); return c.filter !== 'none' || c.backdropFilter !== 'none'; }).map((e) => e.className)`), [], `${at}: no blur filter in the picture choice`);
            }
            await p.close();
        }
        console.log('shape-hint-chrome: 390 and 1280, dark and light: proposed, never switched, the button picks it, 44 px, no sideways scroll');
    } finally { await b.close(); await api.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
