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
   - **HLS**: playlists and segments fetched by us under the same rule (a playlist names other hosts), piped as MPEG-TS.
   - **RTSP(S)** (a public IP camera): ffmpeg talks to a loopback relay of ours that connects only to the checked
     address, over TCP (`-rtsp_transport tcp`, no UDP to addresses an SDP names), drops any 3xx answer, does TLS for
     RTSPS, and adds the login itself, so ffmpeg's command line holds neither address nor login.
   - **SRT (caller)** and **RTMP**: the same loopback relay; the passphrase or key never on a command line.
2. **A camera at home, through the person's own machine:** OpenVibe.Link pulls the camera on the home network (allowed
   only in Link's own panel on that machine) and sends it to us like any encoder. Never from our server, never from an
   official node on a home line.
3. **A friend's stream, with their yes:** a source can be another OpenRestream stream; its owner is asked and can take
   it back at any time; their places and chat stay theirs.
4. **Mixed without software:** two or more sources in one picture (side by side, picture in picture, switch on a
   keyframe), made once, on our server within the room or on the person's machine as a recipe block.

## Step 1 as built

- `server/sources.js`: the rules and the store (table `stream_sources`, migration 0035). A source is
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
  them, and every redirect. A test reaches its local fakes only through `config.sources.egress`, never from the
  environment.
