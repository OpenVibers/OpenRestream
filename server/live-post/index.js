'use strict';
/**
 * One post when you go live (OPENRE_LIVE_POST, off by default; the owner, 2027-01-01, "the open web too"): a person
 * connects their Mastodon (any server), Bluesky or Nostr once and switches each on for themselves; then each time one
 * of their public streams goes live, the coordinator posts its picture, title and link there once, in their words, and
 * at the end edits it (their end words), takes it away or keeps it, as they chose.
 *
 *   createDrivers({ config, store, fetchImpl, nostr })   mastodon, bluesky, nostr (server/live-post/*.js)
 *   createLivePoster({ rt, drivers })                   .sync() each coordinator tick, waits for none of it
 *
 * Only public streams with a page on OpenVibe Live are posted (the link is that page); a stream switched to unlisted
 * or private meanwhile is not. At most once: the row exists before anything is sent, and each driver's retry is the same
 * post (Mastodon's Idempotency-Key, Bluesky's record key from the session, Nostr's d tag), tried three times at most.
 * The picture waits up to PICTURE_WAIT_MS for the stream's first thumbnail, then the post goes without one. No words,
 * token or key is ever logged.
 */
const { createSafeFetch } = require('./web');
const { createMastodon } = require('./mastodon');
const { createBluesky } = require('./bluesky');
const { createNostr } = require('./nostr');
const { tidOf } = require('./bluesky');

const PICTURE_WAIT_MS = 60_000;
const RETRY_MS = 60_000;
const TRIES = 3;
/** Mastodon keeps an Idempotency-Key an hour: until then the same request finds a post whose answer never came. */
const MASTODON_AGAIN_MS = 55 * 60_000;
const NAMES = { mastodon: 'Mastodon', bluesky: 'Bluesky', nostr: 'Nostr' };
const PLACES = Object.keys(NAMES);
/** What each place can do at the end: Bluesky shows no edits. */
const AT_END = { mastodon: ['edit', 'delete', 'keep'], bluesky: ['delete', 'keep'], nostr: ['edit', 'delete'] };

function createDrivers({ config, store, fetchImpl = createSafeFetch(), nostr = {} }) {
    return {
        mastodon: createMastodon({ config, apps: store.livePost.apps, fetchImpl }),
        bluesky: createBluesky({ config, fetchImpl }),
        nostr: createNostr({ publishTo: config.livePost.nostrRelays, ...nostr }),
        fetchImpl,
    };
}

function createLivePoster({ rt, drivers = createDrivers({ config: rt.config, store: rt.store }), log = console, max = 4 }) {
    const { store, clock } = rt;
    const posts = store.livePost;
    const now = () => clock.now();
    const running = new Map();

    async function picture(url) {
        if (!url) return null;
        try {
            const res = await drivers.fetchImpl(url, { max: 1_000_000 });
            const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
            if (!res.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type)) return null;
            return { bytes: Buffer.from(await res.arrayBuffer()), type };
        } catch { return null; }
    }

    /** Why this stream is not posted, or null: public, not record-only, with its page on OpenVibe Live. */
    function notPosted(s) {
        if (s.playback_visibility !== 'public' || s.record_to) return 'Only public streams are posted.';
        if (!Number(s.mirror_to_live) || !/^https:\/\//.test(s.link || '')) return 'This stream has no public page on OpenVibe Live to link to.';
        return null;
    }
    const sameAccount = (acct, r) => acct.account_id === r.account_id && (acct.place !== 'mastodon' || acct.server === r.account_server);
    /** Why the place takes no post now, or null: still connected, switched on, the same account. */
    function notOn(acct, was, name) {
        if (!acct) return `You disconnected ${name}, so nothing was posted.`;
        if (acct.state !== 'connected') return `${name} no longer accepts the sign-in, so nothing was posted.`;
        if (!Number(acct.on_live) || !sameAccount(acct, was)) return `You switched ${name} off.`;
        return null;
    }
    const postFor = (row, acct, extra) => ({ session_id: row.session_id, title: row.title, text: acct.words || row.title, link: row.link, live_at: Number(row.live_at), ...extra });

    async function start(row, acct0) {
        const info = JSON.parse(row.media_info || '{}') || {};
        const no = notPosted(row);
        if (no) return { state: 'skipped', error: no };
        if (!info.thumbnail_url && now() - Number(row.live_at) < PICTURE_WAIT_MS) return { state: 'waiting', next_at: now() + 10_000, tries: Number(row.tries) };
        const pic = row.place === 'nostr' ? null : await picture(info.thumbnail_url);
        // Asked again right before it goes: the picture may have taken seconds, and meanwhile the person may have switched
        // it off, connected another account or made the stream private.
        const acct = await posts.account(row.owner_subject, row.place);
        const off = notOn(acct, { account_id: acct0.account_id, account_server: acct0.server }, NAMES[row.place]);
        if (off) return { state: 'skipped', error: off };
        const stream = await posts.stream(row.session_id);
        const gone = !stream || stream.session_state !== 'live' ? 'The stream ended before it was posted.' : notPosted(stream);
        if (gone) return { state: 'skipped', error: gone };
        // The account it goes out as, kept before anything is sent: the end is done as that account only.
        await posts.done(row, { account_id: acct.account_id, account_server: acct.server || null });
        const p = postFor(row, acct, { title: stream.title, picture_url: info.thumbnail_url || null, picture: pic });
        let got;
        try {
            got = row.place === 'mastodon' ? await drivers.mastodon.post(acct.secret, acct.server, p)
                : row.place === 'bluesky' ? await drivers.bluesky.post(acct.secret, p) : await drivers.nostr.live(acct.secret, p);
        } catch (err) { throw Object.assign(err || new Error('error'), { acct }); }
        if (got.secret) await posts.renewed(acct, got.secret);
        return { state: 'posted', remote_id: got.id, remote_url: got.url || null, remote_media: got.media ? JSON.stringify(got.media) : null, error: null, maybe_up: 0 };
    }

    async function end(row, acct) {
        const name = NAMES[row.place];
        const how = AT_END[row.place].includes(acct.at_end) ? acct.at_end : AT_END[row.place][0];
        // A send whose answer never came: the post may be up, and is found by the same keys that make a retry the same post.
        const unsure = !row.remote_id;
        if (how === 'keep') return { state: 'kept', error: unsure ? `${name} never answered, so a post that went out stays.` : null };
        const p = { session_id: row.session_id, title: row.title, link: row.link, live_at: Number(row.live_at), ended_at: Number(row.ended_at) || now(),
            end_text: acct.end_words || `The stream has ended: ${row.title}`, media: JSON.parse(row.remote_media || '[]'), picture_url: (JSON.parse(row.media_info || '{}') || {}).thumbnail_url || null };
        let id = row.remote_id;
        if (unsure && row.place === 'mastodon') {
            if (now() - Number(row.created_at) > MASTODON_AGAIN_MS) return { state: 'end_failed', error: `${name} never answered, so a post that went out stays as it is.` };
            id = (await drivers.mastodon.post(acct.secret, acct.server, postFor(row, acct, { picture: null }))).id;
        }
        if (unsure && row.place === 'bluesky') id = tidOf(Number(row.live_at), row.session_id);
        let got = {};
        if (row.place === 'mastodon') await (how === 'edit' ? drivers.mastodon.edit(acct.secret, acct.server, id, p) : drivers.mastodon.remove(acct.secret, acct.server, id));
        else if (row.place === 'bluesky') got = await drivers.bluesky.remove(acct.secret, id);
        else await (how === 'edit' ? drivers.nostr.ended(acct.secret, p) : drivers.nostr.remove(acct.secret, p));
        if (got.secret) await posts.renewed(acct, got.secret);
        return { state: how === 'edit' ? 'ended' : 'removed', error: null };
    }

    async function run(row) {
        if (!await posts.take(row)) return;
        const ending = row.state === 'ending';
        const acct = await posts.account(row.owner_subject, row.place);
        const name = NAMES[row.place];
        if (!acct || acct.state !== 'connected') {
            const why = acct ? `${name} no longer accepts the sign-in, so` : `You disconnected ${name}, so`;
            return posts.done(row, { state: ending ? 'end_failed' : 'skipped', error: `${why} ${ending ? 'the post stays as it is' : 'nothing was posted'}.` });
        }
        if (!ending && !Number(acct.on_live)) return posts.done(row, { state: 'skipped', error: `You switched ${name} off.` });
        // The end is done as the account the post went out as, never as another one connected meanwhile.
        if (ending && !sameAccount(acct, row)) return posts.done(row, { state: 'end_failed', error: `You connected another ${name} account, so the post stays as it is.` });
        try {
            // Written whatever the stream did meanwhile: a post that went out is posted (an end seen during it moves it
            // on at the next tick), so nothing is ever posted twice or left unended.
            await posts.done(row, await (ending ? end(row, acct) : start(row, acct)));
        } catch (err0) {
            const err = err0 || new Error('error');
            const as = err.acct || acct;
            if (err.secret) await posts.renewed(as, err.secret);
            if (err.signInGone) await posts.refused(as, `${name} no longer accepts the sign-in. Connect ${name} again in Go live.`);
            // Only our own sentences: a server's answer could carry anything.
            if (!err.plain) log.warn(`[live-post] ${row.place} for ${row.session_id} failed (${err.name || 'error'})`);
            const message = err.plain ? err.message : `${name} did not take it just now.`;
            const again = err.retry && Number(row.tries) + 1 < TRIES;
            // Sent, but its answer never came: the post may be up. Waiting again (an end seen meanwhile skipped it), so a
            // retry finds the same post, or the end takes it away.
            const up = !ending && err.sent ? { maybe_up: 1 } : {};
            await posts.done(row, again ? { next_at: now() + RETRY_MS, error: message, ...(up.maybe_up ? { state: 'waiting' } : {}), ...up }
                : { state: ending ? 'end_failed' : 'failed', error: message, ...up });
        }
    }

    return {
        async sync() {
            await posts.plan();
            for (const row of await posts.due()) {
                // One at a time a person and place: Bluesky's refresh token works once, so two renewals at once would
                // take the sign-in away. The other waits for the next tick (it was not taken).
                const k = `${row.owner_subject}:${row.place}`;
                if (running.size >= max) break;
                if (running.has(k)) continue;
                running.set(k, run(row).catch((err) => log.error(`[live-post] ${k}: ${(err && err.name) || 'error'}`)).finally(() => running.delete(k)));
            }
        },
        flush: async () => { await Promise.all([...running.values()]); },
        busy: () => running.size,
    };
}

module.exports = { createDrivers, createLivePoster, PLACES, NAMES, AT_END, PICTURE_WAIT_MS };
