'use strict';
/**
 * Raid anywhere (server/raid), mounted only while OPENRE_RAID is on. The owner, or Live for them (X-OV-Subject):
 *
 *   GET    /api/v1/streams/:id/raid   openre.stream.read    the raid counting down or just ended, or null
 *   POST   /api/v1/streams/:id/raid   openre.stream.write   { to: { place: openvibe|twitch|kick|youtube, channel, name? },
 *                                                          from_name?, countdown_s? (10 to 120) } → 201 { raid }
 *   DELETE /api/v1/streams/:id/raid   openre.stream.write   stop it during the countdown: nobody goes
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { StoreError } = require('../store/definitions');

function createRaidRouter({ rt, auth, raids }) {
    const router = express.Router();
    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        try { await fn(req, res, next); } catch (err) {
            if (err instanceof StoreError) return fail(req, res, err.status, err.code, err.message);
            return next(err);
        }
    };
    async function stream(req, res) {
        const d = await rt.store.definitions.get(req.params.id);
        if (!d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject)) {
            fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
            return null;
        }
        return d;
    }

    router.get('/streams/:id/raid', auth.guard('openre.stream.read'), handle(async (req, res) => {
        const d = await stream(req, res);
        if (d) res.json({ raid: raids.current(d.id) });
    }));
    router.post('/streams/:id/raid', auth.guard('openre.stream.write'), handle(async (req, res) => {
        const d = await stream(req, res);
        if (d) res.status(201).json({ raid: await raids.start(d, req.body || {}, auth.actorOf(req.caller)) });
    }));
    router.delete('/streams/:id/raid', auth.guard('openre.stream.write'), handle(async (req, res) => {
        const d = await stream(req, res);
        if (d) res.json({ raid: await raids.stop(d, auth.actorOf(req.caller)) });
    }));
    return router;
}

module.exports = { createRaidRouter };
