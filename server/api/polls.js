'use strict';
/**
 * Everybody plays (server/polls.js, OPENRE_POLLS, off by default: 503 openre.polls_off).
 *
 *   POST /api/v1/streams/:id/polls          openre.stream.write   the owner starts one { question, options: [2–10], seconds }
 *   GET  /api/v1/streams/:id/polls/current  openre.stream.read    the owner's running or last poll, or { poll: null }
 *   POST /api/v1/polls/:id/end              openre.stream.write   the owner ends it now
 *   POST /api/v1/polls/:id/votes            openre.stream.write   the button on OpenVibe { choice: 1… }: a signed-in person
 *                                                                 as themselves (naming anybody else: 403); a service that
 *                                                                 may act on the stream names { voter: 'usr_…' } or an anon
 *                                                                 { voter: 'anon:<1–64 of A-Za-z0-9_->' }: one vote each, the
 *                                                                 newest wins, at most OPENRE_POLL_ANONS (2000) anons a
 *                                                                 poll (then 429 openre.poll_anons_full)
 *   GET  /api/v1/polls/:id                  public                the counts (an overlay or a page; the id is unguessable)
 *   GET  /api/v1/polls/:id/live             public                Server-Sent Events `result` on every change (one read a
 *                                                                 second for all watchers of a poll), `ended` with the last
 * Who voted is never answered, only how many, in total, by platform and `anons` (how many of the total are anons).
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { StoreError } = require('../store/definitions');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ANON_RE = /^anon:([A-Za-z0-9_-]{1,64})$/;
const WATCHERS_MAX = 2000;

function createPollsRouter({ rt, auth }) {
    const { store, config } = rt;
    const router = express.Router();
    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        if (!config.polls.enabled) return fail(req, res, 503, 'openre.polls_off', 'Polls are not switched on here yet.');
        try { await fn(req, res, next); } catch (err) {
            if (err instanceof StoreError) return fail(req, res, err.status, err.code, err.message);
            if (err && err.code === '23505') return fail(req, res, 409, 'openre.poll_running', 'A poll is running on this stream: end it first.');
            return next(err);
        }
    };
    // The stream's owner (or a service acting for them); staff read but never run somebody's poll.
    async function ownStream(req, res, id, { write = true } = {}) {
        const d = await store.definitions.get(id);
        if (!d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject, { staffAllowed: !write })) {
            fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
            return null;
        }
        return d;
    }
    async function pollOf(req, res) {
        const p = await store.polls.get(req.params.id);
        if (!p) fail(req, res, 404, 'openre.poll_not_found', 'There is no such poll.');
        return p;
    }

    router.post('/streams/:id/polls', auth.guard('openre.stream.write'), handle(async (req, res) => {
        if (!await ownStream(req, res, req.params.id)) return;
        res.status(201).json({ poll: await store.polls.start(req.params.id, req.body || {}, auth.actorOf(req.caller)) });
    }));
    router.get('/streams/:id/polls/current', auth.guard('openre.stream.read'), handle(async (req, res) => {
        if (!await ownStream(req, res, req.params.id, { write: false })) return;
        res.json({ poll: await store.polls.current(req.params.id) });
    }));
    router.post('/polls/:id/end', auth.guard('openre.stream.write'), handle(async (req, res) => {
        const p = await pollOf(req, res);
        if (!p || !await ownStream(req, res, p.stream_id)) return;
        res.json({ poll: await store.polls.end(p.id) });
    }));
    router.post('/polls/:id/votes', auth.guard('openre.stream.write'), handle(async (req, res) => {
        const p = await pollOf(req, res);
        if (!p) return;
        const c = req.caller;
        const named = req.body && req.body.voter;
        let voter = c.subject;
        let anon = null;
        if (c.kind === 'service') {
            const d = await store.definitions.get(p.stream_id);
            voter = named;
            if (!d || !auth.canAccess(c, d.owner_subject)) return fail(req, res, 404, 'openre.poll_not_found', 'There is no such poll.');
            anon = ANON_RE.exec(String(voter || ''));
            if (!anon && !SUBJECT_RE.test(String(voter || ''))) return fail(req, res, 400, 'openre.voter_missing', 'Name the person who votes (voter: usr_… or anon:…).');
        } else if (named !== undefined && named !== c.subject) {
            // A person's own token votes as that person only: never as an anon, never as somebody else.
            return fail(req, res, 403, 'openre.voter_not_you', 'You can only vote as yourself.');
        }
        const choice = Number(req.body && req.body.choice);
        if (!Number.isInteger(choice) || choice < 1 || choice > JSON.parse(p.options).length) return fail(req, res, 400, 'openre.poll_choice', 'Pick one of the choices.');
        const counted = anon
            ? await store.polls.anonVote(p.id, { opaque: anon[1], choice: choice - 1 })
            : await store.polls.vote(p.id, { platform: 'openvibe', account: voter, choice: choice - 1 });
        if (!counted) return fail(req, res, 409, 'openre.poll_ended', 'This poll has ended.');
        res.json({ counted: true, poll: await store.polls.view(await store.polls.get(p.id)) });
    }));
    router.get('/polls/:id', handle(async (req, res) => {
        const p = await pollOf(req, res);
        if (p) res.set('Access-Control-Allow-Origin', '*').json({ poll: await store.polls.view(p) });
    }));

    // Live counts: one timer for every watcher; each poll read once a second, sent only when it changed.
    const watched = new Map(); // poll id -> { clients: Set<res>, last: json }
    let watchers = 0;
    let timer = null;
    const send = (res, event, data) => res.write(`event: ${event}\ndata: ${data}\n\n`);
    async function beat() {
        for (const [id, w] of watched) {
            try {
                const v = await store.polls.view(await store.polls.get(id));
                const json = JSON.stringify({ poll: v });
                if (json !== w.last) { w.last = json; for (const r of w.clients) send(r, 'result', json); }
                if (v.state === 'ended') { for (const r of w.clients) { send(r, 'ended', json); r.end(); } }
            } catch { /* the next beat tries again */ }
        }
        timer = null;
        if (watched.size) tickSoon();
    }
    function tickSoon() {
        if (timer) return;
        timer = setTimeout(beat, 1000);
        if (timer.unref) timer.unref();
    }
    router.get('/polls/:id/live', handle(async (req, res) => {
        const p = await pollOf(req, res);
        if (!p) return;
        if (watchers >= WATCHERS_MAX) return fail(req, res, 503, 'openre.busy', 'Too many people watch polls right now; try again in a minute.');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*' });
        const v = JSON.stringify({ poll: await store.polls.view(p) });
        send(res, 'result', v);
        if (p.state === 'ended') { send(res, 'ended', v); return res.end(); }
        const w = watched.get(p.id) || { clients: new Set(), last: v };
        watched.set(p.id, w);
        w.clients.add(res);
        watchers++;
        res.on('close', () => { watchers--; w.clients.delete(res); if (!w.clients.size && watched.get(p.id) === w) watched.delete(p.id); });
        tickSoon();
    }));
    return router;
}

module.exports = { createPollsRouter };
