'use strict';
/**
 * TwitCasting chat, read with TwitCasting's own API v2 (https://apiv2-doc.twitcasting.tv/, read 2027-01-01) as this
 * server's application: "アプリケーション単位でのAPI実行", Authorization: Basic base64(ClientID:ClientSecret), with
 * X-Api-Version: 2.0. Reading only (posting a comment is "ユーザ単位でのみ実行可能": a person's own sign-in).
 * Without TWITCASTING_CLIENT_ID and TWITCASTING_CLIENT_SECRET nothing here runs (server/chat/index.js).
 *
 *   1. The room: the destination's channel_ref is the streamer's user id or screen_id (twitcasting.tv/<id>).
 *      GET /users/:user_id/current_live answers the live (movie.id) and its streamer (broadcaster.id); Not Found
 *      while nobody is live, so the relay tries again after its growing pause.
 *   2. GET /movies/:movie_id/comments answers the newest first: once with limit=1 for where to start (older lines are
 *      not brought back), then with slice_id=<the newest we have> (the comments after it) and limit=50 (its most).
 *      A full page may leave older comments out, and offset is ignored with slice_id: then the pages after it are read
 *      with offset=50, 100, … (no slice_id) until one reaches the newest we had, and all of them are said oldest first
 *      before the cursor moves. At most backfillPages such pages a poll (1000 comments); past that the oldest are lost.
 *      A page refused as "too often" (code 2000) is asked again after the pause, keeping the cursor and the pages
 *      already read (at most RETRIES times a page), so a refusal in the middle of a poll loses no comment.
 *   3. Every checkMs the live is asked again: the streamer's current viewers, and a live that ended or a new one
 *      ends this connection, so the relay finds the next.
 * The limit is 60 requests / 60 sec for the application, counted over every room: requests go one at a time through
 * one gate, each after the last one's answer and gapMs after the last one went, and wait for X-RateLimit-Reset when
 * X-RateLimit-Remaining says none are left; a "too often" refusal holds the gate until its X-RateLimit-Reset, or limitedMs
 * when it names none. A password (protected) live, a refused client id or a switched-off app
 * stop the reader for the session. TwitCasting's comments carry no badges, emotes or replies, and nothing says a
 * comment was deleted: those stay empty and are not acted on.
 * No line and no secret is logged.
 */
const TC_API = 'https://apiv2.twitcasting.tv';
const ID = /^(?:[a-z]{1,3}:)?[A-Za-z0-9_]{1,50}$/;
const WAIT_MAX = 120000;
const PAGE = 50; // Get Comments' most a request
const RETRIES = 5; // a comments page refused as "too often", asked again at most this many times before the reader reconnects
const idOf = (v) => ((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v) ? String(v) : null);
const num = (v) => (/^\d{1,20}$/.test(String(v)) ? BigInt(v) : null);

/** A TwitCasting user id or screen_id, or its page address (twitcasting.tv/<id>); null for anything else. */
function userRef(raw) {
    const s = String(raw || '').trim().replace(/^https:\/\/(?:www\.)?twitcasting\.tv\//i, '').replace(/\/$/, '');
    return ID.test(s) ? s : null;
}

/** A Comment object as the relay's line; `owner` is the streamer's user id. */
function lineOf(c, owner = null) {
    const u = c.from_user && typeof c.from_user === 'object' ? c.from_user : {};
    const id = idOf(u.id);
    const at = Number(c.created);
    return {
        id: idOf(c.id),
        text: typeof c.message === 'string' ? c.message : '',
        writer: { id, login: typeof u.screen_id === 'string' && u.screen_id ? u.screen_id : null, name: typeof u.name === 'string' && u.name ? u.name : null,
            color: null, picture: typeof u.image === 'string' && /^https:\/\//.test(u.image) ? u.image : null, badges: [], owner: Boolean(owner && id === owner) },
        emotes: [],
        reply_to: null,
        born_at: Number.isFinite(at) && at > 0 ? at * 1000 : null,
    };
}

/** Why TwitCasting said no, in plain words; `final` where trying again cannot help this session. */
function refusal(status, code) {
    if (status === 401 || code === 1000) return Object.assign(new Error('TwitCasting did not take this server\'s client id and secret.'), { final: true });
    if (code === 2001) return Object.assign(new Error('TwitCasting has switched off this server\'s app.'), { final: true });
    if (code === 2002) return Object.assign(new Error('This TwitCasting live has a password, so its chat is not read.'), { final: true });
    if (code === 2000) return Object.assign(new Error('TwitCasting says we asked too often; trying again after a pause.'), { limited: true });
    return new Error(`TwitCasting did not answer (it answered ${status}).`);
}

function createTwitCastingDriver({ clientId, clientSecret, fetchImpl = globalThis.fetch, api = TC_API, now = () => Date.now(),
    gapMs = 1000, pollMs = 4000, checkMs = 60000, answerMs = 15000, backfillPages = 20, limitedMs = 60000 } = {}) {
    if (!clientId || !clientSecret) throw new Error('TwitCasting chat needs TWITCASTING_CLIENT_ID and TWITCASTING_CLIENT_SECRET');
    const headers = { Accept: 'application/json', 'X-Api-Version': '2.0',
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` };
    let gate = 0; // the earliest a next request may go, for every room together

    const sleep = (ms, held) => new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
        if (held) held.wake = () => { clearTimeout(t); resolve(); };
    });

    // One request at a time for every room: the next is sent only after the last one's answer (its X-RateLimit-* are
    // known by then), and after waking the shared gate is read again, as a reply may have moved it while we slept.
    let queue = Promise.resolve();
    function call(path, held) {
        const turn = queue.then(() => send(path, held));
        queue = turn.catch(() => {});
        return turn;
    }

    async function send(path, held) {
        for (;;) {
            if (held.done) throw Object.assign(new Error('closed'), { closed: true });
            const wait = gate - now();
            if (wait <= 0) break;
            await sleep(wait, held);
        }
        gate = now() + gapMs;
        let res;
        let body = null;
        try {
            res = await fetchImpl(`${api}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(answerMs) });
            body = await res.json().catch(() => null);
        } catch (err) {
            throw new Error(`Could not reach TwitCasting (${err && err.name === 'TimeoutError' ? 'no answer in time' : (err && err.code) || 'no answer'}).`);
        }
        const left = res.headers.get('x-ratelimit-remaining');
        const reset = Number(res.headers.get('x-ratelimit-reset'));
        if (left !== null && Number(left) <= 0 && reset > 0) gate = Math.max(gate, Math.min(reset * 1000, now() + WAIT_MAX));
        if (res.ok && body && typeof body === 'object') return body;
        if (res.status === 404 && /\/current_live$/.test(path)) throw new Error('Nobody is live on this TwitCasting channel now.');
        const err = refusal(res.status, body && body.error && body.error.code);
        // Asked too often: no room asks again before the reset it names (else a whole window), as the limit is the app's.
        if (err.limited) gate = Math.max(gate, reset > 0 ? Math.min(reset * 1000, now() + WAIT_MAX) : now() + Math.min(limitedMs, WAIT_MAX));
        throw err;
    }

    function connect(room, on) {
        const held = { done: false, wake: null };
        let over = false;
        const finish = (fn, why) => { if (!over) { over = true; held.done = true; fn(why); } };
        const ref = userRef(room);
        if (!ref) {
            setImmediate(() => finish(on.ended || on.closed, 'This is not a TwitCasting user id, so its chat is not read.'));
            return { close() { held.done = true; over = true; } };
        }
        const liveOf = async () => {
            const b = await call(`/users/${encodeURIComponent(ref)}/current_live`, held);
            const movie = b.movie && idOf(b.movie.id);
            if (!movie || !num(movie)) throw new Error('TwitCasting did not name this live.');
            const n = Number(b.movie.current_view_count);
            if (on.viewers) on.viewers(Number.isInteger(n) && n >= 0 ? { count: n, live: b.movie.is_live !== false } : null);
            return { movie, owner: b.broadcaster && idOf(b.broadcaster.id) };
        };
        (async () => {
            const { movie, owner } = await liveOf();
            // A page refused as "too often" is asked again once the gate opens (send held it to the reset), with the
            // cursor and what this poll already read kept: reconnecting would start again at the newest and lose them.
            const comments = async (q) => {
                for (let tries = 0; ; tries += 1) {
                    try {
                        const b = await call(`/movies/${movie}/comments?${q}`, held);
                        return (Array.isArray(b.comments) ? b.comments : []).filter((c) => c && num(c.id) !== null);
                    } catch (err) {
                        if (!(err && err.limited) || tries >= RETRIES) throw err;
                    }
                }
            };
            let after = (await comments('limit=1')).reduce((m, c) => (m === null || num(c.id) > m ? num(c.id) : m), null);
            if (held.done) return;
            on.open();
            let checked = now();
            for (;;) {
                await sleep(pollMs, held);
                if (held.done) return;
                if (now() - checked >= checkMs) {
                    checked = now();
                    if ((await liveOf()).movie !== movie) throw new Error('The TwitCasting live changed.');
                }
                let page = await comments(after === null ? 'limit=50' : `slice_id=${after}&limit=50`);
                const got = new Map(page.map((c) => [String(num(c.id)), c]));
                // A full page is the newest 50 after the cursor, so older ones may be missing; slice_id ignores offset,
                // so the older pages are read by offset (newest first) down to the cursor, then all is said at once.
                for (let k = 1; page.length >= PAGE && k <= backfillPages; k += 1) {
                    page = await comments(`offset=${k * PAGE}&limit=${PAGE}`);
                    for (const c of page) if (after === null || num(c.id) > after) got.set(String(num(c.id)), c);
                    if (after !== null && page.some((c) => num(c.id) <= after)) break;
                }
                const fresh = [...got.values()].filter((c) => after === null || num(c.id) > after).sort((a, b) => (num(a.id) < num(b.id) ? -1 : 1));
                if (held.done) return;
                for (const c of fresh) on.line(lineOf(c, owner));
                if (fresh.length) after = num(fresh[fresh.length - 1].id);
            }
        })().catch((err) => {
            if (err && err.closed) return;
            finish(err && err.final ? (on.ended || on.closed) : on.closed, err && err.message);
        });
        return { close() { over = true; held.done = true; if (held.wake) held.wake(); } };
    }
    return { platform: 'twitcasting', connect };
}

module.exports = { createTwitCastingDriver, userRef, lineOf, TC_API };
