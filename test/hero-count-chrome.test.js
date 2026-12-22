'use strict';
// The home's diagram says, in text, how many places you would be live on, and the number follows the switches
// (#2504, 12-22): it used to be only a CSS counter, so readers, screen readers and the live region got
// "Live on places at once". Checked in Chrome at 390 and 1280 px, dark and light, with reduced motion, and with
// JavaScript off (the server's starting number, and the CSS counter for the switches).
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('hero-count-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const caption = `document.querySelector('.ore-total').innerText.replace(/\\s+/g, ' ').trim()`;
// Clicks a platform's switch the way a person does: on its label.
const toggle = (name) => `(() => { const l = [...document.querySelectorAll('.ore-dest label')].find((x) => x.querySelector('.ore-dest-name').textContent === ${JSON.stringify(name)}); l.click(); return l.querySelector('input').checked; })()`;

(async () => {
    const t = await bootApi();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-count-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            for (const scheme of ['dark', 'light']) {
                const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: scheme }] });
                await p.goto(`${t.base}/`);
                const at = `${width} ${scheme}`;
                assert.strictEqual(await p.evaluate(caption), 'Live on 4 places at once', `${at}: the starting count is text`);
                assert.strictEqual(await p.evaluate(`document.querySelector('.ore-n').textContent`), '4', `${at}: the number is in the page, not only drawn`);
                assert.strictEqual(await p.evaluate(`getComputedStyle(document.querySelector('.ore-n'), '::before').content`), 'none', `${at}: no counter drawn beside the text`);
                assert.strictEqual(await p.evaluate(`document.querySelector('.ore-total').getAttribute('aria-live')`), 'polite');

                assert.strictEqual(await p.evaluate(toggle('Twitch')), false);
                assert.strictEqual(await p.evaluate(caption), 'Live on 3 places at once', `${at}: switching one off counts down`);
                assert.strictEqual(await p.evaluate(toggle('LinkedIn')), true);
                assert.strictEqual(await p.evaluate(caption), 'Live on 4 places at once', `${at}: switching one on counts up`);
                for (const name of ['YouTube', 'Kick', 'LinkedIn']) await p.evaluate(toggle(name));
                assert.strictEqual(await p.evaluate(caption), 'Live on 1 place at once', `${at}: one place, singular`);
                const box = JSON.parse(await p.evaluate(`JSON.stringify((() => { const r = document.querySelector('.ore-n').getBoundingClientRect(); return { w: r.width, h: r.height, sw: document.documentElement.scrollWidth, vw: innerWidth }; })())`));
                assert.ok(box.w > 0 && box.h > 0, `${at}: the number takes space: ${JSON.stringify(box)}`);
                assert.ok(box.sw <= box.vw, `${at}: no sideways scroll: ${JSON.stringify(box)}`);
                await p.close();
            }
        }

        // Without JavaScript: the server's number is in the text, and the CSS counter draws the live one in its place.
        const p = await h.openPage(b, await b.newContext(), { width: 390, height: 900, js: false });
        await p.goto(`${t.base}/`);
        const html = await p.send('Runtime.evaluate', { expression: `JSON.stringify({ n: document.querySelector('.ore-n').textContent, before: getComputedStyle(document.querySelector('.ore-n'), '::before').content, size: getComputedStyle(document.querySelector('.ore-n')).fontSize })`, returnByValue: true });
        const nojs = JSON.parse(html.result.value);
        assert.strictEqual(nojs.n, '4', 'no script: the starting number is in the HTML');
        assert.strictEqual(nojs.before, 'counter(ore-on)', 'no script: the counter draws the count');
        assert.strictEqual(nojs.size, '0px', 'no script: the static number steps aside for the counter');
        await p.close();
        console.log('hero-count-chrome: the count is text at 390 and 1280, dark and light, and follows the switches');
    } finally { await b.close(); await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
