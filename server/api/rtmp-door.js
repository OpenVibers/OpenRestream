'use strict';
/**
 * The RTMP door on the API (docs/rtmp-door.md): Live ends, kicks or bans a stream that came through the door.
 *
 *   POST /internal/rtmp-door/:stream_ref/end   Live's service token with openre.session.end; loopback only (nginx never
 *                                              passes /internal/, and a proxied request is refused here too)
 *     → 200 { ended: n } once each ingest worker holding it closed OBS's side | 404 { ended: 0 } none holds it
 *
 * The workers hold the streams in memory: each ready or draining ingest worker is asked on its own loopback port.
 * streams() is how many streams are in the door now (each worker row's endpoints.door_streams), for health and metrics.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { REF } = require('../rtmp-door');

function createRtmpDoorRoutes({ rt, auth, log = console }) {
    const ingests = async () => (await rt.store.workers.alive()).filter(w => w.kind === 'rtmp-ingest' && Number.isInteger(w.endpoints.flvPort));
    const router = express.Router();
    router.post('/internal/rtmp-door/:ref/end', (req, res, next) => {
        if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) return http.sendProblem(res, 404, 'openre.not_found', { detail: 'not here', ctx: req.ov });
        return next();
    }, auth.middleware({ services: true }), auth.guard('openre.session.end'), async (req, res, next) => {
        try {
            if (req.caller.kind !== 'service') return http.sendProblem(res, 403, 'openre.service_only', { detail: 'only OpenVibe.Live ends a stream in the door', ctx: req.ov });
            const ref = req.params.ref;
            if (!REF.test(ref)) return http.sendProblem(res, 400, 'openre.bad_ref', { detail: 'stream_ref: letters, digits and : _ . - (at most 80)', ctx: req.ov });
            let ended = 0;
            for (const w of await ingests()) {
                try {
                    const r = await fetch(`http://127.0.0.1:${w.endpoints.flvPort}/door/${encodeURIComponent(ref)}/end`, { method: 'POST', signal: AbortSignal.timeout(2000) });
                    const b = await r.json().catch(() => ({}));
                    ended += Number(b.ended) || 0;
                } catch (err) { log.warn(`[door] worker ${w.id} did not answer an end: ${err.message}`); }
            }
            return res.status(ended ? 200 : 404).json({ ended });
        } catch (err) { return next(err); }
    });
    const streams = async () => (await ingests()).reduce((n, w) => n + (Number(w.endpoints.door_streams) || 0), 0);
    return { router, streams };
}

module.exports = { createRtmpDoorRoutes };
