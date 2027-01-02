'use strict';
/**
 * One entry point for every process: open the database, the event outbox and the store modules.
 *
 *   const rt = await openRuntime({ config });   // rt.db, rt.events, rt.store.{definitions,sessions,...}
 */
const { openDb } = require('../db');
const { createEvents } = require('../events');
const { createBox } = require('../secrets');
const { createDefinitions } = require('./definitions');
const { createWorkers } = require('./workers');
const { createSessions } = require('./sessions');
const { createOutputs } = require('./outputs');
const { createRecordings } = require('./recordings');
const { createAlwaysOn } = require('./always-on');
const { createAccounts } = require('../accounts/store');
const { createProviders } = require('../accounts/providers');
const { createPolls } = require('../polls');
const { createLivePostStore } = require('../live-post/store');
const { createChatPlaces } = require('../chat/places');
const { createSources } = require('../sources');
const { createCaptionLines } = require('../captions/lines');

/**
 * The handle every store gets: its transactions are SERIALIZABLE. Several OpenRestream processes change the same rows (a
 * publish admitted by ingest while the coordinator fails a lost worker's session); PostgreSQL detects the conflict
 * and the SDK runs the loser again (40001 is retried).
 */
function serializable(db) {
    if (db.serializable) return db;
    return new Proxy(db, {
        get(target, key) {
            if (key === 'serializable') return true;
            if (key === 'tx') return async (fn, opts = {}) => await target.tx(fn, { isolation: 'serializable', ...opts });
            const v = target[key];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });
}

function createStore({ db, config, events, clock, box, log = console, fetchImpl = globalThis.fetch }) {
    db = serializable(db);
    const definitions = createDefinitions({ db, config, events, clock });
    const workers = createWorkers({ db, config, clock });
    const sessions = createSessions({ db, config, events, clock, definitions, workers });
    // Twitch, Kick and YouTube accounts a person connected (server/accounts): the chat relay writes as them, and a
    // destination with no key typed gets the account's at go-live (outputs.keyFromAccount).
    const accounts = createAccounts({ db, box, clock, providers: createProviders({ config, fetchImpl }), definitions, log });
    const outputs = createOutputs({ db, config, events, clock, box, definitions, sessions, accounts });
    const recordings = createRecordings({ db, config, events, clock, definitions, sessions, workers, log, fetchImpl });
    const alwaysOn = createAlwaysOn({ db, clock });
    // Everybody plays (server/polls.js): one question counted from every chat.
    const polls = createPolls({ db, events, clock, anonsMax: config.polls && config.polls.anons });
    // One post when you go live (server/live-post): the person's places and each stream's post.
    const livePost = createLivePostStore({ db, box, clock });
    // Chat places (server/chat/places.js): the Discord channels and Telegram groups a stream's one chat writes in too.
    const chatPlaces = createChatPlaces({ db, box, clock });
    // Anything in (server/sources.js): the addresses OpenRestream pulls a stream's picture from.
    const sources = createSources({ db, box, clock, config });
    // Captions from the session (server/captions/lines.js): Live's lines, kept a minute for the restream worker.
    const captions = createCaptionLines({ db, clock });
    return { definitions, workers, sessions, outputs, recordings, accounts, alwaysOn, polls, livePost, chatPlaces, sources, captions };
}

async function openRuntime({ config, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, log = console, db } = {}) {
    db = serializable(db || await openDb(config, { log }));
    const events = createEvents({ config, db, fetchImpl, now: () => clock.now(), log });
    const box = createBox({ key: config.secretsKey, previous: config.secretsKeyPrevious });
    const store = createStore({ db, config, events, clock, box, log, fetchImpl });
    return { db, events, box, store, clock, config, fetchImpl };
}

module.exports = { openRuntime, createStore, serializable };
