'use strict';
/**
 * Live's one feed (ORFEED): the WebRTC worker's side. Switched on by OPENRE_LIVE_FEED (off by default).
 *
 * Live's media plane (OpenVibe.Live server/media-plane, `can: plain`) already holds a running stream as mediasoup
 * producers. It sends them once, as plain RTP, to a loopback port here, and this worker produces them into the
 * session's router: a Live stream becomes an ordinary WebRTC ingest session, so outputs, health, the circuit breaker,
 * delivery receipts and thumbnails read it through the same egress as a WHIP publisher's (no recording: Live records
 * its own stream: the session's media_info.source 'live_feed' keeps it out of server/store/recordings.js). Nothing is
 * decoded or encoded again. (WHIP would need a WebRTC client on Live's side: the plane's mediasoup is ICE-lite and
 * cannot dial another ICE-lite SFU, so plain RTP is the smaller change on both sides.)
 *
 *   take(feed)   POST /feed on the loopback egress port, from openre-api's POST /api/v1/live-feeds: admit a session
 *                for the definition, one PlainRTP transport + producer per kind Live named → { session_id, video,
 *                audio } with the ports Live sends to. Live asking again for the same stream gets the same ports
 *                (a restarted Live: the plane kept sending, nothing changes here).
 *   live         when its first RTP arrives. Ends when none has come for OPENRE_WEBRTC_MEDIA_STALL_MS (the stream
 *                stopped), when Live ends the session (POST /api/v1/sessions/:id/end), or when no destination is on.
 *   hold         with OPENRE_HOLD and the stream's own minutes (server/hold.js), a feed with no RTP for
 *                OPENRE_HOLD_STALL_MS is a lost source instead: its outputs get the card (workers/webrtc/rtp-hold.js)
 *                for those minutes, then it ends 'source_lost'. Live announcing a new sender for the stream meanwhile
 *                (new SSRCs, or a new Live stream of it) is the comeback: new ports, the same session, 201 resumed.
 *                An end asked for still ends at once; another codec or other kinds end the held session and start a new one.
 *   handOver()   this process must go (a stop signal, or its drain's deadline): each feed's session ends
 *                ('feed_handover') and the newest generation takes the same feed and asks Live to send it to its own
 *                ports (PUT <Live>/internal/openre/feeds/<stream id>; for Live's own copy of an OBS stream it only
 *                tells Live the new session). A newer generation alone hands nothing over: a
 *                feed stays where it runs until its stream ends, because a hand-over reconnects every place.
 *
 * A stream that came to Live by RTMP (OBS) or JSMPEG comes as { source: { kind: 'flv' | 'mpegts', url } } instead: Live's
 * own loopback copy, on a source named in OPENRE_LIVE_FEED_SOURCES (server/feed-source.js). This worker reads it once
 * (FLV through workers/hold-relay.js, MPEG-TS through ts-relay.js) and hands it on at GET /feed/<session>.flv|.ts on
 * its egress port, which is the session's playback (server/store/sessions.js), so the restream worker copies the FLV
 * and encodes the MPEG-TS as it does for our own ingests. The url (it carries Live's key) stays in this memory. Live
 * once the source sends; a source that stops is held like an RTMP ingest's (OPENRE_HOLD, for the stream's own time and
 * in its colours: server/hold.js) or ends ('feed_stopped').
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { checkSource } = require('../../server/feed-source');
const { createHoldRelay } = require('../hold-relay');
const { holdOf } = require('../../server/hold');
const { createTsRelay } = require('./ts-relay');

const KINDS = ['video', 'audio'];
const FIRST_RTP_POLL_MS = 100;
const SOURCE_POLL_MS = 500;
const SOURCE_RETRY_MS = 2000;
const LIVE_ID = /^[1-9][0-9]{0,19}$/;

/**
 * worker: the WebRTC worker's own parts { me(), sessions, admitDefinition(definition), goLive(sess),
 * endSession(id, reason), endSessionRecord(sess, reason), startThumbnails(sess), timer(sess, fn, ms), safe(p, what),
 * withHold(sess, definition), sourceLost(sess), sourceBack(sess), refeed(sess) } (the hold: workers/webrtc.js).
 * sess.relay is the RTP feed's hold (rtp-hold.js); sess.reader reads Live's own copy of an OBS or JSMPEG stream. Never both.
 */
function createLiveFeeds({ store, config, sfu, worker, log = console, fetchImpl = globalThis.fetch, retryMs = [500, 1000, 2000, 4000] }) {
    const tokens = config.oauth && config.oauth.clientSecret
        ? createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, audience: 'openvibe.live', fetch: fetchImpl })
        : null;
    let handing = 0;   // feeds being handed to the next generation
    let handingOver = null;   // the hand-over running now (a drain and the heartbeats after it share it)
    const taking = new Map();   // definition id → the take() running for it
    const pause = (i) => new Promise((r) => { const t = setTimeout(r, retryMs[Math.min(i, retryMs.length - 1)] || 0); t.unref?.(); });

    const answer = (sess) => {
        const port = (k) => { const p = sess.feed.ports[k]; return p ? { ip: p.ip, port: p.port, rtcp_port: p.rtcpPort } : null; };
        const source = sess.feed.source ? { source: sess.feed.source.kind } : {};
        return { session_id: sess.sessionId, live_stream_id: sess.feed.live_stream_id, video: port('video'), audio: port('audio'), ...source };
    };

    /**
     * One take at a time per stream: Live asking twice at once (a retry after a timeout, a restarted Live) waits for the
     * first and gets its session with its ports; answered while the first still made its transports, it had none.
     */
    async function take(feed) {
        if (!feed || typeof feed.definition_id !== 'string' || !LIVE_ID.test(String(feed.live_stream_id))) return { status: 400, body: { error: 'definition_id and live_stream_id required' } };
        // Checked again here: this port is loopback, but any process on the host could post to it.
        const src = feed.source !== undefined ? checkSource(feed.source, config.liveFeed.sources) : null;
        if (src && !src.ok) return { status: 400, body: { error: src.error } };
        const kinds = KINDS.filter(k => feed.codecs && feed.codecs[k]);
        if (!src && !kinds.length) return { status: 400, body: { error: 'codecs.video or codecs.audio required' } };
        while (taking.has(feed.definition_id)) await taking.get(feed.definition_id).catch(() => {});
        const p = takeOne(feed, kinds, src);
        taking.set(feed.definition_id, p);
        try { return await p; } finally { if (taking.get(feed.definition_id) === p) taking.delete(feed.definition_id); }
    }

    async function takeOne(feed, kinds, src) {
        for (const s of worker.sessions.values()) {
            if (!s.feed || s.ended || s.definitionId !== feed.definition_id) continue;
            const same = s.feed.live_stream_id === feed.live_stream_id;
            // Live's own copy of an OBS or JSMPEG stream: the same copy under a new Live stream id is the encoder's comeback
            // (the slot's address stays); another copy, or RTP instead of one, starts a new session.
            if (s.feed.source || src) {
                if (same && s.feed.source && src && s.feed.source.url === src.url && s.feed.source.kind === src.kind) return { status: 200, body: answer(s) };
                if (s.feed.source && src && s.feed.source.url === src.url && s.feed.source.kind === src.kind) {
                    Object.assign(s.feed, { live_slot_id: feed.live_slot_id, live_stream_id: feed.live_stream_id });
                    if (!s.reader.reading()) s.reader.attach();
                    log.log(`[webrtc] Live feed of stream ${feed.live_stream_id}: session ${s.sessionId} goes on with it`);
                    return { status: 201, body: { ...answer(s), resumed: true } };
                }
                await worker.endSession(s.sessionId, 'source_changed');
                break;
            }
            if (!s.relay) { if (same) return { status: 200, body: answer(s) }; continue; }
            // With the hold, the stream (not Live's stream id) is the session: a new Live stream of it is a comeback too.
            const sender = newSender(s.feed, feed, kinds) || (same ? null : 'same codecs');
            if (!sender) return { status: 200, body: answer(s) };
            if (sender === 'same codecs') return await resume(s, feed, kinds);
            // Another codec or other kinds than the outputs take: they must start again, so the held session ends and a new one begins.
            await worker.endSession(s.sessionId, 'source_changed');
            break;
        }
        const definition = await store.definitions.get(feed.definition_id);
        if (!definition || definition.state !== 'active') return { status: 404, body: { error: 'stream_disabled' } };
        // Again here, right before the session: the API's check was a request ago, and a hand-over from the generation
        // before comes with none (the last destination switched off meanwhile: Live was asked to send for nobody).
        if (!(await store.outputs.canSend(definition.id))) return { status: 409, body: { error: 'feed_no_destination' } };
        const a = await worker.admitDefinition(definition, null, 'feed', src ? src.protocol : 'webrtc');
        // Live asking twice at once: the one admitted first answers both.
        const same = a.error === 'duplicate_publisher' && [...worker.sessions.values()].find(s => s.feed && !s.ended && s.feed.live_stream_id === feed.live_stream_id && s.definitionId === feed.definition_id);
        if (same) return { status: 200, body: answer(same) };
        if (a.error) return { status: a.error === 'worker full' || a.error === 'generation not taking sessions' ? 503 : 409, body: { error: a.error } };
        const sess = a.sess;
        sess.feed = { definition_id: feed.definition_id, live_slot_id: feed.live_slot_id, live_stream_id: feed.live_stream_id, codecs: feed.codecs, ports: {} };
        if (src) {
            const taken = takeSource(sess, src, definition);
            // Live's copy needs no ports, but Live must know which session has its stream now: it ended the one from before
            // the hand-over, and the "Back in a moment" card went on for five minutes after the stream was over (2027-01-01).
            if (feed.handover) worker.safe(askLive(sess), 'tell Live the feed\'s new session');
            return taken;
        }
        try {
            for (const kind of kinds) {
                const p = await sfu.createPlainProducer(sess.sessionId, kind, feed.codecs[kind]);
                sess.producers.add(p.producerId);
                sess.feed.ports[kind] = { ip: '127.0.0.1', port: p.port, rtcpPort: p.rtcpPort, transport: p.transport, producerId: p.producerId };
            }
        } catch (err) {
            if (sess.ended) return ended(sess);
            await worker.endSessionRecord(sess, 'invalid_rtp_parameters');
            return { status: 400, body: { error: `the RTP parameters were refused: ${err.message}` } };
        }
        // Ended while its transports were made (Live ended it, its last destination went off): the SFU made the
        // session's router again for them, and nothing would close it; Live gets no ports of a session that is over.
        if (sess.ended) return ended(sess);
        worker.withHold(sess, definition);
        watch(sess);
        worker.startThumbnails(sess);
        log.log(`[webrtc] Live feed of stream ${feed.live_stream_id} → session ${sess.sessionId} (${kinds.join('+')})`);
        if (feed.handover) worker.safe(askLive(sess), 'ask Live for the feed');
        return { status: 201, body: answer(sess) };
    }

    function takeSource(sess, src, definition) {
        sess.feed.source = { kind: src.kind, url: src.url };
        delete sess.feed.codecs;
        // The streamer's own hold (server/hold.js), as an RTMP ingest reads it when its source connects: 0 minutes is no
        // hold (a lost source ends the feed, no card); the card is in their colours.
        const hold = holdOf(definition);
        const held = { minutes: config.hold.enabled ? hold.minutes : 0, ms: config.hold.enabled ? hold.minutes * config.hold.minuteMs : 0 };
        sess.reader = src.kind === 'flv'
            ? createHoldRelay({ sessionId: sess.sessionId, rawUrl: src.url, params: () => ({ background: hold.background, text: hold.text }), config, log,
                card: held.ms > 0, cardFirst: false })
            : createTsRelay({ url: src.url });
        sess.reader.attach();
        watchSource(sess, held);
        log.log(`[webrtc] Live feed of stream ${sess.feed.live_stream_id} → session ${sess.sessionId} (${src.kind} from Live)`);
        return { status: 201, body: answer(sess) };
    }

    /**
     * Live's copy sends → live (and back from a hold). Quiet for mediaStallMs before it ever sent, or with no hold: the
     * feed ends. With OPENRE_HOLD and a stream that chose a hold, a live one is held (readers keep their connection, an
     * FLV shows the card) and ends when the streamer's time from the first loss is over. While the source is away it is
     * asked for again every few seconds. held: { minutes, ms } (0: no hold).
     */
    function watchSource(sess, held) {
        const stallMs = Math.max(1000, Number(config.webrtc.mediaStallMs) || 20000);
        const holdMs = held.ms;
        let seen = 0;
        let askedAt = Date.now();
        /** One look; true once the feed is over. */
        const step = async () => {
            if (sess.ended) return true;
            const at = sess.reader.lastSourceAt();
            if (at > seen) {
                seen = at;
                await worker.goLive(sess);
                if (sess.heldAt) {
                    sess.heldAt = null;
                    log.log(`[webrtc] Live feed ${sess.sessionId}: the source is back`);
                    await store.sessions.setSourceLost(sess.sessionId, false);
                }
            } else {
                if (!sess.reader.reading() && Date.now() - askedAt >= SOURCE_RETRY_MS) { askedAt = Date.now(); sess.reader.attach(); }
                const quiet = Date.now() - (seen || sess.createdAt);
                if (quiet >= (holdMs && sess.live ? config.hold.stallMs : stallMs)) {
                    if (!holdMs || !sess.live) {
                        log.log(`[webrtc] Live feed ${sess.sessionId}: nothing from the source for ${Math.round(quiet / 1000)} s; ending it`);
                        await worker.endSession(sess.sessionId, 'feed_stopped');
                        return true;
                    }
                    if (!sess.heldAt) {
                        sess.heldAt = Date.now();
                        log.log(`[webrtc] Live feed ${sess.sessionId}: source lost, held for ${held.minutes} min`);
                        await store.sessions.setSourceLost(sess.sessionId, true);
                    } else if (Date.now() - sess.heldAt >= holdMs) {
                        await worker.endSession(sess.sessionId, 'source_lost');
                        return true;
                    }
                }
            }
            return false;
        };
        // From a timer: a store that fails once is logged and looked at again, never an unhandled rejection.
        const check = async () => {
            let over = false;
            try { over = await step(); } catch (err) { log.error(`[webrtc] Live feed ${sess.sessionId}: ${err && err.message}`); }
            if (!over && !sess.ended) worker.timer(sess, check, sess.live ? SOURCE_POLL_MS : FIRST_RTP_POLL_MS);
        };
        worker.timer(sess, check, FIRST_RTP_POLL_MS);
    }

    /**
     * Whether Live announces a new sender for a session that has one: null (the same announce again: a retry, a restarted
     * Live whose plane kept sending), 'same codecs' (new consumers on Live's side, as after a studio's comeback) or
     * 'other codecs'. Other kinds (a video-only feed back as audio only, or with audio added) are other codecs too: each
     * output's relay has a leg only for the kinds it was opened with, so the new sender would reach no output, or an
     * output would lose a kind it sends on; the outputs start again in a new session.
     */
    function newSender(had, feed, kinds) {
        const mime = (c) => String((c && c.codecs && c.codecs[0] && c.codecs[0].mimeType) || '').toLowerCase();
        const ssrc = (c) => (c && c.encodings && c.encodings[0] && c.encodings[0].ssrc) || null;
        const before = KINDS.filter(k => had.ports[k]);
        if (before.join() !== kinds.join()) return 'other codecs';
        if (kinds.every(k => ssrc(had.codecs[k]) === ssrc(feed.codecs[k]) && mime(had.codecs[k]) === mime(feed.codecs[k]))) return null;
        return kinds.every(k => mime(had.codecs[k]) === mime(feed.codecs[k])) ? 'same codecs' : 'other codecs';
    }

    /**
     * A comeback in the same session (the hold is on for it): a new transport and producer a kind for the new sender
     * (a feed's transport learns its sender from the first packet and keeps it), every output moved over to them by the
     * relay, the old ones closed. Live gets the new ports, 201 with resumed: true.
     */
    async function resume(sess, feed, kinds) {
        const ports = {};
        try {
            for (const kind of kinds) {
                const p = await sfu.createPlainProducer(sess.sessionId, kind, feed.codecs[kind]);
                ports[kind] = { ip: '127.0.0.1', port: p.port, rtcpPort: p.rtcpPort, transport: p.transport, producerId: p.producerId };
            }
        } catch (err) {
            for (const p of Object.values(ports)) sfu.closeFeedTransport(sess.sessionId, p.transport.id);
            return { status: 400, body: { error: `the RTP parameters were refused: ${err.message}` } };
        }
        if (sess.ended) return ended(sess);
        // The stream's own choice again, as each time a source connects (its minutes and colours may have changed).
        const definition = await store.definitions.get(feed.definition_id);
        if (definition) worker.withHold(sess, definition);
        if (sess.ended) return ended(sess);
        const old = Object.values(sess.feed.ports);
        for (const p of Object.values(ports)) sess.producers.add(p.producerId);
        Object.assign(sess.feed, { live_slot_id: feed.live_slot_id, live_stream_id: feed.live_stream_id, codecs: feed.codecs, ports, seen: 0 });
        for (const p of old) { sess.producers.delete(p.producerId); sfu.closeFeedTransport(sess.sessionId, p.transport.id); }
        await worker.refeed(sess);
        if (sess.ended) return ended(sess);   // ended while its outputs were moved over: Live gets no ports of it
        log.log(`[webrtc] Live feed of stream ${feed.live_stream_id}: a new sender for session ${sess.sessionId}, which goes on (${kinds.join('+')})`);
        return { status: 201, body: { ...answer(sess), resumed: true } };
    }

    function ended(sess) {
        try { sfu.closeSession(sess.sessionId); } catch { /* gone */ }
        return { status: 409, body: { error: 'feed_ended', reason: sess.endReason || null } };
    }

    /**
     * Live on the first RTP; over when none came for mediaStallMs. With the hold (sess.relay) a live feed with no RTP for
     * config.hold.stallMs is a lost source instead: the card, the stream's own minutes, run once from the loss. RTP again
     * is not yet the comeback: the hold ends when an output shows the source again (the relay's onSource, at a key
     * frame); RTP that comes and goes without a picture puts the card back, and the time goes on. A held feed with no
     * output to show it to is back on its first RTP.
     */
    function watch(sess) {
        const stallMs = Math.max(1000, Number(config.webrtc.mediaStallMs) || 20000);
        let quietSince = Date.now();
        const check = async () => {
            if (sess.ended) return;
            let bytes = 0;
            for (const p of Object.values(sess.feed.ports)) {
                try { for (const s of await p.transport.getStats()) bytes += Number(s.rtpBytesReceived ?? s.bytesReceived ?? 0); } catch { /* closed: the session's end follows */ }
            }
            if (bytes > (sess.feed.seen || 0)) {
                sess.feed.seen = bytes;
                quietSince = Date.now();
                if (sess.held && !(sess.relay.outputs() > 0)) await worker.sourceBack(sess);
                await worker.goLive(sess);
            } else if (sess.relay && sess.live) {
                const holdStallMs = Math.max(500, Number(config.hold.stallMs) || 3000);
                const quiet = Date.now() - quietSince >= holdStallMs;
                if (quiet && !sess.held) await worker.sourceLost(sess);
                // Came and went with no picture out (the relay's own last packet: the transport's count may lag it).
                else if (quiet && sess.relay.state() === 'source' && sess.relay.sourceQuietMs() >= holdStallMs) sess.relay.lost();
            } else if (Date.now() - quietSince >= stallMs) {
                log.log(`[webrtc] Live feed ${sess.sessionId}: no RTP for ${Math.round(stallMs / 1000)} s; ending it`);
                return worker.safe(worker.endSession(sess.sessionId, 'feed_stopped'), 'feed stall end');
            }
            worker.timer(sess, () => worker.safe(check(), 'feed watch'), !sess.live ? FIRST_RTP_POLL_MS : sess.relay ? 250 : Math.min(2000, Math.floor(stallMs / 4)));
        };
        worker.timer(sess, check, FIRST_RTP_POLL_MS);
    }

    /**
     * Every heartbeat: a feed whose stream has nothing to send to any more stops (nothing is sent for nobody). The same
     * rule as the API's admission and the coordinator's outputs (store.outputs.canSend).
     */
    async function checkDestinations() {
        for (const sess of [...worker.sessions.values()]) {
            if (!sess.feed || sess.ended) continue;
            if (!(await store.outputs.canSend(sess.definitionId))) {
                log.log(`[webrtc] Live feed ${sess.sessionId}: no destination is on; ending it`);
                await worker.endSession(sess.sessionId, 'no_destination');
            }
        }
    }

    /**
     * A new generation asks Live to send the feed to its ports. The old generation's ports are closed by now, so a Live
     * that did not answer, timed out or answered 5xx (or 401 once: a rotated token) is asked again while the session
     * is open; a 4xx other than that is Live's no.
     */
    async function askLive(sess) {
        if (!tokens) { log.warn(`[webrtc] Live feed ${sess.sessionId}: no OV_OAUTH_CLIENT_SECRET, cannot ask Live for it`); return false; }
        const url = `${config.liveFeed.liveUrl.replace(/\/+$/, '')}/internal/openre/feeds/${sess.feed.live_stream_id}`;
        for (let i = 0; i <= retryMs.length; i++) {
            if (i) await pause(i - 1);
            if (sess.ended) return false;
            let res;
            try {
                res = await fetchImpl(url, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
                    body: JSON.stringify(answer(sess)),
                    signal: AbortSignal.timeout(5000),
                });
            } catch (err) {
                log.warn(`[webrtc] Live feed ${sess.sessionId}: asking Live for the new ports failed: ${err.message}`);
                continue;
            }
            if (res.ok) return true;
            log.warn(`[webrtc] Live feed ${sess.sessionId}: Live answered ${res.status} to the new ports`);
            if (res.status === 401 && tokens.invalidate) { tokens.invalidate(); if (i === 0) continue; }
            if (res.status < 500) return false;
        }
        return false;
    }

    /** The newer generation takes the feed: asked again while it did not answer or answered 5xx. → its status or 0. */
    async function postToNext(port, feed) {
        let status = 0;
        for (let i = 0; i <= retryMs.length; i++) {
            if (i) await pause(i - 1);
            try {
                const r = await fetchImpl(`http://127.0.0.1:${port}/feed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...feed, handover: true }), signal: AbortSignal.timeout(5000) });
                status = r.status;
                if (status < 500) return status;
            } catch (err) {
                log.warn(`[webrtc] Live feed of stream ${feed.live_stream_id}: hand-over attempt ${i + 1} failed: ${err.message}`);
            }
        }
        return status;
    }

    /**
     * This process must go: the newest generation takes every feed (its session here ends first: one open per stream). With
     * no newer generation (systemctl stop with nothing beside it) the feed stays here, as any session does through a
     * drain, and the next heartbeat looks again; it ended at once before, and the restream stopped mid-broadcast.
     */
    const isHeld = (s) => Boolean(s.held || s.heldAt);

    function handOver() {
        if (!handingOver) handingOver = handOverNow().finally(() => { handingOver = null; });
        return handingOver;
    }

    async function handOverNow() {
        const me = worker.me();
        // A held feed stays here (Live sends nothing to hand over) until it is back or its time is over: an RTP feed's
        // hold (held) and Live's copy of an OBS or JSMPEG stream's (heldAt) alike. Handed over, the newer generation's
        // session would never go live and end feed_stopped long before the streamer's minutes.
        const feeds = [...worker.sessions.values()].filter(s => s.feed && !s.ended && !isHeld(s));
        if (!feeds.length) return;
        const next = await store.workers.newestReady('webrtc');
        const port = next && me && next.id !== me.id && next.generation > me.generation && next.endpoints && next.endpoints.egressPort;
        if (!port) { log.warn(`[webrtc] Live feed: no newer generation to hand ${feeds.length} feed(s) to yet; they stay here`); return; }
        for (const sess of feeds) {
            if (sess.ended) continue;
            const { ports, ...feed } = sess.feed;
            handing++;   // counted as active, so the drained generation does not exit before the new one has the feed
            try {
                await worker.endSession(sess.sessionId, 'feed_handover');
                const status = await postToNext(port, feed);
                if (status < 200 || status >= 300) log.error(`[webrtc] Live feed of stream ${feed.live_stream_id}: generation ${next.generation} did not take it (${status || 'no answer'})`);
            } catch (err) {
                log.warn(`[webrtc] Live feed of stream ${feed.live_stream_id}: hand-over failed: ${err.message}`);
            } finally { handing--; }
        }
    }

    const feedCount = () => [...worker.sessions.values()].filter(s => s.feed && !s.ended && !isHeld(s)).length;
    return { take, checkDestinations, handOver, pending: () => handing, feedCount };
}

module.exports = { createLiveFeeds };
