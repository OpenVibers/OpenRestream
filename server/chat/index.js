'use strict';
/**
 * The chat relay with its drivers, one a platform (server/chat/relay.js). Twitch reads today; Kick and YouTube move
 * over from Live next. RobotStreamer is a destination for video only and never gets a chat driver.
 */
const { createChatRelay } = require('./relay');
const { createTwitchDriver } = require('./twitch');

function createChat({ rt, drivers = { twitch: createTwitchDriver() }, log = console }) {
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers, log });
}

module.exports = { createChat };
