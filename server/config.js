'use strict';
/**
 * OpenRestream configuration. Everything comes from the environment (.env in development,
 * /etc/openvibe/openre.env in production); .env.example documents every name.
 *
 * load(env) is pure so tests (and every worker process) can build a config without touching
 * process.env. All processes of the service (openre-api, openre-session-coordinator and the
 * transport workers) read the same file and share one PostgreSQL database (ADR-035: one
 * service, one store).
 */

const int = (v, d) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
const list = (v, d) => (v == null || v === '' ? d : String(v).split(',').map(s => s.trim()).filter(Boolean));
const trim = (v) => String(v || '').replace(/\/+$/, '');
const { parseSources } = require('./feed-source');

function load(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    const port = int(env.PORT, 4500);
    const rtmpPort = int(env.OPENRE_RTMP_PORT, 1936);
    const jsmpegPort = int(env.OPENRE_JSMPEG_PORT, 9736);
    const webrtcPort = int(env.OPENRE_WEBRTC_PORT, 9936);
    return {
        service: 'openre',
        port,
        host: env.HOST || '127.0.0.1',
        nodeEnv,
        isProduction,
        baseUrl: trim(env.BASE_URL || (isProduction ? 'https://openre.stream' : `http://localhost:${port}`)),
        // A release label for logs and worker generations (deploy.sh sets the git sha).
        release: env.OPENRE_RELEASE || 'dev',
        // Restore-drill mode (ovhost drill): the process serves reads from a restored copy of the
        // database and nothing else. The coordinator and every transport worker refuse to start, the
        // event relay and Media recording requests are off, the API refuses writes and /play/.
        // Never set in /etc/openvibe/openre.env (scripts/cutover-preflight.js checks that).
        drill: bool(env.OPENRE_DRILL, false),

        // ── Live's one feed (ORFEED) ────────────────────────────
        // Live hands a running stream's media to the WebRTC worker here as plain RTP from its media plane
        // (POST /api/v1/live-feeds). Off by default: Live keeps restreaming itself until both halves are there.
        // liveUrl: where a new worker generation asks Live to send the feed to it (PUT /internal/openre/feeds/:id).
        // sources: the loopback host:port list where Live serves an RTMP stream's HTTP-FLV or a JSMPEG stream's
        // MPEG-TS tap (server/feed-source.js); a feed from a url is taken only there. Empty (the default): none.
        liveFeed: {
            enabled: bool(env.OPENRE_LIVE_FEED, false),
            liveUrl: trim(env.OV_LIVE_INTERNAL_URL || 'http://127.0.0.1:3000'),
            sources: parseSources(env.OPENRE_LIVE_FEED_SOURCES),
        },

        // ── Identity: OpenVibe.Network ──────────────────────────
        networkUrl: trim(env.OV_NETWORK_URL || 'https://openvibe.network'),
        networkInternalUrl: trim(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
        issuer: trim(env.OV_NETWORK_ISSUER || env.OV_NETWORK_URL || 'https://openvibe.network'),
        networkPublicKey: env.OV_NETWORK_PUBLIC_KEY ? env.OV_NETWORK_PUBLIC_KEY.replace(/\\n/g, '\n') : null,
        audience: 'openvibe.openre',
        // A browser's Network user JWT is accepted when its aud contains one of these.
        userAudiences: list(env.OPENRE_USER_AUDIENCES, ['openvibe.openre', 'openvibe.network']),
        // OAuth client `openre` (browser sign-in for the standalone UI, and this service's own
        // client-credentials tokens for Events and Media).
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'openre',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            redirectUri: env.OV_OAUTH_REDIRECT_URI || (isProduction ? 'https://openre.stream/auth/callback' : `http://localhost:${port}/auth/callback`),
            scope: 'profile',
        },
        cookies: { secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProduction },
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 2,

        // ── Store ───────────────────────────────────────────────
        // PostgreSQL (ADR-035): DATABASE_URL serves through PgBouncer, DATABASE_DIRECT_URL (the owner) runs migrations/.
        // Without DATABASE_URL, development and tests use an embedded PGlite database (OPENRE_PGLITE_DIR).
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '', pgliteDir: env.OPENRE_PGLITE_DIR || '' },
        valkey: { url: env.VALKEY_URL || '', prefix: env.VALKEY_PREFIX || 'ov:openre:' },

        // ── Secrets ─────────────────────────────────────────────
        // 32-byte key (hex or base64) that encrypts destination stream keys and SRT passphrases
        // at rest (AES-256-GCM). OPENRE_SECRETS_KEY_PREVIOUS is tried for decryption only, so the
        // key can be rotated: old rows keep opening while it is set, and a destination is sealed
        // with the current key whenever its stream key is saved again.
        secretsKey: env.OPENRE_SECRETS_KEY || '',
        secretsKeyPrevious: env.OPENRE_SECRETS_KEY_PREVIOUS || '',

        // ── Ingest (RTMP) ───────────────────────────────────────
        rtmp: {
            // Public ingest port. Live's in-process ingest owns 1935 until the RTMP cutover
            // (README "Port plan"); OpenRestream listens on 1936 until then.
            port: rtmpPort,
            // Further public ports served by every worker, e.g. 1935 once Live's own RTMP ingest is
            // retired (README "Port plan"): URLs handed out with :1936 keep working forever.
            extraPorts: list(env.OPENRE_RTMP_EXTRA_PORTS, []).map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== rtmpPort),
            bindHost: env.OPENRE_RTMP_BIND || '0.0.0.0',
            // What streamers paste into OBS: rtmp://<publicHost>[:port]/live
            publicHost: env.OPENRE_RTMP_PUBLIC_HOST || (isProduction ? 'ingest.openre.stream' : '127.0.0.1'),
            publicPort: int(env.OPENRE_RTMP_PUBLIC_PORT, rtmpPort),
            // Loopback ports a worker takes for its internal RTMP play and HTTP-FLV endpoints (the
            // restream worker, Media's recorder and the playback proxy pull from these). Each
            // worker generation takes the first free pair from this range, so two generations can
            // run side by side during a drain.
            internalPortMin: int(env.OPENRE_RTMP_INTERNAL_PORT_MIN, 19360),
            internalPortMax: int(env.OPENRE_RTMP_INTERNAL_PORT_MAX, 19399),
            chunkSize: int(env.OPENRE_RTMP_CHUNK_SIZE, 60000),
            maxPublishersPerWorker: int(env.OPENRE_RTMP_MAX_PUBLISHERS, 64),
        },

        // ── The stream that never drops (RTMP: workers/hold-relay.js; Live's one feed: workers/webrtc/rtp-hold.js) ──
        // Off by default. On: a source that stops without a proper end keeps every reader connected to a
        // "Back in a moment" card for as long as the streamer chose for the stream (server/hold.js: off, 2, 5, 15
        // or 60 minutes, 5 to begin with), in their colours, and a reconnect with the stream's key goes on in the
        // same session. stallMs: no media for this long counts as gone even while the connection hangs. minuteMs
        // is one of those minutes (a test makes it shorter).
        hold: {
            enabled: bool(env.OPENRE_HOLD, false),
            stallMs: Math.max(int(env.OPENRE_HOLD_STALL_MS, 3000), 500),
            minuteMs: 60000,
        },

        // ── The RTMP door for Live's keys (server/rtmp-door.js, workers/rtmp-door.js, docs/rtmp-door.md) ──
        // Off by default. On: a publish on app `live` with a key OpenRestream does not know is asked of Live, and the
        // worker passes the stream on to Live's RTMP server on this machine, holding OBS while Live restarts.
        rtmpDoor: {
            enabled: bool(env.OPENRE_RTMP_DOOR, false),
            // Off by default. On: a door stream's own OpenRestream places run from the door's feed (the stream found by
            // Live's stream_ref), and Live's feed of it is refused: no place gets it twice.
            places: bool(env.OPENRE_RTMP_DOOR_PLACES, false),
            liveUrl: trim(env.OV_LIVE_INTERNAL_URL || 'http://127.0.0.1:3000'),
            askTimeoutMs: 2000,
            cacheMs: 60000,
            staleMs: 600000,
            maxCached: 10000,
            // Live away: tried again after retryMs, doubling to retryMaxMs, each stream with its own share of retrySpreadMs
            // more, so 20 streams do not all reach Live in the same moment when it is back (and all are back within 3 s).
            retryMs: 500,
            retryMaxMs: 750,
            retrySpreadMs: 500,
            // OBS's own default is a key frame every 250 frames (8.3 s at 30 fps): 12 s keeps one. 20 streams at 6 Mb/s
            // keep about 125 MB (test/rtmp-door.test.js measures it); 16 MB a stream is the most, 320 MB for 20.
            bufferMs: 12000,
            bufferBytes: 16 * 1024 * 1024,
            noPictureMs: 15000, // no key frame by then: refused in words (no picture), not held in silence
            tellMs: 60000, // a refusal is told to Live once a minute a stream and reason (OBS reconnects by itself)
        },

        // ── Ingest (JSMPEG) ─────────────────────────────────────
        jsmpeg: {
            // Public port for both the MPEG-TS HTTP POST from the broadcaster's ffmpeg and the
            // WebSocket viewers. Live's relay owns 9710/9711 until the JSMPEG cutover; OpenRestream
            // listens on 9736 until then, SO_REUSEPORT so two generations can listen during a drain.
            port: jsmpegPort,
            bindHost: env.OPENRE_JSMPEG_BIND || '0.0.0.0',
            publicHost: env.OPENRE_JSMPEG_PUBLIC_HOST || (isProduction ? 'ingest.openre.stream' : '127.0.0.1'),
            publicPort: int(env.OPENRE_JSMPEG_PUBLIC_PORT, jsmpegPort),
            // Loopback data tap a generation serves the raw MPEG-TS from (the restream worker reads
            // it). First free port from this range; never Live's 9710/9711.
            internalPortMin: int(env.OPENRE_JSMPEG_INTERNAL_PORT_MIN, 19710),
            internalPortMax: int(env.OPENRE_JSMPEG_INTERNAL_PORT_MAX, 19749),
            maxPublishersPerWorker: int(env.OPENRE_JSMPEG_MAX_PUBLISHERS, 64),
        },

        // ── Ingest (WebRTC: WHIP + the mediasoup SFU + viewer signaling) ──
        // One worker kind 'webrtc' owns WHIP ingest, the mediasoup producers/consumers and viewer
        // signaling (T4 decision 1: mediasoup is single-process, so ingest and consumption cannot be
        // split). Live's own SFU keeps UDP 10000–10100 until the WebRTC cutover; OpenRestream listens on
        // 10200–10300 (decision 3) so both stacks run side by side.
        webrtc: {
            // Public HTTP port: WHIP (POST/PATCH/DELETE /whip/…) and the WS signaling endpoints
            // (broadcaster and viewer). Live's WHIP lives on its app port 3000; OpenRestream brings its own.
            // SO_REUSEPORT so two generations can listen during a drain.
            port: webrtcPort,
            bindHost: env.OPENRE_WEBRTC_BIND || '0.0.0.0',
            publicHost: env.OPENRE_WEBRTC_PUBLIC_HOST || (isProduction ? 'ingest.openre.stream' : '127.0.0.1'),
            publicPort: int(env.OPENRE_WEBRTC_PUBLIC_PORT, webrtcPort),
            // Loopback HTTP API a generation serves RTP descriptors from: the restream worker, Media's
            // recorder and the thumbnail grabber ask it for a PlainRTP feed of a session's producers.
            // First free port from this range; published in the worker row.
            internalPortMin: int(env.OPENRE_WEBRTC_INTERNAL_PORT_MIN, 19810),
            internalPortMax: int(env.OPENRE_WEBRTC_INTERNAL_PORT_MAX, 19849),
            maxPublishersPerWorker: int(env.OPENRE_WEBRTC_MAX_PUBLISHERS, 64),
            // A WHIP publisher that sent no RTP for this long is gone (a robot that lost power, a laptop lid shut: no
            // DELETE, and ICE consent checks are off for WHIP); its session ends so its next POST is not refused as
            // a duplicate publisher while the dead one holds the stream.
            mediaStallMs: int(env.OPENRE_WEBRTC_MEDIA_STALL_MS, 20000),
            // mediasoup: one Worker per process (more only if OPENRE_MEDIASOUP_WORKERS says so), one
            // Router per session. announcedIp (MEDIASOUP_ANNOUNCED_IP) is required in production: the
            // public address candidates are advertised with, without which remote WebRTC clients cannot
            // reach the worker. Never Live's 10000–10100 range.
            media: {
                listenIp: env.MEDIASOUP_LISTEN_IP || env.OPENRE_MEDIASOUP_LISTEN_IP || '0.0.0.0',
                announcedIp: env.MEDIASOUP_ANNOUNCED_IP || env.OPENRE_MEDIASOUP_ANNOUNCED_IP || '',
                minPort: int(env.OPENRE_MEDIASOUP_MIN_PORT, 10200),
                maxPort: int(env.OPENRE_MEDIASOUP_MAX_PORT, 10300),
                workers: Math.max(1, int(env.OPENRE_MEDIASOUP_WORKERS, 1)),
                // Same codec set Live's SFU offers (server/streaming/webrtc-sfu.js + config.js).
                mediaCodecs: [
                    { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
                    { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: { 'x-google-start-bitrate': 2500 } },
                    { kind: 'video', mimeType: 'video/H264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f', 'level-asymmetry-allowed': 1 } },
                ],
            },
            // Live thumbnails come from the source the worker owns (decision 4): a frame grabbed every
            // interval from a short-lived consumer, uploaded to Media and carried on the session state
            // and its events as thumbnail_url.
            thumbnails: {
                enabled: env.OPENRE_THUMBNAILS !== 'off',
                intervalMs: int(env.OPENRE_THUMBNAIL_INTERVAL_MS, 30000),
                width: int(env.OPENRE_THUMBNAIL_WIDTH, 640),
                // Namespace the object is uploaded under in Media (grant media.object.upload ns live).
                namespace: env.OPENRE_THUMBNAIL_NS || 'live',
            },
        },

        // ── Workers, leases, generations ────────────────────────
        workers: {
            heartbeatMs: int(env.OPENRE_WORKER_HEARTBEAT_MS, 2000),
            // A worker (and every session it owns) is lost when it has not heartbeated this long.
            leaseMs: int(env.OPENRE_WORKER_LEASE_MS, 15000),
            // A person's own machine silent for two beats is not given a new place, and does not make a place wait for
            // it, whatever its lease says. Its lease stays leaseMs: OpenVibe.Link stops its senders itself at lease − 2
            // beats (11 s) after its last answered heartbeat, so a shorter lease would let a 10 s hiccup at home end its
            // places, and we may give them to another sender only after that.
            ownFreshMs: 2 * int(env.OPENRE_WORKER_HEARTBEAT_MS, 2000),
            // A draining worker keeps its sessions at most this long, then ends them (the encoder
            // reconnects and lands on the newest generation). Plan §15.10 "explicit maximum-lifetime".
            drainMaxMs: int(env.OPENRE_DRAIN_MAX_MS, 24 * 60 * 60 * 1000),
            coordinatorIntervalMs: int(env.OPENRE_COORDINATOR_INTERVAL_MS, 1000),
            restreamPollMs: int(env.OPENRE_RESTREAM_POLL_MS, 1000),
        },

        // ── Restream outputs ────────────────────────────────────
        outputs: {
            ffmpegPath: env.OPENRE_FFMPEG_PATH || 'ffmpeg',
            // Static OpenSSL ffmpeg for rtmps:// (GnuTLS rekeying issue, same as Live).
            ffmpegOpenSslPath: env.OPENRE_FFMPEG_OPENSSL_PATH || '',
            maxPerStream: int(env.OPENRE_MAX_DESTINATIONS, 10),
            // A stream that runs on its owner's own machine (where: own) has no number of places from us; this only
            // stops a runaway script from writing rows without end.
            maxPerOwnStream: int(env.OPENRE_OWN_MAX_DESTINATIONS, 500),
            // Own machines (OpenVibe.Link, worker kind restream-own): off until switched on.
            ownMachines: bool(env.OPENRE_OWN_MACHINES, false),
            // Each place in its own shape, fully: the API's `shape` object { kind, fit, x, y }, blurred sides, and the
            // page proposing the shape a platform likes. Off: `shape` is the word it always was.
            shapes: bool(env.OPENRE_SHAPES, false),
            // With shapes on: how many shape encodes our restream worker runs at once (places of one shape and size share
            // one); a place of another shape waits, in words, and is never sent in another shape.
            shapesRoom: Math.max(0, int(env.OPENRE_SHAPES_ROOM, 2)),
            shapesRoomRetryMs: 5000,
            // A where: own stream with own_fallback on: how long a place waits, with none of the owner's machines ready,
            // before OpenVibe's server takes it over (at most maxPerStream places of a session).
            ownTakeoverMs: int(env.OPENRE_OWN_TAKEOVER_MS, 10000),
            // SSRF: destinations may not point at loopback/private/link-local addresses unless
            // this is on (tests; a LAN restream box). Checked on write and again before ffmpeg.
            allowPrivateHosts: bool(env.OPENRE_DEST_ALLOW_PRIVATE, false),
            logsPerOutput: int(env.OPENRE_OUTPUT_LOG_LIMIT, 200),
            // Backoff, circuit breaker and live-ack timings (ported from Live's restream manager).
            restartBaseMs: int(env.OPENRE_RESTART_BASE_MS, 5000),
            restartMaxMs: int(env.OPENRE_RESTART_MAX_MS, 120000),
            maxRestarts: int(env.OPENRE_MAX_RESTARTS, 30),
            rapidCrashMs: int(env.OPENRE_RAPID_CRASH_MS, 5000),
            rapidCrashGiveUp: int(env.OPENRE_RAPID_CRASH_GIVEUP, 4),
            liveAckTimeoutMs: int(env.OPENRE_LIVE_ACK_TIMEOUT_MS, 20000),
            stableMs: int(env.OPENRE_STABLE_MS, 30000),
            startDelayMs: int(env.OPENRE_OUTPUT_START_DELAY_MS, 3000),
        },

        // ── Events (OpenVibe.Events through the SDK outbox) ─────
        events: {
            url: trim(env.EVENTS_URL || ''),
            // Relay runs in the session coordinator. Off when EVENTS_URL or the client secret is
            // missing: rows still commit with every change and wait for the relay.
            publish: env.EVENTS_PUBLISH !== 'off',
            intervalMs: int(env.EVENTS_RELAY_INTERVAL_MS, 1000),
            // Account export and deletion (server/account-data.js): Events signs what it delivers to /internal/events
            // with this secret (a comma list while it rotates). Unset: the route answers 503 and nothing subscribes.
            secrets: list(env.OPENRE_EVENTS_SECRET, []),
        },

        // ── Chat of outside platforms (server/chat/relay.js) ────
        // Off until Live's own relay is switched off for the same channels (design: one system, step ORRELAY),
        // so a line is never relayed twice. On: the coordinator reads the chat of every destination whose owner
        // switched chat_read on, and sends each line to OpenVibe.Events.
        chat: {
            enabled: bool(env.OPENRE_CHAT_RELAY, false),
            // Live's backoff: 5 s, ×1.5 each failure, at most 60 s.
            reconnectBaseMs: int(env.OPENRE_CHAT_RECONNECT_BASE_MS, 5000),
            reconnectMaxMs: int(env.OPENRE_CHAT_RECONNECT_MAX_MS, 60000),
            // Lines per destination per minute sent on; the rest are counted as held back (a raid must not flood
            // the outbox).
            maxLinesPerMinute: int(env.OPENRE_CHAT_MAX_LINES_PER_MINUTE, 600),
            // The platforms read (twitch, kick, youtube, owncast, peertube, goodgame, rumble, zap-stream, twitcasting). Kick and YouTube only once Live stops reading them itself.
            platforms: list(env.OPENRE_CHAT_PLATFORMS, ['twitch']).map((p) => p.toLowerCase()),
            // TwitCasting's chat is read as this server's app (server/chat/twitcasting.js): without both, it is not offered.
            twitcasting: { clientId: env.TWITCASTING_CLIENT_ID || '', clientSecret: env.TWITCASTING_CLIENT_SECRET || '' },
            // zap.stream destinations that name the streamer's npub (server/chat/zapstream.js): an npub alone is read on
            // these relays (an nprofile brings its own; none: an npub alone is refused), and these publishers' live
            // events may name the streamer Host without a NIP-53 proof (zap.stream's own key). Both empty by default.
            zapStream: {
                relays: list(env.OPENRE_CHAT_ZAPSTREAM_RELAYS, []),
                publishers: list(env.OPENRE_CHAT_ZAPSTREAM_PUBLISHERS, []).map((k) => k.toLowerCase()).filter((k) => /^[0-9a-f]{64}$/.test(k)),
            },
            // One chat everywhere (server/chat/relay-out.js): lines Chat cleared go to the stream's other platforms
            // whose destination has chat_write on. Off until Live's switch and Chat's answer are both there.
            relayOut: bool(env.OPENRE_CHAT_RELAY_OUT, false),
            // A paid line's amount_minor in ISO 4217's digits (IDR 50,000 is 5000000), openre.chat.message version 2
            // (server/chat/paid.js forChat). Off: in Intl's digits, version 1 (IDR 50,000 is 50000), as Chat main reads
            // it. On only in the hour Chat's reader of ISO 4217 digits goes out (OpenVibe.Chat #1367), never before.
            paidIso4217: bool(env.OPENRE_CHAT_PAID_ISO4217, false),
            // Of YouTube's 10,000 quota units a day (shared by every stream here, with reading chat and viewer counts),
            // what writing lines may use: 20 a line, so 150 lines a day by default, gathered when busy.
            youtubeUnits: int(env.OPENRE_CHAT_YOUTUBE_UNITS, 3000),
            // Ban once (server/chat/moderation.js): a ban, time-out or lift carried to the streamer's connected
            // platforms. Off until Live's Go live switch and Chat's moderators call it; needs OPENRE_ACCOUNTS.
            moderation: bool(env.OPENRE_CHAT_MODERATION, false),
            // How often GET /api/v1/streams/:id/chat looks for new lines of the relay (the outbox it wrote them to).
            feedPollMs: int(env.OPENRE_CHAT_FEED_POLL_MS, 1000),
        },

        // ── Everybody plays (server/polls.js) ───────────────────
        // Off until Live's Go live panel has its switch: a streamer's poll counted from every chat the relay reads
        // (OPENRE_CHAT_RELAY) and from OpenVibe's button.
        // anons: at most this many anons (people on OpenVibe without an account) counted a poll, so one caller cannot
        // fill the table; over it a new anon's vote is refused with 429.
        polls: { enabled: bool(env.OPENRE_POLLS, false), anons: Math.max(0, int(env.OPENRE_POLL_ANONS, 2000)) },
        // Who came from where (server/audience.js): what each place brought to a live session, counted a minute. Off by
        // default; on, the coordinator samples each live session's places and the API answers /sessions/:id/audience.
        whoCame: { enabled: bool(env.OPENRE_AUDIENCE, false) },

        // ── Connected accounts (server/accounts) ────────────────
        // Off until Live's Go live panel links here: then a person connects Twitch or Kick once, with the platform's
        // own sign-in, and the chat relay writes as that account. Each app's redirect URI is
        // <BASE_URL>/accounts/<platform>/callback; use Live's own Twitch, Kick and Google apps, so the accounts brought
        // over from Live (scripts/accounts-from-live.js) keep renewing. The Google app's consent screen must list
        // youtube.force-ssl and youtube.readonly beside Live's youtube.
        accounts: {
            enabled: bool(env.OPENRE_ACCOUNTS, false),
            twitch: { clientId: env.TWITCH_CLIENT_ID || '', clientSecret: env.TWITCH_CLIENT_SECRET || '' },
            kick: { clientId: env.KICK_CLIENT_ID || '', clientSecret: env.KICK_CLIENT_SECRET || '' },
            youtube: { clientId: env.GOOGLE_CLIENT_ID || '', clientSecret: env.GOOGLE_CLIENT_SECRET || '' },
            // The stream key comes by itself (server/accounts/stream-keys.js): at go-live a Twitch, Kick or YouTube
            // destination with no key typed gets the connected account's. Off until Live's platform-oauth.js stops
            // making YouTube broadcasts for the same channels (one maker a channel).
            keys: bool(env.OPENRE_ACCOUNT_KEYS, false),
        },
        // One title everywhere (server/channel/info.js): the title, category and tags set once in Live's Go live panel
        // go to the streamer's connected Twitch and Kick. Off until Live's switch calls it and Live's own Keep title is
        // off for the same channels (one writer a channel); needs OPENRE_ACCOUNTS.
        channelInfo: { enabled: bool(env.OPENRE_CHANNEL_INFO, false) },

        // ── Raid anywhere (server/raid) ─────────────────────────
        // Off until Live's Go live panel has its switch: then a live streamer picks the next streamer and, after a
        // countdown, OpenVibe's viewers go along, Twitch raids where the target is on Twitch, the other chats get a line.
        raid: {
            enabled: bool(env.OPENRE_RAID, false),
            countdownMs: int(env.OPENRE_RAID_COUNTDOWN_MS, 30000),
        },

        // ── One post when you go live (server/live-post) ───────
        // Off until Live's Go live panel has its switch: then a person connects Mastodon, Bluesky or Nostr and switches
        // each on, and their public streams are posted there once at go-live. Nostr's live events also go to these relays
        // (beside the signer's own); Bluesky's did:plc directory.
        livePost: {
            enabled: bool(env.OPENRE_LIVE_POST, false),
            nostrRelays: list(env.OPENRE_LIVE_POST_NOSTR_RELAYS, []),
            // Nostr connected with chat allowed (the signer asked for sign_event:1311 too): zap.stream chat is written as
            // the streamer (server/chat/zapstream.js). Off until Live's Go live panel asks the person.
            nostrChat: bool(env.OPENRE_LIVE_POST_NOSTR_CHAT, false),
            plcUrl: trim(env.OPENRE_LIVE_POST_PLC_URL || 'https://plc.directory'),
        },

        // ── Recording requests (OpenVibe.Media) ─────────────────
        media: {
            url: trim(env.MEDIA_URL || 'http://127.0.0.1:4100'),
            // The Media tenant the recording is filed under. 'live' keeps VODs in the Live
            // channel's gallery (Media still finalises and owns the object, ADR-006).
            appId: env.MEDIA_APP_ID || 'live',
            // Requests carry OpenRestream's Network service token (audience openvibe.media; grant
            // media.object.upload, namespace live). The shared tenant key is gone (C-42).
            enabled: env.OPENRE_RECORDING !== 'off',
            startDelayMs: int(env.OPENRE_RECORDING_START_DELAY_MS, 2000),
            // A record-only stream (record_to 'videos') files its recordings in OpenVibe.Video's tenant instead, as the
            // owner's private video (grant media.object.upload, namespace media-hub); MediaHub picks each one up when
            // Media says it is ready.
            videosAppId: env.OPENRE_VIDEOS_MEDIA_APP || 'media-hub',
        },

        // ── Always on: a stream's reruns while nobody is live (server/always-on.js) ──
        alwaysOn: {
            // Off by default: the API answers openre.always_on_off until it is switched on.
            enabled: bool(env.OPENRE_ALWAYS_ON, false),
            // Reruns wait while this many streams (or more) are open on this server: real streams first.
            room: Math.max(0, int(env.OPENRE_ALWAYS_ON_ROOM, 8)),
        },

        // ── Anything in: addresses OpenRestream pulls a stream's picture from (server/sources.js) ──
        sources: {
            // Off by default: the API answers openre.sources_off and no worker pulls anything.
            enabled: bool(env.OPENRE_SOURCES, false),
            // A person's sources, all their streams together.
            max: Math.max(0, int(env.OPENRE_SOURCES_MAX, 5)),
            // From the first byte asked for to knowing the picture: a slower address is let go (wall clock).
            connectMs: Math.max(1000, int(env.OPENRE_SOURCES_CONNECT_MS, 10000)),
            // Sources that must be encoded (not H.264) at once on one ingest worker; copies take no room.
            room: Math.max(0, int(env.OPENRE_SOURCES_ROOM, 2)),
            // Tests only ({ lookup, isAllowed }, set on the loaded config to reach local fakes); never from the environment.
            egress: {},
        },

        // ── Captions on the outside platforms (docs/captions.md, server/captions/) ──
        captions: {
            // Off by default: PUT /api/v1/sessions/:id/captions answers openre.captions_off and no line is kept.
            enabled: bool(env.OPENRE_CAPTIONS, false),
            // Tests only ({ hosts, lookup, isAllowed } for a fake YouTube, set on the loaded config); never from the environment.
            youtube: {},
        },

        // ── Live compatibility (links on the UI only; never a data dependency) ──
        liveUrl: trim(env.OV_LIVE_URL || 'https://openvibe.live'),
        // Where a record-only stream's recordings are watched and edited (links on the UI only).
        videoUrl: trim(env.OV_VIDEO_URL || 'https://openvibe.video'),
    };
}

/**
 * Processes that lease sessions, run transports or call other services refuse to start in a
 * restore drill (OPENRE_DRILL): the coordinator and every transport worker. Throws with code
 * OPENRE_DRILL; entry points print the message and exit before opening the database.
 */
function assertNotDrill(config, what) {
    if (!config || !config.drill) return;
    const err = new Error(`${what} does not run in a restore drill (OPENRE_DRILL is set): it would lease sessions, run transports or call other services. Only openre-api runs in a drill.`);
    err.code = 'OPENRE_DRILL';
    throw err;
}

/** Entry points: print why and exit before the database is opened. */
function exitIfDrill(config, what) {
    try { assertNotDrill(config, what); } catch (err) {
        console.error(`[${what}] ${err.message}`);
        process.exit(1);
    }
}

module.exports = { load, assertNotDrill, exitIfDrill };
