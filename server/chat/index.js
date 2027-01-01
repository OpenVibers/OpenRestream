'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js): Twitch, Kick, YouTube and Owncast read, each only when
 * OPENRE_CHAT_PLATFORMS names it (Twitch alone by default: Live reads Kick and YouTube until it is switched off there);
 * Twitch, Kick, Discord, YouTube and Telegram write (server/chat/writers.js). With OPENRE_ACCOUNTS on, YouTube is read
 * with the official liveChat API as the owner's connected account (accounts.forReading), else from its public page.
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createKickDriver } = require('./kick');
const { createYouTubeDriver } = require('./youtube');
const { createOwncastDriver } = require('./owncast');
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
    owncast: () => createOwncastDriver() };

// The platforms of a destination that have a chat (what catalogue.can says OpenVibe may read or write there), and those
// with a writer OpenVibe may use. Which are read depends on OPENRE_CHAT_PLATFORMS: readsFor(config).
const CHAT_PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube'].filter((p) => catalogue.can(p, 'chat_read') || catalogue.can(p, 'chat_write')));
const WRITES = Object.freeze(Object.keys(createWriters()).filter((p) => catalogue.can(p, 'chat_write')));

/** The drivers of the platforms OPENRE_CHAT_PLATFORMS names; an unknown name gets none, and the relay still reads only what catalogue.can(platform, 'chat_read') allows. */
function driversFor(platforms, log, accounts = null) {
    return Object.fromEntries(Object.keys(DRIVERS).filter((p) => platforms.includes(p)).map((p) => [p, DRIVERS[p](log, accounts)]));
}

/** The chat platforms this server reads: a driver, named in OPENRE_CHAT_PLATFORMS, and allowed by catalogue.can. */
const readsFor = (config) => CHAT_PLATFORMS.filter((p) => DRIVERS[p] && config.chat.platforms.includes(p) && catalogue.can(p, 'chat_read'));

function createChat({ rt, drivers = null, writers = createWriters({ clock: rt.clock, youtubeUnits: rt.config.chat.youtubeUnits }),
    accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    // Everybody plays (OPENRE_POLLS): votes in the chats count in the stream's running poll.
    const votes = rt.config.polls.enabled ? createPollCounter({ polls: rt.store.polls, log }) : null;
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers: drivers || driversFor(rt.config.chat.platforms, log, rt.config.accounts && rt.config.accounts.enabled ? accounts : null), out, votes, log });
    const relay = createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers: drivers || driversFor(rt.config.chat.platforms, log), out, votes, log });
    // The way in from the API (server/chat/queue.js): the coordinator passes what waits there to `out`.
    relay.queue = createChatQueue({ db: rt.db, clock: rt.clock, log });
    return relay;
}

module.exports = { createChat, driversFor, readsFor, CHAT_PLATFORMS, WRITES };
