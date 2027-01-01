'use strict';
/**
 * Mastodon, on any server (and the servers that speak its API): OpenRe.Stream registers itself once a server
 * (POST /api/v1/apps, kept in live_post_apps), then the person signs in there (OAuth 2 with PKCE) and we may only
 * write their posts and pictures ("profile write:statuses write:media"; an older server without `profile` is asked
 * read:accounts instead, the least it has to say who signed in).
 *
 *   serverOf(text)                       "mastodon.social", "@alex@mastodon.social" or a link → its https origin, or null
 *   authorize(server, { state, challenge })  → the server's sign-in page
 *   finish(server, code, verifier)      → { secret: { access }, account_id, handle, name }
 *   post(secret, server, post)          picture (alt text: the title), words and link, public → { id, url }
 *   edit(secret, server, id, post)      the words at the end, the same picture
 *   remove(secret, server, id)          delete it
 *   revoke(secret, server)              best effort, when the person disconnects
 */
const net = require('net');
const { isInternalName, isPublicAddress } = require('openvibe-shared/egress');

const SCOPES = 'profile write:statuses write:media';
const OLD_SCOPES = 'read:accounts write:statuses write:media';
const plain = (message, more = {}) => Object.assign(new Error(message), { plain: true, ...more });

function serverOf(text) {
    let s = String(text || '').trim().toLowerCase();
    const handle = /^@?[a-z0-9_.-]+@([a-z0-9.-]+)$/.exec(s);
    if (handle) s = handle[1];
    let u;
    try { u = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`); } catch { return null; }
    const host = u.hostname;
    if (u.protocol !== 'https:' || u.port || u.username || !/\./.test(host) || (net.isIP(host) ? !isPublicAddress(host) : isInternalName(host))) return null;
    return u.origin;
}

function createMastodon({ config, apps, fetchImpl }) {
    const redirectUri = `${config.baseUrl}/live-post/mastodon/callback`;
    async function call(server, path, { method = 'GET', token, form, json, body, type } = {}) {
        const host = new URL(server).host;
        let res;
        try {
            res = await fetchImpl(`${server}${path}`, { method, redirect: 'error', headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : json ? { 'Content-Type': 'application/json' } : type ? { 'Content-Type': type } : {}),
                ...(json && json.idempotency ? { 'Idempotency-Key': json.idempotency } : {}) },
            body: form ? new URLSearchParams(form).toString() : json ? JSON.stringify({ ...json, idempotency: undefined }) : body });
        } catch (err) {
            throw err && err.plain ? err : plain(`${host} did not answer.`, { retry: true });
        }
        const j = await res.json().catch(() => ({}));
        if (res.status === 401 || res.status === 403) throw plain(`${host} no longer accepts the sign-in. Connect Mastodon again.`, { signInGone: true, status: res.status });
        if (!res.ok) throw plain(`${host} answered with an error (${res.status}).`, { status: res.status, retry: res.status >= 500 || res.status === 429 });
        return j || {};
    }

    /** This server's app for us, registered the first time somebody of that server connects. */
    async function app(server) {
        const have = await apps.get(server);
        if (have) return have;
        const ask = (scopes) => call(server, '/api/v1/apps', { method: 'POST', form: { client_name: 'OpenRe.Stream', redirect_uris: redirectUri, scopes, website: config.baseUrl } });
        let scopes = SCOPES;
        let r;
        try { r = await ask(SCOPES); } catch (err) {
            if (err.status !== 422 && err.status !== 400) throw err;
            scopes = OLD_SCOPES;
            r = await ask(OLD_SCOPES);
        }
        if (!r.client_id || !r.client_secret) throw plain(`${new URL(server).host} did not answer as a Mastodon server does.`);
        return await apps.put(server, { client_id: String(r.client_id), client_secret: String(r.client_secret), scopes });
    }

    return {
        async authorize(server, { state, challenge }) {
            const a = await app(server);
            const q = new URLSearchParams({ response_type: 'code', client_id: a.client_id, redirect_uri: redirectUri, scope: a.scopes, state, code_challenge: challenge, code_challenge_method: 'S256' });
            return `${server}/oauth/authorize?${q}`;
        },
        async finish(server, code, verifier) {
            const a = await app(server);
            const t = await call(server, '/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code, client_id: a.client_id, client_secret: a.client_secret, redirect_uri: redirectUri, code_verifier: verifier, scope: a.scopes } });
            if (!t.access_token) throw plain(`${new URL(server).host} sent no sign-in.`);
            if (!String(t.scope || a.scopes).split(/\s+/).includes('write:statuses')) throw plain('The sign-in does not allow posting. Start again and allow it.');
            const me = await call(server, '/api/v1/accounts/verify_credentials', { token: t.access_token });
            if (me.id == null) throw plain(`${new URL(server).host} did not say who signed in.`);
            return { secret: { access: String(t.access_token) }, account_id: String(me.id), handle: `@${me.username}@${new URL(server).host}`, name: String(me.display_name || me.username || '') };
        },
        async post(secret, server, p) {
            const media = [];
            if (p.picture) {
                const boundary = `ov${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
                const part = (head, data) => Buffer.concat([Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`), Buffer.from(data), Buffer.from('\r\n')]);
                const body = Buffer.concat([part(`Content-Disposition: form-data; name="file"; filename="live.jpg"\r\nContent-Type: ${p.picture.type}`, p.picture.bytes),
                    part('Content-Disposition: form-data; name="description"', p.title), Buffer.from(`--${boundary}--\r\n`)]);
                const m = await call(server, '/api/v2/media', { method: 'POST', token: secret.access, body, type: `multipart/form-data; boundary=${boundary}` });
                if (m.id) media.push(String(m.id));
            }
            // `sent`: the post may be up though its answer never came (no answer, a 5xx, an answer without the post).
            let s;
            try { s = await call(server, '/api/v1/statuses', { method: 'POST', token: secret.access, json: { status: `${p.text}\n\n${p.link}`, media_ids: media, visibility: 'public', idempotency: `openre-${p.session_id}` } }); } catch (err) {
                throw Object.assign(err, { sent: Boolean(err.retry) });
            }
            if (s.id == null) throw plain(`${new URL(server).host} did not take the post.`, { retry: true, sent: true });
            return { id: String(s.id), url: typeof s.url === 'string' ? s.url : null, media };
        },
        async edit(secret, server, id, p) {
            await call(server, `/api/v1/statuses/${encodeURIComponent(id)}`, { method: 'PUT', token: secret.access, json: { status: `${p.end_text}\n\n${p.link}`, media_ids: p.media || [] } });
        },
        async remove(secret, server, id) {
            try { await call(server, `/api/v1/statuses/${encodeURIComponent(id)}`, { method: 'DELETE', token: secret.access }); } catch (err) {
                if (err.status !== 404) throw err; // gone already
            }
        },
        async revoke(secret, server) {
            const a = await apps.get(server);
            if (a) await call(server, '/oauth/revoke', { method: 'POST', form: { client_id: a.client_id, client_secret: a.client_secret, token: secret.access } }).catch(() => {});
        },
    };
}

module.exports = { createMastodon, serverOf, SCOPES };
