'use strict';
/**
 * Writing in an outside chat (server/chat/relay-out.js), one writer a platform, as the streamer's connected account:
 *   { max, links, plain (no other place named, no links), limits(account) -> { lines, perMs }, write(target, text, account) -> { id }, remove(target, id, account) }
 * An account is { token, user_id, login, broadcaster_id, moderator, can_delete }; the token never leaves the call.
 *
 * Twitch (Helix Send Chat Message, scope user:write:chat): 20 lines in 30 s, 100 as a moderator of the channel; we keep
 * a quarter free. A line Twitch holds (AutoMod, followers-only …) comes back is_sent false and counts as not written.
 * Deleting a copy needs moderator:manage:chat_messages (can_delete).
 * Kick (public API POST /public/v1/chat, scope chat:write): Kick publishes no chat limit for its API, so the same 15 in
 * 30 s as Twitch. Deleting needs moderation:chat_message:manage.
 * Twitch's own raid (channel:manage:raids): raid(login, account) finds the channel and starts it, Twitch counts down;
 * unraid(account) takes it back.
 * Neither takes a name or picture for each line, and links may be held by a channel's own settings: links off.
 * Errors are in plain words for the streamer's "last error".
 */
const TIMEOUT_MS = 5000;

function createWriters({ fetchImpl = globalThis.fetch, env = process.env, urls = {} } = {}) {
    const base = { twitch: 'https://api.twitch.tv', kick: 'https://api.kick.com', ...urls };

    async function call(place, url, init) {
        let res;
        try {
            res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (err) {
            throw new Error(`Could not reach ${place} (${err && err.name === 'TimeoutError' ? 'no answer in time' : 'no connection'}).`);
        }
        if (res.status === 401) throw new Error(`${place} no longer accepts the sign-in. Connect ${place} again in Go live.`);
        if (res.status === 403) throw new Error(`${place} does not let this account write in that chat.`);
        // Refused, so not posted: the relay waits a whole window and then tries the line again.
        if (res.status === 429) throw Object.assign(new Error(`${place} says we wrote too fast. We write less for a while.`), { rateLimited: true });
        if (!res.ok) throw new Error(`${place} answered with an error (${res.status}).`);
        return res.status === 204 ? {} : res.json().catch(() => ({}));
    }
    const json = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', ...extra });

    const twitch = {
        max: 500,
        links: false,
        plain: true,
        limits: (a) => ({ lines: a.moderator ? 75 : 15, perMs: 30_000 }),
        async write(target, text, a) {
            const j = await call('Twitch', `${base.twitch}/helix/chat/messages`, {
                method: 'POST', headers: json(a.token, { 'Client-Id': a.client_id || env.TWITCH_CLIENT_ID || '' }),
                body: JSON.stringify({ broadcaster_id: a.broadcaster_id, sender_id: a.user_id, message: text }),
            });
            const m = j && Array.isArray(j.data) ? j.data[0] : null;
            if (!m || m.is_sent !== true) {
                const why = m && m.drop_reason && typeof m.drop_reason.message === 'string' ? m.drop_reason.message.slice(0, 200) : 'no reason given';
                throw new Error(`Twitch did not post the line (${why}).`);
            }
            return { id: m.message_id };
        },
        async remove(target, id, a) {
            if (!a.can_delete) return false;
            const qs = new URLSearchParams({ broadcaster_id: a.broadcaster_id, moderator_id: a.user_id, message_id: id });
            await call('Twitch', `${base.twitch}/helix/moderation/chat?${qs}`, { method: 'DELETE', headers: json(a.token, { 'Client-Id': a.client_id || env.TWITCH_CLIENT_ID || '' }) });
            return true;
        },
        async raid(login, a) {
            const headers = json(a.token, { 'Client-Id': a.client_id || env.TWITCH_CLIENT_ID || '' });
            const u = await call('Twitch', `${base.twitch}/helix/users?${new URLSearchParams({ login })}`, { headers });
            const to = u && Array.isArray(u.data) ? u.data[0] : null;
            if (!to || !to.id) throw new Error(`Twitch has no channel called ${login}.`);
            await call('Twitch', `${base.twitch}/helix/raids?${new URLSearchParams({ from_broadcaster_id: a.broadcaster_id, to_broadcaster_id: String(to.id) })}`, { method: 'POST', headers });
            return { to_id: String(to.id) };
        },
        async unraid(a) {
            await call('Twitch', `${base.twitch}/helix/raids?${new URLSearchParams({ broadcaster_id: a.broadcaster_id })}`, { method: 'DELETE', headers: json(a.token, { 'Client-Id': a.client_id || env.TWITCH_CLIENT_ID || '' }) });
        },
    };

    const kick = {
        max: 500,
        links: false,
        limits: () => ({ lines: 15, perMs: 30_000 }),
        async write(target, text, a) {
            const j = await call('Kick', `${base.kick}/public/v1/chat`, {
                method: 'POST', headers: json(a.token),
                body: JSON.stringify({ broadcaster_user_id: Number(a.broadcaster_id), content: text, type: 'user' }),
            });
            const m = j && j.data;
            if (!m || m.is_sent !== true) throw new Error('Kick did not post the line.');
            return { id: m.message_id };
        },
        async remove(target, id, a) {
            if (!a.can_delete) return false;
            await call('Kick', `${base.kick}/public/v1/chat/${encodeURIComponent(id)}`, { method: 'DELETE', headers: json(a.token) });
            return true;
        },
    };

    return { twitch, kick };
}

module.exports = { createWriters };
