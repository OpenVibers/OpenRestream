'use strict';
/**
 * Live's one feed (ORFEED): the WebRTC worker's side. Switched on by OPENRE_LIVE_FEED (off by default).
 *
 * Live's media plane (OpenVibe.Live server/media-plane, `can: plain`) already holds a running stream as mediasoup
 * producers. It sends them once, as plain RTP, to a loopback port here, and this worker produces them into the
 * session's router: a Live stream becomes an ordinary WebRTC ingest session, so outputs, health, the circuit breaker,
 * delivery receipts, thumbnails and recordings read it through the same egress as a WHIP publisher's. Nothing is
 * decoded or encoded again. (WHIP would need a WebRTC client on Live's side: the plane's mediasoup is ICE-lite and
 * cannot dial another ICE-lite SFU, so plain RTP is the smaller change on both sides.)
 *
 *   take(feed)   POST /feed on the loopback egress port, from openre-api's POST /api/v1/live-feeds: admit a session
 *                for the definition, one PlainRTP transport + producer per kind Live named → { session_id, video,
 *                audio } with the ports Live sends to. Live asking again for the same stream gets the same ports
 *                (a restarted Live: the plane kept sending, nothing changes here).
 *   live         when its first RTP arrives. Ends when none has come for OPENRE_WEBRTC_MEDIA_STALL_MS (the stream
 *                stopped), when Live ends the session (POST /api/v1/sessions/:id/end), or when no destination is on.
 *   handOver()   this generation drains: each feed's session ends ('feed_handover') and the newest generation takes
 *                the same feed and asks Live to send it to its own ports (PUT <Live>/internal/openre/feeds/<stream id>).
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const KINDS = ['video', 'audio'];
const FIRST_RTP_POLL_MS = 100;
const LIVE_ID = /^[1-9][0-9]{0,19}$/;

/**
 * worker: the WebRTC worker's own parts { me(), sessions, admitDefinition(definition), goLive(sess),
 * endSession(id, reason), endSessionRecord(sess, reason), startThumbnails(sess), timer(sess, fn, ms), safe(p, what) }.
 */
function createLiveFeeds({ store, config, sfu, worker, log = console, fetchImpl = globalThis.fetch }) {
    const tokens = config.oauth && config.oauth.clientSecret
        ? createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, audience: 'openvibe.live', fetch: fetchImpl })
        : null;
    let handing = 0;   // feeds being handed to the next generation

    const answer = (sess) => {
        const port = (k) => { const p = sess.feed.ports[k]; return p ? { ip: p.ip, port: p.port, rtcp_port: p.rtcpPort } : null; };
        return { session_id: sess.sessionId, live_stream_id: sess.feed.live_stream_id, video: port('video'), audio: port('audio') };
    };

    async function take(feed) {
        if (!feed || typeof feed.definition_id !== 'string' || !LIVE_ID.test(String(feed.live_stream_id))) return { status: 400, body: { error: 'definition_id and live_stream_id required' } };
        const kinds = KINDS.filter(k => feed.codecs && feed.codecs[k]);
        if (!kinds.length) return { status: 400, body: { error: 'codecs.video or codecs.audio required' } };
        for (const s of worker.sessions.values()) {
            if (s.feed && !s.ended && s.definitionId === feed.definition_id && s.feed.live_stream_id === feed.live_stream_id) return { status: 200, body: answer(s) };
        }
        const definition = await store.definitions.get(feed.definition_id);
        if (!definition || definition.state !== 'active') return { status: 404, body: { error: 'stream_disabled' } };
        const a = await worker.admitDefinition(definition);
        // Live asking twice at once: the one admitted first answers both.
        const same = a.error === 'duplicate_publisher' && [...worker.sessions.values()].find(s => s.feed && !s.ended && s.feed.live_stream_id === feed.live_stream_id && s.definitionId === feed.definition_id);
        if (same) return { status: 200, body: answer(same) };
        if (a.error) return { status: a.error === 'worker full' || a.error === 'generation not taking sessions' ? 503 : 409, body: { error: a.error } };
        const sess = a.sess;
        sess.feed = { definition_id: feed.definition_id, live_slot_id: feed.live_slot_id, live_stream_id: feed.live_stream_id, codecs: feed.codecs, ports: {} };
        try {
            for (const kind of kinds) {
                const p = await sfu.createPlainProducer(sess.sessionId, kind, feed.codecs[kind]);
                sess.producers.add(p.producerId);
                sess.feed.ports[kind] = { ip: '127.0.0.1', port: p.port, rtcpPort: p.rtcpPort, transport: p.transport };
            }
        } catch (err) {
            await worker.endSessionRecord(sess, 'invalid_rtp_parameters');
            return { status: 400, body: { error: `the RTP parameters were refused: ${err.message}` } };
        }
        watch(sess);
        worker.startThumbnails(sess);
        log.log(`[webrtc] Live feed of stream ${feed.live_stream_id} → session ${sess.sessionId} (${kinds.join('+')})`);
        if (feed.handover) worker.safe(askLive(sess), 'ask Live for the feed');
        return { status: 201, body: answer(sess) };
    }

    /** Live on the first RTP; over when none came for mediaStallMs. */
    function watch(sess) {
        const stallMs = Math.max(1000, Number(config.webrtc.mediaStallMs) || 20000);
        let last = 0;
        let quietSince = Date.now();
        const check = async () => {
            if (sess.ended) return;
            let bytes = 0;
            for (const p of Object.values(sess.feed.ports)) {
                try { for (const s of await p.transport.getStats()) bytes += Number(s.rtpBytesReceived ?? s.bytesReceived ?? 0); } catch { /* closed: the session's end follows */ }
            }
            if (bytes > last) { last = bytes; quietSince = Date.now(); await worker.goLive(sess); } else if (Date.now() - quietSince >= stallMs) {
                log.log(`[webrtc] Live feed ${sess.sessionId}: no RTP for ${Math.round(stallMs / 1000)} s; ending it`);
                return worker.safe(worker.endSession(sess.sessionId, 'feed_stopped'), 'feed stall end');
            }
            worker.timer(sess, check, sess.live ? Math.min(2000, Math.floor(stallMs / 4)) : FIRST_RTP_POLL_MS);
        };
        worker.timer(sess, check, FIRST_RTP_POLL_MS);
    }

    /** Every heartbeat: a feed whose stream has no destination on any more stops (nothing is sent for nobody). */
    async function checkDestinations() {
        for (const sess of [...worker.sessions.values()]) {
            if (!sess.feed || sess.ended) continue;
            const on = (await store.outputs.destinations(sess.definitionId)).some(d => d.enabled && !d.hold_reason);
            if (!on) {
                log.log(`[webrtc] Live feed ${sess.sessionId}: no destination is on; ending it`);
                await worker.endSession(sess.sessionId, 'no_destination');
            }
        }
    }

    /** A new generation asks Live to send the feed to its ports. */
    async function askLive(sess) {
        if (!tokens) { log.warn(`[webrtc] Live feed ${sess.sessionId}: no OV_OAUTH_CLIENT_SECRET, cannot ask Live for it`); return false; }
        const url = `${config.liveFeed.liveUrl.replace(/\/+$/, '')}/internal/openre/feeds/${sess.feed.live_stream_id}`;
        const res = await fetchImpl(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
            body: JSON.stringify(answer(sess)),
            signal: AbortSignal.timeout(5000),
        });
        if (res.status === 401 && tokens.invalidate) tokens.invalidate();
        if (!res.ok) log.warn(`[webrtc] Live feed ${sess.sessionId}: Live answered ${res.status} to the new ports`);
        return res.ok;
    }

    /** This generation drains: the newest one takes every feed (its session here ends first: one open per stream). */
    async function handOver() {
        const me = worker.me();
        const next = await store.workers.newestReady('webrtc');
        const port = next && me && next.id !== me.id && next.endpoints && next.endpoints.egressPort;
        for (const sess of [...worker.sessions.values()]) {
            if (!sess.feed || sess.ended) continue;
            const { ports, ...feed } = sess.feed;
            handing++;   // counted as active, so the drained generation does not exit before the new one has the feed
            try {
                await worker.endSession(sess.sessionId, 'feed_handover');
                if (!port) { log.warn(`[webrtc] Live feed ${sess.sessionId}: no newer generation to hand it to`); continue; }
                const r = await fetchImpl(`http://127.0.0.1:${port}/feed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...feed, handover: true }), signal: AbortSignal.timeout(5000) });
                if (r.status >= 300) log.warn(`[webrtc] Live feed of stream ${feed.live_stream_id}: generation ${next.generation} answered ${r.status}`);
            } catch (err) {
                log.warn(`[webrtc] Live feed of stream ${feed.live_stream_id}: hand-over failed: ${err.message}`);
            } finally { handing--; }
        }
    }

    return { take, checkDestinations, handOver, pending: () => handing };
}

module.exports = { createLiveFeeds };
