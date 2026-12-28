'use strict';
/**
 * The front page's pictures (plan 203: real screenshots and images), drawn from the real pages by
 * scripts/home-pictures.js and served from here at /pictures/<name>?v=<content hash>, so a new drawing is a new URL and
 * a hashed URL is cached for a year. Only the files listed below are served; any other name is a 404. A file that
 * cannot be read has no URL (and is tried again next time), so the front page leaves its picture out and shares the
 * network's card rather than failing or pointing at nothing.
 */
const fs = require('fs');
const path = require('path');
const { hashAsset } = require('openvibe-shared/assets');
const cache = require('openvibe-shared/cache-policy');

const DIR = path.join(__dirname, 'pictures');
const PICTURES = {
    'session-1280.webp': { type: 'image/webp', width: 1280, height: 640 },
    'session-390.webp': { type: 'image/webp', width: 390, height: 760 },
    'share.jpg': { type: 'image/jpeg', width: 1200, height: 630 },
};
const loaded = new Map();

function load(name) {
    if (!Object.prototype.hasOwnProperty.call(PICTURES, name)) return null;
    if (!loaded.has(name)) {
        let bytes;
        try { bytes = fs.readFileSync(path.join(DIR, name)); } catch { return null; }
        loaded.set(name, { ...PICTURES[name], bytes, hash: hashAsset(bytes) });
    }
    return loaded.get(name);
}

/** '/pictures/<name>?v=<hash>' (with `base` in front for an absolute URL), or null for a name that is not listed. */
function url(name, base = '') {
    const p = load(name);
    return p ? `${String(base).replace(/\/+$/, '')}/pictures/${name}?v=${p.hash}` : null;
}

/** The width and height a listed picture was drawn at. */
const size = (name) => (PICTURES[name] ? { width: PICTURES[name].width, height: PICTURES[name].height } : null);

/** GET /pictures/:name: a listed picture, immutable under its current hash, five minutes otherwise. */
function handler(req, res, next) {
    const p = load(req.params.name);
    if (!p) return next();
    res.set('Cache-Control', cache.assetHeaders(req.originalUrl, { hashed: req.query.v === p.hash }));
    res.set('Content-Type', p.type);
    return res.send(p.bytes);
}

module.exports = { url, size, handler, PICTURES };
