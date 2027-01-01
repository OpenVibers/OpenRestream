'use strict';
/**
 * Connecting a place for the live post (OPENRE_LIVE_POST): Live's Go live panel links here, the person signs in at
 * their own server, and comes back to where they started.
 *
 *   GET /live-post/mastodon/connect?server=mastodon.social&next=   signed in on OpenVibe (else /auth/login first) →
 *       our app on that server (registered the first time) → its sign-in page
 *   GET /live-post/bluesky/connect?handle=alex.bsky.social&next=   → their own Bluesky server's sign-in page
 *   GET /live-post/:place/callback      the state must match this browser's and the same person must still be signed in;
 *       the code is exchanged here, never in the browser; back to `next` with ?connected=<place>, or
 *       ?connect=cancelled when the person said no. Anything else is a page in plain words with "Try again".
 *   GET /live-post/bluesky/client-metadata.json   what atproto sign-in servers read about us (public)
 * What the flow needs until the callback (PKCE verifier, Bluesky's DPoP key) is sealed in a cookie of /live-post only.
 * The switch stays off after connecting: the person turns it on in the panel.
 */
const crypto = require('crypto');
const express = require('express');
const { failurePage, sanitizeNext, withParam } = require('openvibe-sdk/sso');
const { serverOf } = require('./mastodon');
const { NAMES } = require('.');

const FLOW = 'ov_live_post_flow';
const SITE_NAME = 'OpenRe.Stream';

function sameString(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function createLivePostRoutes({ config, auth, box, store, drivers }) {
    const router = express.Router();
    const cookie = { httpOnly: true, sameSite: 'lax', secure: config.cookies.secure, path: '/live-post', maxAge: 10 * 60 * 1000 };
    const safeNext = (n) => sanitizeNext(typeof n === 'string' ? n : '', { baseUrl: config.baseUrl, networkUrl: config.liveUrl });

    router.get('/bluesky/client-metadata.json', (req, res) => res.set('Cache-Control', 'public, max-age=300').json(drivers.bluesky.metadata()));
    router.use(auth.middleware({ services: false }));
    router.param('place', (req, res, next, place) => (place === 'mastodon' || place === 'bluesky' ? next() : res.status(404).type('text/plain').send('No such place.')));
    const page = (req, res, status, place, text, back) => res.status(status).type('html').send(failurePage({ siteName: SITE_NAME, title: `${NAMES[place]} isn't connected`,
        text, retryHref: `/live-post/${place}/connect?next=${encodeURIComponent(back)}`, backHref: back }));

    router.get('/:place/connect', async (req, res, next) => {
        const { place } = req.params;
        const back = safeNext(req.query.next);
        const me = req.caller && req.caller.kind === 'user' ? req.caller.subject : null;
        if (!me) return res.redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        const state = crypto.randomBytes(32).toString('base64url');
        try {
            let url;
            let flow;
            if (place === 'mastodon') {
                const server = serverOf(req.query.server);
                if (!server) return page(req, res, 400, place, 'Type the address of your Mastodon server, like mastodon.social.', back);
                const verifier = crypto.randomBytes(48).toString('base64url');
                url = await drivers.mastodon.authorize(server, { state, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') });
                flow = { server, verifier };
            } else {
                const handle = drivers.bluesky.handleOf(req.query.handle);
                if (!handle) return page(req, res, 400, place, 'Type your Bluesky handle, like alex.bsky.social.', back);
                ({ url, flow } = await drivers.bluesky.start(handle, state));
            }
            res.cookie(FLOW, box.seal(JSON.stringify({ place, state, next: back, owner: me, flow })), cookie);
            return res.redirect(url);
        } catch (err) {
            if (err && err.plain) return page(req, res, 400, place, `${err.message} Nothing changed.`, back);
            return next(err);
        }
    });

    router.get('/:place/callback', async (req, res, next) => {
        const { place } = req.params;
        let f = null;
        try { f = JSON.parse(box.open(String(req.cookies[FLOW] || ''))); } catch { f = null; }
        res.clearCookie(FLOW, { path: '/live-post' });
        const back = safeNext(f && f.next);
        const me = req.caller && req.caller.kind === 'user' ? req.caller.subject : null;
        if (!f || f.place !== place || !sameString(req.query.state, f.state) || !me || me !== f.owner) {
            return page(req, res, 400, place, 'It took too long, or it started in another tab or as another person. Start it again; nothing changed.', back);
        }
        if (req.query.error) return res.redirect(withParam(back, 'connect', 'cancelled'));
        if (!req.query.code) return page(req, res, 400, place, `${NAMES[place]} sent no sign-in. Start it again; nothing changed.`, back);
        try {
            const who = place === 'mastodon'
                ? { ...(await drivers.mastodon.finish(f.flow.server, String(req.query.code), f.flow.verifier)), server: f.flow.server }
                : { ...(await drivers.bluesky.finish(f.flow, { code: String(req.query.code), iss: String(req.query.iss || '') })), server: f.flow.pds };
            await store.livePost.connect(me, place, who);
            return res.redirect(withParam(back, 'connected', place));
        } catch (err) {
            if (err && err.plain) return page(req, res, 400, place, `${err.message} Start it again; nothing changed.`, back);
            return next(err);
        }
    });

    return router;
}

module.exports = { createLivePostRoutes };
