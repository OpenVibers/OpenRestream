'use strict';
// The stream page's Sources card in a real browser (server/ui/sources.js): at 390 and 1280 px, in a dark and a light
// theme, the page fits without sideways scroll (a long address wraps), every button, field and box is a 44 px target
// (the Kind menu is the shared forms' own control, the native select kept hidden beside it),
// and the words, the error and the fields take the theme's colours.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken, OWNER } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('sources-card-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
(async () => {
    const api = await bootApi({ env: { OPENRE_SOURCES: 'on' } });
    api.config.sources.egress.lookup = (host, opts, cb) => cb(null, [{ address: '93.184.215.14', family: 4 }]);
    const { rt } = api;
    const { definition: d } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden' });
    const long = await rt.store.sources.add(d, { kind: 'rtsp', name: 'The camera over the garden gate', url: `rtsp://cameras.example.com:8554/${'a-very-long-path-segment/'.repeat(6)}stream` });
    await rt.store.sources.want(long.id, true);
    await rt.store.sources.failed(long.id, 'The camera answered with a move to another address, and OpenRestream does not follow it.');
    await rt.store.sources.add(d, { kind: 'srt', url: 'srt://srt.example.com:9000?passphrase=averysecretphrase', auto: 'when_nobody_is_live' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-sources-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            await p.goto(api.base + '/');
            await p.evaluate(`document.cookie = 'ov_token=${userToken({ subjectId: OWNER })}; path=/'`);
            for (const theme of ['abyss', 'gruvbox-light']) {
                const at = `${width} ${theme}`;
                await p.goto(`${api.base}/streams/${d.id}?ov-try=${theme}#sources`);
                assert.strictEqual(await p.evaluate(`new Promise((r) => { const s = Date.now(); const tick = () => document.documentElement.getAttribute('data-ov-trying') === '${theme}' ? r(true) : Date.now() - s > 8000 ? r(false) : setTimeout(tick, 50); tick(); })`), true, `${at}: theme applied`);
                const got = JSON.parse(await p.evaluate(`JSON.stringify((() => {
                    const card = document.querySelector('.ore-sources');
                    const targets = [...card.querySelectorAll('button, select:not([aria-hidden=true]), select[aria-hidden=true] + .ov-sel, input[type=text], .ore-option')].filter((e) => e.checkVisibility());
                    const err = card.querySelector('.ore-source-error');
                    return {
                        over: document.documentElement.scrollWidth - innerWidth,
                        wide: [...card.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > card.getBoundingClientRect().right + 1).map((e) => e.className || e.tagName).slice(0, 5),
                        small: targets.filter((e) => e.getBoundingClientRect().height < 44).map((e) => (e.textContent || e.name || e.tagName).trim().slice(0, 30)),
                        targets: targets.length,
                        sources: card.querySelectorAll('.ore-source').length,
                        text: getComputedStyle(card).color,
                        bg: getComputedStyle(document.body).backgroundColor,
                        field: getComputedStyle(card.querySelector('#source-url')).backgroundColor,
                        fieldText: getComputedStyle(card.querySelector('#source-url')).color,
                        errLine: getComputedStyle(err).borderLeftColor,
                        errText: err.textContent,
                    };
                })())`));
                assert.ok(got.over <= 0, `${at}: no sideways scroll (${got.over} px over)`);
                assert.deepStrictEqual(got.wide, [], `${at}: nothing reaches past the card`);
                assert.deepStrictEqual(got.small, [], `${at}: every target is 44 px`);
                assert.ok(got.targets >= 10, `${at}: the card's buttons and fields (${got.targets})`);
                assert.strictEqual(got.sources, 2, `${at}: both sources`);
                assert.notStrictEqual(got.text, got.bg, `${at}: words in the theme's colour`);
                assert.notStrictEqual(got.field, got.fieldText, `${at}: a field's words on its own colour`);
                assert.notStrictEqual(got.errLine, 'rgba(0, 0, 0, 0)', `${at}: the error is marked`);
                assert.match(got.errText, /does not follow it/);
            }
            await p.close();
        }
        console.log('sources-card-chrome: 390 and 1280, dark and light: fits, 44 px, theme colours, the error marked');
    } finally { await b.close(); await api.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
