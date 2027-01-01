'use strict';
// "Everywhere you can stream" in a real browser (server/ui/places.js): at 390 and 1280 px, in a dark and a light theme,
// the list and a place's page fit without sideways scroll and their links are 44 px targets; the search finds another
// spelling as you type, hides the parts it emptied, and keeps 18+ places out until their fold is opened.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('platforms-page-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const visible = `[...document.querySelectorAll('#ore-where li[data-find]')].filter((l) => l.checkVisibility()).map((l) => l.querySelector('a').getAttribute('href'))`;
const fits = (sel) => `JSON.stringify({ over: document.documentElement.scrollWidth - innerWidth,
    small: [...document.querySelectorAll('${sel}')].filter((e) => e.checkVisibility() && e.getBoundingClientRect().height < 44).map((e) => e.textContent.trim().slice(0, 30)) })`;
const typed = (p, text) => p.evaluate(`(() => { const q = document.querySelector('#ovk-find-q'); q.value = ${JSON.stringify(text)}; q.dispatchEvent(new Event('input')); })()`);
(async () => {
    const api = await bootApi();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-places-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            for (const theme of ['abyss', 'gruvbox-light']) {
                const at = `${width} ${theme}`;
                for (const [url, sel] of [['/platforms', '#ore-where a, #ore-where summary, #ovk-find-q'], ['/platforms/twitch', '.ore-place-list a, .sc-btn']]) {
                    await p.goto(`${api.base}${url}?ov-try=${theme}`);
                    assert.strictEqual(await p.evaluate(`new Promise((r) => { const s = Date.now(); const tick = () => document.documentElement.getAttribute('data-ov-trying') === '${theme}' ? r(true) : Date.now() - s > 8000 ? r(false) : setTimeout(tick, 50); tick(); })`), true, `${at} ${url}: theme applied`);
                    const fit = JSON.parse(await p.evaluate(fits(sel)));
                    assert.ok(fit.over <= 0, `${at} ${url}: no sideways scroll (${fit.over} px over)`);
                    assert.deepStrictEqual(fit.small, [], `${at} ${url}: every target is 44 px`);
                }
                // Opened with a search in the address: what was found, and another word searches every place, not only those.
                await p.goto(`${api.base}/platforms?q=goodgame.ru&ov-try=${theme}`);
                assert.deepStrictEqual(await p.evaluate(visible), ['/platforms/goodgame'], `${at}: found by the address`);
                await typed(p, 'twitch');
                await h.eventually(async () => assert.ok((await p.evaluate(visible)).includes('/platforms/twitch'), `${at}: another word finds its place`), { timeout: 6000 });
                await typed(p, '');
                assert.ok((await p.evaluate(visible)).length > 80, `${at}: cleared, the whole list`);

                await p.goto(`${api.base}/platforms?ov-try=${theme}`);
                assert.ok(!(await p.evaluate(visible)).includes('/platforms/chaturbate'), `${at}: 18+ places are closed`);
                await typed(p, 'goodgame.ru');
                assert.deepStrictEqual(await p.evaluate(visible), ['/platforms/goodgame'], `${at}: another spelling finds it`);
                assert.strictEqual(await p.evaluate(`[...document.querySelectorAll('#ore-where section[data-group]')].filter((s) => s.checkVisibility()).length`), 1, `${at}: the emptied parts hide`);
                await typed(p, 'chaturbate');
                assert.deepStrictEqual(await p.evaluate(visible), [], `${at}: search keeps 18+ places out`);
                assert.match(await p.evaluate(`document.querySelector('#ore-where-none').textContent`), /No place by that name/);
                await p.evaluate(`document.querySelector('.ore-adult summary').click()`);
                await p.evaluate('new Promise((r) => setTimeout(r, 100))');
                assert.deepStrictEqual(await p.evaluate(visible), ['/platforms/chaturbate'], `${at}: opened, the 18+ fold joins the search`);
            }
            await p.close();
        }
        console.log('platforms-page-chrome: 390 and 1280, dark and light: fits, 44 px, search, 18+ closed');
    } finally { await b.close(); await api.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
