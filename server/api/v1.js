'use strict';
/**
 * OpenRestream API v1 (openre-api). Every route checks one capability for service callers; owners
 * (Network user JWT) act on their own streams. Errors are RFC 9457 problem+json.
 *
 *   GET    /api/v1/streams                      openre.stream.read     list (owner, ?external_ref=live:managed_stream:12)
 *   POST   /api/v1/streams                      openre.stream.write    create → first ingest key, shown once
 *   GET    /api/v1/streams/:id                  openre.stream.read     definition + ingest URLs + key hints
 *   PATCH  /api/v1/streams/:id                  openre.stream.write
 *   DELETE /api/v1/streams/:id                  openre.stream.write    archive (refused while live)
 *   GET    /api/v1/streams/:id/keys             openre.stream.read     key metadata (never a key)
 *   POST   /api/v1/streams/:id/keys/rotate      openre.key.rotate      { grace_seconds, end_sessions } → new key, shown once
 *   GET    /api/v1/streams/:id/destinations     openre.output.read
 *   POST   /api/v1/streams/:id/destinations     openre.output.write
 *   PATCH  /api/v1/destinations/:id             openre.output.write    stream_key / srt_passphrase are write-only
 *   DELETE /api/v1/destinations/:id             openre.output.write
 *   POST   /api/v1/destinations/:id/test        openre.output.write    URL rules + DNS + TCP reachability
 *   POST   /api/v1/destinations/:id/start|stop  openre.output.write    for the stream's live session
 *   GET    /api/v1/destinations/:id/logs        openre.output.read
 *   GET    /api/v1/streams/:id/destination-viewers openre.session.read (services only) per-active-destination
 *                                  live viewer counts from the platforms ({platform, viewers, at};
 *                                  viewers:null with a reason when the platform cannot answer)
 *   GET    /api/v1/sessions                     openre.session.read    ?stream_id=&state=open|live|ended|failed
 *   GET    /api/v1/sessions/:id                 openre.session.read    session + transitions + outputs + recording
 *   GET    /api/v1/sessions/:id/playback        openre.session.read    playback descriptor
 *   POST   /api/v1/sessions/:id/end             openre.session.end     the owning worker disconnects the encoder
 *   GET    /api/v1/sessions/:id/outputs         openre.output.read     outputs with health
 *   GET    /api/v1/sessions/:id/output-deliveries openre.session.read   direct Live only, worker receipts
 *   GET    /api/v1/outputs/:id/logs             openre.output.read
 *   GET    /api/v1/workers                      openre.session.read    worker generations (staff/services)
 *   POST   /api/v1/sessions/:id/taps            openre.session.read    services: the live WebRTC session's media as RTP
 *                                                                      to this host's ports { audio_port?, video_port? }
 *                                                                      → { tap: { id, sdp } } (12-05: Live's AI listener)
 *   DELETE /api/v1/sessions/:id/taps/:tap       openre.session.read    services: close a tap
 *   POST   /api/v1/chat/lines                   openre.chat.write      services (OpenVibe.Chat): { lines, deleted } what
 *                                                                      Chat cleared to go out and what OpenVibe deleted
 *   POST   /api/v1/streams/:id/chat             openre.chat.write      { text, as: 'streamer' | a name, to?: [platform] }
 *                                                                      → each platform: sent with its id, or held and why
 *   GET    /api/v1/streams/:id/chat             openre.chat.read       SSE: line | deleted | status, id = resume point
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { StoreError } = require('../store/definitions');
const { testDestination } = require('../destination-test');
const { createDestinationViewers } = require('../destination-viewers');
const { createChatQueue } = require('../chat/queue');
const { CHAT_PLATFORMS, WRITES } = require('../chat');
const { placeName } = require('../chat/relay-out');

const SSE_NAMES = { 'openre.chat.message': 'line', 'openre.chat.deleted': 'deleted', 'openre.chat.status': 'status' };
const SSE_PER_CALLER = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function iso(ms) { return ms ? new Date(ms).toISOString() : null; }

function createV1Router({ rt, auth, liveLink = null }) {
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
        if (d) res.json({ stream: await publicDefinition(d) });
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
            record_to: b.record_to,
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

    router.post('/streams/:id/destinations', guard('openre.output.write'), handle(async (req, res) => {
        const d = await loadDefinition(req, res, req.params.id);
        if (d) res.status(201).json({ destination: await store.outputs.createDestination(d.id, req.body || {}) });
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

    router.get('/sessions/:id/playback', guard('openre.session.read'), handle(async (req, res) => {
        const s = await loadSession(req, res, req.params.id);
        if (s) res.json({ playback: await store.sessions.playback(s) });
    }));

    router.post('/sessions/:id/end', guard('openre.session.end'), handle(async (req, res) => {
        const s = await loadSession(req, res, req.params.id);
        if (!s) return;
        const requested = await store.sessions.requestEnd(s.id, auth.actorOf(req.caller));
        res.status(requested ? 202 : 409).json({ requested, state: (await store.sessions.get(s.id)).state });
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

    // ── Chat of outside platforms (server/chat/; design "One system for every outside platform") ──
    // The API never talks to a platform's chat itself: the coordinator holds the readers, the writers, their limits and
    // the lease, and the two meet in the database (server/chat/queue.js).
    const chatQueue = createChatQueue({ db: rt.db, clock: rt.clock });
    const chatOff = (req, res, detail) => fail(req, res, 503, 'openre.chat_off', detail);
    const WRITING_OFF = 'One chat everywhere is off on this server (OPENRE_CHAT_RELAY_OUT).';

    // OpenVibe.Chat says what may go out (held, hidden, deleted and slurs never do); a person cannot post here.
    router.post('/chat/lines', guard('openre.chat.write'), handle(async (req, res) => {
        if (req.caller.kind !== 'service') return fail(req, res, 403, 'capability.denied', 'services only: OpenVibe.Chat says which lines may go out');
        if (!config.chat.relayOut) return chatOff(req, res, WRITING_OFF);
        const b = req.body || {};
        const lines = Array.isArray(b.lines) ? b.lines : [];
        const deleted = Array.isArray(b.deleted) ? b.deleted : [];
        if (lines.length > 100 || deleted.length > 100) return fail(req, res, 400, 'openre.invalid_request', 'at most 100 lines and 100 deletions a request');
        // A service acting for one person (X-OV-Subject) passes lines of that person's streams only.
        const owners = new Map();
        const mine = [];
        for (const l of lines) {
            const id = l && typeof l.stream_id === 'string' ? l.stream_id : '';
            if (!owners.has(id)) { const d = id ? await store.definitions.row(id) : null; owners.set(id, Boolean(d && d.state !== 'archived' && auth.canAccess(req.caller, d.owner_subject))); }
            if (owners.get(id)) mine.push(l);
        }
        const r = await chatQueue.cleared(mine, deleted);
        res.status(202).json({ ...r, ignored: r.ignored + lines.length - mine.length });
    }));

    // Written as the streamer's own accounts: only the owner, or a service naming the owner (X-OV-Subject); never staff.
    router.post('/streams/:id/chat', guard('openre.chat.write'), handle(async (req, res) => {
        if (!config.chat.relayOut) return chatOff(req, res, WRITING_OFF);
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
