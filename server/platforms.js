'use strict';
/**
 * The one list of outside platforms for every OpenVibe site (design "One list of platforms"): the whole catalogue
 * (server/catalogue), each entry with what OpenVibe may do there.
 *
 *   GET /api/v1/platforms[?can=video,chat_read] → { abilities, platforms: [{ id, name, aka, kind, group, colour, can,
 *       channel, offered, usual_server, channel_format, transports, controls, shape, captions }] }
 *
 * Public metadata only, like /api/v1/streaming/capabilities: no key or per-person data. `can` holds every ability of
 * catalogue.ABILITIES as true or false; `?can=` keeps the entries that have all the named ones. `channel` is the
 * channel address (label, pattern, normalize, url with {channel}) or null; `offered` says whether this server's
 * destination form offers the place now (an entry that waits for its setting does not).
 * The four fields of the first list stay for its readers: `usual_server` (the platform's usual ingest URL, null where
 * each account has its own), `channel_format` (the channel the store accepts, null when unused), `transports` and
 * `controls` (the settings the platform itself keeps; OpenRestream sends the video and does not change them).
 * The answer carries an ETag and may be cached for a day; scripts/platforms-json.js writes the same list for
 * openvibe-sdk.
 */
const crypto = require('crypto');
const catalogue = require('./catalogue');
const { colourOf } = require('./ui/platforms');

const PATH = '/api/v1/platforms';
const TRANSPORT_ORDER = ['rtmp', 'rtmps', 'srt', 'webrtc'];

function describe(p, outputs) {
    const usual = p.servers.find((s) => s.area === 'auto') || p.servers[0] || null;
    const channel = p.channel ? { label: p.channel.label, pattern: p.channel.pattern, ...(p.channel.normalize ? { normalize: p.channel.normalize } : {}), url: p.channel.url } : null;
    return {
        id: p.id,
        name: p.name,
        aka: p.aka,
        kind: p.kind,
        group: p.group,
        colour: colourOf(p),
        can: Object.fromEntries(catalogue.ABILITIES.map((a) => [a, p.can[a] === true])),
        channel,
        offered: !p.setting || Boolean(outputs[p.setting]),
        usual_server: usual ? usual.url : null,
        channel_format: channel ? (({ url, ...f }) => f)(channel) : null,
        transports: [...p.protocols].sort((a, b) => TRANSPORT_ORDER.indexOf(a) - TRANSPORT_ORDER.indexOf(b)),
        controls: p.keeps || [],
        // The picture the platform likes: 'same' (as it is), 'upright' or 'square'.
        shape: p.shape || 'same',
        // How it takes live captions: 'embedded' (CEA-608 in the video), 'http' (a POST a line); [] for none.
        captions: catalogue.captionsOf(p.id).ways,
    };
}

/** The list, in catalogue order; `can` is a list of abilities every entry must have. */
function platformsDocument(outputs = {}, can = []) {
    const platforms = catalogue.CATALOGUE.map((p) => describe(p, outputs)).filter((p) => can.every((a) => p.can[a]));
    return { abilities: catalogue.ABILITIES, platforms };
}

/** `?can=video,chat_read` (or repeated) as a list; null when it names an ability that does not exist. */
function parseCan(q) {
    const list = [].concat(q === undefined ? [] : q).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
    return list.every((a) => catalogue.ABILITIES.includes(a)) ? [...new Set(list)] : null;
}

function addPublicHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Access-Control-Expose-Headers', 'ETag');
}

/** Mount GET/HEAD/OPTIONS on the exact public resource before the credentialed /api/v1 middleware. */
function mountPublicPlatforms(app, outputs = {}) {
    const bodies = new Map();   // one serialised answer (and its ETag) for each ?can= asked
    const exact = (req, res, next, run) => req.path === PATH ? run() : next();
    function get(req, res, next) {
        return exact(req, res, next, () => {
            addPublicHeaders(res);
            const can = parseCan(req.query.can);
            if (!can) {
                return res.status(400).set('Cache-Control', 'no-store').type('application/problem+json').send(JSON.stringify({
                    type: 'about:blank', title: 'Unknown ability', status: 400,
                    detail: `can takes ${catalogue.ABILITIES.join(', ')}`,
                }));
            }
            const key = can.slice().sort().join(',');
            if (!bodies.has(key)) {
                const text = JSON.stringify(platformsDocument(outputs, can));
                bodies.set(key, { text, etag: `"${crypto.createHash('sha256').update(text).digest('base64url').slice(0, 27)}"` });
            }
            const { text, etag } = bodies.get(key);
            res.set('Cache-Control', 'public, max-age=86400').set('ETag', etag).set('Vary', 'Accept-Encoding');
            // If-None-Match decides alone: a fetch() revalidating by hand also sends no-cache, which req.fresh reads as stale.
            const match = String(req.get('If-None-Match') || '').split(',').map((x) => x.trim().replace(/^W\//, ''));
            if (match.includes(etag) || match.includes('*')) return res.status(304).end();
            return res.type('application/json').send(text);
        });
    }
    app.route(PATH).head(get).get(get).options((req, res, next) => exact(req, res, next, () => {
        res.set('Cache-Control', 'no-store');
        const method = req.get('Access-Control-Request-Method');
        const headers = String(req.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        if ((method && method !== 'GET' && method !== 'HEAD') || headers.some((h) => !['accept', 'content-type', 'if-none-match'].includes(h))) {
            return res.status(403).end();
        }
        addPublicHeaders(res);
        return res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
            .set('Access-Control-Allow-Headers', 'Accept, Content-Type, If-None-Match').status(204).end();
    }));
}

module.exports = { PATH, platformsDocument, parseCan, mountPublicPlatforms };
