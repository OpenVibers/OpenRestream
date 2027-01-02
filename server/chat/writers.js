'use strict';
/**
 * Writing in an outside chat (server/chat/relay-out.js), one writer a platform, as the streamer's connected account:
 *   { max, links, plain (no other place named, no links), names (a name and picture for each line),
 *     limits(account) -> { lines, perMs, why? }, write(target, text, account, as?) -> { id }, remove(target, id, account),
 *     quota?() -> what is left of the day }
 * An account is { token, user_id, login, broadcaster_id, moderator, can_delete }; the token never leaves the call.
 * `lines: 0` with `why`: nothing may be written now (the day's quota is used up); the relay says `why` and keeps nothing.
 * `as` is { name, picture } for one line on a platform with `names`; a gathered line has none (the place's own name).
 *
 * Twitch (Helix Send Chat Message, scope user:write:chat): 20 lines in 30 s, 100 as a moderator of the channel; we keep
 * a quarter free. A line Twitch holds (AutoMod, followers-only …) comes back is_sent false and counts as not written.
 * Deleting a copy needs moderator:manage:chat_messages (can_delete).
 * Kick (public API POST /public/v1/chat, scope chat:write): Kick publishes no chat limit for its API, so the same 15 in
 * 30 s as Twitch. Deleting needs moderation:chat_message:manage.
 * Twitch's own raid (channel:manage:raids): raid(login, account) finds the channel and starts it, Twitch counts down;
 * unraid(account) takes it back.
 * Neither takes a name or picture for each line, and links may be held by a channel's own settings: links off.
 *
 * Discord (a channel webhook the streamer made; account { webhook }): each line with the person's own name and picture.
 * Nobody is pinged (allowed_mentions empty), no link preview (flag SUPPRESS_EMBEDS), Markdown shown as typed so a line
 * cannot hide a link behind other words. Discord allows a webhook about 30 lines a minute in a channel: we write 20.
 * YouTube (Data API liveChatMessages.insert, as the channel's own account; room = its channel id UC…): 200 characters,
 * no names. Every call counts against the day's quota, shared by every stream of this OpenRestream and kept from
 * midnight Pacific time: `youtubeUnits` of it (OPENRE_CHAT_YOUTUBE_UNITS) may go to writing. The fuller the day, the
 * fewer lines in a window, so the relay gathers more into each; at the end it stops until the next day.
 * Telegram (Bot API sendMessage; account { token } of the streamer's own bot, room = the chat id or @channel): a bot
 * has no name for each line, so "alex (Twitch): hello"; silent, no preview. Telegram takes about 20 lines a minute in
 * a group: we write 15.
 * Owncast (the streamer's own server, room = its web address; account { token } is the access token they made in its
 * admin, sealed on the destination like its stream key): POST /api/integrations/chat/send, through the same address check
 * as its reading (server/own-server.js). Owncast answers no id and the line comes back from the token's bot user, so our
 * copy is known by its text from a bot (account.bot_echo). Owncast publishes no chat limit: 15 in 30 s, as Kick.
 * zap.stream (NIP-53 kind 1311, server/chat/zapstream.js createZapStreamWriter; account { nostr, user_id }): signed by the
 * streamer's own Nostr signer through live-post's NIP-46 connection, only with its chat right (OPENRE_LIVE_POST_NOSTR_CHAT).
 * Errors are in plain words for the streamer's "last error"; a token or webhook address is never in one. A sign-in the
 * platform no longer takes (401) is `signInGone`: the relay marks that account "connect again" at once.
 */
const TIMEOUT_MS = 5000;
const { ownRequest } = require('../own-server');
const { ownAddress } = require('./owncast');
const { createZapStreamWriter } = require('./zapstream');
const { createNostr } = require('../live-post/nostr');
const tooFast = (place) => Object.assign(new Error(`${place} says we wrote too fast. We write less for a while.`), { rateLimited: true });

const https = (u) => (typeof u === 'string' && /^https:\/\/[^\s"<>]+$/.test(u) && u.length <= 500 ? u : null);

// ── Discord ─────────────────────────────────────────────────
// Discord's own webhook address and nothing else: it holds the webhook's secret, so it is sent nowhere but there.
const WEBHOOK = /^https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,100}$/;
const SUPPRESS_EMBEDS = 1 << 2;
const HOOK_GONE = 'The Discord webhook no longer works (deleted or reset in Discord). Make a new one and paste it on the chat place.';

/** A name Discord takes for a webhook line: 1 to 80 characters, without @ # : ` or the words Discord and Clyde. */
function discordName(s) {
    const n = String(s || '').replace(/[@#:`]/g, '').replace(/discord|clyde/gi, '').replace(/\s+/g, ' ').trim();
    return /^(everyone|here)?$/i.test(n) ? 'someone' : [...n].slice(0, 80).join('');
}
/** Markdown shown as typed (a link stays a plain link, so no words can hide one); mentions only look like text. */
const shownAsTyped = (text) => String(text).split(/(https:\/\/\S+)/).map((part, i) => (i % 2 ? part : part.replace(/[\\*_~`|>[\]()<#]/g, '\\$&'))).join('');

function createDiscord(call) {
    const hookOf = (a) => {
        const hook = String((a && a.webhook) || '');
        if (!WEBHOOK.test(hook)) throw new Error('That is not a Discord webhook address. Copy it again from the channel\'s Integrations in Discord.');
        return hook;
    };
    const explain = (status, body) => {
        if (status === 401 || status === 404) return Object.assign(new Error(HOOK_GONE), { signInGone: true });
        if (status === 403) return new Error('Discord does not let this webhook write in that channel.');
        if (status === 429) return tooFast('Discord');
        return body && body.code === 50035 ? new Error('Discord did not take the line as it was written.') : null;
    };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    return {
        max: 2000,
        links: true,
        names: true,
        // About 30 a minute for webhooks in one channel (Discord's own, unpublished), and 5 in 2 s: 20 a minute.
        limits: () => ({ lines: 20, perMs: 60_000 }),
        async write(target, text, a, as) {
            const body = { content: shownAsTyped(text), allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS };
            if (as) {
                body.username = discordName(as.name);
                if (https(as.picture)) body.avatar_url = as.picture;
            }
            const j = await call('Discord', `${hookOf(a)}?wait=true`, { method: 'POST', headers, body: JSON.stringify(body) }, explain);
            if (!j || !j.id) throw new Error('Discord did not post the line.');
            return { id: String(j.id) };
        },
        async remove(target, id, a) {
            if (!/^\d{5,25}$/.test(String(id))) return false;
            await call('Discord', `${hookOf(a)}/messages/${id}`, { method: 'DELETE', headers }, explain);
            return true;
        },
    };
}

// ── YouTube ─────────────────────────────────────────────────
// What a call costs of the day's 10,000 units (the Data API's quota table; counted high where it is not sure).
const YT_COST = { insert: 20, find: 1, remove: 50 };
// Kept back for deleting copies: a line taken away on OpenVibe must still be taken away there late in the day.
const YT_KEEP = 5 * YT_COST.remove;
const YT_FIND_AGAIN_MS = 60_000;
const YT_USED_UP = 'YouTube\'s chat allowance for today is used up. Lines go to YouTube again after midnight Pacific time.';
const YT_NO_CHAT = 'YouTube shows no live chat on this channel yet. We look again in a minute.';

/** The quota's day: it starts at midnight Pacific time. */
const pacificDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

function createYouTube({ call, json, base, clock, units }) {
    const day = { key: null, used: 0 };
    const left = () => {
        const key = pacificDay(clock.now());
        if (day.key !== key) Object.assign(day, { key, used: 0 });
        return Math.max(0, units - day.used);
    };
    // Counted before the call: YouTube counts a refused call too.
    const spend = (n) => { left(); day.used += n; };
    const chats = new Map(); // "<destination>:<session>" -> { id | null, at }
    const explain = (status, body) => {
        const reason = String((body && body.error && Array.isArray(body.error.errors) && body.error.errors[0] && body.error.errors[0].reason) || '');
        if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') { left(); day.used = units; return new Error(YT_USED_UP); }
        if (/rateLimitExceeded/i.test(reason) || status === 429) return tooFast('YouTube');
        if (/^liveChat(Ended|NotFound|Disabled)$/.test(reason)) return Object.assign(new Error('The live chat of that YouTube broadcast is closed.'), { chatGone: true });
        return null;
    };

    async function chatOf(target, a, key) {
        const c = chats.get(key);
        const t = clock.now();
        if (c && c.id) return c.id;
        // Not found yet: "not posted, try again after a window" (the relay keeps the lines), and asked once a minute.
        if (c && t - c.at < YT_FIND_AGAIN_MS) throw Object.assign(new Error(YT_NO_CHAT), { rateLimited: true });
        chats.delete(key);
        chats.set(key, { id: null, at: t });
        while (chats.size > 500) chats.delete(chats.keys().next().value);
        spend(YT_COST.find);
        const j = await call('YouTube', `${base}/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=5`, { headers: json(a.token) }, explain);
        // The owner's own channel only: a broadcast of any other channel is never written in as them.
        const b = (Array.isArray(j.items) ? j.items : []).find((x) => x && x.snippet && x.snippet.channelId === target.room && typeof x.snippet.liveChatId === 'string' && x.snippet.liveChatId);
        if (!b) throw Object.assign(new Error(YT_NO_CHAT), { rateLimited: true });
        chats.set(key, { id: b.snippet.liveChatId, at: t });
        return b.snippet.liveChatId;
    }

    return {
        max: 200,
        links: false,
        // The emptier the day, the more lines in a window; near its end one gathered line every two minutes.
        limits() {
            const l = left();
            if (l < YT_KEEP + YT_COST.insert + YT_COST.find) return { lines: 0, perMs: 60_000, why: YT_USED_UP };
            if (l > units / 2) return { lines: 5, perMs: 30_000 };
            if (l > units / 5) return { lines: 2, perMs: 60_000 };
            return { lines: 1, perMs: 120_000 };
        },
        quota: () => ({ units_left: left(), units_a_day: units }),
        async write(target, text, a) {
            if (!/^UC[A-Za-z0-9_-]{8,}$/.test(String(target.room || ''))) throw new Error('The YouTube destination needs its channel id (UC…) to write in its chat.');
            const key = `${target.destination_id}:${target.session_id}`;
            try {
                const liveChatId = await chatOf(target, a, key);
                spend(YT_COST.insert);
                const j = await call('YouTube', `${base}/youtube/v3/liveChatMessages?part=snippet`, {
                    method: 'POST', headers: json(a.token),
                    body: JSON.stringify({ snippet: { liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } } }),
                }, explain);
                if (!j || !j.id) throw new Error('YouTube did not post the line.');
                return { id: String(j.id) };
            } catch (err) {
                // A new broadcast has a new chat: the next line looks for it.
                if (err && err.chatGone) chats.delete(key);
                throw err;
            }
        },
        // The channel's own account may delete any line in its own chat.
        async remove(target, id, a) {
            if (left() < YT_COST.remove) return false;
            spend(YT_COST.remove);
            await call('YouTube', `${base}/youtube/v3/liveChatMessages?id=${encodeURIComponent(id)}`, { method: 'DELETE', headers: json(a.token) }, explain);
            return true;
        },
    };
}

// ── Telegram ────────────────────────────────────────────────
const BOT_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const CHAT = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

function createTelegram(call, base) {
    const explain = (status, body) => {
        const said = String((body && body.description) || '');
        if (status === 429) return tooFast('Telegram');
        if (status === 401 || status === 404) return Object.assign(new Error('Telegram does not know this bot any more. Make a new token with @BotFather and paste it on the chat place.'), { signInGone: true });
        if (status === 403) return new Error('The bot is not in that Telegram chat or may not write there. Add it (in a channel, as an admin).');
        if (status === 400 && /chat not found/i.test(said)) return new Error('Telegram does not know that chat. Check its id or @name on the chat place.');
        if (status === 400 && /message to delete not found|can't be deleted/i.test(said)) return new Error('Telegram no longer lets the bot delete that line.');
        return null;
    };
    const at = (target, a, method) => {
        if (!BOT_TOKEN.test(String((a && a.token) || ''))) throw new Error('That is not a Telegram bot token. Copy it again from @BotFather.');
        if (target && !CHAT.test(String(target.room || ''))) throw new Error('The Telegram chat place needs its chat id or @name to write in its chat.');
        return `${base}/bot${a.token}/${method}`;
    };
    const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    return {
        max: 4096,
        links: true,
        // About 20 a minute in a group (Telegram's own FAQ): 15.
        limits: () => ({ lines: 15, perMs: 60_000 }),
        async write(target, text, a) {
            const j = await call('Telegram', at(target, a, 'sendMessage'), post({ chat_id: target.room, text, disable_notification: true, link_preview_options: { is_disabled: true } }), explain);
            if (!j || j.ok !== true || !j.result || j.result.message_id == null) throw new Error('Telegram did not post the line.');
            return { id: String(j.result.message_id) };
        },
        // Who the bot is, and whether it sees every line of a group (privacy mode off in @BotFather) or only commands.
        async me(a) {
            const j = await call('Telegram', at(null, a, 'getMe'), { headers: { Accept: 'application/json' } }, explain);
            if (!j || j.ok !== true || !j.result) throw new Error('Telegram did not say who the bot is.');
            return { username: String(j.result.username || ''), reads_all: j.result.can_read_all_group_messages === true };
        },
        async remove(target, id, a) {
            if (!/^\d{1,15}$/.test(String(id))) return false;
            await call('Telegram', at(target, a, 'deleteMessage'), post({ chat_id: target.room, message_id: Number(id) }), explain);
            return true;
        },
    };
}

// ── Owncast ─────────────────────────────────────────────────
const OWNCAST_TOKEN = /^[A-Za-z0-9_=+/.-]{10,200}$/;
const OWNCAST_TOKEN_GONE = 'Owncast does not take the access token any more. Make a new one in Owncast\'s admin (Integrations, Access tokens, allowed to send chat messages) and paste it on the destination.';

/** `own`: { lookup, isAllowed, tls } for the tests' fake server; the real address check otherwise. */
function createOwncast(own) {
    return {
        max: 500,
        links: true,
        limits: () => ({ lines: 15, perMs: 30_000 }),
        async write(target, text, a) {
            const room = ownAddress(target.room, own);
            if (!room) throw new Error('This Owncast address is not a public https server, so nothing is written there.');
            if (!OWNCAST_TOKEN.test(String((a && a.token) || ''))) throw Object.assign(new Error(OWNCAST_TOKEN_GONE), { signInGone: true });
            let res;
            try {
                res = await ownRequest(`${room}/api/integrations/chat/send`, { ...own, method: 'POST', headers: { Authorization: `Bearer ${a.token}` }, body: { body: text }, timeoutMs: TIMEOUT_MS, max: 16384 });
            } catch (err) {
                throw new Error(err && err.code === 'EGRESS_DENIED' ? 'This Owncast address is not a public server, so nothing is written there.'
                    : `Could not reach Owncast (${err && err.code === 'ETIMEDOUT' ? 'no answer in time' : 'no connection'}).`);
            }
            if (res.status === 401 || res.status === 403) throw Object.assign(new Error(OWNCAST_TOKEN_GONE), { signInGone: true });
            if (res.status === 429) throw tooFast('Owncast');
            if (res.status !== 200 || !res.json || res.json.success === false) throw new Error(`Owncast did not post the line (it answered ${res.status}).`);
            return { id: null };
        },
        // The integration API cannot hide a line by the id it never gave: a copy stays.
        async remove() { return false; },
    };
}

/** `nostr`: createNostr's options (the tests' fakes); `publishers`: OPENRE_CHAT_ZAPSTREAM_PUBLISHERS. */
function createWriters({ fetchImpl = globalThis.fetch, env = process.env, urls = {}, clock = { now: () => Date.now() }, youtubeUnits = 3000, own = {},
    nostr = {}, publishers = [] } = {}) {
    const base = { twitch: 'https://api.twitch.tv', kick: 'https://api.kick.com', youtube: 'https://www.googleapis.com', telegram: 'https://api.telegram.org', ...urls };

    /** `explain(status, body)` may name a platform's own refusal in plain words first (an Error, or null). */
    async function call(place, url, init, explain = () => null) {
        let res;
        try {
            res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (err) {
            throw new Error(`Could not reach ${place} (${err && err.name === 'TimeoutError' ? 'no answer in time' : 'no connection'}).`);
        }
        if (!res.ok) {
            const mine = explain(res.status, await Promise.resolve().then(() => res.json()).catch(() => null) || {});
            if (mine) throw mine;
        }
        if (res.status === 401) throw Object.assign(new Error(`${place} no longer accepts the sign-in. Connect ${place} again in Go live.`), { signInGone: true });
        if (res.status === 403) throw new Error(`${place} does not let this account write in that chat.`);
        // Refused, so not posted: the relay waits a whole window and then tries the line again.
        if (res.status === 429) throw tooFast(place);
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

    const discord = createDiscord(call);
    const youtube = createYouTube({ call, json, base: base.youtube, clock, units: youtubeUnits });
    const telegram = createTelegram(call, base.telegram);
    const owncast = createOwncast(own);
    const zapStream = createZapStreamWriter({ nostr: createNostr(nostr), publishers, clock, opts: { isAllowed: nostr.isAllowed, tls: nostr.tls } });
    return { twitch, kick, discord, youtube, telegram, owncast, 'zap-stream': zapStream };
}

module.exports = { createWriters, pacificDay, OWNCAST_TOKEN, WEBHOOK, BOT_TOKEN, CHAT };
