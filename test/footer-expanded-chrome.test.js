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
            const links = [...(expander ? expander.querySelectorAll('a') : [])].map((a) => { const r = a.getBoundingClientRect(); return { text: a.textContent.trim().slice(0, 40), right: r.right }; });
            const worst = links.sort((a, b) => b.right - a.right).slice(0, 3);
            return JSON.stringify({ doc: doc.scrollWidth, client: doc.clientWidth, count: links.length, maxRight: worst[0] ? worst[0].right : 0, worst });
        })()`));
        assert.ok(got.count >= 4, `the opened footer exposes its real links (${got.count})`);
        assert.strictEqual(got.doc, got.client, 'the page does not overflow horizontally');
        assert.ok(got.maxRight <= got.client + 0.5, `footer links stay inside the page (${got.maxRight} > ${got.client}: ${JSON.stringify(got.worst)})`);
        await p.close();
        console.log('footer-expanded-chrome: ok maxRight=' + got.maxRight.toFixed(1) + ' client=' + got.client);
    } finally { await browser.close(); await api.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
