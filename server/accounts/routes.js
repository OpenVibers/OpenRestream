'use strict';
/**
 * Connecting an account (OPENRE_ACCOUNTS): Live's Go live panel links here, the person signs in on the platform,
 * and comes back to where they started.
 *
 *   GET /accounts/:platform/connect?for=chat,video&next=<Live or this site>
 *       signed in on OpenVibe (else /auth/login first) → the platform's sign-in, asking for what `for` names (chat
 *       if none) and what the account could already do
 *   GET /accounts/:platform/callback
 *       the state must match this browser's and the same person must still be signed in; the code is exchanged
 *       here, never in the browser; back to `next` with ?connected=<platform>, or ?connect=cancelled when the
 *       person said no. Anything else is a page in plain words with "Try again".
 */
const crypto = require('crypto');
const express = require('express');
const { failurePage, sanitizeNext, withParam } = require('openvibe-sdk/sso');
const { PROVIDERS, PURPOSES, purposesOf } = require('./providers');

const FLOW = 'ov_account_flow';
const SITE_NAME = 'OpenRe.Stream';

function sameString(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function createAccountRoutes({ config, auth, accounts, providers }) {
    const router = express.Router();
    const cookie = { httpOnly: true, sameSite: 'lax', secure: config.cookies.secure, path: '/accounts', maxAge: 10 * 60 * 1000 };
    const safeNext = (n) => sanitizeNext(typeof n === 'string' ? n : '', { baseUrl: config.baseUrl, networkUrl: config.liveUrl });
    router.use(auth.middleware({ services: false }));

    router.param('platform', (req, res, next, platform) => {
        if (!PROVIDERS[platform]) return res.status(404).type('text/plain').send('No such platform.');
        if (providers.configured(platform)) return next();
        const name = PROVIDERS[platform].name;
        return res.status(503).type('html').send(failurePage({ siteName: SITE_NAME, title: `${name} can't be connected yet`,
            text: `Connecting ${name} is not set up on OpenRe.Stream yet. Nothing changed; try again later.`, retryHref: req.originalUrl, backHref: safeNext(req.query.next) }));
    });

    router.get('/:platform/connect', async (req, res, next) => {
        try {
            const { platform } = req.params;
            const back = safeNext(req.query.next);
            const me = req.caller && req.caller.kind === 'user' ? req.caller.subject : null;
            if (!me) return res.redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
            const asked = String(req.query.for || 'chat').split(',').filter((p) => PURPOSES.includes(p));
            const had = await accounts.get(me, platform);
            const purposes = [...new Set([...(asked.length ? asked : ['chat']), ...(had ? had.can : [])])];
            const state = crypto.randomBytes(32).toString('base64url');
            const started = providers.authorize(platform, { state, purposes });
            res.cookie(FLOW, Buffer.from(JSON.stringify({ platform, state, verifier: started.verifier, next: back, owner: me, purposes })).toString('base64url'), cookie);
            return res.redirect(started.url);
        } catch (err) { return next(err); }
    });

    router.get('/:platform/callback', async (req, res, next) => {
        const { platform } = req.params;
        const name = PROVIDERS[platform].name;
        let flow = null;
        try { flow = JSON.parse(Buffer.from(String(req.cookies[FLOW] || ''), 'base64url').toString('utf8')); } catch { flow = null; }
        res.clearCookie(FLOW, { path: '/accounts' });
        const back = safeNext(flow && flow.next);
        const retry = `/accounts/${platform}/connect?next=${encodeURIComponent(back)}`;
        const failed = (status, title, text) => res.status(status).type('html').send(failurePage({ siteName: SITE_NAME, title, text, retryHref: retry, backHref: back }));
        const me = req.caller && req.caller.kind === 'user' ? req.caller.subject : null;
        if (!flow || flow.platform !== platform || !sameString(req.query.state, flow.state) || !me || me !== flow.owner) {
            return failed(400, `${name} isn't connected`, 'It took too long, or it started in another tab or as another person. Start it again; nothing changed.');
        }
        if (req.query.error) return res.redirect(withParam(back, 'connect', 'cancelled'));
        if (!req.query.code) return failed(400, `${name} isn't connected`, `${name} sent no sign-in. Start it again; nothing changed.`);
        try {
            const tokens = await providers.exchange(platform, String(req.query.code), flow.verifier || null);
            const who = await providers.identity(platform, tokens.access);
            // Every right asked for (what the account had too: a sign-in never takes one away); a flow started before
            // the purposes were kept needs one at least.
            const got = purposesOf(platform, tokens.scopes);
            const wanted = Array.isArray(flow.purposes) ? flow.purposes.filter((p) => PURPOSES.includes(p)) : [];
            if (!got.length || !wanted.every((p) => got.includes(p))) return failed(400, `${name} isn't connected`, `${name} did not give the rights it was asked for. Start it again and allow them.`);
            await accounts.connect(me, platform, tokens, who);
            return res.redirect(withParam(back, 'connected', platform));
        } catch (err) {
            if (err && err.plain) return failed(502, `${name} isn't connected`, `${err.message} Start it again; nothing changed.`);
            return next(err);
        }
    });

    return router;
}

module.exports = { createAccountRoutes };
