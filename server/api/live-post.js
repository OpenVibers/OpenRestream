'use strict';
/**
 * One post when you go live (server/live-post, OPENRE_LIVE_POST, off by default: 404 openre.not_found). For the person
 * only (signed in, or a service naming them with X-OV-Subject); staff never. Never a token or a key.
 *
 *   GET    /api/v1/live-post                 openre.stream.read   Mastodon, Bluesky and Nostr: connected or not, switched on
 *                                  or not, their words, what happens at the end (and which of edit, delete, keep that
 *                                  place can do), where to connect; and the last posts with their links or why not. Nostr
 *                                  also says chat (connected with the chat right) and connect.chat (it may be asked for)
 *   PUT    /api/v1/live-post/:place          openre.stream.write  { on, words, end_words, at_end }: words up to 250
 *                                  characters (empty: the stream's title; left out: as they were, as at_end); on counts
 *                                  from now, for the next go-live
 *   POST   /api/v1/live-post/nostr           openre.stream.write  { bunker: 'bunker://…', chat? } from the person's Nostr signer;
 *                                  chat: true (only with OPENRE_LIVE_POST_NOSTR_CHAT) asks the signer for sign_event:1311 too,
 *                                  so their zap.stream chat is written as them; connecting again without it takes it back
 *   DELETE /api/v1/live-post/:place          openre.stream.write  forget it here (and, best effort, at the place)
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { PLACES, AT_END } = require('../live-post');

const WORDS_MAX = 250;
/** Words as the person wrote them (lines kept), without control characters; '' is none; undefined is not words. */
function wordsOf(v) {
    if (v == null || v === '') return '';
    if (typeof v !== 'string') return undefined;
    const s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    return [...s].length <= WORDS_MAX ? s : undefined;
}

function createLivePostRouter({ rt, auth, drivers }) {
    const { store, config } = rt;
    const router = express.Router();
    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        if (!config.livePost.enabled) return fail(req, res, 404, 'openre.not_found', 'the live post is off (OPENRE_LIVE_POST)');
        if (!req.caller.subject) return fail(req, res, 403, 'subject.missing', 'name the person (X-OV-Subject: usr_…)');
        if (req.params.place !== undefined && !PLACES.includes(req.params.place)) return fail(req, res, 404, 'openre.not_found', 'no such place');
        try { return await fn(req, res, req.caller.subject); } catch (err) { return next(err); }
    };

    router.get('/live-post', auth.guard('openre.stream.read'), handle(async (req, res, me) => {
        const mine = await store.livePost.list(me);
        // Only whether the chat right was given: the connection itself never leaves the store.
        const nostr = mine.some((p) => p.place === 'nostr') ? await store.livePost.account(me, 'nostr') : null;
        const chat = Boolean(nostr && nostr.secret && nostr.secret.chat === true);
        res.json({
            places: PLACES.map((place) => ({
                place, state: 'not_connected', server: null, handle: null, name: null, on: false, words: null, end_words: null, at_end: AT_END[place][0],
                message: null, connected_at: null, ...(mine.find((p) => p.place === place) || {}), at_end_choices: AT_END[place],
                ...(place === 'nostr' ? { chat } : {}),
                connect: place === 'nostr' ? { bunker: `${config.baseUrl}/api/v1/live-post/nostr`, chat: config.livePost.nostrChat }
                    : { url: `${config.baseUrl}/live-post/${place}/connect`, asks: place === 'mastodon' ? 'server' : 'handle' },
            })),
            recent: await store.livePost.recent(me),
        });
    }));

    router.put('/live-post/:place', auth.guard('openre.stream.write'), handle(async (req, res, me) => {
        const b = req.body || {};
        const have = await store.livePost.get(me, req.params.place);
        if (!have) return fail(req, res, 409, 'openre.not_connected', 'connect this place first');
        // Left out, words stay as they are (a switch alone keeps them); '' or null is none (the title).
        const words = b.words === undefined ? have.words || '' : wordsOf(b.words);
        const endWords = b.end_words === undefined ? have.end_words || '' : wordsOf(b.end_words);
        if (typeof b.on !== 'boolean') return fail(req, res, 400, 'openre.invalid_request', 'on: true or false');
        if (words === undefined || endWords === undefined) return fail(req, res, 400, 'openre.invalid_request', `words, end_words: up to ${WORDS_MAX} characters`);
        const atEnd = b.at_end === undefined ? have.at_end : b.at_end;
        if (!AT_END[req.params.place].includes(atEnd)) return fail(req, res, 400, 'openre.invalid_request', `at_end: ${AT_END[req.params.place].join(', ')}`);
        const done = await store.livePost.set(me, req.params.place, { on: b.on, words, end_words: endWords, at_end: atEnd });
        if (!done) return fail(req, res, 409, 'openre.not_connected', 'it was connected again or disconnected just now: look again');
        return res.json(done);
    }));

    router.post('/live-post/nostr', auth.guard('openre.stream.write'), handle(async (req, res, me) => {
        const bunker = drivers.nostr.parseBunker(req.body && req.body.bunker);
        if (!bunker) return fail(req, res, 400, 'openre.invalid_request', 'bunker: the bunker:// address from your Nostr signer');
        const chat = req.body.chat === undefined ? false : req.body.chat;
        if (typeof chat !== 'boolean') return fail(req, res, 400, 'openre.invalid_request', 'chat: true or false');
        if (chat && !config.livePost.nostrChat) return fail(req, res, 400, 'openre.invalid_request', 'writing zap.stream chat with Nostr is off here (OPENRE_LIVE_POST_NOSTR_CHAT)');
        let conn;
        try { conn = await drivers.nostr.connect(bunker, { chat }); } catch (err) {
            if (err && err.plain) return fail(req, res, 400, 'openre.not_connected', err.message);
            throw err;
        }
        const npub = conn.pubkey;
        res.status(201).json(await store.livePost.connect(me, 'nostr', { account_id: npub, handle: `${npub.slice(0, 8)}…${npub.slice(-4)}`, name: null,
            secret: { client_sk: conn.client_sk, signer: conn.signer, relays: conn.relays, pubkey: conn.pubkey, chat: conn.chat === true } }));
    }));

    router.delete('/live-post/:place', auth.guard('openre.stream.write'), handle(async (req, res, me) => {
        const gone = await store.livePost.remove(me, req.params.place);
        if (gone && gone.place === 'mastodon') await drivers.mastodon.revoke(gone.secret, gone.server).catch(() => {});
        if (gone && gone.place === 'bluesky') await drivers.bluesky.revoke(gone.secret).catch(() => {});
        // NIP-46 has no way to take a connection back from our side: the signer lists it until the person removes it.
        res.json({ place: req.params.place, removed: Boolean(gone), ...(gone && gone.place === 'nostr' ? { note: 'Also remove OpenVibe from your Nostr signer.' } : {}) });
    }));

    return router;
}

module.exports = { createLivePostRouter, wordsOf };
