'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js): Twitch, Kick, YouTube, Owncast, PeerTube, GoodGame,
 * Rumble (at the Live Stream API address sealed on the destination, outputs.chatUrlOf), zap.stream (Nostr) and TwitCasting
 * read, each only when OPENRE_CHAT_PLATFORMS names it (TwitCasting also only with its client id and secret, NEEDS)
 * (Twitch alone by default: Live reads Kick and YouTube until it is switched off there);
 * Twitch, Kick, Discord, YouTube, Telegram, Owncast and zap.stream write (server/chat/writers.js); Owncast with the access
 * token pasted on the destination (ownTokens), zap.stream as the owner's Nostr connected for the live post with chat
 * allowed (OPENRE_LIVE_POST_NOSTR_CHAT, nostrAccounts), the others as the owner's connected account. With OPENRE_ACCOUNTS on, YouTube is read
 * with the official liveChat API as the owner's connected account (accounts.forReading), else from its public page.
 * A Telegram chat place is read too (server/chat/telegram.js, as the place's own bot) whenever one chat everywhere is on
 * (OPENRE_CHAT_RELAY_OUT): the place switched on is its switch, not OPENRE_CHAT_PLATFORMS.
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createKickDriver } = require('./kick');
const { createYouTubeDriver } = require('./youtube');
const { createOwncastDriver } = require('./owncast');
const { createPeerTubeDriver } = require('./peertube');
const { createGoodGameDriver } = require('./goodgame');
const { createTelegramDriver } = require('./telegram');
const { createRumbleDriver } = require('./rumble');
const { createZapStreamDriver, parseRoom } = require('./zapstream');
const { createTwitCastingDriver } = require('./twitcasting');
const { createWriters } = require('./writers');
const { egressFetch } = require('./places');
const { createPollCounter } = require('../polls');
const { createChatQueue } = require('./queue');
const catalogue = require('../catalogue');

/**
 * With OPENRE_CHAT_RELAY_OUT on, `out` writes cleared lines to the other platforms (server/chat/relay-out.js), as the
 * streamer's connected account (server/accounts/store.js forDestination).
 */
const DRIVERS = { twitch: () => createTwitchDriver(), kick: (log) => createKickDriver({ log }),
    youtube: (log, accounts) => createYouTubeDriver({ log, token: accounts && accounts.forReading ? (target) => accounts.forReading(target) : null }),
    owncast: () => createOwncastDriver(), peertube: () => createPeerTubeDriver(), goodgame: () => createGoodGameDriver(),
    rumble: (log, accounts, outputs) => createRumbleDriver({ urlOf: async (t) => (outputs ? outputs.chatUrlOf(t.destination_id) : null) }),
    'zap-stream': (log, accounts, outputs, config) => createZapStreamDriver({ publishers: (config && config.chat.zapStream && config.chat.zapStream.publishers) || [] }),
    twitcasting: (log, accounts, outputs, config) => createTwitCastingDriver(config.chat.twitcasting) };
// What a platform's driver needs from this server's config before it can read at all; without it the Read switch is
// not offered and no driver is made.
const NEEDS = { twitcasting: (config) => Boolean(config && config.chat.twitcasting && config.chat.twitcasting.clientId && config.chat.twitcasting.clientSecret) };
const ready = (p, config) => !NEEDS[p] || NEEDS[p](config);

// The platforms of a destination that have a chat (what catalogue.can says OpenVibe may read or write there), and those
// with a writer OpenVibe may use. Which are read depends on OPENRE_CHAT_PLATFORMS: readsFor(config).
const CHAT_PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube', 'owncast', 'peertube', 'goodgame', 'rumble', 'zap-stream', 'twitcasting'].filter((p) => catalogue.can(p, 'chat_read') || catalogue.can(p, 'chat_write')));
// Written with a token kept on the destination itself (store.outputs.chatTokenOf), not a connected account.
const TOKEN_PLATFORMS = new Set(['owncast']);
// Telegram is written as a chat place (server/chat/places.js), never as a destination's chat.
const WRITES = Object.freeze(Object.keys(createWriters()).filter((p) => p !== 'telegram' && catalogue.can(p, 'chat_write')));

/**
 * The drivers of the platforms OPENRE_CHAT_PLATFORMS names and `config` has what they need for (NEEDS); an unknown name
 * gets none, and the relay still reads only what catalogue.can(platform, 'chat_read') allows.
 */
function driversFor(platforms, log, accounts = null, outputs = null, config = null) {
    return Object.fromEntries(Object.keys(DRIVERS).filter((p) => platforms.includes(p) && ready(p, config)).map((p) => [p, DRIVERS[p](log, accounts, outputs, config)]));
}

/** The chat platforms this server reads: a driver, named in OPENRE_CHAT_PLATFORMS, what it needs here, and allowed by catalogue.can. */
const readsFor = (config) => CHAT_PLATFORMS.filter((p) => DRIVERS[p] && config.chat.platforms.includes(p) && ready(p, config) && catalogue.can(p, 'chat_read'));

/**
 * The accounts the writers write as: a destination's own token where the platform has one, a chat place's own webhook
 * or bot (server/chat/places.js), else the connected account.
 */
function ownTokens(accounts, outputs, places = null, nostr = null) {
    const base = accounts || { forDestination: async () => null };
    const mine = (t) => Boolean(t && TOKEN_PLATFORMS.has(t.platform));
    const place = (t) => Boolean(t && t.place === true);
    const zap = (t) => Boolean(t && t.platform === 'zap-stream' && t.place !== true);
    return {
        ...base,
        forDestination: async (t, purpose = 'chat') => (zap(t) ? (purpose === 'chat' && nostr ? (await nostr.chatAccount(t)).account : null)
            : place(t) ? (purpose === 'chat' && places ? places.accountOf(t.destination_id) : null)
                : !mine(t) ? base.forDestination(t, purpose)
                    : purpose === 'chat' && outputs ? outputs.chatTokenOf(t.destination_id) : null),
        chatNeed: async (t) => (zap(t) ? (nostr ? (await nostr.chatAccount(t)).why || null : 'writes_off')
            : place(t) ? 'place_gone' : mine(t) ? 'no_token' : base.chatNeed ? base.chatNeed(t) : null),
        // A token the server no longer takes is said on the destination; a place's webhook or bot says "connect again"
        // on the place, and nothing is written there until a new one is pasted.
        refused: async (a) => (a && a.place ? (places ? places.gone(a.place, true, a.sealed) : false) : a && a.own ? false : base.refused ? base.refused(a) : false),
    };
}

/**
 * zap.stream is written as the stream owner's Nostr (live-post's NIP-46 connection, server/live-post/nostr.js), only when
 * it was made with the chat right and, where the destination names an npub, is that npub (the writer checks a stream's
 * hosts itself). chatAccount(target) -> { account: { nostr, user_id, own } } or { why: not_connected | connect_again |
 * no_right | other_channel }.
 */
function nostrAccounts({ definitions, livePost }) {
    return {
        async chatAccount(t) {
            const d = await definitions.row(t.stream_id);
            const r = d ? await livePost.account(d.owner_subject, 'nostr') : null;
            if (!r) return { why: 'not_connected' };
            if (r.state !== 'connected') return { why: 'connect_again' };
            if (!r.secret || r.secret.chat !== true) return { why: 'no_right' };
            const room = parseRoom(t.room);
            if (room && room.follow && room.pubkey !== r.secret.pubkey) return { why: 'other_channel' };
            return { account: { nostr: r.secret, user_id: r.secret.pubkey, own: true } };
        },
    };
}

/** Discord and Telegram are written only through openvibe-shared/egress (server/own-server.js ownRequest). */
const placeWriters = (request) => { const w = createWriters({ fetchImpl: egressFetch(request) }); return { discord: w.discord, telegram: w.telegram }; };

/** Telegram places are read as their own bot (places.accountOf); a token Telegram refused marks the place "connect again". */
const placeReader = (places, request, clock) => createTelegramDriver({ request, clock, account: (t) => places.accountOf(t.destination_id),
    refused: (a) => (a && a.place ? places.gone(a.place, true, a.sealed) : null) });

function createChat({ rt, drivers = null, request = undefined,
    writers = { ...createWriters({ clock: rt.clock, youtubeUnits: rt.config.chat.youtubeUnits, publishers: rt.config.chat.zapStream.publishers }), ...placeWriters(request) },
    accounts = rt.store && rt.store.accounts, log = console }) {
    const lp = rt.config.livePost || {};
    const nostr = lp.enabled && lp.nostrChat && rt.store && rt.store.livePost ? nostrAccounts(rt.store) : null;
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts: ownTokens(accounts, rt.store && rt.store.outputs, rt.store && rt.store.chatPlaces, nostr), clock: rt.clock, log }) : null;
    // Everybody plays (OPENRE_POLLS): votes in the chats count in the stream's running poll.
    const votes = rt.config.polls.enabled ? createPollCounter({ polls: rt.store.polls, log }) : null;
    const places = out && rt.store && rt.store.chatPlaces ? { telegram: placeReader(rt.store.chatPlaces, request, rt.clock) } : {};
    const relay = createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock,
        drivers: drivers || { ...driversFor(rt.config.chat.platforms, log, rt.config.accounts && rt.config.accounts.enabled ? accounts : null, rt.store && rt.store.outputs, rt.config), ...places }, out, votes, log });
    // The way in from the API (server/chat/queue.js): the coordinator passes what waits there to `out`.
    relay.queue = createChatQueue({ db: rt.db, clock: rt.clock, log });
    return relay;
}

module.exports = { createChat, driversFor, readsFor, ownTokens, nostrAccounts, placeWriters, CHAT_PLATFORMS, WRITES };
