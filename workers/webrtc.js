'use strict';
/**
 * openre-webrtc — the WebRTC transport worker (unit openre-webrtc@<release>.service).
 *
 * One worker owns everything WebRTC (T4 decision 1: mediasoup is single-process, so WHIP ingest,
 * the SFU and viewer signaling cannot be split):
 *
 *   public   0.0.0.0:OPENRE_WEBRTC_PORT (9936 until the WebRTC cutover; Live's WHIP/SFU live on its
 *            app port 3000), SO_REUSEPORT so two generations listen during a drain:
 *              POST/OPTIONS   /whip/<key>          WHIP ingest (RFC 9725): offer → answer
 *              PATCH/DELETE   /whip/session/<id>   trickle ICE or ICE restart / end (ETag/If-Match,
 *                                                  the POST's Bearer, if any, is required again)
 *              WS upgrade     /b/<key>             browser broadcaster signaling (mediasoup-client)
 *              WS upgrade     /w/<session id>      viewer signaling, by playback id (never the key)
 *   internal 127.0.0.1:<egressPort>  the RTP egress API the restream worker, Media's RTP recorder and
 *            the thumbnail grabber use: GET /rtp/<session id>?vport&aport returns the SDP a pulling
 *            ffmpeg reads (a PlainRTP consumer per producer sends RTP to those ports); DELETE
 *            /rtp/<session id>/<transport id> closes one. Port from OPENRE_WEBRTC_INTERNAL_PORT_*.
 *
 * Admission is exactly the other workers': resolveIngestKey with protocol 'webrtc' (one open session
 * per definition), maxPublishersPerWorker, never while draining. A session goes live when media
 * flows — ICE connects for WHIP (Live's whip-handler rule), the first video producer for a browser
 * broadcaster — and ends on DELETE, ICE failure past its grace, broadcast WS close, when its last
 * producer closes, or on the coordinator's end/drain/lost signals.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const { createWorkerRuntime } = require('./runtime');
const { createSfu, egressCodec } = require('./webrtc/sfu');
const sdpTool = require('./webrtc/sdp');
const { createSignaling } = require('./webrtc/signaling');
const { createThumbnailer } = require('./thumbnails');
const { rtpInputArgs } = require('./restream/ffmpeg-args');
const { createMediaClient } = require('../server/media-client');
const { holdOf } = require('../server/hold');
const { createLiveFeeds } = require('./webrtc/live-feed');
const { createRtpHold } = require('./webrtc/rtp-hold');

const WHIP_KEY_RE = /^\/whip\/([^/]+)\/?$/;
const WHIP_SESSION_RE = /^\/whip\/session\/([0-9a-f]{16,})\/?$/;
const MAX_BODY = 1 * 1024 * 1024;
const ICE_GRACE_MS = 15000;
const PRODUCER_GONE_GRACE_MS = 2000;

const WHIP_CORS = Object.freeze({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-Match',
    'Access-Control-Expose-Headers': 'Location, X-WHIP-ERROR, ETag, WWW-Authenticate',
    'Access-Control-Max-Age': '86400',
    'Cross-Origin-Resource-Policy': 'cross-origin',
});

/** Bind the first free loopback port in [min, max] (skipping `skip`). */
function listenInRange(server, min, max, skip = new Set()) {
    return new Promise((resolve, reject) => {
        let port = min;
        const tryNext = () => {
            while (skip.has(port)) port++;
            if (port > max) { reject(new Error(`no free loopback port in ${min}-${max}`)); return; }
            const onError = (err) => {
                server.removeListener('listening', onListening);
                if (err.code === 'EADDRINUSE' || err.code === 'EACCES') { port++; tryNext(); } else reject(err);
            };
            const onListening = () => { server.removeListener('error', onError); resolve(server.address().port); };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, '127.0.0.1');
        };
        tryNext();
    });
}

/** A free UDP port (best effort: bound then released, so ffmpeg can take it and its +1 for RTCP). */
function freeUdpPort() {
    return new Promise((resolve, reject) => {
        const s = dgram.createSocket('udp4');
        s.once('error', reject);
        s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
}
async function allocateUdpPortPair() {
    const p = await freeUdpPort();
    return p % 2 === 0 ? p : await freeUdpPort();
}

function readBody(req, limit = MAX_BODY) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); return; } chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function createWebrtc({ rt, log = console, exit = (code) => process.exit(code), spawnImpl, fetchImpl = globalThis.fetch, sfuImpl }) {
    const { store, config } = rt;
    const w = config.webrtc;

    const sfu = sfuImpl || createSfu({ config, log });
    const media = createMediaClient({ config, fetchImpl });
    const thumbnails = createThumbnailer({ config, log, ...(spawnImpl ? { spawnImpl } : {}), media });

    /** sessionId → session record */
    const sessions = new Map();
    let pendingEnds = 0;
    let publicServer = null;
    let egressServer = null;
    let endpoints = null;
    let signaling = null;

    const actor = () => `worker:${runtime.me && runtime.me.id}`;
    function safe(promise, what) {
        return Promise.resolve(promise).catch((err) => log.error(`[webrtc] ${what}: ${err && (err.stack || err.message) || err}`));
    }

    // ── Admission ───────────────────────────────────────────────
    async function admit(key, mode) {
        if (runtime.draining || !runtime.me || runtime.me.state !== 'ready') return { error: 'generation not taking sessions' };
        if (sessions.size >= w.maxPublishersPerWorker) return { error: 'worker full' };
        const r = await store.definitions.resolveIngestKey(key, 'webrtc');
        if (r.error) return { error: r.error };
        const a = await admitDefinition(r.definition, r.key, mode);
        if (a.error) return a;
        return { sessionId: a.sess.sessionId, definitionId: r.definition.id, hint: r.key.hint, peerId: `bc-${a.sess.sessionId}` };
    }

    /** A session for `definition` on this generation (a key's, or Live's feed with no key; `protocol` as it reached Live). */
    async function admitDefinition(definition, key = null, mode = 'feed', protocol = 'webrtc') {
        if (runtime.draining || !runtime.me || runtime.me.state !== 'ready') return { error: 'generation not taking sessions' };
        if (sessions.size >= w.maxPublishersPerWorker) return { error: 'worker full' };
        const a = await store.sessions.admit({ definition, key, protocol, worker: runtime.me, source: mode === 'feed' ? 'live_feed' : null });
        if (a.error) return { error: a.error };
        const sess = {
            sessionId: a.session.id, definitionId: definition.id, hint: key ? key.hint : null, mode,
            ended: false, endReason: null, live: false, createdAt: Date.now(),
            whip: new Map(), producers: new Set(), egress: new Map(),
            thumbTimer: null, timers: new Set(),
        };
        sessions.set(sess.sessionId, sess);
        return { sess };
    }

    function timer(sess, fn, ms) {
        const t = setTimeout(() => { sess.timers.delete(t); fn(); }, ms);
        t.unref?.();
        sess.timers.add(t);
        return t;
    }

    async function goLive(sess) {
        if (sess.live || sess.ended) return;
        sess.live = true;
        const t = await store.sessions.transition(sess.sessionId, 'live', { reason: 'media_flowing', actor: actor() });
        if (!t.ok) {
            log.warn(`[webrtc] session ${sess.sessionId} could not go live (${t.code}); closing`);
            sess.endReason = 'coordinator_failed';
            await endSession(sess.sessionId, 'coordinator_failed');
        }
    }

    async function endSession(sessionId, reason) {
        const sess = sessions.get(sessionId);
        if (sess) { sess.endReason = reason; await endSessionRecord(sess, reason); return true; }
        pendingEnds++;
        try { await store.sessions.finish(sessionId, { reason, actor: actor() }); } finally { pendingEnds--; }
        if (runtime.draining) runtime.exitWhenIdle();
        return false;
    }

    async function endSessionRecord(sess, reason) {
        if (sess.ended) return;
        sess.ended = true;
        sessions.delete(sess.sessionId);
        pendingEnds++;
        try {
            for (const t of sess.timers) clearTimeout(t);
            sess.timers.clear();
            for (const id of sess.whip.keys()) mediaQuiet.delete(id);
            if (sess.thumbTimer) clearInterval(sess.thumbTimer);
            if (sess.relay) sess.relay.close();
            if (sess.reader) sess.reader.close();
            for (const e of sess.egress.values()) { for (const tid of e.transportIds) { try { sfu.closePlainConsumer(sess.sessionId, tid); } catch { /* gone */ } } }
            sess.egress.clear();
            sfu.closeSession(sess.sessionId);
            await store.sessions.finish(sess.sessionId, { reason, actor: actor() });
            log.log(`[webrtc] session ${sess.sessionId} ended (${reason})`);
        } finally {
            pendingEnds--;
        }
        if (runtime.draining) runtime.exitWhenIdle();
    }

    // ── WHIP ────────────────────────────────────────────────────
    function whipHeaders(req, resourceId, etag) {
        const host = req.headers.host || `${w.publicHost}:${w.publicPort}`;
        return {
            ...WHIP_CORS,
            Location: `https://${host}/whip/session/${resourceId}`,
            ETag: etag,
        };
    }

    /** A new entity-tag per ICE session (RFC 9725 §4.3: it changes on every ICE restart). */
    const newIceEtag = () => `"${crypto.randomBytes(8).toString('hex')}"`;
    const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
    const bearerOf = (req) => {
        const auth = req.headers.authorization;
        return auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    };

    function sendWhipError(res, status, code, message) {
        const headers = { ...WHIP_CORS, 'content-type': 'application/json', 'X-WHIP-ERROR': code };
        // RFC 9725 §4.5: a 401 tells the client how to authenticate (the same scheme the endpoint takes).
        if (status === 401) headers['WWW-Authenticate'] = 'Bearer';
        res.writeHead(status, headers);
        res.end(JSON.stringify({ error: message, error_code: code }));
    }

    async function handleWhipPost(req, res, key) {
        const bearer = bearerOf(req);
        if (bearer && bearer !== key) return sendWhipError(res, 401, 'bearer_mismatch', 'Bearer token does not match stream key');
        let offerText;
        try { offerText = await readBody(req); } catch { return sendWhipError(res, 413, 'body_too_large', 'Offer too large'); }
        if (req.headers['content-type'] && /json/.test(req.headers['content-type'])) {
            try { offerText = JSON.parse(offerText).sdp; } catch { return sendWhipError(res, 400, 'invalid_sdp', 'Invalid JSON body'); }
        }
        if (!offerText || typeof offerText !== 'string') return sendWhipError(res, 400, 'missing_sdp', 'Missing SDP offer in request body');

        let offerSdp;
        try { offerSdp = sdpTool.parse(offerText); } catch { return sendWhipError(res, 400, 'invalid_sdp', 'Invalid SDP offer'); }

        const adm = await admit(key, 'whip');
        if (adm.error) return sendWhipError(res, adm.error === 'worker full' ? 503 : 409, adm.error, `Publish refused: ${adm.error}`);
        const sess = sessions.get(adm.sessionId);
        const resourceId = crypto.randomBytes(16).toString('hex');
        const peerId = `whip-${resourceId}`;

        let transportInfo;
        try {
            transportInfo = await sfu.createTransport(sess.sessionId, peerId, { iceConsentTimeout: 0 });
        } catch (err) {
            log.warn(`[webrtc] WHIP transport failed for ${sess.sessionId}: ${err.message}`);
            await endSessionRecord(sess, 'transport_creation_failed');
            return sendWhipError(res, 502, 'transport_creation_failed', 'WHIP transport creation failed');
        }
        const transport = transportInfo.transport;

        try {
            await sfu.connectTransport(sess.sessionId, peerId, transportInfo.id, sdpTool.extractDtlsParameters(offerSdp));
        } catch (err) {
            log.warn(`[webrtc] WHIP DTLS failed for ${sess.sessionId}: ${err.message}`);
            await endSessionRecord(sess, 'dtls_negotiation_failed');
            return sendWhipError(res, 502, 'dtls_negotiation_failed', 'DTLS negotiation failed');
        }

        const routerCaps = await sfu.getRouterCapabilities(sess.sessionId);
        const producersByKind = {};
        for (const [mediaIndex, m] of (offerSdp.media || []).entries()) {
            if (m.port === 0) continue;
            let rtpParams;
            try { rtpParams = sdpTool.extractRtpParameters(m, routerCaps, mediaIndex); } catch (err) {
                if (err.code === 'invalid_rtp_encoding') { await endSessionRecord(sess, 'invalid_rtp_encoding'); return sendWhipError(res, 400, 'invalid_rtp_encoding', `Invalid RTP encoding for ${m.type}`); }
                throw err;
            }
            if (!rtpParams || rtpParams.codecs.length === 0) continue;
            let produced;
            try { produced = await sfu.produce(sess.sessionId, peerId, transportInfo.id, m.type, rtpParams); } catch (err) {
                log.warn(`[webrtc] WHIP producer failed for ${sess.sessionId}: ${err.message}`);
                await endSessionRecord(sess, 'producer_creation_failed');
                return sendWhipError(res, 502, 'producer_creation_failed', 'Failed to create media producer');
            }
            producersByKind[m.type] = produced.producer;
            sess.producers.add(produced.id);
        }
        if (Object.keys(producersByKind).length === 0) {
            await endSessionRecord(sess, 'no_compatible_codecs');
            return sendWhipError(res, 406, 'no_compatible_codecs', 'No compatible codecs — router supports VP8, H264, Opus.');
        }

        let answer;
        try { answer = sdpTool.buildSdpAnswer(transportInfo, offerSdp, producersByKind, { fallbackAddress: w.media.announcedIp || '127.0.0.1' }); } catch (err) {
            log.error(`[webrtc] SDP answer failed for ${sess.sessionId}: ${err.message}`);
            await endSessionRecord(sess, 'answer_generation_failed');
            return sendWhipError(res, 500, 'answer_generation_failed', 'Failed to generate SDP answer');
        }

        watchMedia(sess, resourceId, transport);
        // Thumbnails for a WHIP publisher too (11-30: a robot's camera on its owner's Live channel had no picture and no AI
        // description: the grabber only ever started for a browser broadcaster's /b/ socket).
        startThumbnails(sess);

        const remoteUfrag = offerSdp.iceUfrag || ((offerSdp.media || []).find((m) => m.iceUfrag) || {}).iceUfrag || null;
        sess.whip.set(resourceId, {
            peerId, transportId: transportInfo.id, iceReady: false, iceGraceTimer: null, iceFailTimer: null,
            // The resource's own state: the ICE session's entity-tag, the client's current ICE
            // username fragment, and the key's hash — a client that authenticated with a Bearer
            // must send it again on PATCH/DELETE; any Bearer sent must be the key.
            etag: newIceEtag(), remoteUfrag, keyHash: sha256(key), bearerRequired: Boolean(bearer),
        });

        // The session goes live when media flows: ICE connected (Live's whip-handler rule).
        transport.on('icestatechange', (state) => {
            const entry = sess.whip.get(resourceId);
            if (!entry) return;
            if (state === 'failed') { clearTimeout(entry.iceFailTimer); safe(endSession(sess.sessionId, 'ice_failed'), 'ice failed end'); return; }
            if (state === 'disconnected') {
                clearTimeout(entry.iceGraceTimer);
                entry.iceGraceTimer = setTimeout(() => { if (sess.whip.has(resourceId) && !sess.live) safe(endSession(sess.sessionId, 'ice_disconnected'), 'ice grace end'); }, ICE_GRACE_MS);
                entry.iceGraceTimer.unref?.();
                return;
            }
            if (state === 'connected' || state === 'completed') {
                clearTimeout(entry.iceGraceTimer);
                if (mediaQuiet.has(resourceId)) mediaQuiet.get(resourceId).resume();
                if (!entry.iceReady) { entry.iceReady = true; safe(goLive(sess), 'go live'); }
            }
        });
        transport.on('dtlsstatechange', (state) => {
            if ((state === 'closed' || state === 'failed') && sess.whip.has(resourceId)) safe(endSession(sess.sessionId, 'dtls_closed'), 'dtls end');
        });

        log.log(`[webrtc] WHIP session ${sess.sessionId} accepted for ${sess.definitionId} (key …${sess.hint}), ${Object.keys(producersByKind).length} producer(s)`);
        res.writeHead(201, { 'content-type': 'application/sdp', ...whipHeaders(req, resourceId, sess.whip.get(resourceId).etag) });
        res.end(answer);
    }

    /**
     * A WHIP publisher that vanished without a DELETE (2026-11-30: a robot unplugged mid-stream) never said goodbye, and
     * with ICE consent checks off its transport never goes 'disconnected': the session stayed live, its lease kept
     * renewing, and the robot's next POST was refused as a duplicate publisher until someone ended it by hand. The
     * transport's RTP bytes received are read every few seconds (a producer's own byteCount barely moves for a WHIP
     * stream: 32 bytes while video flowed, in the e2e run); none for w.mediaStallMs ends the session.
     */
    const mediaQuiet = new Map();   // WHIP resource id → { pause, resume }
    const RESTART_PAUSE_MS = 60000;
    const MEDIA_ARM_BYTES = 2000;
    function watchMedia(sess, resourceId, transport) {
        const stallMs = Math.max(1000, Number(w.mediaStallMs) || 20000);
        const everyMs = Math.min(5000, Math.max(250, Math.floor(stallMs / 4)));
        let lastBytes = -1;
        let quietSince = 0;
        let pausedUntil = 0;
        let armed = false;
        // An ICE restart (a phone moving networks) stops the RTP while the client is plainly alive: the count waits until
        // ICE connects again (at most RESTART_PAUSE_MS), then starts over.
        mediaQuiet.set(resourceId, {
            pause: () => { pausedUntil = Date.now() + RESTART_PAUSE_MS; quietSince = 0; },
            resume: () => { pausedUntil = 0; quietSince = 0; },
        });
        const check = async () => {
            if (sess.ended || !sess.whip.has(resourceId)) { mediaQuiet.delete(resourceId); return; }
            let bytes = lastBytes;
            try {
                for (const s of await transport.getStats()) bytes = Number(s.rtpBytesReceived ?? s.bytesReceived ?? 0);
            } catch { /* the transport closed: the session's own end follows */ }
            // Only a publisher that has sent media can stall: one that never did is ICE's business (ice_failed).
            // Media moving again ends an ICE restart's pause (a transport that stayed connected never says so again). The
            // watch arms once MEDIA_ARM_BYTES of RTP have arrived: a camera passes that in well under a second, and a
            // publisher that never sent real media is ICE's business.
            if (bytes !== lastBytes) { lastBytes = bytes; quietSince = 0; pausedUntil = 0; if (bytes >= MEDIA_ARM_BYTES) armed = true; }
            else if (!armed || Date.now() < pausedUntil) quietSince = 0;
            else if (!quietSince) quietSince = Date.now();
            else if (Date.now() - quietSince >= stallMs) {
                log.log(`[webrtc] WHIP session ${sess.sessionId}: no media for ${Math.round(stallMs / 1000)} s; ending it`);
                mediaQuiet.delete(resourceId);
                return safe(endSession(sess.sessionId, 'media_stalled'), 'media stall end');
            }
            timer(sess, check, everyMs);
        };
        timer(sess, check, everyMs);
    }

    function findWhip(resourceId) {
        for (const sess of sessions.values()) {
            const entry = sess.whip.get(resourceId);
            if (entry) return { sess, entry };
        }
        return null;
    }

    /** RFC 9725 §4.5: the resource accepts the Bearer the endpoint did, and only that. */
    function whipResourceAuthorized(req, entry) {
        const bearer = bearerOf(req);
        if (!bearer) return !entry.bearerRequired;
        return crypto.timingSafeEqual(sha256(bearer), entry.keyHash);
    }

    /**
     * Trickle ICE / ICE restart (RFC 9725 §4.3, RFC 8840 fragments). The transport is ICE-lite, so
     * trickled candidates are acknowledged and discarded: the client's connectivity checks reach
     * the transport's own candidates (sent in the answer) and mediasoup learns the client's address
     * from them. New ICE credentials in the fragment are an ICE restart: the transport gets new
     * credentials, answered 200 with them (and the ICE attributes the client's fragment carried) and
     * a new ETag; the session stays up either way. Every PATCH must carry If-Match (428 without one).
     */
    async function handleWhipPatch(req, res, resourceId) {
        const found = findWhip(resourceId);
        if (!found) return sendWhipError(res, 404, 'session_not_found', 'Session not found');
        const { sess, entry } = found;
        if (!whipResourceAuthorized(req, entry)) return sendWhipError(res, 401, 'unauthorized', 'Bearer token required for this resource');
        if (!/^application\/trickle-ice-sdpfrag\s*(;|$)/i.test(req.headers['content-type'] || '')) {
            return sendWhipError(res, 415, 'unsupported_media_type', 'PATCH body must be application/trickle-ice-sdpfrag');
        }
        // RFC 9725 §4.3.1: a PATCH on a WHIP resource MUST carry If-Match, so a missing one is 428
        // (not 412: the client never named an ICE session to condition on). '*' and the current
        // ETag both name the one in force.
        const ifMatch = (req.headers['if-match'] || '').trim();
        if (!ifMatch) return sendWhipError(res, 428, 'precondition_required', 'If-Match is required on a WHIP resource (RFC 9725 §4.3.1)');
        if (ifMatch !== '*' && ifMatch !== entry.etag) return sendWhipError(res, 412, 'etag_mismatch', 'If-Match does not name the current ICE session');
        let body;
        try { body = await readBody(req); } catch { return sendWhipError(res, 413, 'body_too_large', 'Fragment too large'); }
        let frag;
        try { frag = sdpTool.parseIceFragment(body); } catch { return sendWhipError(res, 400, 'invalid_sdpfrag', 'Invalid trickle-ice-sdpfrag'); }

        if (frag.ufrag && frag.pwd && frag.ufrag !== entry.remoteUfrag) {
            let iceParameters;
            try { iceParameters = await sfu.restartIce(sess.sessionId, entry.peerId, entry.transportId); } catch (err) {
                log.warn(`[webrtc] WHIP ICE restart failed for ${sess.sessionId}: ${err.message}`);
                return sendWhipError(res, 500, 'ice_restart_failed', 'ICE restart failed');
            }
            if (!sess.whip.has(resourceId)) return sendWhipError(res, 404, 'session_not_found', 'Session not found');
            entry.remoteUfrag = frag.ufrag;
            entry.etag = newIceEtag();
            log.log(`[webrtc] WHIP ICE restart for ${sess.sessionId}`);
            if (mediaQuiet.has(resourceId)) mediaQuiet.get(resourceId).pause();
            res.writeHead(200, { ...WHIP_CORS, 'content-type': 'application/trickle-ice-sdpfrag', ETag: entry.etag });
            return res.end(sdpTool.buildIceFragment(iceParameters, frag));
        }
        res.writeHead(204, WHIP_CORS);
        res.end();
    }

    async function handleWhipDelete(req, res, resourceId) {
        const found = findWhip(resourceId);
        if (!found) return sendWhipError(res, 404, 'session_not_found', 'Session not found');
        if (!whipResourceAuthorized(req, found.entry)) return sendWhipError(res, 401, 'unauthorized', 'Bearer token required for this resource');
        await endSession(found.sess.sessionId, 'whip_delete');
        res.writeHead(200, WHIP_CORS);
        res.end();
    }

    // ── RTP egress (loopback) ───────────────────────────────────
    async function describeEgress(sess) {
        const caps = await sfu.getRouterCapabilities(sess.sessionId);
        const out = { video: null, audio: null };
        for (const kind of ['video', 'audio']) {
            const p = sfu.findProducerByKind(sess.sessionId, kind);
            if (!p) continue;
            const prod = sfu.getProducers(sess.sessionId).find(x => x.id === p.id);
            if (prod && prod.paused) continue;
            // The producer's own codec (a robot's camera sends H.264, a browser VP8), not always VP8.
            out[kind] = egressCodec(caps.codecs, kind, prod && prod.mimeType);
        }
        return out;
    }

    // vport and aport: the pulling side's RTP ports (RTCP on the next). Either may be left out: an audio-only tap (12-05:
    // Live's AI listener transcribing a robot's speech) asks for aport alone and needs no camera.
    // With the hold (sess.relay), the consumers send to the relay's ports for this output, and the relay on to its ffmpeg.
    async function openEgress(sess, { vport, aport }, handle) {
        const videoProducer = vport ? sfu.findProducerByKind(sess.sessionId, 'video') : null;
        if (vport && !videoProducer) return { error: 'no video producer yet' };
        const audioProducer = aport ? sfu.findProducerByKind(sess.sessionId, 'audio') : null;
        if (!vport && !audioProducer) return { error: 'no audio producer yet' };
        const to = sess.relay
            ? await sess.relay.open(handle, { video: videoProducer ? vport : 0, audio: audioProducer ? aport : 0 })
            : { video: { port: vport, rtcpPort: vport + 1 }, audio: { port: aport, rtcpPort: aport + 1 } };
        try {
            const { video, audio } = await consumeTo(sess, to, { video: videoProducer, audio: audioProducer }, handle);
            const transportIds = [...(video ? [video.transportId] : []), ...(audio ? [audio.transportId] : [])];
            const sdp = sdpTool.buildEgressSdp({ video: video ? { ...video, port: vport } : null, audio: audio ? { ...audio, port: aport } : null });
            return { sdp, transports: transportIds, video, audio, relayed: sess.relay ? to : null };
        } catch (err) {
            if (sess.relay) sess.relay.remove(handle);
            throw err;
        }
    }

    /** One plain consumer a kind, sending to `to[kind]` (an output's ffmpeg, or the relay in front of it). */
    async function consumeTo(sess, to, producers, handle) {
        const out = { video: null, audio: null };
        try {
            for (const kind of ['video', 'audio']) {
                if (!producers[kind] || !to[kind]) continue;
                out[kind] = await sfu.createPlainConsumer(sess.sessionId, producers[kind].id, { remoteIp: '127.0.0.1', remotePort: to[kind].port, remoteRtcpPort: to[kind].rtcpPort });
                if (sess.relay) sess.relay.describe(handle, kind, out[kind]);
            }
        } catch (err) {
            for (const c of Object.values(out)) if (c) { try { sfu.closePlainConsumer(sess.sessionId, c.transportId); } catch { /* gone */ } }
            throw err;
        }
        return out;
    }

    /**
     * A held session's source is back from a new sender (new producers): every output's relay gets consumers of the new
     * ones, the old consumers closed, so each output goes on with the same ffmpeg (the relay keeps its SSRC and numbers).
     */
    async function refeed(sess) {
        const producers = { video: sfu.findProducerByKind(sess.sessionId, 'video'), audio: sfu.findProducerByKind(sess.sessionId, 'audio') };
        for (const [handle, e] of [...sess.egress]) {
            if (!e.relayed || sess.ended) continue;
            for (const tid of e.transportIds) { try { sfu.closePlainConsumer(sess.sessionId, tid); } catch { /* gone */ } }
            try {
                const c = await consumeTo(sess, e.relayed, producers, handle);
                e.transportIds = Object.values(c).filter(Boolean).map((x) => x.transportId);
            } catch (err) { e.transportIds = []; log.warn(`[webrtc] session ${sess.sessionId}: an output's new consumer failed: ${err.message}`); }
        }
    }

    /**
     * The hold (config.hold, the stream's own minutes and colours): a session whose source stopped without an end stays
     * live on the card for the stream's minutes, then ends 'source_lost'. An end asked for (end_requested) ends at once.
     */
    function withHold(sess, definition) {
        const hold = config.hold.enabled ? holdOf(definition) : null;
        if (sess.relay) { if (hold) sess.hold = hold; return; }   // a comeback: the choice read again, the same relay
        if (!hold || hold.minutes <= 0) return;
        sess.hold = hold;
        sess.relay = createRtpHold({ sessionId: sess.sessionId, config, log, ...(spawnImpl ? { spawnImpl } : {}),
            look: () => ({ background: sess.hold.background, text: sess.hold.text }), askKeyframe: () => sfu.requestEgressKeyframes(sess.sessionId),
            onSource: () => safe(sourceBack(sess), 'hold comeback') });
    }

    async function sourceLost(sess) {
        if (!sess.relay || sess.held || sess.ended) return;
        const minutes = sess.hold.minutes;
        if (minutes <= 0) return await endSession(sess.sessionId, 'feed_stopped');   // switched off since it came back
        sess.held = { since: Date.now(), timer: timer(sess, () => safe(endSession(sess.sessionId, 'source_lost'), 'hold end'), minutes * config.hold.minuteMs) };
        sess.relay.lost();
        log.log(`[webrtc] session ${sess.sessionId}: source lost, held for ${minutes} min`);
        await store.sessions.setSourceLost(sess.sessionId, true);
    }

    async function sourceBack(sess) {
        if (!sess.held || sess.ended) return;   // once: the relay (an output on the source again) or the feed's watch (RTP, no output)
        clearTimeout(sess.held.timer);
        sess.timers.delete(sess.held.timer);
        sess.held = null;
        sess.relay.back();
        log.log(`[webrtc] session ${sess.sessionId}: source is back`);
        await store.sessions.setSourceLost(sess.sessionId, false);
    }

    function handleEgressHttp(req, res) {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        const get = /^\/rtp\/(ses_[0-9A-HJKMNP-TV-Z]{26})\/?$/.exec(url.pathname);
        const describe = /^\/rtp\/(ses_[0-9A-HJKMNP-TV-Z]{26})\/describe$/.exec(url.pathname);
        const del = /^\/rtp\/(ses_[0-9A-HJKMNP-TV-Z]{26})\/([a-f0-9]+)\/?$/.exec(url.pathname);
        const relayed = /^\/feed\/(ses_[0-9A-HJKMNP-TV-Z]{26})\.(flv|ts)$/.exec(url.pathname);
        safe((async () => {
            if (req.method === 'POST' && url.pathname === '/feed') {
                if (!config.liveFeed.enabled) return json(404, { error: 'live_feed_off' });
                let feed;
                try { feed = JSON.parse(await readBody(req, 64 * 1024)); } catch { return json(400, { error: 'invalid JSON' }); }
                const r = await feeds.take(feed);
                return json(r.status, r.body);
            }
            // Live's one feed from its FLV or MPEG-TS copy (workers/webrtc/live-feed.js): the session's playback here.
            if (req.method === 'GET' && relayed) {
                const sess = sessions.get(relayed[1]);
                const kind = relayed[2] === 'flv' ? 'flv' : 'mpegts';
                if (!sess || sess.ended || !sess.reader || sess.feed.source.kind !== kind) return json(404, { error: 'session_not_found' });
                res.writeHead(200, { 'content-type': kind === 'flv' ? 'video/x-flv' : 'video/mp2t', 'cache-control': 'no-store' });
                res.flushHeaders();   // the reader opens now, not at the source's first byte
                return sess.reader.subscribe(res);
            }
            if (req.method === 'GET' && describe) {
                const sess = sessions.get(describe[1]);
                if (!sess) return json(404, { error: 'session_not_found' });
                return json(200, await describeEgress(sess));
            }
            if (req.method === 'GET' && get) {
                const sess = sessions.get(get[1]);
                if (!sess) return json(404, { error: 'session_not_found' });
                const vport = Number(url.searchParams.get('vport')) || 0;
                const aport = Number(url.searchParams.get('aport')) || 0;
                const port = (n) => Number.isInteger(n) && n >= 1024 && n < 65535;
                if (!port(vport) && !port(aport)) return json(400, { error: 'vport or aport required' });
                if ((vport && !port(vport)) || (aport && !port(aport))) return json(400, { error: 'ports must be 1024-65534' });
                try {
                    const handle = crypto.randomBytes(8).toString('hex');
                    const r = await openEgress(sess, { vport, aport }, handle);
                    if (r.error) return json(404, { error: r.error });
                    if (sess.ended) { if (sess.relay) sess.relay.remove(handle); return json(404, { error: 'session_not_found' }); }
                    sess.egress.set(handle, { transportIds: r.transports, at: Date.now(), relayed: r.relayed });
                    return json(200, { handle, sdp: r.sdp, transports: r.transports });
                } catch (err) { return json(502, { error: err.message }); }
            }
            if (req.method === 'DELETE' && del) {
                const sess = sessions.get(del[1]);
                if (!sess) return json(404, { error: 'session_not_found' });
                const handle = del[2];
                const e = sess.egress.get(handle);
                if (e) { for (const tid of e.transportIds) { try { sfu.closePlainConsumer(sess.sessionId, tid); } catch { /* gone */ } } sess.egress.delete(handle); }
                if (sess.relay) sess.relay.remove(handle);
                return json(200, { ok: true });
            }
            return json(404, { error: 'not_found' });
        })(), 'egress request');
    }

    // ── Thumbnails ──────────────────────────────────────────────
    function startThumbnails(sess) {
        if (!thumbnails.enabled || sess.thumbTimer) return;
        const grab = async () => {
            if (sess.ended) return;
            try {
                const producer = sfu.findProducerByKind(sess.sessionId, 'video');
                if (!producer) return;
                const port = await allocateUdpPortPair();
                const video = await sfu.createPlainConsumer(sess.sessionId, producer.id, { remoteIp: '127.0.0.1', remotePort: port, remoteRtcpPort: port + 1 });
                const sdpPath = path.join(os.tmpdir(), `openre-thumb-${sess.sessionId}-${video.transportId}.sdp`);
                fs.writeFileSync(sdpPath, sdpTool.buildEgressSdp({ video: { ...video, port } }), 'utf8');
                let buffer = null;
                try { buffer = await thumbnails.capture(rtpInputArgs(sdpPath)); } finally {
                    try { sfu.closePlainConsumer(sess.sessionId, video.transportId); } catch { /* gone */ }
                    try { fs.unlinkSync(sdpPath); } catch { /* gone */ }
                }
                if (buffer) await thumbnails.publish(store, sess.sessionId, buffer, { protocol: 'webrtc' });
            } catch (err) { log.warn(`[webrtc] thumbnail ${sess.sessionId}: ${err.message}`); }
        };
        sess.thumbTimer = setInterval(() => safe(grab(), 'thumbnail'), w.thumbnails.intervalMs);
        sess.thumbTimer.unref?.();
        safe(grab(), 'thumbnail');
    }

    // ── HTTP servers ────────────────────────────────────────────
    function handleRequest(req, res) {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/whip' || url.pathname.startsWith('/whip/')) {
            if (req.method === 'OPTIONS') { res.writeHead(204, WHIP_CORS); return res.end(); }
            const kMatch = WHIP_KEY_RE.exec(url.pathname);
            const sMatch = WHIP_SESSION_RE.exec(url.pathname);
            if (req.method === 'POST' && kMatch) return safe(handleWhipPost(req, res, decodeURIComponent(kMatch[1])), 'whip post');
            if (req.method === 'PATCH' && sMatch) return safe(handleWhipPatch(req, res, sMatch[1]), 'whip patch');
            if (req.method === 'DELETE' && sMatch) return safe(handleWhipDelete(req, res, sMatch[1]), 'whip delete');
            if (sMatch || kMatch) { res.writeHead(405, { ...WHIP_CORS, Allow: sMatch ? 'PATCH, DELETE, OPTIONS' : 'POST, OPTIONS' }); return res.end(); }
            res.writeHead(404, WHIP_CORS);
            return res.end();
        }
        res.writeHead(404);
        return res.end();
    }

    async function closePublic() {
        if (!publicServer) return;
        publicServer.close();
        log.log('[webrtc] public listener closed; running sessions stay until they leave');
    }

    function closeAll() {
        for (const sess of [...sessions.values()]) {
            try { sfu.closeSession(sess.sessionId); } catch { /* gone */ }
            // Live's feed from a url: stop reading Live's copy and asking for it again (workers/webrtc/live-feed.js).
            if (sess.relay || sess.reader) { for (const t of sess.timers) clearTimeout(t); sess.timers.clear(); (sess.relay || sess.reader).close(); }
        }
        closePublic();
        if (egressServer) { egressServer.closeAllConnections?.(); egressServer.close(); egressServer = null; }
        if (signaling) signaling.closeAll();
        sfu.closeAll();
        const closing = [];
        if (publicServer) { publicServer.closeAllConnections?.(); closing.push(new Promise(r => publicServer.close(() => r()))); publicServer = null; }
        return Promise.all(closing);
    }

    const runtime = createWorkerRuntime({
        rt, kind: 'webrtc', log, exit,
        hooks: {
            // A newer generation is ready: Live's feeds stay here until their streams end, as every session does, so an
            // update never cuts a restream (2027-01-01: a hand-over reconnected all four places of a running stream).
            // They are handed over only when this process must go: a stop signal, or the drain's deadline.
            onDrain: async () => { await closePublic(); if (runtime.leaving) await feeds.handOver(); },
            onDrainDeadline: async () => {
                await feeds.handOver();
                for (const s of [...sessions.values()]) if (!s.ended) await endSessionRecord(s, 'drain_deadline');
            },
            onEndRequested: async (s) => await endSession(s.id, 'end_requested'),
            onLost: async () => { for (const s of [...sessions.values()]) await endSessionRecord(s, 'worker_lost'); return closeAll(); },
            onHeartbeat: async () => {
                for (const sess of sessions.values()) await store.sessions.setViewers(sess.sessionId, sfu.getViewerCount(sess.sessionId));
                await feeds.checkDestinations();
                // A feed still here while leaving had no newer generation to go to then: look again.
                if (runtime.leaving && feeds.feedCount()) safe(feeds.handOver(), 'Live feed hand-over');
            },
            activeCount: () => sessions.size + pendingEnds + feeds.pending(),
            onExit: () => closeAll(),
        },
    });

    const feeds = createLiveFeeds({
        store, config, sfu, log, fetchImpl,
        worker: { me: () => runtime.me, sessions, admitDefinition, goLive, endSession, endSessionRecord, startThumbnails, timer, safe, withHold, sourceLost, sourceBack, refeed },
    });

    // A session with no producers left after having been live is over (its encoder disconnected).
    sfu.on('producer-removed', ({ sessionId }) => {
        const sess = sessions.get(sessionId);
        if (!sess || sess.ended) return;
        if (sfu.hasProducers(sessionId)) return;
        timer(sess, () => { if (!sess.ended && !sfu.hasProducers(sessionId) && sess.live) safe(endSession(sessionId, 'producer_closed'), 'producer gone end'); }, PRODUCER_GONE_GRACE_MS);
    });
    // A *browser* broadcaster goes live when its first video producer appears (Live's
    // broadcast-server rule). A WHIP publisher is different: media can be produced before ICE/DTLS
    // completes, so it only goes live when ICE connects (Live's whip-handler rule, below).
    sfu.on('producer-added', ({ sessionId, kind }) => {
        const sess = sessions.get(sessionId);
        if (sess && sess.mode === 'browser' && kind === 'video') safe(goLive(sess), 'go live');
    });

    signaling = createSignaling({
        sfu,
        log,
        admit: async (key) => {
            const r = await admit(key, 'browser');
            if (r.error) return { error: r.error };
            const sess = sessions.get(r.sessionId);
            startThumbnails(sess);
            return { sessionId: r.sessionId, peerId: r.peerId };
        },
        endSession: async (sessionId, reason) => await endSession(sessionId, reason),
    });

    async function start() {
        if (!sfu.available) throw new Error('mediasoup is not installed (add mediasoup to package.json and npm install)');
        if (!sdpTool.available()) throw new Error('sdp-transform is not installed (add sdp-transform to package.json and npm install)');
        if (config.isProduction && !w.media.announcedIp) throw new Error('MEDIASOUP_ANNOUNCED_IP is required in production (the public address candidates are advertised with)');
        await sfu.init();
        sfu.setAnnouncedIp(w.media.announcedIp);

        // Internal egress API first: it is how this generation is reached.
        egressServer = http.createServer((req, res) => handleEgressHttp(req, res));
        const egressPort = await listenInRange(egressServer, w.internalPortMin, w.internalPortMax);
        endpoints = { publicPort: w.port, publicPorts: [w.port], egressPort, announcedIp: w.media.announcedIp || null };
        await runtime.register(endpoints);

        publicServer = http.createServer((req, res) => handleRequest(req, res));
        publicServer.on('upgrade', (req, socket, head) => { safe((async () => { if (await signaling.handleUpgrade(req, socket, head)) return; socket.destroy(); })(), 'upgrade'); });
        await new Promise((resolve, reject) => {
            publicServer.once('error', reject);
            publicServer.listen({ port: w.port, host: w.bindHost, reusePort: true }, () => resolve());
        });
        publicServer.on('error', (err) => log.error(`[webrtc] public listener ${w.port}: ${err.message}`));
        await runtime.ready();
        log.log(`[webrtc] generation ${runtime.me.generation} ready: whip+signaling ${w.bindHost}:${w.port}, egress 127.0.0.1:${egressPort}`);
        return endpoints;
    }

    return {
        start, runtime, sfu, endpoints: () => endpoints,
        sessions: () => [...sessions.values()],
        holdState: (sessionId) => { const s = sessions.get(sessionId); return s && s.relay ? s.relay.state() : s && s.reader && s.reader.state ? s.reader.state() : null; },
        drain: async (reason) => await runtime.drainNow(reason),
        close: closeAll,
    };
}

module.exports = { createWebrtc, listenInRange };

if (require.main === module) {
    (async () => {
        require('dotenv').config({ path: process.env.OPENRE_ENV_FILE || path.join(process.cwd(), '.env') });
        const { load, exitIfDrill } = require('../server/config');
        const { openRuntime } = require('../server/store');
        const config = load();
        exitIfDrill(config, 'openre-webrtc');
        const rt = await openRuntime({ config });
        const worker = createWebrtc({ rt });
        await worker.start();
        for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => worker.drain(sig).catch((err) => console.error(`[webrtc] drain failed on ${sig}: ${err && (err.stack || err.message) || err}`)));
    })().catch((err) => { console.error(`[webrtc] failed to start: ${err && err.stack || err}`); process.exit(1); });
}
