'use strict';
/**
 * openre-rtmp-ingest — the RTMP transport worker (unit openre-rtmp-ingest@<release>.service).
 *
 * The same node-media-server 2.7.4 session code Live runs in-process (OpenVibe.Live
 * server/streaming/rtmp-server.js), with the lifecycle and ownership moved here:
 *
 *   public   0.0.0.0:OPENRE_RTMP_PORT (1936 until the RTMP cutover), SO_REUSEPORT so two
 *            generations can listen during a drain. Publish only; play is refused here.
 *   internal 127.0.0.1:<rtmpPlayPort>  RTMP play for Media's recorder (rtmp://…/live/<session id>)
 *            127.0.0.1:<flvPort>       HTTP-FLV for the restream worker and the playback proxy
 *            Both ports are this generation's own (from OPENRE_RTMP_INTERNAL_PORT_MIN..MAX) and are
 *            published in its worker row, so consumers always reach the process that holds the
 *            publisher.
 *
 * Authentication happens inside the publish handshake, synchronously, against OpenRestream's hashed
 * keys only. An accepted publish is renamed from /live/<key> to /live/<session id> before
 * node-media-server registers it, so the key never appears in any play URL, log or descriptor.
 *
 * Drain: when the coordinator marks this generation draining (a newer one is ready) the public
 * listener closes — new encoder connections reach the new generation through the shared port —
 * and running publishers stay until they leave or the drain deadline passes. Then the process
 * exits by itself. SIGTERM starts the same drain; it never drops a live publisher.
 */
const http = require('http');
const net = require('net');
const path = require('path');
const NodeRtmpSession = require('node-media-server/src/node_rtmp_session');
const NodeFlvSession = require('node-media-server/src/node_flv_session');
const context = require('node-media-server/src/node_core_ctx');
const NmsLogger = require('node-media-server/src/node_core_logger');
const { createWorkerRuntime } = require('./runtime');
const { createThumbnailer } = require('./thumbnails');
const { createMediaClient } = require('../server/media-client');
const { createHoldRelay } = require('./hold-relay');
const { createRerunSessions } = require('./rerun-sessions');
const { createPullSessions } = require('./pull-sessions');
const { holdOf } = require('../server/hold');
const { createRtmpDoor, definitionFor } = require('../server/rtmp-door');
const { createDoorPush } = require('./rtmp-door');
const { newId } = require('../server/ids');

// A session's path, or a stream's through the RTMP door (dor_: Live's key, in memory only).
const SESSION_PATH_RE = /^\/live\/((?:ses|dor)_[0-9A-HJKMNP-TV-Z]{26})$/;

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

/**
 * Run `admission` then `onAdmitted`, with `onFailed` for a rejection of `admission` itself. `.then(onOk, onErr)`
 * leaves a rejection of the (async) success handler — `sessions.finish` before the publisher went live — unhandled,
 * and Node 22 ends the worker on an unhandled rejection, dropping every publisher on it. The trailing `.catch`
 * routes both rejection sources to the log.
 */
function admissionChain(admission, onAdmitted, onFailed, log) {
    return admission.then(onAdmitted, onFailed).catch((err) => log.error(`[rtmp] admission failed: ${err.stack || err}`));
}

function createRtmpIngest({ rt, log = console, exit = (code) => process.exit(code), fetchImpl, spawnImpl, createPlayer, media: given }) {
    const { store, config } = rt;
    const media = createMediaClient({ config, ...(fetchImpl ? { fetchImpl } : {}) });
    const thumbnails = createThumbnailer({ config, log, media, ...(spawnImpl ? { spawnImpl } : {}) });
    const door = createRtmpDoor({ config, log, ...(fetchImpl ? { fetchImpl } : {}) });
    NmsLogger.setLogType(1); // errors only: the library's info lines would print stream paths
    const nmsConfig = {
        logType: 1,
        rtmp: { port: config.rtmp.port, chunk_size: config.rtmp.chunkSize, gop_cache: true, ping: 30, ping_timeout: 60 },
    };
    /** node-media-server session id → { sessionId, definitionId, endReason } */
    const publishers = new Map();
    // Ends in flight. The heartbeat calls exitWhenIdle() every beat; without this a publisher that
    // left but whose `finish` write has not committed yet would let the drained process exit before
    // it lands, leaving the session live until the coordinator fails it lease_expired.
    let pendingEnds = 0;
    // The stream that never drops (config.hold): session id → { relay, params, look }, and the sessions whose source is
    // away (session id → { p, timer }): still live, still leased by this worker, ended when the timer runs out. How
    // long, and the card's colours, are the stream's own (server/hold.js), read each time its source connects.
    const relays = new Map();
    const held = new Map();
    // Door streams whose own places run from the door's feed (OPENRE_RTMP_DOOR_PLACES): session id → the publisher. The
    // session is read at /live/<session id>.flv like any RTMP session's, served from the door stream's /live/<dor_ id>.
    const doorSessions = new Map();
    let publicServers = [];
    const publicPorts = new Set([config.rtmp.port, ...config.rtmp.extraPorts]);
    let playServer = null;
    let flvServer = null;
    let endpoints = null;
    const handlers = [];
    let reruns = null; // always on (workers/rerun-sessions.js), once the runtime is there
    let pulls = null; // anything in (workers/pull-sessions.js): the sources this worker pulls

    const runtime = createWorkerRuntime({
        rt, kind: 'rtmp-ingest', log, exit,
        hooks: {
            onDrain: async () => { closePublic(); await reruns.endAll('drain'); await pulls.endAll('drain'); },
            onDrainDeadline: async () => { await endAll('drain_deadline'); for (const id of [...held.keys()]) await endHeld(id, 'drain_deadline'); },
            onEndRequested: async (s) => await endSession(s.id, 'end_requested'),
            onLost: async () => { for (const [nmsId] of publishers) await stopNms(nmsId); return closeAll(); },
            onHeartbeat: async () => { await refreshMediaInfo(); for (const [id, p] of publishers) if (p.door && p.push) await doorPlaces(id, p); await countDoor(); await reruns.tick(); await pulls.tick(); },
            // Reruns too: a drain ends them without waiting (onDrain beside the beat), so the worker stays until each is ended.
            activeCount: () => publishers.size + pendingEnds + held.size + reruns.active() + pulls.active(),
            onExit: () => closeAll(),
        },
    });
    reruns = createRerunSessions({ rt, runtime, media: given || media, log, ...(spawnImpl ? { spawnImpl } : {}), ...(createPlayer ? { createPlayer } : {}),
        rawUrlOf: (id) => `http://127.0.0.1:${endpoints.flvPort}/raw/live/${id}.flv` });
    pulls = createPullSessions({ rt, runtime, log, ...(spawnImpl ? { spawnImpl } : {}), rawUrlOf: (id) => `http://127.0.0.1:${endpoints.flvPort}/raw/live/${id}.flv` });

    // node-media-server's own session registry (in memory), not the store.
    function nms(id) { return context.sessions.get(id); }
    function stopNms(id) { const s = nms(id); if (s) { try { s.reject(); } catch { /* socket already gone */ } } }

    function on(event, fn) {
        const wrapped = async (...args) => {
            try { await fn(...args); } catch (err) {
                // A throw inside a node-media-server event is an uncaught exception, and that would
                // take every publisher on this worker with it.
                log.error(`[rtmp] ${event} handler failed: ${err.stack || err}`);
            }
        };
        context.nodeEvent.on(event, wrapped);
        handlers.push([event, wrapped]);
    }

    function isPublicSocket(session) {
        return Boolean(session && session.socket && publicPorts.has(session.socket.localPort));
    }

    /**
     * Admission of a publish: the key and the one-open-session rule are read from the store (PostgreSQL, async), but
     * node-media-server's onPublish is synchronous and registers the stream right after 'prePublish'. So every RTMP
     * session's publish command waits here first (newRtmpServer wraps onPublish), and 'prePublish' consumes the answer.
     */
    const admissions = new Map();
    async function admit(s, streamPath) {
        if (!isPublicSocket(s)) return { error: 'not the public listener' };
        if (runtime.draining || !runtime.me || runtime.me.state !== 'ready') return { error: 'generation not taking sessions' };
        if (publishers.size >= config.rtmp.maxPublishersPerWorker) return { error: 'worker full' };
        const parts = String(streamPath).split('/');
        if (parts.length !== 3 || parts[1] !== 'live') return { error: 'bad path' };
        const r = await store.definitions.resolveIngestKey(parts[2], 'rtmp');
        if (r.error && door.enabled && (r.error === 'unknown_key' || r.error === 'malformed_key')) {
            // Not ours: maybe Live's (the RTMP door). Its key goes to Live once a minute at most, never to a log.
            const d = await door.ask(parts[2], s.ip);
            return d.ok ? { door: d.answer, doorId: newId('door') } : { error: `door: ${d.error}` };
        }
        if (r.error) return { error: r.error };
        const hold = holdOf(r.definition);
        // A rerun of this stream plays here: the streamer takes that very session over (the places see no reconnect, the
        // picture changes at their first keyframe). One elsewhere is ended by store.sessions.admit.
        if (config.alwaysOn.enabled) {
            const over = await reruns.handOver(r.definition, r.key);
            if (over) return takeRerun(over, r, hold);
        }
        // A source of this stream is pulled here (anything in): the streamer takes that session over the same way.
        if (config.sources.enabled) {
            const over = await pulls.handOver(r.definition, r.key);
            if (over) return takeRerun(over, r, hold);
        }
        if (config.hold.enabled) {
            // Back (same slot, another network, another app): a publisher of this worker that still hangs on the
            // session leaves as a lost source, and the new one goes on in the same session.
            const open = (await store.sessions.openFor(r.definition.id)).find(o => o.worker_id === runtime.me.id && relays.has(o.id));
            if (open) for (const [id, p] of publishers) if (p.sessionId === open.id) await stopNms(id);
            const h = open && held.get(open.id);
            if (h) {
                clearTimeout(h.timer);
                held.delete(open.id);
                return { sessionId: open.id, definitionId: r.definition.id, hint: r.key.hint, hold, resumed: true };
            }
        }
        const a = await store.sessions.admit({ definition: r.definition, key: r.key, protocol: 'rtmp', worker: runtime.me });
        if (a.error) return { error: a.error };
        return { sessionId: a.session.id, definitionId: r.definition.id, hint: r.key.hint, hold };
    }
    /** The rerun's (or pulled source's) relay is this session's from now on: it serves the readers, and reads the streamer once they publish. */
    function takeRerun({ sessionId, player }, r, hold) {
        const mine = { relay: player.relay, params: {}, lostAt: null, timer: null, rerun: true };
        const withCard = config.hold.enabled && hold.minutes > 0;
        player.handOver({
            params: () => ({ ...mine.params, ...mine.look }),
            card: withCard, // without the hold, a lost source shows no card: the readers wait, as for any stream
            onLost: () => { mine.lostAt ??= Date.now(); armStalled(sessionId, mine); },
            onBack: () => { mine.lostAt = null; clearTimeout(mine.timer); },
        });
        relays.set(sessionId, mine);
        return { sessionId, definitionId: r.definition.id, hint: r.key.hint, hold, resumed: true, rerun: true };
    }
    function admitThenPublish(session) {
        const onPublish = session.onPublish.bind(session);
        session.onPublish = (invokeMessage) => {
            // A second publish on a connection that already publishes: node-media-server answers
            // NetStream.Publish.BadConnection without touching the first stream.
            if (publishers.has(session.id)) return onPublish(invokeMessage);
            const streamPath = `/${session.appname}/${String(invokeMessage.streamName || '').split('?')[0]}`;
            admissionChain(admit(session, streamPath), async (adm) => {
                if (!session.isStarting) {
                    // The publisher left while it was being admitted: its session ends without going live.
                    if (adm.sessionId) await store.sessions.finish(adm.sessionId, { reason: 'publisher_disconnected', actor: `worker:${runtime.me.id}` });
                    if (adm.rerun) closeRelay(adm.sessionId); // the rerun it took over ended with it
                    return;
                }
                admissions.set(session.id, adm);
                onPublish(invokeMessage);
            }, (err) => {
                log.error(`[rtmp] admission failed: ${err.stack || err}`);
                admissions.set(session.id, { error: 'admission failed' });
                if (session.isStarting) onPublish(invokeMessage);
            }, log);
        };
    }

    on('prePublish', (id) => {
        const s = nms(id);
        if (!s) return;
        const reject = (why) => { log.log(`[rtmp] publish refused (${why}) from ${s.ip}`); s.reject(); };
        if (publishers.has(id)) return undefined;
        const adm = admissions.get(id);
        admissions.delete(id);
        if (!adm) return reject('not admitted');
        if (adm.error) return reject(adm.error);
        if (adm.door) {
            s.publishStreamPath = `/live/${adm.doorId}`;
            publishers.set(id, { door: adm.door, doorId: adm.doorId, sessionId: null, endReason: null, push: null });
            log.log(`[rtmp] door stream ${adm.doorId} accepted for ${adm.door.stream_ref}`);
            return undefined;
        }
        // Rename before node-media-server registers the publisher (it reads publishStreamPath
        // right after this synchronous event): from here on the stream is /live/<session id>.
        s.publishStreamPath = `/live/${adm.sessionId}`;
        publishers.set(id, { sessionId: adm.sessionId, definitionId: adm.definitionId, endReason: null, thumbTimer: null, resumed: Boolean(adm.resumed), hold: adm.hold });
        log.log(`[rtmp] session ${adm.sessionId} ${adm.resumed ? 'is back' : 'accepted'} for ${adm.definitionId} (key …${adm.hint})`);
    });

    on('postPublish', async (id) => {
        const p = publishers.get(id);
        if (!p) return;
        if (p.door) {
            p.push = createDoorPush({ rawUrl: `http://127.0.0.1:${endpoints.flvPort}/raw/live/${p.doorId}.flv`, liveUrl: p.door.live_url, holdS: p.door.hold_s, video: p.door.video, config, log,
                onGiveUp: () => { p.endReason = 'live_away'; stopNms(id); },
                // Video Live's server cannot take: Live says it to the streamer; OBS's log gets the same words, then it closes.
                onRefused: (why) => {
                    p.endReason = why.reason;
                    door.refused(p.door.stream_ref, why);
                    const s = nms(id);
                    try { if (s) s.sendStatusMessage(s.publishStreamId, 'error', 'NetStream.Publish.Rejected', why.words); } catch { /* socket already gone */ }
                    stopNms(id);
                } });
            p.push.start();
            await countDoor();
            return;
        }
        const t = p.resumed ? await resumed(p) : await store.sessions.transition(p.sessionId, 'live', { reason: 'media_flowing', actor: `worker:${runtime.me.id}` });
        if (!t.ok) {
            // The coordinator failed it meanwhile (lease) — the transport must not outlive its record.
            log.warn(`[rtmp] session ${p.sessionId} could not go live (${t.code}); closing`);
            await stopNms(id);
            return;
        }
        // A stream held for 0 minutes (the streamer chose off) gets no relay: a lost source ends it, as without the hold.
        let r = relays.get(p.sessionId);
        // A rerun taken over has its relay whether the hold is on or not (the places read it already).
        if ((r && r.rerun) || (config.hold.enabled && (r || p.hold.minutes > 0))) {
            if (!r) {
                r = { params: {}, lostAt: null, timer: null };
                const mine = r;
                r.relay = createHoldRelay({ sessionId: p.sessionId, rawUrl: `http://127.0.0.1:${endpoints.flvPort}/raw/live/${p.sessionId}.flv`, params: () => ({ ...mine.params, ...mine.look }), config, log,
                    onLost: () => { mine.lostAt ??= Date.now(); armStalled(p.sessionId, mine); },
                    onBack: () => { mine.lostAt = null; clearTimeout(mine.timer); } });
                relays.set(p.sessionId, r);
            }
            r.look = { background: p.hold.background, text: p.hold.text };
            r.minutes = config.hold.enabled ? p.hold.minutes : 0;
            r.relay.attach();
            // Back, but not a picture yet: the time of this loss goes on until the source's pictures are out again.
            if (r.lostAt) armStalled(p.sessionId, r);
        }
        startThumbnails(p);
    });

    /** A resumed publisher: the session is live already; only its source comes back. */
    async function resumed(p) {
        const s = await store.sessions.get(p.sessionId);
        if (!s || s.state !== 'live') return { ok: false, code: 'not_live' };
        await store.sessions.setSourceLost(p.sessionId, false);
        return { ok: true };
    }

    function closeRelay(sessionId) {
        const r = relays.get(sessionId);
        relays.delete(sessionId);
        if (r) { clearTimeout(r.timer); r.relay.close(); }
    }

    /** What is left of the streamer's hold time: it runs once from the first loss, whatever the connection does meanwhile. */
    const holdLeft = (r, minutes) => Math.max(0, (r.lostAt || Date.now()) + minutes * config.hold.minuteMs - Date.now());

    /** An encoder that is connected and sends nothing: when the time is over the stream ends, its connection with it. */
    function armStalled(sessionId, r) {
        clearTimeout(r.timer);
        if (held.has(sessionId)) return; // it left: the held session's own timer ends it
        r.timer = setTimeout(() => {
            if (relays.get(sessionId) !== r || !r.lostAt || held.has(sessionId)) return;
            for (const [id, p] of publishers) {
                if (p.sessionId !== sessionId) continue;
                p.endReason = 'source_lost';
                stopNms(id);
            }
        }, holdLeft(r, r.minutes));
        r.timer.unref?.();
    }

    /** The held session's time is over (or the worker must go): it ends properly, the readers with it. */
    async function endHeld(sessionId, reason) {
        const h = held.get(sessionId);
        if (!h) return false;
        clearTimeout(h.timer);
        pendingEnds++;
        try { await store.sessions.finish(sessionId, { reason, actor: `worker:${runtime.me.id}` }); } finally { held.delete(sessionId); pendingEnds--; }
        closeRelay(sessionId);
        log.log(`[rtmp] session ${sessionId} ended (${reason})`);
        if (runtime.draining) runtime.exitWhenIdle();
        return true;
    }

    on('donePublish', async (id) => {
        const p = publishers.get(id);
        if (!p) return;
        if (p.door) {
            // OBS left (or Live ended it): the push ends at once, as a real end looks to Live.
            publishers.delete(id);
            if (p.push) p.push.end();
            if (p.sessionId) await endDoorSession(p, p.endReason || 'publisher_disconnected');
            log.log(`[rtmp] door stream ${p.doorId} ended (${p.endReason || 'publisher_disconnected'})`);
            await countDoor();
            if (runtime.draining) runtime.exitWhenIdle();
            return;
        }
        // A proper end (deleteStream/closeStream) ends at once; a dropped connection is held while the card shows.
        const proper = Boolean(nms(id) && nms(id).properEnd);
        if (p.thumbTimer) { clearInterval(p.thumbTimer); p.thumbTimer = null; }
        publishers.delete(id);
        if (!proper && !p.endReason && relays.has(p.sessionId) && config.hold.enabled && p.hold.minutes > 0) {
            const r = relays.get(p.sessionId);
            clearTimeout(r.timer);
            const left = holdLeft(r, p.hold.minutes);
            r.lostAt ??= Date.now();
            held.set(p.sessionId, { p, timer: setTimeout(() => endHeld(p.sessionId, 'source_lost').catch((err) => log.error(`[rtmp] hold end: ${err.stack || err}`)), left) });
            log.log(`[rtmp] session ${p.sessionId}: source lost, held for ${Math.round(left / config.hold.minuteMs * 10) / 10} of ${p.hold.minutes} min`);
            await store.sessions.setSourceLost(p.sessionId, true);
            return;
        }
        closeRelay(p.sessionId); // before node-media-server ends the relay's own read, so no card comes up
        pendingEnds++;
        try {
            await store.sessions.finish(p.sessionId, { reason: p.endReason || 'publisher_disconnected', actor: `worker:${runtime.me.id}` });
        } finally {
            pendingEnds--;
        }
        log.log(`[rtmp] session ${p.sessionId} ended (${p.endReason || 'publisher_disconnected'})`);
        if (runtime.draining) runtime.exitWhenIdle();
    });

    on('prePlay', async (id, streamPath) => {
        const s = nms(id);
        if (!s) return;
        // RTMP play only on the loopback play port, and only by session path.
        if (s instanceof NodeRtmpSession && s.socket.localPort !== endpoints.rtmpPlayPort) { s.reject(); return; }
        if (!SESSION_PATH_RE.test(String(streamPath))) s.reject();
    });

    async function refreshMediaInfo() {
        for (const [id, p] of publishers) {
            const s = nms(id);
            if (!s || !s.isPublishing || (p.door && !p.sessionId)) continue;
            const r = relays.get(p.sessionId);
            if (r) r.params = { width: s.videoWidth, height: s.videoHeight, fps: s.videoFps, sampleRate: s.audioSamplerate, channels: s.audioChannels };
            await store.sessions.setMediaInfo(p.sessionId, {
                video_codec: s.videoCodecName || null,
                width: s.videoWidth || null,
                height: s.videoHeight || null,
                fps: s.videoFps || null,
                audio_codec: s.audioCodecName || null,
                audio_samplerate: s.audioSamplerate || null,
                bitrate_kbps: s.bitrate || null,
                // Live records a door stream itself (it gets the push): never a second recording here (store/recordings.js).
                ...(p.door ? { source: 'door' } : {}),
            });
        }
    }

    /**
     * How many streams came through the door: in the worker row (endpoints.door_streams) for /api/health and metrics.
     * With their places on, also the slots (Live's stream_ref) of door streams still waiting for their session
     * (endpoints.door_waiting): POST /api/v1/live-feeds refuses Live's feed of those, so between the end of Live's feed
     * session and the door's own no second source starts the stream's places.
     */
    async function countDoor() {
        if (!door.enabled || !endpoints || !runtime.me) return;
        const mine = [...publishers.values()].filter(p => p.door);
        const waiting = door.places ? [...new Set(mine.filter(waits).map(p => p.door.stream_ref))].sort() : [];
        if (endpoints.door_streams === mine.length && String(endpoints.door_waiting || []) === String(waiting)) return;
        endpoints = { ...endpoints, door_streams: mine.length, ...(door.places ? { door_waiting: waiting } : {}) };
        await store.workers.setEndpoints(runtime.me.id, endpoints);
    }
    /** A door stream whose places will run from the door: no session yet, not ended by hand, and its stream is ours. */
    const waits = (p) => !p.sessionId && !p.placesOff && !p.notOurs;

    /** Live ends, kicks or bans (POST /internal/rtmp-door/:stream_ref/end on the API, then here): OBS's side closes. */
    function endDoor(ref) {
        door.forget(ref);
        let n = 0;
        for (const [id, p] of publishers) if (p.door && p.door.stream_ref === ref) { p.endReason = 'ended_by_live'; stopNms(id); n++; }
        return n;
    }

    /**
     * A door stream's own places (OPENRE_RTMP_DOOR_PLACES): its OpenRestream stream, found by Live's stream_ref, gets an
     * ordinary RTMP session on this worker, read from the door's feed (no second pull of Live's feed), so the coordinator
     * starts its destinations, and they run on while Live restarts. The door wins over Live's feed: an open session
     * of Live's feed for the stream is asked to end (its worker ends it at its next beat), and this is tried again at each
     * heartbeat (the first from its first key frame) until the door has the stream. Nothing is started when no destination is on, or before a key frame.
     */
    async function doorPlaces(nmsId, p) {
        // Only once a picture the door passes on has come: a stream refused in words never starts a place.
        if (!door.places || p.sessionId || p.placesOff || p.attaching || runtime.draining || !runtime.me || !p.push.stats().picture) return;
        p.attaching = true;
        try {
            const d = await definitionFor(store, p.door);
            p.notOurs = !d; // another user's slot, or no stream here for it: Live's feed of that slot is not held back
            if (!d || !(await store.outputs.canSend(d.id))) return;
            // Always on: a rerun of the stream plays here. The door's stream takes that very session over, as an RTMP
            // streamer does (takeRerun), so every place keeps its one connection; one elsewhere is ended by admit.
            const over = config.alwaysOn.enabled ? await reruns.handOver(d, null, 'door') : null;
            if (over) return await doorTakesRerun(nmsId, p, over);
            const a = await store.sessions.admit({ definition: d, key: null, protocol: 'rtmp', worker: runtime.me, source: 'door' });
            if (a.error === 'duplicate_publisher') {
                const other = await store.sessions.get(a.existing);
                if (other && other.media_info && other.media_info.source === 'live_feed' && await store.sessions.requestEnd(other.id, `rtmp-door:${p.doorId}`)) {
                    log.log(`[rtmp] door stream ${p.doorId}: Live's feed session ${other.id} of the same stream is asked to end`);
                }
                return;
            }
            if (a.error) return;
            const sessionId = a.session.id;
            if (publishers.get(nmsId) !== p) { await store.sessions.finish(sessionId, { reason: 'publisher_disconnected', actor: `worker:${runtime.me.id}` }); return; }
            p.sessionId = sessionId;
            doorSessions.set(sessionId, p);
            const t = await store.sessions.transition(sessionId, 'live', { reason: 'media_flowing', actor: `worker:${runtime.me.id}` });
            if (!t.ok) { doorSessions.delete(sessionId); p.sessionId = null; p.placesOff = true; return; }
            log.log(`[rtmp] door stream ${p.doorId}: session ${sessionId} feeds the places of ${d.id}`);
            startThumbnails(p);
        } finally { p.attaching = false; }
    }

    /** The rerun's relay is the door session's from now on: it reads the door's feed (raw, by the session id). */
    async function doorTakesRerun(nmsId, p, { sessionId, player }) {
        const mine = { relay: player.relay, params: {}, lostAt: null, timer: null, rerun: true };
        // No card of our own: the door holds OBS, and a lost OBS ends the door stream and this session with it.
        player.handOver({ params: () => ({ ...mine.params, ...mine.look }), card: false });
        relays.set(sessionId, mine);
        doorSessions.set(sessionId, p);
        p.sessionId = sessionId;
        if (publishers.get(nmsId) !== p) return await endDoorSession(p, 'publisher_disconnected'); // OBS left meanwhile
        mine.relay.attach();
        log.log(`[rtmp] door stream ${p.doorId}: takes the rerun session ${sessionId} over`);
        startThumbnails(p);
    }

    async function endDoorSession(p, reason) {
        const sessionId = p.sessionId;
        doorSessions.delete(sessionId);
        closeRelay(sessionId); // a rerun it took over
        p.sessionId = null;
        if (p.thumbTimer) { clearInterval(p.thumbTimer); p.thumbTimer = null; }
        pendingEnds++;
        try { await store.sessions.finish(sessionId, { reason, actor: `worker:${runtime.me.id}` }); } finally { pendingEnds--; }
        log.log(`[rtmp] session ${sessionId} of door stream ${p.doorId} ended (${reason})`);
    }

    /** Live thumbnails from the loopback HTTP-FLV this worker serves (decision 4). Best effort. */
    function startThumbnails(p) {
        if (!thumbnails.enabled || p.thumbTimer || !endpoints.flvPort) return;
        const flvUrl = `http://127.0.0.1:${endpoints.flvPort}/live/${p.sessionId}.flv`;
        const grab = async () => {
            try { const buf = await thumbnails.capture(['-i', flvUrl]); if (buf) await thumbnails.publish(store, p.sessionId, buf, { protocol: 'rtmp' }); }
            catch (err) { log.warn(`[rtmp] thumbnail ${p.sessionId}: ${err.message}`); }
        };
        p.thumbTimer = setInterval(() => grab().catch(() => {}), config.webrtc.thumbnails.intervalMs);
        p.thumbTimer.unref?.();
        grab().catch(() => {});
    }

    async function endSession(sessionId, reason) {
        if (reruns.has(sessionId)) return await reruns.end(sessionId, reason);
        if (pulls.has(sessionId)) return await pulls.end(sessionId, reason);
        if (held.has(sessionId)) return await endHeld(sessionId, reason);
        // A door stream's places end; OBS's push to Live goes on (ending that is Live's: /internal/rtmp-door/…/end).
        const dp = doorSessions.get(sessionId);
        if (dp) { dp.placesOff = true; await endDoorSession(dp, reason); return true; }
        for (const [id, p] of publishers) {
            if (p.sessionId === sessionId) { p.endReason = reason; await stopNms(id); return true; }
        }
        // Not ours any more (publisher already gone): make sure the record is closed. Counted so a
        // drained generation does not exit before the write lands.
        pendingEnds++;
        try { await store.sessions.finish(sessionId, { reason, actor: `worker:${runtime.me.id}` }); } finally { pendingEnds--; }
        if (runtime.draining) runtime.exitWhenIdle();
        return false;
    }

    async function endAll(reason) {
        for (const [id, p] of publishers) { p.endReason = reason; await stopNms(id); }
    }

    function closePublic() {
        if (!publicServers.length) return;
        for (const srv of publicServers.splice(0)) srv.close();
        log.log('[rtmp] public listener closed; running publishers stay until they leave');
    }

    function closeAll() {
        closePublic();
        for (const h of held.values()) clearTimeout(h.timer);
        held.clear();
        for (const id of [...relays.keys()]) closeRelay(id);
        reruns.close();
        pulls.close();
        const closing = [];
        for (const srv of [playServer, flvServer]) {
            if (!srv) continue;
            // Loopback players (Media's recorder, restream ffmpeg, the playback proxy) would keep
            // close() waiting forever: node-media-server parks them as idle players.
            for (const sock of srv.openSockets || []) sock.destroy();
            srv.closeAllConnections?.();
            closing.push(new Promise(r => srv.close(() => r())));
        }
        playServer = null;
        flvServer = null;
        for (const [event, fn] of handlers.splice(0)) context.nodeEvent.removeListener(event, fn);
        return Promise.all(closing);
    }

    function newRtmpServer() {
        const srv = net.createServer((socket) => {
            srv.openSockets.add(socket);
            socket.on('close', () => srv.openSockets.delete(socket));
            const session = new NodeRtmpSession(nmsConfig, socket);
            // deleteStream/closeStream while the connection is up is a proper end; stop() (the socket went) clears
            // isStarting before it deletes the stream.
            const onDeleteStream = session.onDeleteStream.bind(session);
            session.onDeleteStream = (m) => {
                if (session.isStarting && session.isPublishing && Number(m.streamId) === session.publishStreamId) session.properEnd = true;
                return onDeleteStream(m);
            };
            admitThenPublish(session);
            session.run();
        });
        srv.openSockets = new Set();
        return srv;
    }

    async function start() {
        // Internal endpoints first: they are how this generation is reached, so they go in the
        // worker row before it can take a session.
        playServer = newRtmpServer();
        const rtmpPlayPort = await listenInRange(playServer, config.rtmp.internalPortMin, config.rtmp.internalPortMax);
        flvServer = http.createServer((req, res) => {
            const url = new URL(req.url, 'http://127.0.0.1');
            const end = /^\/door\/([^/]{1,240})\/end$/.exec(url.pathname);
            if (req.method === 'POST' && end && door.enabled) {
                let ref = '';
                try { ref = decodeURIComponent(end[1]); } catch { /* not a ref */ }
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ ended: endDoor(ref) }));
            }
            const m = /^(\/raw)?\/live\/((?:ses|dor)_[0-9A-HJKMNP-TV-Z]{26})\.flv$/.exec(url.pathname);
            if (req.method !== 'GET' || !m) { res.statusCode = 404; return res.end(); }
            const relay = !m[1] && relays.get(m[2]);
            const rerun = !m[1] && (reruns.relay(m[2]) || pulls.relay(m[2])); // a rerun, or a pulled source
            // A door stream's session: its places (or the relay of a rerun it took over, raw) read the door's own feed.
            const name = doorSessions.has(m[2]) ? doorSessions.get(m[2]).doorId : m[2];
            if (!relay && !rerun && !context.publishers.has(`/live/${name}`)) { res.statusCode = 404; return res.end(); }
            res.setHeader('Content-Type', 'video/x-flv');
            res.setHeader('Cache-Control', 'no-cache, no-store');
            // Readers get the relay (the source, or the card while it is away); the relay reads node-media-server's own.
            if (relay) return relay.relay.subscribe(res);
            if (rerun) return rerun.subscribe(res); // always on: the recording that plays
            req.url = `/live/${name}.flv`;
            req.nmsConnectionType = 'http';
            new NodeFlvSession(nmsConfig, req, res).run();
            return undefined;
        });
        const flvPort = await listenInRange(flvServer, config.rtmp.internalPortMin, config.rtmp.internalPortMax, new Set([rtmpPlayPort]));
        endpoints = { publicPort: config.rtmp.port, publicPorts: [...publicPorts], rtmpPlayPort, flvPort, ...(door.enabled ? { door_streams: 0 } : {}) };
        await runtime.register(endpoints);

        for (const port of publicPorts) {
            const srv = newRtmpServer();
            await new Promise((resolve, reject) => {
                srv.once('error', reject);
                srv.listen({ port, host: config.rtmp.bindHost, reusePort: true }, () => resolve());
            });
            srv.on('error', (err) => log.error(`[rtmp] public listener ${port}: ${err.message}`));
            publicServers.push(srv);
        }
        await runtime.ready();
        log.log(`[rtmp] generation ${runtime.me.generation} ready: publish ${config.rtmp.bindHost}:${[...publicPorts].join(',')}, play 127.0.0.1:${rtmpPlayPort}, flv 127.0.0.1:${flvPort}`);
        return endpoints;
    }

    return {
        start,
        runtime,
        endpoints: () => endpoints,
        publishers: () => [...publishers.values()],
        doorStreams: () => [...publishers.values()].filter(p => p.door).map(p => ({ door_id: p.doorId, stream_ref: p.door.stream_ref, session_id: p.sessionId || null, ...(p.push ? p.push.stats() : {}) })),
        holdState: (sessionId) => (relays.has(sessionId) ? relays.get(sessionId).relay.state() : null),
        reruns: () => reruns,
        pulls: () => pulls,
        drain: async (reason) => await runtime.drainNow(reason),
        close: closeAll,
    };
}

if (require.main === module) {
    (async () => {
        require('dotenv').config({ path: process.env.OPENRE_ENV_FILE || path.join(process.cwd(), '.env') });
        const { load, exitIfDrill } = require('../server/config');
        const { openRuntime } = require('../server/store');
        const config = load();
        exitIfDrill(config, 'openre-rtmp-ingest');
        const rt = await openRuntime({ config });
        const worker = createRtmpIngest({ rt });
        let started = false;
        worker.start().then(() => { started = true; }, (err) => { console.error(`[rtmp] failed to start: ${err.stack || err}`); process.exit(1); });
        // node-media-server's own server logs an uncaught exception and keeps going (NodeMediaServer.run
        // registers exactly that). A malformed packet from one encoder must not take every other
        // publisher on this worker down with it, so the worker keeps that behaviour once it is up.
        process.on('uncaughtException', (err) => {
            console.error(`[rtmp] uncaught exception (worker keeps running): ${err && err.stack || err}`);
            if (!started) process.exit(1);
        });
        for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => worker.drain(sig).catch((err) => console.error(`[rtmp] drain failed on ${sig}: ${err && (err.stack || err.message) || err}`)));
    })().catch((err) => { console.error(`[rtmp-ingest] failed to start: ${err && err.stack || err}`); process.exit(1); });
}

module.exports = { createRtmpIngest, listenInRange, admissionChain };
