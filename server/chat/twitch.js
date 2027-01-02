'use strict';
/**
 * Twitch chat, read anonymously over IRC on a WebSocket (moved from OpenVibe.Live chat-relay-service.js _connectTwitch,
 * 00cd997f): a justinfan login needs no account and asks for no right. Live read only the display name, the login and
 * the broadcaster badge; the tags here also carry the line's id, colour, every badge, the emotes with their places in
 * the text and the line it answers, and twitch.tv/commands brings deletions (CLEARMSG one line, CLEARCHAT one person
 * or the whole chat) and RECONNECT (Twitch restarting a server). Twitch IRC has no pictures: picture stays null.
 * Bits (a PRIVMSG's `bits` tag) are `paid` in bits, never money; USERNOTICE brings subs and resubs (`member_months`) and
 * gift subs (`gift`): a gift of many ("submysterygift") is one line, and Twitch's line for each one who got one of it is
 * left out (server/chat/paid.js).
 */
const WebSocket = require('ws');
const { cheerTier } = require('./paid');

const TWITCH_IRC = 'wss://irc-ws.chat.twitch.tv:443';
const ESCAPES = { s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' };

/** One IRC line: { tags, prefix, command, params, trailing }, null when it is not one. */
function parseIrc(raw) {
    let rest = String(raw);
    const tags = {};
    if (rest.startsWith('@')) {
        const sp = rest.indexOf(' ');
        if (sp < 0) return null;
        for (const kv of rest.slice(1, sp).split(';')) {
            const i = kv.indexOf('=');
            tags[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? '' : kv.slice(i + 1).replace(/\\(.)/g, (_, c) => ESCAPES[c] ?? c);
        }
        rest = rest.slice(sp + 1);
    }
    let prefix = null;
    if (rest.startsWith(':')) {
        const sp = rest.indexOf(' ');
        if (sp < 0) return null;
        prefix = rest.slice(1, sp);
        rest = rest.slice(sp + 1);
    }
    const t = rest.indexOf(' :');
    const params = (t >= 0 ? rest.slice(0, t) : rest).split(' ').filter(Boolean);
    const command = params.shift();
    return command ? { tags, prefix, command, params, trailing: t >= 0 ? rest.slice(t + 2) : null } : null;
}

/** Twitch's emotes tag ("25:0-4,12-16/1902:6-10") with each emote's text; places count code points, as Twitch does. */
function parseEmotes(tag, text) {
    const chars = [...text];
    const out = [];
    for (const part of String(tag || '').split('/')) {
        const [id, places] = part.split(':');
        for (const p of places ? places.split(',') : []) {
            const [start, end] = p.split('-').map(Number);
            if (id && Number.isInteger(start) && Number.isInteger(end) && end >= start) out.push({ id, name: chars.slice(start, end + 1).join(''), start, end });
        }
    }
    return out.sort((a, b) => a.start - b.start);
}

/** A PRIVMSG (or, from noticeOf, a USERNOTICE) as the relay's line. */
function lineOf(m) {
    const login = (m.command === 'USERNOTICE' ? m.tags.login : (m.prefix || '').split('!')[0]) || null;
    let text = m.trailing || '';
    const action = /^\u0001ACTION (.*)\u0001$/.exec(text); // "/me …"
    if (action) text = action[1];
    const badges = String(m.tags.badges || '').split(',').filter(Boolean).map((b) => {
        const [id, version] = b.split('/');
        return { id, version: version || null };
    });
    const bits = Number(m.tags.bits);
    return {
        id: m.tags.id || null,
        text,
        ...(m.command === 'PRIVMSG' && Number.isSafeInteger(bits) && bits >= 1 ? { paid: { kind: 'bits', bits, tier: cheerTier(bits) } } : {}),
        writer: { id: m.tags['user-id'] || null, login, name: m.tags['display-name'] || login, color: m.tags.color || null,
            picture: null, badges, owner: badges.some((b) => b.id === 'broadcaster') },
        emotes: parseEmotes(m.tags.emotes, text),
        reply_to: m.tags['reply-parent-msg-id'] || null,
        born_at: Number(m.tags['tmi-sent-ts']) || null,
    };
}

const GIFTS = new Set(['subgift', 'anonsubgift', 'submysterygift', 'anonsubmysterygift']);
/** Twitch's sub plan "1000" / "2000" / "3000" as tier 1 / 2 / 3 ("Prime" and anything else: none). */
const planTier = (plan) => ({ 1000: 1, 2000: 2, 3000: 3 })[plan];

/**
 * A USERNOTICE as the relay's line: a sub or resub with its months in all, or a gift with how many. Its text is the
 * person's own words, else Twitch's system-msg. Null for every other notice, and for one who got a sub of a gift of many
 * (it carries msg-param-community-gift-id): that gift is its own line already, so it is never counted once a person.
 */
function noticeOf(m) {
    const kind = m.tags['msg-id'];
    const tier = planTier(m.tags['msg-param-sub-plan']);
    let marks;
    if (kind === 'sub' || kind === 'resub') {
        const months = Number(m.tags['msg-param-cumulative-months']);
        marks = { member_months: Number.isInteger(months) && months >= 1 ? Math.min(months, 1200) : 1 };
    } else if (kind === 'submysterygift' || kind === 'anonsubmysterygift') {
        const count = Number(m.tags['msg-param-mass-gift-count']);
        marks = Number.isInteger(count) && count >= 1 ? { gift: { count: Math.min(count, 10000), ...(tier ? { tier } : {}) } } : {};
    } else if (GIFTS.has(kind)) {
        if (m.tags['msg-param-community-gift-id']) return null;
        marks = { gift: { count: 1, ...(tier ? { tier } : {}) } };
    } else return null;
    const line = lineOf({ ...m, trailing: m.trailing || m.tags['system-msg'] || '' });
    return { ...line, ...marks };
}

/**
 * A connection that never answers, or goes quiet, is given up so the relay reconnects: Twitch must have joined the
 * room within answerMs of the connect (a blackholed or slow server hangs the WebSocket handshake forever otherwise), and
 * a joined connection silent for quietMs is asked with a PING and closed when nothing comes back within answerMs
 * (Twitch pings about every five minutes; a half-open TCP connection would otherwise read nothing, forever, as if fine).
 */
function createTwitchDriver({ url = TWITCH_IRC, WebSocketImpl = WebSocket, answerMs = 15000, quietMs = 360000 } = {}) {
    function connect(room, on) {
        const ws = new WebSocketImpl(url);
        let done = false;
        let error = null;
        let joined = false;
        let asked = false;
        let timer = null;
        const giveUp = (why) => { error = error || why; try { ws.terminate(); } catch { /* already gone */ } };
        const watch = () => {
            clearTimeout(timer);
            if (done) return;
            timer = setTimeout(() => {
                if (done) return;
                if (!joined) giveUp('Twitch chat did not answer in time.');
                else if (asked) giveUp('Twitch chat stopped answering.');
                else { asked = true; try { ws.send('PING :openre'); } catch { /* closing */ } watch(); }
            }, joined && !asked ? quietMs : answerMs);
            if (timer.unref) timer.unref();
        };
        const end = (why) => { clearTimeout(timer); if (!done) { done = true; on.closed(why); } };
        watch();
        ws.on('open', () => {
            ws.send(`NICK justinfan${Math.floor(Math.random() * 99999) + 1}`);
            ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
            ws.send(`JOIN #${room}`);
        });
        ws.on('message', (data) => {
            asked = false;
            for (const raw of data.toString().split('\r\n')) {
                const m = raw && parseIrc(raw);
                if (!m) continue;
                if (m.command === 'PING') ws.send(`PONG :${m.trailing || 'tmi.twitch.tv'}`);
                else if (!joined && (m.command === 'JOIN' || m.command === 'ROOMSTATE')) { joined = true; watch(); on.open(); }
                else if (m.command === 'PRIVMSG') on.line(lineOf(m));
                else if (m.command === 'USERNOTICE') { const l = noticeOf(m); if (l) on.line(l); }
                else if (m.command === 'CLEARMSG' && m.tags['target-msg-id']) on.deleted({ ids: [m.tags['target-msg-id']] });
                else if (m.command === 'CLEARCHAT') on.deleted(m.trailing ? { writer_id: m.tags['target-user-id'] || null, writer_login: m.trailing } : { all: true });
                else if (m.command === 'RECONNECT') { error = 'Twitch restarted its chat server.'; ws.close(); }
                else if (m.command === 'NOTICE' && /suspended|banned|not_found/.test(m.tags['msg-id'] || '')) {
                    error = 'Twitch says this channel cannot be read (suspended or not found).';
                    ws.close();
                }
            }
            if (joined) watch();
        });
        ws.on('error', (err) => { error = error || `Could not reach Twitch chat (${err.code || err.message}).`; });
        ws.on('close', () => end(error || 'Twitch chat closed the connection.'));
        return {
            close() {
                done = true;
                clearTimeout(timer);
                try { ws.close(1000); } catch { /* not open yet */ }
            },
        };
    }
    return { platform: 'twitch', connect };
}

module.exports = { createTwitchDriver, parseIrc, parseEmotes, lineOf, noticeOf, TWITCH_IRC };
