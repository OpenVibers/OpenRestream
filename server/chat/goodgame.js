'use strict';
/**
 * GoodGame chat, read as a guest over GoodGame's own chat protocol v2 (https://github.com/GoodGame/API/blob/master/Chat/protocol2.md,
 * read 2027-01-01; "the protocol is open, anyone may build a client for it"; without the optional auth the client is a
 * guest, and guests are read only). No account, no sign-in, nothing written.
 *
 *   1. The room: the destination's channel_ref is the channel's key (goodgame.ru/<key>). GoodGame's public API v4
 *      (https://goodgame.ru/html/api4docs/, read 2027-01-01) GET /api/4/streams/<key> answers its id, which is its chat's
 *      channel_id (Streams/stream_api.md, 28.06.2014). A channel's id never changes, so it is kept for the process.
 *   2. wss://chat-1.goodgame.ru/chat2/ says "welcome"; we send one "join" for that channel_id and "success_join" is in.
 *      "message" is a line, "remove_message" a line a moderator took away, "error" a server that will not have us.
 * The text comes with its HTML escaped: it is decoded. Smiles are ":name:" in the text (the documented list at
 * goodgame.ru/js/minified/global.json no longer answers): the text keeps the name and the emote its place (code points,
 * as Twitch). Badges are the writer's rights there (protocol2.md "Уровни прав") and premium; the streamer is the owner.
 * GoodGame has no pictures, no replies and no ban that says lines go: those stay null or are not taken. A message is
 * 4 KB at most. No line is logged.
 */
const WebSocket = require('ws');
const { decode } = require('./owncast');

const GG_API = 'https://goodgame.ru/api/4/streams';
const GG_CHAT = 'wss://chat-1.goodgame.ru/chat2/';
const SMILE = /:([A-Za-z0-9_]{1,64}):/g;
const RIGHTS = { 10: 'stream_moder', 20: 'streamer', 30: 'moderator', 40: 'smoderator', 50: 'admin' };
const ROOMS_MAX = 5000;
const idOf = (v) => ((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v) ? String(v) : null);
/** A channel key as GoodGame's page address names it; null for anything else. */
const channelKey = (raw) => (/^[A-Za-z0-9_-]{1,40}$/.test(String(raw || '').trim()) ? String(raw).trim() : null);

/** "Miker, :panic:" → { text: 'Miker, panic', emotes: [{ id: 'panic', name: 'panic', start: 7, end: 11 }] }. */
function parseSmiles(raw) {
    const s = decode(String(raw || ''));
    const emotes = [];
    let text = '';
    let at = 0;
    let last = 0;
    for (const m of s.matchAll(SMILE)) {
        const before = s.slice(last, m.index);
        text += before + m[1];
        at += [...before].length;
        emotes.push({ id: m[1], name: m[1], start: at, end: at + m[1].length - 1 });
        at += m[1].length;
        last = m.index + m[0].length;
    }
    return { text: text + s.slice(last), emotes };
}

/** A "message" as the relay's line; `owner` is the streamer's user id from success_join. */
function lineOf(d, owner = null) {
    const { text, emotes } = parseSmiles(d.text);
    const rights = Number(d.user_rights);
    const badges = [...(RIGHTS[rights] ? [{ id: RIGHTS[rights], version: null }] : []),
        ...(d.premium === 1 || d.premium === true ? [{ id: 'premium', version: null }] : [])];
    const id = idOf(d.user_id);
    const name = typeof d.user_name === 'string' && d.user_name ? d.user_name : null;
    const at = Number(d.timestamp);
    return {
        id: idOf(d.message_id),
        text,
        writer: { id, login: name && name.toLowerCase(), name, color: typeof d.color === 'string' && d.color !== 'none' ? d.color : null,
            picture: null, badges, owner: Boolean(owner && id === owner) },
        emotes,
        reply_to: null,
        born_at: Number.isFinite(at) && at > 0 ? at * 1000 : null,
    };
}

/**
 * A connection that is not in the channel within answerMs, or goes quiet for quietMs and then does not answer a ping
 * within answerMs, is given up so the relay reconnects (its pause grows there).
 */
function createGoodGameDriver({ fetchImpl = globalThis.fetch, WebSocketImpl = WebSocket, api = GG_API, url = GG_CHAT,
    answerMs = 15000, quietMs = 120000 } = {}) {
    const rooms = new Map(); // channel key -> chat channel_id

    async function roomOf(key) {
        if (rooms.has(key)) return rooms.get(key);
        let res;
        let body = null;
        try {
            res = await fetchImpl(`${api}/${encodeURIComponent(key)}`, { redirect: 'error', signal: AbortSignal.timeout(answerMs), headers: { Accept: 'application/json' } });
            body = await res.json().catch(() => null);
        } catch (err) {
            throw new Error(`GoodGame did not tell us this channel's chat (${err && err.name === 'TimeoutError' ? 'no answer in time' : (err && (err.code || err.message)) || 'no answer'}).`);
        }
        if (res.status === 404) throw Object.assign(new Error('GoodGame has no channel by this name.'), { final: true });
        const id = res.ok && body ? idOf(body.id) : null;
        if (!id || !/^\d{1,20}$/.test(id)) throw new Error(res.ok ? 'GoodGame did not name this channel\'s chat.' : `GoodGame did not tell us this channel's chat (it answered ${res.status}).`);
        if (rooms.size >= ROOMS_MAX) rooms.delete(rooms.keys().next().value);
        rooms.set(key, id);
        return id;
    }

    function connect(room, on) {
        let done = false;
        let ws = null;
        let timer = null;
        let joined = false;
        let asked = false;
        let error = null;
        let owner = null;
        const end = (why) => { clearTimeout(timer); if (!done) { done = true; on.closed(why); } };
        const stopped = (why) => { clearTimeout(timer); if (!done) { done = true; (on.ended || on.closed)(why); } };
        const giveUp = (why) => { error = error || why; try { ws.terminate(); } catch { /* already gone */ } };
        const watch = () => {
            clearTimeout(timer);
            if (done) return;
            timer = setTimeout(() => {
                if (done) return;
                if (!joined) giveUp('GoodGame chat did not answer in time.');
                else if (asked) giveUp('GoodGame chat stopped answering.');
                else { asked = true; try { ws.ping(); } catch { /* closing */ } watch(); }
            }, joined && !asked ? quietMs : answerMs);
            if (timer.unref) timer.unref();
        };
        const key = channelKey(room);
        if (!key) {
            setImmediate(() => stopped('This is not a GoodGame channel name, so its chat is not read.'));
            return { close() { done = true; } };
        }
        (async () => {
            const channel = await roomOf(key);
            if (done) return;
            ws = new WebSocketImpl(url, { followRedirects: false, maxPayload: 1 << 16, handshakeTimeout: answerMs });
            watch();
            ws.on('message', (raw) => {
                let m = null;
                try { m = JSON.parse(raw.toString()); } catch { /* not a message */ }
                const d = m && m.data && typeof m.data === 'object' ? m.data : null;
                if (!d || typeof m.type !== 'string') return;
                asked = false;
                if (m.type === 'welcome') { try { ws.send(JSON.stringify({ type: 'join', data: { channel_id: channel, hidden: false, mobile: false, reload: false } })); } catch { /* closing */ } }
                else if (idOf(d.channel_id) !== channel) return;
                else if (m.type === 'success_join' && !joined) { joined = true; owner = idOf(d.channel_streamer && d.channel_streamer.id); on.open(); }
                else if (m.type === 'message' && joined) on.line(lineOf(d, owner));
                else if (m.type === 'remove_message' && idOf(d.message_id)) on.deleted({ ids: [idOf(d.message_id)] });
                else if (m.type === 'error' && !joined) { error = `GoodGame chat did not let us in${typeof d.errorMsg === 'string' && d.errorMsg ? ` (${d.errorMsg.slice(0, 200)})` : ''}.`; ws.close(); }
                if (joined) watch();
            });
            ws.on('pong', () => { asked = false; if (joined) watch(); });
            ws.on('error', (err) => { error = error || `Could not reach GoodGame chat (${(err && (err.code || err.message)) || 'no answer'}).`; });
            ws.on('close', () => end(error || 'GoodGame chat closed the connection.'));
        })().catch((err) => (err && err.final ? stopped(err.message) : end(err && err.message)));
        return {
            close() {
                done = true;
                clearTimeout(timer);
                try { if (ws) ws.close(1000); } catch { /* not open yet */ }
            },
        };
    }
    return { platform: 'goodgame', connect };
}

module.exports = { createGoodGameDriver, parseSmiles, lineOf, channelKey, GG_CHAT };
