'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('appbar-priority-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
(async () => {
    const api = await bootApi();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-appbar-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const page = await h.openPage(browser, context, { width: 390, height: 844 });
        await page.goto(api.base + '/');
        await page.evaluate(`document.cookie = 'ov_token=${userToken()}; path=/'`);
        for (const [route, expected] of [['/go-live', 'Go live'], ['/settings', 'You']]) {
            await page.goto(api.base + route);
            await page.evaluate(`new Promise((r) => { const start = Date.now(); const tick = () => { const bar = document.querySelector('.ovnav-appbar'); if (bar && bar.querySelectorAll('a.ovnav-ab').length >= 5) return r(true); if (Date.now() - start > 8000) return r(false); setTimeout(tick, 40); }; tick(); })`);
            const got = JSON.parse(await page.evaluate(`JSON.stringify((() => {
                const bar = document.querySelector('.ovnav-appbar');
                const tabs = [...bar.querySelectorAll('a.ovnav-ab')].map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim(), here: a.classList.contains('is-here'), current: a.getAttribute('aria-current') }));
                return { tabs, more: !!bar.querySelector('[data-ab-more]'), vw: innerWidth };
            })())`));
            assert.strictEqual(got.vw, 390);
            assert.strictEqual(got.more, false, 'five explicit phone priorities fit without More');
            assert.deepStrictEqual(got.tabs.map((x) => x.text), ['Home', 'Streams', 'Go live', 'Destinations', 'You']);
            const lit = got.tabs.filter((x) => x.here);
            assert.strictEqual(lit.length, 1, `one current tab on ${route}`);
            assert.strictEqual(lit[0].text, expected, `current tab on ${route}`);
            assert.strictEqual(lit[0].current, 'page');
        }
        await page.close();
        console.log('appbar-priority-chrome: 390x844 Go live and Settings tabs current');
    } finally { await browser.close(); await api.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
