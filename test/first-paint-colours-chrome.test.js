'use strict';
// The first frame has the right colours (12-30): on a slow phone openre.stream painted rgb(13,19,29) with no --accent
// and changed to the season's colours 0.6 s later, when the deferred theme-loader.js arrived. Now the head starts with
// Shared's first paint (theme-season.css, theme-first.js). Checked in Chrome, 4x slower, with theme-loader.js held back
// so only the head can paint: the home, a sign-in return (/auth/callback with an error lands on the home), the sign-in
// page and the 404 page, at 390 and 1280 px, with no theme (dark and light system), a chosen dark and a chosen light theme.
const assert = require('assert'), fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('first-paint-colours-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const season = require('openvibe-shared/theme-season');
const HOLD_MS = 1000;

// Today's look for a visitor with no theme: what the season sheet says (the season's theme, or the default out of season).
const sheet = season.css();
const today = (name) => { const m = new RegExp(`${name}:([^;}]+)`).exec(sheet); assert.ok(m, `the season sheet has ${name}`); return m[1].trim(); };
// The entry theme-loader.js keeps at a visit (ov_paint), in theme-first.js's key order.
const KEYS = JSON.parse(/var K = (\[[^\]]+\])/.exec(fs.readFileSync(require.resolve('openvibe-shared/theme-first'), 'utf8'))[1].replace(/'/g, '"'));
function kept(id) {
    const t = BUILTIN_THEMES.find((x) => x.id === id);
    return { theme: t, entry: { k: KEYS.map((k) => t.variables[k] || ''), a: { 'data-theme': t.id, 'data-theme-mode': t.mode }, f: 1 } };
}
const CASES = [
    { name: 'no theme, dark system', scheme: 'dark', accent: today('--accent'), bg: today('--bg-primary') },
    { name: 'no theme, light system', scheme: 'light', accent: today('--accent'), bg: today('--bg-primary') },
    ...['forest', 'snow'].map((id) => { const k = kept(id); return { name: `chosen ${id} (${k.theme.mode})`, scheme: k.theme.mode, entry: k.entry, accent: k.theme.variables['--accent'], bg: k.theme.variables['--bg-primary'] }; }),
];
const PAGES = ['/', '/auth/callback?error=access_denied', '/go-live', '/no-such-page'];

// What the first frame holds, read in the first animation frame; and every style written on <html> after it.
const PROBE = '<script>requestAnimationFrame(function(){var d=document.documentElement;window.__first={accent:getComputedStyle(d).getPropertyValue("--accent").trim(),bg:getComputedStyle(document.body).backgroundColor};window.__writes=0;new MutationObserver(function(r){window.__writes+=r.length}).observe(d,{attributes:true,attributeFilter:["style"]});});</script>';

/** The app behind a proxy that holds theme-loader.js back and puts the probe first in <body>. */
function proxy(base) {
    const target = new URL(base);
    return http.createServer((req, res) => {
        const headers = { ...req.headers, host: target.host, 'accept-encoding': 'identity' };
        const go = () => {
            const up = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers }, (r) => {
                const html = /text\/html/.test(r.headers['content-type'] || '');
                if (!html) { res.writeHead(r.statusCode, r.headers); return r.pipe(res); }
                const chunks = [];
                r.on('data', (c) => chunks.push(c));
                r.on('end', () => {
                    const body = Buffer.from(Buffer.concat(chunks).toString('utf8').replace(/<body([^>]*)>/, (m) => m + PROBE));
                    const out = { ...r.headers, 'content-length': body.length };
                    res.writeHead(r.statusCode, out); res.end(body);
                });
            });
            up.on('error', () => { res.writeHead(502); res.end(); });
            req.pipe(up);
        };
        if (req.url.startsWith('/shared/theme-loader.js')) setTimeout(go, HOLD_MS); else go();
    });
}

/** A colour as Chrome computes it (rgb(…)). */
const rgb = (p, c) => p.evaluate(`(() => { const e = document.createElement('i'); e.style.color = ${JSON.stringify(c)}; document.body.append(e); const v = getComputedStyle(e).color; e.remove(); return v; })()`);

(async () => {
    const t = await bootApi();
    const px = proxy(t.base);
    await new Promise((r) => px.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${px.address().port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-first-paint-'));
    const b = await h.launch({ tmpDir: dir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    let n = 0;
    try {
        for (const width of [390, 1280]) {
            for (const c of CASES) {
                // Every page once (390, no theme); the home in every case at both widths.
                for (const page of width === 390 && c === CASES[0] ? PAGES : PAGES.slice(0, 1)) {
                    const at = `${page} at ${width}, ${c.name}`;
                    const p = await h.openPage(b, await b.newContext(), { width, height: 844 });
                    await p.send('Emulation.setCPUThrottlingRate', { rate: 4 });
                    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: c.scheme }] });
                    if (c.entry) await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_paint', ${JSON.stringify(JSON.stringify(c.entry))});` });
                    const started = Date.now();
                    await p.goto(base + page, { maxMs: 20000 });
                    const first = await p.evaluate('window.__first');
                    assert.ok(first, `${at}: the probe ran`);
                    assert.ok(Date.now() - started >= HOLD_MS - 100, `${at}: theme-loader.js was held back`);
                    assert.strictEqual(first.accent.toLowerCase(), c.accent.toLowerCase(), `${at}: --accent in the first frame`);
                    assert.strictEqual(first.bg, await rgb(p, c.bg), `${at}: the background in the first frame`);
                    if (!c.entry) {
                        // With nothing chosen, theme-loader.js finds today's colours already in force and writes none.
                        await new Promise((r) => setTimeout(r, 500));
                        assert.strictEqual(await p.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase()`), c.accent.toLowerCase(), `${at}: the same accent after theme-loader.js`);
                        assert.strictEqual(await p.evaluate(`document.documentElement.style.getPropertyValue('--accent')`), '', `${at}: no accent written on <html> after the first frame`);
                    }
                    assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${at}: no sideways scroll`);
                    await p.close();
                    n++;
                }
            }
        }
        console.log(`first-paint-colours-chrome: ${n} first frames in today's or the chosen theme's colours (390 and 1280, no theme in dark and light, Forest, Snow), theme-loader.js held back ${HOLD_MS} ms at 4x`);
    } finally {
        await b.close(); px.closeAllConnections(); await new Promise((r) => px.close(r)); await t.close(); fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
