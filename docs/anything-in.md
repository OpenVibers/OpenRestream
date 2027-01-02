# Anything in

Idea 11 of the one system (the owner, 2027-01-01): "A phone, an IP camera, a game server, a desk on OpenVibe.Link, a
friend's stream with their yes, mixed without software." Today a stream's picture comes only from an encoder that
sends to us: OBS over RTMP, a browser over WHIP, JSMPEG, or Live's one feed. This is the plan to let a stream take its
picture from anything, with the safety first.

## What exists already

- **OpenVibe.Live, phone cameras:** the go-live page picks a camera by name (front, back, zoom, flip) and can send a
  screen share's camera as a stream of its own (`public/js/broadcast-cam-pip.js`: its own slot, its own recording,
  shown as picture-in-picture over the screen share). OpenVibe.Cam takes stills of a live stream. A phone is already an
  encoder that sends to us (WebRTC); it needs nothing new here. What it lacks is being mixed with another source.
- **OpenVibe.Link, own machines:** a person's computer or server signs in as a `restream-own` worker of that person
  (AGENTS.md, "A person's own machine"), takes the one feed and runs recipes (pass on, resize, crop, overlay, sound,
  send to). Its desk stream (`docs/stream.md` in OpenVibe.Link) captures a desk and publishes it over WHIP. Link already
  refuses private addresses unless the person allows them in Link's own panel on that machine, never from the web.
- **OpenVibe.Bot, devices:** paired devices, a phone as a robot, and a server-side ONVIF camera connector held to one
  configured host with no embedded credentials and no redirects. Bot controls a camera; it does not carry its video.
- **OpenRestream:** sessions with worker, lease, drain, hold ("Back in a moment"), places, chat and recording; the hold
  relay that any card can feed (`workers/hold-relay.js`); always on, whose rerun is taken over by the streamer in the
  same session (`handOver`, #734); `openvibe-shared/egress` for every address somebody typed.

## Steps

1. **Sources we pull** (`OPENRE_SOURCES`, off by default): a stream has sources besides an encoder, each an address
   OpenRestream pulls itself. Started, a source is an ordinary session of the stream (`media_info.source` `pull`).
   Copied when the codecs fit (H.264 + AAC, or H.264 with silence added), encoded once otherwise within
   `OPENRE_SOURCES_ROOM`. The streamer going live always wins and takes the session over. Only public addresses, only
   through the egress rule, a login sealed and never shown. Kinds one at a time, each with its own guard:
   - **HTTP-FLV** (built): we fetch, ffmpeg reads stdin with `-protocol_whitelist pipe`.
   - **HLS** (built): playlists and segments fetched by us under the same rule (a playlist names other hosts), piped as MPEG-TS.
   - **RTSP(S)** (a public IP camera, built): ffmpeg talks to a loopback relay of ours that connects only to the checked
     address, over TCP (`-rtsp_transport tcp`, no UDP to addresses an SDP names), drops any 3xx answer, does TLS for
     RTSPS, and adds the login itself, so ffmpeg's command line holds neither address nor login.
   - **SRT (caller)** and **RTMP(S)** (built): the same loopback relay; the passphrase or key never on a command line.
2. **A camera at home, through the person's own machine:** OpenVibe.Link pulls the camera on the home network (allowed
   only in Link's own panel on that machine) and sends it to us like any encoder. Never from our server, never from an
   official node on a home line.
3. **A friend's stream, with their yes:** a source can be another OpenRestream stream; its owner is asked and can take
   it back at any time; their places and chat stay theirs.
4. **Mixed without software:** two or more sources in one picture (side by side, picture in picture, switch on a
   keyframe), made once, on our server within the room or on the person's machine as a recipe block.

## Step 1 as built

- `server/sources.js`: the rules and the store (table `stream_sources`, migration 0036). A source is
  `{ id, stream_id, kind, name, url, has_login, auto: manual | when_nobody_is_live, started, session_id, error }`. `url`
  is the address without login and query; the whole address is sealed like a stream key. At most `OPENRE_SOURCES_MAX`
  (5) a person.
- `server/api/sources.js`: `GET/POST /api/v1/streams/:id/sources`, `PATCH/DELETE …/sources/:source`,
  `POST …/sources/:source/start` and `/stop`. A stream takes one source at a time: starting one stops the others.
- `workers/pull-sessions.js`, in the RTMP ingest worker: each beat it pulls what each stream should take (started by
  hand first, else one that runs when nobody is live), as a session on this worker. The address must answer and show
  its picture within `OPENRE_SOURCES_CONNECT_MS` (10 s, wall clock). A failure is said on the source in plain words and
  tried again after 30 s while it is wanted.
- Refused, when saved and again when the socket connects: loopback, private, link-local (cloud metadata), CGNAT,
  multicast, documentation and IPv6 forms of them, `localhost` and internal names, a name that resolves to any of
  them, and every redirect (HLS alone follows at most 3, each checked as a new address). This server's own addresses are refused too, for every kind: each address of each network
  interface and the public one the config names (`MEDIASOUP_ANNOUNCED_IP`), so nobody reaches our own ports from the
  inside or pulls a stream into itself. A test reaches its local fakes only through `config.sources.egress`, never from
  the environment, and never this server's own addresses.
- Starts run beside the beat, at most 8 at once on a worker, and a source whose start runs is not started again: one
  slow address holds back neither another source's start nor any end.
- **RTSP and RTSPS** (`workers/rtsp-relay.js`): the relay looks the camera up once under the rule and first asks it
  itself what it sends (DESCRIBE, within the connect limit). Then it listens on `127.0.0.1` with a random token in the
  path, takes ffmpeg's one connection, and relays it request by request to those same numbers: TCP only (a SETUP for
  UDP is answered 461, a camera answering with UDP ends the pull), no 3xx followed, TLS with the certificate checked for
  the name, the login added as the camera asks (Basic or Digest), and every `rtsp://` in the camera's answers rewritten
  to name the relay. H.264 is copied; H.265 (or any other picture) is encoded within `OPENRE_SOURCES_ROOM`; no sound
  gets silence added.

- **SRT (caller) and RTMP(S)** (`workers/pull-relay.js`): `srt://server:port` with only `streamid`, `passphrase` (10
  to 79 characters) and `pbkeylen` after the `?` (`mode` may only be `caller`), and `rtmp(s)://server/app/stream`, the
  stream name being the key (shown as `rtmp://server/app/…`). The relay looks the server up once under the rule and
  listens on `127.0.0.1`: for RTMP it takes one TCP connection from there and relays it to those numbers (TLS for
  RTMPS, the certificate checked for the name); for SRT it passes datagrams between the first loopback port that speaks
  and the server, and nothing from anywhere else. A reader ffmpeg opens the relay by numbers from an ffconcat list on
  its stdin, whose `option` lines carry the key (`rtmp_playpath`, with the real `rtmp_tcurl`) or the passphrase and
  streamid, so no command line holds an address or a secret; its stderr is never read, since a server's error can
  quote the key. It copies the picture and sound as they are to MPEG-TS, whose table says the codecs (H.264 copied,
  H.265 encoded, no sound: silence added), and its first picture must come within the connect limit. The server is
  read only as fast as ffmpeg reads: RTMP's socket is paused while the reader is behind; SRT keeps no queue here, its
  own flow window holds the server back. SRT needs an ffmpeg built with libsrt.
- **The Sources card** on the stream page (`server/ui/sources.js`, only while `OPENRE_SOURCES` is on): each source
  with its kind, its shown address, its state in a word (Off, When nobody is live, Starting, Pulling now, Trying again
  soon), the last thing the address did wrong in plain words, Start or Stop, the "When nobody is live" box, and Remove;
  then Add a source by kind, name and address. Its forms post to `/streams/:id/sources…` through the same store rules
  as the API; a refused address comes back in its words, and a login, key or passphrase is never on the page.
- **HLS** (`workers/hls-pull.js`): an `http(s)://…m3u8` address; ffmpeg fetches nothing, we do. Every address is
  checked under the same rule before it is reached: the one typed, the media playlist a master playlist names (the best
  at most 8 Mb/s, and never a further list), each segment, and each redirect (at most 3, each checked again); only http
  and https. A login in the typed address goes only to that same origin, never to another host a playlist names. Only
  MPEG-TS segments: encrypted (`EXT-X-KEY`) or MP4 (`EXT-X-MAP`) playlists are said in words. Bounded: a playlist at
  most 256 KB and 2000 entries, a segment at most 16 MB, each request within the connect limit (a segment within two
  target durations if longer), and at most two segments waiting for ffmpeg: the next is fetched only once ffmpeg has
  taken the one before. A live playlist starts three segments from its live edge, is read again each target duration,
  skips ahead past ten waiting segments, and ends the pull when it gains nothing for three target durations; a finished
  one plays to its end. The segments go to ffmpeg's stdin as one MPEG-TS, paced by `-re`; the TS's table gives the
  codecs as for SRT and RTMP.

## Left for later

- **HLS with fMP4 or encrypted segments**, and separate sound renditions (`EXT-X-MEDIA`): today a variant's own sound
  or silence added.
- **A camera at home through OpenVibe.Link** (step 2): never from our server.
