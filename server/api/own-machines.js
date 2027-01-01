'use strict';
/**
 * A person's own machine carries their restreams (OpenVibe.Link, worker kind restream-own; the owner, 2027-01-01).
 * Off until OPENRE_OWN_MACHINES is on. The machine signs in with its Link's Network node token (audience
 * openvibe.openre, capability openre.output.write, on_behalf_of its owner); every call checks that the machine is
 * this Link's, of this person, and still alive, and it only ever sees outputs of that person's streams.
 *
 *   POST /api/v1/own-machine/register                   { seal_key, name?, release? } → { machine, heartbeat_ms, lease_ms }
 *   POST /api/v1/own-machine/:id/heartbeat              → { machine, outputs: [{ id, epoch, desired, destination, sealed }] }
 *   POST /api/v1/own-machine/:id/outputs/:output/report { epoch, state?, last_error?, progress? } → { applied }
 *   POST /api/v1/own-machine/:id/stop                   the machine says stop: its outputs go back (new epoch)
 *   GET  /api/v1/own-machines                           the person's machines and what each carries (openre.output.read)
 *
 * An output runs in one place at a time: the coordinator gives it a new holder (and a new epoch) only after the old
 * one said stop or its lease ran out, and a report of an older epoch changes nothing.
 */
const express = require('express');
const { http, capabilities } = require('openvibe-contracts');
const { StoreError, cleanText } = require('../store/definitions');
const { OWN_KIND } = require('../store/workers');
const { seal, usableSealKey } = require('../own-seal');

const REPORT_STATES = Object.freeze(['starting', 'live', 'error', 'failed', 'stopped']);
const PROGRESS_KEYS = Object.freeze(['fps', 'kbps', 'frames', 'dropped', 'speed']);

function createOwnMachinesRouter({ rt, auth }) {
    const { store, config, clock } = rt;
    const router = express.Router();
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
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
        res.status(204).end();
    }));

    router.get('/own-machines', switchedOn, auth.guard('openre.output.read'), handle(async (req, res) => {
        const owner = req.caller.subject;
        if (!owner) return fail(req, res, 400, 'openre.invalid_owner', 'name the person (X-OV-Subject)');
        res.json({ machines: (await store.workers.ofOwner(owner)).map(machine) });
    }));

    return router;
}

module.exports = { createOwnMachinesRouter };
