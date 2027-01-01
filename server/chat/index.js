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

/**
 * With OPENRE_CHAT_RELAY_OUT on, `out` writes cleared lines to the other platforms (server/chat/relay-out.js), as the
 * streamer's connected account (server/accounts/store.js forDestination).
 */
const DRIVERS = { twitch: () => createTwitchDriver(), kick: (log) => createKickDriver({ log }),
    youtube: (log, accounts) => createYouTubeDriver({ log, token: accounts && accounts.forReading ? (target) => accounts.forReading(target) : null }),
    owncast: () => createOwncastDriver() };

/** The drivers of the platforms OPENRE_CHAT_PLATFORMS names; an unknown name gets none, and the relay still reads only what catalogue.can(platform, 'chat_read') allows. */
function driversFor(platforms, log, accounts = null) {
    return Object.fromEntries(Object.keys(DRIVERS).filter((p) => platforms.includes(p)).map((p) => [p, DRIVERS[p](log, accounts)]));
}

function createChat({ rt, drivers = null, writers = createWriters({ clock: rt.clock, youtubeUnits: rt.config.chat.youtubeUnits }),
    accounts = rt.store && rt.store.accounts, log = console }) {
    const out = rt.config.chat.relayOut ? createRelayOut({ writers, accounts, clock: rt.clock, log }) : null;
    // Everybody plays (OPENRE_POLLS): votes in the chats count in the stream's running poll.
    const votes = rt.config.polls.enabled ? createPollCounter({ polls: rt.store.polls, log }) : null;
    return createChatRelay({ config: rt.config, events: rt.events, clock: rt.clock, drivers: drivers || driversFor(rt.config.chat.platforms, log, rt.config.accounts && rt.config.accounts.enabled ? accounts : null), out, votes, log });
}

module.exports = { createChat, driversFor };
