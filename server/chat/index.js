'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js). Twitch reads today; Kick and YouTube move
 * over from Live next; Twitch and Kick write (server/chat/writers.js). RobotStreamer is a destination for video only and never gets a chat driver.
 */
const { createChatRelay } = require('./relay');
const { createRelayOut } = require('./relay-out');
const { createTwitchDriver } = require('./twitch');
const { createWriters } = require('./writers');
const { createChatQueue } = require('./queue');

// The platforms of a destination that have a chat; those read today (a driver) and written (a writer). RobotStreamer
// is a destination for video only and is never one of them.
const CHAT_PLATFORMS = ['twitch', 'kick', 'youtube'];
const READS = ['twitch'];
const WRITES = Object.keys(createWriters());

/** With OPENRE_CHAT_RELAY_OUT on, `out` writes cleared lines to the other platforms (server/chat/relay-out.js). */
function createChat({ rt, drivers = { twitch: createTwitchDriver() }, writers = createWriters(), accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    const relay = createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers, out, log });
    // The way in from the API (server/chat/queue.js): the coordinator passes what waits there to `out`.
    relay.queue = createChatQueue({ db: rt.db, clock: rt.clock, log });
    return relay;
}

module.exports = { createChat, CHAT_PLATFORMS, READS, WRITES };
