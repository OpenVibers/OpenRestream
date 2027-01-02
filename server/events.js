'use strict';
/**
 * OpenRestream → OpenVibe.Events through the openvibe-sdk transactional outbox (ADR-004).
 *
 * Every OpenRestream process can enqueue (the row commits in the same transaction as the change
 * it describes); only the session coordinator runs the relay that publishes rows with OpenRestream's
 * service token (audience openvibe.events, capability events.event.publish). Events down, Network
 * down or no credentials yet: rows wait and are retried; nothing in the transport path waits.
 *
 * Event types (source "openre"):
 *   openre.session.started      a session reached live                    subject ingest_session
 *   openre.session.updated      a live session's thumbnail_url changed     subject ingest_session
 *   openre.session.ended        a session that had been live ended        subject ingest_session
 *   openre.session.failed       a session failed (worker lost, error)     subject ingest_session
 *   openre.session.audience     a counted session ended: each place's      subject ingest_session (server/audience.js,
 *                               totals (who came from where)                  OPENRE_AUDIENCE)
 *   openre.output.healthy       a restream output confirmed live          subject output
 *   openre.output.failed        an output gave up (circuit breaker)       subject output
 *   openre.recording.requested  Media accepted a recording request        subject recording
 *   openre.recording.failed     a recording could not be started          subject recording
 *   openre.key.rotated          an ingest key was rotated                 subject stream
 *   openre.chat.message         a line of an outside platform's chat      subject chat_line (server/chat/relay.js)
 *   openre.chat.deleted         the platform took chat lines away         subject destination
 *   openre.chat.status          a chat connected, reconnects or stopped   subject destination
 *   openre.raid.counting        a raid's countdown started (who, where to) subject stream (server/raid)
 *   openre.raid.stopped         the streamer stopped it: nobody goes      subject stream
 *   openre.raid.go              the countdown ended: everybody goes       subject stream
 *   openre.poll.started         a poll opened on a stream                 subject poll (server/polls.js)
 *   openre.poll.result          a poll ended, with its final counts       subject poll
 * Payloads never carry an ingest key or a destination key.
 */
const { createClient } = require('openvibe-sdk/core');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createEventsClient, createPgOutbox } = require('openvibe-sdk/events');

const TYPES = Object.freeze({
    sessionStarted: 'openre.session.started',
    sessionUpdated: 'openre.session.updated',
    sessionEnded: 'openre.session.ended',
    sessionFailed: 'openre.session.failed',
    sessionAudience: 'openre.session.audience',
    outputHealthy: 'openre.output.healthy',
    outputFailed: 'openre.output.failed',
    recordingRequested: 'openre.recording.requested',
    recordingFailed: 'openre.recording.failed',
    keyRotated: 'openre.key.rotated',
    chatMessage: 'openre.chat.message',
    chatDeleted: 'openre.chat.deleted',
    chatStatus: 'openre.chat.status',
    raidCounting: 'openre.raid.counting',
    raidStopped: 'openre.raid.stopped',
    raidGo: 'openre.raid.go',
    pollStarted: 'openre.poll.started',
    pollResult: 'openre.poll.result',
});

/**
 * createEvents({ config, db, fetchImpl, now, log }) -> { outbox, enqueue, configured, start, stop, status }
 * enqueue(envelope) must run inside the transaction that makes the change.
 */
function createEvents({ config, db, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console }) {
    // A restore drill (OPENRE_DRILL) never publishes: its outbox rows describe a restored copy.
    const configured = Boolean(config.events.url && config.oauth.clientSecret && config.events.publish && !config.drill);
    let tokenProvider = null;
    if (configured) {
        tokenProvider = createServiceTokenClient({
            tokenUrl: `${config.networkInternalUrl}/oauth/token`,
            clientId: config.oauth.clientId,
            clientSecret: config.oauth.clientSecret,
            fetch: fetchImpl,
        });
    }
    // Without credentials the client is only used to fill envelopes (prepare), never to send.
    const client = createClient({
        baseUrls: { events: config.events.url || 'http://127.0.0.1:4300' },
        ...(tokenProvider ? { tokenProvider } : { token: 'unconfigured' }),
        fetch: fetchImpl,
        retries: 0,
        autoDiscover: false,
        onWarning: () => {},
    });
    const eventsClient = createEventsClient(client, { source: 'openre' });
    let lastError = null;
    const outbox = createPgOutbox(db, {
        events: eventsClient,
        intervalMs: config.events.intervalMs,
        now,
        onError: (err) => {
            const msg = err && err.message;
            if (msg !== lastError) log.warn(`[events] publish failed (will retry): ${msg}`);
            lastError = msg;
        },
    });

    return {
        outbox,
        configured,
        // Joins the caller's transaction (the SDK handle is ambient): the row commits with the change it describes.
        enqueue: async (envelope) => await outbox.enqueue(db, envelope),
        start() { if (configured) outbox.start(); return configured; },
        stop: () => outbox.stop(),
        status: async () => ({ configured, pending: await outbox.pending(), rejected: await outbox.rejected(), last_error: lastError }),
    };
}

module.exports = { createEvents, TYPES };
