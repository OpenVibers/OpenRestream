# AGENTS.md — OpenRestream

## Project overview

OpenRestream (`https://openre.stream`) is the network's ingest and restream authority: a creator goes live
once from OBS or any RTMP/WHIP/MPEG-TS sender and OpenRestream fans the stream out to Twitch, YouTube,
Kick and any RTMP/RTMPS/SRT server, with OpenVibe Live on by default. It was extracted from Live so
transport workers survive API deploys (hazard H1: "restarting Live drops live RTMP streams").

- **API/UI:** `server/index.js` (`openre-api`, port `4500`), `server/app.js`, `server/api/v1.js`,
  `server/api/actor-limits.js`; pages under `server/ui/`; `server/registry/` (resource index/control).
- **Catalogue:** every place a destination can be, as data: `server/catalogue/<region or kind>.json`, read by
  `server/catalogue.js` (search, nearest server, the count) and offered by the destination form's picker; a place that
  is not Twitch, YouTube or Kick saves as `custom` with its server. `test/catalogue.test.js` keeps each entry complete
  and each address public; `node scripts/check-ingest.js` (by hand, from the server, not in CI) says one hello to each.
  The public page "Everywhere you can stream" (`server/ui/places.js`, `/platforms` and `/platforms/<id>`) counts the
  places with `catalogue.placeCount()` (never a number by hand), searches as the picker does, and is in the sitemap
  (18+ pages are noindex and left out).
- **One list of platforms:** each catalogue entry's `can` (video, chat_read, chat_write, log, controls, link) is the one
  answer on every OpenVibe site to "may we do this there"; ask `catalogue.can(id, ability)`, never a list of your own.
  `GET /api/v1/platforms` (`server/platforms.js`, public, ETag, a day of caching, `?can=video`) answers the whole
  catalogue; `node scripts/platforms-json.js <file>` writes the same list for openvibe-sdk.
- **Shapes:** a destination's picture as it is, upright or square (`shape`, `crop_x`, migrations 0014 and 0033:
  `shape_fit`, `crop_y`), made by `ffmpeg-args.js` `shapeFilter` (a cut, or `blurred_sides`: the whole picture over its
  copy blurred at a sixteenth of the size). `OPENRE_SHAPES` (off) answers and takes `shape` as `{ kind, fit, x, y }`
  (`server/store/outputs.js` `shapeObject`, `shapeColumns`) and lets the form propose the catalogue's `shape` of a
  platform. With it the restream worker makes each shape once (`workers/restream/shape-encodes.js`: the places of one
  session with the same `shapeOf` share one ffmpeg, MPEG-TS on a loopback address, each place's ffmpeg copies it on,
  `shapeEncodeArgs`/`shareCopyArgs`), at most `OPENRE_SHAPES_ROOM` (2) at once; a WebRTC place still encodes itself and
  holds a room alone. A place of another shape in a full room reports `error` with `roomFullWords` and tries again every
  5 s, never in another shape; the stream page then offers OpenVibe.Link. The form shows the stream's newest still with
  the shape's frame (role slider: pointer, touch, arrow keys, Home, End; `crop_x`, `crop_y`), the result beside it by
  `object-position`, and one line on cost and where it is made. Not yet: Link's recipe block.
- **Captions** (`docs/captions.md`): how each place takes live captions is the catalogue's `captions { ways, note, docs }`
  (`catalogue.captionsOf`, `captions` in `GET /api/v1/platforms`; 'embedded', 'http', none without an entry, never
  guessed). `server/captions/cea608.js` wraps a line to 32 characters by 2 rows (whole words) and makes the pop-on
  pairs; `workers/restream/captions-flv.js` writes them into the copied H.264 of an FLV as SEI (no encode, pts order,
  a fault passes the video on unchanged); `server/captions/youtube-post.js` is YouTube's POST a line. With
  `OPENRE_CAPTIONS` (off by default) `PUT /api/v1/sessions/:id/captions` (grant `openre.session.captions`, the only one
  Live needs) keeps a live session's lines a minute in `session_captions` (migration 0037, `server/captions/lines.js`,
  `store.captions.after` for the restream worker; the coordinator deletes older ones; words never logged). Each place has
  `captions` + `captions_lang` (migration 0038; form "Captions"; refused with the catalogue's why where none are taken)
  and, for YouTube, `captions_url` (its ingestion URL, sealed like the key, `has_captions_url`). The restream worker reads
  each session's lines once (`workers/restream/captions-feed.js`) and a copied RTMP place pipes the loopback FLV through
  captions-flv.js into its `-c copy` ffmpeg (`captionsCopyArgs`, `-i pipe:0`), or YouTube with its URL gets one POST a
  line; off while running stops within 5 s; encoded places get none yet.
- **Always on:** `server/always-on.js` + `server/store/always-on.js`: a stream's rerun plan (its own finished recordings,
  and `live:vod:<id>` ones OpenVibe.Live made, `server/live-recordings.js`: only while Live's lineage answer says the
  stream's one slot and its owner are the same Live account, and Media says each is that user's, of that slot, finished and
  public; a typed `live:` ref alone proves nothing; Media's `media.object.read` grant is still missing, README; hours, time zone), which places take reruns (the catalogue's `reruns`) and what would play now; real streams first.
  `GET/PUT /api/v1/streams/:id/always-on`, off unless `OPENRE_ALWAYS_ON`. The player is `workers/rerun.js`: the chosen
  recordings play one after the other as the card of the session's hold relay (`cardArgsOf`, `play()`, `onCardEnd`), each
  asked of Media right before it plays (public, ready, whole, with a picture, sound not muted or struck, kept on `local` or
  `r2`: never one only in Backblaze `b2`, `notPlayable` in server/always-on.js; a signed URL)
  and again every 30 s while it plays (no longer so, or Media not answering: it stops, `endCard()`; a late answer about one
  that already ended, or any answer after the take-over or the stop, changes nothing; between two files no card plays,
  `cardArgsOf` → null). Copied (`-c copy`, no mark) when it fits every place that takes the rerun as it was streamed (its
  session's media_info: H.264 + AAC within each place's catalogue limits, `copies`, read again each beat); else encoded
  once at nice 19 with "Recorded <day>" on the picture. Each start (`onPlay`) merges `recording_id` and `recorded_at` (that
  recording's start, ISO) into the session's media_info, in order, only while it is an open rerun
  (`store.sessions.setRerunPlaying`): what OpenVibe.Live shows as the recording's day. The streamer's source takes over at its first keyframe and the
  recording stops. The picker (`server/rerun-offers.js`) asks Media for each recording (never its bytes; kept 5 min, 3 s
  at most): `offered` false with `why_not`, null when Media did not answer. The sessions are `workers/rerun-sessions.js`, run by the RTMP ingest worker each heartbeat:
  `media_info.source` 'rerun' (`rerun: true` in answers and events, not recorded, not live-posted, outputs only where
  `catalogue.rerunsOf` allows, by hand too (`startDestination`: `openre.rerun_not_here`), and so its chat read and written
  and keys from accounts; never raided from; a draining worker counts its reruns until each is ended). The streamer publishing RTMP to the worker that plays it takes that same session over
  (`handOver`, `store.sessions.takeOver`: no longer a rerun, live from now, `openre.session.started` again with
  `rerun: false`, `took_over: 'rerun'`; the rerun's relay is the session's, so every output keeps its connection);
  `store.sessions.admit` of any other publisher ends an open rerun (`streamer_live`).
- **Anything in** (`OPENRE_SOURCES`, off by default; the plan is `docs/anything-in.md`): `server/sources.js` (rules + store,
  table `stream_sources`, migration 0036) and `server/api/sources.js` (`GET/POST /api/v1/streams/:id/sources`,
  `PATCH/DELETE …/:source`, `POST …/:source/start|stop`): an address OpenRestream pulls a stream's picture from; step 1
  is HTTP-FLV, HLS, RTSP(S), SRT (caller) and RTMP(S). The stream page's Sources card (`server/ui/sources.js`, posts to
  `/streams/:id/sources…`) adds, starts, stops and removes them, with "When nobody is live" and the error in words.
  SRT and RTMP: `workers/pull-relay.js`, a loopback relay (TCP, TLS for RTMPS; UDP for SRT, nothing queued) to the
  checked numbers, and a reader ffmpeg that gets the key, passphrase and streamid only in an ffconcat list on its stdin
  and copies to MPEG-TS, whose table gives the codecs. HLS: `workers/hls-pull.js` fetches the playlists and segments
  itself, every address a playlist names and every redirect (at most 3) checked under the rule, the login only to its
  own origin, MPEG-TS segments only, bounded (256 KB playlist, 16 MB segment, two segments waiting), to ffmpeg's stdin with `-re`. `ruleOf` also refuses this server's own addresses (every address of `os.networkInterfaces()`
  and `MEDIASOUP_ANNOUNCED_IP`, by numbers and by every answer of a name), whatever a test allowance says; test fakes
  listen on 127.0.0.2. RTSP(S): `workers/rtsp-relay.js`, a loopback relay with a random token: it looks the camera up
  once, asks DESCRIBE itself (the codecs, the login), then relays ffmpeg's one connection to those same numbers, TCP
  only (461 for UDP), no 3xx, TLS for RTSPS, Basic or Digest added by the relay, every rtsp:// in answers rewritten to
  the relay. Starts run beside the beat, at most 8 at once, one at a time a source (`settled()` in tests). `workers/pull-sessions.js` in the RTMP ingest worker pulls what each stream should take (started by
  hand first, else `auto: when_nobody_is_live`) as a session with `media_info.source` `pull`: one GET through
  openvibe-shared/egress (public only, the socket on the checked address, no redirect, `OPENRE_SOURCES_CONNECT_MS`
  wall clock to the first picture), the login as a header; the bytes to ffmpeg's stdin (`-protocol_whitelist pipe`, no
  address on its command line) as the hold relay's card. H.264 + AAC copied, silence added to H.264 alone, else encoded
  within `OPENRE_SOURCES_ROOM`. The streamer takes it over as a rerun (`handOver`, `takeOver` `took_over: 'pull'`);
  `store.sessions.admit` of any other source ends it. No private-address switch exists; tests use `config.sources.egress`.
- **Who came from where:** `server/audience.js` (`OPENRE_AUDIENCE`, off by default, needs `OPENRE_SECRETS_KEY`): the
  coordinator writes each live session's places once a minute to `audience_minutes` (viewers or null with why, lines,
  people, came_back, paid; counts only) and "wrote before" to `audience_writers` (an HMAC of stream + platform + writer
  id, 30 days; hashes under `OPENRE_SECRETS_KEY_PREVIOUS` are found, rewritten and deleted too); OpenVibe's viewers are
  Live's `GET /api/streams/channel/<name>` stream of the slot (`managed_stream_id`), its `viewer_places`; a platform with
  one silent destination of several answers the others' sum and `viewers_in_part` in `not_given`; a paid line is one the
  relay kept `paid` on (`server/chat/paid.js`); the chat relay counts lines through `relay.count(audience)`;
  `GET /api/v1/sessions/:id/audience`.
  Over the days (`server/audience-days.js`): `GET /api/v1/streams/:id/audience?days=1..30&tz=` (the time zone checked
  with Intl, UTC when left out) per place (`viewers_in_part` too; people and wrote before count each writer once over the
  days from `audience_writers`' `place` and `came_back_at`, migration 0035: a row from before it has no place, so a place
  with chat lines in the days up to its last line says people and wrote before null, `counted_before_places`), a week × hour grid (Monday first, all places together,
  null where never counted) and per title and category from 5 streams on (else `{ given: false, missing }`); a session's
  title and category (`audience_sessions`, migration 0034) are the last sent with one title everywhere
  (`audience_channel`, kept only while the switch is on), else the stream's title. The page `/streams/:id/audience`
  (`server/ui/audience.js`): a band per place as our own SVG, a line per place, the picture as a table, "When people
  come", "What brought most". `openre.session.audience` (each place's totals, once) goes out after a counted session
  ended and its last minute is written (`audience.recap`, in the minute's write). All of it is in the export and
  deletion (`server/account-data.js`).
- **Store:** `server/store/` — `definitions.js` (streams/keys), `sessions.js`, `outputs.js`,
  `workers.js`, `recordings.js`, `index.js` (SERIALIZABLE transactions).
- **Workers:** `workers/` — `coordinator.js` (leases, generations, drain, recording requests, event
  relay), `rtmp-ingest.js`, `restream-worker.js`, `jsmpeg.js`, `webrtc.js` (WHIP + mediasoup SFU),
  `thumbnails.js`, `restream/`, `hold-relay.js` (the stream that never drops: `OPENRE_HOLD`, off by default; how long, off, 2, 5, 15 or 60 minutes, and
  the card's colours are each stream's own, `server/hold.js`, set on the stream page or `PATCH /api/v1/streams/:id` `hold`);
  `webrtc/rtp-hold.js` is the same hold for Live's one feed: between each output's RTP consumers and its ffmpeg, it renumbers
  the source's packets (no encode) or, while no RTP comes, sends one VP8/H.264 + Opus card for the session; Live announcing a
  new sender for a held stream with the same kinds and codecs goes on in the same session (`201 { feed: { resumed: true } }`, new
  ports); other kinds or codecs end it `source_changed` and start a new one (the outputs' legs are per kind). As for RTMP, the
  stream's hold time runs once, from the loss until an output shows the source again (RTP alone is not yet back). JSMPEG, WHIP
  and browser sessions are not held yet.
- **The RTMP door for Live's keys** (`OPENRE_RTMP_DOOR`, off by default; `docs/rtmp-door.md` is the contract with Live):
  `server/rtmp-door.js` asks Live about a key OpenRestream does not know (cached by a hash of key and address, Live away:
  the last yes for 10 minutes, forgotten when Live ends the stream); `workers/rtmp-door.js` pushes it `-c copy` to Live's
  loopback RTMP server and keeps OBS connected while Live restarts (headers + frames since the key frame, at most 12 s and
  16 MB; HEVC and AV1 as enhanced RTMP with their FourCC; video Live's answer does not name, VP9 or no picture is refused,
  Live told at `POST /internal/openre/rtmp-door/refused` with the streamer's words); `server/api/rtmp-door.js` is Live's end (`POST /internal/rtmp-door/:stream_ref/end`) and the count in health.
  Door streams are in the worker's memory only (`dor_` ids). With `OPENRE_RTMP_DOOR_PLACES` (off) a door stream's own
  destinations run from the door's feed: its stream found by Live's `stream_ref` (`live:managed_stream:<id>`, and Live's
  `user_ref` when the stream names its Live user; `server/rtmp-door.js` `definitionFor`) gets an RTMP session with
  `media_info.source` `door` (never recorded here: Live records it), read at `/live/<session>.flv` from the door stream;
  an open session of Live's feed for it is asked to end, and `POST /api/v1/live-feeds` answers 409 `openre.feed_in_door`,
  also while a door stream of the slot waits for its session (the worker row's `endpoints.door_waiting`); a rerun
  playing on the same worker is taken over (`handOver(d, null, 'door')`), one elsewhere ended by admit;
  an end asked for ends the places only, OBS's push goes on. On or off is `doorOn(config)` (the switch, the service
  secret, not a drill), read by the worker, the routes, health and metrics. Live away: each push tries again 500 ms doubling to 750 ms,
  plus up to 500 ms of its own (`retryIn`), so 20 streams come back apart (`test/rtmp-door-many.test.js`).
- **Media:** `server/media-client.js` + `server/store/recordings.js` (Media records/finalises; Live
  wants the recording).
- **Ops:** `deploy/` (systemd units, nginx `deploy/nginx/openre.stream.conf`, `deploy/scripts/deploy.sh`
  and `workers.sh`), env `/etc/openvibe/openre.env`, database `ov_openre`, documents
  `docs/cutover.md`, `SECURITY.md`.

## Owns, does not own

Owns stream (input) definitions with a canonical `usr_…` owner and typed refs to other services'
entities (`live:managed_stream:12`, `live:user:45`); ingest keys (SHA-256 only, shown once, rotation
with immediate or grace revocation); ingest sessions (`starting → live → ending → ended | failed`, with
worker, generation and lease); transport workers and generations; destinations (URL + key sealed with
AES-256-GCM, never returned in full), outputs with health/progress/bounded logs and a per-destination
circuit breaker (its pause starts over on a new key or address, or when turned on again); recording requests to Media and the Live-id migration map; the lifecycle events
`openre.session.started|ended|failed|audience`, `openre.output.healthy|failed`, `openre.recording.requested`,
`openre.key.rotated`; the chat of outside platforms (`server/chat/`: one driver a platform, Twitch, Kick, YouTube, Owncast, PeerTube, GoodGame, Rumble, zap.stream and TwitCasting read, each only when
`OPENRE_CHAT_PLATFORMS` names it (Owncast: `owncast.js`, the destination's `channel_ref` is its server's public https address,
every connection through openvibe-shared/egress, one anonymous chat user "OpenVibe" a server; PeerTube: `peertube.js`, peertube-plugin-livechat's
chat as an anon over XMPP WebSocket, `channel_ref` the live's public https watch address `…/w/<id>`, the socket only on that server;
every request to a server a person typed goes through `server/own-server.js`; GoodGame: `goodgame.js`, its open chat protocol v2 as a guest,
`channel_ref` the channel name of goodgame.ru/<name>, its chat id from API v4 `/api/4/streams/<name>`, kept for the process;
Rumble: `rumble.js`, `chat.recent_messages` of the Live Stream API address the streamer pasted (`chat_url`, sealed like the key,
`has_chat_url`, never in an event: the room is `live-stream-api`), polled every 5 s through openvibe-shared/egress, rumble.com only; lines
have no id there, so each is a hash of its livestream, writer, time and text; `chat.recent_rants` (paid) are lines too, their text
the person's words ("Rant" without any), the amount in `paid` (USD) and a first badge `{ id: 'rant', version: '<cents>' }` for older readers, its plain copy in `recent_messages` is left out and kept as seen (so not
sent once the rant expires), and `watching_now` of the live ones is the relay's viewer count (null when one does not say it); a `custom` destination on a rumble.com server (a trailing dot too) or named "Rumble" (saved before 0027)
is asked on its page and the stream page to pick Rumble again; the form's "Remove the saved address" clears `chat_url`;
zap.stream: `zapstream.js`, NIP-53 kind 1311 from the relays of the stream's `naddr` (`channel_ref`, saved with the public wss relays
that fit 200), each socket through openvibe-shared/egress, every signature checked, NIP-30 emoji places, kind 0 names, NIP-09 deletions (one that comes before its line keeps that line away; one naming more than 100 lines goes out
as several `openre.chat.deleted` of at most 100) by the line's own author; or the streamer's npub/nprofile (saved as an nprofile; an npub alone
on `OPENRE_CHAT_ZAPSTREAM_RELAYS`), following their newest live kind 30311: their own, one naming them Host with its NIP-53 proof, or
from a publisher in `OPENRE_CHAT_ZAPSTREAM_PUBLISHERS` (zap.stream's key; never a stranger's); written (`createZapStreamWriter`, with
`OPENRE_LIVE_POST_NOSTR_CHAT`) as kind 1311 by the owner's live-post Nostr connected with `chat: true` (the signer asked for
`sign_event:1311` too), only in a stream whose Host is that npub and whose newest kind 30311 says live (an ended one never; looked up again when the live session changes), copies deleted by NIP-09;
TwitCasting: `twitcasting.js`, API v2 as this server's app, only with `TWITCASTING_CLIENT_ID` and `_SECRET` (else its Read
switch is not offered), `channel_ref` the user id of twitcasting.tv/<id>, its `current_live` then its comments after `slice_id` (a full page is followed down to the last one by `offset`), every room
through one gate, one request at a time after the last one's answer, within 60 requests / 60 s and `X-RateLimit-Reset`), Twitch alone by default; Kick's, TwitCasting's and Rumble's viewer counts go to the relay's status;
`openre.chat.message|deleted|status`; paid lines, gifts and subs fill the message's `paid`, `gift` and `member_months`
(`server/chat/paid.js`, as openvibe-contracts PR #665 maps them: Twitch bits and USERNOTICE, YouTube API and page, Kick
gifted subs and subscriptions, Rumble rants; only what the platform reports, never a guessed currency; the drivers build
`amount_minor` in ISO 4217's digits (openvibe-shared/ov-relay-lines `digitsOf`), and the relay sends it so only with
`OPENRE_CHAT_PAID_ISO4217` (off; on only with Chat's matching reader, OpenVibe.Chat #1367), as envelope version 2; off, it
goes in Intl's digits as Chat main reads them (IDR 50,000 is 50000), version 1, so a reader tells old amounts from new
(`forChat`); relay-out's words are by ISO 4217 either way; a gift is one line,
never one for each who got it), and relay-out names `paid` in words where it writes ("gave 500 bits: …", "$5.00 rant: …");
`OPENRE_CHAT_RELAY`, off by default, runs in the coordinator under its lease; a
destination's chat is read only with its `chat_read` on; lines are never logged);
one chat everywhere (`server/chat/relay-out.js` + `writers.js`, `OPENRE_CHAT_RELAY_OUT`, off by default): a line Chat cleared
goes to the stream's other platforms whose destination has `chat_write` on, never back where it was born (a line said on
OpenVibe to every enabled Twitch, Kick and YouTube destination too, `chat_write` or not: Chat sends only while the
streamer's switch is on; a destination with no `channel_ref` reads and writes in the owner's connected account's channel;
one channel gets a line once; without an account with the chat right, `chat_connect` on the stream says which to connect); our copies
coming back are marked `echo` (by the platform's id, else our account + exact text within a minute, each once). Writers
(`writers.js`): Twitch and Kick; Discord by a channel webhook, each line as the person ("alex · Twitch", their picture, no
pings, no previews); YouTube `liveChatMessages.insert` counting the day's quota from midnight Pacific
(`OPENRE_CHAT_YOUTUBE_UNITS`, 3000: fewer lines a window, so more gathered, as it runs low; stops in plain words at the
end); Telegram as the streamer's bot; Owncast by `POST /api/integrations/chat/send` with the access token pasted on the destination
(`chat_token`, sealed like the key, `has_chat_token`; our copy comes back known by its text from a bot). Chat places
(`server/chat/places.js`, `server/api/chat-places.js`, migration 0025, table `chat_places`, same switch): a Discord channel
(secret: its webhook address) or a Telegram group (secret: the streamer's own bot token, `room`: chat id or @name) of a
stream, at most 5, in the destinations' route style and checks; the secret sealed in the destination-key box, answered only
as `has_secret` + `hint` (last 4); `POST /api/v1/chat-places/:id/test` sends "OpenVibe is connected to this chat." and says
what the platform said (Telegram: whether the bot's privacy mode hides the group's lines, and what to press in BotFather).
A place that is on is a writing target of its stream's live session beside the destinations (`mayWrite`: Discord is not in
the catalogue, so it writes; Telegram as the catalogue's `chat_write` says, true); a Telegram place is read too
(`server/chat/telegram.js`, no other switch): getUpdates long polling as the place's bot, one poller a bot token for all its
places, in the coordinator only while it holds the lease; only the place's chat (id or @name), messages and channel posts,
text or a caption, `reply_to`; line ids `<chat id>:<message id>`; what Telegram kept from before the poller started is
dropped; privacy mode on, a 409 (another program polls the bot, or a webhook is set) and a refused token are said in plain
words as the place's `read` in `GET …/chat-places` (from `chat_status`) and under "Chat places" in the stream page's Chat
card (each place, Connected/Off/Connect again, its secret's last 4 and that line); a new bot token pasted on a place being
read is read with at the coordinator's next tick, not its next reconnect (targets carry `secret_tag`, a hash of the
sealed secret, and the relay starts a bridge again when it changes); a webhook or
token the platform refuses (401/404) marks the place `connect_again` (`place_gone`, not in `chat_connect`) until a new one
is pasted or its test works. Discord and Telegram calls go only through `server/own-server.js` `ownRequest`
(`egressFetch`). Connected accounts have no YouTube sign-in yet, so today Twitch, Kick, Owncast, Discord and Telegram places are written to.
Everybody plays (`server/polls.js` + `server/api/polls.js`, `OPENRE_POLLS`, off by default): one poll a stream, started by its
owner; the chat relay counts "!1", "1", "!left", "left" or an emote named as a choice from every chat it reads, and
`POST /api/v1/polls/:id/votes` is OpenVibe's button. Each person once (a viewer who connected that account is their `usr_…`),
the newest vote wins until the end; an anon on OpenVibe counts once too, named by a service as `voter: "anon:<opaque>"` (kept
hashed, never answered; a person's token never names one; at most `OPENRE_POLL_ANONS`, 2000, a poll, then 429), and the poll
says how many of its total are anons (`anons`, not in the events until openvibe-contracts has it); counts live at the public `GET /api/v1/polls/:id/live` (SSE); at the end the counts
are kept, who voted is deleted, and `openre.poll.result` goes out.
Raid anywhere (`server/raid/`, `server/api/raid.js`, `OPENRE_RAID`, off by default): `POST|GET|DELETE /api/v1/streams/:id/raid`;
a live streamer names the next streamer (`to: { place: openvibe|twitch|kick|youtube, channel, name }`), a countdown (10 to
120 s) starts and `openre.raid.counting` goes out first; stopped during it, nobody goes (`openre.raid.stopped`); at its end,
never sooner, `openre.raid.go` (Live moves the viewers who saw that raid id's countdown), Twitch's own raid where the target
is on Twitch (asked for at the start, or 90 s before the end of a longer countdown as Twitch's goes by itself after 90 s; taken back on a stop even when its answer failed; right `raid` = `channel:manage:raids`, only with `?for=raid`), else one friendly line in
each other chat as the owner's account (a link only where the writer takes links; Twitch names no other service). The countdown
lives in the API process: a restart forgets it and nobody is moved.
A stop or an end whose event cannot go out (outbox down) still does its part once (Twitch's raid taken back, the lines
written); the event stays on the raid and goes again every 5 s (six times) or with the next `DELETE`, never redoing the rest.
One post when you go live (`server/live-post/`, `server/api/live-post.js`, migration 0022, `OPENRE_LIVE_POST`, off by default):
a person connects their Mastodon (any server: our app registered once a server in `live_post_apps`, OAuth with PKCE,
`profile write:statuses write:media`), Bluesky (atproto OAuth: handle → DID → PDS → sign-in server, PAR + PKCE, DPoP-bound
tokens with a key of ours a sign-in, create/delete posts and image blobs only; client metadata at
`/live-post/bluesky/client-metadata.json`) or Nostr (a NIP-46 `bunker://` address, `POST /api/v1/live-post/nostr`: we hold only
our own client key, the person's signer signs; NIP-44 v2; `chat: true` with `OPENRE_LIVE_POST_NOSTR_CHAT` asks for `sign_event:1311` too), at `/live-post/<mastodon|bluesky>/connect?next=`; each place is off
until `PUT /api/v1/live-post/:place { on, words, end_words, at_end }` (words up to 250 characters, else the title; left out, they stay). The
coordinator posts each public stream with a Live page (the link) that went live after the switch, once a session and place
(`live_posts`, row first; retries are the same post: Mastodon's Idempotency-Key, Bluesky's record key from the session,
Nostr's kind 30311 `d` tag), picture from the first thumbnail (waits 60 s; the switch, the account and the stream are asked
again after it, right before the post goes), and at the end edits it (Mastodon; Nostr `status ended`), deletes it or keeps it
(Bluesky shows no edits), only as the account it went out as (another connected meanwhile: it stays, in plain words). A send
whose answer never came (`maybe_up`) is ended too, found by those same keys (Mastodon within its key's hour). Every request to a person's server goes through
openvibe-shared/egress (`server/live-post/web.js`, relays too); secrets sealed; words and tokens never logged.
Connected accounts (`server/accounts/`, `OPENRE_ACCOUNTS`, off by default): a person's Twitch and Kick, connected once with
the platform's sign-in at `/accounts/<platform>/connect?next=` (least right: `user:write:chat`, `chat:write`), tokens
Connected accounts (`server/accounts/`, `OPENRE_ACCOUNTS`, off by default): a person's Twitch, Kick and YouTube, connected once with
the platform's sign-in at `/accounts/<platform>/connect?next=` (least right: `user:write:chat`, `chat:write`,
`youtube.force-ssl`; `for=read` asks YouTube for `youtube.readonly` only; the channel id is who on YouTube), tokens
sealed in the destination-key box, renewed under a generation (a renewal never writes over, or hands out, a newer
sign-in), "connect again" in plain words when the platform refuses; `GET|DELETE /api/v1/accounts`; the chat relay writes
as `accounts.forDestination` (the owner's own channel only), and a writer's 401 marks that sign-in "connect again" at once
(`accounts.refused`); the YouTube reader uses `accounts.forReading` (official liveChat API, else the public page);
`scripts/accounts-from-live.js` brings Live's over, YouTube too (dry run, counts only).
The stream key comes by itself (`server/accounts/stream-keys.js`, `OPENRE_ACCOUNT_KEYS`, off by default, needs
`OPENRE_ACCOUNTS`): at go-live a Twitch, Kick or YouTube destination with no key typed gets the owner's connected
account's (`video` right, `accounts.forStreamKey`; Twitch Helix streams/key, Kick its own channel, YouTube
`liveStreams.list`, and with `youtube.force-ssl` a stream made where there is none plus a broadcast bound to it that
starts and stops by itself, private/unlisted/public as the stream's playback). The coordinator starts it and waits for
none of it; `outputs.keyFromAccount` seals it like a typed key (`stream_key_from: account`), never over a typed one,
fetched again each go-live; what the connection does not allow is `stream_key_note` on the destination, in plain words,
tried again after 5 minutes. `canSend` counts such a place until it said why not at this go-live.
One title everywhere (`server/channel/info.js`, `OPENRE_CHANNEL_INFO`, off by default, needs `OPENRE_ACCOUNTS`):
`PUT /api/v1/streams/:id/channel-info` sends one title, category and tags to the owner's connected Twitch and Kick with the
`channel` right (`channel:manage:broadcast`, `channel:write`, asked for with `?for=channel`), as `accounts.forChannel`;
our one map of categories is `server/channel/categories.json` (`GET /api/v1/categories?q=`). A category is matched at the
platform by its exact name only; otherwise that platform answers `unsure` with its own choices and keeps its category.
Ban once (`server/chat/moderation.js`, `OPENRE_CHAT_MODERATION`, off by default, needs `OPENRE_ACCOUNTS`): `POST
/api/v1/streams/:id/moderation` carries a ban, time-out or lift to every platform where the streamer's account was
connected `for=moderate` (Twitch moderator:manage:banned_users + chat_messages, Kick moderation:ban +
chat_message:manage), in their own channel only; the person is the accounts the caller knows are theirs, a same name
elsewhere is only a suggestion; the answer lists each platform (done, or why not) and the undo. The streamer, or a
service naming them (`openre.chat.moderate`, a proposal until openvibe-contracts has it); staff alone never. With the
moderate right `forDestination` may delete our copies (`can_delete`).
The chat API (`server/chat/queue.js`, table `chat_out`): the API queues Chat's cleared lines and deletions and apps'
lines, the coordinator passes them to `relay-out` each tick and writes each chat's status to `chat_status` for the
stream page; `GET /api/v1/streams/:id/chat` (SSE) reads the relay's `openre.chat.*` outbox rows of that stream.

Does not own: channel presentation, discovery, watch pages or the creator dashboard (Live); recording
bytes and finalisation (Media records, finalises, thumbnails, fires `vod.ready`); showing, keeping and moderating
chat (OpenVibe.Chat, which also says what may go out); money, identity (Network).

## Processes and consistency model

`openre-api` (4500) + `openre-session-coordinator` + `openre-rtmp-ingest@`, `openre-jsmpeg@`,
`openre-webrtc@` and `openre-restream-worker@` share one PostgreSQL database (`ov_openre`, ADR-035)
through PgBouncer; every transaction is SERIALIZABLE. **No process depends on another at runtime:**
workers need only the database; restarting the API never touches a session. Each worker registers as
generation N+1; when it is `ready` the coordinator marks older ones `draining` (deadline
`OPENRE_DRAIN_MAX_MS`, default 24 h). Heartbeats every 2 s renew the worker and its sessions' leases;
a worker silent for `OPENRE_WORKER_LEASE_MS` (15 s) is `lost`, its sessions fail and its outputs go back
to `pending`. An output only ever changes its own row; a dead destination fails and the session stays
live. Valkey holds the API's per-actor limit counters; telemetry is aggregated by route template and
pruned after 14 days.

## Auth

Services use a Network client-credentials token for audience `openvibe.openre`, verified offline with
JWKS (a key rotation is honoured on an unknown `kid`); each route checks one capability:
`openre.stream.read/write`, `openre.key.rotate`, `openre.session.read/end`, `openre.output.read/write`,
`openre.resource.read`. A service may send `X-OV-Subject: usr_…` and is then limited to that owner's
streams. Browsers/owners use the Network user JWT (`ov_token` cookie from `/auth/login`, or Bearer;
service principals and typed tokens such as realtime tickets/FedCM assertions are refused) and act on
their own streams; Network role `admin` is staff. UI forms carry a CSRF token derived from the session
cookie; cookies are SameSite=Lax.

**A person's own machine** (`OPENRE_OWN_MACHINES`, off by default; `server/api/own-machines.js`): an OpenVibe.Link
machine signs in with its Network node token (`link:lnk_…`, audience `openvibe.openre`, `openre.output.write`,
`on_behalf_of` its owner) and becomes a `restream-own` worker of that one person (never in the drain loop). A stream
with `where: own` has its outputs given to that person's ready machines heard from within two beats (`ownFreshMs`; one
silent longer is not picked and makes no place wait, whatever its lease says; the least loaded first), and has no
OPENRE_MAX_DESTINATIONS cap (`OPENRE_OWN_MAX_DESTINATIONS`, 500, only stops runaway writes); back to
`where: server` is refused above the cap. Keys go out sealed to the machine's X25519 key for that run
(`server/own-seal.js`), bound to machine, output and epoch. A machine that says stop or whose lease runs out releases
its outputs with a new epoch; an older epoch's report changes nothing. Its lease stays `OPENRE_WORKER_LEASE_MS`: Link
stops its senders itself at lease − 2 beats (11 s) after its last answered heartbeat, so a shorter lease would let a
10 s hiccup at home end its places. A report's progress keeps `kbps`, `fps`, `frames`, `dropped`, `speed`, `out_ms` and
`bytes`; fps and frames of 0 (ffmpeg 6 with -c copy) are left out, and the pages show the time and bytes sent instead. If the machine goes away, OpenVibe's server takes
over (the stream's `own_fallback`, on by default, migration 0024; off: the places wait for a machine): a place with no
worker that waited `OPENRE_OWN_TAKEOVER_MS` (10 s) since it became pending, with none of the owner's machines ready, goes
to our newest restream worker (`outputs.takeOver`, the same `worker_id IS NULL AND state = 'pending'` write; a place
that was live waits for nothing, and the places a machine was sending when its lease ran out go to our server in that
same tick, not to another machine of the person, `releaseSending`), at most
OPENRE_MAX_DESTINATIONS places of a session in the order of the places (the machines lost in one tick together, not
one machine after the other). Such a place (`taken_at`) stays on our server until
the session ends; new places and the next session go to the machine again. Each output, and `places` in `GET
/api/v1/own-machines`, says where it runs now (`runs_on`: `own` or `server`, `taken_over`). A place told `stop` in one
answered heartbeat is closed (`stopped`, under that machine and epoch) at the machine's next heartbeat, as Link 0.98.0
reports a stop only for the epoch it held (kept per machine in the API's memory, one answer each). One Link is one machine: signing in again ends its
earlier run the same way. Each heartbeat output names its `feed` (`GET /api/v1/own-machine/:id/sessions/:session/feed`, the same
token): `200 video/x-flv` of that live session's internal HTTP-FLV, piped as `/play` does, only to the machine that carries
an output of it; `404` otherwise. The pull ends with the session, when the machine says stop, signs in again or its lease
runs out (checked every heartbeat), and is counted per machine: one a session (a newer pull ends the older), its open
pulls and bytes in `GET /api/v1/own-machines`. Each machine there says which Link it is (`link_id`, the Network `lnk_…`) and
`fits`: how many places it carries by its own upload test, the last whole number from 0 to 1000 a heartbeat named (`{ fits }`,
migration 0031; null before one; any other value is not kept and never refuses the heartbeat). The route
(`server/routing/world.js`) lists our restream worker beside the person's machines while it carries a place it took over. A seal key must agree on a secret (no low-order point), a place whose key cannot be opened fails
alone, and a person's machines stay out of `/api/ready` and `/api/v1/workers`. A machine token opens no other route.
Each heartbeat `destination` carries its `shape` (`ffmpeg-args.js` `shapeOf`: picture, fit, crop x and y, size, fps, bitrates and
encoder preset from its quality preset and overrides, what our server encodes for it) and, when its `server_url` is empty,
the platform's usual server from the catalogue (its own nearest-server name, else its first; null if it has none).
Link's upload test (`POST /api/v1/own-workers/upload-test`, anon, same switch): any bytes, at most 64 MB, `204` once all
are read, nothing kept; four at once in this process, 30 s each; nginx passes it unbuffered, one at a time per address.

**The router** (`server/routing/plan.js`, the owner's "The router", 2027-01-01): a pure function (devices with their
room, limits and measurements; places in the person's order; pins; what runs now; the time) → for each place a device,
the source it takes (the feed, or a version another device makes, sent once over our server), a spare for the first
place, and the reason as a code with numbers (`say()` puts it in one sentence). Steady first: a place moves only at the
start, when its device is gone or it broke there, over a limit, or for a pin; never straight back within
`MOVE_WAIT_MS`; moves are `MOVE_STAGGER_MS` apart; a home line sends only to catalogue servers. `GET
/api/v1/streams/:id/route` shows it for today's world (`server/routing/world.js`) and, with `?device=&kbps=&places=`,
what other limits would change. Nothing follows the plan yet: the coordinator still assigns as described above.

**Your data, and deleting it** (`server/account-data.js`, openvibe-sdk/account-data, migration 0028): OpenVibe.Events
delivers Network's `network.account.export_requested` and `network.account.deleted` to `POST /internal/events` (loopback,
signed under `OPENRE_EVENTS_SECRET`; unset, it answers 503 and nothing subscribes; with it the API subscribes at boot).
The export is one file a kind of row: the person's streams and everything under them (keys by hint, destinations, chat
places, sessions, outputs and logs, recordings' rows, polls, reruns), their own votes, connected accounts, own machines,
live post places and posts, control requests and their own chat lines still kept; never a secret, only `has_key`,
`has_secret`, `has_sign_in`; never another person's row. The deletion switches their streams off and revokes the keys,
asks every open session to end and answers 503 until none is open (Events delivers it again), then stops their machines,
takes the Twitch, Kick and YouTube sign-ins and the Mastodon and Bluesky places back at the platform (best effort), and
erases every row in one transaction; rows of other people's streams keep the row without their name. `COVERAGE` says how
each table is owned: `test/account-data.test.js` fails on a table or a person column it does not name, so a new table
needs its line there and in the export and the erase. Network asks only once OpenRestream holds the grants
`network.account.export.contribute` and `network.account.deletion.confirm` (OpenVibe.Network's client registry).

## Secrets and security

Ingest keys are 256-bit (`ork_` + 43 base64url), SHA-256 at rest, compared by indexed lookup inside the
RTMP handshake, never logged (last four only), never in an event or a URL after the publish is renamed
to the session id. Destination keys and SRT passphrases are AES-256-GCM (`OPENRE_SECRETS_KEY`, rotation
via `OPENRE_SECRETS_KEY_PREVIOUS`); APIs return `****` + last four; ffmpeg command lines are redacted.
Destination URLs must be `rtmp://`, `rtmps://` or `srt://` with a hostname, no credentials and no
loopback/private/link-local/CGNAT/multicast host — checked on write and again with DNS resolution right
before ffmpeg starts (`OPENRE_DEST_ALLOW_PRIVATE` is the LAN-box opt-out). The RTMP public listener
accepts publish only (play refused); loopback play/FLV ports accept only `/live/ses_<ULID>` paths.
`/internal/` answers only on loopback; deliveries carry a valid v2 signature.

## Deploy

Release layout: `/opt/openre.stream/repo`, `/opt/openre.stream/releases/<sha12>` (full checkout +
`node_modules`, owned by ubuntu), `current` → the release the API and coordinator run; env
`/etc/openvibe/openre.env`; store `ov_openre`; units in `deploy/systemd/`; nginx
`deploy/nginx/openre.stream.conf`; script `deploy/scripts/deploy.sh`. `sudo ovhost deploy openre` is
the release+API path (strategy `release-layout`); the wrapper keeps the old subcommands
(`release <ref>`, `api [sha]`, `rollback [sha]`, `plan`, `workers`, `status`). An API restart is refused
while an ingest session is open (`--wait-idle` holds, `--force` overrides); an API deploy never
restarts a worker. A worker deploy starts the `@<sha>` instances; older ones are disabled and drain
(never `systemctl restart` a worker during a broadcast; `systemctl stop` drains up to 30 min). ovhost
rolls `current` back when the API is not ready in 60 s; workers roll back by starting the previous
generation. Restore drills use `OPENRE_DRILL=1` (API reads only; coordinator/workers exit; relay/Media
off) — never set it in the production env. Ports: 1936 RTMP, 9736 JSMPEG, WHIP on
`ingest.openre.stream`, 4500 API, 10200–10300/udp mediasoup; `OPENRE_RTMP_EXTRA_PORTS=1935` after Live
retires its listener.

## Commands and tests

```bash
npm ci
npm run dev                  # openre-api on http://127.0.0.1:4500
npm run coordinator          # each in its own terminal
npm run rtmp-ingest
npm run restream-worker
npm test                     # every test/*.test.js; RTMP/JSMPEG e2e need ffmpeg
npm run test:pg              # the same through PostgreSQL + PgBouncer
npm run migrate-from-live    # the Live-id migration map
```

`test/run.js` uses `openvibe-shared/test-runner` (180 s, parallel 3); temp PGlite, generated RSA keys
and stub subscribers, never the network. Coverage includes keys/rotation, sessions and the
coordinator, generations/drain/leases, destinations and logs, the RTMP/JSMPEG/WebRTC end-to-end paths
(real ffmpeg/mediasoup; skipped without them), API restart during a session, drill mode, deploy
wrapper/conf, discovery, limits and the pages.

## Conventions and pitfalls

- CommonJS, 4-space indent, single quotes, semicolons; RFC 9457 problem+json; escaped HTML.
- **Never restart or stop a worker instance during a broadcast.** Deploy a new generation and let the
  coordinator drain the old one; an encoder reconnects, a restream/output is handed over, nothing is
  killed. `systemctl restart openre-*` is the wrong reflex.
- **Generation and lease ordering are the correctness core:** admit a publish only through the store
  (SERIALIZABLE), renew the worker and every owned session/lease in one heartbeat transaction, and let
  a stale generation lose atomically. A "fix" that writes a session or output outside its owner is a bug.
- **An output changes only its own row.** A bad destination must not end the session; fail that output,
  cool it down, keep the ingest alive.
- **No key in a log, event or play URL.** The publish path is renamed to the session id; the last four
  characters are the only hint allowed.
- **SSRF is checked twice:** on write and again with DNS right before ffmpeg; a redirect/DNS change must
  not turn a public host into loopback.
- **Recording is a request:** Media records and finalises; OpenRestream never holds the bytes and never
  fires `vod.ready` itself. JSMPEG has no recording — say so.
- **The schema only adds**, so a worker on an older release reads a newer database; do not add a
  migration that a draining generation cannot run against.
