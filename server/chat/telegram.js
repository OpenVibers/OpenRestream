'use strict';
/**
 * Telegram groups (chat places, server/chat/places.js) read back, so a group is in the one chat both ways. Read with the
 * Bot API's getUpdates long polling as the streamer's own bot (the place's token), the only way a bot without a webhook
 * of ours gets its lines.
 *
 * One poller a bot: Telegram answers 409 to a second getUpdates of the same bot, so every place with the same token (two
 * streams, two groups) shares one poller in this process, and the chat relay runs only in the coordinator that holds
 * the lease (server/coordinator.js), so no two of ours ever poll one bot. A 409 that comes anyway is another program
 * polling this bot, or a webhook set on it: said in plain words on the place (its `read`), tried again with the relay's
 * backoff. A poller keeps running while its last answer is out, so a place switched off and on again joins it instead
 * of starting a second one.
 *
 * Only the place's chat (its id, or its @name in any case), messages and channel posts, text or a caption, a reply as
 * reply_to; edits are not asked for. A line's id is "<chat id>:<message id>", as a message id is only unique in its
 * chat. Lines from before the poller started (what Telegram kept while nobody polled) are dropped, not read twice. A bot
 * whose privacy mode is on sees only commands in a group: the place's read says so and what to press in BotFather.
 * A token Telegram no longer takes (401, 404) marks the place "connect again" (refused). Every call goes through
 * server/own-server.js ownRequest (openvibe-shared/egress). The token is never in a log, an error or an event.
 *
 *   createTelegramDriver({ account(target) -> { token, place, sealed } | null, refused(account), request, pollSeconds })
 */
const { ownRequest } = require('../own-server');
const { BOT_TOKEN } = require('./writers');
const { PRIVACY_ON, goneWords } = require('./places');

const BASE = 'https://api.telegram.org';
const KINDS = Object.freeze(['message', 'channel_post']);
const str = (v) => (typeof v === 'string' && v ? v : null);
const WEBHOOK_SET = 'This bot has a webhook set, so Telegram gives its lines to that program and not to OpenVibe. '
    + 'Remove the webhook there, or make a bot for OpenVibe alone with @BotFather and paste its token on the chat place.';
const OTHER_POLLER = 'Another program is reading this bot\'s messages, and Telegram gives them to one program only. '
    + 'Stop that program, or make a bot for OpenVibe alone with @BotFather and paste its token on the chat place.';

/** Is this chat the place's room: its id, or its @name. */
const inRoom = (chat, room) => Boolean(chat) && (String(chat.id) === room
    || (room[0] === '@' && typeof chat.username === 'string' && `@${chat.username}`.toLowerCase() === room.toLowerCase()));

/** A message or channel post as the relay's line; null without text or a caption. */
function lineOf(m) {
    const text = str(m && m.text) || str(m && m.caption);
    if (!text || !m.chat || m.message_id == null) return null;
    const from = m.from || {};
    // A channel's post, or a group's anonymous admin, speaks as the chat.
    const as = m.sender_chat || null;
    const name = as ? str(as.title) : [from.first_name, from.last_name].filter(str).join(' ') || null;
    const reply = m.reply_to_message;
    return {
        id: `${m.chat.id}:${m.message_id}`,
        text,
        writer: { id: as ? String(as.id) : from.id != null ? String(from.id) : null, login: str(as ? as.username : from.username), name,
            color: null, picture: null, owner: false, badges: from.is_bot && !as ? [{ id: 'bot', version: null }] : [] },
        emotes: [],
        reply_to: reply && reply.message_id != null ? `${m.chat.id}:${reply.message_id}` : null,
        born_at: Number(m.date) * 1000 || null,
    };
}

/** What Telegram refused, in plain words; gone: it no longer takes the token. */
function refusal(status, body) {
    const said = String((body && body.description) || '');
    if (status === 401 || status === 404) return Object.assign(new Error(goneWords('telegram')), { gone: true });
    if (status === 409) return new Error(/webhook/i.test(said) ? WEBHOOK_SET : OTHER_POLLER);
    if (status === 429) return new Error('Telegram says we asked too often. We try again in a while.');
    return new Error(`Telegram answered with an error (${status}).`);
}

function createTelegramDriver({ account, refused = async () => {}, request = ownRequest, pollSeconds = 50, clock = { now: () => Date.now() } } = {}) {
    const pollers = new Map(); // bot token -> { subs, note }

    async function call(token, method, body, timeoutMs) {
        let res;
        try {
            res = await request(`${BASE}/bot${token}/${method}`, { method: 'POST', body, timeoutMs, max: 1 << 21 });
        } catch (err) {
            // Only the code: a message could name the address, and the address holds the token.
            throw new Error(`Could not reach Telegram (${err && err.code === 'ETIMEDOUT' ? 'no answer in time' : 'no connection'}).`);
        }
        if (res.status === 200 && res.json && res.json.ok === true) return res.json.result;
        throw refusal(res.status, res.json);
    }

    async function poll(token, p) {
        try {
            const me = await call(token, 'getMe', {}, 10000);
            let offset = 0;
            while (p.subs.size) {
                // The first answers at once: the place is connected only once Telegram gave this poller the bot's updates.
                const wait = p.note === undefined ? 0 : pollSeconds;
                const updates = await call(token, 'getUpdates', { offset, limit: 100, timeout: wait, allowed_updates: KINDS }, (wait + 15) * 1000);
                if (p.note === undefined) {
                    p.note = me && me.can_read_all_group_messages === true ? null : PRIVACY_ON;
                    for (const s of [...p.subs]) s.on.open(p.note);
                }
                for (const u of Array.isArray(updates) ? updates : []) {
                    if (Number.isInteger(u && u.update_id)) offset = Math.max(offset, u.update_id + 1);
                    const m = u && (u.message || u.channel_post);
                    if (!m || Number(m.date) * 1000 < p.since - 2000) continue;
                    const line = lineOf(m);
                    if (line) for (const s of [...p.subs]) if (inRoom(m.chat, s.room)) s.on.line(line);
                }
            }
            if (pollers.get(token) === p) pollers.delete(token);
        } catch (err) {
            if (pollers.get(token) === p) pollers.delete(token);
            const subs = [...p.subs];
            p.subs.clear();
            if (err && err.gone) for (const s of subs) await Promise.resolve(refused(s.account)).catch(() => {});
            for (const s of subs) s.on.closed(err.message);
        }
    }

    function connect(room, on, target = {}) {
        const sub = { room: String(room || ''), on, account: null };
        let done = false;
        (async () => {
            const a = await account(target);
            if (done) return;
            if (!a || !BOT_TOKEN.test(String(a.token || ''))) { done = true; on.closed(goneWords('telegram')); return; }
            sub.account = a;
            let p = pollers.get(a.token);
            if (!p) {
                p = { subs: new Set([sub]), note: undefined, since: clock.now() };
                pollers.set(a.token, p);
                poll(a.token, p);
            } else {
                p.subs.add(sub);
                if (p.note !== undefined) on.open(p.note);
            }
            sub.poller = p;
        })().catch(() => { if (!done) { done = true; on.closed('Could not open the Telegram chat place.'); } });
        return {
            close() {
                done = true;
                if (sub.poller) sub.poller.subs.delete(sub);
            },
        };
    }

    return { platform: 'telegram', connect, pollers: () => pollers.size };
}

module.exports = { createTelegramDriver, lineOf, inRoom, OTHER_POLLER, WEBHOOK_SET };
