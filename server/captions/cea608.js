'use strict';
/**
 * Captions as CEA-608 (docs/captions.md): a line of words wrapped to the 608 screen, how long each part stays, and the
 * byte pairs that show it as a pop-on caption on channel CC1 (field 1).
 *
 *   wrap(text) -> [[row, row?], …]   rows of at most 32 characters, two rows a cue, never cut inside a word (a word
 *                                     longer than a row is the one thing cut)
 *   readMs(rows) -> ms               how long a cue stays: 15 characters a second, at least 1.5 s, at most 6 s
 *   cuePairs(rows) -> [[hi, lo], …]  loads the cue off screen (RCL, ENM, a PAC a row, the characters) and shows it (EOC)
 *   CLEAR                             the pairs that take the shown cue away (EDM)
 *   NULL_PAIR                         what a frame carries when it has nothing to say
 *   fits(text) -> boolean             whether 608 can write the line: at least 3 of 4 letters in its character set
 *
 * 608 has Latin letters only (English, Spanish, French, Portuguese, German, Italian, Dutch and the like). A character
 * it has not got is left out; a line mostly of such characters (Japanese, Russian, Arabic …) is not sent at all. Every
 * byte has odd parity; control codes go twice, as decoders expect.
 */
const ROW = 32;
const ROWS = 2;
const CPS = 15;
const MIN_MS = 1500;
const MAX_MS = 6000;

// The basic set is ASCII but for these (their ASCII meaning moves to the extended sets below).
const BASIC_OWN = { 'á': 0x2a, 'é': 0x5c, 'í': 0x5e, 'ó': 0x5f, 'ú': 0x60, 'ç': 0x7b, '÷': 0x7c, 'Ñ': 0x7d, 'ñ': 0x7e };
const MOVED = '*\\^_`{|}~';
// Special characters: 0x11 0x30…0x3f. Extended: 0x12 and 0x13, 0x20…0x3f, each written over the character before it.
const SPECIAL = '®°½¿™¢£♪à\u00a0èâêîôû';
const EXT12 = 'ÁÉÓÚÜü‘¡*’—©℠•“”ÀÂÇÈÊËëÎÏïÔÙùÛ«»';
const EXT13 = 'ÃãÍÌìÒòÕõ{}\\^_|~ÄäÖößœ¤¦ÅåØø┌┐└┘';
const EXTRA = { '‘': "'", '’': "'", '“': '"', '”': '"', '—': '-', '–': '-', '…': '...', '\u00a0': ' ' };

const parity = (b) => { let n = 0; for (let x = b & 0x7f; x; x >>= 1) n += x & 1; return (b & 0x7f) | (n % 2 ? 0 : 0x80); };
const pair = (hi, lo) => [parity(hi), parity(lo)];
const twice = (hi, lo) => [pair(hi, lo), pair(hi, lo)];
const NULL_PAIR = Object.freeze([0x80, 0x80]);
const CLEAR = Object.freeze(twice(0x14, 0x2c));

/** What one character is in 608: { basic } (one byte), { code: [hi, lo], fallback } (a pair), or null (not in 608). */
function charOf(c) {
    if (BASIC_OWN[c] !== undefined) return { basic: BASIC_OWN[c] };
    const code = c.charCodeAt(0);
    if (c.length === 1 && code >= 0x20 && code < 0x7f && !MOVED.includes(c)) return { basic: code };
    let i;
    if ((i = SPECIAL.indexOf(c)) >= 0) return { code: [0x11, 0x30 + i] };
    const base = c.normalize('NFD')[0];
    const fallback = /^[A-Za-z]$/.test(base) ? base.charCodeAt(0) : 0x20;
    if ((i = EXT12.indexOf(c)) >= 0) return { code: [0x12, 0x20 + i], fallback };
    if ((i = EXT13.indexOf(c)) >= 0) return { code: [0x13, 0x20 + i], fallback };
    return null;
}

/** The line as 608 can write it: quotes and dashes made plain, spaces folded, characters 608 has not got left out. */
function clean(text) {
    return [...String(text || '').normalize('NFC')].map((c) => EXTRA[c] ?? (/\s/.test(c) ? ' ' : c))
        .join('').split('').filter((c) => charOf(c)).join('').replace(/ +/g, ' ').trim();
}

function fits(text) {
    const letters = [...String(text || '').normalize('NFC')].filter((c) => /\p{L}/u.test(c));
    return letters.length > 0 && letters.filter((c) => charOf(c)).length * 4 >= letters.length * 3;
}

/** Rows of at most ROW characters, whole words only, grouped ROWS a cue. */
function wrap(text, { row = ROW } = {}) {
    const rows = [];
    let cur = '';
    for (let w of String(text || '').split(/\s+/).filter(Boolean)) {
        while (w.length > row) { if (cur) rows.push(cur); cur = ''; rows.push(w.slice(0, row)); w = w.slice(row); }
        if (!cur) cur = w;
        else if (cur.length + 1 + w.length <= row) cur += ` ${w}`;
        else { rows.push(cur); cur = w; }
    }
    if (cur) rows.push(cur);
    const cues = [];
    for (let i = 0; i < rows.length; i += ROWS) cues.push(rows.slice(i, i + ROWS));
    return cues;
}

const readMs = (rows) => Math.min(MAX_MS, Math.max(MIN_MS, Math.round(rows.join(' ').length * 1000 / CPS)));

// The Preamble Address Code that puts the cursor at column 0 of row 14 or 15, in white.
const PAC = { 14: [0x14, 0x40], 15: [0x14, 0x60] };

function cuePairs(rows) {
    const out = [...twice(0x14, 0x20), ...twice(0x14, 0x2e)];
    rows.forEach((r, i) => {
        out.push(...twice(...PAC[15 - rows.length + 1 + i]));
        let half = null;
        const byte = (b) => { if (half === null) half = b; else { out.push(pair(half, b)); half = null; } };
        const flush = () => { if (half !== null) { out.push(pair(half, 0)); half = null; } };
        for (const c of r) {
            const ch = charOf(c);
            if (!ch) continue;
            if (ch.basic !== undefined) { byte(ch.basic); continue; }
            if (ch.fallback !== undefined) byte(ch.fallback);
            flush();
            out.push(...twice(...ch.code));
        }
        flush();
    });
    out.push(...twice(0x14, 0x2f));
    return out;
}

module.exports = { wrap, readMs, cuePairs, clean, fits, charOf, parity, CLEAR, NULL_PAIR, ROW, ROWS };
