'use strict';
// The platform picker in a real browser (restream-0101 step A): at 390 and 1280 px, in a dark and a light theme, it
// fits without sideways scroll, its folds and tiles are 44 px targets, the search finds another spelling and keeps
// 18+ places out until their group is opened, and a place picked by keyboard brings its servers, the nearest chosen.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken, OWNER } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('platform-picker-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const key = (p, k, code) => p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: { ' ': 32, ArrowDown: 40, Enter: 13 }[k] })
    .then(() => p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: { ' ': 32, ArrowDown: 40, Enter: 13 }[k] }));
const visible = `[...document.querySelectorAll('.ore-picker .ore-option')].filter((l) => l.checkVisibility()).map((l) => l.querySelector('input').value)`;
(async () => {
    const api = await bootApi();
    const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-picker-'));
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
                const fit = JSON.parse(await p.evaluate(`JSON.stringify({ over: document.documentElement.scrollWidth - innerWidth,
                    small: [...document.querySelectorAll('.ore-picker summary, .ore-picker .ore-option, #dest-find')].filter((e) => e.checkVisibility() && e.getBoundingClientRect().height < 44).map((e) => e.textContent.trim().slice(0, 30)) })`));
                assert.ok(fit.over <= 0, `${at}: no sideways scroll (${fit.over} px over)`);
                assert.deepStrictEqual(fit.small, [], `${at}: every target is 44 px`);
                assert.ok(!(await p.evaluate(visible)).includes('chaturbate'), `${at}: 18+ places are closed`);

                await p.evaluate(`document.querySelector('#dest-find').focus()`);
                await p.send('Input.insertText', { text: 'goodgame.ru' });
                assert.deepStrictEqual(await p.evaluate(visible), ['goodgame'], `${at}: another spelling finds it, its group opened`);
                await p.evaluate(`(() => { const q = document.querySelector('#dest-find'); q.value = ''; q.focus(); })()`);
                await p.send('Input.insertText', { text: 'chaturbate' });
                assert.deepStrictEqual(await p.evaluate(visible), [], `${at}: search keeps 18+ places out`);
                assert.match(await p.evaluate(`document.querySelector('#dest-find-none').textContent`), /No platform by that name/);
                await p.evaluate(`(() => { const q = document.querySelector('#dest-find'); q.value = 'castr'; q.dispatchEvent(new Event('input')); document.querySelector('input[value=castr]').focus(); })()`);
                await key(p, ' ', 'Space');
                const picked = JSON.parse(await p.evaluate(`JSON.stringify({ checked: document.querySelector('input[name=platform]:checked').value, near: document.querySelector('#dest-region').value,
                    shown: !document.querySelector('#dest-near').hidden, key: document.querySelector('#dest-key-where a').getAttribute('href') })`));
                assert.deepStrictEqual(picked, { checked: 'castr', near: 'rtmp://cg.castr.io/static', shown: true, key: 'https://castr.com/app/' }, `${at}: picked by keyboard`);
                // The shared select (openvibe-shared/ov-forms) stands a button in for it: ↓ opens, ↓ moves, Enter chooses.
                await p.evaluate(`(document.querySelector('#dest-near .ov-sel') || document.querySelector('#dest-region')).focus()`);
                for (const k of ['ArrowDown', 'ArrowDown', 'Enter']) { await key(p, k, k); await p.evaluate('new Promise((r) => setTimeout(r, 120))'); }
                assert.strictEqual(await p.evaluate(`document.querySelector('#dest-server').value`), 'rtmp://ny.castr.io/static', `${at}: another server, changed by keyboard`);
                // Castr has no logo in the set: its letter, readable on the tile in either theme.
                const ratio = await p.evaluate(`(() => { const t = document.querySelector('input[value=castr]').closest('label'); const c = (s) => (String(s).match(/[\\d.]+/g) || []).map((v) => String(s).startsWith('color(') ? Number(v) * 255 : Number(v));
                    const lum = (s) => { const a = c(s).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
                    const f = lum(getComputedStyle(t.querySelector('.ore-letter text')).fill), g = lum(getComputedStyle(t).backgroundColor); return (Math.max(f, g) + 0.05) / (Math.min(f, g) + 0.05); })()`);
                assert.ok(ratio >= 3, `${at}: the letter mark is ${ratio.toFixed(2)}:1`);
            }
            await p.close();
        }
        console.log('platform-picker-chrome: 390 and 1280, dark and light: fits, 44 px, search, 18+ closed, keyboard pick');
    } finally { await b.close(); await api.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
