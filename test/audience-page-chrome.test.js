'use strict';
// Who came from where in a real browser (server/ui/audience.js): at 390 and 1280 px, in a dark and a light theme, the
// page fits without sideways scroll, every band is as wide as its row, its links and the table's fold are 44 px
// targets, the fold opens from the keyboard, and the words and the week's cells take the theme's colours.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken, manualClock, OWNER } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('audience-page-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const MIN = 60_000;
const NOW = Date.UTC(2027, 0, 4, 12);
(async () => {
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' }, clock: manualClock(NOW) });
    const { rt } = api;
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'My stream' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    // Six streams of 90 minutes on three places (one that never says its viewers), so every part of the page draws.
    for (let k = 1; k <= 6; k++) {
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
        const start = NOW - k * 24 * 3600_000 - 3 * 3600_000;
        await rt.db.exec("UPDATE ingest_sessions SET state = 'ended', live_at = $2, ended_at = $3 WHERE id = $1", [a.session.id, start, start + 90 * MIN]);
        for (let i = 0; i < 90; i++) {
            for (const [place, v] of [['twitch', i % 17 === 5 ? null : 10 + ((i * k) % 9)], ['openvibe', 3 + (i % 4)], ['youtube', null]]) {
                await rt.db.exec('INSERT INTO audience_minutes (session_id, place, minute, viewers, why, lines, people) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                    [a.session.id, place, start + i * MIN, v, v == null ? 'no_credentials' : null, i % 3, i % 5 ? 0 : 1]);
            }
        }
        await rt.db.exec('INSERT INTO audience_sessions (session_id, stream_id, title, category, told_at) VALUES ($1, $2, $3, $4, 1)',
            [a.session.id, definition.id, k % 2 ? 'A long title for a chess night with friends from everywhere' : 'Art', k % 3 ? 'Chess' : null]);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-audience-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            await p.goto(api.base + '/');
            await p.evaluate(`document.cookie = 'ov_token=${userToken({ subjectId: OWNER })}; path=/'`);
            for (const theme of ['abyss', 'gruvbox-light']) {
                const at = `${width} ${theme}`;
                await p.goto(`${api.base}/streams/${definition.id}/audience?tz=Europe/Berlin&ov-try=${theme}`);
                assert.strictEqual(await p.evaluate(`new Promise((r) => { const s = Date.now(); const tick = () => document.documentElement.getAttribute('data-ov-trying') === '${theme}' ? r(true) : Date.now() - s > 8000 ? r(false) : setTimeout(tick, 50); tick(); })`), true, `${at}: theme applied`);
                const got = JSON.parse(await p.evaluate(`JSON.stringify({
                    over: document.documentElement.scrollWidth - innerWidth,
                    bands: [...document.querySelectorAll('.ore-au-plot svg')].map((s) => Math.round(s.getBoundingClientRect().width)),
                    row: Math.round(document.querySelector('.ore-au-bands').getBoundingClientRect().width),
                    small: [...document.querySelectorAll('.ore-au-streams a, .ore-au-more summary')].filter((e) => e.checkVisibility() && e.getBoundingClientRect().height < 44).map((e) => e.textContent.trim().slice(0, 30)),
                    lines: document.querySelectorAll('.ore-au-lines li').length,
                    cells: document.querySelectorAll('.ore-au-cell').length,
                    lit: [...document.querySelectorAll('.ore-au-cell')].filter((c) => getComputedStyle(c).backgroundColor !== 'rgba(0, 0, 0, 0)').length,
                    text: getComputedStyle(document.querySelector('.ore-au-lines')).color,
                    bg: getComputedStyle(document.body).backgroundColor,
                    titles: [...document.querySelectorAll('caption')].map((c) => c.textContent),
                })`));
                assert.ok(got.over <= 0, `${at}: no sideways scroll (${got.over} px over)`);
                assert.strictEqual(got.bands.length, 3, `${at}: a band per place`);
                assert.ok(got.bands.every((x) => x > got.row / 2), `${at}: each band takes its row (${got.bands} of ${got.row})`);
                assert.deepStrictEqual(got.small, [], `${at}: every target is 44 px`);
                assert.strictEqual(got.lines, 3, `${at}: a line per place`);
                assert.strictEqual(got.cells, 7 * 24, `${at}: the week by hour`);
                assert.ok(got.lit > 0 && got.lit < 7 * 24, `${at}: the hours streamed are lit, the others not (${got.lit})`);
                assert.notStrictEqual(got.text, got.bg, `${at}: words in the theme's colour`);
                assert.ok(got.titles.includes('By title') && got.titles.includes('By category') && got.titles.includes('The busiest hours'), `${at}: ${got.titles}`);

                // The picture as a table opens from the keyboard.
                await p.evaluate(`document.querySelector('.ore-au-more summary').focus()`);
                await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
                await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelector('.ore-au-more').open`), true, `${at}: Enter opens the table`), { timeout: 4000 });
                assert.ok((await p.evaluate('document.documentElement.scrollWidth - innerWidth')) <= 0, `${at}: opened, still no sideways scroll`);
            }
            await p.close();
        }
        console.log('audience-page-chrome: 390 and 1280, dark and light: fits, bands, 44 px, keyboard table, theme colours');
    } finally { await b.close(); await api.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
