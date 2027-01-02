'use strict';
/**
 * Kick chat, read anonymously over Pusher (moved from OpenVibe.Live chat-relay-service.js _connectKick, 00cd997f). One
 * reader for the relay and for its echoes: a line we wrote (server/chat/writers.js) comes back here with the id Kick gave
 * it and our account's id and slug, so relay-out knows it.
 *
 *   1. The chatroom: kick.com/api/v2/channels/<slug> names the chat room and the channel. Kick's API is often behind a
 *      Cloudflare wall from servers, and the room of a channel never changes, so what was found once is kept and used
 *      when the lookup fails.
 *   2. The Pusher key: Kick changes it now and then ("App key … not in this cluster", 4001), so it is asked of
 *      web.kick.com as Kick's own web client does, kept six hours, and forgotten on a 4001. The last key seen working
 *      is the fallback when that request fails.
 *   3. chatrooms.<room>.v2 brings the lines, deletions, bans and clears; channel.<id> brings viewer counts, which go
 *      to the relay's status (on.viewers).
 * Kick's lines carry emotes as "[emote:37226:KEKW]": the text keeps the name and the emote its place (code points,
 * as Twitch). Kick sends no pictures in chat: picture stays null. A connection that does not reach the room within
 * answerMs, or goes silent past Pusher's activity timeout plus answerMs, is given up so the relay reconnects.
 * Gifted subs (GiftedSubscriptionsEvent) are one line of the gifter with `gift.count`, never the names of those who got
 * them; a subscription (SubscriptionEvent) is a line with `member_months`. Neither has an id, so theirs is a hash of the
 * event's body, as Rumble's lines are told apart (server/chat/rumble.js). Kick gives no amount and no tier for them.
 */
const crypto = require('crypto');
const WebSocket = require('ws');

const KICK_PUSHER_FALLBACK = Object.freeze({ key: '34bf7a0ff419a2a775b9', cluster: 'us2' });
const KEY_TTL_MS = 6 * 3600 * 1000;
const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const EMOTE = /\[emote:(\d+):([^\]\s]{1,100})\]/g;
const ROOMS_MAX = 5000;

const pusherUrl = ({ key, cluster }) => `wss://ws-${cluster}.pusher.com/app/${key}?protocol=7&client=js&version=8.4.0-rc2&flash=false`;
const parse = (s) => { try { return typeof s === 'string' ? JSON.parse(s) : s; } catch { return null; } };
const idOf = (v) => (typeof v === 'number' || (typeof v === 'string' && v) ? String(v) : null);

/** "[emote:1:KEKW] hi" → { text: 'KEKW hi', emotes: [{ id: '1', name: 'KEKW', start: 0, end: 3 }] }. */
function parseEmotes(content) {
    const out = [];
    let text = '';
    let at = 0;
    let last = 0;
    for (const m of String(content).matchAll(EMOTE)) {
        const before = String(content).slice(last, m.index);
        text += before;
        at += [...before].length;
        const len = [...m[2]].length;
        out.push({ id: m[1], name: m[2], start: at, end: at + len - 1 });
        text += m[2];
        at += len;
        last = m.index + m[0].length;
    }
    return { text: text + String(content).slice(last), emotes: out };
}

/** A ChatMessageEvent as the relay's line. */
function lineOf(p, room) {
    const s = (p && p.sender) || {};
    const identity = s.identity || {};
    const badges = (Array.isArray(identity.badges) ? identity.badges : []).filter((b) => b && typeof b.type === 'string')
        .map((b) => ({ id: b.type, version: Number.isInteger(b.count) ? String(b.count) : null }));
    const login = typeof s.slug === 'string' ? s.slug.toLowerCase() : null;
    const { text, emotes } = parseEmotes(typeof p.content === 'string' ? p.content : '');
    const orig = p.metadata && p.metadata.original_message;
    return {
        id: idOf(p.id),
        text,
        writer: { id: idOf(s.id), login, name: typeof s.username === 'string' ? s.username : login, color: identity.color || null,
            picture: null, badges, owner: badges.some((b) => b.id === 'broadcaster') || (login !== null && login === String(room).toLowerCase()) },
        emotes,
        reply_to: (p.type === 'reply' && orig && idOf(orig.id)) || null,
        born_at: Date.parse(p.created_at) || null,
    };
}

/** A GiftedSubscriptionsEvent or SubscriptionEvent as the relay's line, or null when it gifts nothing or names nobody. */
function subLineOf(event, p, raw) {
    const gift = event === 'App\\Events\\GiftedSubscriptionsEvent';
    const name = typeof (gift ? p.gifter_username : p.username) === 'string' ? (gift ? p.gifter_username : p.username).trim() : '';
    const count = gift && Array.isArray(p.gifted_usernames) ? p.gifted_usernames.length : 0;
    const months = Number(p.months);
    const m = Number.isInteger(months) && months >= 1 ? Math.min(months, 1200) : 1;
    // A gift without a gifter's name (given anonymously) still goes out, as "Someone"; a sub without a name does not.
    if (gift ? !count : !name) return null;
    const born = Date.parse(p.created_at);
    return {
        id: `s${crypto.createHash('sha256').update(String(raw)).digest('base64url').slice(0, 23)}`,
        text: gift ? `${name || 'Someone'} gifted ${count} sub${count === 1 ? '' : 's'}` : `${name} subscribed${m > 1 ? ` for ${m} months` : ''}`,
        writer: { id: null, login: name ? name.toLowerCase() : null, name: name || null, color: null, picture: null, badges: [], owner: false },
        emotes: [],
        reply_to: null,
        born_at: Number.isFinite(born) ? born : null,
        ...(gift ? { gift: { count: Math.min(count, 10000) } } : { member_months: m }),
    };
}

const viewerCount = (p) => {
    const n = Number(p && (p.viewer_count ?? p.viewers ?? (p.livestream && p.livestream.viewer_count)));
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
};

function createKickDriver({ fetchImpl = globalThis.fetch, WebSocketImpl = WebSocket, urls = {}, wsUrl = pusherUrl,
    clock = { now: () => Date.now() }, answerMs = 15000, log = console } = {}) {
    const base = { site: 'https://kick.com', web: 'https://web.kick.com', ...urls };
    const rooms = new Map(); // slug -> { chatroomId, channelId }, kept for the process: a channel's room never changes
    let pusher = null; // { key, cluster, at }

    async function get(url, init = {}) {
        const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10000), ...init,
            headers: { Accept: 'application/json', 'User-Agent': BROWSER, ...init.headers } });
        return { res, body: await res.json().catch(() => null) };
    }

    async function roomOf(slug) {
        try {
            const { res, body } = await get(`${base.site}/api/v2/channels/${encodeURIComponent(slug)}`);
            const chatroomId = body && body.chatroom && idOf(body.chatroom.id);
            if (!res.ok || !chatroomId) throw new Error(res.ok ? 'no chat room in its answer' : `it answered ${res.status}`);
            const info = { chatroomId, channelId: idOf(body.id) };
            if (rooms.size >= ROOMS_MAX && !rooms.has(slug)) rooms.delete(rooms.keys().next().value);
            rooms.set(slug, info);
            return info;
        } catch (err) {
            if (rooms.has(slug)) return rooms.get(slug);
            throw new Error(`Kick did not tell us the chat room of this channel (${err && err.name === 'TimeoutError' ? 'no answer in time' : err.message}).`);
        }
    }

    async function keyFor(channelId) {
        const t = clock.now();
        if (pusher && t - pusher.at < KEY_TTL_MS) return pusher;
        const url = channelId ? `${base.web}/api/v1/realtime/channels/${encodeURIComponent(channelId)}/chat/connection` : `${base.web}/api/v1/realtime/connection`;
        try {
            const { res, body } = await get(url, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'x-app-platform': 'web' },
                body: JSON.stringify({ client: { id: crypto.randomUUID(), type: 'web' }, capabilities: { accepted_providers: [{ provider: 'pusher' }] } }),
            });
            const list = res.ok && body && body.data && Array.isArray(body.data.connections) ? body.data.connections : [];
            const c = (list.find((x) => x && x.provider === 'pusher') || {}).credentials;
            if (c && /^[a-f0-9]{16,40}$/.test(String(c.app_key)) && /^[a-z0-9-]{2,20}$/.test(String(c.cluster))) {
                pusher = { key: c.app_key, cluster: c.cluster, at: t };
                return pusher;
            }
            log.warn(`[chat] kick: the realtime connection answered ${res.status} without a Pusher key; the last known key is used`);
        } catch (err) {
            log.warn(`[chat] kick: could not ask for the Pusher key (${err && err.message}); the last known key is used`);
        }
        return { key: (pusher || KICK_PUSHER_FALLBACK).key, cluster: (pusher || KICK_PUSHER_FALLBACK).cluster, at: t };
    }

    function connect(room, on) {
        const slug = String(room).toLowerCase();
        let done = false;
        let ws = null;
        let timer = null;
        let error = null;
        const end = (why) => { clearTimeout(timer); if (!done) { done = true; on.viewers && on.viewers(null); on.closed(why); } };
        const giveUp = (why) => { error = error || why; try { ws.terminate(); } catch { /* already gone */ } };
        // Given up unless something arrives within ms.
        const watch = (ms, why) => {
            clearTimeout(timer);
            timer = setTimeout(() => { if (!done) giveUp(why); }, ms);
            if (timer.unref) timer.unref();
        };

        (async () => {
            const info = await roomOf(slug);
            const key = await keyFor(info.channelId);
            if (done) return;
            ws = new WebSocketImpl(wsUrl(key));
            const chatChannel = `chatrooms.${info.chatroomId}.v2`;
            let joined = false;
            let quietMs = 120000;
            const send = (event, data = {}) => { try { ws.send(JSON.stringify({ event, data })); } catch { /* closing */ } };
            watch(answerMs, 'Kick chat did not answer in time.');
            ws.on('message', (raw) => {
                const msg = parse(raw.toString());
                if (!msg || typeof msg.event !== 'string') return;
                const p = parse(msg.data) || {};
                if (msg.event === 'pusher:connection_established') {
                    if (Number(p.activity_timeout) > 0) quietMs = Number(p.activity_timeout) * 1000;
                    send('pusher:subscribe', { channel: chatChannel });
                    if (info.channelId) send('pusher:subscribe', { channel: `channel.${info.channelId}` });
                } else if (msg.event === 'pusher_internal:subscription_succeeded' && msg.channel === chatChannel && !joined) {
                    joined = true;
                    on.open();
                } else if (msg.event === 'pusher:ping') {
                    send('pusher:pong');
                } else if (msg.event === 'pusher:error') {
                    // 4001: this key is not in this cluster any more; ask for it again before the reconnect.
                    if (p.code === 4001) pusher = null;
                    error = `Kick chat refused the connection (${Number(p.code) || 'no code'}).`;
                    if (p.code >= 4000 && p.code < 4300) ws.close();
                } else if (msg.event === 'App\\Events\\ChatMessageEvent') {
                    on.line(lineOf(p, slug));
                } else if (msg.event === 'App\\Events\\GiftedSubscriptionsEvent' || msg.event === 'App\\Events\\SubscriptionEvent') {
                    const l = msg.channel === chatChannel && subLineOf(msg.event, p, typeof msg.data === 'string' ? msg.data : JSON.stringify(msg.data));
                    if (l) on.line(l);
                } else if (msg.event === 'App\\Events\\MessageDeletedEvent') {
                    const id = idOf(p.message && p.message.id);
                    if (id) on.deleted({ ids: [id] });
                } else if (msg.event === 'App\\Events\\UserBannedEvent') {
                    const u = p.user || {};
                    if (idOf(u.id) || u.slug) on.deleted({ writer_id: idOf(u.id), writer_login: typeof u.slug === 'string' ? u.slug.toLowerCase() : null });
                } else if (msg.event === 'App\\Events\\ChatroomClearEvent') {
                    on.deleted({ all: true });
                } else if (msg.event === 'App\\Events\\StopStreamBroadcast') {
                    if (on.viewers) on.viewers({ count: 0, live: false });
                } else if (msg.channel === `channel.${info.channelId}` && !msg.event.startsWith('pusher')) {
                    // StreamerIsLive, LivestreamUpdated and whatever else Kick sends there with a count.
                    const count = viewerCount(p);
                    if (count !== null && on.viewers) on.viewers({ count, live: true });
                }
                // Pusher's own rule: quiet for activity_timeout, the client pings; no answer in time and it is gone.
                if (joined) {
                    clearTimeout(timer);
                    timer = setTimeout(() => { if (done) return; send('pusher:ping'); watch(answerMs, 'Kick chat stopped answering.'); }, quietMs);
                    if (timer.unref) timer.unref();
                }
            });
            ws.on('error', (err) => { error = error || `Could not reach Kick chat (${err.code || err.message}).`; });
            ws.on('close', () => end(error || 'Kick chat closed the connection.'));
        })().catch((err) => end(err && err.message));

        return {
            close() {
                done = true;
                clearTimeout(timer);
                try { if (ws) ws.close(1000); } catch { /* not open yet */ }
            },
        };
    }
    return { platform: 'kick', connect };
}

module.exports = { createKickDriver, parseEmotes, lineOf, subLineOf, KICK_PUSHER_FALLBACK };
