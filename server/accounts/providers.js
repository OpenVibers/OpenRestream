'use strict';
/**
 * Each platform's own sign-in (OAuth 2 authorization code), asking for the least it needs:
 *   chat   write in the person's own chat as them   Twitch user:write:chat      Kick chat:write
 *   video  read the stream key, to restream          Twitch channel:read:stream_key   Kick channel:read streamkey:read
 *   moderate  ban, time out and delete lines in the person's own chat (server/chat/moderation.js), asked for only
 *          when the streamer turns "Ban once" on      Twitch moderator:manage:banned_users moderator:manage:chat_messages
 *                                                    Kick moderation:ban moderation:chat_message:manage
 *   channel  set the title, category and tags of the person's own channel (server/channel/info.js), asked for only
 *          when the streamer turns "One title everywhere" on   Twitch channel:manage:broadcast   Kick channel:write
 *   raid   start Twitch's own raid (server/raid)     Twitch channel:manage:raids      (Kick has none)
 * Kick also needs user:read to say who signed in; Twitch answers that from /oauth2/validate with no right at all.
 * A sign-in asks for what the person asked for now plus what their account could already do, so connecting for
 * chat never takes the stream key away (Live's accounts come over with video only: scripts/accounts-from-live.js).
 * Kick's sign-in needs PKCE; Twitch's takes a client secret. Errors are in plain words; a token is never in one.
 */
const crypto = require('crypto');

const TIMEOUT_MS = 10000;
/** An error whose message a person may read (server/accounts/routes.js shows it). */
const plain = (message, more = {}) => Object.assign(new Error(message), { plain: true, ...more });
const PROVIDERS = {
    twitch: {
        name: 'Twitch', pkce: false, always: [],
        authorizeUrl: 'https://id.twitch.tv/oauth2/authorize', tokenUrl: 'https://id.twitch.tv/oauth2/token', revokeUrl: 'https://id.twitch.tv/oauth2/revoke',
        rights: { chat: ['user:write:chat'], video: ['channel:read:stream_key'], moderate: ['moderator:manage:banned_users', 'moderator:manage:chat_messages'], channel: ['channel:manage:broadcast'], raid: ['channel:manage:raids'] },
    },
    kick: {
        name: 'Kick', pkce: true, always: ['user:read'],
        authorizeUrl: 'https://id.kick.com/oauth/authorize', tokenUrl: 'https://id.kick.com/oauth/token', revokeUrl: 'https://id.kick.com/oauth/revoke',
        rights: { chat: ['chat:write'], video: ['channel:read', 'streamkey:read'], moderate: ['moderation:ban', 'moderation:chat_message:manage'], channel: ['channel:write'] },
    },
};
const PURPOSES = ['chat', 'video', 'moderate', 'channel', 'raid'];

const scopeList = (s) => (Array.isArray(s) ? s : String(s || '').split(/[\s,]+/)).filter(Boolean);
/** What a set of scopes lets us do: ['chat', 'video'] where every scope of that purpose is there. */
const purposesOf = (platform, scopes) => {
    const have = new Set(scopeList(scopes));
    return PURPOSES.filter((p) => PROVIDERS[platform].rights[p] && PROVIDERS[platform].rights[p].every((s) => have.has(s)));
};
const scopesFor = (platform, purposes) => [...new Set([...PROVIDERS[platform].always, ...purposes.flatMap((p) => PROVIDERS[platform].rights[p] || [])])];

function createProviders({ config, fetchImpl = globalThis.fetch }) {
    const client = (platform) => config.accounts[platform] || {};
    const configured = (platform) => Boolean(PROVIDERS[platform] && client(platform).clientId && client(platform).clientSecret);
    const redirectUri = (platform) => `${config.baseUrl}/accounts/${platform}/callback`;

    async function call(platform, url, init) {
        const name = PROVIDERS[platform].name;
        let res;
        try {
            res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (err) {
            throw plain(`Could not reach ${name} (${err && err.name === 'TimeoutError' ? 'no answer in time' : 'no connection'}).`);
        }
        const body = await res.json().catch(() => ({}));
        // 400/401 from a token endpoint: the code or the renewal is not good any more (invalid_grant); never retried.
        if (res.status === 400 || res.status === 401) throw plain(`${name} did not accept the sign-in.`, { takenBack: true });
        if (!res.ok) throw plain(`${name} answered with an error (${res.status}).`);
        return body || {};
    }
    const form = (fields) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(fields).toString() });
    const tokens = (platform, t) => {
        const secs = Number(t.expires_in);
        if (!t.access_token) throw plain(`${PROVIDERS[platform].name} sent no sign-in.`);
        return { access: String(t.access_token), refresh: t.refresh_token ? String(t.refresh_token) : null, scopes: scopeList(t.scope), expiresIn: Number.isFinite(secs) && secs > 0 ? secs * 1000 : null };
    };

    return {
        configured,
        /** The platform's sign-in page: { url, verifier } (verifier only where PKCE is used). */
        authorize(platform, { state, purposes }) {
            const p = PROVIDERS[platform];
            const q = new URLSearchParams({ client_id: client(platform).clientId, redirect_uri: redirectUri(platform), response_type: 'code', scope: scopesFor(platform, purposes).join(' '), state });
            let verifier = null;
            if (p.pkce) {
                verifier = crypto.randomBytes(48).toString('base64url');
                q.set('code_challenge', crypto.createHash('sha256').update(verifier).digest('base64url'));
                q.set('code_challenge_method', 'S256');
            }
            return { url: `${p.authorizeUrl}?${q}`, verifier };
        },
        async exchange(platform, code, verifier) {
            const { clientId, clientSecret } = client(platform);
            const f = { grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri(platform) };
            if (verifier) f.code_verifier = verifier;
            return tokens(platform, await call(platform, PROVIDERS[platform].tokenUrl, form(f)));
        },
        async renew(platform, refresh) {
            const { clientId, clientSecret } = client(platform);
            return tokens(platform, await call(platform, PROVIDERS[platform].tokenUrl, form({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId, client_secret: clientSecret })));
        },
        /** Who signed in: { account_id, login, name }. */
        async identity(platform, access) {
            if (platform === 'twitch') {
                const v = await call(platform, 'https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${access}`, Accept: 'application/json' } });
                if (!v.user_id) throw plain('Twitch did not say who signed in.');
                return { account_id: String(v.user_id), login: String(v.login || '').toLowerCase(), name: String(v.login || '') };
            }
            const u = await call(platform, 'https://api.kick.com/public/v1/users', { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' } });
            const me = Array.isArray(u.data) ? u.data[0] : null;
            if (!me || me.user_id == null) throw plain('Kick did not say who signed in.');
            return { account_id: String(me.user_id), login: String(me.name || '').toLowerCase(), name: String(me.name || '') };
        },
        /** Best effort: the platform forgets the sign-in too when a person disconnects. */
        async revoke(platform, access) {
            const f = platform === 'twitch' ? { client_id: client(platform).clientId, token: access } : { token: access, token_hint_type: 'access_token' };
            await call(platform, PROVIDERS[platform].revokeUrl, form(f)).catch(() => {});
        },
    };
}

module.exports = { createProviders, PROVIDERS, PURPOSES, purposesOf, scopesFor, scopeList };
