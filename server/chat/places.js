'use strict';
/**
 * Chat places (migrations/0025): a Discord channel or a Telegram group that a stream's one chat also writes in, beside
 * its destinations (server/chat/relay-out.js), at most MAX_A_STREAM a stream. A place is
 *   { id, stream_id, platform: 'discord' | 'telegram', name, on, room, has_secret, hint, state: ready | connect_again,
 *     writes (the one chat writes there: placeWrites), message }
 * Discord: the secret is the channel's webhook address (writers.js WEBHOOK), and there is no room. Telegram: the secret is
 * the streamer's own bot token (BotFather), room the chat id or @name. The secret is sealed like a destination's stream
 * key (the same box, the same key rotation) and never leaves this file but to a writer: answers carry `has_secret` and
 * the last 4 characters at most; no error or log holds it. A place the platform no longer takes the secret of (401, a
 * deleted webhook) says "connect again" until a new secret is pasted.
 *
 *   createChatPlaces({ db, box, clock })     the store: list(stream), get(id), add(stream, input), change(id, input),
 *                                            remove(id), targets() (each place switched on of a live session, as
 *                                            relay-out targets, with secret_tag: a new secret restarts its reader), accountOf(id, { evenGone }) (what the writer writes
 *                                            with), gone(id, yes, sealed) (for that secret only)
 *   egressFetch(request)                     a fetch over server/own-server.js ownRequest (openvibe-shared/egress), the
 *                                            only way writers.js reaches Discord and Telegram
 *   testPlace(place, account, writers)       one line "OpenVibe is connected to this chat." and what the platform said
 */
const { StoreError, cleanText } = require('../store/definitions');
const { hintOf } = require('../secrets');
const { newId, isId } = require('../ids');
const { ownRequest } = require('../own-server');
const { WEBHOOK, BOT_TOKEN, CHAT } = require('./writers');
const catalogue = require('../catalogue');
const crypto = require('crypto');

const MAX_A_STREAM = 5;
const PLATFORMS = Object.freeze(['discord', 'telegram']);
const NAMES = { discord: 'Discord', telegram: 'Telegram' };
const HELLO = 'OpenVibe is connected to this chat.';
const SECRET_SAYS = {
    discord: 'secret is the webhook address from the channel\'s settings in Discord (Integrations, Webhooks, Copy Webhook URL)',
    telegram: 'secret is the bot token @BotFather gave you (digits, a colon, then letters)',
};
const PRIVACY_ON = 'The bot\'s privacy mode is on, so in a group it sees only commands, not what people write. In Telegram, open '
    + '@BotFather, send /mybots, pick the bot, press Bot Settings, then Group Privacy, then Turn off. Then remove the bot from the group and add it again.';

/**
 * Whether the one chat writes in a place of this platform: as the catalogue says where it lists the platform (Telegram,
 * read back by server/chat/telegram.js); Discord is no place to stream to, so the catalogue does not list it, and its places write.
 */
const placeWrites = (platform) => !catalogue.entry(platform) || catalogue.can(platform, 'chat_write');
const NOT_YET = 'OpenVibe does not write in Telegram chats yet: the place is kept, and its test works now.';

/** A short name of one sealed secret, never the secret: it changes whenever a secret is pasted again. */
const tagOf = (sealed) => (sealed ? crypto.createHash('sha256').update(String(sealed)).digest('hex').slice(0, 12) : null);

/** What a place says while the platform no longer takes its secret. */
const goneWords = (platform) => (platform === 'discord'
    ? 'The Discord webhook no longer works (deleted or reset in Discord). Make a new one and paste it on the chat place.'
    : 'Telegram no longer takes the bot token. Make a new one with @BotFather and paste it on the chat place.');

function createChatPlaces({ db, box, clock = { now: () => Date.now() } }) {
    const now = () => clock.now();
    const q = {
        list: db.prepare('SELECT * FROM chat_places WHERE definition_id = ? ORDER BY created_at, id'),
        get: db.prepare('SELECT * FROM chat_places WHERE id = ?'),
        count: db.prepare('SELECT COUNT(*) AS n FROM chat_places WHERE definition_id = ?'),
        add: db.prepare(`INSERT INTO chat_places (id, definition_id, platform, name, enabled, room, secret_enc, secret_hint, gone_at, created_at, updated_at)
            VALUES (@id, @stream, @platform, @name, @enabled, @room, @secret_enc, @secret_hint, NULL, @now, @now)`),
        change: db.prepare(`UPDATE chat_places SET name = @name, enabled = @enabled, room = @room, secret_enc = @secret_enc, secret_hint = @secret_hint,
            gone_at = @gone_at, updated_at = @now WHERE id = @id`),
        remove: db.prepare('DELETE FROM chat_places WHERE id = ?'),
        // Only for the secret that was tried: one pasted meanwhile is not marked by an answer about the one before.
        gone: db.prepare('UPDATE chat_places SET gone_at = @at WHERE id = @id AND secret_enc = @sealed'),
        // The room is the place itself where the platform has none (Discord): each place is its own channel.
        targets: db.prepare(`SELECT s.id AS session_id, s.definition_id AS stream_id, p.id AS destination_id, p.platform, COALESCE(p.room, p.id) AS room,
            p.secret_enc FROM chat_places p JOIN ingest_sessions s ON s.definition_id = p.definition_id
            WHERE s.state = 'live' AND p.enabled = 1 ORDER BY s.id, p.id`),
    };
    const iso = (ms) => new Date(Number(ms)).toISOString();
    const view = (r) => r && ({
        id: r.id, stream_id: r.definition_id, platform: r.platform, name: r.name, on: Boolean(Number(r.enabled)), room: r.room || null,
        has_secret: Boolean(r.secret_enc), hint: r.secret_hint || null, state: r.gone_at ? 'connect_again' : 'ready', writes: placeWrites(r.platform),
        message: r.gone_at ? goneWords(r.platform) : placeWrites(r.platform) ? null : NOT_YET, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
    });
    const bad = (detail) => new StoreError(400, 'openre.invalid_field', detail);

    /** The row's columns after `input`; the secret is sealed here and checked without ever being said back. */
    function fields(input, base = null) {
        const platform = base ? base.platform : input.platform;
        if (!PLATFORMS.includes(platform)) throw new StoreError(400, 'openre.invalid_platform', 'platform is discord or telegram');
        if (base && input.platform !== undefined && input.platform !== platform) throw bad('a chat place keeps its platform: remove it and add another');
        const f = base ? { name: base.name, enabled: Number(base.enabled), room: base.room, secret_enc: base.secret_enc, secret_hint: base.secret_hint, gone_at: base.gone_at }
            : { name: null, enabled: 0, room: null, secret_enc: null, secret_hint: null, gone_at: null };
        if (input.name !== undefined) f.name = cleanText(input.name, 80, '');
        f.name = f.name || NAMES[platform];
        if (input.on !== undefined) {
            if (typeof input.on !== 'boolean') throw bad('on is true or false');
            f.enabled = input.on ? 1 : 0;
        }
        if (platform === 'telegram' && (!base || input.room !== undefined)) {
            const room = String(input.room ?? '').trim();
            if (!CHAT.test(room)) throw bad('room is the Telegram chat id (like -1001234567890) or its @name');
            f.room = room;
        }
        if (platform === 'discord' && input.room != null && input.room !== '') throw bad('a Discord place has no room: the webhook is the channel');
        if (!base || input.secret !== undefined) {
            const secret = typeof input.secret === 'string' ? input.secret.trim() : '';
            if (!(platform === 'discord' ? WEBHOOK : BOT_TOKEN).test(secret)) throw bad(SECRET_SAYS[platform]);
            Object.assign(f, { secret_enc: box.seal(secret), secret_hint: hintOf(secret) || null, gone_at: null });
        }
        return f;
    }

    const get = async (id) => (isId('chatPlace', id) ? await q.get.get(id) : null);
    return {
        MAX_A_STREAM,
        view,
        row: get,
        get: async (id) => view(await get(id)),
        list: async (streamId) => (await q.list.all(streamId)).map(view),
        async add(streamId, input) {
            const f = fields(input || {});
            const id = newId('chatPlace', now());
            await db.tx(async () => {
                if (Number((await q.count.get(streamId)).n) >= MAX_A_STREAM) throw new StoreError(409, 'openre.too_many_chat_places', `A stream has at most ${MAX_A_STREAM} chat places: remove one first.`);
                await q.add.run({ ...f, id, stream: streamId, platform: input.platform, now: now() });
            });
            return view(await q.get.get(id));
        },
        async change(id, input) {
            await db.tx(async () => {
                const r = await q.get.get(id);
                if (r) await q.change.run({ ...fields(input || {}, r), id, now: now() });
            });
            return view(await q.get.get(id));
        },
        remove: async (id) => { await q.remove.run(id); },
        // secret_tag names the secret without holding it (a hash of the sealed box): a new one pasted restarts the reader.
        targets: async () => (await q.targets.all()).map(({ secret_enc, ...r }) => ({ ...r, secret_tag: tagOf(secret_enc), chat_write: true, place: true })),
        /** What writers.js writes with (the opened secret), or null while the platform does not take it. Never logged. */
        async accountOf(id, { evenGone = false } = {}) {
            const r = await get(id);
            if (!r || (r.gone_at && !evenGone)) return null;
            const secret = box.open(r.secret_enc);
            const who = r.platform === 'discord' ? { webhook: secret, user_id: '' } : { token: secret, user_id: secret.split(':')[0] };
            return { ...who, login: '', own: true, place: r.id, sealed: r.secret_enc, moderator: false, can_delete: true };
        },
        gone: async (id, yes, sealed) => { await q.gone.run({ id, at: yes ? now() : null, sealed }); },
    };
}

/** A fetch for writers.js over ownRequest: public https only, the checked address, no redirect, the answer capped. */
function egressFetch(request = ownRequest) {
    return async (url, init = {}) => {
        const { status, json } = await request(url, { method: init.method || 'GET', headers: init.headers || {},
            body: init.body == null ? null : JSON.parse(init.body), timeoutMs: 5000, max: 65536 });
        return { ok: status >= 200 && status < 300, status, json: async () => json };
    };
}

/** One line in the place, and what the platform said in plain words: { ok, said, reads? } (reads: Telegram's bot sees every line). */
async function testPlace(place, account, writers) {
    if (!account) return { ok: false, said: goneWords(place.platform) };
    try {
        if (place.platform === 'discord') {
            await writers.discord.write({}, HELLO, account, { name: 'OpenVibe', picture: null });
            return { ok: true, said: 'Discord posted the line in the channel.' };
        }
        const me = await writers.telegram.me(account);
        await writers.telegram.write({ room: place.room }, HELLO, account);
        return { ok: true, said: `Telegram posted the line as @${me.username}.${me.reads_all ? '' : ` ${PRIVACY_ON}`}`, reads: me.reads_all };
    } catch (err) {
        return { ok: false, said: String((err && err.message) || 'The line was not written.').slice(0, 300), gone: Boolean(err && err.signInGone) };
    }
}

module.exports = { createChatPlaces, egressFetch, testPlace, goneWords, placeWrites, MAX_A_STREAM, PLATFORMS, HELLO, PRIVACY_ON };
