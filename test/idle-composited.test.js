'use strict';
// The home's moving parts are drawn by the compositor (2026-11-28). The record dot pulsed a box-shadow and the wires
// marched by sliding a background, so the whole page repainted every frame while it sat still (a phone at 4x CPU: paint
// 2.3 s of every 8 s). Now the dot's halo and the dashes are layers of their own that only move (transform) and fade.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'server', 'ui', 'layout.js'), 'utf8');

const frames = (name) => (new RegExp(`@keyframes ${name}\\{(.*?)\\}\\}`).exec(css) || [])[1] || '';
for (const name of ['ore-rec', 'ore-flow', 'ore-flow-44', 'ore-flow-v']) {
    const f = frames(name);
    assert.ok(f, `${name} is defined`);
    assert.ok(!/box-shadow|background|width|height|left|top/.test(f), `${name} changes only transform and opacity: ${f}`);
}
assert.ok(!/\.ore-src-dot\{[^}]*animation/.test(css), 'the dot itself does not animate (its ::after halo does)');
assert.ok(!/\.ore-trunk\{[^}]*animation/.test(css) && !/\.ore-wire\{[^}]*animation/.test(css), 'the wires themselves do not animate (their dashes do)');
// One period per loop, so the dashes never jump: 44 px for the trunk (22 px dashes), 36 px for a wire (18), 32 px down (16).
assert.ok(/ore-flow-44\{to\{transform:translateX\(44px\)\}/.test(css) && /ore-flow\{to\{transform:translateX\(36px\)\}/.test(css) && /ore-flow-v\{to\{transform:translateY\(32px\)\}/.test(css));
assert.ok(css.includes('@media (prefers-reduced-motion:reduce){.ore-src-dot::after,.ore-trunk::before,.ore-dest .ore-wire::before{animation:none!important}}'), 'reduced motion still stops them');
console.log('idle-composited: the record dot and the wires move on the compositor; a still page repaints nothing');
