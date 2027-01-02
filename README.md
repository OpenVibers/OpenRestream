# OpenRestream

> Open restreaming at openre.stream: go live once from OBS or any RTMP encoder and stream to Twitch, YouTube, Kick and
> any RTMP, RTMPS or SRT server at the same time, with OpenVibe Live on by default. Underneath: stream definitions,
> keys, sessions, transport workers, outputs and output health.

**Live site:** https://openre.stream · **API docs:** https://openvibe.services · **For AI:** https://openre.stream/llms.txt
**Run it:** `npm ci && npm run dev` (Node 22.12 or newer) · **Tests:** `npm test`

**Status:** alpha (roadmap Wave 7). Tested end to end with real RTMP. Deployed internally on `openvibe-ovh` since 2026-09-23 (API and coordinator on 127.0.0.1:4500; RTMP ingest public on port 1936 at `ingest.openre.stream` since the cutover runbook's phase A on 2026-09-23; Live wired with `OPENRE_URL` and an `openre.session.*` subscription; one rehearsal broadcast passed). **openre.stream serves its own site since 2026-10-09** (plan T11, cutover step B0 (a)): sign in with OpenVibe, create a stream with its RTMP key, and send it to other channels. No Live slot is ingested here yet: every slot is still ingested by Live until its per-slot cutover (`docs/cutover.md` phase B).
**Domain:** `openre.stream` (UI + API), `ingest.openre.stream` (RTMP, DNS only)
**Plan:** OpenVibe End-to-End Realignment & Implementation Plan, revision 3 (20 Sep 2026), §10, §10.5, §15.10; ADR-009 (binding), ADR-004, ADR-006, ADR-007.
**License:** AGPL-3.0 (same as every OpenVibe service).

## Purpose

The ingest/restream control plane and runtime extracted from OpenVibe.Live. Live keeps the creator/channel product and observes sessions through OpenRestream APIs and events; transport workers survive Live deploys **and OpenRestream API deploys**. This is the permanent fix for "restarting Live drops live RTMP streams" (hazard H1).

## Owns

- stream (input) definitions, owned by a canonical subject (`usr_…`), with typed references to other services' entities (`live:managed_stream:12`, `live:user:45`)
- ingest keys: SHA-256 only, shown once at creation/rotation; rotation revokes the old key immediately or after a grace period (`openre.key.rotate`)
- ingest sessions: `starting → live → ending → ended | failed`, with the owning worker, its generation and a lease
- transport workers and their generations (who owns which session; new sessions reach the newest ready generation; old ones drain)
- restream destinations (URL + key sealed with AES-256-GCM, never returned in full), outputs with health, progress and bounded logs, a circuit breaker per destination
- each destination's picture in its own shape: as it is (the default), upright 9:16 or square, cut where the streamer placed it. With `OPENRE_SHAPES=on` (off by default) a destination's `shape` in `POST /api/v1/streams/:id/destinations`, `PATCH`/`GET /api/v1/destinations/:id` is the object `{ kind: same|upright|square, fit: crop|blurred_sides, x: 0..1, y: 0..1 }` (x from the left, y from the top, kept to a hundredth, null the middle; a key left out keeps what is saved; any other key or value is a 400). `blurred_sides` shows the whole picture over its own copy, blurred from a picture a sixteenth of the size. The catalogue's `shape` says which picture a platform likes (TikTok, Instagram: upright; `GET /api/v1/platforms` answers it, `same` otherwise) and the destination form proposes it; only the streamer switches it. With it, the places of one stream that get the same shape and size share one encode on our server, at most `OPENRE_SHAPES_ROOM` (default 2) at once; a place of another shape then waits and says so, offers your own machine (OpenVibe.Link), and is never sent in another shape. The destination form shows the stream's newest picture with the shape's frame on it to drag (mouse, touch or arrow keys), the result beside it, and what it costs and where it is made. Off, `shape` is the word `as_is|upright|square` with `crop_x` (0–100) as before
- recording *requests* to OpenVibe.Media, and the migration map from Live ids
- who came from where (`server/audience.js`, `OPENRE_AUDIENCE`, off by default): each live session's places counted once a minute (OpenVibe's viewers as Live counts them, each platform's viewers, chat lines, people, how many wrote before in the last 30 days, paid lines: those the platform marked `paid`), answered at `GET /api/v1/sessions/:id/audience` and over the last 1 to 30 days at `GET /api/v1/streams/:id/audience?days=30&tz=Europe/Berlin` (by place, where a person who wrote in five of the streams is one person, by weekday and hour in the time zone asked for, by title and category once 5 streams are counted), shown to the streamer at `/streams/:id/audience`, and sent as `openre.session.audience` with each place's totals when a counted session ends (`openre.stream.read`, the streamer's own); a number a place does not give is null and named in `not_given`, minutes watched says it is an estimate. Counts only: no name, no text; "wrote before" keeps an HMAC of stream + platform + writer id, deleted 30 days after the last line. All of it, with each counted stream's title and category, is in the person's export and deletion
- the lifecycle events `openre.session.started|ended|failed|audience`, `openre.output.healthy|failed`, `openre.recording.requested`, `openre.key.rotated`

## Does not own

- channel presentation, discovery, watch pages, the creator dashboard (Live)
- recording bytes and finalisation (Media: it records, finalises, thumbnails and fires `vod.ready`)
- chat, money, identity

## Depends on

- OpenVibe.Network (JWKS for service tokens and user JWTs; OAuth client `openre`; client-credentials tokens for Events/Media)
- OpenVibe.Events (event relay; optional: rows wait in the outbox)
- OpenVibe.Media (recording requests; optional: sessions work without it)
- OpenVibe.Contracts v0.76.0 (ids, problem+json, capability checks), OpenVibe.SDK v0.26.0 (`db`, PostgreSQL outbox, token client, per-actor limits, the `service` kit), OpenVibe.Shared v2.5.0 (Frame, readiness), pinned by release tarball
- **PostgreSQL 18 and Valkey 9** (OpenVibe.Host `roles/data/`, ADR-035): the store every OpenRestream process shares, and the API's per-actor limit counters (optional)
- OpenVibe.Live (`live.lineage.resolve`: which channel a Live-linked stream belongs to)
- node-media-server 2.7.4 (the RTMP session code Live runs) and the system ffmpeg

## What is ported, per protocol

| Transport | Live source | In OpenRestream | State |
|---|---|---|---|
| RTMP ingest | `server/streaming/rtmp-server.js` (node-media-server) | `workers/rtmp-ingest.js` — same NMS session code; OpenRestream's own keys; publish renamed to `/live/<session id>` so no key reaches a play URL; loopback RTMP play + HTTP-FLV per generation; SO_REUSEPORT drain | **ported, tested with real ffmpeg** |
| Restream (RTMP source) | `server/streaming/restream-manager.js` | `workers/restream/*` — same ffmpeg arguments (codec copy from HTTP-FLV), Twitch→RTMPS, Kick `/app`, SRT options, live ACK by `-progress`, backoff, rapid-crash circuit breaker, destination cooldown | **ported, tested with real ffmpeg** |
| Restream from a JSMPEG source | same | `jsmpegArgs()` — re-encodes the worker's MPEG-TS data tap (`http://127.0.0.1:<tapPort>/tap/<session>.ts`) | **ported, tested with real ffmpeg** |
| Restream from a WebRTC source | same | `webrtcArgs()`/`rtpInputArgs()` — re-encodes a mediasoup PlainRTP consumer the owning worker sends to ffmpeg's ports (SDP written by the worker's egress API) | **ported, tested with real ffmpeg + mediasoup** |
| Recording | `server/streaming/recorder.js` + `server/media-client.js` | `server/store/recordings.js` + `server/media-client.js` — same Media API v1 calls (create VOD, `ingest/rtmp` for RTMP, `ingest/rtp/start|stop` for WebRTC, finalize, delete shell / clips-only) driven by the coordinator | **ported (RTMP + WebRTC)**, tested against a stub Media |
| WebRTC (WHIP ingest + SFU + viewer signaling) | `whip-handler.js` + `webrtc-sfu.js` + `broadcast-server.js` (mediasoup; one worker owns all of it) | `workers/webrtc.js` + `workers/webrtc/{sfu,sdp,signaling}.js` — WHIP (RFC 9725) admission by key, one mediasoup Router per session, `/b/<key>` broadcaster + `/w/<id>` viewer signaling, loopback RTP/SDP egress for restream/recording/thumbnails; SO_REUSEPORT drain | **ported, tested with real mediasoup** |
| Live thumbnails | `media-proxy/live-thumbs.js` | `workers/thumbnails.js` — the owning worker grabs a frame from its own source (FLV, MPEG-TS tap or a PlainRTP consumer) and uploads it to Media (object ns `live`); the session carries `thumbnail_url` | **ported, tested against a stub Media** |
| JSMPEG | `jsmpeg-relay.js` | `workers/jsmpeg.js` — MPEG-TS POST admission by key in path, WebSocket viewers by playback id, loopback MPEG-TS data tap for restream; SO_REUSEPORT drain | **ported, tested with real ffmpeg** |
| OAuth-linked destinations (per go-live Twitch/YouTube key refresh, YouTube broadcast creation) | `restream-manager._refreshDestFromConnection` | no (Live owns platform OAuth); OpenRestream pushes to the stored key | **not ported** |
| Viewer counts from platforms, chat relay, PowerChat | restream-manager / integrations | no (product features, stay in Live) | not in scope |

## Processes

```
                ┌───────────────── one PostgreSQL database, ov_openre (ADR-035), through PgBouncer ─────────────────┐
openre-api (4500)            openre-session-coordinator        openre-rtmp-ingest@<release>      openre-restream-worker@<release>
 API + UI + /play proxy       leases, generations, drain,       0.0.0.0:1936 publish (reuseport)  one ffmpeg per output, pulls the
 definitions, keys,           output assignment, recording      127.0.0.1 play + HTTP-FLV         session's HTTP-FLV from its worker
 destinations, end requests   requests (Media), event relay     per generation
```

- **No process depends on another at runtime.** Workers need only the database. The API owns no transport; restarting it never touches a session (`test/api-restart.test.js`, `test/rtmp-e2e.test.js`).
- **Generations.** Each worker process registers as generation N+1 of its kind. When a newer generation is `ready`, the coordinator marks older ones `draining` (deadline `OPENRE_DRAIN_MAX_MS`, default 24 h). A draining RTMP worker closes its public listener (the kernel sends new encoder connections to the new generation through the shared port) and keeps its publishers; a draining restream worker keeps its outputs. Idle → the process exits 0 by itself. At the deadline, remaining sessions are ended (encoders reconnect to the newest generation) and remaining outputs are handed over.
- **Leases.** Every heartbeat (2 s) renews the worker and the lease of every session it owns in one transaction. A worker silent for `OPENRE_WORKER_LEASE_MS` (15 s) is `lost`: its sessions fail (`openre.session.failed`), its outputs go back to `pending` for another worker. A lost worker that wakes up drops its transports and exits.
- **Isolation.** An output only ever changes its own row. A dead destination fails (`openre.output.failed`, destination cooldown 15 min → 24 h, started over when its owner saves a new key, passphrase or address or turns it on again) and the session stays live (`test/rtmp-e2e.test.js`, `test/sessions.test.js`, `test/coordinator.test.js`).
- **Store.** PostgreSQL 18 through PgBouncer (`ov_openre` on the host's data role, ADR-035; schema in [migrations/](migrations/)), shared by every OpenRestream process. Every transaction is SERIALIZABLE (`server/store/index.js`): an ingest worker admitting a publish and the coordinator failing a lost worker's session conflict, and PostgreSQL makes one of them retry. Admission is async, so the RTMP worker admits a publish before node-media-server's own publish handling runs. Valkey holds the API's per-actor limit counters.
- **Telemetry.** Each HTTP request is aggregated by route template, method and status class, never by raw URL; `/shared`, static assets, health, readiness and `/metrics` are not counted. Once a minute one `http.request` sample per key, plus the active-requests, p95 latency and event-loop-lag gauges, is written to this service's own `telemetry_samples` table (openvibe-sdk 0.46 telemetry, the `platform.telemetry-sample@1` shape); rows older than 14 days are deleted daily. `server/app.js` mounts openvibe-sdk's `telemetryMiddleware` (a no-op until init) and `server/index.js` calls `telemetry.init()` at production start, runs the retention and flushes on stop. The table is created by migration `migrations/0005_telemetry.sql`.

## Running it

```bash
npm install
cp .env.example .env              # set OPENRE_SECRETS_KEY (openssl rand -hex 32)
npm run dev                       # openre-api on http://127.0.0.1:4500
npm run coordinator               # in other terminals
npm run rtmp-ingest
npm run restream-worker
npm test                          # every test/*.test.js; the RTMP e2e test needs ffmpeg on PATH
```

Node 22 (≥ 22.12 for `reusePort`): `fnm exec --using=22.22.1 npm test`.

## Capabilities

Implemented here (the service manifest's `capabilities`, audience `openvibe.openre`; routes under
[Auth](#auth)): `openre.stream.read`, `openre.stream.write`, `openre.key.rotate`,
`openre.session.read`, `openre.session.end`, `openre.output.read`, `openre.output.write` and `openre.resource.read`.

Called elsewhere, as the service principal `openre` (client credentials from Network):

| Service | Grant | Why |
|---|---|---|
| OpenVibe.Events | `events.event.publish` | the coordinator's outbox relay (`openre.*` events) |
| OpenVibe.Live | `live.lineage.resolve` | the channel a Live-linked stream definition belongs to |
| OpenVibe.Media | `media.object.upload` (namespace `live`) | recording requests and live thumbnails |
| OpenVibe.Media | `media.object.read` (namespace `live`), **not granted yet** | Always on: what Media says of a recording before and while it plays, its signed URL, and the list of the recordings OpenVibe.Live made of a stream |

The full grant list, including what Live needs to call OpenRestream, is under "Grants the lead adds in
Network" below.

## Auth

Services call with an OpenVibe.Network client-credentials token (audience `openvibe.openre`), verified offline against the Network JWKS (openvibe-sdk/auth `createNetworkKeys` + `verifyServiceToken`: a key rotation is honoured on an unknown kid); each route checks one capability. A service may send `X-OV-Subject: usr_…` to act for one owner (it is then limited to that owner's streams). Browsers/owners use the Network user JWT (`ov_token` cookie from `/auth/login`, or Bearer; `verifyUserToken`, which refuses service principals and typed tokens such as realtime tickets and FedCM assertions) and act on their own streams; Network role `admin` is staff (read all, end sessions).

| Capability | Routes |
|---|---|
| `openre.stream.read` | `GET /api/v1/streams[?external_ref=live:managed_stream:12]`, `GET /api/v1/streams/:id` (with `chat_connect`: while one chat everywhere finds no account to write as, one plain line saying which account to connect, else null), `GET /api/v1/streams/:id/keys`, `GET /api/v1/accounts` (each account's `chat_writing`: one chat everywhere writes in that chat now, for the Go live panel) |
| `openre.stream.write` | `POST /api/v1/streams` (first key, shown once), `PATCH`/`DELETE /api/v1/streams/:id` |
| `openre.key.rotate` | `POST /api/v1/streams/:id/keys/rotate {grace_seconds, end_sessions}` (new key, shown once) |
| `openre.session.read` | `GET /api/v1/sessions`, `GET /api/v1/sessions/:id`, `GET /api/v1/sessions/:id/playback`, `GET /api/v1/workers` |
| `openre.session.end` | `POST /api/v1/sessions/:id/end` |
| `openre.output.read` | `GET /api/v1/streams/:id/destinations`, `GET /api/v1/streams/:id/chat-places`, `GET /api/v1/sessions/:id/outputs`, `GET /api/v1/destinations/:id`, `GET /api/v1/destinations/:id/logs`, `GET /api/v1/outputs/:id/logs` |
| `openre.output.write` | `POST /api/v1/streams/:id/destinations`, `PATCH`/`DELETE /api/v1/destinations/:id`, `POST /api/v1/destinations/:id/test|start|stop`; chat places: `POST /api/v1/streams/:id/chat-places {platform: discord\|telegram, name?, on?, room?, secret}`, `PATCH`/`DELETE /api/v1/chat-places/:id`, `POST /api/v1/chat-places/:id/test` (one line "OpenVibe is connected to this chat." and `said`, what the platform answered in plain words; Telegram also `reads`, false while the bot's privacy mode is on, with what to press in BotFather). A secret (Discord's webhook address, the streamer's own Telegram bot token) is sealed like a stream key and never answered: `has_secret` and `hint` (its last 4 characters). The list's `read` is a Telegram place's reader as the coordinator last saw it (`{ state, error }`: privacy mode, another program polling the bot), else null. At most 5 a stream; 503 `openre.chat_places_off` until `OPENRE_CHAT_RELAY` and `OPENRE_CHAT_RELAY_OUT` are on |
| `openre.resource.read` | `GET /api/v1/resources`, `GET /api/v1/resources/:ovrn` (service tokens only, loopback; kind `openre.stream`) |
| `openre.chat.write` (proposed) | `POST /api/v1/chat/lines {lines, deleted}` (services only: OpenVibe.Chat passes what it cleared, `may_go_out: true`, with `writer: {id, name, bot, picture}` (an https picture, shown only where a writer takes one for each line, never added to the text), and what OpenVibe deleted, each `{id, stream_id}`, an id alone only from a service acting for no one; a line more than a minute old when the coordinator takes it is dropped; 202 with counts. A line born on OpenVibe goes to every enabled Twitch, Kick and YouTube destination of the live session, `chat_write` or not (Chat sends only while the streamer has one chat everywhere on), once a channel; a line born on another platform only where `chat_write` is on; a destination that names no channel writes in the owner's own connected account's (Twitch login, Kick slug, YouTube channel id), a named channel still wins and the account writes only in its own), `POST /api/v1/streams/:id/chat {text, as: 'streamer' or a name, to?: [twitch, kick, youtube]}` (each platform: `sent: true` with the platform's `id`, or `sent: false` with `why`; `sent: null` when no answer came in time) |
| `openre.chat.read` (proposed) | `GET /api/v1/streams/:id/chat`: Server-Sent Events `line`, `deleted`, `status` of the stream's chats as the relay reads them, our own copies left out; the event `id` resumes (`Last-Event-ID`); at most 5 open per caller |

The resource index pages active and disabled stream definitions for OpenVibe.Services. Streams are person-owned, so summaries have no project ID or OVRN; the single-resource route returns 404 for every name.

The ids were proposed in [docs/capabilities-proposal/](docs/capabilities-proposal/) with the service manifest ([docs/service-manifest-proposal.json](docs/service-manifest-proposal.json)) and are registered in `openvibe-contracts` since v0.16.0 (this repository pins v0.49.0). `server/auth/index.js` grants them with the contracts rule (exact id or `family.*`) and defers to `capabilities.check()` for every id the installed contracts know. Errors are RFC 9457 problem+json with a stable `code`.

**Grants the lead adds in Network** (`[client, capability, audience]`):

- `[live, openre.stream.read, openvibe.openre]`, `[live, openre.stream.write, openvibe.openre]`, `[live, openre.key.rotate, openvibe.openre]`, `[live, openre.session.read, openvibe.openre]`
- `[openre, events.event.publish, openvibe.events]`
- `[openre, live.lineage.resolve, openvibe.live]` (the channel lineage of Live-linked streams)
- `[live, events.subscription.manage, openvibe.events]` if Live creates its own `openre.session.*` subscription (or an operator creates it)
- `[openre, media.object.upload, openvibe.media]` with namespace `live` (recording requests: VOD create, ingest, finalize and the delete of an empty shell; live thumbnails).
- `[openre, media.object.read, openvibe.media]` with namespace `live`: missing today. Media's read verb is `media.object.read` alone (upload does not grant it) and it also lists. Without it Media answers 403 to Always on: nothing plays, no plan changes, and the always-on answer says Media could not be asked.
- OAuth client `openre` (authorization code + client credentials) with redirect `https://openre.stream/auth/callback`.

## Always on

`OPENRE_ALWAYS_ON` (off by default, in `.env.example`): a stream's owner keeps a rerun plan (`GET/PUT /api/v1/streams/:id/always-on`: their own finished recordings in order, the hours, the time zone). With it on, the RTMP ingest worker (`workers/rerun-sessions.js`, every heartbeat) opens a **rerun session** for each plan that says a rerun plays now and plays the recordings from Media one after the other (`workers/rerun.js`). A rerun session says `rerun: true` in every session and output event and in the session API; it is not counted as live on the front page, is never recorded and never posted as live, and its outputs go only to the places whose catalogue entry allows reruns (OpenVibe.Live takes it when the stream mirrors there). A recording that fits every place as it was streamed (H.264 + AAC within each place's limits in the catalogue) is passed on as it is, never encoded; then its day is in the rerun's name only, not on the picture. One that does not fit is encoded at the lowest priority with "Recorded <day>" on the picture. Each time a recording starts, the session's `media_info` says which (`recording_id`) and the day it was streamed (`recorded_at`, that recording's start, ISO), in the session API too, so OpenVibe.Live can show the recording's day; the streamer taking the session over clears both. A recording OpenVibe.Media keeps only in cold storage (Backblaze) is never offered or read, and the always-on answer says why for each recording (`offered`, `why_not`). **Recordings OpenVibe.Live made** (`server/live-recordings.js`): most streams are recorded by Live through Media, so a plan can also hold `live:vod:<Media id>`. OpenRestream never guesses whose one is: a `live:` ref on a stream can be typed by its owner, so it proves nothing alone. Live's lineage answer (the one the coordinator already keeps, `live.lineage.resolve`, at most an hour old) must say the stream's one slot and its owner's subject are the same Live account, linked to this owner; then Media is asked, with OpenRestream's own token, for that Live user's recordings of that slot in app `live`, and each answer must name that user and slot, be finished and public. `GET …/always-on` lists both kinds newest first (`kind`, `id`, `recorded_at`, `day`, `duration_seconds`, `title`, `picture` when Media has one), Live's list kept a minute, and `live_recordings` says whether Live's could be listed and why not, and `not_playing`: each chosen one of Live's that may not play now with why (deleted, made private or taken down since, not yours: `offered: false`; Media not answering: `offered: null`). `PUT` takes both kinds; a new Live id is asked of Media then and there (somebody else's, another slot's, one not finished or not public: 400; Media down: 503 `openre.media_unreachable`, nothing saved), one already in the plan stays, and old plans stay valid. The player asks Media again right before each plays and every 30 s while it does: one that is no longer theirs or public is passed over with its reason in the log; one Media cannot answer for is passed over and the next is played, and only when none could be asked does the session end, with the plan as it was. Live's are encoded (OpenRestream does not know how they were streamed), within the same room. When the streamer goes live over RTMP on the worker that plays their rerun, they take over that same session at their first keyframe: the places see no reconnect, and OpenVibe.Live is told `openre.session.started` again with `rerun: false`. Otherwise it ends `streamer_live` when the streamer goes live on any protocol (in the admission itself, so at once; the live stream then goes to all their places), `rerun_hours` at the end of the plan's hours, `rerun_room` when more than `OPENRE_ALWAYS_ON_ROOM` sessions are open (the newest rerun first), `rerun_off` when the plan is switched off, `rerun_over` when no chosen recording may play any more (that stream then rests 10 minutes), and `drain` when its worker generation drains (the newest starts it again).

## Anything in

`OPENRE_SOURCES` (off by default, in `.env.example`): a stream can take its picture from an address OpenRestream pulls itself, not only from an encoder (`GET/POST /api/v1/streams/:id/sources`, `PATCH/DELETE …/sources/:source`, `POST …/sources/:source/start` and `/stop`; `{ kind, url, name, auto: manual | when_nobody_is_live }`). Step 1 pulls HTTP-FLV, HLS (playlists and segments fetched by us, every address a playlist names checked), RTSP(S) (an IP camera, through a loopback relay that alone reaches the camera, over TCP, and adds the login), SRT (caller) and RTMP(S) (`docs/anything-in.md`). Never a private address, never this server's own. Started, a source is an ordinary session of its stream on the RTMP ingest worker (`workers/pull-sessions.js`, `media_info.source` `pull`): places, hold, chat and recording as for any session. H.264 + AAC is copied, H.264 with no sound gets silence added, anything else is encoded once, at most `OPENRE_SOURCES_ROOM` (2) at a time on a worker. The streamer publishing RTMP to that worker takes the same session over at their first keyframe (`took_over: 'pull'`); going live anywhere else ends it `streamer_live`. A source started by hand then stays stopped; one that runs when nobody is live comes back after. At most `OPENRE_SOURCES_MAX` (5) sources a person; the address must answer and show its picture within `OPENRE_SOURCES_CONNECT_MS` (10 s).

## Events

Written to `event_outbox` in the same transaction as the change (openvibe-sdk `createPgOutbox`); the coordinator's relay publishes them with OpenRestream's service token. Envelopes validate against `events.event-envelope@1`; `visibility: internal`; no payload ever carries an ingest key or a destination key.

| Type | Subject | When |
|---|---|---|
| `openre.session.started` | `ingest_session` | a session reached live (payload: owner, protocol, worker + generation, `external_refs`, `mirror_to_live`, playback descriptor) |
| `openre.session.ended` | `ingest_session` | a session that had been live ended (duration, reason) |
| `openre.session.failed` | `ingest_session` | worker lost, lease expired, … (`was_live`, reason) |
| `openre.output.healthy` / `openre.output.failed` | `output` | an output confirmed live / gave up (error, cooldown) |
| `openre.recording.requested` | `recording` | Media accepted the recording request (Media app + VOD id) |
| `openre.recording.failed` | `recording` | a recording could not start (e.g. `recording is not available for jsmpeg`) |
| `openre.key.rotated` | `stream` | new key id + hint, retired key ids, grace end |
| `openre.chat.message` | `chat_line` | a line of a destination's Twitch, Kick, YouTube, Owncast, PeerTube, GoodGame, Rumble, zap.stream (Nostr) or TwitCasting chat (writer, picture, badges, emotes, reply, born on); only with `OPENRE_CHAT_RELAY=on`, the platform in `OPENRE_CHAT_PLATFORMS` (Twitch alone by default) and the destination's `chat_read` on; `echo: true` when it is our own copy written there by one chat everywhere (`OPENRE_CHAT_RELAY_OUT`, destinations with `chat_write` on) |
| `openre.chat.deleted` | `destination` | the platform took lines away (ids, one writer, or all) |
| `openre.chat.status` | `destination` | a chat connected, is reconnecting (reason in plain words) or stopped |
| `openre.poll.started` / `openre.poll.result` | `poll` | a poll opened / ended with its final counts, in total and by platform (never who voted); only with `OPENRE_POLLS=on` |

The chat routes need `OPENRE_CHAT_RELAY` (reading; writing needs it too, since the writers run in the relay) and `OPENRE_CHAT_RELAY_OUT` (writing) on; off, they answer 503 `openre.chat_off`. The API never talks to a platform's chat: it queues in `chat_out` (migration 0018) and the coordinator, which holds the writers, their limits and the lease, takes from there each tick; an app's line that no coordinator took within 3 s is given up and never sent late. `openre.chat.read`/`write` are not in openvibe-contracts yet, so a service is refused (`capability.unknown`) until that release; owners already use the stream routes. The stream page's Chat card shows each chat platform's destination (connected or not, lines a minute, last error) with its read and write switches.

Chat lines are not written inside a transaction: there is no change to go with them. Their payload schemas are proposed in [docs/capabilities-proposal/events/](docs/capabilities-proposal/events/).

## Playback

`GET /api/v1/sessions/:id/playback` returns a descriptor: `flv.internal_url` (loopback HTTP-FLV on the worker that holds the session — for services on this host), `flv.public_url` (`https://openre.stream/play/<session>.flv`, proxied by the API for non-private streams), `rtmp.internal_url` (loopback RTMP play, what Media records from). A **jsmpeg** session's descriptor is `jsmpeg: { ws_url, width, height }` (`ws_url` is the worker's public WebSocket path carrying the session's playback id, never the key; `width`/`height` come from the ffmpeg POST path), plus `jsmpeg.tap_internal_url`, the loopback MPEG-TS tap the restream worker reads. A **webrtc** session's descriptor is `webrtc: { signaling_url, announced_ip }` (`signaling_url` is `ws(s)://<host>:<port>/w/<session id>`, the viewer signaling endpoint keyed by playback id, never the key; Live's watch page runs the mediasoup-client `sfu-viewer-*` flow against it). Every descriptor also carries `thumbnail_url` (the Media object the worker's latest grabbed frame was uploaded to, or `null`) and the session API reports `viewers` (connected consumers / relay sockets, from the worker heartbeat); `hls` is `null` (not produced). Live's player keeps using its own `/api/streams/rtmp-proxy/:id.flv`, which for an OpenRestream session proxies `flv.internal_url` (see the Live patch). **AI taps** (decision 6: they stay in Live and read OpenRestream's sources, never a Live-local ingest): an **rtmp** session's `flv.internal_url` (loopback HTTP-FLV) and a **webrtc** session's RTP descriptor on the owning worker's loopback egress API — `GET /rtp/<session id>/describe` (the codec facts, e.g. for Media's RTP ingest) and `GET /rtp/<session id>?vport=<p>&aport=<p>` (the SDP a pulling ffmpeg reads, a PlainRTP consumer per producer). Both are loopback-only, reachable by services on the worker's host.

## Recording

When a session is live and its definition says `recording_mode` `vod` or `clips`, the coordinator asks Media, exactly as Live's recorder does: `POST /api/v1/<MEDIA_APP_ID>/vods` (title, Live `user_id`/`managed_stream_id` from the typed references so the VOD lands in the Live channel's gallery, visibility, `meta.openre_session_id`), then `POST …/vods/:id/ingest/rtmp { rtmp_url: rtmp://127.0.0.1:<play port>/live/<session id> }`. When the session ends: `POST …/finalize` (clips-only recordings are then deleted, as Live does). A disk-space refusal deletes the empty VOD shell and retries every 5 min while the session is live. Media finalises. Auth is OpenRestream's Network service token (audience `openvibe.media`, grant `media.object.upload` in namespace `live`); the shared tenant key it used until 2026-10-11 is gone. Known gap: the VOD's `stream_id` (a Live id) is not set, because Live creates its `streams` row from the event; Live links the VOD by slot, user and time.

## Security notes

Reporting a vulnerability: [SECURITY.md](SECURITY.md).

- Ingest keys: 256-bit random, `ork_` + 43 base64url characters, SHA-256 at rest, compared by indexed lookup inside the RTMP handshake. Never logged (only the last four characters), never in an event, never in a URL after the handshake (the publish is renamed to the session id).
- Destination keys and SRT passphrases: AES-256-GCM (`OPENRE_SECRETS_KEY`, rotation via `OPENRE_SECRETS_KEY_PREVIOUS`); APIs return `****` + last four only; ffmpeg command lines are logged redacted.
- SSRF (plan anti-goal 13): destination URLs must be `rtmp://`, `rtmps://` or `srt://` with a hostname, no credentials, and no loopback/private/link-local/CGNAT/multicast host — checked on write and again, with DNS resolution, right before ffmpeg starts (`OPENRE_DEST_ALLOW_PRIVATE` opts out, e.g. a LAN box). Live allowed private hosts; the migration holds such destinations with the reason recorded.
- SSRF, sources (`server/sources.js`): a source's address is only reached under openvibe-shared/egress: an address given as numbers must be public, a name must resolve to public addresses when it is saved and again when the socket connects (the socket uses the address it checked), no redirect is followed, and each pull has its own connection. ffmpeg gets the bytes on stdin with `-protocol_whitelist pipe`, so it opens nothing itself and its command line holds no address. A login or query in the address is sealed like a stream key and is never in an answer, a log or an error (`url` without them, `has_login`). There is no switch to allow private addresses: a camera at home goes through OpenVibe.Link on the person's own machine (step 2). Tests reach their local fakes through `config.sources.egress` only.
- The RTMP public listener accepts publish only; play is refused there. Loopback play/FLV ports accept only `/live/ses_<ULID>` paths.
- UI forms carry a CSRF token derived from the session cookie; cookies are SameSite=Lax.

## Port plan

| Port | Owner | Until |
|---|---|---|
| 1935/tcp | Live's in-process RTMP (node-media-server) | Live's RTMP ingest is retired (after the last slot has run on OpenRestream for two weeks, ADR-009) |
| 9935/tcp (loopback) | Live's HTTP-FLV | same |
| **1936/tcp** | OpenRestream `openre-rtmp-ingest` (all generations, SO_REUSEPORT) | permanent: URLs handed out as `rtmp://ingest.openre.stream:1936/live` keep working |
| 19360–19399/tcp (loopback) | OpenRestream per-generation RTMP play + HTTP-FLV | permanent |
| **9736/tcp** | OpenRestream `openre-jsmpeg` (all generations, SO_REUSEPORT): MPEG-TS POST + WS viewers | permanent: `http://ingest.openre.stream:9736/<key>/<w>/<h>/` and `ws://…/<session>` |
| 19710–19749/tcp (loopback) | OpenRestream per-generation JSMPEG MPEG-TS data tap | permanent |
| **9936/tcp** | OpenRestream `openre-webrtc` (all generations, SO_REUSEPORT): WHIP + `/b/<key>` and `/w/<id>` signaling (Live's WHIP is on its app port 3000) | permanent: `http(s)://ingest.openre.stream/whip/<key>` and `ws(s)://ingest.openre.stream/<b\|w>/…` |
| **10200–10300/udp** | OpenRestream `openre-webrtc` mediasoup RTC (never Live's 10000–10100) | permanent: open at the provider edge, `MEDIASOUP_ANNOUNCED_IP` must be reachable |
| 19810–19849/tcp (loopback) | OpenRestream per-generation WebRTC RTP/SDP egress API (restream, Media's RTP recorder, thumbnails) | permanent |
| 4500/tcp (loopback) | `openre-api` | permanent |

The switch to 1935: once Live no longer listens on 1935, set `OPENRE_RTMP_EXTRA_PORTS=1935` and deploy a worker generation (`deploy.sh workers`); from then on `rtmp://ingest.openre.stream/live` works too, and 1936 keeps working. `ingest.openre.stream` is a DNS-only record (RTMP cannot go through Cloudflare's proxy); open 1936/tcp at the host firewall and the provider edge.

## Deploying

Layout: `/opt/openre.stream/repo` (the git clone releases are made from), `/opt/openre.stream/releases/<sha12>` (full checkouts with their own `node_modules`, owned by ubuntu), `current` → the release the API and coordinator run, env `/etc/openvibe/openre.env` (see [.env.example](.env.example)), store `ov_openre` on PostgreSQL (`sudo /opt/openvibe.host/roles/data/add-service.sh openre` writes its settings; the release migrates it at boot), units in [deploy/systemd/](deploy/systemd/), nginx [deploy/nginx/openre.stream.conf](deploy/nginx/openre.stream.conf), script [deploy/scripts/deploy.sh](deploy/scripts/deploy.sh). The release and API phases run through `ovhost deploy openre` (OpenVibe.Host, strategy `release-layout`; roadmap WS-N task 11); the script is a thin wrapper that keeps the old subcommands:

```bash
sudo deploy/scripts/deploy.sh                       # ovhost deploy openre: release + api in one
sudo deploy/scripts/deploy.sh release origin/main   # ovhost deploy openre --prepare-only: new release dir + npm ci (prints the sha12)
sudo deploy/scripts/deploy.sh api [<sha>]           # ovhost deploy openre [--to <sha>]: restarts openre-api + coordinator ONLY, rolls back if not ready
sudo deploy/scripts/deploy.sh rollback [<sha>]      # ovhost rollback openre
sudo deploy/scripts/deploy.sh plan                  # ovhost plan openre (or DRY_RUN=1)
sudo deploy/scripts/deploy.sh workers               # workers.sh: starts a new worker generation; old ones drain
sudo deploy/scripts/deploy.sh status                # workers.sh
```

- ovhost refuses an API restart while an ingest session is open (`--wait-idle` holds it, `--force` goes ahead), records every attempt (`ovhost releases openre`), prunes releases beyond five but never one a worker generation runs from, and announces the release. Without ovhost, `deploy.sh` exits 1 (there is no fallback); `workers`, `status` and `prune` run [workers.sh](deploy/scripts/workers.sh), because ovhost never starts, stops or restarts a transport worker.

- An **API deploy** never restarts a worker unit (no unit depends on another). Viewers of `openre.stream/play/…` reconnect; encoders, restreams and recordings do not notice.
- A **worker deploy** starts `openre-rtmp-ingest@<sha>`, `openre-restream-worker@<sha>`, `openre-jsmpeg@<sha>` and `openre-webrtc@<sha>`; older instances are disabled (not stopped) and exit on their own when drained. Never `systemctl restart` a worker instance during a broadcast; `systemctl stop` starts a drain and waits up to 30 min (`TimeoutStopSec`), then kills.
- Worker instances are named after the release. `deploy.sh workers <sha>` for a release that already runs a generation does nothing. An env change that workers read, such as `OPENRE_RTMP_BIND`, takes effect with the next release's generation (docs/cutover.md A3).
- **Restore drills** (`ovhost drill openre`, OpenVibe.Host) start only `openre-api`, with `OPENRE_DRILL=1`, on a restored copy of the database. In drill mode the API serves reads and refuses writes, `/play/` and sign-in with 503 `openre.drill_read_only`. The coordinator and every worker exit before they open the database. The event relay and Media calls are off (`test/drill-mode.test.js`). Never set `OPENRE_DRILL` in `/etc/openvibe/openre.env`; the preflight's `env` check fails if it is set.
- Rollback: when `openre-api` is not ready within 60 s ovhost switches `current` back to the previous
  release by itself; afterwards `sudo deploy/scripts/deploy.sh rollback [<sha>]` (`ovhost rollback
  openre`). Workers roll back by starting the previous generation (`deploy.sh workers <sha>`); the
  coordinator drains the newer one. The schema code only adds, so an older release reads a newer database.
- First install: create the `openre` OAuth client and grants in Network, `/etc/openvibe/openre.env` (0600), the certificate for `openre.stream`, DNS for `openre.stream` (proxied) and `ingest.openre.stream` (DNS only), firewall 1936/tcp, then `release`, `api`, `workers`, and `systemctl enable --now openre-api openre-session-coordinator`.

## OpenVibe Live on by default

A stream someone creates on openre.stream also goes live on their OpenVibe Live channel unless they untick "Show it
live on my OpenVibe Live channel too" (the create form, ticked by default; the API's `show_on_live: false` for a
person's own stream; a service's new stream, such as Live's and Bot's, names its own refs and is not linked; switching
`mirror_to_live` on later links it, by the person or by a service acting for them with X-OV-Subject, such as Bot's
"Show this desk on my Live channel", unless the stream already names its Live slot). `server/live-link.js`
asks Live for a slot on the owner's channel bound to the stream (`POST /internal/openre/slots` on Live, capability
`live.openre.slot.bind`, contracts 0.126.0, with this service's Network token for audience `openvibe.live`). The slot
becomes the stream's `live:managed_stream` ref (its label is the channel URL) and `mirror_to_live` turns on, so Live's
mirror makes each session a live stream on `openvibe.live/@username`, with chat, clips and VODs.

- **Refusals** keep the stream with Live off and say why on the page:
  - `live.no_account`: the person signs in to openvibe.live once;
  - `live.slot_limit`: their Live slots are full;
  - `live.slot_taken`, `live.account_banned`, or Live unreachable.
- **Switching it off** in Settings stops the mirror; the slot stays recorded, so switching it on again needs no new slot.
- **Config:** `OV_LIVE_INTERNAL_URL` (default `http://127.0.0.1:3000`). `OPENRE_LIVE_LINK=off` turns linking off, and
  it is off in a restore drill and without `OV_OAUTH_CLIENT_SECRET`.
- **Test:** `test/live-link.test.js`.

## Live's one feed

A stream on Live's media plane with at least one destination on is handed over once, on this server, without a second
encode (`workers/webrtc/live-feed.js`, switched by `OPENRE_LIVE_FEED=on`, off by default):

- **Announce:** Live (`svc:live`, capability `openre.stream.write`, `X-OV-Subject` = the owner) sends
  `POST /api/v1/live-feeds { live_slot_id, live_stream_id, codecs: { video, audio } }`, where `codecs` are the RTP
  parameters of the plane's plain consumers. The stream is the one whose `live:managed_stream` ref is the slot. The
  answer is `{ feed: { session_id, video: { ip, port, rtcp_port }, audio } }`; the plane sends plain RTP there (it has
  `can: plain`). 409 `openre.feed_no_destination` while no destination is on: enabled, not held, with a stream key, on
  a stream that is not record-only (`store.outputs.canSend`, the coordinator's rule). Two announces at once get one
  session and its ports. No recording is asked of Media for it: Live records its own stream. 409 `openre.feed_in_door`
  while the stream came in through the RTMP door with `OPENRE_RTMP_DOOR_PLACES` (docs/rtmp-door.md), or a door stream
  of the slot still waits for its session: the door feeds its places, so Live's copy is not taken as well.
- **Why plain RTP, not WHIP:** the plane's mediasoup is ICE-lite and cannot dial our ICE-lite SFU, so WHIP would need a
  new WebRTC client in Live. With plain RTP, one PlainRTP producer per kind goes into the WebRTC worker's router, and
  the stream is an ordinary WebRTC session: outputs, health, the circuit breaker, delivery receipts and thumbnails work
  as they do.
- **Live restarting:** the plane keeps sending. A repeated announce gets the same session and ports.
- **A worker being replaced:** a running feed stays on its generation until the stream ends, so an update never cuts a
  restream. Only when that process must go (stopped, or `OPENRE_DRAIN_MAX_MS` is over), the feed's session ends (`feed_handover`) and the newest
  generation takes the feed and asks Live to send it to its own ports
  (`PUT <OV_LIVE_INTERNAL_URL>/internal/openre/feeds/<live_stream_id>`, Network token for `openvibe.live`). A newer
  generation or Live that times out or answers 5xx is asked again; with no newer generation the feed stays on the
  draining one until one is ready or the drain deadline.
- **Stops** when no RTP came for `OPENRE_WEBRTC_MEDIA_STALL_MS` (`feed_stopped`), when Live ends the session
  (`POST /api/v1/sessions/:id/end`), or when no destination is on (`no_destination`).
- **A stream that came to Live by RTMP (OBS) or JSMPEG:** Live sends
  `{ live_slot_id, live_stream_id, source: { kind: 'flv' | 'mpegts', url } }` instead of `codecs`: the loopback address
  where Live already serves it (its HTTP-FLV, its MPEG-TS tap). The url is taken only from `svc:live`, only on a
  loopback `host:port` named in `OPENRE_LIVE_FEED_SOURCES` (off while empty: 404 `openre.feed_source_off`; elsewhere
  400 `openre.feed_source_refused`), http only, never through a redirect; the worker checks it again. The WebRTC
  worker reads it once (`workers/hold-relay.js` for FLV, `workers/webrtc/ts-relay.js` for MPEG-TS) and hands it on at
  `GET /feed/<session>.flv|.ts` on its loopback egress port, the session's playback (protocol `rtmp` or `jsmpeg`, no
  public `/play`). The restream worker copies the FLV (encoded for another shape) and encodes the MPEG-TS, as for our
  own ingests. The url carries Live's stream key: it stays in the worker's memory, never in the store, a log, an event
  or an ffmpeg command line. Live once the source sends; a source that stops without an end is held as an RTMP
  ingest's is (`OPENRE_HOLD`: the FLV card in the streamer's colours, `source_lost_at`, asked for again every 2 s,
  `source_lost` when the stream's own hold time from the first loss is over), else, or when the streamer chose no hold,
  it ends after `OPENRE_WEBRTC_MEDIA_STALL_MS` (`feed_stopped`). A hand-over takes it to
  the newer generation like an RTP feed, with nothing to ask of Live.
- **Tests:** `test/live-feed.test.js` (real ffmpeg as the plane), `test/live-feed-e2e.test.js` (mediasoup, a fake
  destination and a dead one), `test/live-feed-faults.test.js` (two announces at once, the destination rule, a disabled
  stream, an older or absent worker, no second recording, the hand-over and Live answering 5xx),
  `test/live-feed-source.test.js` (a real ffmpeg publishing into a local node-media-server, two destinations, a worker
  handed over while it runs, addresses outside the named sources refused), `test/ts-relay.test.js` (whole packets, no
  redirect, a JSMPEG feed held and back, held for the stream's own time, ended without a hold or when the streamer chose
  none), `test/live-feed-hold.test.js` (the FLV card in the streamer's colours, no card when they chose no hold).

## The RTMP door for Live's keys

OBS keeps running while Live is updated (step 6, first half; `OPENRE_RTMP_DOOR=on`, off by default). A publish on app
`live` with a key OpenRestream does not know is asked of Live (`POST <OV_LIVE_INTERNAL_URL>/internal/openre/rtmp-key`,
answers cached 60 s by a hash of the key and address, Live away: the last yes counts for 10 minutes; the key is never
logged or stored). The ingest worker then holds OBS's connection and pushes the stream as it is to Live's RTMP server
on this machine (`workers/rtmp-door.js`); when Live restarts, OBS stays connected and the push starts again with the
headers and a key frame, timestamps going on. HEVC and AV1 from OBS (enhanced RTMP) go on where Live's answer says its
server takes them; other video (VP9 too) is refused, and Live is told in words for the streamer. Live ends a stream with `POST /internal/rtmp-door/:stream_ref/end`;
`/api/health` (`rtmp_door`) and `/metrics` (`openre_rtmp_door_streams`) count them, and say nothing of a door while it
is off (switched on without `OV_OAUTH_CLIENT_SECRET`, or in a restore drill, it is off). The contract with Live, and the
order of the cutover, is [docs/rtmp-door.md](docs/rtmp-door.md).

## Live integration

Live's side is in OpenVibe.Live (`server/openre/`). It is applied in Live (`f0ca18b`) and deployed in production, switched off: `OPENRE_URL` is not set in Live's env. **Switch off (the default) changes nothing**: with `OPENRE_URL` unset, or a slot on `'live'`, every changed code path returns what it returned before (`test/openre-switch.test.js` in the patch). The only observable difference is additive: owner responses built from `managed_streams` rows carry the two new columns (`ingest_authority: 'live'`, `openre_stream_id: null`). It adds:

- `server/openre/openre-client.js` — service-token client for OpenRestream (streams by `external_ref`, create, rotate, sessions, playback descriptors).
- `managed_streams.ingest_authority` (`'live'` default | `'openre'`) + `openre_stream_id`, and an `openre_sessions` projection table (additive, in `initDb`).
- Live's RTMP `prePublish` refuses a slot key when the slot is on `'openre'`, and a personal key (`users.stream_key`) when any of the user's slots is (a stream can never be ingested twice, and Live never pushes the same destinations as OpenRestream). Only RTMP moves; WHIP/browser/JSMPEG for that slot stay on Live.
- Go Live / stream-key UI for `'openre'` slots: `GET /api/streams/managed` returns the slot without its Live key; `GET /api/streams/managed/:id/profile` and `GET /api/streams/:id/endpoint` show OpenRestream's RTMP URL and a key hint (never a key); `POST /api/streams/managed/:id/regenerate-key` rotates on OpenRestream and shows the new key once; `GET /api/streams/:id/rtmp-status` reads the mirror. Small fallbacks in `broadcast.js` / `broadcast-workspace.js` display the hint.
- `POST /internal/openre-events` — OpenVibe.Events delivery endpoint (SDK `parseDelivery` + `createInbox`, consumer `live-openre-mirror`): `openre.session.started` creates or attaches the slot's `streams` row (control config, go-live notifications, Live's own `live.stream.started`), `ended`/`failed` end it and stop the chat relays and AI bots as Live's own unpublish does; revision-ordered, exactly once; only for switched slots whose definition has `mirror_to_live` (consent). A 30 s reconcile asks OpenRestream about mirrored live sessions (heartbeat refresh; ends rows OpenRestream ended). Live's stale-stream cleanup skips mirrored sessions OpenRestream confirmed in the last 30 min, and Live's boot-time restream resume skips them.
- Playback: `GET /api/streams/rtmp-proxy/:id.flv` proxies the session's `flv.internal_url` from OpenRestream's playback descriptor (validated as a loopback `…/live/ses_….flv` URL), so Live's player is unchanged.
- Restream routes refuse (409 + `manage_url`) edits/start/stop for destinations of `'openre'` slots: those restreams run and are managed on openre.stream.
- Admin: `GET /api/admin/openre/status`, `PUT /api/admin/openre/managed/:id/ingest-authority {authority, force}` — `'openre'` needs the slot offline, an RTMP slot (or `force`), the owner's canonical subject; it finds or creates the OpenRestream definition and, in one transaction, flips the slot and rotates Live's own key for it. `'live'` flips back.
- Env: `OPENRE_URL`, `OPENRE_PUBLIC_URL`, `OPENRE_EVENTS_SECRET` (in Live's `.env.example`). Unsetting `OPENRE_URL` is the emergency rollback for every switched slot at once.

Not in the patch (follow-ups): live thumbnails, and AI audio/vision taps for OpenRestream sessions (they read Live's local HTTP-FLV by key; they can read `flv.internal_url` for an rtmp session and the worker's loopback RTP descriptor — `GET /rtp/<session id>/describe` and `?vport=&aport=` — for a webrtc one); Stream Manager destination editing through OpenRestream's API (today: a link to openre.stream); platform viewer counts for OpenRestream outputs.

## Migration

`node scripts/migrate-from-live.js --live-db env:/etc/openvibe/live.env [--apply] [--slots 12,31] [--checklist out.md]` reads Live's PostgreSQL database (`ov_live`) in one **read-only transaction**, with the `DATABASE_URL` it takes from Live's env file and never prints (the production commands are in [docs/cutover.md](docs/cutover.md)), imports `managed_streams` as stream definitions (owner = `linked_accounts.subject_id`, recording mode/visibility from the slot and channel, refs `live:managed_stream` + `live:user`, `mirror_to_live` on) and their `restream_destinations` (keys sealed), and prints a per-channel cutover checklist. **No old key is imported**: each imported slot gets a new key nobody has seen; the broadcaster rotates to get one. Every source row is recorded in `migration_map` as imported, held (no subject yet; a private-host URL — kept disabled with the key sealed; unbound destination of a multi-slot user) or excluded (banned account), with the reason. Dry run by default; idempotent (`test/migration.test.js`).

## Cutover runbook

ADR-009: one protocol at a time (RTMP → WHIP → JSMPEG → SFU), per slot, behind the switch, in a maintenance window agreed with the broadcaster; every key that existed before is rotated at the RTMP cutover; Live's ingest code stays until the last protocol has run on OpenRestream for two weeks.

### RTMP (ready)

**[docs/cutover.md](docs/cutover.md) is the runbook.** It gives the exact commands, who does each step,
the checks and the rollback for every step. In short:

- **Once:** push, deploy the newest release (`deploy.sh release` and `api`), then set
  `OPENRE_RTMP_BIND=0.0.0.0` and start the worker generation (`deploy.sh workers`). The **owner**
  opens 1936/tcp at the provider edge. Set `OPENRE_URL`, `OPENRE_PUBLIC_URL` and
  `OPENRE_EVENTS_SECRET` in Live, run `scripts/subscribe-live-events.js`, and restart Live. Then
  rehearse with a test slot and a real destination.
- **Per slot:** the broadcaster's window, `migrate-from-live.js --apply --slots <id>` (it reads Live's database read-only),
  `PUT /api/admin/openre/managed/<id>/ingest-authority` (owner, admin session), and Regenerate in
  OBS. The broadcaster also rotates their personal key (hazard H4).
- **Rollback:** per slot, `{"authority":"live"}` plus `scripts/set-definition-state.js --state disabled`.
  For every slot at once, unset `OPENRE_URL` in Live and restart it.

`scripts/cutover-preflight.js` checks, read-only, what each step needs: the release, the service,
the env, the bind, DNS, the port from outside, the database, Live's env, the Events subscription and
one slot. Status on 2026-09-23: OpenRestream is deployed (`655b98a10aaa`) and DNS is done. The release with
`6dc78a5`, the public bind, the provider port, Live's settings and the subscription are not.

### JSMPEG (worker ready)

`workers/jsmpeg.js` is ported (key-in-path admission, WebSocket viewers by playback id, the MPEG-TS data tap, generations/drain), and `jsmpegArgs()` restreams it. docs/cutover.md has the JSMPEG slot procedure (J-A once, then J-B1–B6 per slot): set `OPENRE_JSMPEG_BIND=0.0.0.0`, open 9736 at the provider edge, add `jsmpeg` to Live's `OPENRE_PROTOCOLS`, then the per-slot window/switch/rollback. JSMPEG has **no recording** (parity with Live): a jsmpeg definition with recording on fails the request explicitly.

### WebRTC (worker ready)

`workers/webrtc.js` owns the whole WebRTC stack (decision 1: mediasoup is single-process, so ingest and consumption cannot be split): WHIP (RFC 9725) admission of `POST /whip/<key>` (Bearer optional) with `PATCH /whip/session/<id>` (trickle ICE is acknowledged and discarded, since the transport is ICE-lite; a PATCH must carry `If-Match` — `428` without one, `412` when it names a stale ICE session; new ICE credentials restart ICE: `200`, the server's new credentials, exactly the ICE attributes the fragment carried (`ice-options`, `ice-pacing`, `ice-lite`, `end-of-candidates`, §4.3.3) and a new `ETag`) and `DELETE` (`404` for an unknown resource; both need the POST's Bearer again if it sent one, and a `401` carries `WWW-Authenticate: Bearer`), one mediasoup Router per session on UDP 10200–10300, the `/b/<key>` broadcaster and `/w/<id>` viewer signaling endpoints Live's broadcast/watch pages speak, a loopback RTP/SDP egress the restream worker and Media's RTP recorder consume, and live thumbnails. It needs `mediasoup` and `sdp-transform` installed (they are dependencies) and, in production, `MEDIASOUP_ANNOUNCED_IP`. docs/cutover.md has the WebRTC procedure (W-A once, then W-B1–W-B6 per slot). A webrtc session's playback descriptor is `webrtc: { signaling_url, announced_ip }`.

## Acceptance

| Criterion (ADR-009 / plan W7) | Evidence |
|---|---|
| OpenRestream ingests and restreams without visiting Live | `test/rtmp-e2e.test.js`: real ffmpeg publish → OpenRestream worker → ffmpeg restream to an RTMP sink; no Live process involved |
| Deploying the OpenRestream API does not end worker-owned transports | `test/api-restart.test.js` (API process SIGTERM + restart while a worker process holds a live session; lease keeps renewing) and `test/rtmp-e2e.test.js` (same with a real encoder, restream and FLV playback afterwards) |
| New sessions route to the newest ready generation; old workers drain | `test/rtmp-e2e.test.js` (second RTMP worker process: new publish on generation 2, generation 1 keeps its session, closes its listener and exits 0 when it ends), `test/coordinator.test.js` |
| A destination failure never terminates the source session | `test/rtmp-e2e.test.js` (dead destination fails, session and encoder stay), `test/sessions.test.js`, `test/coordinator.test.js` (lost restream worker) |
| Recording finalisation stays in Media | `test/recording-events.test.js`, `test/rtmp-e2e.test.js` (Media is asked to create/ingest/finalise; Media's ffmpeg pulls the loopback URL) |
| Every stream key that existed before is rotated | `test/migration.test.js` (old keys never imported; new keys unseen), Live patch rotates Live's own slot key at the switch; checklist step for personal keys |
| Deploying Live during a broadcast does not interrupt transport or recording | by construction (no OpenRestream process talks to Live); proven for real only once a slot runs on OpenRestream — not claimed here (every Live restart still stops Live's own restreams) |
| Switch off = no Live behaviour change | Live's full `npm test` with the patch applied, plus `test/openre-switch.test.js` |

## Launch rule

This repository does not make the product real, and the domain kept its placeholder page on
[OpenVibers/OpenVibe.Sites](https://github.com/OpenVibers/OpenVibe.Sites) until all of the
following existed here (plan §12.12): an owning runtime with health/readiness endpoints and
observability; canonical identity/auth integration; server-rendered public routes useful without
JavaScript; real persistence and end-to-end workflows; capability and event registration against
`OpenVibe.Contracts`; a migration/seed strategy, a security/threat review, and
sitemap/robots/feed behaviour; acceptance tests proving the advertised functionality. Today the
runtime, identity integration, server-rendered routes, persistence, capability registration (contracts v0.16.0),
the migration strategy and the acceptance tests are in place, and the service is deployed
internally with its public ingest port open. The independent security review was done on 2026-10-09: its
fixes pin each restream output and destination test to the address that was checked (DNS rebinding), refuse
control characters in sign-in's `next`, rate-limit the signed-in pages' posts and deny framing
(`test/launch-hardening.test.js`). The site launched the same day; the first slot cutover is still to come.

---

Part of the [OpenVibe network](https://openvibe.network). Built in the open by [OpenVibers](https://github.com/OpenVibers).

<!-- versions:start -->
- openvibe-contracts: v0.527.0
- openvibe-sdk: v0.274.0
- openvibe-shared: v4.604.0
<!-- versions:end -->
