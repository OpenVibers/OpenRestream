'use strict';
/**
 * Restream destinations (per stream definition) and outputs (one destination running inside one
 * session), with health, a circuit breaker and bounded logs.
 *
 * Isolation rule: nothing in this file changes an ingest session. An output that fails, however
 * badly, ends in its own 'failed' row and an openre.output.failed event; the session carries on.
 */
const { newId, isId } = require('../ids');
const { hintOf } = require('../secrets');
const { TYPES } = require('../events');
const { validateDestinationUrl } = require('../destination-url');
const { StoreError, cleanText, parseJson } = require('./definitions');
const { createOutputDeliveries } = require('./output-deliveries');
const { ownAddress } = require('../chat/owncast');
const { watchAddress } = require('../chat/peertube');
const { channelKey } = require('../chat/goodgame');
const { rumbleUrl, ROOM: RUMBLE_ROOM } = require('../chat/rumble');
const { zapRoom } = require('../chat/zapstream');
const { userRef } = require('../chat/twitcasting');
const { OWNCAST_TOKEN } = require('../chat/writers');
const { langOf } = require('../captions/lines');
const { ingestionUrl } = require('../captions/youtube-post');

const PLATFORMS = Object.freeze(['youtube', 'twitch', 'kick', 'owncast', 'peertube', 'goodgame', 'rumble', 'zap-stream', 'twitcasting', 'custom']);
// What a server a person typed the address of keeps as its channel_ref, in the form it is saved (null: not one).
const OWN_REF = { owncast: ownAddress, peertube: watchAddress };
const QUALITY_PRESETS = Object.freeze(['auto', 'low', 'medium', 'high', 'ultra', 'source']);
const ENCODER_PRESETS = Object.freeze(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']);
const { SHAPES, FITS } = require('../../workers/restream/ffmpeg-args');
// The API's words for a shape (OPENRE_SHAPES): 'same' is what the columns call 'as_is'.
const KINDS = Object.freeze(['same', 'upright', 'square']);
const OPEN = "('pending', 'starting', 'live', 'error')";
const KEY_PLATFORMS = "('twitch', 'kick', 'youtube')";
// An output row's stream's where ('server' or 'own'), read with the row so it can say where it runs now.
const RUN_WHERE = `(SELECT sd.run_where FROM ingest_sessions s JOIN stream_definitions sd ON sd.id = s.definition_id WHERE s.id = o.session_id)`;
// None of the stream's owner's machines is ready (sd: the stream; @fresh: the oldest heartbeat still counted, two beats ago:
// a machine silent longer may still hold its lease, but it is not picked and it does not make a place wait).
const NO_MACHINE = `NOT EXISTS (SELECT 1 FROM workers w WHERE w.kind = 'restream-own' AND w.owner_subject = sd.owner_subject AND w.state = 'ready' AND w.heartbeat_at >= @fresh)`;
// A chat's room when the destination names no channel: the owner's connected account's own (YouTube: the channel id;
// Kick: the channel's slug, its name with "-" for "_"; Twitch: the login). A channel_ref that is set always wins.
const CHAT_FROM = `ingest_sessions s JOIN destinations d ON d.definition_id = s.definition_id
    JOIN stream_definitions sd ON sd.id = s.definition_id
    LEFT JOIN connected_accounts ca ON ca.owner_subject = sd.owner_subject AND ca.platform = d.platform AND d.platform IN ${KEY_PLATFORMS}`;
const ROOM_OF_ACCOUNT = `COALESCE(NULLIF(d.channel_ref, ''), CASE d.platform WHEN 'youtube' THEN ca.account_id WHEN 'kick' THEN REPLACE(ca.login, '_', '-') ELSE ca.login END)`;
const { RETRY_MS: KEY_RETRY_MS } = require('../accounts/stream-keys');
// Always on (workers/rerun-sessions.js): the session `s` plays a recording again (media_info.source 'rerun').
const RERUN = `COALESCE(NULLIF(s.media_info, '')::jsonb ->> 'source', '') = 'rerun'`;
// Whether a row (platform, server_url, rerun) of a session may use its destination: a live stream anywhere, a rerun only
// where the platform's catalogue entry allows reruns. The catalogue is read here, not at the top: it reads this file's
// list of platforms.
const carries = (r) => !r.rerun || require('../catalogue').rerunsOf(r).allowed;
// The row as its callers knew it, without the columns carries() needed.
const bare = ({ server_url: _u, rerun: _r, ...rest }) => rest;

function createOutputs({ db, config, events, clock, box, definitions, sessions, accounts = null }) {
    const now = () => clock.now();
    const delivery = createOutputDeliveries({ db, config, clock });
    // Captions on the other platforms (docs/captions.md): off, a destination neither takes nor answers its switch.
    const captionsOn = Boolean(config.captions && config.captions.enabled);
    const zapOpts = { relays: (config.chat && config.chat.zapStream && config.chat.zapStream.relays) || [] };
    const q = {
        getDest: db.prepare('SELECT * FROM destinations WHERE id = ?'),
        chatTokenOf: db.prepare("SELECT chat_token_enc FROM destinations WHERE id = ? AND platform = 'owncast'"),
        chatUrlOf: db.prepare("SELECT chat_url_enc FROM destinations WHERE id = ? AND platform = 'rumble'"),
        destsOf: db.prepare('SELECT * FROM destinations WHERE definition_id = ? ORDER BY created_at'),
        countOf: db.prepare('SELECT COUNT(*) AS n FROM destinations WHERE definition_id = ?'),
        deleteDest: db.prepare('DELETE FROM destinations WHERE id = ?'),
        getOut: db.prepare(`SELECT o.*, ${RUN_WHERE} AS run_where FROM outputs o WHERE o.id = ?`),
        lockOut: db.prepare('SELECT * FROM outputs WHERE id = ? FOR UPDATE'),
        outBySessionDest: db.prepare('SELECT * FROM outputs WHERE session_id = ? AND destination_id = ?'),
        outsOfSession: db.prepare(`SELECT o.*, ${RUN_WHERE} AS run_where FROM outputs o WHERE o.session_id = ? ORDER BY o.created_at`),
        insertOut: db.prepare(`INSERT INTO outputs (id, session_id, destination_id, desired, state, created_at, updated_at)
            VALUES (?, ?, ?, 'run', 'pending', ?, ?)`),
        pendingUnassigned: db.prepare(`SELECT o.* FROM outputs o JOIN ingest_sessions s ON s.id = o.session_id
            JOIN stream_definitions sd ON sd.id = s.definition_id
            WHERE o.desired = 'run' AND o.state = 'pending' AND o.worker_id IS NULL AND s.state = 'live' AND (sd.run_where = 'server' OR o.taken_at IS NOT NULL)
            ORDER BY o.created_at`),
        // Outputs of streams that run on their owner's own machine wait for one of that person's machines.
        pendingOwn: db.prepare(`SELECT o.id, sd.owner_subject FROM outputs o JOIN ingest_sessions s ON s.id = o.session_id
            JOIN stream_definitions sd ON sd.id = s.definition_id
            WHERE o.desired = 'run' AND o.state = 'pending' AND o.worker_id IS NULL AND s.state = 'live' AND sd.run_where = 'own' AND o.taken_at IS NULL
            ORDER BY o.created_at`),
        // Waiting places of where: own streams with own_fallback on, with no machine of their owner ready: each session's
        // in the order of its places.
        waitingForTakeover: db.prepare(`SELECT o.id, o.session_id, o.updated_at, o.ever_live FROM outputs o JOIN ingest_sessions s ON s.id = o.session_id JOIN stream_definitions sd ON sd.id = s.definition_id
            JOIN destinations d ON d.id = o.destination_id
            WHERE o.desired = 'run' AND o.state = 'pending' AND o.worker_id IS NULL AND o.taken_at IS NULL AND s.state = 'live'
              AND sd.run_where = 'own' AND sd.own_fallback = 1 AND ${NO_MACHINE}
            ORDER BY o.session_id, d.created_at, d.id`),
        // What one machine carries: its open outputs, and only those of streams its own person owns.
        ownFor: db.prepare(`SELECT o.*, s.state AS session_state FROM outputs o JOIN ingest_sessions s ON s.id = o.session_id
            JOIN stream_definitions sd ON sd.id = s.definition_id
            WHERE o.worker_id = ? AND sd.owner_subject = ? AND o.state IN ${OPEN} ORDER BY o.created_at`),
        assign: db.prepare("UPDATE outputs SET worker_id = ?, worker_generation = ?, updated_at = ? WHERE id = ? AND worker_id IS NULL AND state = 'pending'"),
        // To a person's machine: in the same statement, the machine is still ready and its person owns the stream.
        assignOwn: db.prepare(`UPDATE outputs SET worker_id = @w, worker_generation = @g, updated_at = @now
            WHERE id = @id AND worker_id IS NULL AND state = 'pending' AND EXISTS (
                SELECT 1 FROM workers w JOIN ingest_sessions s ON s.id = outputs.session_id JOIN stream_definitions sd ON sd.id = s.definition_id
                WHERE w.id = @w AND w.kind = 'restream-own' AND w.state = 'ready' AND w.owner_subject = sd.owner_subject AND sd.run_where = 'own')
                AND taken_at IS NULL`),
        // To our server, when the machine went away: still no worker, waited long enough (a place that was live waits
        // for nothing: it is empty now), still no machine of the owner ready and the stream still wants it, all in the
        // one statement.
        takeOver: db.prepare(`UPDATE outputs SET worker_id = @w, worker_generation = @g, taken_at = @now, updated_at = @now
            WHERE id = @id AND worker_id IS NULL AND state = 'pending' AND taken_at IS NULL AND (ever_live = 1 OR updated_at <= @since) AND EXISTS (
                SELECT 1 FROM ingest_sessions s JOIN stream_definitions sd ON sd.id = s.definition_id
                WHERE s.id = outputs.session_id AND s.state = 'live' AND sd.run_where = 'own' AND sd.own_fallback = 1 AND ${NO_MACHINE})`),
        // After one failed machine (its lease ran out while it was sending the place) the next try is our server, not
        // another machine of the person: the same write, without the wait and without asking for the other machines.
        takeOverFailed: db.prepare(`UPDATE outputs SET worker_id = @w, worker_generation = @g, taken_at = @now, updated_at = @now
            WHERE id = @id AND worker_id IS NULL AND state = 'pending' AND desired = 'run' AND taken_at IS NULL AND EXISTS (
                SELECT 1 FROM ingest_sessions s JOIN stream_definitions sd ON sd.id = s.definition_id
                WHERE s.id = outputs.session_id AND s.state = 'live' AND sd.run_where = 'own' AND sd.own_fallback = 1)`),
        // The places a machine was sending (it had started them), in the order of their session's places.
        sending: db.prepare(`SELECT o.id, o.session_id FROM outputs o JOIN destinations d ON d.id = o.destination_id
            WHERE o.worker_id = ? AND o.desired = 'run' AND o.state IN ('starting', 'live', 'error') ORDER BY o.session_id, d.created_at, d.id`),
        // One session's places in their order (d.created_at, d.id, as placesOf): the failed rows of several machines
        // are put back in this order before the cap is applied.
        sessionOrder: db.prepare(`SELECT o.id FROM outputs o JOIN destinations d ON d.id = o.destination_id
            WHERE o.session_id = ? ORDER BY d.created_at, d.id`),
        // What runs where for one person: the open places of their where: own streams' live sessions.
        placesOf: db.prepare(`SELECT o.*, s.definition_id AS stream_id, sd.run_where FROM outputs o JOIN ingest_sessions s ON s.id = o.session_id
            JOIN stream_definitions sd ON sd.id = s.definition_id JOIN destinations d ON d.id = o.destination_id
            WHERE sd.owner_subject = ? AND sd.run_where = 'own' AND s.state = 'live' AND o.state IN ${OPEN} ORDER BY s.id, d.created_at, d.id`),
        forWorker: db.prepare(`SELECT * FROM outputs WHERE worker_id = ? AND state IN ${OPEN}`),
        unassign: db.prepare("UPDATE outputs SET worker_id = NULL, worker_generation = NULL, updated_at = ? WHERE id = ? AND state = 'pending'"),
        release: db.prepare(`UPDATE outputs SET worker_id = NULL, worker_generation = NULL, state = 'pending', updated_at = ?
            WHERE worker_id = ? AND state IN ${OPEN} AND desired = 'run'`),
        handBack: db.prepare(`UPDATE outputs SET worker_id = NULL, worker_generation = NULL, state = 'pending', updated_at = ?
            WHERE id = ? AND worker_id = ? AND delivery_epoch = ? AND state IN ${OPEN} AND desired = 'run'`),
        stopOrphans: db.prepare(`UPDATE outputs SET state = 'stopped', ended_at = ?, updated_at = ?
            WHERE state IN ${OPEN} AND (desired = 'stop' AND (worker_id IS NULL OR worker_id IN (SELECT id FROM workers WHERE state IN ('stopped', 'lost'))))`),
        insertLog: db.prepare('INSERT INTO output_logs (output_id, destination_id, level, message, at) VALUES (?, ?, ?, ?, ?)'),
        pruneLogs: db.prepare(`DELETE FROM output_logs WHERE id IN (SELECT id FROM output_logs WHERE destination_id = ? AND
            (output_id IS NOT DISTINCT FROM ? OR output_id = ?) ORDER BY id DESC LIMIT ALL OFFSET ?)`),
        logsOfOutput: db.prepare('SELECT level, message, at FROM output_logs WHERE output_id = ? ORDER BY id DESC LIMIT ?'),
        // What the chat relay reads: each enabled destination with chat_read on, of a live session, and its room: the
        // channel it names, else (Twitch, Kick, YouTube) the owner's own connected account's channel (ROOM_OF_ACCOUNT).
        // Rumble's is its sealed Live Stream API address, never in a room: the room only says one is saved.
        // A rerun reads and writes chat only where it goes (carries): a platform it does not go to shows the streamer offline.
        chatTargets: db.prepare(`SELECT * FROM (SELECT s.id AS session_id, s.definition_id AS stream_id, d.id AS destination_id, d.platform,
                d.server_url, ${RERUN} AS rerun, CASE WHEN d.platform <> 'rumble' THEN ${ROOM_OF_ACCOUNT} WHEN d.chat_url_enc IS NOT NULL THEN '${RUMBLE_ROOM}' END AS room
            FROM ${CHAT_FROM} WHERE s.state = 'live' AND d.enabled = 1 AND d.chat_read = 1) t WHERE room IS NOT NULL ORDER BY session_id, destination_id`),
        // Where one chat everywhere writes: each enabled destination of a live session with chat_write on, and every
        // Twitch, Kick and YouTube one (chat_write false there: only lines said on OpenVibe, which Chat sends only while the
        // streamer has one chat everywhere on). The room as above; null when neither names one (the relay then says
        // which account to connect, and writes nothing).
        chatWriteTargets: db.prepare(`SELECT s.id AS session_id, s.definition_id AS stream_id, d.id AS destination_id, d.platform,
                ${ROOM_OF_ACCOUNT} AS room, d.chat_write, d.server_url, ${RERUN} AS rerun
            FROM ${CHAT_FROM} WHERE s.state = 'live' AND d.enabled = 1 AND (d.chat_write = 1 OR d.platform IN ${KEY_PLATFORMS})
            ORDER BY s.id, d.id`),
        logsOfDest: db.prepare('SELECT output_id, level, message, at FROM output_logs WHERE destination_id = ? ORDER BY id DESC LIMIT ?'),
        // Whose key the owner's account gives at go-live: on, not held, of a live session, with no typed key; each go-live
        // once, and again after KEY_RETRY_MS while it still has none.
        // A rerun asks only for the keys of the places it goes to (carries): no key is read, and no YouTube broadcast made,
        // for a place that stays offline during it.
        keyTargets: db.prepare(`SELECT s.id AS session_id, s.definition_id AS stream_id, d.id AS destination_id, d.platform, d.channel_ref AS room,
                sd.title, sd.playback_visibility AS privacy, d.server_url, ${RERUN} AS rerun
            FROM ingest_sessions s JOIN destinations d ON d.definition_id = s.definition_id JOIN stream_definitions sd ON sd.id = s.definition_id
            WHERE s.state = 'live' AND sd.record_to IS NULL AND d.enabled = 1 AND d.hold_reason IS NULL AND d.platform IN ${KEY_PLATFORMS}
              AND (d.stream_key_enc IS NULL OR d.key_source = 'account')
              AND (d.key_session IS DISTINCT FROM s.id OR (d.stream_key_enc IS NULL AND d.key_tried_at < @retry)) ORDER BY s.id, d.id`),
        keylessOf: db.prepare(`SELECT d.definition_id AS stream_id, d.platform, d.channel_ref AS room, sd.owner_subject FROM destinations d
            JOIN stream_definitions sd ON sd.id = d.definition_id
            WHERE d.definition_id = ? AND sd.record_to IS NULL AND d.enabled = 1 AND d.hold_reason IS NULL AND d.stream_key_enc IS NULL
              AND d.platform IN ${KEY_PLATFORMS} AND (d.key_note IS NULL OR d.key_session IS DISTINCT FROM (SELECT s.id FROM ingest_sessions s
                WHERE s.definition_id = d.definition_id AND s.state = 'live' ORDER BY s.created_at DESC LIMIT 1))`),
    };

    // ── Destinations ──────────────────────────────────────────

    function publicDest(d) {
        if (!d) return null;
        return {
            id: d.id,
            stream_id: d.definition_id,
            platform: d.platform,
            channel_ref: d.channel_ref || null,
            name: d.name,
            server_url: d.server_url,
            transport: /^srt:\/\//i.test(d.server_url) ? 'srt' : 'rtmp',
            has_stream_key: Boolean(d.stream_key_enc),
            stream_key_hint: d.key_hint ? `****${d.key_hint}` : null,
            // Where the key came from ('typed', or 'account': the owner's connected account at go-live), and what the
            // connection did not allow, in plain words (server/accounts/stream-keys.js). Never the key.
            stream_key_from: d.stream_key_enc ? (d.key_source === 'account' ? 'account' : 'typed') : null,
            stream_key_note: d.key_note || null,
            has_srt_passphrase: Boolean(d.srt_passphrase_enc),
            // Owncast: an access token to write in its chat is kept (sealed, never shown).
            has_chat_token: Boolean(d.chat_token_enc),
            // Rumble: the Live Stream API address its chat is read at is kept (sealed, never shown).
            has_chat_url: Boolean(d.chat_url_enc),
            // Captions (OPENRE_CAPTIONS): on or off, the language of the lines, and whether YouTube's captions ingestion
            // URL is kept (sealed, never shown; with it YouTube gets the lines by POST, else in the video).
            ...(captionsOn ? { captions: Boolean(d.captions), captions_lang: d.captions_lang || null, has_captions_url: Boolean(d.captions_url_enc) } : {}),
            srt_latency_ms: d.srt_latency_ms,
            enabled: Boolean(d.enabled),
            auto_start: Boolean(d.auto_start),
            chat_read: Boolean(d.chat_read),
            chat_write: Boolean(d.chat_write),
            quality_preset: d.quality_preset,
            custom_video_bitrate: d.custom_video_bitrate,
            custom_audio_bitrate: d.custom_audio_bitrate,
            custom_fps: d.custom_fps,
            custom_encoder_preset: d.custom_encoder_preset,
            shape: config.outputs.shapes ? shapeObject(d) : d.shape || 'as_is',
            crop_x: d.crop_x == null ? null : Number(d.crop_x),
            hold_reason: d.hold_reason,
            consecutive_failures: d.consecutive_failures,
            cooldown_until: d.cooldown_until ? new Date(d.cooldown_until).toISOString() : null,
            cooldown_ms: cooldownMs(d),
            last_error: d.last_error,
            last_failed_at: d.last_failed_at ? new Date(d.last_failed_at).toISOString() : null,
            created_at: new Date(d.created_at).toISOString(),
            updated_at: new Date(d.updated_at).toISOString(),
        };
    }

    /** A destination's shape as the API answers it with OPENRE_SHAPES: x and y from 0 to 1, the middle when never placed. */
    function shapeObject(d) {
        const at = (v) => (v == null ? 0.5 : Number(v) / 100);
        return { kind: d.shape === 'upright' || d.shape === 'square' ? d.shape : 'same', fit: FITS.includes(d.shape_fit) ? d.shape_fit : 'crop', x: at(d.crop_x), y: at(d.crop_y) };
    }

    /**
     * The `shape` object to columns, each key on its own: a key left out keeps what is saved (the middle and 'crop' on a
     * new place). x and y are numbers from 0 (left, top) to 1 (right, bottom), kept to a hundredth; null is the middle.
     */
    function shapeColumns(s) {
        const bad = (msg) => new StoreError(400, 'openre.invalid_field', msg);
        const extra = Object.keys(s).filter((k) => !['kind', 'fit', 'x', 'y'].includes(k));
        if (extra.length) throw bad(`shape has kind, fit, x and y, not ${extra.join(', ')}`);
        const f = {};
        if (s.kind !== undefined) {
            if (!KINDS.includes(s.kind)) throw bad(`shape.kind must be one of ${KINDS.join(', ')}`);
            f.shape = s.kind === 'same' ? 'as_is' : s.kind;
        }
        if (s.fit !== undefined) {
            if (!FITS.includes(s.fit)) throw bad(`shape.fit must be one of ${FITS.join(', ')}`);
            f.shape_fit = s.fit;
        }
        for (const [k, col] of [['x', 'crop_x'], ['y', 'crop_y']]) {
            if (s[k] === undefined) continue;
            if (s[k] !== null && !(typeof s[k] === 'number' && s[k] >= 0 && s[k] <= 1)) throw bad(`shape.${k} is a number from 0 to 1, or null for the middle`);
            f[col] = s[k] === null ? null : Math.round(s[k] * 100);
        }
        return f;
    }

    function cooldownMs(d) {
        return d && d.cooldown_until && d.cooldown_until > now() ? d.cooldown_until - now() : 0;
    }

    const intIn = (v, lo, hi) => {
        if (v === null || v === '') return null;
        const n = parseInt(v, 10);
        return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
    };

    /** Validate and map API input to columns. Secrets are sealed here and never read back out. */
    function destFields(input, { creating, platform: basePlatform = null }) {
        const f = {};
        if (creating || input.platform !== undefined) {
            if (!PLATFORMS.includes(input.platform)) throw new StoreError(400, 'openre.invalid_platform', `platform must be one of ${PLATFORMS.join(', ')}`);
            f.platform = input.platform;
        }
        // The platform channel this destination feeds, for its live viewer count (12-16). Optional: without
        // it the count is honestly unknown (viewers:null), never guessed from the RTMP key or the name.
        if ('channel_ref' in input) {
            const platform = f.platform || basePlatform;
            const own = OWN_REF[platform];
            const raw = cleanText(input.channel_ref, own ? 200 : platform === 'zap-stream' ? 1000 : 64, '');
            if (!raw) f.channel_ref = null;
            // Owncast: the server's web address; PeerTube: the live's watch address (server/chat/owncast.js, peertube.js).
            // Longer than 200, as typed or as saved (a name in other letters grows as punycode), is refused, not cut: a
            // cut address could name somebody else's server, and the chat events carry it as their room (200 at most).
            else if (own && String(input.channel_ref).trim().length <= 200 && (own(raw) || '').length <= 200 && own(raw)) f.channel_ref = own(raw);
            else if (platform === 'twitch' && /^[a-z0-9_]{1,25}$/i.test(raw)) f.channel_ref = raw.toLowerCase();
            else if (platform === 'kick' && /^[a-z0-9_-]{1,40}$/i.test(raw)) f.channel_ref = raw.toLowerCase();
            else if (platform === 'youtube' && /^UC[a-zA-Z0-9_-]{8,}$/.test(raw)) f.channel_ref = raw;
            else if (platform === 'goodgame' && channelKey(raw)) f.channel_ref = channelKey(raw);
            // zap.stream: the stream's naddr, or the streamer's npub (followed to their live stream), saved again with the
            // public wss relays that fit 200 (server/chat/zapstream.js); an npub alone takes OPENRE_CHAT_ZAPSTREAM_RELAYS.
            else if (platform === 'zap-stream' && zapRoom(raw, zapOpts)) f.channel_ref = zapRoom(raw, zapOpts);
            else if (platform === 'twitcasting' && userRef(raw)) f.channel_ref = userRef(raw);
            else throw new StoreError(400, 'openre.invalid_channel_ref',
                platform === 'youtube' ? 'channel_ref for youtube is the channel id (UC…), or empty'
                : platform === 'twitch' ? 'channel_ref for twitch is the channel login (letters, digits, _), or empty'
                : platform === 'kick' ? 'channel_ref for kick is the channel slug, or empty'
                : platform === 'owncast' ? 'channel_ref for owncast is the web address of your Owncast server (https://, a public server), or empty'
                : platform === 'peertube' ? 'channel_ref for peertube is the watch address of your live (https://your-server/w/…, a public server), or empty'
                : platform === 'goodgame' ? 'channel_ref for goodgame is the channel name from its address (goodgame.ru/<name>), or empty'
                : platform === 'zap-stream' ? `channel_ref for zap-stream is the stream's address (naddr1… or https://zap.stream/naddr1…) naming a public wss relay, or the streamer's ${zapOpts.relays.length ? 'npub1… or ' : ''}nprofile1… naming one, or empty`
                : platform === 'twitcasting' ? 'channel_ref for twitcasting is your user id from its address (twitcasting.tv/<id>), or empty'
                : 'channel_ref is not used for custom destinations');
        } else if (f.platform && basePlatform && f.platform !== basePlatform) {
            // A platform change without a new channel: the old platform's channel names nobody on the new one (a Twitch
            // login read as a Kick slug would count someone else's viewers), so it is cleared.
            f.channel_ref = null;
        }
        if (input.name !== undefined) f.name = cleanText(input.name, 80, '') || null;
        if (creating || input.server_url !== undefined) {
            const v = validateDestinationUrl(input.server_url, { allowPrivate: config.outputs.allowPrivateHosts });
            if (!v.ok) throw new StoreError(400, 'openre.invalid_destination_url', v.error);
            f.server_url = v.value;
        }
        if (input.stream_key !== undefined && input.stream_key !== '__keep__') {
            const key = input.stream_key == null ? '' : String(input.stream_key).trim();
            if (key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) throw new StoreError(400, 'openre.invalid_stream_key', 'stream key must be at most 512 characters without spaces');
            f.stream_key_enc = key ? box.seal(key) : null;
            f.key_hint = key ? hintOf(key) : null;
            // A typed key always wins over one from the account; an emptied one lets the account give it again.
            Object.assign(f, { key_source: null, key_session: null, key_note: null, key_tried_at: null });
        }
        // Owncast's access token for writing in its chat, sealed as the key is; another platform keeps none.
        if (input.chat_token !== undefined && input.chat_token !== '__keep__') {
            const token = input.chat_token == null ? '' : String(input.chat_token).trim();
            if (token && (f.platform || basePlatform) !== 'owncast') throw new StoreError(400, 'openre.invalid_field', 'chat_token is only for owncast destinations');
            if (token && !OWNCAST_TOKEN.test(token)) throw new StoreError(400, 'openre.invalid_field', 'chat_token is the access token from Owncast\'s admin (Integrations, Access tokens)');
            f.chat_token_enc = token ? box.seal(token) : null;
        } else if (f.platform && basePlatform === 'owncast' && f.platform !== 'owncast') f.chat_token_enc = null;
        // Rumble's Live Stream API address, to read its chat: a secret (it shows the streamer's followers and subs), sealed
        // as the key is; another platform keeps none.
        if (input.chat_url !== undefined && input.chat_url !== '__keep__') {
            const raw = input.chat_url == null ? '' : String(input.chat_url).trim();
            if (raw && (f.platform || basePlatform) !== 'rumble') throw new StoreError(400, 'openre.invalid_field', 'chat_url is only for rumble destinations');
            if (raw && !rumbleUrl(raw)) throw new StoreError(400, 'openre.invalid_field', 'chat_url is the Live Stream API address from rumble.com/account/livestream-api (https://rumble.com/…)');
            f.chat_url_enc = raw ? box.seal(rumbleUrl(raw)) : null;
        } else if (f.platform && basePlatform === 'rumble' && f.platform !== 'rumble') f.chat_url_enc = null;
        if (captionsOn) Object.assign(f, captionFields(input, f.platform || basePlatform, basePlatform));
        if (input.srt_passphrase !== undefined && input.srt_passphrase !== '__keep__') {
            const p = input.srt_passphrase == null ? '' : String(input.srt_passphrase);
            if (p && (p.length < 10 || p.length > 79)) throw new StoreError(400, 'openre.invalid_srt_passphrase', 'SRT passphrase must be 10–79 characters');
            f.srt_passphrase_enc = p ? box.seal(p) : null;
        }
        if (input.srt_latency_ms !== undefined) f.srt_latency_ms = intIn(input.srt_latency_ms, 20, 8000);
        if (input.enabled !== undefined) f.enabled = input.enabled ? 1 : 0;
        if (input.auto_start !== undefined) f.auto_start = input.auto_start ? 1 : 0;
        // Reading the channel's chat is the owner's choice, off until they switch it on (server/chat/relay.js).
        if (input.chat_read !== undefined) f.chat_read = input.chat_read === true || input.chat_read === 'on' || input.chat_read === 1 ? 1 : 0;
        // Writing other platforms' lines into it too (one chat everywhere), also off until the owner says so.
        if (input.chat_write !== undefined) f.chat_write = input.chat_write === true || input.chat_write === 'on' || input.chat_write === 1 ? 1 : 0;
        if (input.quality_preset !== undefined) {
            if (!QUALITY_PRESETS.includes(input.quality_preset)) throw new StoreError(400, 'openre.invalid_field', `quality_preset must be one of ${QUALITY_PRESETS.join(', ')}`);
            f.quality_preset = input.quality_preset;
        }
        if (input.custom_video_bitrate !== undefined) f.custom_video_bitrate = intIn(input.custom_video_bitrate, 500, 50000);
        if (input.custom_audio_bitrate !== undefined) f.custom_audio_bitrate = intIn(input.custom_audio_bitrate, 32, 512);
        if (input.custom_fps !== undefined) f.custom_fps = intIn(input.custom_fps, 15, 120);
        if (input.custom_encoder_preset !== undefined) f.custom_encoder_preset = ENCODER_PRESETS.includes(input.custom_encoder_preset) ? input.custom_encoder_preset : null;
        if (input.shape !== undefined && config.outputs.shapes && input.shape && typeof input.shape === 'object' && !Array.isArray(input.shape)) {
            Object.assign(f, shapeColumns(input.shape));
        } else if (input.shape !== undefined) {
            if (!SHAPES.includes(input.shape)) throw new StoreError(400, 'openre.invalid_field', `shape must be one of ${SHAPES.join(', ')}`);
            f.shape = input.shape;
        }
        if (input.crop_x !== undefined && f.crop_x === undefined) {
            // A whole number as it stands: 100.5, -0.5 or "25px" is refused, never rounded to another place.
            const given = input.crop_x === null || input.crop_x === '' ? null : String(input.crop_x).trim();
            f.crop_x = given !== null && /^\d{1,3}$/.test(given) ? intIn(given, 0, 100) : null;
            if (f.crop_x === null && given !== null) throw new StoreError(400, 'openre.invalid_field', 'crop_x is where the crop sits, 0 (left) to 100 (right), or empty for the middle');
        }
        return f;
    }

    /**
     * A place's captions (docs/captions.md): `captions` on or off, `captions_lang` the language of the lines it gets (a
     * BCP 47 tag; "en" takes "en-US" too), and for YouTube `captions_url`, its broadcast's captions ingestion URL, sealed
     * as the key is (null removes it; another platform keeps none).
     */
    function captionFields(input, platform, basePlatform) {
        const bad = (msg) => new StoreError(400, 'openre.invalid_field', msg);
        const f = {};
        if (input.captions !== undefined) f.captions = input.captions === true || input.captions === 'on' || input.captions === 1 ? 1 : 0;
        if (input.captions_lang !== undefined) {
            const raw = input.captions_lang == null ? '' : String(input.captions_lang).trim();
            f.captions_lang = raw ? langOf(raw) : null;
            if (raw && !f.captions_lang) throw bad('captions_lang is the language of the lines to send there, such as en or pt-BR');
        }
        if (input.captions_url !== undefined && input.captions_url !== '__keep__') {
            const raw = input.captions_url == null ? '' : String(input.captions_url).trim();
            if (raw && platform !== 'youtube') throw bad('captions_url is only for youtube destinations');
            if (raw && !ingestionUrl(raw)) throw bad('captions_url is the captions ingestion URL YouTube Studio shows for "POST captions to URL" (https://upload.youtube.com/…)');
            f.captions_url_enc = raw ? box.seal(ingestionUrl(raw).href) : null;
        } else if (basePlatform === 'youtube' && platform !== 'youtube') f.captions_url_enc = null;
        return f;
    }

    /**
     * A place with captions on takes them (the catalogue's `captions`) and names its language. A new platform or server
     * that takes none switches them off, unless this same write asks for them: then it is refused with the reason.
     */
    function checkCaptions(row, f, input) {
        if (!captionsOn || !row.captions) return;
        const { ways, why } = require('../catalogue').captionsOf(row);
        if (!ways.length && input.captions === undefined) { f.captions = 0; return; }
        if (!ways.length) throw new StoreError(400, 'openre.captions_not_here', why);
        if (!row.captions_lang) throw new StoreError(400, 'openre.invalid_field', 'captions_lang: the language of the lines to send there, such as en');
    }

    async function createDestination(definitionId, input, { hold_reason = null } = {}) {
        const open = async () => {
            const def = await definitions.get(definitionId);
            if (!def || def.state === 'archived') throw new StoreError(404, 'openre.stream_not_found', 'no such stream definition');
            const max = def.run_where === 'own' ? config.outputs.maxPerOwnStream : config.outputs.maxPerStream;
            if ((await q.countOf.get(definitionId)).n >= max) throw new StoreError(409, 'openre.too_many_destinations', `at most ${max} destinations per stream`);
            return def;
        };
        const f = destFields(input, { creating: true });
        checkCaptions(f, f, input);
        const id = newId('destination', now());
        // The count and the stream's where in the same SERIALIZABLE transaction as the insert: a switch back to our
        // server (at most maxPerStream places) and a new place at the same moment cannot both land.
        return await db.tx(async () => {
            await open();
            const row = { id, definition_id: definitionId, enabled: 1, auto_start: 1, quality_preset: 'auto', ...f, hold_reason, created_at: now(), updated_at: now() };
            if (hold_reason) row.enabled = 0;
            const cols = Object.keys(row);
            await db.prepare(`INSERT INTO destinations (${cols.join(', ')}) VALUES (${cols.map(c => `@${c}`).join(', ')})`).run(row);
            return publicDest(await q.getDest.get(id));
        });
    }

    async function updateDestination(id, input) {
        const d = await q.getDest.get(id);
        if (!d) throw new StoreError(404, 'openre.destination_not_found', 'no such destination');
        const f = destFields(input, { creating: false, platform: d.platform });
        checkCaptions({ ...d, ...f }, f, input);
        // Re-enabling a held destination is an explicit owner decision: the hold is lifted only
        // when its URL now passes the rules (destFields validated any new server_url).
        if (f.enabled === 1 && d.hold_reason) {
            const v = validateDestinationUrl(f.server_url || d.server_url, { allowPrivate: config.outputs.allowPrivateHosts });
            if (!v.ok) throw new StoreError(409, 'openre.destination_held', `held: ${d.hold_reason} (${v.error})`);
            f.hold_reason = null;
        }
        if (!Object.keys(f).length) return publicDest(d);
        // A new key or address, or turning it on again, is the owner's answer to the failure: the pause (and its
        // escalation) starts over. The last error stays to be read until the next run goes live. A failure of the old key
        // recorded between this read and the write below is lifted with it: it belonged to what the owner just replaced.
        const opened = (sealed) => { try { return box.open(sealed); } catch { return undefined; } };
        const changed = (k) => f[k] !== undefined && (k.endsWith('_enc') ? opened(f[k]) !== opened(d[k]) : f[k] !== d[k]);
        if ((d.cooldown_until || d.consecutive_failures) && (changed('stream_key_enc') || changed('srt_passphrase_enc') || changed('server_url') || (f.enabled === 1 && !d.enabled))) {
            f.cooldown_until = null;
            f.consecutive_failures = 0;
        }
        f.updated_at = now();
        const cols = Object.keys(f);
        await db.prepare(`UPDATE destinations SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...f, id });
        return publicDest(await q.getDest.get(id));
    }

    async function deleteDestination(id) {
        const d = await q.getDest.get(id);
        if (!d) throw new StoreError(404, 'openre.destination_not_found', 'no such destination');
        await db.tx(async () => {
            await db.prepare(`UPDATE outputs SET desired = 'stop', updated_at = ? WHERE destination_id = ? AND state IN ${OPEN}`).run(now(), id);
            const running = await db.prepare(`SELECT 1 FROM outputs WHERE destination_id = ? AND state IN ${OPEN} AND worker_id IS NOT NULL`).get(id);
            if (running) throw new StoreError(409, 'openre.destination_running', 'the destination is running; it has been asked to stop, delete it again in a few seconds');
            await q.deleteDest.run(id);
        });
        return true;
    }

    /** Destination row with its secrets opened, for the restream worker only. */
    async function destinationForWorker(id) {
        const d = await q.getDest.get(id);
        if (!d) return null;
        // YouTube's captions address is opened on its own: one that cannot be opened only means no captions by POST.
        let captionsUrl = null;
        try { captionsUrl = box.open(d.captions_url_enc); } catch { /* the place goes on without */ }
        return { ...d, stream_key: box.open(d.stream_key_enc), srt_passphrase: box.open(d.srt_passphrase_enc), captions_url: captionsUrl };
    }

    async function markDestinationFailure(id, error) {
        const d = await q.getDest.get(id);
        if (!d) return null;
        const n = (d.consecutive_failures || 0) + 1;
        // Same escalation as Live: 15 min, 1 h, 6 h, then 24 h.
        const mins = n <= 1 ? 15 : n === 2 ? 60 : n === 3 ? 360 : 1440;
        await db.prepare('UPDATE destinations SET consecutive_failures = ?, last_error = ?, last_failed_at = ?, cooldown_until = ?, updated_at = ? WHERE id = ?')
            .run(n, String(error || 'restream failed to go live').slice(0, 300), now(), now() + mins * 60000, now(), id);
        return { failures: n, cooldownMinutes: mins };
    }

    async function clearDestinationCooldown(id) {
        await db.prepare('UPDATE destinations SET consecutive_failures = 0, cooldown_until = NULL, last_error = NULL WHERE id = ? AND (consecutive_failures > 0 OR cooldown_until IS NOT NULL OR last_error IS NOT NULL)').run(id);
    }

    // ── Outputs ───────────────────────────────────────────────

    function publicOutput(o) {
        if (!o) return null;
        return {
            id: o.id,
            session_id: o.session_id,
            destination_id: o.destination_id,
            desired: o.desired,
            state: o.state,
            worker: o.worker_id ? { id: o.worker_id, generation: o.worker_generation } : null,
            // Where this place runs now: on the owner's own machine, or on OpenVibe's server (a where: server stream, or
            // one whose machine went away and our server took over).
            runs_on: o.run_where === 'own' && o.taken_at == null ? 'own' : 'server',
            taken_over: o.taken_at != null,
            restart_attempts: o.restart_attempts,
            max_restart_attempts: config.outputs.maxRestarts,
            next_restart_at: o.next_restart_at ? new Date(o.next_restart_at).toISOString() : null,
            ever_live: Boolean(o.ever_live),
            last_error: o.last_error,
            progress: parseJson(o.progress, null),
            started_at: o.started_at ? new Date(o.started_at).toISOString() : null,
            live_at: o.live_at ? new Date(o.live_at).toISOString() : null,
            uptime_ms: o.state === 'live' && o.live_at ? now() - o.live_at : 0,
            ended_at: o.ended_at ? new Date(o.ended_at).toISOString() : null,
            updated_at: new Date(o.updated_at).toISOString(),
        };
    }

    /** Coordinator: every live session gets an output per enabled, auto-start, usable destination. */
    async function ensureAutoOutputs() {
        // A record-only stream (record_to set) never goes out: its destinations wait until it is a normal stream again.
        // A rerun (media_info.source 'rerun') goes only where the platform's catalogue entry allows reruns.
        const rows = await db.prepare(`SELECT s.id AS session_id, d.id AS destination_id, d.platform, d.server_url,
                ${RERUN} AS rerun FROM ingest_sessions s
            JOIN destinations d ON d.definition_id = s.definition_id
            JOIN stream_definitions sd ON sd.id = s.definition_id
            LEFT JOIN outputs o ON o.session_id = s.id AND o.destination_id = d.id
            WHERE s.state = 'live' AND sd.record_to IS NULL AND d.enabled = 1 AND d.auto_start = 1 AND d.hold_reason IS NULL
              AND d.stream_key_enc IS NOT NULL AND (d.cooldown_until IS NULL OR d.cooldown_until <= ?) AND o.id IS NULL`).all(now());
        const going = rows.filter(carries);
        for (const r of going) await q.insertOut.run(newId('output', now()), r.session_id, r.destination_id, now(), now());
        return going.length;
    }

    /**
     * Whether a session of this stream has anywhere to go: the stream is not record-only and one destination is on, not
     * held, with a stream key, which is what the coordinator's auto-start and the owner's manual start both need (a
     * failure cooldown and auto-start off still leave the Start button). Live's feed is taken and kept only while
     * this holds (the API's POST /live-feeds and the WebRTC worker's heartbeat).
     */
    async function canSend(definitionId) {
        if (await db.prepare(`SELECT 1 AS ok FROM destinations d JOIN stream_definitions sd ON sd.id = d.definition_id
            WHERE d.definition_id = ? AND sd.record_to IS NULL AND d.enabled = 1 AND d.hold_reason IS NULL AND d.stream_key_enc IS NOT NULL
            LIMIT 1`).get(definitionId)) return true;
        if (!keysOn()) return false;
        // A place whose key the owner's account gives at go-live counts too, unless it already said why not at this go-live.
        for (const r of await q.keylessOf.all(definitionId)) if (await accounts.keyReady(r.owner_subject, r)) return true;
        return false;
    }

    const keysOn = () => Boolean(accounts && config.accounts.enabled && config.accounts.keys);

    /** The coordinator's key filler (server/accounts/stream-keys.js): what to fetch now, with the stream's title and privacy. */
    async function keyTargets() {
        return keysOn() ? (await q.keyTargets.all({ retry: now() - KEY_RETRY_MS })).filter(carries).map(bare) : [];
    }

    /**
     * What the filler got for a keyTargets row at this go-live: { key, note }. The key is checked as a typed one is and
     * sealed the same way. Under the row's lock: a key typed meanwhile is never written over, and a destination moved to
     * another platform or channel while the account answered takes nothing; the same key again is left as it is (no new
     * destination configuration).
     */
    async function keyFromAccount(t, { key = null, note = null }) {
        if (key && (typeof key !== 'string' || !key || key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key))) {
            key = null;
            note = 'The platform gave a stream key we cannot use. Paste the key here.';
        }
        return await db.tx(async () => {
            const d = await db.prepare('SELECT * FROM destinations WHERE id = ? FOR UPDATE').get(t.destination_id);
            if (!d || (d.stream_key_enc && d.key_source !== 'account') || d.platform !== t.platform || (d.channel_ref || null) !== (t.room || null)) return false;
            const f = { key_session: t.session_id, key_note: note ? String(note).slice(0, 300) : null, key_tried_at: now() };
            if (key && box.open(d.stream_key_enc) !== key) Object.assign(f, { stream_key_enc: box.seal(key), key_hint: hintOf(key), key_source: 'account', updated_at: now() });
            const cols = Object.keys(f);
            await db.prepare(`UPDATE destinations SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...f, id: d.id });
            return Boolean(key);
        });
    }

    /**
     * Manual start (the owner pressed Start): creates or re-arms the output for the destination's
     * current live session. A manual start ignores a failure cooldown, like Live's.
     */
    async function startDestination(destinationId) {
        const d = await q.getDest.get(destinationId);
        if (!d) throw new StoreError(404, 'openre.destination_not_found', 'no such destination');
        if (d.hold_reason) throw new StoreError(409, 'openre.destination_held', `held: ${d.hold_reason}`);
        if (!d.enabled) throw new StoreError(409, 'openre.destination_disabled', 'enable the destination first');
        if (!d.stream_key_enc) throw new StoreError(409, 'openre.destination_no_key', 'the destination has no stream key');
        const owner = await db.prepare('SELECT record_to FROM stream_definitions WHERE id = ?').get(d.definition_id);
        if (owner && owner.record_to) throw new StoreError(409, 'openre.record_only', 'this stream records only to your videos: nothing goes out');
        const session = (await sessions.list({ definition_id: d.definition_id, state: 'live', limit: 1 }))[0];
        if (!session) throw new StoreError(409, 'openre.not_live', 'the stream is not live');
        // A rerun plays: it goes by hand only where it may go by itself (ensureAutoOutputs), never under the live title
        // to a platform whose rules say nothing about reruns.
        if (!carries({ platform: d.platform, server_url: d.server_url, rerun: session.rerun })) {
            throw new StoreError(409, 'openre.rerun_not_here', `A rerun plays now, not you live. ${require('../catalogue').rerunsOf(d).why}`);
        }
        return await db.tx(async () => {
            await clearDestinationCooldown(d.id);
            const existing = await q.outBySessionDest.get(session.id, d.id);
            if (!existing) {
                const id = newId('output', now());
                await q.insertOut.run(id, session.id, d.id, now(), now());
                return publicOutput(await q.getOut.get(id));
            }
            if (['pending', 'starting', 'live', 'error'].includes(existing.state) && existing.desired === 'run') return publicOutput(existing);
            if (['pending', 'starting', 'live', 'error'].includes(existing.state)) {
                await db.prepare("UPDATE outputs SET desired = 'run', updated_at = ? WHERE id = ?").run(now(), existing.id);
            } else {
                await db.prepare(`UPDATE outputs SET desired = 'run', state = 'pending', worker_id = NULL, worker_generation = NULL,
                    restart_attempts = 0, next_restart_at = NULL, last_error = NULL, ended_at = NULL, updated_at = ? WHERE id = ?`).run(now(), existing.id);
            }
            return publicOutput(await q.getOut.get(existing.id));
        });
    }

    async function stopDestination(destinationId) {
        const n = (await db.prepare(`UPDATE outputs SET desired = 'stop', updated_at = ? WHERE destination_id = ? AND desired = 'run' AND state IN ${OPEN}`).run(now(), destinationId)).changes;
        // Pending outputs nobody has picked up can stop right here.
        await db.prepare("UPDATE outputs SET state = 'stopped', ended_at = ?, updated_at = ? WHERE destination_id = ? AND desired = 'stop' AND state = 'pending' AND worker_id IS NULL").run(now(), now(), destinationId);
        return n;
    }

    /** Coordinator: hand pending outputs to the newest ready restream generation. */
    async function assignPending(worker) {
        let n = 0;
        for (const o of await q.pendingUnassigned.all()) n += (await q.assign.run(worker.id, worker.generation, now(), o.id)).changes;
        return n;
    }

    /**
     * Coordinator: a pending output of a stream with where: own goes to one of its owner's ready machines (the one
     * carrying least), never to anybody else's and never to our server. Without a machine it waits for one.
     */
    async function assignOwn(readyOf) {
        let n = 0;
        const machines = new Map();
        for (const o of await q.pendingOwn.all()) {
            if (!machines.has(o.owner_subject)) machines.set(o.owner_subject, await readyOf(o.owner_subject));
            const w = machines.get(o.owner_subject).sort((a, b) => a.carries - b.carries)[0];
            if (!w || !(await q.assignOwn.run({ w: w.id, g: w.generation, now: now(), id: o.id })).changes) continue;
            w.carries++;
            n++;
        }
        return n;
    }

    /**
     * Coordinator: our server takes over (own_fallback on) the places of a where: own stream that waited takeoverMs with
     * none of the owner's machines ready (one that was live waits for nothing), the first maxPerStream of each session
     * in the order of its places. Only a row with no worker is given (the same shape as every assignment), so one holder
     * at a time stays true; a machine that comes back finds its old epoch gone. What our server took stays there until
     * the session ends (assignPending gives it again if our worker lets it go); the rest, and new places, wait for the
     * machine. With failed (releaseSending's rows of the machines that went away in one tick, all of them together),
     * those are given at once, even while another machine of the person is ready, also the first maxPerStream of each
     * session in the order of its places, whichever machine was sending them.
     */
    async function takeOver(worker, { failed = null } = {}) {
        let n = 0;
        const fresh = now() - config.workers.ownFreshMs;
        const since = now() - config.outputs.ownTakeoverMs;
        const sessions = new Map();
        for (const o of failed || await q.waitingForTakeover.all({ fresh })) {
            if (!failed && !Number(o.ever_live) && Number(o.updated_at) > since) continue;
            if (!sessions.has(o.session_id)) sessions.set(o.session_id, []);
            sessions.get(o.session_id).push(o);
        }
        if (failed) {
            for (const [sessionId, rows] of sessions) {
                const ids = new Set(rows.map((o) => o.id));
                sessions.set(sessionId, (await q.sessionOrder.all(sessionId)).filter((o) => ids.has(o.id)));
            }
        }
        for (const [sessionId, rows] of sessions) {
            // The count and the gifts in one SERIALIZABLE transaction: two coordinators cannot both fill the last place.
            n += await db.tx(async () => {
                let room = config.outputs.maxPerStream - Number((await db.prepare('SELECT COUNT(*) AS n FROM outputs WHERE session_id = ? AND taken_at IS NOT NULL').get(sessionId)).n);
                let given = 0;
                for (const o of rows) {
                    if (room <= 0) break;
                    const took = failed ? await q.takeOverFailed.run({ w: worker.id, g: worker.generation, now: now(), id: o.id })
                        : await q.takeOver.run({ w: worker.id, g: worker.generation, now: now(), since, fresh, id: o.id });
                    if (!took.changes) continue;
                    room--;
                    given++;
                }
                return given;
            });
        }
        return n;
    }

    /**
     * State reported by a restream worker. With { workerId }, the report only lands while the output
     * is still assigned to that worker. Epoch-aware reports also cannot overwrite a newer run on
     * the same worker. Lock the row through the check, update, and any resulting event.
     */
    async function report(outputId, change, { workerId, outputEpoch } = {}) {
        return await db.tx(async () => {
            const o = await q.lockOut.get(outputId);
            if (!o) return null;
            if (workerId && o.worker_id !== workerId) return null;
            if (outputEpoch != null && o.delivery_epoch !== outputEpoch) return null;
            const set = { updated_at: now() };
            for (const k of ['state', 'last_error', 'restart_attempts', 'next_restart_at', 'started_at', 'live_at', 'ended_at']) {
                if (change[k] !== undefined) set[k] = change[k];
            }
            if (change.progress !== undefined) set.progress = change.progress ? JSON.stringify(change.progress) : null;
            if (change.state === 'live') set.ever_live = 1;
            const cols = Object.keys(set);
            await db.prepare(`UPDATE outputs SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...set, id: outputId });
            const after = await q.getOut.get(outputId);
            if (change.state && change.state !== o.state && (change.state === 'live' || change.state === 'failed')) {
                const dest = await q.getDest.get(o.destination_id);
                const session = await sessions.get(o.session_id);
                if (dest && session) {
                    await events.enqueue({
                        event_type: change.state === 'live' ? TYPES.outputHealthy : TYPES.outputFailed,
                        actor: { type: 'service', id: 'openre' },
                        subject: { type: 'output', id: o.id, revision: after.restart_attempts + 1 },
                        visibility: 'internal',
                        priority: change.state === 'failed' ? 'important' : 'low',
                        payload: {
                            output_id: o.id,
                            session_id: o.session_id,
                            stream_id: session.definition_id,
                            rerun: Boolean(session.rerun),
                            destination: { id: dest.id, platform: dest.platform, name: dest.name },
                            state: change.state,
                            error: change.state === 'failed' ? after.last_error : null,
                            cooldown_minutes: change.cooldown_minutes || null,
                        },
                    });
                }
            }
            return after;
        });
    }

    async function log(outputId, destinationId, level, message) {
        const text = String(message || '').slice(0, 500);
        await q.insertLog.run(outputId || null, destinationId, level, text, now());
        await q.pruneLogs.run(destinationId, outputId || null, outputId || null, config.outputs.logsPerOutput);
    }

    return {
        PLATFORMS, QUALITY_PRESETS, ENCODER_PRESETS,
        publicDest,
        publicOutput,
        getDestination: async (id) => (isId('destination', id) ? publicDest(await q.getDest.get(id)) : null),
        destinationRow: async (id) => await q.getDest.get(id),
        destinations: async (definitionId) => (await q.destsOf.all(definitionId)).map(publicDest),
        chatTargets: async () => (await q.chatTargets.all()).filter(carries).map(bare),
        // What server/chat/writers.js writes in Owncast's chat as: the destination's own token, or null. Never logged.
        chatTokenOf: async (id) => {
            const r = await q.chatTokenOf.get(id);
            return r && r.chat_token_enc ? { token: box.open(r.chat_token_enc), user_id: '', login: '', own: true, bot_echo: true, moderator: false, can_delete: false } : null;
        },
        // What server/chat/rumble.js reads: the destination's Live Stream API address, opened, or null. Never logged.
        chatUrlOf: async (id) => {
            const r = await q.chatUrlOf.get(id);
            return r && r.chat_url_enc ? box.open(r.chat_url_enc) : null;
        },
        chatWriteTargets: async () => (await q.chatWriteTargets.all()).filter(carries).map((r) => ({ ...bare(r), chat_write: Boolean(r.chat_write) })),
        /** Whether a destination may take a session now: false only for a rerun where the catalogue allows none. */
        carries: (d, session) => carries({ platform: d.platform, server_url: d.server_url, rerun: Boolean(session && session.rerun) }),
        createDestination,
        updateDestination,
        deleteDestination,
        destinationForWorker,
        markDestinationFailure,
        clearDestinationCooldown,
        getOutput: async (id) => (isId('output', id) ? publicOutput(await q.getOut.get(id)) : null),
        outputRow: async (id) => await q.getOut.get(id),
        outputsOfSession: async (sessionId) => (await q.outsOfSession.all(sessionId)).map(publicOutput),
        ensureAutoOutputs,
        canSend,
        keyTargets,
        keyFromAccount,
        startDestination,
        stopDestination,
        assignPending,
        assignOwn,
        takeOver,
        /** The open places of a person's where: own streams, each with where it runs now. */
        placesOf: async (owner) => (await q.placesOf.all(owner)).map((o) => ({ ...publicOutput(o), stream_id: o.stream_id })),
        ownFor: async (workerId, owner) => await q.ownFor.all(workerId, owner),
        forWorker: async (workerId) => await q.forWorker.all(workerId),
        release: async (workerId) => (await q.release.run(now(), workerId)).changes,
        /** release, in one transaction, and the places the worker was sending (for takeOver's failed). */
        releaseSending: async (workerId) => await db.tx(async () => {
            const sending = await q.sending.all(workerId);
            await q.release.run(now(), workerId);
            return sending;
        }),
        unassign: async (outputId) => (await q.unassign.run(now(), outputId)).changes,
        /** A draining worker returns one open output it no longer runs, only while it still owns that exact epoch. */
        handBack: async (outputId, { workerId, outputEpoch }) => (await q.handBack.run(now(), outputId, workerId, outputEpoch)).changes,
        stopOrphans: async () => (await q.stopOrphans.run(now(), now())).changes,
        report,
        delivery,
        log,
        logsOfOutput: async (id, limit = 100) => await q.logsOfOutput.all(id, limit),
        logsOfDestination: async (id, limit = 100) => await q.logsOfDest.all(id, limit),
    };
}

module.exports = { createOutputs, PLATFORMS, QUALITY_PRESETS, ENCODER_PRESETS };
