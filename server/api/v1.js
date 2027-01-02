'use strict';
/**
 * OpenRestream API v1 (openre-api). Every route checks one capability for service callers; owners
 * (Network user JWT) act on their own streams. Errors are RFC 9457 problem+json.
 *
 *   GET    /api/v1/streams                      openre.stream.read     list (owner, ?external_ref=live:managed_stream:12)
 *   POST   /api/v1/streams                      openre.stream.write    create → first ingest key, shown once
 *   GET    /api/v1/streams/:id                  openre.stream.read     definition + ingest URLs + key hints + chat_connect
 *   PATCH  /api/v1/streams/:id                  openre.stream.write    also hold: { minutes: 0|2|5|15|60, background,
 *                                  text } (#rrggbb, null = ours): how long a lost source stays on the card, its colours
 *   DELETE /api/v1/streams/:id                  openre.stream.write    archive (refused while live)
 *   GET    /api/v1/streams/:id/keys             openre.stream.read     key metadata (never a key)
 *   POST   /api/v1/streams/:id/keys/rotate      openre.key.rotate      { grace_seconds, end_sessions } → new key, shown once
 *   GET    /api/v1/streams/:id/destinations     openre.output.read
 *   GET    /api/v1/streams/:id/route            openre.output.read     which device carries each place and why, in plain
 *                                  words (server/routing/plan.js); ?device=&kbps=&places= also answers what would change
 *                                  with that device's limits (a dry run with the same function; nothing moves)
 *   POST   /api/v1/streams/:id/destinations     openre.output.write
 *   PATCH  /api/v1/destinations/:id             openre.output.write    stream_key / srt_passphrase / chat_token / chat_url / captions_url are write-only
 *                                  (with OPENRE_CAPTIONS: captions, captions_lang, captions_url; 400 openre.captions_not_here
 *                                  where the platform takes none, with the catalogue's reason)
 *   DELETE /api/v1/destinations/:id             openre.output.write
 *   POST   /api/v1/destinations/:id/test        openre.output.write    URL rules + DNS + TCP reachability
 *   POST   /api/v1/destinations/:id/start|stop  openre.output.write    for the stream's live session
 *   GET    /api/v1/destinations/:id             openre.output.read     one destination, as in the stream's list
 *   GET    /api/v1/destinations/:id/logs        openre.output.read
 *   GET    /api/v1/streams/:id/destination-viewers openre.session.read (services only) per-active-destination
 *                                  live viewer counts from the platforms ({platform, viewers, at};
 *                                  viewers:null with a reason when the platform cannot answer)
 *   GET    /api/v1/streams/:id/audience         openre.stream.read     who came from where over ?days=1..30 (30) in
 *                                  ?tz= (checked; UTC): per place, weekday × hour, per title and category from 5
 *                                  streams on, else how many are missing (server/audience-days.js; OPENRE_AUDIENCE)
 *   GET    /api/v1/streams/:id/always-on        openre.stream.read     the rerun plan, the recordings it may choose
 *                                  (its own and those OpenVibe.Live made, newest first), each place with whether it takes
 *                                  reruns and why, and what would play now
 *   PUT    /api/v1/streams/:id/always-on        openre.stream.write    { on, recordings, hours, time_zone } (both
 *                                  404 openre.always_on_off until OPENRE_ALWAYS_ON is on)
 *   GET    /api/v1/sessions                     openre.session.read    ?stream_id=&state=open|live|ended|failed
 *   GET    /api/v1/sessions/:id                 openre.session.read    session + transitions + outputs + recording
 *   GET    /api/v1/sessions/:id/playback        openre.session.read    playback descriptor
 *   GET    /api/v1/sessions/:id/audience        openre.stream.read     who came from where (OPENRE_AUDIENCE, else 404
 *                                  openre.audience_off): per place the viewers of each minute, average, peak, minutes
 *                                  watched (an estimate), chat lines, people, wrote before, paid; null + not_given where
 *                                  a place does not say (server/audience.js)
 *   POST   /api/v1/sessions/:id/end             openre.session.end     the owning worker disconnects the encoder
 *   PUT    /api/v1/sessions/:id/captions        openre.session.captions  a live session's caption lines (OPENRE_CAPTIONS,
 *                                  else 404 openre.captions_off): { lines: [{ at, text, lang }] } (at most 50) →
 *                                  { kept, already, left_out: [{ index, why }] }; kept a minute for the restream
 *                                  worker (server/captions/lines.js). The one grant OpenVibe.Live's client needs for it
 *   GET    /api/v1/sessions/:id/outputs         openre.output.read     outputs with health
 *   GET    /api/v1/sessions/:id/output-deliveries openre.session.read   direct Live only, worker receipts
 *   GET    /api/v1/outputs/:id/logs             openre.output.read
 *   GET    /api/v1/workers                      openre.session.read    worker generations (staff/services)
 *   POST   /api/v1/sessions/:id/taps            openre.session.read    services: the live WebRTC session's media as RTP
 *                                                                      to this host's ports { audio_port?, video_port? }
 *                                                                      → { tap: { id, sdp } } (12-05: Live's AI listener)
 *   DELETE /api/v1/sessions/:id/taps/:tap       openre.session.read    services: close a tap
 *   POST   /api/v1/live-feeds                   openre.stream.write    svc:live + X-OV-Subject (OPENRE_LIVE_FEED=on):
 *                                  a running Live stream { live_slot_id, live_stream_id, codecs: { video?, audio? } }
 *                                  (the RTP parameters of its media plane's consumers) → { feed: { session_id,
 *                                  video: { ip, port, rtcp_port }, audio } }: send plain RTP there. 409 while no
 *                                  destination is on. Or { live_slot_id, live_stream_id, source: { kind: 'flv' | 'mpegts', url } }: Live's
 *                                  loopback copy of an RTMP or JSMPEG stream, only on OPENRE_LIVE_FEED_SOURCES
 *                                  (404 openre.feed_source_off while empty, 400 openre.feed_source_refused elsewhere);
 *                                  the same copy under a new live_stream_id goes on in its session (201, resumed).
 *                                  Ended like any session: POST /sessions/:id/end. With the hold
 *                                  (OPENRE_HOLD), a feed that stops without an end keeps its session on the card for
 *                                  the stream's minutes, and an announce from a new sender (a studio back) with the
 *                                  same kinds and codecs goes on in it: 201 { feed: { …, resumed: true } } with new
 *                                  ports; other kinds or codecs start a new session (the held one ends source_changed).
 *   GET    /api/v1/accounts                     openre.stream.read     the person's Twitch, Kick and YouTube: connected,
 *                                                                      connect_again (with why, in plain words) or
 *                                                                      not_connected, each with its connect_url and
 *                                                                      chat_writing (one chat everywhere writes there now)
 *   DELETE /api/v1/accounts/:platform           openre.stream.write    disconnect (OPENRE_ACCOUNTS; a service names
 *                                                                      the person in X-OV-Subject)
 *   POST   /api/v1/streams/:id/moderation       openre.chat.moderate   ban once (OPENRE_CHAT_MODERATION + OPENRE_ACCOUNTS):
 *                                  { act: ban|timeout|lift, minutes?, reason?, person: [{ platform, id?, login? }] } →
 *                                  what was done on each platform and why not, same-name suggestions, and the undo. The
 *                                  streamer, or a service naming the streamer (Chat, for the moderators they chose);
 *                                  staff by themselves never (server/chat/moderation.js)
 *   GET    /api/v1/categories?q=                openre.stream.read     our one map of categories: our name and each
 *                                                                      platform's name for it (OPENRE_CHANNEL_INFO)
 *   PUT    /api/v1/streams/:id/channel-info     openre.stream.write    one title everywhere (OPENRE_CHANNEL_INFO +
 *                                  OPENRE_ACCOUNTS): { title?, category?, category_ids?: { twitch?, kick? }, tags? } →
 *                                  what each connected platform took, the choices where it was unsure, and a connect
 *                                  link where the right is missing. The streamer, or a service naming the streamer;
 *                                  staff by themselves never (server/channel/info.js)
 *   POST   /api/v1/chat/lines                   openre.chat.write      services (OpenVibe.Chat): { lines, deleted } what
 *                                                                      Chat cleared to go out and what OpenVibe deleted
 *                                                                      ([{ id, stream_id }]; an id alone: every stream)
 *   POST   /api/v1/streams/:id/chat             openre.chat.write      { text, as: 'streamer' | a name, to?: [platform] }
 *                                                                      → each platform: sent with its id, or held and why
 *   GET    /api/v1/streams/:id/chat             openre.chat.read       SSE: line | deleted | status, id = resume point
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { StoreError } = require('../store/definitions');
const { testDestination } = require('../destination-test');
const { checkSource } = require('../feed-source');
const { createDestinationViewers } = require('../destination-viewers');
const { sessionAudience } = require('../audience');
const { streamAudience, zoneOf, daysOf } = require('../audience-days');
const alwaysOn = require('../always-on');
const liveVods = require('../live-recordings');
const { holdOf } = require('../hold');
const { doorPlacesOn } = require('../rtmp-door');
const { plan: routePlan, say } = require('../routing/plan');
const { worldOf } = require('../routing/world');
const { createModeration, createModerators, PLATFORMS: MODERATED } = require('../chat/moderation');
const { createChannelInfo, search: searchCategories, categoryName, cleanTitle, cleanTags } = require('../channel/info');
const { createChatQueue, FRESH_MS } = require('../chat/queue');
const { CHAT_PLATFORMS, WRITES } = require('../chat');
const { placeName, connectLine } = require('../chat/relay-out');
const { MAX_LINES: CAPTION_LINES } = require('../captions/lines');

const SSE_NAMES = { 'openre.chat.message': 'line', 'openre.chat.deleted': 'deleted', 'openre.chat.status': 'status' };
const SSE_PER_CALLER = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function iso(ms) { return ms ? new Date(ms).toISOString() : null; }

function createV1Router({ rt, auth, liveLink = null, fetchImpl }) {
    const { store, config } = rt;
    const destinationViewers = createDestinationViewers({ fetchImpl: rt.fetchImpl || null });
    const router = express.Router();
    const guard = auth.guard;

    const fail = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const handle = (fn) => async (req, res, next) => {
        try { await fn(req, res, next); } catch (err) {
            if (err instanceof StoreError) return fail(req, res, err.status, err.code, err.message);
            if (err && err.code === 'openre.secrets_unavailable') return fail(req, res, 503, err.code, err.message);
            return next(err);
        }
    };

    const chatQueue = createChatQueue({ db: rt.db, clock: rt.clock });
    // The writers live in the coordinator's relay, which runs only with OPENRE_CHAT_RELAY: without it nothing would take
    // what is queued, and its text would wait in chat_out for ever.
    const writing = () => config.chat.enabled && config.chat.relayOut;

    async function publicDefinition(d, { withSessions = true } = {}) {
        const keys = (await store.definitions.keys(d.id)).filter(k => k.status !== 'revoked');
        const open = withSessions ? (await store.sessions.openFor(d.id))[0] || null : null;
        return {
            id: d.id,
            title: d.title,
            description: d.description,
            owner: { type: 'user', id: d.owner_subject },
            protocols: d.protocols,
            recording_mode: d.recording_mode,
            recording_visibility: d.recording_visibility,
            playback_visibility: d.playback_visibility,
            mirror_to_live: d.mirror_to_live,
            record_to: d.record_to || null,
            where: d.run_where || 'server',
            own_fallback: d.own_fallback !== false,
            hold: holdOf(d),
            state: d.state,
            revision: d.revision,
            external_refs: d.external_refs,
            ingest: await store.definitions.ingestEndpoints(d),
            keys: keys.map(k => ({ id: k.id, hint: k.hint, status: k.status, grace_until: iso(k.grace_until), created_at: iso(k.created_at), last_used_at: iso(k.last_used_at) })),
            session: open ? { id: open.id, state: open.state, protocol: open.protocol, live_at: iso(open.live_at) } : null,
            created_at: iso(d.created_at),
            updated_at: iso(d.updated_at),
        };
    }

    async function publicSession(s, { detail = false } = {}) {
        const out = {
            id: s.id,
            stream_id: s.definition_id,
            protocol: s.protocol,
            state: s.state,
            rerun: Boolean(s.rerun), // always on: a recording played again, never taken for live
            desired_state: s.desired_state,
            worker: s.worker_id ? { id: s.worker_id, kind: s.worker_kind, generation: s.worker_generation } : null,
            lease_expires_at: iso(s.lease_expires_at),
            key_id: s.key_id,
            end_reason: s.end_reason,
            failure_reason: s.failure_reason,
            media_info: s.media_info,
            viewers: s.viewers || 0,
            thumbnail_url: s.thumbnail_url || null,
            revision: s.revision,
            created_at: iso(s.created_at),
            live_at: iso(s.live_at),
            ended_at: iso(s.ended_at),
            duration_seconds: s.live_at ? Math.round(((s.ended_at || Date.now()) - s.live_at) / 1000) : 0,
        };
        if (detail) {
            out.transitions = (await store.sessions.transitions(s.id)).map(t => ({ ...t, at: iso(t.at) }));
            out.outputs = await store.outputs.outputsOfSession(s.id);
            const rec = await store.recordings.bySession(s.id);
            out.recording = rec ? { id: rec.id, mode: rec.mode, state: rec.state, media: rec.media_vod_id ? { app: rec.media_app, vod_id: rec.media_vod_id } : null, last_error: rec.last_error } : null;
            out.playback = await store.sessions.playback(s);
        }
        return out;
    }

    async function loadDefinition(req, res, id) {
        const d = await store.definitions.get(id);
        if (!d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject)) {
            fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
            return null;
        }
        return d;
    }

    async function loadDestination(req, res, id) {
        const dest = await store.outputs.destinationRow(id);
        const d = dest ? await store.definitions.get(dest.definition_id) : null;
        if (!dest || !d || !auth.canAccess(req.caller, d.owner_subject)) {
            fail(req, res, 404, 'openre.destination_not_found', 'no such destination');
            return null;
        }
        return dest;
    }

    async function loadSession(req, res, id) {
        const s = await store.sessions.get(id);
        const d = s ? await store.definitions.row(s.definition_id) : null;
        if (!s || !d || !auth.canAccess(req.caller, d.owner_subject)) {
            fail(req, res, 404, 'openre.session_not_found', 'no such session');
            return null;
        }
        return s;
    }

    // ── Streams ───────────────────────────────────────────────

    router.get('/streams', guard('openre.stream.read'), handle(async (req, res) => {
        const ref = String(req.query.external_ref || '');
        if (ref) {
            const [service, type, ...rest] = ref.split(':');
            const d = await store.definitions.findByRef(service, type, rest.join(':'));
            const visible = d && d.state !== 'archived' && auth.canAccess(req.caller, d.owner_subject);
            return res.json({ streams: visible ? [await publicDefinition(d)] : [] });
        }
        const c = req.caller;
        let owner = c.subject || null;
        if (c.kind === 'user' && c.staff && req.query.all === '1') owner = null;
        const list = await store.definitions.list({ owner_subject: owner || undefined, limit: Number(req.query.limit) || 100 });
        return res.json({ streams: (await Promise.all(list.map(async d => await publicDefinition(d)))) });
    }));

    router.post('/streams', guard('openre.stream.write'), handle(async (req, res) => {
        const owner = req.caller.kind === 'user' ? req.caller.subject : (req.caller.subject || (req.body && req.body.owner_subject));
        if (!owner) return fail(req, res, 400, 'openre.invalid_owner', 'name the owner (X-OV-Subject)');
        if (req.caller.kind === 'service' && req.caller.subject && req.body && req.body.owner_subject && req.body.owner_subject !== req.caller.subject) {
            return fail(req, res, 400, 'openre.invalid_owner', 'owner_subject differs from X-OV-Subject');
        }
        const b = req.body || {};
        const { definition, key } = await store.definitions.create({
            owner_subject: owner,
            title: b.title, description: b.description, protocols: b.protocols,
            recording_mode: b.recording_mode, recording_visibility: b.recording_visibility, playback_visibility: b.playback_visibility,
            mirror_to_live: b.mirror_to_live, record_to: b.record_to, external_refs: b.external_refs,
            created_by: auth.actorOf(req.caller),
        });
        // OpenVibe Live on by default for a person's own stream (show_on_live: false opts out). A service names its
        // own refs (Live's slots, Bot's robots), so it is never linked here, and a record-only stream never goes live.
        let live = null;
        if (liveLink && req.caller.kind === 'user' && b.show_on_live !== false && !definition.record_to) live = await liveLink.link(await store.definitions.get(definition.id));
        res.set('Cache-Control', 'no-store');
        const current = live ? await store.definitions.get(definition.id) : definition;
        return res.status(201).json({ stream: await publicDefinition(current), key: { id: key.id, key: key.key, hint: key.hint, shown_once: true }, ...(live ? { live } : {}) });
    }));

    router.get('/streams/:id', guard('openre.stream.read'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        // One chat everywhere: which account to connect, in one plain line, while the relay finds none to write as.
        const chat = writing() ? (await chatQueue.statusOf(d.id)).filter((s) => rt.clock.now() - s.updated_at < FRESH_MS && s.write) : [];
        res.json({ stream: { ...await publicDefinition(d), chat_connect: connectLine(chat.map((s) => ({ platform: s.platform, connect: s.write.connect }))) } });
    }));

    router.patch('/streams/:id', guard('openre.stream.write'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        const b = req.body || {};
        // A person switching mirror_to_live on gets their Live slot first (it stays off, with the reason, when Live refuses).
        // So does a first-party service acting for the stream's owner (X-OV-Subject), at that person's request: Bot's
        // "Show this desk on my Live channel", a robot's Live switch. A stream that already names its Live slot (Live's
        // own) is never linked again. A record-only stream is refused instead (openre.record_only): it never goes live.
        const recordOnly = b.record_to !== undefined ? b.record_to === 'videos' : d.record_to === 'videos';
        const forOwner = req.caller.kind === 'user' || (req.caller.kind === 'service' && !!req.caller.subject);
        const linkNow = liveLink && forOwner && b.mirror_to_live === true && !liveLink.slotOf(d) && !recordOnly;
        let updated = await store.definitions.update(d.id, {
            title: b.title, description: b.description, protocols: b.protocols, recording_mode: b.recording_mode,
            recording_visibility: b.recording_visibility, playback_visibility: b.playback_visibility, mirror_to_live: linkNow ? undefined : b.mirror_to_live, state: b.state,
            record_to: b.record_to, where: b.where, own_fallback: b.own_fallback, hold: b.hold,
        });
        let live = null;
        if (linkNow) { live = await liveLink.link(await store.definitions.get(d.id)); updated = await store.definitions.get(d.id); }
        res.json({ stream: await publicDefinition(updated), ...(live ? { live } : {}) });
    }));

    router.delete('/streams/:id', guard('openre.stream.write'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        await store.definitions.archive(d.id);
        res.status(204).end();
    }));

    router.get('/streams/:id/keys', guard('openre.stream.read'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (d) res.json({ keys: (await store.definitions.keys(d.id)).map(k => ({ ...k, created_at: iso(k.created_at), grace_until: iso(k.grace_until), revoked_at: iso(k.revoked_at), last_used_at: iso(k.last_used_at) })) });
    }));

    router.post('/streams/:id/keys/rotate', guard('openre.key.rotate'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        const b = req.body || {};
        const r = await store.definitions.rotateKey(d.id, { grace_seconds: b.grace_seconds, rotated_by: auth.actorOf(req.caller), reason: 'rotated' });
        let ended = 0;
        if (b.end_sessions) {
            for (const s of await store.sessions.openFor(d.id)) if (await store.sessions.requestEnd(s.id, `key_rotation:${auth.actorOf(req.caller)}`)) ended++;
        }
        res.set('Cache-Control', 'no-store');
        res.json({
            key: { id: r.key.id, key: r.key.key, hint: r.key.hint, shown_once: true },
            retired: r.retired,
            grace_until: iso(r.grace_until),
            sessions_ending: ended,
            ingest: await store.definitions.ingestEndpoints(await store.definitions.get(d.id)),
        });
    }));

    // ── Destinations ──────────────────────────────────────────

    router.get('/streams/:id/destinations', guard('openre.output.read'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (d) res.json({ destinations: await store.outputs.destinations(d.id) });
    }));

    router.get('/streams/:id/route', guard('openre.output.read'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        const world = await worldOf(rt, d);
        const shown = (p, w) => p.places.map((x) => {
            const pl = w.places.find((y) => y.id === x.id);
            const dev = w.devices.find((y) => y.id === x.device);
            return { ...x, name: pl.name, platform: pl.platform, kbps: pl.kbps, device: dev ? { id: dev.id, name: dev.name } : null, words: say(x, w) };
        });
        const now = routePlan(world);
        const q = req.query || {};
        let whatIf = null;
        if (q.device !== undefined) {
            const target = world.devices.find((x) => x.id === q.device);
            if (!target) return fail(req, res, 400, 'openre.invalid_field', 'device is one of this stream\'s devices');
            const limits = { ...target.limits };
            for (const k of ['kbps', 'places']) {
                if (q[k] === undefined) continue;
                const n = Number(q[k]);
                if (!Number.isSafeInteger(n) || n < 0 || n > 10_000_000) return fail(req, res, 400, 'openre.invalid_field', `${k} is a whole number`);
                limits[k] = n;
            }
            // The same world with other limits, planned from what runs now: only the places that would change.
            const other = { ...world, devices: world.devices.map((x) => (x.id === target.id ? { ...x, limits } : x)), current: { ...world.current } };
            for (const x of now.places) if (x.device) other.current[x.id] = { ...(world.current[x.id] || {}), device: x.device };
            const next = shown(routePlan(other), other);
            const before = new Map(now.places.map((x) => [x.id, x.device]));
            whatIf = { device: target.id, limits, places: next.filter((x) => (x.device && x.device.id) !== before.get(x.id)) };
        }
        res.set('Cache-Control', 'no-store').json({
            stream_id: d.id, where: d.run_where || 'server', at: iso(now.at), places: shown(now, world),
            devices: world.devices.map((x) => ({ id: x.id, name: x.name, kind: x.kind, up: x.up, ...now.devices.find((y) => y.id === x.id) })),
            relays: now.relays, what_if: whatIf,
        });
    }));

    router.post('/streams/:id/destinations', guard('openre.output.write'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (d) res.status(201).json({ destination: await store.outputs.createDestination(d.id, req.body || {}) });
    }));

    router.get('/destinations/:id', guard('openre.output.read'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (dest) res.json({ destination: await store.outputs.getDestination(dest.id) });
    }));

    router.patch('/destinations/:id', guard('openre.output.write'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (dest) res.json({ destination: await store.outputs.updateDestination(dest.id, req.body || {}) });
    }));

    router.delete('/destinations/:id', guard('openre.output.write'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (!dest) return;
        await store.outputs.deleteDestination(dest.id);
        res.status(204).end();
    }));

    router.post('/destinations/:id/test', guard('openre.output.write'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (!dest) return;
        const result = await testDestination(dest, { allowPrivate: config.outputs.allowPrivateHosts });
        await store.outputs.log(null, dest.id, result.ok ? 'info' : 'warn', `test ${result.ok ? 'passed' : 'failed'}: ${result.checks.map(c => `${c.check} ${c.ok ? 'ok' : 'FAIL'} (${c.detail})`).join('; ')}`);
        res.json(result);
    }));

    router.post('/destinations/:id/start', guard('openre.output.write'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (dest) res.json({ output: await store.outputs.startDestination(dest.id) });
    }));

    router.post('/destinations/:id/stop', guard('openre.output.write'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (dest) res.json({ stopping: await store.outputs.stopDestination(dest.id) });
    }));

    router.get('/destinations/:id/logs', guard('openre.output.read'), handle(async (req, res) => {
        const dest = await loadDestination(req, res, req.params.id);
        if (dest) res.json({ logs: (await store.outputs.logsOfDestination(dest.id, Math.min(Number(req.query.limit) || 100, 500))).map(l => ({ ...l, at: iso(l.at) })) });
    }));

    // ── Destination viewers (12-16, the owner: viewers by destination) ──
    // Services only, like the taps: the counts name no person (a total and the busiest channel's own number),
    // and the platform call is this service's to make and cache once for every caller.

    router.get('/streams/:id/destination-viewers', guard('openre.session.read'), handle(async (req, res) => {
        if (req.caller.kind !== 'service') return fail(req, res, 403, 'capability.denied', 'services only');
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        const session = (await store.sessions.openFor(d.id))[0] || null;
        if (!session) return res.json({ stream_id: d.id, live: false, destinations: [] });
        const outs = (await store.outputs.outputsOfSession(session.id)).filter(o => o.desired === 'run');
        const destinations = [];
        for (const o of outs) {
            const dest = await store.outputs.destinationRow(o.destination_id);
            if (dest) destinations.push(await destinationViewers.viewersFor(dest, session.id));
        }
        res.json({ stream_id: d.id, session_id: session.id, live: session.state === 'live', destinations });
    }));

    // ── Always on: the stream's reruns while nobody is live (off unless OPENRE_ALWAYS_ON) ──

    // The picker asks Media which recordings may be offered (never one kept only in Backblaze), kept a few minutes; and,
    // for a stream on the owner's OpenVibe.Live channel, which recordings Live made of it (server/live-recordings.js).
    let media = null;
    let offers = null;
    let liveRecs = null;
    const mediaClient = () => (media ??= require('../media-client').createMediaClient({ config, ...(fetchImpl ? { fetchImpl } : {}) }));
    const rerunOffers = () => (offers ??= require('../rerun-offers').createRerunOffers({ media: mediaClient(), clock: rt.clock }));
    const liveRecordings = () => (liveRecs ??= liveVods.createLiveRecordings({ media: mediaClient(), clock: rt.clock }));

    async function alwaysOnView(d) {
        const a = store.alwaysOn;
        const [plan, recordings, destinations, open, busy, whose] = await Promise.all([
            a.get(d.id), a.recordings(d.id), store.outputs.destinations(d.id), store.sessions.openFor(d.id), a.openSessions(), a.liveOwner(d.id),
        ]);
        const p = plan || alwaysOn.OFF;
        // What plays is the plan's own recordings looked up by id, not the picker's newest 100 (an old favourite stays).
        const chosen = await a.eligible(d.id, p.recordings);
        const where = alwaysOn.places(d, destinations);
        // A rerun of this stream that plays now is not the streamer being live, and its own room is its to keep.
        const rerun = open.find((s) => s.rerun) || null;
        const { owner } = whose;
        const fromLive = owner ? await liveRecordings().list(owner) : { listed: false, why: whose.why };
        // Live's recordings OpenRestream made itself are listed once, as ours.
        const ours = new Set(recordings.map((r) => String(r.media_vod_id)));
        const listed = fromLive.listed ? fromLive.recordings.filter((x) => !ours.has(String(x.entry.media_vod_id))) : [];
        // A chosen one of Live's that is no longer listed (deleted, made private, taken down, not theirs): asked by itself, with why.
        const shown = new Set(listed.map((x) => x.entry.id));
        const withdrawn = chosen.filter((r) => r.kind === 'live' && !shown.has(r.id));
        const offered = await rerunOffers().of([...recordings, ...withdrawn]);
        const views = [
            ...recordings.map((r) => ({
                id: r.id, kind: 'openrestream', recorded_at: iso(r.live_at), day: alwaysOn.recordedDay(r.live_at, p.time_zone),
                duration_seconds: r.ended_at ? Math.round((r.ended_at - r.live_at) / 1000) : null,
                title: alwaysOn.label(d.title, r, p.time_zone), picture: offered.get(r.id).picture,
                media: { app: r.media_app, vod_id: r.media_vod_id },
                // offered: false with the reason (kept only in cold storage, private…); null: Media could not say now.
                offered: offered.get(r.id).offered, why_not: offered.get(r.id).why, views: offered.get(r.id).views,
                copied: alwaysOn.copies(r.shape, alwaysOn.rerunLimits(destinations)),
            })),
            ...listed.map((x) => liveVods.viewOf(x, d.title, p.time_zone, owner)),
        ].sort((x, y) => (y.recorded_at || '').localeCompare(x.recorded_at || ''));
        // Each chosen one of Live's that may not play now says why (null: Media could not say); one older than the newest
        // 100 that Media still answers for is fine. The day of each comes from Media's list, so "Up next" says it.
        const fine = (id) => shown.has(id) || (offered.has(id) && offered.get(id).offered === true);
        const notNow = p.recordings.filter((id) => liveVods.vodOf(id) && !fine(id)).map((id) => (offered.has(id)
            ? { id, offered: offered.get(id).offered, why_not: offered.get(id).why } : { id, offered: false, why_not: whose.why }));
        const days = new Map(listed.map((x) => [x.entry.id, x.entry.live_at]));
        const next = chosen.filter((r) => r.kind !== 'live' || fine(r.id)).map((r) => (r.kind === 'live' ? { ...r, live_at: days.get(r.id) ?? null } : r));
        return {
            stream_id: d.id,
            always_on: { ...p, updated_at: iso(p.updated_at) },
            recordings: views,
            live_recordings: { listed: Boolean(fromLive.listed), why: fromLive.listed ? null : fromLive.why, not_playing: notNow },
            places: where,
            now: alwaysOn.decide({ plan: p, definition: d, recordings: next, places: where, open: open.filter((s) => !s.rerun), busy: busy - (rerun ? 1 : 0), room: config.alwaysOn.room, now: rt.clock.now() }),
            playing: rerun ? { session_id: rerun.id, state: rerun.state, rerun: true } : null,
        };
    }
    const alwaysOnOff = (req, res) => !config.alwaysOn.enabled && (fail(req, res, 404, 'openre.always_on_off', 'always on is not switched on here'), true);

    router.get('/streams/:id/audience', guard('openre.stream.read'), handle(async (req, res) => {
        if (!config.whoCame.enabled) return fail(req, res, 404, 'openre.audience_off', 'Who came from where is not switched on here.');
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return undefined;
        const days = daysOf(req.query.days);
        if (days == null) return fail(req, res, 400, 'validation.days', 'days is a whole number from 1 to 30');
        const tz = zoneOf(req.query.tz);
        if (!tz) return fail(req, res, 400, 'validation.tz', 'tz is a time zone such as Europe/Berlin or UTC');
        return res.json({ audience: await streamAudience(rt.db, d, { days, tz, now: rt.clock.now() }) });
    }));

    router.get('/streams/:id/always-on', guard('openre.stream.read'), handle(async (req, res) => {
        if (alwaysOnOff(req, res)) return;
        const d = await loadDefinition(req, res, req.params.id);
        if (d) res.json(await alwaysOnView(d));
    }));

    router.put('/streams/:id/always-on', guard('openre.stream.write'), handle(async (req, res) => {
        if (alwaysOnOff(req, res)) return;
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        if (d.record_to === 'videos') return fail(req, res, 409, 'openre.record_only', 'a record-only stream never goes out, so it has no reruns');
        // Checked against the recordings asked for, looked up by id, so one older than the picker's newest 100 still saves.
        const body = req.body || {};
        const asked = Array.isArray(body.recordings) && body.recordings.length <= alwaysOn.MAX_RECORDINGS ? body.recordings : [];
        const own = (await store.alwaysOn.eligible(d.id, asked)).filter((r) => r.kind !== 'live').map((r) => r.id);
        // A recording OpenVibe.Live made: one already in the plan stays (it is asked of Media before each play); a new one
        // is asked of Media now, and must be the owner's own, finished and public. Media down: nothing new from Live saves.
        const saved = new Set(((await store.alwaysOn.get(d.id)) || alwaysOn.OFF).recordings);
        const fresh = [...new Set(asked.filter((id) => typeof id === 'string' && liveVods.vodOf(id) && !saved.has(id)))];
        if (fresh.length) {
            const c = await liveRecordings().check(fresh, (await store.alwaysOn.liveOwner(d.id)).owner || null);
            if (!c.ok) return fail(req, res, c.status, c.status === 503 ? 'openre.media_unreachable' : 'openre.invalid_field', c.detail);
        }
        own.push(...asked.filter((id) => typeof id === 'string' && liveVods.vodOf(id)));
        await store.alwaysOn.put(d.id, alwaysOn.checkPlan(body, own));
        res.json(await alwaysOnView(d));
    }));

    // ── Sessions ──────────────────────────────────────────────

    router.get('/sessions', guard('openre.session.read'), handle(async (req, res) => {
        const q = req.query;
        if (q.stream_id) {
            const d = await loadDefinition(req, res, String(q.stream_id));
            if (!d) return;
        }
        const c = req.caller;
        // Owners see their own sessions; staff may ask for all (?all=1); a service sees the
        // sessions of the subject it acts for, or every session without X-OV-Subject.
        let owner = c.subject || null;
        if (c.kind === 'user' && c.staff && q.all === '1') owner = null;
        const list = await store.sessions.list({
            definition_id: q.stream_id ? String(q.stream_id) : undefined,
            owner_subject: q.stream_id ? undefined : (owner || undefined),
            state: q.state ? String(q.state) : undefined,
            limit: q.limit,
            before: q.before,
        });
        res.json({ sessions: (await Promise.all(list.map(async s => await publicSession(s)))) });
    }));

    router.get('/sessions/:id', guard('openre.session.read'), handle(async (req, res) => {
        const s = await loadSession(req, res, req.params.id);
        if (s) res.json({ session: await publicSession(s, { detail: true }) });
    }));

    router.get('/sessions/:id/audience', guard('openre.stream.read'), handle(async (req, res) => {
        if (!config.whoCame.enabled) return fail(req, res, 404, 'openre.audience_off', 'Who came from where is not switched on here.');
        const s = await loadSession(req, res, req.params.id);
        if (s) res.json({ audience: await sessionAudience(rt.db, s, rt.clock.now()) });
    }));

    router.get('/sessions/:id/playback', guard('openre.session.read'), handle(async (req, res) => {
        const s = await loadSession(req, res, req.params.id);
        if (s) res.json({ playback: await store.sessions.playback(s) });
    }));

    router.post('/sessions/:id/end', guard('openre.session.end'), handle(async (req, res) => {
        const s = await loadSession(req, res, req.params.id);
        if (!s) return;
        let requested = await store.sessions.requestEnd(s.id, auth.actorOf(req.caller));
        // The stream is over, said of the session from before a hand-over: the one that took the feed over is meant. Only
        // for 'stream_ended': any other reason is about that one session (a comeback ends the one it replaced).
        if (!requested && s.end_reason === 'feed_handover' && req.body && req.body.reason === 'stream_ended') {
            for (const next of await store.sessions.openFor(s.definition_id)) {
                if (await store.sessions.requestEnd(next.id, auth.actorOf(req.caller))) { requested = true; break; }
            }
        }
        res.status(requested ? 202 : 409).json({ requested, state: (await store.sessions.get(s.id)).state });
    }));

    // Captions from the session (docs/captions.md): Live's lines, never logged, for the places that take captions.
    router.put('/sessions/:id/captions', guard('openre.session.captions'), handle(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!config.captions.enabled) return fail(req, res, 404, 'openre.captions_off', 'Captions on the other platforms are not switched on here.');
        const lines = req.body && req.body.lines;
        if (!Array.isArray(lines) || !lines.length || lines.length > CAPTION_LINES) {
            return fail(req, res, 400, 'openre.invalid_request', `lines: from 1 to ${CAPTION_LINES} of { at, text, lang }`);
        }
        const s = await loadSession(req, res, req.params.id);
        if (!s) return;
        // Words on somebody's stream: the streamer, or a service for them; staff by themselves never.
        const d = await store.definitions.row(s.definition_id);
        if (!auth.canAccess(req.caller, d.owner_subject, { staffAllowed: false })) return fail(req, res, 404, 'openre.session_not_found', 'no such session');
        if (s.state !== 'live') return fail(req, res, 409, 'openre.session_not_live', 'the session is not live');
        res.json(await store.captions.take(s.id, lines));
    }));

    router.get('/sessions/:id/outputs', guard('openre.output.read'), handle(async (req, res) => {
        const s = await loadSession(req, res, req.params.id);
        if (s) res.json({ outputs: await store.outputs.outputsOfSession(s.id) });
    }));

    // A private, additive view for Live. An existing owner-visible output is not an actual delivery receipt.
    router.get('/sessions/:id/output-deliveries', guard('openre.session.read'), handle(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const c = req.caller;
        if (c.kind !== 'service' || c.sub !== 'svc:live' || c.claims.actor_type !== 'service'
            || c.claims.on_behalf_of || !c.subject) {
            return fail(req, res, 403, 'capability.denied', 'the direct Live service and an owner subject are required');
        }
        const slot = req.query.live_slot_id;
        if (typeof slot !== 'string' || !/^[1-9][0-9]{0,19}$/.test(slot)) {
            return fail(req, res, 400, 'openre.invalid_request', 'live_slot_id must be a Live managed stream id');
        }
        const s = await loadSession(req, res, req.params.id);
        if (!s) return;
        const d = await store.definitions.get(s.definition_id);
        if (!d || d.owner_subject !== c.subject || !d.external_refs.some(x =>
            x.service === 'live' && x.type === 'managed_stream' && x.id === slot)) {
            return fail(req, res, 404, 'openre.session_not_found', 'no session for this Live managed stream');
        }
        res.json({ session_id: s.id, deliveries: await store.outputs.delivery.currentForSession(s.id, c.subject, slot) });
    }));

    router.get('/outputs/:id/logs', guard('openre.output.read'), handle(async (req, res) => {
        const o = await store.outputs.outputRow(req.params.id);
        const s = o ? await loadSession(req, res, o.session_id) : null;
        if (!o) return fail(req, res, 404, 'openre.output_not_found', 'no such output');
        if (s) res.json({ logs: (await store.outputs.logsOfOutput(o.id, Math.min(Number(req.query.limit) || 100, 500))).map(l => ({ ...l, at: iso(l.at) })) });
    }));

    // ── Taps: another OpenVibe service on this host reads a live WebRTC session's media (12-05) ──
    // Media records robot and WHIP sessions through the worker's loopback RTP egress; a tap gives any service the same,
    // so Live's AI listener transcribes a robot's speech like a browser's (it heard nothing: 0 of 51 robot streams in a
    // week had a transcript). Services only: a viewer already plays the media; a tap only sends it to 127.0.0.1.
    const tapPort = (n) => Number.isInteger(n) && n >= 1024 && n < 65535;
    async function workerEgress(s) {
        const owner = s.worker_id ? await store.workers.get(s.worker_id) : null;
        const ep = (owner && owner.endpoints) || {};
        return ep.egressPort ? `http://127.0.0.1:${ep.egressPort}` : null;
    }
    async function egressCall(url, method = 'GET') {
        const r = await fetch(url, { method, signal: AbortSignal.timeout(10000) });
        let body = null;
        try { body = await r.json(); } catch { body = null; }
        return { status: r.status, body };
    }
    router.post('/sessions/:id/taps', guard('openre.session.read'), handle(async (req, res) => {
        if (req.caller.kind !== 'service') return fail(req, res, 403, 'capability.denied', 'services only');
        const s = await loadSession(req, res, req.params.id);
        if (!s) return;
        if (s.protocol !== 'webrtc') return fail(req, res, 409, 'openre.tap_unsupported', 'only a WebRTC session has a tap; an RTMP session plays as HTTP-FLV');
        if (s.state !== 'live') return fail(req, res, 409, 'openre.session_not_live', 'the session is not live');
        const b = req.body || {};
        const aport = b.audio_port == null ? 0 : Number(b.audio_port);
        const vport = b.video_port == null ? 0 : Number(b.video_port);
        if ((!aport && !vport) || (aport && !tapPort(aport)) || (vport && !tapPort(vport))) {
            return fail(req, res, 400, 'openre.invalid_request', 'audio_port and/or video_port: integers 1024-65534 (RTCP goes to the next port)');
        }
        const base = await workerEgress(s);
        if (!base) return fail(req, res, 503, 'openre.worker_unavailable', 'the session\'s worker exposes no egress');
        const q = new URLSearchParams();
        if (vport) q.set('vport', String(vport));
        if (aport) q.set('aport', String(aport));
        const r = await egressCall(`${base}/rtp/${s.id}?${q}`);
        if (r.status === 404) return fail(req, res, 409, 'openre.tap_not_ready', (r.body && r.body.error) || 'nothing to tap yet');
        if (r.status !== 200 || !r.body || !r.body.handle) return fail(req, res, 502, 'openre.worker_error', (r.body && r.body.error) || `worker answered ${r.status}`);
        res.status(201).json({ tap: { id: r.body.handle, sdp: r.body.sdp } });
    }));
    router.delete('/sessions/:id/taps/:tap', guard('openre.session.read'), handle(async (req, res) => {
        if (req.caller.kind !== 'service') return fail(req, res, 403, 'capability.denied', 'services only');
        if (!/^[a-f0-9]{8,64}$/.test(String(req.params.tap))) return fail(req, res, 400, 'openre.invalid_request', 'bad tap id');
        const s = await loadSession(req, res, req.params.id);
        if (!s) return;
        const base = await workerEgress(s);
        if (base) await egressCall(`${base}/rtp/${s.id}/${req.params.tap}`, 'DELETE').catch(() => null);
        res.status(204).end();
    }));

    // ── Live's one feed (ORFEED): Live hands a running stream over once, as plain RTP from its media plane, to the
    // newest WebRTC worker here (workers/webrtc/live-feed.js); it is then an ordinary session with outputs and health.
    const liveId = (v) => typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v);
    const doorWaits = async (ref) => doorPlacesOn(config) && (await store.workers.alive())
        .some(w => w.kind === 'rtmp-ingest' && Array.isArray(w.endpoints && w.endpoints.door_waiting) && w.endpoints.door_waiting.includes(ref));
    const rtpParameters = (p) => p && typeof p === 'object' && Array.isArray(p.codecs) && p.codecs.length >= 1 && p.codecs.length <= 4
        && Array.isArray(p.encodings) && p.encodings.length >= 1 && p.encodings.length <= 4;
    router.post('/live-feeds', guard('openre.stream.write'), handle(async (req, res) => {
        if (!config.liveFeed.enabled) return fail(req, res, 404, 'openre.live_feed_off', 'Live\'s feed is not taken here yet');
        const c = req.caller;
        if (c.kind !== 'service' || c.sub !== 'svc:live' || c.claims.actor_type !== 'service' || c.claims.on_behalf_of || !c.subject) {
            return fail(req, res, 403, 'capability.denied', 'the direct Live service and an owner subject are required');
        }
        const b = req.body || {};
        if (!liveId(b.live_slot_id) || !liveId(b.live_stream_id)) return fail(req, res, 400, 'openre.invalid_request', 'live_slot_id and live_stream_id: Live ids, as strings');
        // A stream that came to Live by RTMP (OBS) or JSMPEG: Live's own loopback copy of it, on a source named here.
        let source = null;
        if (b.source !== undefined) {
            if (b.codecs !== undefined) return fail(req, res, 400, 'openre.invalid_request', 'codecs or source, not both');
            const s = checkSource(b.source, config.liveFeed.sources);
            if (!s.ok) return fail(req, res, s.off ? 404 : 400, s.off ? 'openre.feed_source_off' : 'openre.feed_source_refused', s.error);
            source = { kind: s.kind, url: s.url };
        }
        const codecs = b.codecs && typeof b.codecs === 'object' ? b.codecs : {};
        const kinds = ['video', 'audio'].filter(k => codecs[k]);
        if (!source && (!kinds.length || !kinds.every(k => rtpParameters(codecs[k])))) {
            return fail(req, res, 400, 'openre.invalid_request', 'codecs.video and/or codecs.audio: the RTP parameters (codecs, encodings) the media plane sends with, or source');
        }
        const d = await store.definitions.findByRef('live', 'managed_stream', b.live_slot_id);
        // Only an active stream takes a feed (the worker refuses a disabled one too: that came back as a 502 to retry).
        if (!d || d.state !== 'active' || d.owner_subject !== c.subject) return fail(req, res, 404, 'openre.stream_not_found', 'no active stream here for this Live slot and owner');
        const openNow = await store.sessions.openFor(d.id);
        // The RTMP door wins (docs/rtmp-door.md): its session already feeds the stream's places, so Live's copy never
        // goes there too; nor while a door stream of this slot waits for its session (an ingest worker lists its slot
        // in endpoints.door_waiting): Live's feed ended, the door's session starts at that worker's next beat.
        if (openNow.some(s => s.media_info && s.media_info.source === 'door') || await doorWaits(`live:managed_stream:${b.live_slot_id}`)) {
            return fail(req, res, 409, 'openre.feed_in_door', 'this stream came in through the RTMP door: its places are fed from there, not from Live\'s feed');
        }
        // The coordinator's rule (store.outputs.canSend): a destination with no stream key or a record-only stream sends
        // nothing, so it is no destination on.
        if (!(await store.outputs.canSend(d.id))) {
            return fail(req, res, 409, 'openre.feed_no_destination', 'no destination is on: nothing is sent');
        }
        // A comeback goes to the worker that holds the stream's session (it may be draining: a held session stays there);
        // anything else to the newest. A feed of Live's copy of an OBS or JSMPEG stream is recorded as rtmp or jsmpeg, on
        // a WebRTC worker all the same.
        const open = openNow.find(s => (s.worker_kind === 'webrtc' || s.protocol === 'webrtc') && s.worker_id);
        const holder = open && await store.workers.get(open.worker_id);
        const w = holder && (holder.state === 'ready' || holder.state === 'draining') ? holder : await store.workers.newestReady('webrtc');
        const port = w && w.endpoints && w.endpoints.egressPort;
        if (!port) return fail(req, res, 503, 'openre.worker_unavailable', 'no WebRTC worker is ready');
        const pick = (p) => ({ mid: p.mid, codecs: p.codecs, headerExtensions: p.headerExtensions || [], encodings: p.encodings, rtcp: p.rtcp });
        let r;
        try {
            r = await fetch(`http://127.0.0.1:${port}/feed`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
                body: JSON.stringify({ definition_id: d.id, live_slot_id: b.live_slot_id, live_stream_id: b.live_stream_id,
                    ...(source ? { source } : { codecs: Object.fromEntries(kinds.map(k => [k, pick(codecs[k])])) }) }),
            });
        } catch (err) {
            // Gone or slow: Live asks again, and a worker that did admit it answers the same session then.
            return fail(req, res, 503, 'openre.worker_unavailable', `the WebRTC worker did not answer (${err.name === 'TimeoutError' ? 'timeout' : err.message})`);
        }
        const body = await r.json().catch(() => null);
        if (r.status === 200 || r.status === 201) {
            if (!body || typeof body.session_id !== 'string') return fail(req, res, 502, 'openre.worker_error', 'the worker answered without a session');
            return res.status(r.status).json({ feed: body });
        }
        const why = (body && body.error) || `the worker answered ${r.status}`;
        if (r.status === 400) return fail(req, res, 400, 'openre.invalid_request', why);
        if (r.status === 409 && why === 'feed_no_destination') return fail(req, res, 409, 'openre.feed_no_destination', 'no destination is on: nothing is sent');
        if (r.status === 409 && why === 'feed_ended') return fail(req, res, 409, 'openre.feed_ended', 'the feed\'s session ended while it was made');
        if (r.status === 409) return fail(req, res, 409, 'openre.stream_busy', `the stream already has a session (${why})`);
        if (r.status === 404 && why === 'stream_disabled') return fail(req, res, 404, 'openre.stream_not_found', 'the stream is not active');
        // Any other 404 is a worker that takes no feed: a release from before it (API and workers deploy apart), or one
        // whose OPENRE_LIVE_FEED is off.
        if (r.status === 404 || r.status === 503) return fail(req, res, 503, 'openre.worker_unavailable', r.status === 404 ? 'the WebRTC worker takes no Live feed' : why);
        return fail(req, res, 502, 'openre.worker_error', why);
    }));

    // Connected accounts (server/accounts): for the person only, never a token.
    const ACCOUNT_PLATFORMS = ['twitch', 'kick', 'youtube'];
    const accountsFor = (req, res) => {
        if (!config.accounts.enabled) { fail(req, res, 404, 'openre.not_found', 'connected accounts are off (OPENRE_ACCOUNTS)'); return null; }
        if (!req.caller.subject) { fail(req, res, 403, 'subject.missing', 'name the person (X-OV-Subject: usr_…)'); return null; }
        return req.caller.subject;
    };
    router.get('/accounts', guard('openre.stream.read'), handle(async (req, res) => {
        const owner = accountsFor(req, res);
        if (!owner) return undefined;
        const mine = await store.accounts.list(owner);
        // Whether one chat everywhere writes in that account's chat now (a live stream of theirs, lines going there).
        const writingNow = writing() ? await chatQueue.writingOf(owner) : new Set();
        return res.json({ accounts: ACCOUNT_PLATFORMS.map((platform) => ({
            platform, state: 'not_connected', login: null, name: null, can: [], message: null, connected_at: null,
            ...(mine.find((a) => a.platform === platform) || {}),
            // Only where that platform's sign-in is set up (TWITCH_CLIENT_ID, KICK_…, GOOGLE_…): nobody is offered a dead button.
            connect_url: config.accounts[platform].clientId && config.accounts[platform].clientSecret ? `${config.baseUrl}/accounts/${platform}/connect` : null,
            chat_writing: writingNow.has(platform) && mine.some((a) => a.platform === platform && a.state === 'connected' && a.can.includes('chat')),
        })) });
    }));
    router.delete('/accounts/:platform', guard('openre.stream.write'), handle(async (req, res) => {
        const owner = accountsFor(req, res);
        if (!owner) return undefined;
        if (!ACCOUNT_PLATFORMS.includes(req.params.platform)) return fail(req, res, 404, 'openre.not_found', 'no such platform');
        return res.json({ platform: req.params.platform, removed: await store.accounts.remove(owner, req.params.platform) });
    }));

    // Ban once: the streamer's own channels only, as their connected accounts; never staff acting for them.
    const moderation = createModeration({ accounts: store.accounts,
        moderators: createModerators({ fetchImpl: rt.fetchImpl || globalThis.fetch, clientId: config.accounts.twitch.clientId }) });
    const ACTS = ['ban', 'timeout', 'lift'];
    const accountOf = (p) => {
        if (!p || typeof p !== 'object' || !MODERATED.includes(p.platform)) return null;
        const id = p.id == null ? null : String(p.id);
        const login = p.login == null ? null : String(p.login);
        if ((id === null && login === null) || (id !== null && !/^[0-9]{1,20}$/.test(id)) || (login !== null && !/^[A-Za-z0-9_.-]{1,40}$/.test(login))) return null;
        return { platform: p.platform, id, login: login && login.toLowerCase() };
    };
    const personOf = (list) => (Array.isArray(list) && list.length >= 1 && list.length <= 10 ? list.map(accountOf) : null);
    router.post('/streams/:id/moderation', guard('openre.chat.moderate'), handle(async (req, res) => {
        if (!config.chat.moderation || !config.accounts.enabled) return fail(req, res, 404, 'openre.not_found', 'ban once is off (OPENRE_CHAT_MODERATION)');
        const d = await store.definitions.get(req.params.id);
        // A service acts for one person (X-OV-Subject), a person for themselves: staff alone are never the streamer.
        if (!d || d.state === 'archived' || !req.caller.subject || req.caller.subject !== d.owner_subject) return fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
        const b = req.body || {};
        const person = personOf(b.person);
        const minutes = Number(b.minutes);
        if (!ACTS.includes(b.act)) return fail(req, res, 400, 'validation.act', 'act is ban, timeout or lift');
        if (b.act === 'timeout' && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 20160)) return fail(req, res, 400, 'validation.minutes', 'a time-out is 1 to 20160 minutes');
        if (b.reason !== undefined && (typeof b.reason !== 'string' || b.reason.length > 500)) return fail(req, res, 400, 'validation.reason', 'reason is text of at most 500 characters');
        if (!person || person.includes(null)) return fail(req, res, 400, 'validation.person', 'person is 1 to 10 accounts { platform, id or login }');
        return res.json(await moderation.act(d.owner_subject, { act: b.act, minutes: b.act === 'timeout' ? minutes : null, reason: b.reason || '', person }));
    }));

    // One title everywhere: the streamer's own channels only, as their connected accounts; never staff acting for them.
    const channelInfo = createChannelInfo({ accounts: store.accounts, fetchImpl: rt.fetchImpl || globalThis.fetch,
        clientId: config.accounts.twitch.clientId, baseUrl: config.baseUrl });
    const channelOff = (req, res) => (!config.channelInfo.enabled || !config.accounts.enabled
        ? fail(req, res, 404, 'openre.not_found', 'one title everywhere is off (OPENRE_CHANNEL_INFO)') : null);
    router.get('/categories', guard('openre.stream.read'), handle(async (req, res) => {
        if (channelOff(req, res)) return undefined;
        return res.json({ categories: searchCategories(String(req.query.q || '').slice(0, 100)) });
    }));
    const platformId = (v) => typeof v === 'string' && /^[0-9]{1,20}$/.test(v);
    router.put('/streams/:id/channel-info', guard('openre.stream.write'), handle(async (req, res) => {
        if (channelOff(req, res)) return undefined;
        const d = await store.definitions.get(req.params.id);
        // A service acts for one person (X-OV-Subject), a person for themselves: staff alone are never the streamer.
        if (!d || d.state === 'archived' || !req.caller.subject || req.caller.subject !== d.owner_subject) return fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
        const b = req.body || {};
        const change = {};
        if (b.title !== undefined) {
            change.title = cleanTitle(b.title);
            if (change.title === null) return fail(req, res, 400, 'validation.title', 'a title is 1 to 140 characters');
        }
        if (b.category !== undefined) {
            if (typeof b.category !== 'string' || !b.category.trim() || b.category.length > 100) return fail(req, res, 400, 'validation.category', 'a category is 1 to 100 characters');
            change.category = b.category.trim();
        }
        if (b.category_ids !== undefined) {
            const ids = b.category_ids;
            if (!ids || typeof ids !== 'object' || Array.isArray(ids) || Object.entries(ids).some(([k, v]) => !['twitch', 'kick'].includes(k) || !platformId(v))) {
                return fail(req, res, 400, 'validation.category_ids', 'category_ids is { twitch?, kick? }, each the platform\'s id as a string of digits');
            }
            change.category_ids = ids;
        }
        if (b.tags !== undefined) {
            if (!Array.isArray(b.tags) || b.tags.length > 20 || b.tags.some((t) => typeof t !== 'string' || t.length > 100)) return fail(req, res, 400, 'validation.tags', 'tags are at most 20 words');
            change.tags = cleanTags(b.tags);
        }
        if (!Object.keys(change).length) return fail(req, res, 400, 'validation.empty', 'name a title, a category or tags');
        const answer = await channelInfo.set(d.owner_subject, change);
        // Who came from where groups a stream's sessions by the title and category last sent here (audience_sessions).
        if (config.whoCame.enabled && (change.title || change.category)) {
            await rt.db.exec(`INSERT INTO audience_channel (stream_id, title, category, at) VALUES ($1, $2, $3, $4) ON CONFLICT (stream_id)
                DO UPDATE SET title = COALESCE(EXCLUDED.title, audience_channel.title), category = COALESCE(EXCLUDED.category, audience_channel.category), at = EXCLUDED.at`,
            [d.id, change.title || null, change.category ? categoryName(change.category) : null, rt.clock.now()]);
        }
        return res.json({ ...(change.tags ? { tags: change.tags } : {}), ...answer });
    }));

    // ── Chat of outside platforms (server/chat/; design "One system for every outside platform") ──
    // The API never talks to a platform's chat itself: the coordinator holds the readers, the writers, their limits and
    // the lease, and the two meet in the database (server/chat/queue.js).
    const chatOff = (req, res, detail) => fail(req, res, 503, 'openre.chat_off', detail);
    const WRITING_OFF = 'One chat everywhere is off on this server (OPENRE_CHAT_RELAY and OPENRE_CHAT_RELAY_OUT).';

    // OpenVibe.Chat says what may go out (held, hidden, deleted and slurs never do); a person cannot post here.
    router.post('/chat/lines', guard('openre.chat.write'), handle(async (req, res) => {
        if (req.caller.kind !== 'service') return fail(req, res, 403, 'capability.denied', 'services only: OpenVibe.Chat says which lines may go out');
        if (!writing()) return chatOff(req, res, WRITING_OFF);
        const b = req.body || {};
        const lines = Array.isArray(b.lines) ? b.lines : [];
        const deleted = Array.isArray(b.deleted) ? b.deleted : [];
        if (lines.length > 100 || deleted.length > 100) return fail(req, res, 400, 'openre.invalid_request', 'at most 100 lines and 100 deletions a request');
        // A service acting for one person (X-OV-Subject) passes lines and deletions of that person's streams only.
        const owners = new Map();
        const ours = async (id) => {
            if (!owners.has(id)) { const d = id ? await store.definitions.row(id) : null; owners.set(id, Boolean(d && d.state !== 'archived' && auth.canAccess(req.caller, d.owner_subject))); }
            return owners.get(id);
        };
        const mine = [];
        for (const l of lines) if (await ours(l && typeof l.stream_id === 'string' ? l.stream_id : '')) mine.push(l);
        // A deletion is a line id, for every stream, or { id, stream_id }. An id alone deletes on every stream, so only
        // a service acting for no one in particular (OpenVibe.Chat) may send one; anyone else names the stream.
        const everywhere = !req.caller.subject;
        const gone = [];
        for (const x of deleted) {
            if (typeof x === 'string') { if (everywhere) gone.push({ id: x, stream_id: null }); continue; }
            if (x && typeof x === 'object' && typeof x.id === 'string' && typeof x.stream_id === 'string' && await ours(x.stream_id)) gone.push({ id: x.id, stream_id: x.stream_id });
        }
        const r = await chatQueue.cleared(mine, gone);
        res.status(202).json({ ...r, ignored: r.ignored + lines.length - mine.length, ...(gone.length < deleted.length ? { deletions_ignored: deleted.length - gone.length } : {}) });
    }));

    // Written as the streamer's own accounts: only the owner, or a service naming the owner (X-OV-Subject); never staff.
    router.post('/streams/:id/chat', guard('openre.chat.write'), handle(async (req, res) => {
        if (!writing()) return chatOff(req, res, WRITING_OFF);
        if (req.caller.kind === 'service' && !req.caller.subject) return fail(req, res, 400, 'openre.invalid_owner', 'name the streamer (X-OV-Subject)');
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        if (d.owner_subject !== req.caller.subject) return fail(req, res, 404, 'openre.stream_not_found', 'no such stream definition');
        const b = req.body || {};
        const text = typeof b.text === 'string' ? b.text.replace(/\s+/g, ' ').trim() : '';
        if (!text || [...text].length > 500) return fail(req, res, 400, 'openre.invalid_request', 'text: 1 to 500 characters');
        const name = typeof b.as === 'string' ? b.as.replace(/\s+/g, ' ').trim() : '';
        const as = b.as === undefined || name === 'streamer' ? 'streamer' : name && [...name].length <= 25 ? name : null;
        if (!as) return fail(req, res, 400, 'openre.invalid_request', "as: 'streamer' (the text as it is) or a name of 1 to 25 characters");
        const to = b.to === undefined ? null : Array.isArray(b.to) && b.to.length && b.to.every((p) => CHAT_PLATFORMS.includes(p)) ? [...new Set(b.to)] : undefined;
        if (to === undefined) return fail(req, res, 400, 'openre.invalid_request', `to: a list of ${CHAT_PLATFORMS.join(', ')}`);
        if (!(await store.sessions.openFor(d.id)).some((s) => s.state === 'live')) return fail(req, res, 409, 'openre.session_not_live', 'the stream is not live: its chats are written only while it is');
        const dests = (await store.outputs.destinations(d.id)).filter((x) => CHAT_PLATFORMS.includes(x.platform) && (!to || to.includes(x.platform)));
        const place = (x) => ({ platform: x.platform, destination_id: x.id });
        const why = (x) => (!WRITES.includes(x.platform) ? `OpenVibe cannot write in ${placeName(x.platform)} chat yet.`
            : !x.enabled ? 'This destination is off.' : !x.channel_ref ? 'No channel: add the channel name to this destination.'
                : !x.chat_write ? 'Writing is off for this destination: switch it on in the stream\'s chat settings.' : null);
        const writable = dests.filter((x) => !why(x));
        let answers = [];
        if (writable.length) {
            const r = await chatQueue.say({ stream_id: d.id, text, as, to: writable.map((x) => x.platform) });
            const got = new Map((r.answers || []).map((a) => [a.destination_id, a]));
            const none = r.state === 'no_answer' ? { sent: null, why: 'No answer in time: the line may be there or not.' }
                : { sent: false, why: r.state === 'not_taken' ? 'Nothing writes chats right now, so the line was not sent.' : 'Not ready yet: try again in a few seconds.' };
            answers = writable.map((x) => got.get(x.id) || { ...place(x), ...none });
        }
        res.json({ stream_id: d.id, platforms: [...answers, ...dests.filter((x) => why(x)).map((x) => ({ ...place(x), sent: false, why: why(x) }))] });
    }));

    // The relay's lines for an app, live (Server-Sent Events). Our own copies coming back are left out.
    const listening = new Map();
    router.get('/streams/:id/chat', guard('openre.chat.read'), handle(async (req, res) => {
        if (!config.chat.enabled) return chatOff(req, res, 'This server does not read chats (OPENRE_CHAT_RELAY).');
        const d = await loadDefinition(req, res, req.params.id);
        if (!d) return;
        const who = auth.actorOf(req.caller) || 'someone';
        if ((listening.get(who) || 0) >= SSE_PER_CALLER) return fail(req, res, 429, 'rate_limited', `at most ${SSE_PER_CALLER} chat streams open at once`);
        const resume = Number(req.get('Last-Event-ID'));
        let cursor = Number.isSafeInteger(resume) && resume > 0 ? resume : await chatQueue.newest();
        listening.set(who, (listening.get(who) || 0) + 1);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        res.write('retry: 3000\n\n');
        let open = true;
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => {
            open = false;
            clearInterval(ping);
            listening.set(who, listening.get(who) - 1);
            if (!listening.get(who)) listening.delete(who);
        });
        while (open) {
            let page = { events: [], cursor, full: false };
            try { page = await chatQueue.feed(d.id, cursor); } catch { /* the database is away for a moment: try again */ }
            for (const e of page.events) {
                const payload = { ...e.payload };
                delete payload.echo;
                res.write(`id: ${e.id}\nevent: ${SSE_NAMES[e.type]}\ndata: ${JSON.stringify(payload)}\n\n`);
            }
            cursor = page.cursor;
            if (!page.full) await sleep(config.chat.feedPollMs);
        }
    }));

    router.get('/workers', guard('openre.session.read'), handle(async (req, res) => {
        if (req.caller.kind === 'user' && !req.caller.staff) return fail(req, res, 403, 'capability.denied', 'staff only');
        res.json({ workers: (await store.workers.recent(100)).map(w => ({ ...w, started_at: iso(w.started_at), ready_at: iso(w.ready_at), heartbeat_at: iso(w.heartbeat_at), drain_started_at: iso(w.drain_started_at), drain_deadline: iso(w.drain_deadline), stopped_at: iso(w.stopped_at) })) });
    }));

    return { router, publicDefinition, publicSession };
}

module.exports = { createV1Router };
