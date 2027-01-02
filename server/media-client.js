'use strict';
/**
 * OpenVibe.Media recording requests: the same Media API v1 contract Live's recorder uses
 * (OpenVibe.Live server/media-client.js + server/streaming/recorder.js), cut down to the calls a
 * recording needs:
 *
 *   POST /api/v1/:app/vods                   { title, user_id?, managed_stream_id?, meta, visibility, clips_only } → { id }
 *   POST /api/v1/:app/vods/:id/ingest/rtmp   { rtmp_url }  → 202  (Media pulls the URL with its own ffmpeg)
 *   POST /api/v1/:app/vods/:id/finalize      → Media closes the recording, probes, thumbnails, fires vod.ready
 *   DELETE /api/v1/:app/vods/:id             → drop an empty shell / an ephemeral clips-only recording
 *   GET    /api/v1/:app/vods/:id             → what a rerun is checked against (public, ready; 404 once deleted)
 *   GET    /api/v1/:app/vods/:id/signed-url  → { url, expires_at }: the bytes a rerun plays (the app's own key only)
 *   GET    /api/v1/live/vods?user_id&managed_stream_id → the recordings OpenVibe.Live made of a slot (public only)
 *
 * The rtmp_url is the owning worker's loopback play URL (rtmp://127.0.0.1:<port>/live/<session id>):
 * no ingest key ever leaves OpenRestream. Media records and finalises; OpenRestream only asks.
 *
 * Auth: OpenRestream's Network service token (client credentials, audience openvibe.media). Media's VOD
 * routes take it as the write verb (media.object.upload, which also covers the delete of an empty
 * shell) in namespace live. With no client secret configured there is no token, and recording is off.
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');

class MediaError extends Error {
    constructor(message, status, body) { super(message); this.status = status || 0; this.body = body || null; }
}

function createMediaClient({ config, fetchImpl = globalThis.fetch, appId = config.media.appId, tokens: shared = null }) {
    const base = `${config.media.url}/api/v1/${encodeURIComponent(appId)}`;
    const tokens = shared || (config.oauth.clientSecret
        ? createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, audience: 'openvibe.media', fetch: fetchImpl })
        : null);
    const others = new Map();

    // A restore drill (OPENRE_DRILL) never asks Media for anything.
    const configured = config.media.enabled && !config.drill && Boolean(tokens);

    async function authHeader() {
        return tokens ? { Authorization: `Bearer ${await tokens.getToken()}` } : {};
    }

    async function request(method, path, { body, timeoutMs = 15000 } = {}) {
        const headers = { Accept: 'application/json', ...(await authHeader()) };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        let res;
        let text = '';
        try {
            res = await fetchImpl(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
            text = await res.text().catch(() => '');
        } catch (err) {
            throw new MediaError(`Media unreachable (${method} ${path}): ${err.message}`, 0, null);
        }
        let json = null;
        if (text) { try { json = JSON.parse(text); } catch { json = null; } }
        if (!res.ok) throw new MediaError((json && (json.error || json.detail)) || `Media ${res.status} on ${method} ${path}`, res.status, json);
        return json;
    }

    return {
        configured,
        appId,
        /** The same calls against another Media app (a record-only stream's recordings go to OpenVibe.Video's). */
        forApp(other) {
            if (!other || other === appId) return this;
            if (!others.has(other)) others.set(other, createMediaClient({ config, fetchImpl, appId: other, tokens }));
            return others.get(other);
        },
        createVod: async (fields) => await request('POST', '/vods', { body: fields }),
        ingestRtmp: async (vodId, rtmpUrl) => await request('POST', `/vods/${encodeURIComponent(vodId)}/ingest/rtmp`, { body: { rtmp_url: rtmpUrl } }),
        /** Media RTP ingest: allocate a local RTP/RTCP port pair Media listens on (Live server/streaming/recorder.js). */
        ingestRtpStart: async (vodId, { video, audio } = {}) => await request('POST', `/vods/${encodeURIComponent(vodId)}/ingest/rtp/start`, { body: { video, audio }, timeoutMs: 30000 }),
        ingestRtpStop: async (vodId) => await request('POST', `/vods/${encodeURIComponent(vodId)}/ingest/rtp/stop`, { timeoutMs: 30000 }),
        finalizeVod: async (vodId) => await request('POST', `/vods/${encodeURIComponent(vodId)}/finalize`, { timeoutMs: 30000 }),
        deleteVod: async (vodId) => await request('DELETE', `/vods/${encodeURIComponent(vodId)}`),
        /** Always on (workers/rerun.js): what Media says of a recording now (visibility, status), and a short-lived URL of its bytes. */
        getVod: async (vodId) => await request('GET', `/vods/${encodeURIComponent(vodId)}`),
        signedUrl: async (vodId, ttlS) => await request('GET', `/vods/${encodeURIComponent(vodId)}/signed-url?ttl=${Math.round(ttlS)}`),
        /** Always on (server/live-recordings.js): one Live user's public recordings of one slot, as Media lists them. */
        listVods: async ({ user_id: user, managed_stream_id: slot, order = 'newest', limit = 100 }) => await request('GET',
            `/vods?${new URLSearchParams({ user_id: String(user), managed_stream_id: String(slot), order, limit: String(limit) })}`, { timeoutMs: 5000 }),
        /**
         * Upload bytes as a Media object (canonical object API /api/v2/:app/objects, Live/Media:
         * docs/object-model.md): init → presigned PUT → complete. Used for live thumbnails under
         * the `live` namespace (grant media.object.upload ns live). Returns the object's public URL.
         */
        uploadObject: async ({ namespace, kind = 'image', visibility = 'public', mimeType, filename, bytes, metadata } = {}) => {
            const objectsBase = `${config.media.url}/api/v2/${encodeURIComponent(config.media.appId)}/objects`;
            const headers = { Accept: 'application/json', ...(await authHeader()), 'Content-Type': 'application/json' };
            const post = async (url, body) => {
                const res = await fetchImpl(url, { method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
                const text = await res.text().catch(() => '');
                let json = null;
                if (text) { try { json = JSON.parse(text); } catch { json = null; } }
                if (!res.ok) throw new MediaError((json && (json.error || json.detail)) || `Media ${res.status} on POST ${url}`, res.status, json);
                return json;
            };
            const init = await post(objectsBase, {
                kind, namespace, visibility, mime_type: mimeType, filename,
                size_bytes: bytes.length, metadata: { source: 'openre', ...(metadata || {}) },
            });
            const upload = init && init.upload;
            if (!upload || !upload.url) throw new MediaError('Media returned no upload URL for the object', 0, init);
            const put = await fetchImpl(upload.url, {
                method: upload.method || 'PUT',
                headers: { 'Content-Type': mimeType || 'application/octet-stream', 'Content-Length': String(bytes.length) },
                body: bytes,
                signal: AbortSignal.timeout(30000),
            });
            if (!put.ok) throw new MediaError(`Media object upload ${put.status}`, put.status, null);
            const done = await post(upload.complete_url);
            const object = (done && done.object) || done || {};
            return { id: object.id || init.id, url: object.public_url || object.publicUrl || null };
        },
    };
}

module.exports = { createMediaClient, MediaError };
