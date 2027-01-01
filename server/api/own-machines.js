'use strict';
/**
 * A person's own machine carries their restreams (OpenVibe.Link, worker kind restream-own; the owner, 2027-01-01).
 * Off until OPENRE_OWN_MACHINES is on. The machine signs in with its Link's Network node token (audience
 * openvibe.openre, capability openre.output.write, on_behalf_of its owner); every call checks that the machine is
 * this Link's, of this person, and still alive, and it only ever sees outputs of that person's streams.
 *
 *   POST /api/v1/own-machine/register                   { seal_key, name?, release? } → { machine, heartbeat_ms, lease_ms }
 *   POST /api/v1/own-machine/:id/heartbeat              → { machine, outputs: [{ id, epoch, desired, destination, sealed, feed }] }
 *   GET  /api/v1/own-machine/:id/sessions/:session/feed the one feed of a live session this machine carries (video/x-flv)
 *   POST /api/v1/own-machine/:id/outputs/:output/report { epoch, state?, last_error?, progress? } → { applied }
 *   POST /api/v1/own-machine/:id/stop                   the machine says stop: its outputs go back (new epoch)
 *   GET  /api/v1/own-machines                           the person's machines and what each carries (openre.output.read)
 *
 * An output runs in one place at a time: the coordinator gives it a new holder (and a new epoch) only after the old
 * one said stop or its lease ran out, and a report of an older epoch changes nothing.
 */
const http = require('http');
const express = require('express');
const { http: problems, capabilities } = require('openvibe-contracts');
const { StoreError, cleanText } = require('../store/definitions');
const { OWN_KIND } = require('../store/workers');
const { seal, usableSealKey } = require('../own-seal');

const REPORT_STATES = Object.freeze(['starting', 'live', 'error', 'failed', 'stopped']);
const PROGRESS_KEYS = Object.freeze(['fps', 'kbps', 'frames', 'dropped', 'speed']);
const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The feeds open now, counted per machine: one pull a session (a newer pull of the same session ends the older, so a
 * machine that reconnects after a pause never holds two), with the bytes each has sent. Newer is the order the requests
 * came in (pull.order, from next() before the route's first wait), not the order their checks finish: an older request
 * whose check finishes late is refused and never ends a newer pull. A machine with no pull open has no entry, so
 * nothing here outlives its pulls.
 */
function createFeeds() {
    const byMachine = new Map();
    let seq = 0;
    return {
        next: () => ++seq,
        /** Counts the pull, ending an older one of the same session; false (nothing changed) when a newer one is open. */
        open(machineId, sessionId, pull) {
            let m = byMachine.get(machineId);
            if (!m) byMachine.set(machineId, (m = new Map()));
            const other = m.get(sessionId);
            if (other && other.order > pull.order) return false;
            m.set(sessionId, pull);
            if (other) other.end('replaced');
            return true;
        },
        done(machineId, sessionId, pull) {
            const m = byMachine.get(machineId);
            if (!m || m.get(sessionId) !== pull) return;
            m.delete(sessionId);
            if (!m.size) byMachine.delete(machineId);
        },
        endMachine(machineId) { for (const p of [...(byMachine.get(machineId) || new Map()).values()]) p.end(); },
        count(machineId) {
            const pulls = [...(byMachine.get(machineId) || new Map()).values()];
            return { open: pulls.length, bytes: pulls.reduce((n, p) => n + p.bytes, 0) };
        },
    };
}

function createOwnMachinesRouter({ rt, auth }) {
    const { store, config, clock } = rt;
    const router = express.Router();
    const feeds = createFeeds();
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const fail = (req, res, status, code, detail) => problems.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        try { await fn(req, res, next); } catch (err) {
            if (err instanceof StoreError) return fail(req, res, err.status, err.code, err.message);
            if (err && err.code === 'openre.secrets_unavailable') return fail(req, res, 503, err.code, err.message);
            return next(err);
        }
    };
    const switchedOn = (req, res, next) => (config.outputs.ownMachines ? next() : fail(req, res, 404, 'openre.own_machines_off', 'restreaming from your own machine is not switched on'));
    function machineOnly(req, res, next) {
        const c = req.caller || {};
        if (c.kind !== 'machine') return fail(req, res, 401, 'token.missing', 'sign in with this machine\'s OpenVibe.Link');
        const r = capabilities.check(c.claims, 'openre.output.write');
        return r.allowed ? next() : fail(req, res, 403, r.code, r.reason);
    }
    const machine = (w) => ({
        id: w.id, kind: w.kind, name: w.host || null, state: w.state, release: w.release || null,
        started_at: iso(w.started_at), heartbeat_at: iso(w.heartbeat_at), carries: w.carries == null ? undefined : Number(w.carries),
    });

    /** This Link's machine of this person, alive; else 404 (the machine signs in again). */
    async function loadMachine(req, res) {
        const w = await store.workers.get(req.params.id);
        if (!w || w.kind !== OWN_KIND || w.owner_subject !== req.caller.subject || w.link_id !== req.caller.link || w.state !== 'ready') {
            fail(req, res, 404, 'openre.machine_not_found', 'no such machine of yours; sign in again');
            return null;
        }
        return w;
    }

    router.post('/own-machine/register', switchedOn, machineOnly, handle(async (req, res) => {
        const b = req.body || {};
        if (!usableSealKey(b.seal_key)) return fail(req, res, 400, 'openre.invalid_seal_key', 'seal_key is this run\'s X25519 public key (32 bytes, base64url)');
        // One Link is one machine: signing in again (a retry whose reply was lost, a restart, the Link now someone
        // else's) ends its earlier run in the same transaction, and that run's outputs come back with a new epoch.
        const w = await rt.db.tx(async () => {
            for (const old of await store.workers.ofLink(req.caller.link)) {
                if (await store.workers.stop(old.id, 'signed_in_again')) await store.outputs.release(old.id);
                feeds.endMachine(old.id);
            }
            return await store.workers.registerOwn({
                owner: req.caller.subject, link: req.caller.link, sealKey: b.seal_key,
                release: cleanText(b.release, 40, '') || null, host: cleanText(b.name, 80, '') || null,
            });
        });
        res.status(201).json({ machine: machine(w), heartbeat_ms: config.workers.heartbeatMs, lease_ms: config.workers.leaseMs });
    }));

    router.post('/own-machine/:id/heartbeat', switchedOn, machineOnly, handle(async (req, res) => {
        const w = await loadMachine(req, res);
        if (!w) return;
        const now = await store.workers.heartbeat(w.id);
        if (!now || now.state !== 'ready') return fail(req, res, 404, 'openre.machine_not_found', 'this machine was let go; sign in again');
        const outputs = [];
        for (const o of await store.outputs.ownFor(w.id, w.owner_subject)) {
            const at = (field) => `${w.id}/${o.id}/${o.delivery_epoch}/${field}`;
            let d;
            let sealed;
            try {
                d = await store.outputs.destinationForWorker(o.destination_id);
                if (!d) continue;
                sealed = {
                    stream_key: d.stream_key ? seal(d.stream_key, w.seal_key, at('stream_key')) : null,
                    srt_passphrase: d.srt_passphrase ? seal(d.srt_passphrase, w.seal_key, at('srt_passphrase')) : null,
                };
            } catch {
                // As on our server (OutputRunner.fail): a key that cannot be opened fails this output only, and the
                // machine's other outputs still go out.
                await store.outputs.report(o.id, { state: 'failed', last_error: 'this place\'s key cannot be opened; save it again', ended_at: clock.now() },
                    { workerId: w.id, outputEpoch: o.delivery_epoch });
                continue;
            }
            outputs.push({
                id: o.id, epoch: o.delivery_epoch, session_id: o.session_id, state: o.state,
                desired: o.desired === 'run' && o.session_state === 'live' ? 'run' : 'stop',
                destination: {
                    id: d.id, platform: d.platform, name: d.name, server_url: d.server_url, srt_latency_ms: d.srt_latency_ms,
                    quality_preset: d.quality_preset, custom_video_bitrate: d.custom_video_bitrate, custom_audio_bitrate: d.custom_audio_bitrate,
                    custom_fps: d.custom_fps, custom_encoder_preset: d.custom_encoder_preset,
                },
                sealed,
                feed: `/api/v1/own-machine/${w.id}/sessions/${o.session_id}/feed`,
            });
        }
        res.set('Cache-Control', 'no-store').json({ machine: machine(now), outputs });
    }));

    router.post('/own-machine/:id/outputs/:output/report', switchedOn, machineOnly, handle(async (req, res) => {
        const w = await loadMachine(req, res);
        if (!w) return;
        const b = req.body || {};
        if (!Number.isSafeInteger(b.epoch) || b.epoch < 1) return fail(req, res, 400, 'openre.invalid_field', 'epoch is the output\'s epoch from the heartbeat');
        if (b.state !== undefined && !REPORT_STATES.includes(b.state)) return fail(req, res, 400, 'openre.invalid_field', `state must be one of ${REPORT_STATES.join(', ')}`);
        const mine = (await store.outputs.ownFor(w.id, w.owner_subject)).some((o) => o.id === req.params.output);
        if (!mine) return res.json({ applied: false });
        const change = {};
        const t = clock.now();
        if (b.state) {
            change.state = b.state;
            if (b.state === 'starting') change.started_at = t;
            if (b.state === 'live') change.live_at = t;
            if (b.state === 'failed' || b.state === 'stopped') change.ended_at = t;
        }
        if (b.last_error !== undefined) change.last_error = cleanText(b.last_error, 300, '') || null;
        if (b.progress && typeof b.progress === 'object') {
            change.progress = Object.fromEntries(PROGRESS_KEYS.filter((k) => Number.isFinite(b.progress[k])).map((k) => [k, b.progress[k]]));
        }
        const after = await store.outputs.report(req.params.output, change, { workerId: w.id, outputEpoch: b.epoch });
        res.json({ applied: Boolean(after) });
    }));

    router.post('/own-machine/:id/stop', switchedOn, machineOnly, handle(async (req, res) => {
        const w = await loadMachine(req, res);
        if (!w) return;
        // One transaction: a machine that said stop never keeps an output nobody else may take.
        await rt.db.tx(async () => {
            if (await store.workers.stop(w.id, 'machine_stop')) await store.outputs.release(w.id);
        });
        feeds.endMachine(w.id);
        res.status(204).end();
    }));

    /**
     * The internal HTTP-FLV of a live session, only while this machine is alive (its lease not run out) and carries an
     * output of that session that should run; else null. Nothing else of the session is reachable from here.
     */
    async function feedOf(machineId, owner, sessionId) {
        if (!SESSION_ID.test(sessionId)) return null;
        const w = await store.workers.get(machineId);
        if (!w || w.kind !== OWN_KIND || w.owner_subject !== owner || w.state !== 'ready') return null;
        if (clock.now() - Number(w.heartbeat_at) > config.workers.leaseMs) return null;
        const carried = (await store.outputs.ownFor(w.id, owner)).some((o) => o.session_id === sessionId && o.desired === 'run' && o.session_state === 'live');
        if (!carried) return null;
        const s = await store.sessions.get(sessionId);
        const pb = s && s.state === 'live' ? await store.sessions.playback(s) : null;
        return pb && pb.flv ? pb.flv.internal_url : null;
    }

    // The one feed a machine sends from: piped from the ingest worker that holds the session, as /play does. It ends
    // with the session, when the machine is let go or its lease runs out, and when it no longer carries that session
    // (checked every heartbeat_ms); the machine then asks its heartbeat again.
    router.get('/own-machine/:id/sessions/:session/feed', switchedOn, machineOnly, handle(async (req, res) => {
        const order = feeds.next();
        const w = await loadMachine(req, res);
        if (!w) return;
        const sessionId = req.params.session;
        const gone = () => fail(req, res, 404, 'openre.feed_not_found', 'this machine carries no output of that live session');
        const url = await feedOf(w.id, w.owner_subject, sessionId);
        if (!url) return gone();
        let ended = false;
        let upstream = null;
        let timer = null;
        const pull = { order, bytes: 0, end: (why = 'not_carried') => finish(why) };
        /**
         * Ends the pull; before its first byte the machine hears 404 when it no longer carries the session, 409 when a
         * newer pull of it is open, else 502.
         */
        function finish(why = null) {
            if (ended) return;
            ended = true;
            clearInterval(timer);
            feeds.done(w.id, sessionId, pull);
            if (upstream) upstream.destroy();
            if (res.destroyed) return;
            if (!res.headersSent && why === 'replaced') fail(req, res, 409, 'openre.feed_replaced', 'a newer pull of this feed is open');
            else if (!res.headersSent && why) gone();
            else if (!res.headersSent) fail(req, res, 502, 'openre.feed_unavailable', 'the feed of this session cannot be read now; try again');
            else res.end();
        }
        if (!feeds.open(w.id, sessionId, pull)) return finish('replaced');
        res.on('close', () => finish());
        // Counted first, checked again: a stop or a new sign-in that landed since the check above ends it here, and
        // every one after ends it through feeds.endMachine. A check that cannot be made ends the feed too: without
        // it the lease is not held, and the machine opens it again after a pause.
        const still = () => feedOf(w.id, w.owner_subject, sessionId).then((ok) => { if (!ok) finish('not_carried'); return ok; }, () => { finish(); return null; });
        if (!(await still()) || ended) return;
        timer = setInterval(still, config.workers.heartbeatMs);
        upstream = http.get(url, (up) => {
            if (ended || up.statusCode !== 200) { up.resume(); finish(); return; }
            res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Cache-Control': 'no-store' });
            up.on('data', (chunk) => { pull.bytes += chunk.length; });
            up.on('end', () => finish());
            up.on('error', () => finish());
            up.pipe(res, { end: false });
        });
        upstream.on('error', () => finish());
    }));

    router.get('/own-machines', switchedOn, auth.guard('openre.output.read'), handle(async (req, res) => {
        const owner = req.caller.subject;
        if (!owner) return fail(req, res, 400, 'openre.invalid_owner', 'name the person (X-OV-Subject)');
        res.json({ machines: (await store.workers.ofOwner(owner)).map((w) => ({ ...machine(w), feeds: feeds.count(w.id) })) });
    }));

    return router;
}

module.exports = { createOwnMachinesRouter };
