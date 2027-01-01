'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js): Twitch, Kick, YouTube, Owncast, PeerTube, GoodGame and
 * Rumble read (Rumble at the Live Stream API address sealed on the destination, outputs.chatUrlOf), each only when
 * OPENRE_CHAT_PLATFORMS names it (Twitch alone by default: Live reads Kick and YouTube until it is switched off there);
 * Twitch, Kick, Discord, YouTube, Telegram and Owncast write (server/chat/writers.js); Owncast with the access token
 * pasted on the destination (ownTokens), the others as the owner's connected account. With OPENRE_ACCOUNTS on, YouTube is read
 * with the official liveChat API as the owner's connected account (accounts.forReading), else from its public page.
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createKickDriver } = require('./kick');
const { createYouTubeDriver } = require('./youtube');
const { createOwncastDriver } = require('./owncast');
const { createPeerTubeDriver } = require('./peertube');
const { createGoodGameDriver } = require('./goodgame');
const { createRumbleDriver } = require('./rumble');
const { createWriters } = require('./writers');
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
    rumble: (log, accounts, outputs) => createRumbleDriver({ urlOf: async (t) => (outputs ? outputs.chatUrlOf(t.destination_id) : null) }) };

// The platforms of a destination that have a chat (what catalogue.can says OpenVibe may read or write there), and those
// with a writer OpenVibe may use. Which are read depends on OPENRE_CHAT_PLATFORMS: readsFor(config).
const CHAT_PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube', 'owncast', 'peertube', 'goodgame', 'rumble'].filter((p) => catalogue.can(p, 'chat_read') || catalogue.can(p, 'chat_write')));
// Written with a token kept on the destination itself (store.outputs.chatTokenOf), not a connected account.
const TOKEN_PLATFORMS = new Set(['owncast']);
const WRITES = Object.freeze(Object.keys(createWriters()).filter((p) => catalogue.can(p, 'chat_write')));

/** The drivers of the platforms OPENRE_CHAT_PLATFORMS names; an unknown name gets none, and the relay still reads only what catalogue.can(platform, 'chat_read') allows. */
function driversFor(platforms, log, accounts = null, outputs = null) {
    return Object.fromEntries(Object.keys(DRIVERS).filter((p) => platforms.includes(p)).map((p) => [p, DRIVERS[p](log, accounts, outputs)]));
}

/** The chat platforms this server reads: a driver, named in OPENRE_CHAT_PLATFORMS, and allowed by catalogue.can. */
const readsFor = (config) => CHAT_PLATFORMS.filter((p) => DRIVERS[p] && config.chat.platforms.includes(p) && catalogue.can(p, 'chat_read'));

/** The accounts the writers write as: a destination's own token where the platform has one, else the connected account. */
function ownTokens(accounts, outputs) {
    const base = accounts || { forDestination: async () => null };
    const mine = (t) => Boolean(t && TOKEN_PLATFORMS.has(t.platform));
    return {
        ...base,
        forDestination: async (t, purpose = 'chat') => (!mine(t) ? base.forDestination(t, purpose)
            : purpose === 'chat' && outputs ? outputs.chatTokenOf(t.destination_id) : null),
        chatNeed: async (t) => (mine(t) ? 'no_token' : base.chatNeed ? base.chatNeed(t) : null),
        // A token the server no longer takes is said on the destination; there is no sign-in to mark.
        refused: async (a) => (a && a.own ? false : base.refused ? base.refused(a) : false),
    };
}

function createChat({ rt, drivers = null, writers = createWriters({ clock: rt.clock, youtubeUnits: rt.config.chat.youtubeUnits }),
    accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts: ownTokens(accounts, rt.store && rt.store.outputs), clock: rt.clock, log }) : null;
    // Everybody plays (OPENRE_POLLS): votes in the chats count in the stream's running poll.
    const votes = rt.config.polls.enabled ? createPollCounter({ polls: rt.store.polls, log }) : null;
    const relay = createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers: drivers || driversFor(rt.config.chat.platforms, log, rt.config.accounts && rt.config.accounts.enabled ? accounts : null, rt.store && rt.store.outputs), out, votes, log });
    // The way in from the API (server/chat/queue.js): the coordinator passes what waits there to `out`.
    relay.queue = createChatQueue({ db: rt.db, clock: rt.clock, log });
    return relay;
}

module.exports = { createChat, driversFor, readsFor, ownTokens, CHAT_PLATFORMS, WRITES };
