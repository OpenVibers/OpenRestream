'use strict';
/**
 * Paid lines, gifts and subs in openre.chat.message (openvibe-contracts PR #665, "Chat events can say that a message was
 * paid, and how much"): `paid`, `gift` and `member_months`, each left out when the platform does not say it.
 *
 *   paid           { kind: rant | super_chat | super_sticker | tip, amount_minor, currency, tier? } or { kind: 'bits', bits, tier? }
 *   gift           { count, tier? }   how many were gifted, never to whom
 *   member_months  1..1200            a sub, resub or membership, its months in all
 *
 * Only what the platform reports: never a guessed or converted currency (no currency or no amount: no `paid`, the line
 * still goes out), and OpenVibe never takes, holds or passes on that money. The drivers build these; the relay keeps only
 * what is whole (marksOf) and sends it in the digits Chat reads (forChat, OPENRE_CHAT_PAID_ISO4217); relay-out names
 * `paid` in words in the chats it writes to, which have no field for it, always by ISO 4217 (paidWords).
 */
const { digitsOf, read } = require('openvibe-shared/ov-relay-lines');

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const SAFE = Number.MAX_SAFE_INTEGER;
const MONEY = new Set(['rant', 'super_chat', 'super_sticker', 'tip']);
const KIND_WORDS = { rant: 'rant', super_chat: 'Super Chat', super_sticker: 'Super Sticker', tip: 'tip' };

const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);

/**
 * The currency's ISO 4217 minor-unit digits (USD 2, JPY 0, KWD 3, IDR 2, IQD 3) as openvibe-shared/ov-relay-lines
 * digitsOf reads amount_minor for Chat and everyone else; null for a code that is not a currency. Never Intl's digits:
 * they follow CLDR (IDR, HUF, PKR, COP shown without cents), 100 times off from how the amount is read.
 */
function minorDigits(currency) {
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || !CURRENCIES.has(currency)) return null;
    return digitsOf(currency);
}

/**
 * The digits Chat's reader before openvibe-shared ov-relay-lines reads amount_minor with (Chat main's
 * public/web/paid-lines.js: Intl's, 'en'; IDR, HUF, PKR, COP 0), as OpenRestream sent it until now; null for no currency.
 */
function intlDigits(currency) {
    if (minorDigits(currency) === null) return null;
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
}

// openre.chat.message's envelope version for a money line whose amount_minor is in ISO 4217's digits
// (OPENRE_CHAT_PAID_ISO4217). Version 1, every line sent before it and every one sent with it off, has Intl's digits:
// a reader (Chat) tells an old amount from a new one by it, on replay too. Lines with no money stay version 1.
const ISO_VERSION = 2;

/**
 * A driver's `paid` (amount_minor in ISO 4217's digits) as openre.chat.message carries it to Chat. iso (the switch
 * OPENRE_CHAT_PAID_ISO4217, on only with Chat's reader of the same digits): as it is, envelope version ISO_VERSION.
 * Off: in Intl's digits, version 1, as Chat main reads it (IDR 50,000 is 50000 there, 5000000 by ISO 4217); a part of
 * that unit is cut, as fromMicros cuts, and less than one is no paid (the line still goes). Bits and no paid: as they are.
 */
function forChat(paid, iso) {
    if (!paid || !MONEY.has(paid.kind)) return { paid, version: 1 };
    if (iso) return { paid, version: ISO_VERSION };
    const from = minorDigits(paid.currency);
    const to = intlDigits(paid.currency);
    if (from === null || to === null || int(paid.amount_minor, 1, SAFE) === null) return { paid: undefined, version: 1 };
    if (from === to) return { paid, version: 1 };
    const n = BigInt(paid.amount_minor);
    const minor = from > to ? n / 10n ** BigInt(from - to) : n * 10n ** BigInt(to - from);
    return { paid: minor >= 1n && minor <= BigInt(SAFE) ? { ...paid, amount_minor: Number(minor) } : undefined, version: 1 };
}

/** Twitch's cheer tiers: 1, 100, 1000, 5000 and 10000 bits are 1 to 5. */
const cheerTier = (bits) => (bits >= 10000 ? 5 : bits >= 5000 ? 4 : bits >= 1000 ? 3 : bits >= 100 ? 2 : 1);

/** YouTube's amountMicros (a string of digits) in the currency's minor unit, or null. */
function fromMicros(micros, currency) {
    const e = minorDigits(currency);
    if (e === null || e > 6 || !/^\d{1,30}$/.test(String(micros ?? ''))) return null;
    const minor = BigInt(String(micros)) / 10n ** BigInt(6 - e);
    return minor >= 1n && minor <= BigInt(SAFE) ? { amount_minor: Number(minor), currency } : null;
}

// The symbol each currency has in English ("$" USD, "CA$" CAD, "¥" JPY, "CN¥" CNY), kept only where exactly one
// currency has it; a code ("SEK 50.00") is its own name.
const SYMBOLS = (() => {
    const all = new Map();
    for (const c of CURRENCIES) {
        const part = new Intl.NumberFormat('en-US', { style: 'currency', currency: c }).formatToParts(1).find((p) => p.type === 'currency');
        if (part && part.value !== c) all.set(part.value, all.has(part.value) ? null : c);
    }
    return new Map([...all].filter(([, c]) => c));
})();

/**
 * An amount as a page shows it ("$5.00", "CA$5.00", "¥1,000", "SEK 50.00"): { amount_minor, currency } when it names
 * exactly one currency and its number fits that currency's minor unit; null otherwise ("5.00", "kr 50", "₿1").
 */
function fromShown(text) {
    const m = /^\s*([^\d\s.,]{1,6}|[A-Z]{3})[\s\u00a0]?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d+))?\s*$/.exec(String(text || ''));
    if (!m) return null;
    const currency = /^[A-Z]{3}$/.test(m[1]) ? m[1] : SYMBOLS.get(m[1]);
    const e = minorDigits(currency);
    if (e === null) return null;
    const frac = (m[3] || '').replace(/0+$/, '');
    if (frac.length > e) return null;
    const minor = Number(m[2].replace(/,/g, '') + frac.padEnd(e, '0'));
    return Number.isSafeInteger(minor) && minor >= 1 ? { amount_minor: minor, currency } : null;
}

/** `paid`, `gift` and `member_months` of a driver's line, each only when whole as the event's schema has it. */
function marksOf(l) {
    const out = {};
    const p = l && l.paid;
    const tier = (o) => (int(o.tier, 1, 5) === null ? {} : { tier: o.tier });
    if (p && p.kind === 'bits' && int(p.bits, 1, SAFE) !== null) out.paid = { kind: 'bits', bits: p.bits, ...tier(p) };
    else if (p && MONEY.has(p.kind) && int(p.amount_minor, 1, SAFE) !== null && minorDigits(p.currency) !== null) {
        out.paid = { kind: p.kind, amount_minor: p.amount_minor, currency: p.currency, ...tier(p) };
    }
    const g = l && l.gift;
    if (g && int(g.count, 1, 10000) !== null) out.gift = { count: g.count, ...tier(g) };
    if (l && int(l.member_months, 1, 1200) !== null) out.member_months = l.member_months;
    return out;
}

/** `paid` in words for a chat with no field for it: "gave 500 bits", "$5.00 rant", "¥1,000 Super Chat"; null without. */
function paidWords(paid) {
    if (!paid) return null;
    if (paid.kind === 'bits') return `gave ${paid.bits.toLocaleString('en-US')} bit${paid.bits === 1 ? '' : 's'}`;
    if (minorDigits(paid.currency) === null || !KIND_WORDS[paid.kind]) return null;
    // The amount as Chat shows it (openvibe-shared/ov-relay-lines read: ISO 4217 digits, exact): "IDR 50,000.00" is 5000000.
    const shown = read({ paid });
    if (!shown || !shown.chip) return null;
    return `${shown.chip.replace(/\s/g, ' ')} ${KIND_WORDS[paid.kind]}`;
}

module.exports = { minorDigits, intlDigits, forChat, ISO_VERSION, cheerTier, fromMicros, fromShown, marksOf, paidWords };
