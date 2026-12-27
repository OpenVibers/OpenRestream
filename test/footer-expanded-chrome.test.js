'use strict';
// UI note #2428: the expanded compact footer clipped tools links past the document edge at 1488 px.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (!h.findChrome()) throw new Error('Chrome is required for footer-expanded-chrome');
(async () => {
    const api = await bootApi();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-footer-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1488, height: 900 });
        await p.goto(api.base + '/go-live');
        const opened = await p.evaluate(`(() => { const x = document.querySelector('#ov-footer .ovf-expand'); if (!x) return false; x.open = true; x.dispatchEvent(new Event('toggle', { bubbles: true })); x.scrollIntoView({ block: 'center' }); return true; })()`);
        assert.strictEqual(opened, true, 'the compact footer has its More from OpenVibe expander');
        await p.evaluate('new Promise((r) => setTimeout(r, 300))');
        const got = JSON.parse(await p.evaluate(`(() => {
            const doc = document.documentElement;
            const expander = document.querySelector('#ov-footer .ovf-expand[open]');
            const links = [...(expander ? expander.querySelectorAll('a') : [])].map((a) => { const r = a.getBoundingClientRect(); return { text: a.textContent.trim(), left: r.left, right: r.right, width: r.width, height: r.height }; });
            // openvibe-shared 4.545.0 (#1226): the network's header carries All places and For AI agents; Free tools and
            // For developers are group headings with their sites under them, the right-hand column the note was about.
            const headings = [...(expander ? expander.querySelectorAll('h2') : [])].map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent.trim(), left: r.left, right: r.right, width: r.width, height: r.height }; });
            const tools = ['All places', 'For AI agents'].map((name) => links.find((x) => x.text === name)).filter(Boolean)
                .concat(['Free tools', 'For developers'].map((name) => headings.find((x) => x.text === name)).filter(Boolean));
            const minLeft = links.reduce((m, x) => Math.min(m, x.left), Infinity);
            const maxRight = links.reduce((m, x) => Math.max(m, x.right), 0);
            return JSON.stringify({ doc: doc.scrollWidth, client: doc.clientWidth, count: links.length, tools, minLeft, maxRight, });
        })()`));
        assert.ok(got.count >= 4, `the opened footer exposes its real links (${got.count})`);
        assert.deepStrictEqual(got.tools.map((x) => x.text), ['All places', 'For AI agents', 'Free tools', 'For developers'], 'the network links and the Tools and developer groups are in the opened footer');
        for (const x of got.tools) {
            assert.ok(x.width > 0 && x.height > 0, `${x.text} has a nonzero box (${x.width}x${x.height})`);
            assert.ok(x.left >= 0, `${x.text} starts inside the left edge`);
            assert.ok(x.right <= got.client + 0.5, `${x.text} ends inside the right edge`);
        }
        assert.strictEqual(got.doc, got.client, 'the page does not overflow horizontally');
        assert.ok(got.minLeft >= 0, `footer links start inside the page (${got.minLeft})`);
        assert.ok(got.maxRight <= got.client + 0.5, `footer links stay inside the page (${got.maxRight} > ${got.client})`);
        await p.close();
        console.log('footer-expanded-chrome: ok maxRight=' + got.maxRight.toFixed(1) + ' client=' + got.client);
    } finally { await browser.close(); await api.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
