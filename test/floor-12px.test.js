'use strict';
// Every word at least 12 px (the owner's floor; 11-28 scan): the stream and hub cards' small lines, the OV badge and the
// tier grid's terms were .72-.74rem (11.5-11.8 px).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'server', 'ui', 'layout.js'), 'utf8');
const under = [...css.matchAll(/([^{}]{0,60})\{[^{}]*font-size:\s*\.(?:[0-6]\d*|7[0-4]\d*)rem/g)].map((m) => m[1].trim());
assert.deepStrictEqual(under, [], `no rem size under .75rem: ${under.join(' | ')}`);
console.log('floor-12px: every word on the pages is at least 12 px');
