'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js): Twitch, Kick and YouTube read, each only when
 * OPENRE_CHAT_PLATFORMS names it (Twitch alone by default: Live reads Kick and YouTube until it is switched off there);
 * Twitch and Kick write (server/chat/writers.js). RobotStreamer is a destination for video only and never gets a chat driver.
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createKickDriver } = require('./kick');
const { createYouTubeDriver } = require('./youtube');
const { createWriters } = require('./writers');

/**
 * With OPENRE_CHAT_RELAY_OUT on, `out` writes cleared lines to the other platforms (server/chat/relay-out.js), as the
 * streamer's connected account (server/accounts/store.js forDestination).
 */
const DRIVERS = { twitch: () => createTwitchDriver(), kick: (log) => createKickDriver({ log }), youtube: (log) => createYouTubeDriver({ log }) };

/** The drivers of the platforms OPENRE_CHAT_PLATFORMS names; an unknown name (robotstreamer) gets none. */
function driversFor(platforms, log) {
    return Object.fromEntries(Object.keys(DRIVERS).filter((p) => platforms.includes(p)).map((p) => [p, DRIVERS[p](log)]));
}

function createChat({ rt, drivers = null, writers = createWriters(), accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers: drivers || driversFor(rt.config.chat.platforms, log), out, log });
}

module.exports = { createChat, driversFor };
