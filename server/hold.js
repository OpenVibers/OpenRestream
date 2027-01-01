'use strict';
/**
 * The streamer's own hold (workers/hold-relay.js): how long a lost source is held on the card, and the card's colours.
 * Stored on the stream (stream_definitions.hold_minutes, hold_background, hold_text; migration 0019). The server switch
 * OPENRE_HOLD still says whether this OpenRestream holds at all.
 */
const MINUTES = Object.freeze([0, 2, 5, 15, 60]);
const DEFAULT_MINUTES = 5;
const LOOK = Object.freeze({ background: '#1d2433', text: '#f3f4f6' });
const HEX_RE = /^#[0-9a-f]{6}$/;
// The card's words are large (a twelfth of the picture's height), so 3:1 is what WCAG asks for large text.
const MIN_CONTRAST = 3;

function luminance(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

/** What a stream's row says, with our own colours where it chose none: { minutes, background, text }. */
function holdOf(d) {
    const m = d && Number(d.hold_minutes);
    return {
        minutes: MINUTES.includes(m) ? m : DEFAULT_MINUTES,
        background: (d && d.hold_background) || LOOK.background,
        text: (d && d.hold_text) || LOOK.text,
    };
}

/**
 * A change asked for ({ minutes?, background?, text? }; a colour of null or '' is ours again) against the stream's row:
 * { fields } to store (a colour equal to ours is stored as null, so it follows ours), or { error } in plain words.
 */
function checkHold(input, base = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'hold must be an object with minutes, background and text' };
    const fields = {};
    if (input.minutes !== undefined) {
        // A number, or the digits a form posts: never "0x5", " 5" or "5.0".
        const raw = input.minutes;
        const m = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
        if (!MINUTES.includes(m)) return { error: 'hold minutes must be 0 (off), 2, 5, 15 or 60' };
        fields.hold_minutes = m;
    }
    for (const [k, col] of [['background', 'hold_background'], ['text', 'hold_text']]) {
        if (input[k] === undefined) continue;
        const v = input[k] === null ? '' : String(input[k]).trim().toLowerCase();
        if (v && !HEX_RE.test(v)) return { error: `the card's ${k} colour must look like #1d2433` };
        fields[col] = v && v !== LOOK[k] ? v : null;
    }
    if ((fields.hold_background !== undefined || fields.hold_text !== undefined) && !readable({ ...base, ...fields })) return { error: UNREADABLE };
    return { fields };
}

const UNREADABLE = 'the words on the card would be hard to read on that colour: pick two colours further apart';
/** Whether a stream's card words can be read on its card colour. */
function readable(d) {
    const look = holdOf(d);
    return contrast(look.background, look.text) >= MIN_CONTRAST;
}

module.exports = { MINUTES, DEFAULT_MINUTES, LOOK, UNREADABLE, holdOf, checkHold, readable, contrast };
