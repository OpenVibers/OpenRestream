# The RTMP door for Live's keys

Step 6 of the one system (first half): OBS keeps running while OpenVibe.Live is updated.

Today OBS connects to Live's own RTMP server (node-media-server inside the Live process), so every update of Live
cuts every OBS stream. With the door, OBS connects to OpenRestream's RTMP ingest instead, with the same address and
the same key. OpenRestream asks Live whether it knows the key, holds OBS's connection in its ingest worker (a process
that an update of Live or of OpenRestream's API never restarts), and passes the stream on to Live's RTMP server on
the same machine, as it is. When Live restarts, only that loopback push drops; OBS never notices.

This page is the contract between the two halves. OpenRestream's half is built (`server/rtmp-door.js`,
`workers/rtmp-door.js`, `server/api/rtmp-door.js`); Live's half is written from this page.

## Switch

`OPENRE_RTMP_DOOR=on` in `/etc/openvibe/openre.env` (off by default), with `OV_OAUTH_CLIENT_SECRET` set (without it
the door stays off) and `OV_LIVE_INTERNAL_URL` naming Live's loopback address (default `http://127.0.0.1:3000`).
Off, nothing changes: an unknown key is refused as before, and `/internal/rtmp-door/…` answers 404.

Each side can be switched back by itself: with the door off, a Live key on OpenRestream's port is refused, so the
address OBS uses must point at Live's own server again (see "Order of the cutover").

## 1. Is this Live's key? (Live answers)

A publish on app `live` with a key OpenRestream does not know (not one of its own `ork_` keys) is asked of Live:

```
POST {OV_LIVE_INTERNAL_URL}/internal/openre/rtmp-key
Authorization: Bearer <OpenRestream's Network service token, audience openvibe.live>
Content-Type: application/json

{ "key": "<the stream key OBS sent>", "address": "<OBS's IP address>" }
```

Answers:

| Status | Body | Meaning |
|---|---|---|
| 200 | `{ "stream_ref", "slot_ref", "user_ref", "live_url", "hold_s", "video" }` | Live's key: let it in |
| 403 | anything | a bad key for this address, a banned account or a banned address: refused |
| 404 | anything | Live does not know the key: refused |
| other, or no answer in 2 s | | Live is away (see below) |

The fields of a 200:

- `stream_ref` (required): Live's own name for this stream, letters, digits and `: _ . -`, at most 80 characters
  (for example `live:managed_stream:12`). It is what Live names when it ends the stream (section 3).
- `slot_ref`, `user_ref` (optional, same shape): kept with the stream for later steps; null when left out.
- `live_url` (required): where OpenRestream pushes the stream, `rtmp://` on this machine only (`127.x.x.x` or `[::1]`),
  no user, query or fragment, a plain path (for example `rtmp://127.0.0.1:1937/live/<a one-time name>`). Live may put
  a secret of its own in the path: OpenRestream never logs it. Any other address makes the answer unusable and the
  publish is refused.
- `hold_s` (optional, whole seconds, 10 to 3600, 120 when left out): how long OBS is kept connected while Live's RTMP
  server does not take the push. After that OpenRestream closes OBS's connection (OBS then reconnects by itself).
- `video` (optional): the video Live's RTMP server takes, of `"avc"` (H.264), `"hevc"` and `"av1"`. Left out (or none
  of these): `["avc"]`. Video outside it is never pushed (see "Video Live cannot take").

Rules on OpenRestream's side:

- The key is sent only in this request. It is never logged, stored, or put in an event; in memory it is a SHA-256 of
  the key and the address.
- Every answer (200, 403, 404) counts for 60 s for that key and address. Two publishes at once share one question.
- Live away: the last 200 for that key and address counts for 10 minutes after it came. A 403 or 404 ends that.
- A refused publish is closed at once; OBS sees the refusal in well under a second.

## 2. The push (Live receives)

The ingest worker that holds OBS's connection pushes to `live_url` with ffmpeg, RTMP, `-c copy` (no encode): the
video and audio OBS sends (H.264, or HEVC and AV1 as enhanced RTMP with their FourCC `hvc1` and `av01`, as ffmpeg
6.1 writes them; AAC), with metadata that ffmpeg writes. For Live it looks like an encoder
that publishes to its own RTMP server from `127.0.0.1`.

- When Live's server drops the push (Live restarts), OBS stays connected. OpenRestream keeps the metadata, the
  sequence headers and the frames since the last key frame (at most 12 s and 16 MB, so OBS's own default of a key frame every 250 frames, 8.3 s at 30 fps, fits; more than that
  and it keeps
  nothing until the next key frame). It tries again every 500 ms. Each new push starts with the headers and a key
  frame, and timestamps go on from where they were, never backwards.
- OBS leaves (a proper end or a dropped connection): the push ends at once, the way a real end looks to Live
  (ffmpeg's own end of the stream, then the connection closes).
- Live should accept a new publish on the same `live_url` right after a restart, and treat it as the same stream
  going on. Live decides whether a `live_url` is good for one publish or for as long as the stream lasts. The door
  uses the same address until the stream ends.

## Video Live cannot take (OpenRestream calls)

OBS may send HEVC, AV1 or VP9 (enhanced RTMP). What Live's server does not take (its `video`), VP9 (OpenRestream's
RTMP server cannot pass it on), any other video, or no key frame in the first 15 s is never pushed: OpenRestream tells
Live, writes the same words in OBS's log (an `onStatus` error), and closes OBS's connection at once.

```
POST {OV_LIVE_INTERNAL_URL}/internal/openre/rtmp-door/refused
Authorization: Bearer <OpenRestream's Network service token, audience openvibe.live>
Content-Type: application/json

{ "stream_ref": "live:managed_stream:12", "reason": "video_not_taken", "video": "hevc",
  "words": "OpenVibe.Live cannot take HEVC (H.265) video yet. In OBS, pick an H.264 encoder: Settings, Output, Video Encoder (x264, or an H.264 one of your graphics card)." }
```

- `reason`: `video_not_taken` (`video` is `avc`, `hevc`, `av1`, `vp9` or `other`) or `no_picture` (`video` null).
- `words`: what Live shows the streamer where they go live, as it is. Live may write its own for a `reason` it knows.
- Sent once a minute for a stream and reason (OBS reconnects by itself, and is refused again). Any 2xx is taken; the
  answer changes nothing, and Live not answering in 2 s only costs the message.

## 3. Ending, kicking and banning (Live calls)

```
POST http://127.0.0.1:4500/internal/rtmp-door/<stream_ref>/end
Authorization: Bearer <Live's Network service token, audience openvibe.openre, capability openre.session.end>
```

`200 { "ended": n }` once OBS's side of each matching stream is closed; `404 { "ended": 0 }` when no stream with that
`stream_ref` is in the door. Loopback only: nginx never passes `/internal/`, and a proxied request is refused. The
end also drops OpenRestream's kept answers for that stream, so OBS's next publish with that key is asked of Live
again: after a ban Live answers 403, and the reconnect is refused.

## 4. What an operator sees

- `GET /api/health` has `rtmp_door: { on: true, streams: <n> }` while the door is on.
- `GET /metrics` has `openre_rtmp_door_streams`.
- Each ingest worker's row has `endpoints.door_streams`. No key appears in any of these, or in a log.

## 5. Updates of OpenRestream

A stream through the door lives on the ingest worker that took it, like every RTMP session (#706): a new worker
generation takes new publishes, and the draining one keeps its streams until OBS leaves (or the drain deadline).
`test/rtmp-door-e2e.test.js` shows it.

## Order of the cutover

1. Live ships its half (section 1 and 3, and its RTMP server taking pushes from `127.0.0.1` on a loopback port).
2. OpenRestream: `OPENRE_RTMP_DOOR=on`, a new worker generation.
3. Live's RTMP server moves off the public port 1935 to its loopback port; OpenRestream takes 1935
   (`OPENRE_RTMP_EXTRA_PORTS=1935`, README "Port plan"). OBS keeps `rtmp://<the same host>/live` and its key.
4. Back: stop OpenRestream's listener on 1935 (`OPENRE_RTMP_EXTRA_PORTS=`, new generation) and let Live's server
   take 1935 again.

## Not yet

- The stream's own OpenRestream destinations from the same feed (no second pull of Live's feed when it came in
  through the door): the next step.
- Live's RTMP server goes away entirely: the second half of step 6.

## Tests

- `test/rtmp-door.test.js`: HEVC and AV1 with their FourCC again, key frames and ends in both forms, the video from
  OBS's metadata (VP9); refused in words, nothing pushed (VP9, HEVC to an H.264-only Live, no picture); Live told once
  a minute; what the buffer costs with 20 streams (printed); the switch; a key asked once a minute with the token and the address; another address
  asked again; two at once one question; Live away (the last yes for 10 minutes, a ban not undone); only loopback
  `live_url`; the bounded buffer; the end route and the counts on the API.
- `test/rtmp-door-e2e.test.js` (real ffmpeg): a wrong key refused in under 1 s; HEVC from an enhanced-RTMP encoder
  at Live as HEVC that decodes; HEVC to an H.264-only Live refused in words within 1 s, nothing pushed; Live's RTMP server stopped for 8 s
  mid-stream and started again, with one OBS connection throughout, a decodable picture within 2 s, timestamps never
  backwards and the buffer bounded; OBS leaving and Live's end passed on within 1 s; a drain keeps the stream.
