'use strict';
// The front page's real pictures and search head (plan 203: "real screenshots and images; better SEO"). The page shows a
// drawing of the real Sessions page, a phone one at a phone's width and a desktop one on a wide screen, and a shared
// link previews the page's own top (its diagram with the platform marks) instead of the network's generic card. Each
// file is served at a content-addressed URL, is the size the page says, and a crawler finds the title, the picture and
// its words in the head and the JSON-LD. Then in Chrome at 390 and 1280 px, on a dark and a light theme: the right
// drawing loads, keeps its shape, and nothing scrolls sideways.
const assert = require('assert'), fs = require('fs');
const h = require('openvibe-shared/browser-harness');
const { bootApi, request, suite } = require('./helpers');

const t = suite('home-pictures');

/** The pixel size written in a JPEG (its SOF marker) or a WebP (VP8, VP8L or VP8X header). */
function dimensions(buf) {
    if (buf[0] === 0xff && buf[1] === 0xd8) {
        for (let i = 2; i < buf.length - 9;) {
            if (buf[i] !== 0xff) { i++; continue; }
            const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
            if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: 'jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
            i += 2 + len;
        }
        return null;
    }
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') return { type: 'webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { type: 'webp', width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
    if (chunk === 'VP8X') return { type: 'webp', width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    return null;
}
const meta = (html, attr, name) => { const m = new RegExp(`<meta ${attr}="${name.replace(/[.:]/g, '\\$&')}" content="([^"]*)">`).exec(html); return m ? m[1] : null; };

// First, before any picture is read and kept: a picture that cannot be read is not a broken page or a dead link.
t('a picture that cannot be read leaves the front page whole: no figure, the network card, and a 404 for the file', async () => {
    const DIR = require('path').join(__dirname, '..', 'server', 'ui', 'pictures') + require('path').sep;
    const real = fs.readFileSync;
    fs.readFileSync = function (p, ...rest) {
        if (String(p).startsWith(DIR)) { const e = new Error(`EIO: i/o error, read '${p}'`); e.code = 'EIO'; throw e; }
        return real.call(this, p, ...rest);
    };
    const api = await bootApi({});
    try {
        const r = await request(api.base, 'GET', '/');
        assert.strictEqual(r.status, 200, 'the front page still answers');
        assert.ok(!r.text.includes('class="sc-sec ore-shot"') && !r.text.includes('/pictures/'), 'no figure pointing at a file that is not there');
        assert.match(meta(r.text, 'property', 'og:image'), /\/shared\/social\/openre\.jpg\?v=[0-9a-f]{12}$/, 'the network card is shared instead');
        assert.strictEqual(meta(r.text, 'property', 'og:image:width'), null);
        const app = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).find((x) => x['@type'] === 'WebApplication');
        assert.ok(!app.image && Array.isArray(app.screenshot) && app.screenshot.length === 0, 'the JSON-LD names no missing picture');
        const res = await fetch(`${api.base}/pictures/share.jpg`, { headers: { Accept: 'application/json' } });
        assert.strictEqual(res.status, 404);
    } finally { fs.readFileSync = real; await api.close(); }
    // Once the file reads again, it is served: a failed read is not remembered.
    const api2 = await bootApi({});
    try {
        assert.strictEqual((await fetch(`${api2.base}/pictures/share.jpg`)).status, 200);
    } finally { await api2.close(); }
});

t('the front page names what it does, shares its own picture with its words and size, and lists its pictures as JSON-LD', async () => {
    const api = await bootApi({});
    try {
        const r = await request(api.base, 'GET', '/');
        assert.strictEqual(r.status, 200);
        const title = /<title>([^<]*)<\/title>/.exec(r.text)[1];
        assert.strictEqual(title, 'Free restreaming to Twitch, YouTube and Kick · OpenRe.Stream');
        assert.ok(title.length <= 60, `the title fits a search result (${title.length})`);
        assert.strictEqual(meta(r.text, 'property', 'og:title'), title);
        const image = meta(r.text, 'property', 'og:image');
        assert.match(image, /^https?:\/\/[^/]+\/pictures\/share\.jpg\?v=[0-9a-f]{12}$/, 'the page shares its own picture, not the network card');
        assert.strictEqual(meta(r.text, 'name', 'twitter:image'), image);
        assert.strictEqual(meta(r.text, 'name', 'twitter:card'), 'summary_large_image');
        const alt = meta(r.text, 'property', 'og:image:alt');
        assert.ok(alt && /Twitch, YouTube, Kick/.test(alt), `the picture has words: ${alt}`);
        assert.strictEqual(meta(r.text, 'name', 'twitter:image:alt'), alt);
        assert.strictEqual(meta(r.text, 'property', 'og:image:width'), '1200');
        assert.strictEqual(meta(r.text, 'property', 'og:image:height'), '630');
        const shared = await fetch(api.base + new URL(image).pathname + new URL(image).search);
        assert.strictEqual(shared.status, 200);
        assert.match(shared.headers.get('content-type'), /^image\/jpeg/);
        assert.deepStrictEqual(dimensions(Buffer.from(await shared.arrayBuffer())), { type: 'jpeg', width: 1200, height: 630 }, 'the share picture is the size the head says');

        const ld = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
        const app = ld.find((x) => x['@type'] === 'WebApplication');
        assert.strictEqual(app.image, image, 'the app is shown with the same picture');
        assert.strictEqual(app.screenshot.length, 2);
        for (const s of app.screenshot) assert.match(s, /^https?:\/\/[^/]+\/pictures\/session-(1280|390)\.webp\?v=[0-9a-f]{12}$/);

        // The picture on the page: a phone source and a desktop image, each with the size it really has.
        const fig = (/<section class="sc-sec ore-shot"[\s\S]*?<\/section>/.exec(r.text) || [''])[0];
        assert.ok(fig, 'the front page has a picture of the Sessions page');
        assert.match(fig, /<figcaption>An example/, 'the caption says the session is an example');
        const source = /<source media="\(max-width: 640px\)" srcset="([^"]+)" width="(\d+)" height="(\d+)">/.exec(fig);
        const img = /<img src="([^"]+)" width="(\d+)" height="(\d+)" loading="lazy" decoding="async" alt="([^"]+)">/.exec(fig);
        assert.ok(source && img, `a phone source and an image with sizes and words: ${fig}`);
        assert.ok(app.screenshot.some((s) => s.endsWith(source[1])) && app.screenshot.some((s) => s.endsWith(img[1])), 'the JSON-LD names the same files');
        for (const [, src, w, hgt] of [source, img]) {
            const res = await fetch(api.base + src);
            assert.strictEqual(res.status, 200, src);
            assert.match(res.headers.get('content-type'), /^image\/webp/);
            assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=31536000, immutable', 'a hashed picture is kept a year');
            assert.deepStrictEqual(dimensions(Buffer.from(await res.arrayBuffer())), { type: 'webp', width: +w, height: +hgt }, `${src} is ${w}×${hgt}`);
        }
        // An old or made-up hash is not kept for a year; a name that is not a picture is not served.
        const stale = await fetch(`${api.base}/pictures/session-390.webp?v=000000000000`);
        assert.strictEqual(stale.status, 200);
        assert.notStrictEqual(stale.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        for (const bad of ['/pictures/nope.webp', '/pictures/..%2Fpictures.js', '/pictures/%2e%2e%2f%2e%2e%2fapp.js']) {
            const res = await fetch(api.base + bad, { headers: { Accept: 'application/json' } });
            assert.strictEqual(res.status, 404, bad);
        }
    } finally { await api.close(); }
});

t('the other public pages keep the network card, and a signed-out page never carries the front page picture by mistake', async () => {
    const api = await bootApi({});
    try {
        const r = await request(api.base, 'GET', '/updates');
        assert.strictEqual(r.status, 200);
        assert.match(meta(r.text, 'property', 'og:image'), /\/shared\/social\/openre\.jpg\?v=[0-9a-f]{12}$/);
        assert.strictEqual(meta(r.text, 'property', 'og:image:width'), null);
        assert.strictEqual(meta(r.text, 'name', 'twitter:image:alt'), null);
    } finally { await api.close(); }
});

t('in Chrome at 390 and 1280 px, dark and light: the right drawing loads at its own shape, with no sideways scroll', async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('  (skipped: no Chrome; set CHROME_BIN)'); return; }
    const api = await bootApi({});
    const b = await h.launch({ tmpDir: api.dir });
    try {
        for (const width of [390, 1280]) {
            for (const [theme, mode] of [['abyss', 'dark'], ['gruvbox-light', 'light']]) {
                const at = `${width} ${theme}`;
                const p = await h.openPage(b, await b.newContext(), { width, height: 900, block: ['*://openvibe.network/*'] });
                await p.goto(`${api.base}/?ov-try=${theme}`);
                assert.strictEqual(await p.evaluate(`new Promise((resolve) => { const end = Date.now() + 5000; const tick = () => {
                    if (document.documentElement.getAttribute('data-ov-trying') === '${theme}') return resolve(true);
                    if (Date.now() > end) return resolve(false); setTimeout(tick, 50); }; tick(); })`), true, `${at}: theme applied`);
                const m = JSON.parse(await p.evaluate(`(async () => {
                    const img = document.querySelector('.ore-shot img'); if (!img) return JSON.stringify({ missing: true });
                    img.scrollIntoView(); await new Promise((r) => (img.complete ? r() : img.addEventListener('load', r, { once: true })));
                    const box = img.getBoundingClientRect(), cap = document.querySelector('.ore-shot figcaption').getBoundingClientRect();
                    return JSON.stringify({ mode: document.documentElement.getAttribute('data-theme-mode'), src: img.currentSrc, nw: img.naturalWidth, nh: img.naturalHeight,
                        w: box.width, h: box.height, l: box.left, r: box.right, capR: cap.right, sw: document.documentElement.scrollWidth, vw: innerWidth });
                })()`));
                assert.ok(!m.missing, `${at}: the picture is on the page`);
                assert.strictEqual(m.mode, mode, `${at}: a ${mode} theme`);
                assert.match(m.src, width < 641 ? /\/pictures\/session-390\.webp\?v=/ : /\/pictures\/session-1280\.webp\?v=/, `${at}: the ${width < 641 ? 'phone' : 'desktop'} drawing`);
                assert.ok(m.nw > 0 && m.nh > 0, `${at}: the picture loaded`);
                assert.ok(Math.abs(m.w / m.h - m.nw / m.nh) < 0.01, `${at}: the picture keeps its shape (${m.w}×${m.h} for ${m.nw}×${m.nh})`);
                assert.ok(m.l >= 0 && m.r <= m.vw && m.capR <= m.vw, `${at}: the picture and caption fit the window: ${JSON.stringify(m)}`);
                if (width < 641) assert.ok(m.w <= 300.5, `${at}: the phone drawing is a phone's size on the page (${m.w})`);
                else assert.ok(m.w >= 900, `${at}: the desktop drawing fills the column (${m.w})`);
                assert.ok(m.sw <= m.vw, `${at}: no sideways scroll (${m.sw} > ${m.vw})`);
                await p.close();
            }
        }
    } finally { await b.close(); await api.close(); fs.rmSync(api.dir, { recursive: true, force: true }); }
});

t.run();
