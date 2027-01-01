'use strict';
/**
 * Bluesky (and any atproto server) with atproto OAuth: never a password. The person types their handle; it is
 * resolved as atproto says (DNS _atproto.<handle>, else https://<handle>/.well-known/atproto-did), the DID document
 * names their PDS and must name the handle back, the PDS names its sign-in server. We push the request (PAR) with
 * PKCE, every token is bound to a key of our own for that sign-in (DPoP, ES256), and we ask only to create and delete
 * posts and to upload a picture. OpenRe.Stream is a public client: its metadata is <BASE_URL>/live-post/bluesky/client-metadata.json.
 *
 *   start(handle)                  → { url, flow } (flow is kept sealed in the browser's cookie until the callback)
 *   finish(flow, { code, iss })    → { secret, account_id: DID, handle, name }
 *   post(secret, post)             picture, words and link as a card; the record key comes from the session, so a retry
 *                                  is the same post → { id: rkey, url, secret }
 *   remove(secret, id)             delete it → { secret }. Bluesky shows no edits: at the end a post stays or goes.
 * `secret` in an answer (or on an error) is the renewed sign-in to keep, else null: a refresh token works once.
 */
const crypto = require('crypto');
const dns = require('dns');

const SCOPE = 'atproto repo:app.bsky.feed.post?action=create&action=delete blob:image/*';
const HANDLE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const DID = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
const S32 = '234567abcdefghijklmnopqrstuvwxyz';
const b64u = (b) => Buffer.from(b).toString('base64url');
const plain = (message, more = {}) => Object.assign(new Error(message), { plain: true, ...more });

/** A record key (TID) from the go-live time and the session: the same session always gets the same one. */
function tidOf(ms, sessionId) {
    const clock = crypto.createHash('sha256').update(String(sessionId)).digest().readUInt16BE(0) & 1023;
    let v = (BigInt(Math.floor(ms)) * 1000n << 10n) | BigInt(clock);
    let s = '';
    for (let i = 0; i < 13; i++) { s = S32[Number(v & 31n)] + s; v >>= 5n; }
    return s;
}

function createBluesky({ config, fetchImpl, resolveTxt = dns.promises.resolveTxt, clock = { now: () => Date.now() } }) {
    const clientId = `${config.baseUrl}/live-post/bluesky/client-metadata.json`;
    const redirectUri = `${config.baseUrl}/live-post/bluesky/callback`;
    const nonces = new Map(); // origin -> the DPoP nonce it asked for last

    async function get(url, what) {
        let res;
        try { res = await fetchImpl(url, { redirect: 'error', headers: { Accept: 'application/json' } }); } catch (err) { throw err && err.plain ? err : plain(`${what} did not answer.`, { retry: true }); }
        if (!res.ok) throw plain(`${what} answered with an error (${res.status}).`);
        return res;
    }
    const proof = (key, method, url, token) => {
        const u = new URL(url);
        const jwk = crypto.createPublicKey(crypto.createPrivateKey({ key, format: 'jwk' })).export({ format: 'jwk' });
        const head = b64u(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } }));
        const nonce = nonces.get(u.origin);
        const body = b64u(JSON.stringify({ jti: crypto.randomUUID(), htm: method, htu: `${u.origin}${u.pathname}`, iat: Math.floor(clock.now() / 1000),
            ...(nonce ? { nonce } : {}), ...(token ? { ath: b64u(crypto.createHash('sha256').update(token).digest()) } : {}) }));
        const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: crypto.createPrivateKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
        return `${head}.${body}.${b64u(sig)}`;
    };
    /** A DPoP request; a server asking for a fresh nonce is asked once more with it. */
    async function dpop(key, url, { method = 'POST', form, json, body, type, token } = {}, again = true) {
        const host = new URL(url).host;
        let res;
        try {
            res = await fetchImpl(url, { method, redirect: 'error', headers: { Accept: 'application/json', DPoP: proof(key, method, url, token), ...(token ? { Authorization: `DPoP ${token}` } : {}),
                'Content-Type': form ? 'application/x-www-form-urlencoded' : json ? 'application/json' : type },
            body: form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : body });
        } catch (err) { throw err && err.plain ? err : plain(`${host} did not answer.`, { retry: true }); }
        const nonce = res.headers.get('dpop-nonce');
        if (nonce) nonces.set(new URL(url).origin, nonce);
        const j = await res.json().catch(() => ({}));
        const wantsNonce = j.error === 'use_dpop_nonce' || /use_dpop_nonce/.test(res.headers.get('www-authenticate') || '');
        if (wantsNonce && nonce && again) return dpop(key, url, { method, form, json, body, type, token }, false);
        if (res.status === 401 || j.error === 'invalid_grant') throw plain('Bluesky no longer accepts the sign-in. Connect Bluesky again.', { signInGone: true });
        if (!res.ok) throw plain(`${host} answered with an error (${res.status}).`, { status: res.status, detail: String(j.message || ''), retry: res.status >= 500 || res.status === 429 });
        return j;
    }

    async function didOf(handle) {
        const txt = await resolveTxt(`_atproto.${handle}`).catch(() => []);
        const found = txt.map((r) => r.join('')).filter((s) => s.startsWith('did=')).map((s) => s.slice(4));
        if (found.length === 1) return found[0];
        return (await (await get(`https://${handle}/.well-known/atproto-did`, handle)).text()).trim();
    }
    async function place(handle) {
        const did = await didOf(handle);
        if (!DID.test(did)) throw plain(`${handle} is not a Bluesky handle we can find.`);
        const doc = await (await get(did.startsWith('did:plc:') ? `${config.livePost.plcUrl}/${did}` : `https://${did.slice(8)}/.well-known/did.json`, 'The Bluesky directory')).json();
        const svc = (doc.service || []).find((s) => s && (s.id === '#atproto_pds' || s.id === `${did}#atproto_pds`));
        if (doc.id !== did || !(doc.alsoKnownAs || []).includes(`at://${handle}`) || !svc || !/^https:\/\//.test(svc.serviceEndpoint)) throw plain(`${handle} does not point back to its Bluesky account.`);
        const pds = String(svc.serviceEndpoint).replace(/\/+$/, '');
        const pr = await (await get(`${pds}/.well-known/oauth-protected-resource`, 'Your Bluesky server')).json();
        const issuer = String((pr.authorization_servers || [])[0] || '');
        const as = await (await get(`${issuer}/.well-known/oauth-authorization-server`, 'Your Bluesky sign-in server')).json();
        if (as.issuer !== issuer || !as.pushed_authorization_request_endpoint || !as.authorization_endpoint || !as.token_endpoint) throw plain('Your Bluesky server does not offer the sign-in OpenVibe uses.');
        return { did, pds, issuer, par: as.pushed_authorization_request_endpoint, authorize: as.authorization_endpoint, token: as.token_endpoint, revoke: as.revocation_endpoint || null };
    }

    const tokens = (t, p, key) => ({ access: String(t.access_token), refresh: t.refresh_token ? String(t.refresh_token) : null,
        expires_at: clock.now() + (Number(t.expires_in) > 0 ? Number(t.expires_in) * 1000 : 600_000), key, did: p.did, pds: p.pds, issuer: p.issuer, token_endpoint: p.token, revoke: p.revoke });
    /** The secret with a working access token: renewed a minute before it ends (the old refresh token is used up). */
    async function fresh(secret) {
        if (secret.expires_at - clock.now() > 60_000) return { secret, renewed: false };
        if (!secret.refresh) throw plain('Bluesky no longer accepts the sign-in. Connect Bluesky again.', { signInGone: true });
        const t = await dpop(secret.key, secret.token_endpoint, { form: { grant_type: 'refresh_token', refresh_token: secret.refresh, client_id: clientId } });
        if (t.sub !== secret.did || !t.access_token) throw plain('Bluesky renewed the sign-in for somebody else. Connect Bluesky again.', { signInGone: true });
        return { secret: tokens(t, { did: secret.did, pds: secret.pds, issuer: secret.issuer, token: secret.token_endpoint, revoke: secret.revoke }, secret.key), renewed: true };
    }

    /** fn(secret) with a working token; renewed tokens come back as `secret` (on an error too: the old refresh is used up). */
    async function withFresh(secret0, fn) {
        const { secret, renewed } = await fresh(secret0);
        try { return { ...(await fn(secret)), secret: renewed ? secret : null }; } catch (err) { throw Object.assign(err, { secret: renewed ? secret : null }); }
    }

    return {
        metadata: () => ({ client_id: clientId, client_name: 'OpenRe.Stream', client_uri: config.baseUrl, application_type: 'web', redirect_uris: [redirectUri],
            scope: SCOPE, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', dpop_bound_access_tokens: true }),
        handleOf: (text) => { const h = String(text || '').trim().toLowerCase().replace(/^@/, ''); return HANDLE.test(h) ? h : null; },
        async start(handle, state) {
            const p = await place(handle);
            const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
            const verifier = crypto.randomBytes(48).toString('base64url');
            const r = await dpop(key, p.par, { form: { client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPE, state, login_hint: handle,
                code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' } });
            if (!r.request_uri) throw plain('Your Bluesky server did not start the sign-in.');
            return { url: `${p.authorize}?${new URLSearchParams({ client_id: clientId, request_uri: r.request_uri })}`, flow: { ...p, handle, key, verifier } };
        },
        async finish(flow, { code, iss }) {
            if (iss !== flow.issuer) throw plain('The answer came from another sign-in server.');
            const t = await dpop(flow.key, flow.token, { form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: flow.verifier, client_id: clientId } });
            if (t.sub !== flow.did || String(t.token_type).toLowerCase() !== 'dpop' || !String(t.scope || '').split(' ').includes('atproto')) throw plain('Bluesky signed in somebody else, or without the rights it was asked for.');
            return { secret: tokens(t, flow, flow.key), account_id: flow.did, handle: `@${flow.handle}`, name: flow.handle };
        },
        post: (secret0, p) => withFresh(secret0, async (secret) => {
            const x = (nsid) => `${secret.pds}/xrpc/${nsid}`;
            const thumb = p.picture ? (await dpop(secret.key, x('com.atproto.repo.uploadBlob'), { body: p.picture.bytes, type: p.picture.type, token: secret.access })).blob : null;
            const start = Buffer.byteLength(`${p.text}\n`);
            const rkey = tidOf(p.live_at, p.session_id);
            const record = { $type: 'app.bsky.feed.post', text: `${p.text}\n${p.link}`, createdAt: new Date(p.live_at).toISOString(),
                facets: [{ index: { byteStart: start, byteEnd: start + Buffer.byteLength(p.link) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: p.link }] }],
                embed: { $type: 'app.bsky.embed.external', external: { uri: p.link, title: p.title, description: p.text, ...(thumb ? { thumb } : {}) } } };
            try {
                await dpop(secret.key, x('com.atproto.repo.createRecord'), { json: { repo: secret.did, collection: 'app.bsky.feed.post', rkey, record }, token: secret.access });
            } catch (err) {
                // A retry of a post that went out is that post; no answer or a 5xx: it may be up (`sent`).
                if (!(err.status === 400 && /exist/i.test(err.detail || ''))) throw Object.assign(err, { sent: Boolean(err.retry) });
            }
            return { id: rkey, url: `https://bsky.app/profile/${secret.did}/post/${rkey}` };
        }),
        remove: (secret0, id) => withFresh(secret0, async (secret) => {
            await dpop(secret.key, `${secret.pds}/xrpc/com.atproto.repo.deleteRecord`, { json: { repo: secret.did, collection: 'app.bsky.feed.post', rkey: id }, token: secret.access });
            return {};
        }),
        async revoke(secret) {
            if (secret.revoke && secret.refresh) await dpop(secret.key, secret.revoke, { form: { token: secret.refresh, client_id: clientId } }).catch(() => {});
        },
    };
}

module.exports = { createBluesky, tidOf, SCOPE };
