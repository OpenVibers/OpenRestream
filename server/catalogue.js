'use strict';
/**
 * Every place OpenRestream can stream to, as data: server/catalogue/<group>.json, one file a region (global, americas,
 * europe, middle-east, asia-pacific) or a kind (services: video hosts and networks where your account has its own
 * address; own: a server you run; adult: the 18+ group, closed until opened). A file is
 * { group, title, platforms: [entry] } and an entry is
 *
 *   id, name, aka (other spellings, for search), can (what OpenVibe may do there, below), channel (optional: label,
 *   pattern, normalize, url with {channel}), keeps (optional: the settings the platform itself keeps), kind (connect |
 *   key | own), tier (1 biggest … 3), protocols, servers [{ region, area, url }] (empty: the address is on the key
 *   page, or it is your own), key_page, limits { bitrate_kbps, resolution, fps, codecs, simulcast, note }, languages,
 *   adult, docs, checked, and optionally setting (the config.outputs switch it waits for; kind connect: a place
 *   reached by its own sender)
 *
 * `can` is the one answer on every OpenVibe site to "may we do this with this platform", each of ABILITIES true or
 * false: video (send a stream there), chat_read, chat_write, log (its chat may be kept and shown), controls (robots,
 * in OpenVibe.Bot), link (a person can connect the account). Turning one on or off is that one line.
 *
 * `area` is where a server is (auto, na, sa, eu, me, af, as, oc): `auto` is the platform's own nearest-server name.
 * `simulcast` says whether the platform lets you stream elsewhere at the same time: allowed, forbidden, contract (a
 * partner or signed-streamer contract may forbid it) or unstated (its documents say nothing). An entry may say
 * `reruns { rule, note }`: whether a recording may play there as a rerun while nobody is live (allowed, forbidden or
 * unstated); without it, or unstated, reruns stay off there (server/always-on.js). `shape` (upright or square) is the
 * picture the platform likes (TikTok, Instagram: upright); the destination form proposes it and never switches it
 * itself (OPENRE_SHAPES); without it, the picture as it is. `captions { ways, note, docs }` is how it takes live
 * captions (captionsOf; none without it). test/catalogue.test.js
 * holds every entry complete and every address public; scripts/check-ingest.js looks whether the servers answer.
 */
const fs = require('fs');
const path = require('path');
const { PLATFORMS: STORE_PLATFORMS } = require('./store/outputs');

const DIR = path.join(__dirname, 'catalogue');
const ABILITIES = Object.freeze(['video', 'chat_read', 'chat_write', 'log', 'controls', 'link']);
const GROUP_ORDER = ['global', 'americas', 'europe', 'middle-east', 'asia-pacific', 'services', 'own', 'adult'];
const GROUPS = Object.freeze(fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')))
    .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group))
    .map((g) => Object.freeze({ group: g.group, title: g.title })));
const CATALOGUE = Object.freeze(fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
        const g = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
        return g.platforms.map((p, order) => ({ ...p, group: g.group, order }));
    })
    .sort((a, b) => a.tier - b.tier || GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.order - b.order)
    .map((p) => Object.freeze({ ...p, store_platform: STORE_PLATFORMS.includes(p.id) ? p.id : 'custom' })));
const BY_ID = new Map(CATALOGUE.map((p) => [p.id, p]));

const entry = (id) => BY_ID.get(id) || null;
/** Lowercase, without accents, marks or spaces: "GoodGame.ru", "good game" and "goodgame" meet. */
const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const searchText = (p) => [p.name, p.id, ...p.aka].map(fold).join(' ');
/** The entries whose name, id or other spelling holds the words (every word), in catalogue order. */
function search(q) {
    const words = String(q || '').split(/\s+/).map(fold).filter(Boolean);
    return CATALOGUE.filter((p) => words.every((w) => searchText(p).includes(w)));
}

/**
 * The server to use when the owner picks none: the platform's own nearest-server name (area auto), else the first one
 * in OpenRestream's area (OPENRE_INGEST_AREA, the region this host streams from; unset by default), else its first.
 */
function nearestServer(p, area = process.env.OPENRE_INGEST_AREA || '') {
    if (!p || !p.servers.length) return null;
    return p.servers.find((s) => s.area === 'auto') || (area && p.servers.find((s) => s.area === area)) || p.servers[0];
}

// The places saved as custom, by their servers' hosts (the first entry wins where two share a host). GoodGame was saved
// as custom before it had a platform of its own: such a destination still shows as GoodGame, and saves as it.
const BY_HOST = new Map();
for (const p of CATALOGUE) {
    if (p.store_platform !== 'custom' && p.id !== 'goodgame') continue;
    for (const s of p.servers) { const h = new URL(s.url).hostname.toLowerCase(); if (!BY_HOST.has(h)) BY_HOST.set(h, p); }
}
/**
 * The entry a saved destination is: its platform (twitch, youtube, kick), or for a custom one the place its server's
 * host belongs to (Castr, Picarto …). A custom destination on another platform's server stays custom, as saved.
 */
function entryOfDestination(d) {
    if (!d) return null;
    if (d.platform && d.platform !== 'custom') return entry(d.platform);
    let host;
    try { host = new URL(String(d.server_url || '')).hostname.toLowerCase(); } catch { return null; }
    return BY_HOST.get(host) || null;
}

/** What a platform limits, in a sentence or two: its bitrate, size and frame rate, whether it lets you stream elsewhere. */
function limitsText(p) {
    const l = p.limits;
    const parts = [l.bitrate_kbps && `up to ${l.bitrate_kbps.toLocaleString('en-US')} kbps`, l.resolution && l.resolution.replace('x', '×'), l.fps && `${l.fps} fps`].filter(Boolean);
    const alone = { forbidden: 'It does not let you stream anywhere else at the same time.', contract: 'A contract with it may forbid streaming anywhere else at the same time.' }[l.simulcast];
    return [parts.length ? `Takes ${parts.join(', ')}.` : '', alone, l.note].filter(Boolean).join(' ');
}

/**
 * Whether a saved destination may carry a rerun, and why, in one sentence: only where the catalogue says the platform
 * allows it. A server the catalogue does not know is off too: we cannot say what its owner allows.
 */
function rerunsOf(d) {
    const p = entryOfDestination(d);
    if (!p) return { allowed: false, why: 'OpenRestream does not know this server\'s rules, so reruns stay off there.' };
    const r = p.reruns || { rule: 'unstated', note: `${p.name}'s rules we read say nothing about reruns, so they stay off there.` };
    return { allowed: r.rule === 'allowed', why: r.note };
}

const CAPTION_WAYS = Object.freeze(['embedded', 'http']);
/**
 * How a platform takes live captions (docs/captions.md): `ways` holds 'embedded' (CEA-608 in the video) and 'http'
 * (one POST a line), empty where it takes none; `why` says so in a sentence. An entry the catalogue says nothing of takes
 * none: we do not guess what a player shows. Takes an entry's id or a saved destination.
 */
function captionsOf(idOrDestination) {
    const p = typeof idOrDestination === 'string' ? entry(idOrDestination) : entryOfDestination(idOrDestination);
    if (!p) return { ways: [], why: 'OpenRestream does not know this server, so it sends no captions there.' };
    if (!p.captions) return { ways: [], why: `We found no way ${p.name} takes captions sent with a live stream, so OpenRestream sends none there.` };
    return { ways: [...p.captions.ways], why: p.captions.note };
}

/**
 * The entries the form offers: an entry with a `setting` only while that setting is
 * on in config.outputs. A saved destination of one still shows as itself (entry, entryOfDestination).
 */
const offered = (outputs = {}) => CATALOGUE.filter((p) => !p.setting || outputs[p.setting]);

/** How many places there are, counted from the data: every offered entry but the catch-all "any server" one. */
const placeCount = (outputs) => offered(outputs).filter((p) => p.id !== 'custom').length;

/** Whether OpenVibe may do `ability` (one of ABILITIES) with the platform `id`; false for an unknown one. */
function can(id, ability) {
    if (!ABILITIES.includes(ability)) throw new Error(`unknown ability ${ability}`);
    const p = entry(id);
    return Boolean(p && p.can[ability] === true);
}

module.exports = { CATALOGUE, GROUPS, ABILITIES, entry, search, fold, nearestServer, entryOfDestination, limitsText, rerunsOf, captionsOf, CAPTION_WAYS, placeCount, offered, can };
