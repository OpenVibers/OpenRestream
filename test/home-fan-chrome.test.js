'use strict';
// The home's diagram joins OpenRe.Stream to every platform with one fan (plan 203, the owner 12-16: "coherent
// connecting shapes ... keeping explicit static/reduced-motion readability"). Each row's wire used to float on its own,
// with nothing between the hub and the list. Checked in Chrome at 390 and 1280 px, on a dark and a light theme, with
// reduced motion: a line leaves the hub and meets a rail; the rail runs from the first row to the last; every row's
// wire starts at the rail; nothing of the fan moves; it reads at 3:1 on the diagram while a switch is on, and the
// switched-on wires still draw their (now still) dashes. No sideways scroll.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-fan-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const NEAR = 1.6;   // px: the rail's ends and joins may land on half pixels

/** Parses a computed colour (rgb(), rgba() or color(srgb …)) into 0–1 channels and alpha. */
function parse(c) {
    let m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(c);
    if (m) return { r: m[1] / 255, g: m[2] / 255, b: m[3] / 255, a: m[4] == null ? 1 : +m[4] };
    m = /^color\(srgb ([-\d.e]+) ([-\d.e]+) ([-\d.e]+)(?: \/ ([\d.]+))?\)$/.exec(c);
    if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] };
    throw new Error(`unparsed colour ${c}`);
}
const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
const lum = (c) => { const f = (v) => { v = Math.min(1, Math.max(0, v)); return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

/** Everything the check needs from the page, in one read. */
const measure = (p) => p.evaluate(`JSON.stringify((() => {
    const q = (s) => document.querySelector(s), cs = getComputedStyle, box = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height }; };
    const flow = q('.ore-flow'), hub = q('.ore-hub'), fan = q('.ore-fan');
    if (!flow || !hub || !fan) return { missing: { flow: !!flow, hub: !!hub, fan: !!fan } };
    const f = cs(fan), a = cs(hub, '::after');
    const probe = document.createElement('i'); flow.appendChild(probe);
    probe.style.color = 'color-mix(in srgb, var(--accent,#3b82f6) 14%, transparent)'; const glow = cs(probe).color; probe.remove();
    return {
        mode: document.documentElement.getAttribute('data-theme-mode'), sw: document.documentElement.scrollWidth, vw: innerWidth,
        panel: cs(flow).backgroundColor, glow, hub: box(hub), hubBorder: hub.clientLeft,
        fan: { ...box(fan), display: f.display, anim: f.animationName, bl: parseFloat(f.borderLeftWidth), br: parseFloat(f.borderRightWidth), bt: parseFloat(f.borderTopWidth),
            cl: f.borderLeftColor, cr: f.borderRightColor, ct: f.borderTopColor, opacity: f.opacity, visibility: f.visibility },
        stub: { content: a.content, display: a.display, left: parseFloat(a.left), w: parseFloat(a.width), h: parseFloat(a.height), mt: parseFloat(a.marginTop), bg: a.backgroundColor, anim: a.animationName },
        rows: [...document.querySelectorAll('.ore-dest')].map((li) => {
            const w = li.querySelector('.ore-wire'), d = cs(w, '::before');
            return { name: li.querySelector('.ore-dest-name').textContent, on: li.querySelector('input').checked, row: box(li), wire: box(w), dashes: d.content !== 'none' ? d.backgroundImage : null, anim: d.animationName };
        }),
        trunk: cs(q('.ore-trunk'), '::before').animationName,
    };
})())`).then(JSON.parse);

function check(m, wide, at) {
    assert.ok(!m.missing, `${at}: the diagram has its hub and its fan: ${JSON.stringify(m.missing)}`);
    const { fan, hub, rows } = m;
    assert.ok(m.sw <= m.vw, `${at}: no sideways scroll (${m.sw} > ${m.vw})`);
    assert.strictEqual(fan.display, 'block', `${at}: the fan is drawn`);
    assert.ok(fan.visibility === 'visible' && +fan.opacity === 1, `${at}: the fan is not hidden`);
    assert.ok(fan.w > 0 && fan.h > 0, `${at}: the fan has a size: ${JSON.stringify(fan)}`);
    assert.strictEqual(rows.length, 8, `${at}: eight platform rows`);
    const cy = (r) => (r.t + r.b) / 2;
    const first = rows[0].row, last = rows[rows.length - 1].row, hubY = cy(hub);
    let rail, railColour, joins;
    if (wide) {
        // The rail is the fan's right border at the list's left edge; the hub's stub runs from its right side to it.
        assert.ok(fan.br >= 2.5 && fan.bl === 0 && fan.bt === 0, `${at}: a rail on the right, nothing else: ${JSON.stringify(fan)}`);
        rail = { l: fan.r - fan.br, r: fan.r, t: fan.t, b: fan.b };
        railColour = fan.cr;
        assert.ok(Math.abs(fan.l - hub.r) <= NEAR, `${at}: the fan starts at the hub's right side (${fan.l} vs ${hub.r})`);
        assert.ok(Math.abs(rail.t - (cy(first) - 1.5)) <= NEAR && Math.abs(rail.b - (cy(last) + 1.5)) <= NEAR, `${at}: the rail runs from the first row to the last: ${JSON.stringify(rail)} rows ${cy(first)}..${cy(last)}`);
        const s = m.stub;
        assert.ok(s.content !== 'none' && s.display === 'block' && s.h >= 2.5, `${at}: the hub has a stub: ${JSON.stringify(s)}`);
        const x0 = hub.l + m.hubBorder + s.left, x1 = x0 + s.w, y = hub.t + m.hubBorder + (hub.h - 2 * m.hubBorder) / 2 + s.mt;
        assert.ok(x0 <= hub.r + NEAR && x1 >= rail.l - NEAR && x1 <= rail.r + NEAR, `${at}: the stub runs from the hub to the rail (${x0}..${x1}, rail ${rail.l}..${rail.r})`);
        assert.ok(y >= rail.t && y + s.h <= rail.b, `${at}: the stub meets the rail between its ends (${y}, rail ${rail.t}..${rail.b})`);
        assert.strictEqual(s.bg, railColour, `${at}: the stub and the rail are one colour`);
        assert.strictEqual(s.anim, 'none', `${at}: the stub never moves`);
        joins = rows.map((r) => ({ ...r, gap: r.wire.l - rail.r }));
    } else {
        // The fan leaves the hub's left side, turns the corner and runs down the rows' left edge.
        assert.ok(fan.bl >= 2.5 && fan.bt >= 2.5 && fan.br === 0, `${at}: a top and a left border: ${JSON.stringify(fan)}`);
        assert.strictEqual(fan.cl, fan.ct, `${at}: one colour`);
        rail = { l: fan.l, r: fan.l + fan.bl, t: fan.t, b: fan.b };
        railColour = fan.cl;
        assert.ok(Math.abs(fan.r - hub.l) <= NEAR, `${at}: the line reaches the hub's left side (${fan.r} vs ${hub.l})`);
        assert.ok(Math.abs(fan.t + fan.bt / 2 - hubY) <= NEAR, `${at}: at the hub's middle (${fan.t + fan.bt / 2} vs ${hubY})`);
        assert.ok(Math.abs(rail.b - (cy(last) + 1.5)) <= NEAR, `${at}: the rail ends at the last row (${rail.b} vs ${cy(last)})`);
        assert.strictEqual(m.stub.content === 'none' || m.stub.display === 'none' || m.stub.content === 'normal', true, `${at}: no wide-screen stub on a phone`);
        joins = rows.map((r) => ({ ...r, gap: r.wire.l - rail.l }));
    }
    for (const r of joins) {
        const y = cy(r.wire);
        assert.ok(y >= rail.t && y <= rail.b, `${at} ${r.name}: its wire meets the rail (${y}, rail ${rail.t}..${rail.b})`);
        assert.ok(r.gap >= -NEAR && r.gap <= NEAR, `${at} ${r.name}: its wire starts at the rail (gap ${r.gap})`);
        assert.ok(r.wire.r > rail.r + 6, `${at} ${r.name}: its wire shows past the rail`);
        // Reduced motion stops the dashes; a switched-on wire still draws them and an off one draws none.
        assert.strictEqual(r.anim, 'none', `${at} ${r.name}: the wire's dashes are still`);
        if (r.on) assert.ok(r.dashes && /gradient/.test(r.dashes), `${at} ${r.name}: on, its wire is drawn: ${r.dashes}`);
        else assert.strictEqual(r.dashes, null, `${at} ${r.name}: off, its wire is plain`);
    }
    assert.strictEqual(fan.anim, 'none', `${at}: the fan never moves`);
    assert.strictEqual(m.trunk, 'none', `${at}: reduced motion stops the trunk`);
    return railColour;
}

async function setAll(p, on) {
    await p.evaluate(`(() => { for (const l of document.querySelectorAll('.ore-dest label')) if (l.querySelector('input').checked !== ${on}) l.click(); })()`);
}

(async () => {
    const t = await bootApi();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-fan-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            for (const [theme, mode] of [['abyss', 'dark'], ['gruvbox-light', 'light']]) {
                const at = `${width} ${theme}`;
                const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
                await p.goto(`${t.base}/?ov-try=${theme}`);
                assert.strictEqual(await p.evaluate(`new Promise((resolve) => { const s = Date.now(); const tick = () => {
                    if (document.documentElement.getAttribute('data-ov-trying') === '${theme}') return resolve(true);
                    if (Date.now() - s > 8000) return resolve(document.documentElement.getAttribute('data-ov-trying') || 'none');
                    setTimeout(tick, 50); }; tick(); })`), true, `${at}: theme applied`);
                let m = await measure(p);
                assert.ok(!m.missing, `${at}: the diagram has its hub and its fan: ${JSON.stringify(m.missing)}`);
                assert.strictEqual(m.mode, mode, `${at}: a ${mode} theme`);
                const colour = check(m, width >= 641, at);
                // It reads at 3:1 on the diagram's panel, and on the accent glow behind its left side.
                const panel = parse(m.panel), fan = parse(colour);
                for (const [where, ground] of [['panel', panel], ['glow', over(parse(m.glow), panel)]]) {
                    const r = ratio(over(fan, ground), ground);
                    assert.ok(r >= 3, `${at}: the fan on the ${where} reads at ${r.toFixed(2)}:1 (${colour} on ${m.panel})`);
                }
                // With every switch off, nothing goes out: the fan stays in place, as faint as an off wire.
                await setAll(p, false);
                m = await measure(p);
                const off = check(m, width >= 641, `${at} all off`);
                assert.notStrictEqual(off, colour, `${at}: the fan dims when nothing is on`);
                assert.ok(parse(off).a < 0.5, `${at}: dimmed like an off wire (${off})`);
                await setAll(p, true);
                assert.strictEqual(check(await measure(p), width >= 641, `${at} all on`), colour, `${at}: the fan lights again`);
                await p.close();
            }
        }
        console.log('home-fan-chrome: one still fan joins OpenRe.Stream to every platform at 390 and 1280, dark and light, with reduced motion');
    } finally { await b.close(); await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
