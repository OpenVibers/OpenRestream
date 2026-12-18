'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('faq-contrast-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
(async () => {
    const t = await bootApi();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-faq-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        const p = await h.openPage(b, await b.newContext(), { width: 1280, height: 900 });
        for (const theme of ['abyss', 'gruvbox-light']) {
            await p.goto(`${t.base}/?ov-try=${theme}`);
            const applied = await p.evaluate(`new Promise((resolve) => {
                const start = Date.now();
                const tick = () => {
                    if (document.documentElement.getAttribute('data-ov-trying') === '${theme}') return resolve(true);
                    if (Date.now() - start > 8000) return resolve(document.documentElement.getAttribute('data-ov-trying') || document.documentElement.getAttribute('data-theme') || 'none');
                    setTimeout(tick, 50);
                };
                tick();
            })`);
            assert.strictEqual(applied, true, `${theme} theme applied`);
            // Open the real answer, then measure its foreground against the first painted backdrop.
            const opened = await p.evaluate(`(() => { const d = document.querySelector('.ore-faq details'); if (!d) return false; const s = d.querySelector('summary'); if (s) s.click(); d.open = true; return d.open; })()`);
            assert.strictEqual(opened, true, `${theme} FAQ answer opens`);
            await p.evaluate('new Promise((r) => setTimeout(r, 100))');
            const out = JSON.parse(await p.evaluate(`(() => {
                const el = document.querySelector('.ore-faq details[open] p');
                if (!el) return JSON.stringify({ missing: true });
                const parse = (c) => { const m = String(c).match(/[\\d.]+/g); return m ? m.map(Number) : [0, 0, 0, 0]; };
                const bg = () => { let n = el; while (n) { const b = getComputedStyle(n).backgroundColor; const a = parse(b); if (b !== 'transparent' && (a[3] === undefined || a[3] > 0)) return b; n = n.parentElement; } return getComputedStyle(document.body).backgroundColor; };
                const lum = (c) => { const a = parse(c).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
                const s = getComputedStyle(el), backdrop = bg(), l1 = lum(s.color), l2 = lum(backdrop);
                return JSON.stringify({ color: s.color, primary: getComputedStyle(document.body).color, bg: backdrop, ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05), theme: document.documentElement.getAttribute('data-ov-trying') });
            })()`));
            assert.ok(!out.missing, 'open FAQ answer exists');
            assert.strictEqual(out.theme, theme);
            assert.strictEqual(out.color, out.primary, `${theme} FAQ answer uses the rendered primary text color`);
            assert.ok(out.ratio >= 4.5, `${theme} FAQ answer contrast ${out.ratio} (${out.color} on ${out.bg})`);
        }
        await p.close();
        console.log('faq-contrast-chrome: abyss and gruvbox-light open answers pass 4.5:1');
    } finally { await b.close(); await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
