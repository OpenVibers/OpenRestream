'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js): Twitch, Kick and YouTube read, each only when
 * OPENRE_CHAT_PLATFORMS names it (Twitch alone by default: Live reads Kick and YouTube until it is switched off there);
 * Twitch and Kick write (server/chat/writers.js).
 * The chat relay with its drivers, one a platform (server/chat/relay.js). Twitch reads today; Kick and YouTube move
 * over from Live next; Twitch, Kick, Discord, YouTube and Telegram write (server/chat/writers.js).
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createKickDriver } = require('./kick');
const { createYouTubeDriver } = require('./youtube');
const { createWriters } = require('./writers');
const { createPollCounter } = require('../polls');

/**
 * With OPENRE_CHAT_RELAY_OUT on, `out` writes cleared lines to the other platforms (server/chat/relay-out.js), as the
 * streamer's connected account (server/accounts/store.js forDestination).
 */
const DRIVERS = { twitch: () => createTwitchDriver(), kick: (log) => createKickDriver({ log }), youtube: (log) => createYouTubeDriver({ log }) };

/** The drivers of the platforms OPENRE_CHAT_PLATFORMS names; an unknown name gets none, and the relay still reads only what catalogue.can(platform, 'chat_read') allows. */
function driversFor(platforms, log) {
    return Object.fromEntries(Object.keys(DRIVERS).filter((p) => platforms.includes(p)).map((p) => [p, DRIVERS[p](log)]));
}

function createChat({ rt, drivers = { twitch: createTwitchDriver() }, writers = createWriters({ clock: rt.clock, youtubeUnits: rt.config.chat.youtubeUnits }), accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    // Everybody plays (OPENRE_POLLS): votes in the chats count in the stream's running poll.
    const votes = rt.config.polls.enabled ? createPollCounter({ polls: rt.store.polls, log }) : null;
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers, out, votes, log });
}

function createChat({ rt, drivers = null, writers = createWriters(), accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers: drivers || driversFor(rt.config.chat.platforms, log), out, log });
}

module.exports = { createChat, driversFor };
