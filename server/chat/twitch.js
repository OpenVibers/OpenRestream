'use strict';
/**
 * Twitch chat, read anonymously over IRC on a WebSocket (moved from OpenVibe.Live chat-relay-service.js _connectTwitch,
 * 00cd997f): a justinfan login needs no account and asks for no right. Live read only the display name, the login and
 * the broadcaster badge; the tags here also carry the line's id, colour, every badge, the emotes with their places in
 * the text and the line it answers, and twitch.tv/commands brings deletions (CLEARMSG one line, CLEARCHAT one person
 * or the whole chat) and RECONNECT (Twitch restarting a server). Twitch IRC has no pictures: picture stays null.
 */
const WebSocket = require('ws');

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

/** A PRIVMSG as the relay's line. */
function lineOf(m) {
    const login = (m.prefix || '').split('!')[0] || null;
    let text = m.trailing || '';
    const action = /^\u0001ACTION (.*)\u0001$/.exec(text); // "/me …"
    if (action) text = action[1];
    const badges = String(m.tags.badges || '').split(',').filter(Boolean).map((b) => {
        const [id, version] = b.split('/');
        return { id, version: version || null };
    });
    return {
        id: m.tags.id || null,
        text,
        writer: { id: m.tags['user-id'] || null, login, name: m.tags['display-name'] || login, color: m.tags.color || null,
            picture: null, badges, owner: badges.some((b) => b.id === 'broadcaster') },
        emotes: parseEmotes(m.tags.emotes, text),
        reply_to: m.tags['reply-parent-msg-id'] || null,
        born_at: Number(m.tags['tmi-sent-ts']) || null,
    };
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

module.exports = { createTwitchDriver, parseIrc, parseEmotes, lineOf, TWITCH_IRC };
