'use strict';
// The home's diagram says, in text, how many places you would be live on, and the number and its plural follow the
// switches (#2504, 12-22): it used to be only a CSS counter, so readers, screen readers and the live region got
// "Live on places at once". Checked in Chrome at 390 and 1280 px, dark and light, with reduced motion, with
// JavaScript on and off: what is drawn and what the accessibility tree reads must both say the true count,
// 4 → 3 → 1 ("place") → 0 → 8. Without JavaScript the server's starting words must not linger in either.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('hero-count-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const NAMES = ['Twitch', 'YouTube', 'Kick', 'X', 'Facebook', 'TikTok', 'LinkedIn', 'OpenVibe'];
const words = (n) => `Live on ${n} ${n === 1 ? 'place' : 'places'} at once`;
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

/** Runs an expression in the page through DevTools (it works with the page's own scripts off, too). */
async function run(p, expression) {
    const r = await p.send('Runtime.evaluate', { expression, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + ((r.exceptionDetails.exception || {}).description || ''));
    return r.result.value;
}

/** Sets a platform's switch the way a person does, by clicking its label; returns the box's new state. */
const toggle = (p, name) => run(p, `(() => { const l = [...document.querySelectorAll('.ore-dest label')].find((x) => x.querySelector('.ore-dest-name').textContent === ${JSON.stringify(name)}); l.click(); return l.querySelector('input').checked; })()`);
const setTo = async (p, name, on) => { if (await run(p, `[...document.querySelectorAll('.ore-dest label')].find((x) => x.querySelector('.ore-dest-name').textContent === ${JSON.stringify(name)}).querySelector('input').checked`) !== on) assert.strictEqual(await toggle(p, name), on); };

/** The caption as the accessibility tree reads it (CSS generated text included, display:none text left out). */
async function spoken(p) {
    const { root } = await p.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await p.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.ore-total' });
    const { node } = await p.send('DOM.describeNode', { nodeId });
    const { nodes } = await p.send('Accessibility.getFullAXTree', {});
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const start = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId);
    assert.ok(start, 'the caption is in the accessibility tree');
    const out = [];
    const walk = (n) => {
        if (!n) return;
        if (!n.ignored && n.role && n.role.value === 'StaticText' && n.name) out.push(n.name.value);
        for (const id of n.childIds || []) walk(byId.get(id));
    };
    walk(start);
    return norm(out.join(''));
}

/** What the caption draws: its rendered text with JavaScript; without it, the counter's pseudo-elements stand in. */
const drawn = (p) => run(p, `JSON.stringify((() => {
    const q = (s) => document.querySelector(s), cs = (e, pe) => getComputedStyle(e, pe);
    const v = [...document.querySelectorAll('.ore-total .ore-v')].map((e) => ({ display: cs(e).display, w: e.getBoundingClientRect().width }));
    const r = q('.ore-n').getBoundingClientRect();
    return { text: q('.ore-total').innerText.replace(/\\s+/g, ' ').trim(), v, n: cs(q('.ore-n'), '::before').content, pl: cs(q('.ore-places'), '::before').content,
        w: r.width, h: r.height, sw: document.documentElement.scrollWidth, vw: innerWidth, live: q('.ore-total').getAttribute('aria-live'), marked: q('.ore-flow').hasAttribute('data-count') };
})())`).then(JSON.parse);

async function expectCount(p, n, js, at) {
    // The accessibility tree reads the layout, generated text included: this is both what a screen reader says and
    // what is drawn.
    assert.strictEqual(await spoken(p), words(n), `${at}: the accessible caption`);
    const d = await drawn(p);
    assert.ok(d.w > 0 && d.h > 0, `${at} ${n}: the number takes space: ${JSON.stringify(d)}`);
    assert.ok(d.sw <= d.vw, `${at} ${n}: no sideways scroll: ${JSON.stringify(d)}`);
    assert.strictEqual(d.live, 'polite', `${at}: the caption is a live region`);
    if (js) {
        assert.ok(d.marked, `${at}: the script marked the diagram`);
        assert.strictEqual(d.text, words(n), `${at}: the drawn caption`);
        assert.strictEqual(d.n, 'none', `${at}: no counter drawn beside the text`);
        assert.strictEqual(d.pl, 'none', `${at}: no plural drawn beside the text`);
    } else {
        assert.ok(!d.marked, `${at}: no script, no mark`);
        for (const v of d.v) assert.ok(v.display === 'none' && v.w === 0, `${at} ${n}: the server's starting words are not drawn: ${JSON.stringify(d.v)}`);
        assert.strictEqual(d.n, 'counter(ore-on)', `${at}: the counter draws the number`);
        assert.strictEqual(d.pl, 'counter(ore-on, ore-places)', `${at}: the counter draws place/places`);
    }
}

(async () => {
    const t = await bootApi();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-count-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const js of [true, false]) {
            for (const width of [390, 1280]) {
                for (const scheme of ['dark', 'light']) {
                    const p = await h.openPage(b, await b.newContext(), { width, height: 900, js });
                    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: scheme }] });
                    await p.send('Accessibility.enable');
                    await p.goto(`${t.base}/`);
                    const at = `${js ? 'js' : 'no-js'} ${width} ${scheme}`;
                    await expectCount(p, 4, js, at);
                    assert.strictEqual(await toggle(p, 'Twitch'), false);
                    await expectCount(p, 3, js, at);
                    assert.strictEqual(await toggle(p, 'LinkedIn'), true);
                    await expectCount(p, 4, js, at);
                    for (const name of ['YouTube', 'Kick', 'LinkedIn']) await setTo(p, name, false);
                    await expectCount(p, 1, js, at);
                    await setTo(p, 'OpenVibe', false);
                    await expectCount(p, 0, js, at);
                    for (const name of NAMES) await setTo(p, name, true);
                    await expectCount(p, 8, js, at);
                    await p.close();
                }
            }
        }

        // Back restores the switches the person left (the bfcache or form restore): the caption follows them.
        const p = await h.openPage(b, await b.newContext(), { width: 390, height: 900 });
        await p.send('Accessibility.enable');
        await p.goto(`${t.base}/`);
        for (const name of ['Twitch', 'YouTube', 'Kick']) await setTo(p, name, false);
        await expectCount(p, 1, true, 'before leaving');
        await p.goto(`${t.base}/streams`);
        await p.send('Page.navigateToHistoryEntry', { entryId: (await p.send('Page.getNavigationHistory')).entries.find((e) => new URL(e.url).pathname === '/').id });
        await p.settle();
        const restored = await run(p, `[...document.querySelectorAll('.ore-dest-in')].filter((i) => i.checked).length`);
        await expectCount(p, restored, true, 'after Back');
        await p.close();
        console.log('hero-count-chrome: the drawn and accessible count is true at 390 and 1280, dark and light, with and without JavaScript');
    } finally { await b.close(); await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
