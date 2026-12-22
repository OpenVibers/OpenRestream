'use strict';
// The front page's provider logos read on every theme (plan 202). Each mark used to be its brand colour alone, so on
// Gruvbox Light the phone's logo row was about 1.1:1 (Kick, X), on Bright the desktop diagram's KICK was 1.3:1, and on
// Nord LinkedIn's blue was 2.2:1. A mark is now its brand colour mixed with the theme's text colour by the share
// platforms.js gives it for dark and for light themes. This renders the page, reads each mark's colour and shares the
// way the browser does (color-mix in srgb), and holds every mark at 3:1 (WCAG 1.4.11, graphics) on every built-in
// theme's page, card and hero panel.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { BUILTIN_THEMES, hexToRgb, contrast } = require('openvibe-shared/builtin-themes');
const { bootApi, request, suite } = require('./helpers');

const t = suite('provider-logo-contrast');
const FLOOR = 3;
const mix = (a, b, share) => a.map((v, i) => v * share + b[i] * (1 - share));
const prop = (style, name) => (new RegExp(`(?:^|;)${name}:([^;]+)`).exec(style) || [])[1];

/** What --ore-mark resolves to for this style on this theme (layout.js: --k in dark themes, --kl in light ones). */
function markColour(style, theme) {
    const share = prop(style, theme.mode === 'light' ? '--kl' : '--k') || '100%';
    return mix(hexToRgb(prop(style, '--c')), hexToRgb(theme.variables['--text-primary']), parseFloat(share) / 100);
}
function failures(styles) {
    const out = [];
    for (const theme of BUILTIN_THEMES) {
        const v = theme.variables;
        const panel = hexToRgb(v['--bg-secondary']);
        const grounds = { page: hexToRgb(v['--bg-primary']), card: panel, glow: mix(hexToRgb(v['--accent']), panel, 0.14) };
        for (const [name, style] of styles) {
            const c = markColour(style, theme);
            for (const [where, bg] of Object.entries(grounds)) {
                const r = contrast(c, bg);
                if (r < FLOOR) out.push(`${theme.id} ${name} on ${where} ${r.toFixed(2)}:1`);
            }
        }
    }
    return out;
}

t('every provider mark on the front page reads at 3:1 on every built-in theme, on a phone and a desktop', async () => {
    const api = await bootApi({});
    try {
        const r = await request(api.base, 'GET', '/');
        assert.strictEqual(r.status, 200);
        const row = (/<ul data-ovk-scroll="drift" class="ore-logos"[\s\S]*?<\/ul>/.exec(r.text) || [''])[0];
        const phone = [...row.matchAll(/<li style="([^"]+)" title="([^"]+)">/g)].map((m) => [m[2], m[1]]);
        const flow = (/<ul class="ore-dests">[\s\S]*?<\/ul>/.exec(r.text) || [''])[0];
        const desk = [...flow.matchAll(/<li class="ore-dest" style="([^"]+)">[\s\S]*?<span class="ore-dest-name">([^<]+)<\/span>/g)].map((m) => [m[2], m[1]]);
        assert.strictEqual(phone.length, 7, 'the phone row has all seven platforms');
        assert.strictEqual(desk.length, 7, 'the desktop diagram has all seven platforms');
        const bad = failures([...phone.map(([n, s]) => [`${n} (390 row)`, s]), ...desk.map(([n, s]) => [`${n} (1280 diagram)`, s])]);
        assert.deepStrictEqual(bad, [], `marks below ${FLOOR}:1:\n${bad.join('\n')}`);
        // The brand colour is still there: a share of 0 would pass by drawing every mark in the text colour.
        for (const [n, s] of phone) assert.ok(parseFloat(prop(s, '--k')) >= 25 && parseFloat(prop(s, '--kl')) >= 25, `${n} keeps its colour`);
    } finally {
        await api.close();
    }
});

t('the marks, the phone row and the switches draw in the mixed colour, never the raw brand colour', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'server', 'ui', 'layout.js'), 'utf8');
    assert.ok(css.includes('.ore-dest,.ore-logos li{--ore-mark:color-mix(in srgb,var(--c) var(--k,100%),var(--ore-text))}'), 'dark themes mix by --k');
    assert.ok(css.includes(':root[data-theme-mode="light"] .ore-dest,:root[data-theme-mode="light"] .ore-logos li{--ore-mark:color-mix(in srgb,var(--c) var(--kl,100%),var(--ore-text))}'), 'light themes mix by --kl');
    assert.match(css, /\.ore-dest-mark\{[^}]*color:var\(--ore-mark\)/);
    assert.match(css, /\.ore-logos li\{[^}]*color:var\(--ore-mark\)/);
    assert.match(css, /\.ore-dest:has\(\.ore-dest-in:checked\) \.ore-switch\{background:var\(--ore-mark\)\}/);
    assert.doesNotMatch(css, /\[style\*="--c:#/, 'no per-colour patches left');
});
t.run();
