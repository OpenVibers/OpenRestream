'use strict';
/**
 * Anything in (server/sources.js, workers/pull-sessions.js): the addresses a stream's picture is pulled from. Off
 * without OPENRE_SOURCES: 503 openre.sources_off. A service with X-OV-Subject acts on that person's streams only.
 *
 *   GET    /api/v1/streams/:id/sources                  openre.stream.read   { sources: [source] }
 *   POST   /api/v1/streams/:id/sources                  openre.stream.write  { kind, url, name?, auto? } → 201 { source }
 *   PATCH  /api/v1/streams/:id/sources/:source          openre.stream.write  { url?, name?, auto? } → { source }
 *   DELETE /api/v1/streams/:id/sources/:source          openre.stream.write  204 (a session it runs ends at the next beat)
 *   POST   /api/v1/streams/:id/sources/:source/start    openre.stream.write  → 202 { source } (the stream's other sources stop)
 *   POST   /api/v1/streams/:id/sources/:source/stop     openre.stream.write  → { source }
 * A source is { id, stream_id, kind, name, url (no login, no query), has_login, auto: manual | when_nobody_is_live,
 * started, session_id, error (the last thing the address did wrong, in plain words) }.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { StoreError } = require('../store/definitions');

function createSourcesRouter({ rt, auth }) {
    const { store, config } = rt;
    const router = express.Router();
    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        if (!config.sources.enabled) return fail(req, res, 503, 'openre.sources_off', 'Pulling a stream from an address is not switched on here yet.');
        try { await fn(req, res, next); } catch (err) {
            if (err instanceof StoreError) return fail(req, res, err.status, err.code, err.message);
            if (err && err.code === 'openre.secrets_unavailable') return fail(req, res, 503, err.code, err.message);
            return next(err);
        }
    };
    /** The caller's stream and, with :source, its source; else 404 (and null). */
    async function own(req, res) {
        const d = await store.definitions.get(req.params.id);
        if (!d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject)) return void fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
        if (!req.params.source) return { d };
        const s = await store.sources.row(req.params.source);
        if (!s || s.definition_id !== d.id) return void fail(req, res, 404, 'openre.source_not_found', 'no such source');
        return { d, s };
    }
    const one = '/streams/:id/sources/:source';

    router.get('/streams/:id/sources', auth.guard('openre.stream.read'), handle(async (req, res) => {
        const o = await own(req, res);
        if (o) res.set('Cache-Control', 'no-store').json({ sources: await store.sources.list(o.d.id) });
    }));
    router.post('/streams/:id/sources', auth.guard('openre.stream.write'), handle(async (req, res) => {
        const o = await own(req, res);
        if (o) res.status(201).json({ source: await store.sources.add(o.d, req.body || {}) });
    }));
    router.patch(one, auth.guard('openre.stream.write'), handle(async (req, res) => {
        const o = await own(req, res);
        if (o) res.json({ source: await store.sources.change(o.s.id, req.body || {}) });
    }));
    router.delete(one, auth.guard('openre.stream.write'), handle(async (req, res) => {
        const o = await own(req, res);
        if (!o) return;
        await store.sources.remove(o.s.id);
        res.status(204).end();
    }));
    for (const [verb, yes] of [['start', true], ['stop', false]]) {
        router.post(`${one}/${verb}`, auth.guard('openre.stream.write'), handle(async (req, res) => {
            const o = await own(req, res);
            if (o) res.status(yes ? 202 : 200).json({ source: await store.sources.want(o.s.id, yes) });
        }));
    }
    return router;
}

module.exports = { createSourcesRouter };
