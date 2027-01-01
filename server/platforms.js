'use strict';
/**
 * The destination platforms OpenRestream supports, as one typed list for Live, the SDK and the site (plan new 66):
 *
 *   GET /api/v1/platforms → { platforms: [{ id, name, usual_server, channel_format, transports, controls }] }
 *
 * Public metadata only, like /api/v1/streaming/capabilities: no key or per-person data. `usual_server` is the
 * platform's usual ingest URL (null where each account has its own or there is none), `channel_format` describes the
 * channel_ref the store accepts (null when unused), `transports` are the destination protocols the platform takes,
 * and `controls` names the settings the platform itself keeps (OpenRestream sends the video and does not change them).
 */
const PATH = '/api/v1/platforms';
const PLATFORMS = Object.freeze([
    Object.freeze({
        id: 'twitch',
        name: 'Twitch',
        usual_server: 'rtmps://live.twitch.tv/app',
        channel_format: Object.freeze({
            label: 'channel name',
            pattern: '^[A-Za-z0-9_]{1,25}$',
            normalize: 'lowercase',
        }),
        transports: Object.freeze(['rtmp', 'rtmps']),
        controls: Object.freeze(['recording', 'visibility']),
    }),
    Object.freeze({
        id: 'youtube',
        name: 'YouTube',
        usual_server: 'rtmp://a.rtmp.youtube.com/live2',
        channel_format: Object.freeze({
            label: 'channel ID (UC…)',
            pattern: '^UC[A-Za-z0-9_-]{8,}$',
        }),
        transports: Object.freeze(['rtmp', 'rtmps']),
        controls: Object.freeze(['recording', 'visibility']),
    }),
    Object.freeze({
        id: 'kick',
        name: 'Kick',
        usual_server: null,
        channel_format: Object.freeze({
            label: 'channel name',
            pattern: '^[A-Za-z0-9_-]{1,40}$',
            normalize: 'lowercase',
        }),
        transports: Object.freeze(['rtmps']),
        controls: Object.freeze(['recording', 'visibility']),
    }),
    Object.freeze({
        id: 'robotstreamer',
        name: 'RobotStreamer',
        usual_server: null,
        channel_format: Object.freeze({
            label: 'robot id',
            pattern: '^[1-9][0-9]{0,11}$',
        }),
        transports: Object.freeze(['webrtc']),
        controls: Object.freeze([]),
        // Listed only while OPENRE_ROBOTSTREAMER is on (config.outputs.robotstreamer).
        setting: 'robotstreamer',
    }),
    Object.freeze({
        id: 'custom',
        name: 'Custom RTMP, RTMPS or SRT server',
        usual_server: null,
        channel_format: null,
        transports: Object.freeze(['rtmp', 'rtmps', 'srt']),
        controls: Object.freeze([]),
    }),
]);

/** The list, without the platforms whose setting is off (outputs = config.outputs). */
function platformsDocument(outputs = {}) {
    return { platforms: PLATFORMS.filter((p) => !p.setting || outputs[p.setting]).map(({ setting, ...p }) => p) };
}

function addPublicHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
}

/** Mount GET/HEAD/OPTIONS on the exact public resource before the credentialed /api/v1 middleware. */
function mountPublicPlatforms(app, outputs = {}) {
    const exact = (req, res, next, run) => req.path === PATH ? run() : next();
    function get(req, res, next) {
        return exact(req, res, next, () => {
            addPublicHeaders(res);
            res.set('Cache-Control', 'public, max-age=60, must-revalidate').json(platformsDocument(outputs));
        });
    }
    app.route(PATH).head(get).get(get).options((req, res, next) => exact(req, res, next, () => {
        res.set('Cache-Control', 'no-store');
        const method = req.get('Access-Control-Request-Method');
        const headers = String(req.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        if ((method && method !== 'GET' && method !== 'HEAD') || headers.some((h) => !['accept', 'content-type'].includes(h))) {
            return res.status(403).end();
        }
        addPublicHeaders(res);
        return res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
            .set('Access-Control-Allow-Headers', 'Accept, Content-Type').status(204).end();
    }));
}

module.exports = { PATH, PLATFORMS, platformsDocument, mountPublicPlatforms };
