'use strict';
/**
 * Chat places (server/chat/places.js): a Discord channel or a Telegram group the stream's one chat writes in too. In the
 * style of the destinations' routes, with their capabilities and owner check (a service with X-OV-Subject acts on that
 * person's streams only). Off with one chat everywhere (OPENRE_CHAT_RELAY + OPENRE_CHAT_RELAY_OUT): 503 openre.chat_places_off.
 *
 *   GET    /api/v1/streams/:id/chat-places   openre.output.read    { places: [place] }, each with `read` while the
 *                                  coordinator reads it (a Telegram group of a live stream): { state: connected |
 *                                  reconnecting | stopped, error } in plain words (privacy mode, another program
 *                                  polling the bot), else null
 *   POST   /api/v1/streams/:id/chat-places   openre.output.write   { platform, name?, on?, room?, secret } → 201 { place }
 *   PATCH  /api/v1/chat-places/:id           openre.output.write   { name?, on?, room?, secret? } (secret left out: kept)
 *   DELETE /api/v1/chat-places/:id           openre.output.write   204
 *   POST   /api/v1/chat-places/:id/test      openre.output.write   one line "OpenVibe is connected to this chat." →
 *                                  { ok, said (what the platform said, in plain words), reads? (Telegram: the bot sees
 *                                  every line, not only commands), place }
 * A secret is write-only: answers carry has_secret and its last 4 characters at most.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { StoreError } = require('../store/definitions');
const { placeWriters } = require('../chat');
const { testPlace } = require('../chat/places');
const { createChatQueue, FRESH_MS } = require('../chat/queue');

function createChatPlacesRouter({ rt, auth, request }) {
    const { store, config } = rt;
    const router = express.Router();
    const writers = placeWriters(request);
    const chatQueue = createChatQueue({ db: rt.db, clock: rt.clock });
    /** The places with what the coordinator last saw their reader do (chat_status, fresh only). */
    async function withRead(streamId, places) {
        const seen = new Map((await chatQueue.statusOf(streamId)).filter((s) => rt.clock.now() - s.updated_at < FRESH_MS && s.read).map((s) => [s.destination_id, s.read]));
        return places.map((p) => ({ ...p, read: seen.has(p.id) ? { state: seen.get(p.id).state, error: seen.get(p.id).error || null } : null }));
    }
    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        if (!(config.chat.enabled && config.chat.relayOut)) return fail(req, res, 503, 'openre.chat_places_off', 'One chat everywhere is not switched on here yet.');
        try { await fn(req, res, next); } catch (err) {
            if (err instanceof StoreError) return fail(req, res, err.status, err.code, err.message);
            if (err && err.code === 'openre.secrets_unavailable') return fail(req, res, 503, err.code, err.message);
            return next(err);
        }
    };
    async function ownStream(req, res, id) {
        const d = await store.definitions.get(id);
        if (!d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject)) {
            fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
            return null;
        }
        return d;
    }
    async function ownPlace(req, res) {
        const p = await store.chatPlaces.row(req.params.id);
        const d = p ? await store.definitions.get(p.definition_id) : null;
        if (!p || !d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject)) {
            fail(req, res, 404, 'openre.chat_place_not_found', 'no such chat place');
            return null;
        }
        return p;
    }

    router.get('/streams/:id/chat-places', auth.guard('openre.output.read'), handle(async (req, res) => {
        const d = await ownStream(req, res, req.params.id);
        if (d) res.set('Cache-Control', 'no-store').json({ places: await withRead(d.id, await store.chatPlaces.list(d.id)) });
    }));
    router.post('/streams/:id/chat-places', auth.guard('openre.output.write'), handle(async (req, res) => {
        const d = await ownStream(req, res, req.params.id);
        if (d) res.status(201).json({ place: await store.chatPlaces.add(d.id, req.body || {}) });
    }));
    router.patch('/chat-places/:id', auth.guard('openre.output.write'), handle(async (req, res) => {
        const p = await ownPlace(req, res);
        if (p) res.json({ place: await store.chatPlaces.change(p.id, req.body || {}) });
    }));
    router.delete('/chat-places/:id', auth.guard('openre.output.write'), handle(async (req, res) => {
        const p = await ownPlace(req, res);
        if (!p) return;
        await store.chatPlaces.remove(p.id);
        res.status(204).end();
    }));
    router.post('/chat-places/:id/test', auth.guard('openre.output.write'), handle(async (req, res) => {
        const p = await ownPlace(req, res);
        if (!p) return;
        const place = store.chatPlaces.view(p);
        // Tried with the secret as pasted, even after the platform once refused it: a test is how it is found good again.
        const r = await testPlace(place, await store.chatPlaces.accountOf(p.id, { evenGone: true }), writers);
        if (r.gone || (r.ok && p.gone_at)) await store.chatPlaces.gone(p.id, r.gone === true, p.secret_enc);
        res.json({ ok: r.ok, said: r.said, ...(r.reads === undefined ? {} : { reads: r.reads }), place: await store.chatPlaces.get(p.id) });
    }));
    return router;
}

module.exports = { createChatPlacesRouter };
