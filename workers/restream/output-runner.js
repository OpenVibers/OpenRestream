'use strict';
/**
 * One restream output: one ffmpeg process pushing one session to one destination, restarted with
 * backoff and cut off by a circuit breaker. Ported from Live's RestreamManager._spawnFFmpeg and
 * _scheduleRestart (the same timings, live-ACK rule and rapid-crash detection), with two changes:
 * state is reported to the store (output row, logs, events) instead of an in-memory map, and a
 * failure only ever ends this output — the source session is never touched from here.
 */
const { spawn } = require('child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { randomUUID } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const http = require('http');
const { rtmpCopyArgs, captionsCopyArgs, rtmpShapeArgs, shapeEncodeArgs, shareCopyArgs, shapeOf, jsmpegArgs, webrtcArgs, withProgress, buildDestUrl, pinDestUrl, resolvePreset, customOverrides, friendlyError, redactUrl, redactText } = require('./ffmpeg-args');
const { validateDestinationUrl, checkResolvedHost } = require('../../server/destination-url');
const { roomFullWords } = require('./shape-encodes');
const { createCaptionsFlv } = require('./captions-flv');
const { createYouTubeCaptions } = require('../../server/captions/youtube-post');
const { captionsOf } = require('../../server/catalogue');

/** A free even UDP port (the WebRTC source's ffmpeg takes it and its +1 for RTCP). */
function freeUdpPort() {
    return new Promise((resolve, reject) => {
        const s = dgram.createSocket('udp4');
        s.once('error', reject);
        s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
}
async function allocateUdpPortPair() { const p = await freeUdpPort(); return p % 2 === 0 ? p : await freeUdpPort(); }

class OutputRunner {
    constructor({ outputId, destinationId, inputUrl, source = 'rtmp', sessionId = null, egressBase = null, store, config, log = console, spawnImpl = spawn, lookup, workerId = null, workerGeneration = null, outputEpoch = null, fetchImpl = globalThis.fetch, clock = null, mayStart = () => true, shapes = null, captions = null }) {
        this.outputId = outputId;
        this.workerId = workerId;
        this.workerGeneration = workerGeneration;
        this.outputEpoch = outputEpoch;
        // The store's clock: a receipt carries the time this worker saw the progress, not when its write landed.
        this.clock = clock || { now: () => Date.now() };
        this.mayStart = mayStart;
        // The worker's shape encodes (OPENRE_SHAPES), or null: then each place makes its own shape, as before.
        this.shapes = shapes;
        // The worker's caption lines (restream/captions-feed.js, OPENRE_CAPTIONS), or null: no place gets captions.
        this.captions = captions;
        this.captionsPlan = null;
        this.captionsStop = null;
        this.captionsWanted = false;
        this.captionsRecheckMs = 5000;
        this.lease = null;
        this.delivery = null;
        this.deliveryWrites = Promise.resolve();
        this.secrets = [];
        this.destinationId = destinationId;
        this.inputUrl = inputUrl;
        this.source = source;
        this.sessionId = sessionId;
        this.egressBase = egressBase;
        this.fetchImpl = fetchImpl;
        this.sdpPath = null;
        this.egressHandle = null;
        this.hasAudio = false;
        this.store = store;
        this.config = config;
        this.log = log;
        this.spawnImpl = spawnImpl;
        this.lookup = lookup;
        this.o = config.outputs;
        this.status = 'starting';
        this.proc = null;
        this.starting = null;
        this.retiring = null;
        this.retiringProc = null;
        this.restartAttempts = 0;
        this.restartDelay = this.o.restartBaseMs;
        this.rapidCrashCount = 0;
        this.everLive = false;
        this.stopped = false;
        this.timers = new Set();
        this.lastProgressReport = 0;
        this.platform = 'custom';
    }

    timer(fn, ms) {
        const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
        this.timers.add(t);
        return t;
    }

    async report(change, outputEpoch = this.outputEpoch) { try { return await this.store.outputs.report(this.outputId, change, { workerId: this.workerId, outputEpoch }); } catch (err) { this.log.error(`[restream] report ${this.outputId}: ${err.message}`); return null; } }
    async note(level, message) { try { await this.store.outputs.log(this.outputId, this.destinationId, level, this.scrub(message)); } catch { /* logs are best effort */ } }

    /** ffmpeg's stderr can echo the output URL: never let a destination key reach a log or event. */
    scrub(text) {
        let t = redactText(text);
        for (const s of this.secrets) if (s && s.length >= 4) t = t.split(s).join('****');
        return t;
    }

    async start() {
        if (this.stopped) return;
        if (!this.starting) this.starting = this.startOutput().finally(() => { this.starting = null; });
        return this.starting;
    }

    canStartOutput() {
        if (this.stopped) return false;
        if (this.mayStart()) return true;
        this.stop('worker draining', { reportState: false });
        return false;
    }

    async startOutput() {
        if (!this.canStartOutput()) return;
        // Bind this child before reading its destination or preparing input. A later Stop/Start
        // must replace it, not let a stale destination snapshot adopt the new epoch.
        if (!await this.refreshDeliveryEpoch()) return this.stop('no longer assigned', { reportState: false });
        if (!this.canStartOutput()) return;
        let dest;
        try { dest = await this.store.outputs.destinationForWorker(this.destinationId); } catch (err) {
            if (!this.canStartOutput()) return;
            return this.fail(`destination secrets unavailable: ${err.message}`, { cooldown: false });
        }
        if (!this.canStartOutput()) return;
        if (!dest || !dest.enabled || dest.hold_reason) return this.stop('destination disabled');
        this.platform = dest.platform || 'custom';
        this.secrets = [dest.stream_key, dest.srt_passphrase, dest.captions_url].filter(Boolean);
        const v = validateDestinationUrl(dest.server_url, { allowPrivate: this.o.allowPrivateHosts });
        if (!v.ok) return this.fail(v.error, { cooldown: false });
        const resolved = await checkResolvedHost(v.host, { allowPrivate: this.o.allowPrivateHosts, ...(this.lookup ? { lookup: this.lookup } : {}) });
        if (!this.canStartOutput()) return;
        if (!resolved.ok) return this.fail(`destination refused: ${resolved.error}`, { cooldown: false });
        const destUrl = buildDestUrl(dest);
        if (!destUrl) return this.fail('destination has no usable URL or stream key', { cooldown: false });
        this.preset = resolvePreset(dest);
        this.overrides = customOverrides(dest);
        this.shape = { shape: dest.shape || 'as_is', cropX: dest.crop_x ?? null, cropY: dest.crop_y ?? null, fit: dest.shape_fit || 'crop' };
        if (this.shapes && this.shape.shape !== 'as_is') {
            this.releaseShape();
            const webrtc = this.source === 'webrtc';
            // The whole picture is the key: a place only ever joins an encode of exactly its own shape.
            const lease = await this.shapes.acquire(webrtc ? `output:${this.outputId}` : `${this.sessionId}|${JSON.stringify(shapeOf(dest))}`,
                webrtc ? null : shapeEncodeArgs(this.source, this.inputUrl, this.preset, { overrides: this.overrides, ...this.shape }));
            if (!this.canStartOutput()) { lease?.release(); return; }
            if (!lease) return this.waitForRoom();
            this.lease = lease;
            this.waiting = null;
        }
        if (this.source === 'webrtc') {
            const prep = await this.prepareWebrtc();
            if (!this.canStartOutput()) return;
            // No source yet (the producer has not appeared): retry with the usual backoff.
            if (!prep.ok) return this.scheduleRestart(0, prep.error);
        }
        this.prepareDelivery(dest);
        this.captionsPlan = this.captionsPlanOf(dest);
        this.spawn(destUrl, resolved.addresses[0]);
    }

    /**
     * Open a PlainRTP egress on the worker that holds this session and write the SDP file ffmpeg
     * reads. The consumer (and its RTP stream to the ports ffmpeg will bind) is opened once and kept
     * across ffmpeg restarts, so only one egress consumer exists per output run.
     */
    async prepareWebrtc() {
        if (this.sdpPath && this.egressHandle) return { ok: true };
        // A prior open whose local setup failed still owns a handle. Never open another until it is gone.
        if (this.egressHandle && !await this.cleanupEgress()) return { ok: false, error: 'previous egress cleanup pending' };
        if (!this.canStartOutput()) return { ok: false, error: 'output no longer starting' };
        if (!this.egressBase || !this.sessionId) return { ok: false, error: 'no WebRTC egress endpoint for this session' };
        let res;
        try {
            const port = await allocateUdpPortPair();
            if (!this.canStartOutput()) return { ok: false, error: 'output no longer starting' };
            const r = await this.fetchImpl(`${this.egressBase}/rtp/${this.sessionId}?vport=${port}&aport=${port + 2}`, { signal: AbortSignal.timeout(8000) });
            if (!r.ok) { const body = await r.json().catch(() => ({})); return { ok: false, error: `WebRTC source not ready (${body.error || r.status})` }; }
            res = await r.json();
        } catch (err) {
            return { ok: false, error: `WebRTC egress request failed: ${err.message}` };
        }
        if (typeof res?.handle !== 'string' || !res.handle) return { ok: false, error: 'egress returned no handle' };
        this.egressHandle = res.handle; // retain ownership even if local setup below fails
        if (!this.canStartOutput()) return { ok: false, error: 'output no longer starting' };
        const sdpPath = path.join(os.tmpdir(), `openre-restream-${this.outputId}.sdp`);
        try { fs.writeFileSync(sdpPath, res.sdp, 'utf8'); } catch (err) { return { ok: false, error: `SDP not writable: ${err.message}` }; }
        this.sdpPath = sdpPath;
        this.hasAudio = Array.isArray(res.transports) && res.transports.length > 1;
        return { ok: true };
    }

    async cleanupEgress() {
        if (this.egressHandle) {
            if (!this.egressBase) return false;
            try {
                const res = await this.fetchImpl(`${this.egressBase}/rtp/${this.sessionId}/${this.egressHandle}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
                if (res.status !== 200 && res.status !== 404) return false;
                const result = await res.json();
                // The worker's typed session absence is conclusive; a generic 404 is not.
                if (!(res.status === 200 && result?.ok === true)
                    && !(res.status === 404 && result?.error === 'session_not_found')) return false;
            } catch { return false; }
            this.egressHandle = null;
        }
        if (this.sdpPath) {
            try { fs.unlinkSync(this.sdpPath); } catch (err) { if (err.code !== 'ENOENT') return false; }
            this.sdpPath = null;
        }
        return true;
    }

    waitForCleanupRetry(ms) { return sleep(ms); }

    async confirmCleanup() {
        for (let delay = 1000; ; delay = Math.min(10000, delay * 2)) {
            if (await this.cleanupEgress()) return;
            await this.waitForCleanupRetry(delay);
        }
    }

    /**
     * How this place gets captions (docs/captions.md), or null: OPENRE_CAPTIONS, its switch and its language, and a way
     * its platform takes. YouTube with its ingestion URL kept: one POST a line. A copied RTMP place that takes them in
     * the video: CEA-608 written into the copy. A place whose video is encoded here (a shape, JSMPEG, WebRTC) gets none
     * yet.
     */
    captionsPlanOf(dest) {
        if (!this.captions || !this.config.captions?.enabled || !Number(dest.captions) || !dest.captions_lang) return null;
        const { ways } = captionsOf(dest);
        const lang = dest.captions_lang;
        if (dest.platform === 'youtube' && dest.captions_url && ways.includes('http')) return { way: 'http', lang, url: dest.captions_url };
        const copied = this.source === 'rtmp' && !this.lease && (this.shape?.shape || 'as_is') === 'as_is' && /^http:\/\//.test(this.inputUrl || '');
        return ways.includes('embedded') && copied ? { way: 'embedded', lang } : null;
    }

    /**
     * Captions in the copied video: the loopback FLV read here, through the captions step, into ffmpeg's stdin. The step
     * passes the video on unchanged after any fault of its own (and when it cannot be made at all, the bytes go straight
     * in); only the source itself failing ends the run, as it would without captions.
     */
    pipeCaptions(proc, plan) {
        let step = null;
        try { step = createCaptionsFlv({ log: this.log }); } catch { step = null; }
        const end = (why) => {
            if (this.proc !== proc) return;
            this.note('warn', `the source stopped: ${why}`);
            try { proc.kill('SIGTERM'); } catch { /* */ }
        };
        proc.stdin.on('error', () => { /* ffmpeg closed its input: its exit says why */ });
        const req = http.get(this.inputUrl, { agent: false, timeout: 10000 }, (res) => {
            if (res.statusCode !== 200) { res.resume(); return end(`it answered ${res.statusCode}`); }
            res.on('error', () => end('the connection broke'));
            if (step) { step.stream.on('error', () => end('the captions step broke')); res.pipe(step.stream).pipe(proc.stdin); } else res.pipe(proc.stdin);
        });
        req.on('timeout', () => req.destroy(new Error('no data in time')));
        req.on('error', (err) => end(err.message === 'no data in time' ? 'no data in time' : 'no connection'));
        let unfollow = () => {};
        try { if (step) unfollow = this.captions.follow(this.sessionId, plan.lang, (line) => this.captionsWanted && step.say(line)); } catch { /* no lines: the video goes on */ }
        return () => { unfollow(); req.destroy(); };
    }

    /** Captions to YouTube by POST, one line after the other; a slow YouTube drops lines, never holds up the video. */
    postCaptions(plan) {
        const yt = createYouTubeCaptions({ url: plan.url, ...(this.config.captions.youtube || {}) });
        let chain = Promise.resolve();
        let waiting = 0;
        let said;
        return this.captions.follow(this.sessionId, plan.lang, (line) => {
            if (waiting >= 3 || !this.captionsWanted) return;
            waiting++;
            chain = chain.then(() => yt.say(line)).then((r) => {
                const now = r.sent ? 'sent' : `${r.why}${r.status ? ` (${r.status})` : ''}`;
                if (now !== said) this.note(r.sent ? 'info' : 'warn', r.sent ? 'captions go to YouTube' : `captions to YouTube: ${now}`);
                said = now;
            }, () => {}).finally(() => { waiting--; });
        });
    }

    /**
     * The place's captions for this run. Switched off (or another language, or YouTube's address removed) while it runs,
     * no more lines go within captionsRecheckMs; switched on, they start with the place's next run. A read that fails
     * keeps the last answer.
     */
    startCaptions(proc, plan) {
        this.stopCaptions();
        this.captionsWanted = true;
        const recheck = setInterval(async () => {
            try {
                const d = await this.store.outputs.destinationRow(this.destinationId);
                this.captionsWanted = Boolean(d && Number(d.captions) && d.captions_lang === plan.lang && (plan.way !== 'http' || d.captions_url_enc));
            } catch { /* keep the last answer */ }
        }, this.captionsRecheckMs);
        recheck.unref?.();
        let stop = null;
        try {
            stop = plan.way === 'embedded' ? this.pipeCaptions(proc, plan) : this.postCaptions(plan);
        } catch {
            this.note('warn', 'captions could not start; the video goes on without');
        }
        this.captionsStop = () => { clearInterval(recheck); this.captionsWanted = false; stop?.(); };
    }

    stopCaptions() {
        const stop = this.captionsStop;
        this.captionsStop = null;
        try { stop?.(); } catch { /* */ }
    }

    spawn(destUrl, address = null) {
        const pinned = pinDestUrl(destUrl, address);
        const preset = this.preset || resolvePreset({});
        const shape = this.shape || { shape: 'as_is', cropX: null };
        const overrides = this.overrides || {};
        const plan = this.captionsPlan;
        const embed = plan?.way === 'embedded' && !this.lease;
        const args = withProgress(embed ? captionsCopyArgs(pinned.url) : this.lease?.url ? shareCopyArgs(this.lease.url, pinned.url) : this.source === 'jsmpeg'
            ? jsmpegArgs(this.inputUrl, pinned.url, preset, { overrides, ...shape })
            : this.source === 'webrtc'
                ? webrtcArgs(this.sdpPath, pinned.url, preset, { hasAudio: this.hasAudio, overrides, ...shape })
                : shape.shape === 'as_is' ? rtmpCopyArgs(this.inputUrl, pinned.url) : rtmpShapeArgs(this.inputUrl, pinned.url, preset, { overrides, ...shape }));
        if (pinned.extra.length) args.splice(args.lastIndexOf(pinned.url), 0, ...pinned.extra);
        const rtmps = destUrl.startsWith('rtmps://');
        const bin = rtmps && this.o.ffmpegOpenSslPath && fs.existsSync(this.o.ffmpegOpenSslPath) ? this.o.ffmpegOpenSslPath : this.o.ffmpegPath;
        this.note('info', `starting ffmpeg → ${redactUrl(destUrl)}${bin !== this.o.ffmpegPath ? ' (openssl build)' : ''}`);
        let proc;
        try {
            proc = this.spawnImpl(bin, args, { stdio: [embed ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        } catch (err) {
            this.onExit(null, `spawn failed: ${err.message}`);
            return;
        }
        this.proc = proc;
        if (plan) this.startCaptions(proc, plan);
        const startedAt = Date.now();
        this.startedAt = startedAt;
        this.liveThisRun = false;
        this.liveUnreported = false;
        this.liveWrite = null;
        this.status = 'starting';
        this.report({ state: 'starting', started_at: startedAt, restart_attempts: this.restartAttempts, next_restart_at: null });

        let stderr = '';
        let progressBuf = '';
        let progressSeen = false;
        const cur = {};
        const last = { frame: 0, outMs: 0 };
        proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4096) stderr = stderr.slice(-4096); });
        proc.stdout.on('data', (d) => {
            if (this.proc !== proc || this.stopped) return;
            progressBuf += d.toString();
            if (progressBuf.length > 8192) progressBuf = progressBuf.slice(-8192);
            let nl;
            while ((nl = progressBuf.indexOf('\n')) >= 0) {
                const line = progressBuf.slice(0, nl).trim();
                progressBuf = progressBuf.slice(nl + 1);
                const eq = line.indexOf('=');
                if (eq <= 0) continue;
                const k = line.slice(0, eq);
                const val = line.slice(eq + 1).trim();
                if (k === 'frame') cur.frame = +val || 0;
                else if (k === 'fps') cur.fps = +val || 0;
                else if (k === 'bitrate') cur.bitrate_kbps = val.endsWith('kbits/s') ? +parseFloat(val) || 0 : null;
                else if (k === 'speed') cur.speed = val === 'N/A' ? null : +parseFloat(val) || 0;
                else if (k === 'drop_frames') cur.dropped = +val || 0;
                else if (k === 'out_time_us' || k === 'out_time_ms') cur.out_ms = Math.round((+val || 0) / 1000);
                else if (k === 'progress') {
                    progressSeen = true;
                    cur.at = Date.now();
                    const observedAt = this.clock.now();
                    const advanced = (cur.frame || 0) > last.frame || (cur.out_ms || 0) > last.outMs;
                    last.frame = Math.max(last.frame, cur.frame || 0);
                    last.outMs = Math.max(last.outMs, cur.out_ms || 0);
                    if (!this.liveThisRun && ((cur.frame || 0) > 0 || (cur.out_ms || 0) > 0)) this.confirmLive(proc);
                    else if (advanced) this.reportLive(proc); // a failed one-time live write is retried on new media
                    if (advanced) this.deliveryProgress(proc, cur, observedAt);
                    if (Date.now() - this.lastProgressReport > 2000) {
                        this.lastProgressReport = Date.now();
                        this.report({ progress: { ...cur } });
                    }
                }
            }
        });
        proc.on('error', (err) => { if (this.proc === proc) this.onExit(null, `ffmpeg error: ${err.message}`); });
        proc.on('close', (code) => {
            if (this.proc !== proc) return;
            const lastLines = stderr.split('\n').filter(Boolean).slice(-5).join(' | ');
            this.onExit(code, lastLines);
        });
        // No progress at all within the ACK window: the ingest never took our data.
        this.timer(() => {
            if (this.proc !== proc || this.liveThisRun || this.stopped) return;
            if (progressSeen) { this.confirmLive(proc); return; }
            this.ackTimeout = true;
            this.note('warn', `no response from the ingest within ${this.o.liveAckTimeoutMs / 1000}s`);
            try { proc.kill('SIGTERM'); } catch { /* */ }
        }, this.o.liveAckTimeoutMs);
    }

    async refreshDeliveryEpoch() {
        if (!this.store.outputs.delivery || !this.workerId || this.outputEpoch == null) return true;
        let row;
        try {
            row = await this.store.outputs.outputRow(this.outputId);
        } catch {
            // Keep the last known epoch through the outage. The database still fences its writes;
            // a later successful worker poll retires this child if the epoch changed.
            return true;
        }
        if (!row || row.desired !== 'run' || row.worker_id !== this.workerId || row.worker_generation !== this.workerGeneration
            || row.session_id !== this.sessionId || row.destination_id !== this.destinationId
            || !['pending', 'starting', 'live', 'error'].includes(row.state)) return false;
        this.outputEpoch = row.delivery_epoch;
        return true;
    }

    prepareDelivery(dest) {
        if (!this.store.outputs.delivery || !this.workerId || !this.sessionId
            || this.workerGeneration == null || this.outputEpoch == null || dest.delivery_generation == null) return;
        const attempt = {
            outputId: this.outputId, sessionId: this.sessionId, outputEpoch: this.outputEpoch,
            destinationId: this.destinationId, destinationGeneration: dest.delivery_generation,
            workerId: this.workerId, workerGeneration: this.workerGeneration, attemptId: randomUUID(),
            platform: dest.platform, channelRef: dest.channel_ref ?? null,
        };
        this.delivery = { attempt, frame: 0, outMs: 0, lastAt: null, observedAt: null, pending: false, attempted: false, registered: false };
    }

    deliveryProgress(proc, progress, observedAt = this.clock.now()) {
        const p = this.delivery;
        const current = () => this.proc === proc && !this.stopped && this.delivery === p;
        if (!p || !current() || p.pending
            || ((progress.frame || 0) <= p.frame && (progress.out_ms || 0) <= p.outMs)
            || (p.lastAt !== null && progress.at - p.lastAt < 2000)) return;
        p.lastAt = progress.at;
        p.observedAt = observedAt;
        p.frame = Math.max(p.frame, progress.frame || 0);
        p.outMs = Math.max(p.outMs, progress.out_ms || 0);
        p.pending = true;
        // Serialize registration, ack and cleanup across reconnects even within the same epoch.
        // Each new advancing progress tick can recover a transient failed write, without holding up FFmpeg.
        this.deliveryWrites = this.deliveryWrites.then(async () => {
            if (!current()) return;
            if (!p.registered) {
                p.attempted = true;
                p.registered = await this.store.outputs.delivery.begin(p.attempt);
            }
            // Stamp the time this progress was seen: a write that waited must not make old media look fresh.
            if (p.registered && current()) await this.store.outputs.delivery.acknowledge({ ...p.attempt, observedAt: p.observedAt });
        }).catch(() => {}).finally(() => { p.pending = false; });
    }

    endDelivery() {
        const p = this.delivery;
        this.delivery = null;
        if (p) {
            this.deliveryWrites = this.deliveryWrites.then(async () => {
                // A failed/ambiguous write may have committed. Deleting by this attempt ID is safe.
                if (p.attempted) await this.store.outputs.delivery.end(p.attempt);
            }).catch(() => {});
        }
    }

    async confirmLive(proc) {
        if (this.proc !== proc || this.liveThisRun || this.stopped) return;
        this.liveThisRun = true;
        this.everLive = true;
        this.rapidCrashCount = 0;
        this.status = 'live';
        try { await this.store.outputs.clearDestinationCooldown(this.destinationId); } catch { /* */ }
        if (this.proc !== proc || this.stopped) return;
        this.liveAt = Date.now();
        this.liveUnreported = true;
        this.reportLive(proc);
        this.note('info', 'output is live');
        this.timer(() => {
            if (this.proc === proc && this.status === 'live') {
                this.restartAttempts = 0;
                this.restartDelay = this.o.restartBaseMs;
                this.rapidCrashCount = 0;
                this.report({ restart_attempts: 0 });
            }
        }, this.o.stableMs);
    }

    /**
     * The run's one `live` state write (epoch-guarded like every report). Live reads a receipt only while the row says
     * live, so until this write lands it is retried on each advancing progress tick, one at a time, without touching
     * the encoder.
     */
    reportLive(proc) {
        if (!this.liveUnreported || this.liveWrite || this.proc !== proc || this.stopped) return;
        this.liveWrite = this.report({ state: 'live', live_at: this.liveAt, last_error: null })
            .then((row) => { if (row && this.proc === proc) this.liveUnreported = false; })
            .finally(() => { this.liveWrite = null; });
    }

    /** This place's share of a shape encode goes: the encode stops when it was the last place of that shape. */
    releaseShape() {
        const lease = this.lease;
        this.lease = null;
        lease?.release();
    }

    /** The room for shape encodes is full: say so, try again in a while, and never send another shape meanwhile. */
    waitForRoom() {
        const words = roomFullWords(this.o.shapesRoom);
        const wait = this.o.shapesRoomRetryMs || 5000;
        if (this.waiting !== words) this.note('warn', words);
        this.waiting = words;
        this.status = 'error';
        this.report({ state: 'error', last_error: words, next_restart_at: Date.now() + wait });
        this.timer(() => { this.start().catch(err => this.fail(err.message, { cooldown: false })); }, wait);
    }

    onExit(code, raw) {
        this.proc = null;
        this.stopCaptions();
        this.releaseShape();
        this.endDelivery();
        if (this.stopped) return;
        const ran = Date.now() - (this.startedAt || Date.now());
        if (code === 0) {
            this.status = 'stopped';
            this.stopped = true;
            this.note('info', `ffmpeg exited cleanly after ${(ran / 1000).toFixed(1)}s`);
            // A clean exit means the source ended; the session transition stops the output. This run is over, so its
            // WebRTC egress goes too, before the worker may start a replacement (which opens its own).
            this.retire(null, () => this.report({ state: 'stopped', ended_at: Date.now() }));
            return;
        }
        const message = this.scrub(this.ackTimeout
            ? `No response from the ingest within ${this.o.liveAckTimeoutMs / 1000}s — ${friendlyError(raw, this.platform)}`
            : friendlyError(raw || `ffmpeg exit code ${code}`, this.platform));
        this.ackTimeout = false;
        this.note('error', `ffmpeg exited (code ${code}) after ${(ran / 1000).toFixed(1)}s: ${message}`);
        this.status = 'error';
        this.report({ state: 'error', last_error: message });
        this.scheduleRestart(ran, message);
    }

    scheduleRestart(ranMs, message) {
        if (this.stopped) return;
        if (this.restartAttempts >= this.o.maxRestarts) return this.fail(`${message} (gave up after ${this.o.maxRestarts} restarts)`, { cooldown: !this.everLive });
        if (!this.liveThisRun && ranMs < this.o.rapidCrashMs) {
            this.rapidCrashCount++;
            this.restartDelay = Math.min(this.restartDelay * 2, this.o.restartMaxMs);
        } else {
            this.rapidCrashCount = 0;
        }
        if (this.rapidCrashCount >= this.o.rapidCrashGiveUp && !this.everLive) {
            return this.fail(`${message} (${this.rapidCrashCount} rapid crashes without ever going live)`, { cooldown: true });
        }
        const delay = this.restartDelay;
        this.restartDelay = Math.min(this.restartDelay * 1.5, this.o.restartMaxMs);
        this.restartAttempts++;
        this.report({ restart_attempts: this.restartAttempts, next_restart_at: Date.now() + delay });
        this.timer(() => { this.start().catch(err => this.fail(err.message, { cooldown: false })); }, delay);
        return undefined;
    }

    /** The circuit breaker: this output is done; the destination may cool down. */
    async fail(message, { cooldown }) {
        if (this.stopped) return;
        message = this.scrub(message);
        this.stopped = true;
        this.stopCaptions();
        this.endDelivery();
        this.clearTimers();
        this.releaseShape();
        this.retire(null, async () => {
            let cooldownMinutes = null;
            if (cooldown) {
                const r = await this.store.outputs.markDestinationFailure(this.destinationId, message);
                cooldownMinutes = r ? r.cooldownMinutes : null;
            }
            this.status = 'failed';
            this.note('error', `output failed: ${message}${cooldownMinutes ? ` (destination cooling down ${cooldownMinutes} min)` : ''}`);
            await this.report({ state: 'failed', last_error: message, ended_at: Date.now(), next_restart_at: null, cooldown_minutes: cooldownMinutes });
        });
    }

    /**
     * The end of this runner, whatever ended it: wait for a pending start (it may still open a WebRTC egress) and for
     * `pending` (the encoder's exit), settle old receipt writes, confirm egress removal, and then run `after`. The worker starts
     * no replacement and hands nothing over while `retiring` is set, so two encoders or two egresses never overlap.
     * A start that fails calls this from inside itself: `pending` must never wait on `retiring`.
     */
    retire(pending = null, after = null) {
        if (this.retiring) return this.retiring;
        this.retiring = Promise.allSettled([this.starting, pending, this.deliveryWrites])
            .then(() => this.confirmCleanup())
            .then(async () => {
                try { await after?.(); } catch { /* terminal reporting is best effort after confirmed cleanup */ }
                this.retiring = null;
            });
        return this.retiring;
    }

    stop(reason = 'stopped', { outputEpoch = this.outputEpoch, reportState = true } = {}) {
        if (this.stopped && !this.proc) return;
        this.stopped = true;
        this.endDelivery();
        this.clearTimers();
        const proc = this.proc;
        this.proc = null; // Retired callbacks must no longer report or attest.
        this.stopCaptions();
        this.retiringProc = proc;
        const exited = proc && new Promise(resolve => {
            const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* */ } }, 5000);
            timer.unref?.();
            proc.once('close', () => { clearTimeout(timer); this.retiringProc = null; resolve(); });
            try { proc.kill('SIGTERM'); } catch { /* */ }
        });
        // A delayed start may still finish setting up WebRTC egress. Only clean up and allow a
        // replacement after setup and process teardown finish; both use the same output's SDP path.
        this.releaseShape();
        this.retire(exited, () => reportState && this.report({ state: 'stopped', ended_at: Date.now(), next_restart_at: null }, outputEpoch));
        this.status = 'stopped';
        this.note('info', `output stopped (${reason})`);
    }

    clearTimers() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); }
}

module.exports = { OutputRunner };
