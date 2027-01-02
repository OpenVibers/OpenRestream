'use strict';
/**
 * The live post's rows (migrations/0022). Secrets are sealed JSON and never leave this file except to a driver.
 *
 *   apps.get(server) / apps.put(server, app)      our app on a Mastodon server (the first registration wins)
 *   connect(owner, place, who)                    after a sign-in; the same account keeps its switch and words
 *   list(owner) / get(owner, place)               what the Go live panel shows: never a secret
 *   set(owner, place, { on, words, end_words, at_end })
 *   remove(owner, place)                          → the row that was, with its secret, to revoke
 *   plan()                                        a waiting row for each place switched on of each stream that went
 *                                                 live since (at most WINDOW_MS ago); rows of ended streams move on (a
 *                                                 post, or a send whose answer never came, to ending)
 *   due() / take(row) / done(row, fields)         what the poster does now, taken once (next_at moves first)
 *   stream(session)                               that session's stream as it is now
 *   renewed(row, secret) / refused(row, error)    a driver's new tokens; a sign-in the place no longer accepts
 *   recent(owner)                                 the last posts, for the panel
 */
const WINDOW_MS = 10 * 60_000;
const TAKE_MS = 2 * 60_000;

function createLivePostStore({ db, box, clock = { now: () => Date.now() } }) {
    const now = () => clock.now();
    const q = {
        app: db.prepare('SELECT * FROM live_post_apps WHERE server = ?'),
        addApp: db.prepare(`INSERT INTO live_post_apps (server, client_id, client_secret_enc, scopes, created_at) VALUES (@server, @client_id, @secret, @scopes, @now)
            ON CONFLICT (server) DO NOTHING`),
        get: db.prepare('SELECT * FROM live_post_places WHERE owner_subject = ? AND place = ?'),
        list: db.prepare('SELECT * FROM live_post_places WHERE owner_subject = ? ORDER BY place'),
        upsert: db.prepare(`INSERT INTO live_post_places (owner_subject, place, server, account_id, handle, name, secret_enc, created_at, updated_at)
            VALUES (@owner, @place, @server, @account_id, @handle, @name, @secret, @now, @now)
            ON CONFLICT (owner_subject, place) DO UPDATE SET server = @server, account_id = @account_id, handle = @handle, name = @name, secret_enc = @secret,
                state = 'connected', error = NULL, generation = live_post_places.generation + 1, updated_at = @now,
                on_live = CASE WHEN live_post_places.account_id = @account_id THEN live_post_places.on_live ELSE 0 END`),
        set: db.prepare(`UPDATE live_post_places SET on_live = @on, on_at = @on_at, words = @words, end_words = @end_words, at_end = @at_end, updated_at = @now
            WHERE owner_subject = @owner AND place = @place AND generation = @generation`),
        remove: db.prepare('DELETE FROM live_post_places WHERE owner_subject = ? AND place = ? RETURNING *'),
        renewed: db.prepare('UPDATE live_post_places SET secret_enc = @secret, updated_at = @now WHERE owner_subject = @owner AND place = @place AND generation = @generation'),
        refused: db.prepare(`UPDATE live_post_places SET state = 'connect_again', error = @error, updated_at = @now
            WHERE owner_subject = @owner AND place = @place AND generation = @generation`),
        plan: db.prepare(`INSERT INTO live_posts (session_id, place, owner_subject, state, next_at, created_at, updated_at)
            SELECT s.id, p.place, p.owner_subject, 'waiting', @now, @now, @now
            FROM ingest_sessions s JOIN stream_definitions sd ON sd.id = s.definition_id
            JOIN live_post_places p ON p.owner_subject = sd.owner_subject AND p.on_live = 1 AND p.state = 'connected'
            WHERE s.state = 'live' AND s.live_at >= p.on_at AND s.live_at > @since
              AND COALESCE(NULLIF(s.media_info, '')::jsonb ->> 'source', '') <> 'rerun'
            ON CONFLICT (session_id, place) DO NOTHING`),
        // A post, or a send whose answer never came (it may be up), is ended; one never sent is skipped.
        ending: db.prepare(`UPDATE live_posts lp SET state = CASE WHEN lp.state = 'posted' OR lp.maybe_up = 1 THEN 'ending' ELSE 'skipped' END,
                error = CASE WHEN lp.state = 'posted' OR lp.maybe_up = 1 THEN NULL ELSE 'The stream ended before it was posted.' END, tries = 0, next_at = @now, updated_at = @now
            FROM ingest_sessions s WHERE s.id = lp.session_id AND s.state IN ('ended', 'failed')
                AND (lp.state IN ('posted', 'waiting') OR (lp.state = 'failed' AND lp.maybe_up = 1))`),
        due: db.prepare(`SELECT lp.*, s.definition_id AS stream_id, s.live_at, s.ended_at, s.state AS session_state, s.media_info,
                sd.title, sd.playback_visibility, sd.record_to, sd.mirror_to_live,
                (SELECT er.label FROM external_refs er WHERE er.definition_id = sd.id AND er.service = 'live' AND er.type = 'managed_stream' LIMIT 1) AS link
            FROM live_posts lp JOIN ingest_sessions s ON s.id = lp.session_id JOIN stream_definitions sd ON sd.id = s.definition_id
            WHERE lp.state IN ('waiting', 'ending') AND lp.next_at <= @now ORDER BY lp.next_at LIMIT 50`),
        stream: db.prepare(`SELECT s.state AS session_state, sd.title, sd.playback_visibility, sd.record_to, sd.mirror_to_live,
                (SELECT er.label FROM external_refs er WHERE er.definition_id = sd.id AND er.service = 'live' AND er.type = 'managed_stream' LIMIT 1) AS link
            FROM ingest_sessions s JOIN stream_definitions sd ON sd.id = s.definition_id WHERE s.id = ?`),
        take: db.prepare(`UPDATE live_posts SET next_at = @until, tries = tries + 1, updated_at = @now
            WHERE session_id = @session_id AND place = @place AND state = @state AND next_at <= @now`),
        recent: db.prepare(`SELECT session_id, place, state, remote_url, error, created_at, updated_at FROM live_posts WHERE owner_subject = ?
            ORDER BY created_at DESC, place LIMIT 10`),
    };
    const view = (r) => ({
        place: r.place, state: r.state, server: r.server || null, handle: r.handle || null, name: r.name || r.handle || null,
        on: Boolean(Number(r.on_live)), words: r.words || null, end_words: r.end_words || null, at_end: r.at_end,
        message: r.state === 'connect_again' ? r.error : null, connected_at: new Date(Number(r.updated_at)).toISOString(),
    });
    const where = (r) => ({ owner: r.owner_subject, place: r.place, generation: Number(r.generation), now: now() });

    return {
        apps: {
            async get(server) {
                const r = await q.app.get(server);
                return r ? { client_id: r.client_id, client_secret: box.open(r.client_secret_enc), scopes: r.scopes } : null;
            },
            async put(server, a) {
                await q.addApp.run({ server, client_id: a.client_id, secret: box.seal(a.client_secret), scopes: a.scopes, now: now() });
                return await this.get(server);
            },
        },
        async connect(owner, place, who) {
            await q.upsert.run({ owner, place, server: who.server || null, account_id: who.account_id, handle: who.handle || null, name: who.name || null,
                secret: box.seal(JSON.stringify(who.secret)), now: now() });
            return view(await q.get.get(owner, place));
        },
        list: async (owner) => (await q.list.all(owner)).map(view),
        get: async (owner, place) => { const r = await q.get.get(owner, place); return r ? view(r) : null; },
        /** The row with its secret, for a driver. */
        async account(owner, place) {
            const r = await q.get.get(owner, place);
            return r ? { ...r, secret: JSON.parse(box.open(r.secret_enc)) } : null;
        },
        async set(owner, place, s) {
            const had = await q.get.get(owner, place);
            if (!had) return null;
            // Switched on counts from now: a stream already live is not posted; staying on keeps its time.
            const onAt = !s.on ? null : Number(had.on_live) ? Number(had.on_at) : now();
            // Only the sign-in read: a person who connected another account meanwhile decides again (null).
            const r = await q.set.run({ owner, place, generation: Number(had.generation), on: s.on ? 1 : 0, on_at: onAt, words: s.words || null, end_words: s.end_words || null, at_end: s.at_end, now: now() });
            return r.changes > 0 ? view(await q.get.get(owner, place)) : null;
        },
        async remove(owner, place) {
            const r = await q.remove.get(owner, place);
            return r ? { ...r, secret: JSON.parse(box.open(r.secret_enc)) } : null;
        },
        async renewed(r, secret) { return (await q.renewed.run({ ...where(r), secret: box.seal(JSON.stringify(secret)) })).changes > 0; },
        async refused(r, error) { return (await q.refused.run({ ...where(r), error })).changes > 0; },
        async plan() {
            await q.plan.run({ now: now(), since: now() - WINDOW_MS });
            await q.ending.run({ now: now() });
        },
        due: async () => await q.due.all({ now: now() }),
        /** The stream of a session as it is now (asked again right before a post goes). */
        stream: async (sessionId) => (await q.stream.get(sessionId)) || null,
        take: async (r) => (await q.take.run({ session_id: r.session_id, place: r.place, state: r.state, now: now(), until: now() + TAKE_MS })).changes > 0,
        async done(r, f) {
            const cols = Object.keys(f);
            await db.prepare(`UPDATE live_posts SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @now WHERE session_id = @session_id AND place = @place`)
                .run({ ...f, now: now(), session_id: r.session_id, place: r.place });
        },
        recent: async (owner) => (await q.recent.all(owner)).map((r) => ({ session_id: r.session_id, place: r.place, state: r.state, url: r.remote_url || null,
            message: r.error || null, at: new Date(Number(r.updated_at)).toISOString() })),
    };
}

module.exports = { createLivePostStore, WINDOW_MS };
