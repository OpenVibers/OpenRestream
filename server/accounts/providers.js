'use strict';
/**
 * Each platform's own sign-in (OAuth 2 authorization code), asking for the least it needs:
 *   chat   write in the person's own chat as them   Twitch user:write:chat      Kick chat:write
 *                                                    YouTube youtube.force-ssl (liveChatMessages.insert)
 *   read   read the person's own YouTube chat with the official liveChat API instead of its public page
 *          (server/chat/youtube.js)                 YouTube youtube.readonly; Twitch and Kick chats are public
 *   video  read the stream key, to restream          Twitch channel:read:stream_key   Kick channel:read streamkey:read
 *                                                    YouTube youtube.readonly (liveStreams.list)
 *   moderate  ban, time out and delete lines in the person's own chat (server/chat/moderation.js), asked for only
 *          when the streamer turns "Ban once" on      Twitch moderator:manage:banned_users moderator:manage:chat_messages
 *                                                    Kick moderation:ban moderation:chat_message:manage
 *   channel  set the title, category and tags of the person's own channel (server/channel/info.js), asked for only
 *          when the streamer turns "One title everywhere" on   Twitch channel:manage:broadcast   Kick channel:write
 *   raid   start Twitch's own raid (server/raid)     Twitch channel:manage:raids      (Kick has none)
 * Kick also needs user:read to say who signed in; Twitch answers that from /oauth2/validate with no right at all.
 * A sign-in asks for what the person asked for now plus what their account could already do, so connecting for
 * chat never takes the stream key away (Live's accounts come over with video only: scripts/accounts-from-live.js).
 * Kick's sign-in needs PKCE; Twitch's takes a client secret; Google's takes both, and asks offline (a renewal) each time.
 * A wider Google right carries the narrower ones (`covers`): Live's YouTube connections hold the whole `youtube` right,
 * which reads and writes chat and reads the key too. YouTube has no ban or title right here yet.
 * Errors are in plain words; a token is never in one.
 */
const crypto = require('crypto');

const TIMEOUT_MS = 10000;
const YT = 'https://www.googleapis.com/auth/youtube';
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
    youtube: {
        name: 'YouTube', pkce: true, always: [],
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', revokeUrl: 'https://oauth2.googleapis.com/revoke',
        extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
        rights: { chat: [`${YT}.force-ssl`], read: [`${YT}.readonly`], video: [`${YT}.readonly`] },
        covers: { [YT]: [`${YT}.force-ssl`, `${YT}.readonly`], [`${YT}.force-ssl`]: [`${YT}.readonly`] },
    },
};
const PURPOSES = ['chat', 'read', 'video', 'moderate', 'channel', 'raid'];

const scopeList = (s) => (Array.isArray(s) ? s : String(s || '').split(/[\s,]+/)).filter(Boolean);
/** What a set of scopes lets us do: ['chat', 'video'] where every scope of that purpose is there (or a wider one). */
const purposesOf = (platform, scopes) => {
    const { rights, covers = {} } = PROVIDERS[platform];
    const have = new Set(scopeList(scopes).flatMap((s) => [s, ...(covers[s] || [])]));
    return PURPOSES.filter((p) => rights[p] && rights[p].every((s) => have.has(s)));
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
            const q = new URLSearchParams({ client_id: client(platform).clientId, redirect_uri: redirectUri(platform), response_type: 'code', scope: scopesFor(platform, purposes).join(' '), state, ...p.extra });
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
            if (platform === 'youtube') {
                // The channel is who: a destination's room is its channel id (UC…).
                const c = await call(platform, 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' } });
                const ch = Array.isArray(c.items) ? c.items[0] : null;
                if (!ch || !/^UC[A-Za-z0-9_-]{8,}$/.test(String(ch.id || ''))) throw plain('This Google account has no YouTube channel yet. Make one on YouTube first.');
                const s = ch.snippet || {};
                return { account_id: String(ch.id), login: String(s.customUrl || '').replace(/^@/, '').toLowerCase() || null, name: String(s.title || 'YouTube') };
            }
            const u = await call(platform, 'https://api.kick.com/public/v1/users', { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' } });
            const me = Array.isArray(u.data) ? u.data[0] : null;
            if (!me || me.user_id == null) throw plain('Kick did not say who signed in.');
            return { account_id: String(me.user_id), login: String(me.name || '').toLowerCase(), name: String(me.name || '') };
        },
        /** Best effort: the platform forgets the sign-in too when a person disconnects. */
        async revoke(platform, access) {
            const f = platform === 'twitch' ? { client_id: client(platform).clientId, token: access } : platform === 'youtube' ? { token: access } : { token: access, token_hint_type: 'access_token' };
            await call(platform, PROVIDERS[platform].revokeUrl, form(f)).catch(() => {});
        },
    };
}

module.exports = { createProviders, PROVIDERS, PURPOSES, purposesOf, scopesFor, scopeList };
