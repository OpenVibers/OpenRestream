'use strict';
/**
 * openre-restream-worker — runs restream outputs (unit openre-restream-worker@<release>.service).
 *
 * The coordinator assigns each pending output to the newest ready restream generation; this
 * process picks up the outputs assigned to it, runs one ffmpeg per output (OutputRunner, ported
 * from Live's restream manager) and reports state, progress and logs. It pulls the source from the
 * RTMP worker that owns the session (its loopback HTTP-FLV endpoint), so it never needs a key.
 *
 * Drain: a draining generation keeps its outputs running until their sessions end; at the drain
 * deadline it stops them and releases them to the coordinator, which hands them to the newest
 * generation (the destination sees one reconnect). Then the process exits.
 */
const path = require('path');
const { OutputRunner } = require('./restream/output-runner');
const { createShapeEncodes } = require('./restream/shape-encodes');
const { createCaptionFeed } = require('./restream/captions-feed');
const { createWorkerRuntime } = require('./runtime');

function createRestreamWorker({ rt, log = console, exit = (code) => process.exit(code), spawnImpl, lookup }) {
    const { store, config } = rt;
    const runners = new Map(); // output id → OutputRunner
    // OPENRE_SHAPES: places of one session with the same shape and size share one encode, at most shapesRoom at once.
    const shapes = config.outputs.shapes
        ? createShapeEncodes({ room: config.outputs.shapesRoom, ffmpegPath: config.outputs.ffmpegPath, log, ...(spawnImpl ? { spawnImpl } : {}) }) : null;
    // OPENRE_CAPTIONS: one reader of each session's caption lines for the places that take them (docs/captions.md).
    const captions = config.captions && config.captions.enabled ? createCaptionFeed({ lines: store.captions, log }) : null;
    let pollTimer = null;
    let closing = false;
    let drainRequests = 0;
    const mayStart = () => !closing && !runtime.draining && !drainRequests;

    const runtime = createWorkerRuntime({
        rt, kind: 'restream', log, exit,
        hooks: {
            onDrainDeadline: async () => await handOver(),
            onLost: () => { closing = true; clearTimeout(pollTimer); return stopAll('worker lost'); },
            activeCount: () => runners.size,
            onExit: async () => { closing = true; clearTimeout(pollTimer); shapes?.close(); captions?.close(); if (runtime.me) await store.outputs.release(runtime.me.id); },
        },
    });

    /** The loopback source URL for a session's protocol, or null when OpenRestream cannot restream it yet. */
    async function inputUrlFor(session) {
        if (session.protocol === 'rtmp') {
            const pb = await store.sessions.playback(session);
            return pb && pb.flv ? pb.flv.internal_url : null;
        }
        if (session.protocol === 'jsmpeg') {
            const pb = await store.sessions.playback(session);
            return pb && pb.jsmpeg ? pb.jsmpeg.tap_internal_url : null;
        }
        return null;
    }

    async function poll() {
        if (closing || !runtime.me) return;
        const rows = await store.outputs.forWorker(runtime.me.id);
        const seen = new Set();
        for (const row of rows) {
            seen.add(row.id);
            let runner = runners.get(row.id);
            const session = await store.sessions.get(row.session_id);
            if (closing) return;
            const shouldRun = row.desired === 'run' && session && session.state === 'live';
            const guard = { workerId: runtime.me.id, outputEpoch: row.delivery_epoch };
            const epochChange = runner?.outputEpoch != null && row.delivery_epoch != null
                ? BigInt(row.delivery_epoch) - BigInt(runner.outputEpoch) : 0n;
            // While the poll awaited its session, a reconnect may already have observed a newer epoch.
            if (epochChange < 0n) continue;
            if (!shouldRun) {
                if (runner && !runner.stopped) {
                    // The poll saw the Stop (which increments the epoch); an older callback did not.
                    runner.stop(row.desired === 'stop' ? 'stop requested' : 'session not live', guard);
                } else if (!runner?.retiring) {
                    runners.delete(row.id);
                    await store.outputs.report(row.id, { state: 'stopped', ended_at: Date.now() }, guard);
                }
                continue;
            }
            if (runner && !runner.stopped && epochChange > 0n) {
                // A complete Stop→Start (or a reconnect whose epoch read failed) can leave a
                // healthy process on a retired epoch. Its media cannot become the new attempt.
                runner.stop('output superseded', { reportState: false });
                continue;
            }
            if (runner?.retiring) continue; // No overlapping pushes or replacement egress cleanup.
            if (runner?.stopped) {
                runners.delete(row.id);
                if (epochChange === 0n && !runtime.draining) continue;
                runner = null;
            }
            if (runner) continue;
            // A draining generation starts nothing new: an output assigned to it that it does not run (not
            // started yet, or its encoder already closed after a missed Stop→Start while the row still says
            // live) goes back to the coordinator as pending for the newest generation, under this worker's
            // assignment and the epoch it read.
            if (runtime.draining) { await store.outputs.handBack(row.id, guard); seen.delete(row.id); continue; }
            if (!mayStart()) continue;
            // The source URL for RTMP (loopback FLV) and JSMPEG (data tap); WebRTC has no pullable
            // URL — the runner asks the owning worker for a PlainRTP egress instead (egressBase).
            let input = null;
            let egressBase = null;
            let inputProblem = null;
            if (session.protocol === 'webrtc') {
                const owner = session.worker_id ? await store.workers.get(session.worker_id) : null;
                const ep = (owner && owner.endpoints) || {};
                if (ep.egressPort) egressBase = `http://127.0.0.1:${ep.egressPort}`;
                else inputProblem = 'the WebRTC worker for this session exposes no egress endpoint';
            } else {
                input = await inputUrlFor(session);
                if (!input) inputProblem = `restream from ${session.protocol} sessions is not supported by OpenRestream yet`;
            }
            if (closing) return;
            if (runtime.draining) { await store.outputs.handBack(row.id, guard); seen.delete(row.id); continue; }
            if (!mayStart()) continue;
            if (inputProblem) {
                await store.outputs.report(row.id, { state: 'failed', last_error: inputProblem, ended_at: Date.now() }, guard);
                continue;
            }
            // Let the ingest settle before pulling (Live waits 3 s for node-media-server's FLV).
            if (session.live_at && Date.now() - session.live_at < config.outputs.startDelayMs) continue;
            runner = new OutputRunner({ outputId: row.id, destinationId: row.destination_id, inputUrl: input, source: session.protocol, sessionId: session.id, egressBase, store, config, log, spawnImpl, lookup, workerId: runtime.me.id,
                workerGeneration: runtime.me.generation, outputEpoch: row.delivery_epoch, clock: rt.clock, mayStart, shapes, captions });
            runners.set(row.id, runner);
            runner.start().catch((err) => runner.fail(err.message, { cooldown: false }));
        }
        for (const [id, runner] of runners) {
            if (!seen.has(id) && !runner.stopped) runner.stop('no longer assigned', { reportState: false });
            if (runner.stopped && !runner.proc && !runner.retiring) runners.delete(id);
        }
        if (runtime.draining) runtime.exitWhenIdle();
    }

    function schedule() {
        clearTimeout(pollTimer);
        if (closing) return;
        pollTimer = setTimeout(async () => {
            try { await poll(); } catch (err) { log.error(`[restream] poll failed: ${err.stack || err}`); }
            schedule();
        }, config.workers.restreamPollMs);
    }

    /**
     * Stop every runner and resolve once each encoder has closed and its egress is gone. The runners stay listed until
     * then: the worker counts them as active (no idle exit), a poll starts no replacement, and the exit hook can still
     * kill a retiring encoder.
     */
    async function stopAll(reason, options) {
        for (const r of runners.values()) r.stop(reason, options);
        await Promise.all([...runners.values()].map((r) => r.retiring));
        for (const [id, r] of runners) if (r.stopped && !r.proc && !r.retiring) runners.delete(id);
    }

    /**
     * Drain deadline: stop here and let the coordinator give the outputs to the newest generation, but only once the
     * old encoders have closed and their egresses are gone; otherwise the new generation pushes (and proves delivery)
     * beside them.
     */
    async function handOver() {
        await stopAll('drain deadline', { reportState: false });
        const n = await store.outputs.release(runtime.me.id);
        log.log(`[restream] drain deadline: released ${n} output(s) to the newest generation`);
    }

    async function start() {
        await runtime.register({});
        await runtime.ready();
        schedule();
        log.log(`[restream] generation ${runtime.me.generation} ready`);
        return runtime.me;
    }

    return {
        start,
        poll,
        runtime,
        runners: () => runners,
        shapes: () => shapes,
        async drain(reason) {
            drainRequests++;
            try { return await runtime.drainNow(reason); } finally { drainRequests--; }
        },
        close() { closing = true; clearTimeout(pollTimer); stopAll('closing').catch(() => {}).finally(() => { shapes?.close(); captions?.close(); }); runtime.stop(); },
    };
}

if (require.main === module) {
    (async () => {
        require('dotenv').config({ path: process.env.OPENRE_ENV_FILE || path.join(process.cwd(), '.env') });
        const { load, exitIfDrill } = require('../server/config');
        const { openRuntime } = require('../server/store');
        const config = load();
        exitIfDrill(config, 'openre-restream-worker');
        const rt = await openRuntime({ config });
        const worker = createRestreamWorker({ rt });
        await worker.start();
        // If this process dies, its ffmpeg children must not keep pushing unsupervised: the outputs are
        // reassigned to another worker, and two pushes to one ingest make platforms drop both.
        process.on('exit', () => {
            for (const r of worker.runners().values()) { try { (r.proc || r.retiringProc)?.kill('SIGKILL'); } catch { /* */ } }
            for (const p of worker.shapes()?.processes() || []) { try { p.kill('SIGKILL'); } catch { /* */ } }
        });
        for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => worker.drain(sig).catch((err) => console.error(`[restream-worker] drain failed on ${sig}: ${err && (err.stack || err.message) || err}`)));
    })().catch((err) => { console.error(`[restream-worker] failed to start: ${err && err.stack || err}`); process.exit(1); });
}

module.exports = { createRestreamWorker };
