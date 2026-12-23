'use strict';
// The front page's provider logos read on every theme (plan 202). Each mark used to be its brand colour alone, so on
// Gruvbox Light the phone's logo row was about 1.1:1 (Kick, X), on Bright the desktop diagram's KICK was 1.3:1, and on
// Nord LinkedIn's blue was 2.2:1. A mark is now its brand colour mixed with the theme's text colour by the share
// platforms.js gives it for dark and for light themes.
//
// The browser is not needed to know what a reader sees: this renders the page, takes the CSS it serves and resolves,
// for each built-in theme, the colour a mark and a switch thumb end up as after var(), color-mix(), filter and opacity
// are applied and the result is laid over its ground (page, card, the hero panel's accent glow, each with and without
// a row's hover tint). It does that at 390 px (the phone's logo row and the stacked diagram) and at 1280 px (the
// diagram), for a switch that is on, off, hovered and focused, and holds each at 3:1 (WCAG 1.4.11, graphics).
// The review found what checking the raw colours alone missed: an off mark (grey at half opacity) at 2.0 to 2.2:1 on
// Paper, and a checked switch's white thumb at 2.8 to 2.9:1 on High Contrast's YouTube and LinkedIn tracks.
const assert = require('assert');
const { BUILTIN_THEMES, hexToRgb, contrast } = require('openvibe-shared/builtin-themes');
const { PLATFORMS } = require('../server/ui/platforms');
const { bootApi, request, suite } = require('./helpers');

const t = suite('provider-logo-contrast');
const FLOOR = 3;
const VIEWPORTS = [390, 1280];

// ---- a small, deterministic reading of the served CSS -------------------------------------------------------------

/** Split on a separator at the top level (outside parentheses and quotes). */
function splitTop(s, sep) {
    const out = []; let depth = 0; let quote = null; let cur = '';
    for (const ch of s) {
        if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') depth++; else if (ch === ')') depth--;
        else if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
        cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
}
/** The block that starts at s[open] === '{', and the index after its closing brace. */
function block(s, open) {
    let depth = 0;
    for (let i = open; i < s.length; i++) {
        if (s[i] === '{') depth++;
        else if (s[i] === '}' && --depth === 0) return [s.slice(open + 1, i), i + 1];
    }
    throw new Error('unbalanced CSS');
}
/** Rules in source order: { selectors, decls, media } (media is the @media condition, or null). */
function parseCss(css, media = null, out = []) {
    css = css.replace(/\/\*[\s\S]*?\*\//g, '');
    let i = 0;
    while (i < css.length) {
        const open = css.indexOf('{', i);
        if (open < 0) break;
        const head = css.slice(i, open).trim();
        const [body, next] = block(css, open);
        if (head.startsWith('@media')) parseCss(body, head.slice(6).trim(), out);
        else if (!head.startsWith('@')) {
            const decls = {};
            for (const d of splitTop(body, ';')) { const k = d.indexOf(':'); if (k > 0) decls[d.slice(0, k).trim()] = d.slice(k + 1).trim(); }
            out.push({ selectors: splitTop(head, ','), decls, media });
        }
        i = next;
    }
    return out;
}
/** Whether an @media condition holds at this width (no reduced motion, a screen). */
function mediaMatches(cond, width) {
    if (cond == null) return true;
    return cond.split(/\s+and\s+/).every((part) => {
        const m = /\(\s*(max|min)-width\s*:\s*(\d+)px\s*\)/.exec(part);
        if (m) return m[1] === 'max' ? width <= +m[2] : width >= +m[2];
        return /^screen$/.test(part.trim());
    });
}
/** The last value of `prop` over rules matching any of `selectors`, listed from the weakest to the strongest. */
function pick(rules, width, selectors, prop) {
    let value;
    for (const sel of selectors) {
        for (const r of rules) if (mediaMatches(r.media, width) && r.selectors.includes(sel) && prop in r.decls) value = r.decls[prop];
    }
    return value;
}

// ---- colours ------------------------------------------------------------------------------------------------------

const over = (c, ground) => c.rgb.map((v, i) => v * c.a + ground[i] * (1 - c.a));
const solid = (rgb) => ({ rgb, a: 1 });
function args(s, fn) {
    assert.ok(s.startsWith(`${fn}(`) && s.endsWith(')'), `${fn}(…) expected in ${s}`);
    return splitTop(s.slice(fn.length + 1, -1), ',');
}
/** A CSS value to a percentage (var() resolved). */
function percent(s, vars) {
    s = s.trim();
    if (s.startsWith('var(')) return percent(resolveVar(s, vars), vars);
    const m = /^([\d.]+)%$/.exec(s);
    assert.ok(m, `a percentage expected, got ${s}`);
    return parseFloat(m[1]) / 100;
}
function resolveVar(s, vars) {
    const [name, ...fallback] = args(s, 'var');
    if (vars[name] != null) return vars[name];
    assert.ok(fallback.length, `${name} is undefined and has no fallback`);
    return fallback.join(',');
}
/** A CSS colour to { rgb, a }: hex, white, transparent, var() and color-mix(in srgb, …) (premultiplied, as specified). */
function colour(s, vars) {
    s = String(s).replace(/!important$/, '').trim();
    if (s.startsWith('var(')) return colour(resolveVar(s, vars), vars);
    if (s === 'transparent') return { rgb: [0, 0, 0], a: 0 };
    if (s === 'white') return solid([255, 255, 255]);
    if (s === 'black') return solid([0, 0, 0]);
    if (s.startsWith('#')) { const rgb = hexToRgb(s); assert.ok(rgb, `bad colour ${s}`); return solid(rgb); }
    if (s.startsWith('color-mix(')) {
        const [space, ...parts] = args(s, 'color-mix');
        assert.strictEqual(space, 'in srgb', `only srgb mixes are modelled: ${s}`);
        const items = parts.map((p) => {
            const m = /^(.*?)(?:\s+((?:var\([^)]*\)|[\d.]+%)))?$/.exec(p);
            return { c: colour(m[1], vars), p: m[2] == null ? null : percent(m[2], vars) };
        });
        assert.strictEqual(items.length, 2, s);
        let [p1, p2] = [items[0].p, items[1].p];
        if (p1 == null && p2 == null) [p1, p2] = [0.5, 0.5];
        else if (p1 == null) p1 = 1 - p2;
        else if (p2 == null) p2 = 1 - p1;
        const sum = p1 + p2; const scale = Math.min(1, sum);
        [p1, p2] = [p1 / sum, p2 / sum];
        const a = items[0].c.a * p1 + items[1].c.a * p2;
        const rgb = a === 0 ? [0, 0, 0] : [0, 1, 2].map((i) => (items[0].c.rgb[i] * items[0].c.a * p1 + items[1].c.rgb[i] * items[1].c.a * p2) / a);
        return { rgb, a: a * scale };
    }
    throw new Error(`colour not modelled: ${s}`);
}
/** filter (grayscale/opacity/brightness are what a mark could plausibly carry) and opacity, in sRGB as browsers do. */
function applyEffects(c, filter, opacity) {
    let { rgb, a } = c;
    for (const f of (filter && filter !== 'none' ? filter.match(/[a-z-]+\([^)]*\)/g) || [] : [])) {
        const [, fn, arg] = /^([a-z-]+)\(([^)]*)\)$/.exec(f);
        const amt = arg.trim() === '' ? 1 : arg.trim().endsWith('%') ? parseFloat(arg) / 100 : parseFloat(arg);
        if (fn === 'grayscale') {
            const k = 1 - Math.min(1, amt);
            const m = [[0.2126 + 0.7874 * k, 0.7152 - 0.7152 * k, 0.0722 - 0.0722 * k], [0.2126 - 0.2126 * k, 0.7152 + 0.2848 * k, 0.0722 - 0.0722 * k], [0.2126 - 0.2126 * k, 0.7152 - 0.7152 * k, 0.0722 + 0.9278 * k]];
            rgb = m.map((row) => row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]);
        } else if (fn === 'opacity') a *= amt;
        else if (fn === 'brightness') rgb = rgb.map((v) => Math.min(255, v * amt));
        else throw new Error(`filter not modelled: ${f}`);
    }
    if (opacity != null) a *= parseFloat(opacity);
    return { rgb, a };
}
const parseStyle = (style) => Object.fromEntries(splitTop(style, ';').map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]));

// ---- the page -----------------------------------------------------------------------------------------------------

async function frontPage() {
    const api = await bootApi({});
    try {
        const r = await request(api.base, 'GET', '/');
        assert.strictEqual(r.status, 200);
        const css = [...r.text.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).find((s) => s.includes('.ore-dest-mark'));
        assert.ok(css, 'the page carries the diagram CSS');
        const row = (/<ul data-ovk-scroll="drift" class="ore-logos"[\s\S]*?<\/ul>/.exec(r.text) || [''])[0];
        const logos = [...row.matchAll(/<li style="([^"]+)" title="([^"]+)">/g)].map((m) => ({ name: m[2], style: m[1] }));
        const flow = (/<ul class="ore-dests">[\s\S]*?<\/ul>/.exec(r.text) || [''])[0];
        const dests = [...flow.matchAll(/<li class="(ore-dest[^"]*)" style="([^"]+)">[\s\S]*?<span class="ore-dest-name">([^<]+)<\/span>/g)]
            .map((m) => ({ name: m[3], style: m[2], own: m[1].includes('ore-dest-own') }));
        return { rules: parseCss(css), logos, dests };
    } finally {
        await api.close();
    }
}

/**
 * Every composited mark, thumb and focus ring below FLOOR, as "theme width where state what ratio". `rules` is the
 * served CSS, `logos`/`dests` the rendered rows (name, inline style).
 */
function failures({ rules, logos, dests }) {
    const out = [];
    const check = (label, a, b) => { const r = contrast(a, b); if (r < FLOOR) out.push(`${label} ${r.toFixed(2)}:1`); };
    for (const theme of BUILTIN_THEMES) {
        const light = theme.mode === 'light';
        const L = (sels) => (light ? [...sels, ...sels.map((s) => `:root[data-theme-mode="light"] ${s}`)] : sels);
        for (const width of VIEWPORTS) {
            const rootVars = {};
            for (const r of rules) if (mediaMatches(r.media, width) && r.selectors.some((s) => L([':root']).includes(s))) {
                for (const [k, v] of Object.entries(r.decls)) if (k.startsWith('--')) rootVars[k] = v;
            }
            const base = { ...theme.variables, ...rootVars };
            // The grounds: the page (body), the diagram's panel and the strongest point of its accent glow.
            const page = over(colour(pick(rules, width, ['body'], 'background'), base), [255, 255, 255]);
            const layers = splitTop(pick(rules, width, ['.ore-flow'], 'background'), ',');
            const card = over(colour(layers[layers.length - 1], base), page);
            const glowStops = args(layers[0], 'radial-gradient');
            const glow = over(colour(glowStops[1].replace(/\s+[\d.]+%$/, ''), base), card);
            const grounds = { page, card, glow };

            /** The custom properties an item sees: the theme's, the row's inline style, and --ore-mark for this mode. */
            const varsFor = (sel, item) => {
                const vars = { ...base, ...parseStyle(item.style) };
                const mark = pick(rules, width, L([sel]), '--ore-mark');
                if (mark != null) vars['--ore-mark'] = mark;
                return vars;
            };

            // The phone's logo row: shown only where .ore-logos is not display:none.
            if (pick(rules, width, ['.ore-logos'], 'display') !== 'none') {
                for (const item of logos) {
                    const vars = varsFor('.ore-logos li', item);
                    const sels = ['.ore-logos li', '.ore-logos svg'];
                    const c = applyEffects(colour(pick(rules, width, sels, 'color'), vars), pick(rules, width, sels, 'filter'), pick(rules, width, sels, 'opacity'));
                    for (const [where, g] of Object.entries(grounds)) check(`${theme.id} ${width} ${item.name} (logo row) on ${where}`, over(c, g), g);
                }
            }

            // The diagram: each row on and off, hovered or not, focused or not.
            for (const item of dests) {
                const vars = varsFor('.ore-dest', item);
                for (const on of [true, false]) {
                    const state = on ? '.ore-dest:has(.ore-dest-in:checked)' : '.ore-dest:not(:has(.ore-dest-in:checked))';
                    const markSels = ['.ore-dest-mark', `${state} .ore-dest-mark`, '.ore-dest-mark svg'];
                    const mark = applyEffects(colour(pick(rules, width, markSels, 'color'), vars),
                        pick(rules, width, markSels, 'filter'), pick(rules, width, markSels, 'opacity'));
                    const trackSels = ['.ore-switch', `${state} .ore-switch`, ...(item.own && on ? ['.ore-dest-own:has(.ore-dest-in:checked) .ore-switch'] : [])];
                    const thumbSels = ['.ore-switch::after', `${state} .ore-switch::after`, ...(item.own && on ? ['.ore-dest-own:has(.ore-dest-in:checked) .ore-switch::after'] : [])];
                    const track = colour(pick(rules, width, trackSels, 'background'), vars);
                    const thumb = colour(pick(rules, width, thumbSels, 'background'), vars);
                    // The wire's moving dashes, drawn only while the row is on: the gradient's first stop, over the
                    // wire's own background (none when on) and the row's ground.
                    const wireBg = pick(rules, width, ['.ore-wire', `${state} .ore-wire`], 'background');
                    const dashes = on ? pick(rules, width, [`${state} .ore-wire::before`], 'background') : null;
                    const dash = dashes == null ? null
                        : colour(args(dashes, 'repeating-linear-gradient')[1].replace(/(\s+[\d.]+(?:px|%)?)+$/, ''), vars);
                    for (const hover of [false, true]) {
                        const labelSels = ['.ore .ore-dest label', ...(hover ? ['.ore .ore-dest label:hover'] : [])];
                        const tint = pick(rules, width, labelSels, 'background');
                        for (const [where, g0] of Object.entries(grounds)) {
                            const g = tint ? over(colour(tint, vars), g0) : g0;
                            const label = `${theme.id} ${width} ${item.name} ${on ? 'on' : 'off'}${hover ? ' hovered' : ''} on ${where}`;
                            if (!item.own) check(`${label}: mark`, over(mark, g), g);
                            const trackOnGround = over(track, g);
                            check(`${label}: thumb on its track`, over(thumb, trackOnGround), trackOnGround);
                            if (on) check(`${label}: track`, trackOnGround, g);
                            if (on && !item.own) {
                                assert.ok(dash, 'a switched-on row has moving dashes');
                                const wg = wireBg && wireBg !== 'none' ? over(colour(wireBg, vars), g) : g;
                                check(`${label}: wire`, over(dash, wg), wg);
                            }
                        }
                    }
                    // Focus draws a ring around the row and changes nothing else; the ring sits on the ground.
                    const focusSel = '.ore .ore-dest:has(.ore-dest-in:focus-visible) label';
                    const ring = pick(rules, width, [focusSel], 'outline');
                    assert.ok(ring, 'a focused row has a ring');
                    for (const r of rules) if (r.selectors.includes(focusSel)) {
                        assert.deepStrictEqual(Object.keys(r.decls).filter((k) => !/^outline/.test(k)), [], 'focus changes only the ring');
                    }
                    const ringColour = colour(ring.replace(/^\S+\s+\S+\s+/, ''), vars);
                    for (const [where, g] of Object.entries(grounds)) check(`${theme.id} ${width} ${item.name} focused on ${where}: ring`, over(ringColour, g), g);
                }
            }
        }
    }
    return out;
}

t('every provider mark, moving wire, switch thumb and focus ring on the front page reads at 3:1 on every built-in theme, at 390 and 1280, on, off, hovered and focused', async () => {
    const page = await frontPage();
    assert.strictEqual(page.logos.length, PLATFORMS.length, 'the phone row has all seven platforms');
    assert.strictEqual(page.dests.filter((d) => !d.own).length, PLATFORMS.length, 'the diagram has all seven platforms');
    assert.strictEqual(page.dests.filter((d) => d.own).length, 1, 'and the OpenVibe row');
    const bad = failures(page);
    assert.deepStrictEqual(bad, [], `below ${FLOOR}:1 (${bad.length}):\n${bad.slice(0, 40).join('\n')}`);
    // The brand colour is still there: a share of 0 would pass by drawing every mark in the text colour.
    for (const { name, style } of page.logos) {
        const s = parseStyle(style);
        assert.ok(parseFloat(s['--k']) >= 20 && parseFloat(s['--kl']) >= 20, `${name} keeps its colour`);
    }
    assert.ok(!page.rules.some((r) => r.selectors.some((s) => s.includes('[style*="--c:#'))), 'no per-colour patches left');
});

t('the model sees what the review measured: a grey half-opacity off mark and a white thumb fail', async () => {
    // The CSS this pull request first shipped, on the themes the review named. If the model stopped seeing these, the
    // test above would pass for the wrong reason.
    const page = await frontPage();
    const old = page.rules.map((r) => {
        if (r.selectors.includes('.ore-dest:not(:has(.ore-dest-in:checked)) .ore-dest-mark')) return { ...r, decls: { filter: 'grayscale(1)', opacity: '.5' } };
        if (r.selectors.includes('.ore-switch::after')) return { ...r, decls: { ...r.decls, background: '#fff' } };
        if (r.selectors.includes('.ore-dest:has(.ore-dest-in:checked) .ore-switch::after')) return { ...r, decls: { transform: r.decls.transform } };
        return r;
    });
    const ink = { Twitch: [75, 100], YouTube: [60, 85], Kick: [100, 30], X: [100, 25], Facebook: [80, 90], TikTok: [90, 80], LinkedIn: [65, 100] };
    const restyle = (d) => (d.own ? d : { ...d, style: d.style.replace(/--k:\d+%;--kl:\d+%/, `--k:${ink[d.name][0]}%;--kl:${ink[d.name][1]}%`) });
    const bad = failures({ rules: old, logos: page.logos.map(restyle), dests: page.dests.map(restyle) });
    const has = (re) => assert.ok(bad.some((l) => re.test(l)), `expected a failure like ${re}`);
    has(/^paper (390|1280) Kick off on page: mark 2\.\d\d:1$/);
    has(/^paper (390|1280) X off on page: mark 2\.\d\d:1$/);
    has(/^high-contrast (390|1280) YouTube on on \w+: thumb on its track 2\.80:1$/);
    has(/^high-contrast (390|1280) LinkedIn on on \w+: thumb on its track 2\.91:1$/);
});

t('the wire check sees the raw brand colour: Kick\'s dashes in its own green fail on Bright at 1280', async () => {
    // The dashes were var(--c) until the moving lines were mixed like the marks (plan 202, #1204). Put that back and
    // the check must catch it, or the first test would pass without looking at the wires.
    const page = await frontPage();
    const sel = '.ore-dest:has(.ore-dest-in:checked) .ore-wire::before';
    const rule = page.rules.find((r) => r.selectors.includes(sel));
    assert.ok(rule && rule.decls.background.includes('var(--ore-mark)'), 'the dashes use the mixed mark colour');
    const old = page.rules.map((r) => (r === rule ? { ...r, decls: { ...r.decls, background: r.decls.background.replace('var(--ore-mark)', 'var(--c)') } } : r));
    const bad = failures({ ...page, rules: old });
    assert.ok(bad.some((l) => /^bright 1280 Kick on on \w+: wire 1\.\d\d:1$/.test(l)), `expected Kick's wire to fail on Bright:\n${bad.slice(0, 20).join('\n')}`);
    assert.ok(bad.every((l) => / wire [\d.]+:1$/.test(l)), 'only the wires fail');
});
t.run();
