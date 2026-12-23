'use strict';
/**
 * Public streaming capability discovery for OpenRestream (Streaming Core order step 8): what this server accepts
 * (RTMP, WebRTC/WHIP and JSMPEG) and what it serves (WebRTC viewers, HTTP-FLV/MSE and JSMPEG), in the
 * streaming.capabilities@1 shape. It is anonymous metadata only: no stream/ingest key, no secret, no per-stream
 * offer or access grant. Endpoints come only from approved public configuration; when an origin cannot be offered
 * safely (localhost, IP, non-TLS WebRTC/WHIP port) the kind is still described without a URL.
 */
const { isIP } = require('node:net');
const PATH = '/api/v1/streaming/capabilities';
const REF = 'streaming.capabilities@1';
const OPTIONS_HEADERS = new Set(['accept', 'content-type']);

function publicHostname(host) {
    return typeof host === 'string' && !isIP(host) && host.length <= 253 &&
        !/\.(?:localhost|local|internal)$/i.test(host) &&
        host.split('.').length > 1 &&
        host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

const publicPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;

/** The configured public RTMP ingest URL, or null when its authority is not suitable for public advertisement. */
function publicRtmpUrl(rtmp) {
    if (!rtmp || !publicHostname(rtmp.publicHost) || !publicPort(rtmp.publicPort)) return null;
    const host = rtmp.publicHost.toLowerCase();
    return `rtmp://${host}${rtmp.publicPort === 1935 ? '' : ':' + rtmp.publicPort}/live`;
}

/** HTTPS/WSS origins are advertised only for a real public host on the TLS port 443 (no userinfo/query/path). */
function publicWebrtcOrigin(webrtc) {
    if (!webrtc || !publicHostname(webrtc.publicHost) || webrtc.publicPort !== 443) return null;
    return `https://${webrtc.publicHost.toLowerCase()}`;
}

/** Router capabilities, not claims about any active session's codecs. */
function routerCodecs(webrtc) {
    const rows = webrtc && webrtc.media && webrtc.media.mediaCodecs;
    const names = (Array.isArray(rows) ? rows : [])
        .map((c) => /^\w+\/([a-z0-9][a-z0-9.+-]{0,31})$/i.exec(String(c && c.mimeType || ''))?.[1]?.toLowerCase())
        .filter(Boolean);
    return [...new Set(names)].slice(0, 16);
}

function capabilities(config) {
    const codecs = routerCodecs(config && config.webrtc);
    const origin = publicWebrtcOrigin(config && config.webrtc);
    const rtmp = publicRtmpUrl(config && config.rtmp);
    const ingest = [];
    const web = { ...(codecs.length ? { codecs } : {}), enabled: true };
    ingest.push({ kind: 'webrtc', ...web, ...(origin ? { url: origin.replace(/^https:/, 'wss:') + '/b' } : {}) });
    ingest.push({ kind: 'whip', ...web, ...(origin ? { url: origin + '/whip' } : {}) });
    ingest.push({ kind: 'rtmp', ...(rtmp ? { url: rtmp } : {}), enabled: true });
    ingest.push({ kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], enabled: true });
    const egress = [
        { tech: 'webrtc', ...(codecs.length ? { codecs } : {}), latency_class: 'realtime', enabled: true },
        { tech: 'mse', latency_class: 'low', enabled: true },
        { tech: 'jsmpeg', codecs: ['mpeg1', 'mp2'], latency_class: 'low', enabled: true },
    ];
    return { service: 'openre', ingest, egress, transcode: { allowed: false, targets: [] } };
}

function contractRegistry(contracts) {
    try {
        const entry = contracts.resolve(REF);
        return entry && entry.id === 'streaming.capabilities' && /^1\./.test(entry.version) &&
            typeof contracts.validate === 'function' ? contracts : null;
    } catch { return null; }
}

function addPublicHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
}

/** Mount GET/HEAD/OPTIONS on the exact public resource before the credentialed /api/v1 middleware. */
function mountPublicCapabilities(app, { config, contracts = require('openvibe-contracts') }) {
    const registry = contractRegistry(contracts);
    const exact = (req, res, next, run) => req.path === PATH ? run() : next();
    function get(req, res, next) {
        return exact(req, res, next, () => {
            addPublicHeaders(res);
            const unavailable = () => res.set('Cache-Control', 'no-store').status(503)
                .json({ error: 'Streaming capabilities unavailable' });
            try {
                if (!registry) return unavailable();
                const doc = capabilities(config);
                if (registry.validate(REF, doc).valid !== true) return unavailable();
                return res.set('Cache-Control', 'public, max-age=60, must-revalidate').json(doc);
            } catch { return unavailable(); }
        });
    }
    app.route(PATH).head(get).get(get).options((req, res, next) => exact(req, res, next, () => {
        res.set('Cache-Control', 'no-store');
        const method = req.get('Access-Control-Request-Method');
        const headers = String(req.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        if ((method && method !== 'GET' && method !== 'HEAD') || headers.some((h) => !OPTIONS_HEADERS.has(h))) {
            return res.status(403).end();
        }
        addPublicHeaders(res);
        return res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
            .set('Access-Control-Allow-Headers', 'Accept, Content-Type').status(204).end();
    }));
}

module.exports = { PATH, REF, capabilities, mountPublicCapabilities };
