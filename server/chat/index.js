'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js). Twitch reads today; Kick and YouTube move
 * over from Live next; Twitch, Kick, Discord, YouTube and Telegram write (server/chat/writers.js). RobotStreamer is a destination for video only and never gets a chat driver.
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createWriters } = require('./writers');

/**
 * With OPENRE_CHAT_RELAY_OUT on, `out` writes cleared lines to the other platforms (server/chat/relay-out.js), as the
 * streamer's connected account (server/accounts/store.js forDestination).
 */
function createChat({ rt, drivers = { twitch: createTwitchDriver() }, writers = createWriters({ clock: rt.clock, youtubeUnits: rt.config.chat.youtubeUnits }), accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers, out, log });
}

module.exports = { createChat };
