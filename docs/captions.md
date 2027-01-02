# Captions on every platform

What the streamer says is readable on Twitch, YouTube and the other places too, not only on OpenVibe.Live's channel
page. Live already writes a speech timeline of each stream (Live `server/ai/live-captions.js`,
`GET /api/chat-ai/live-captions/:username?to=`); OpenRestream puts those lines on the outputs of the places that take
captions. It is off by default (`OPENRE_CAPTIONS`).

## How each place takes live captions (read 2027-01-01)

There are two ways in:

- **embedded**: CEA-608 caption pairs carried inside the video, in H.264 SEI user data (ITU-T T.35, ATSC A/53
  "GA94" `cc_data`). One track (CC1), Latin letters only (English, Spanish, French, Portuguese, German, Italian, Dutch
  and the like; no Japanese, Chinese, Korean, Russian, Arabic). About 60 characters a second at 30 frames.
- **http**: the platform gives an address, and each line is POSTed to it with its time. Any language the platform
  shows, in UTF-8.

| Place | Way | Languages | How late | Source |
|---|---|---|---|---|
| YouTube | embedded or http (one, chosen in Studio or `liveBroadcasts` `contentDetails.closedCaptionsType`: `closedCaptionsEmbedded` / `closedCaptionsHttpPost`; not with ultra-low latency) | one track | embedded: with the picture. http: the time must be within 60 s of YouTube's; YouTube asks for a 30 or 60 s broadcast delay | [Live caption requirements](https://support.google.com/youtube/answer/3068031), [liveBroadcasts](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts), [liveStreams `closedCaptionsIngestionUrl`](https://developers.google.com/youtube/v3/live/docs/liveStreams) |
| Twitch | embedded (CEA-608 in the video; the player's CC menu) | one track, 608 letters | with the picture | [Guide to closed captions](https://help.twitch.tv/s/article/guide-to-closed-captions) (the page needs JavaScript and a browser check; it could not be fetched from the server on 2027-01-01, so a person should read it again) |
| Kick | none: Kick makes its own automatic captions for selected channels, in English, Spanish, Portuguese, French and German; "there's nothing to set up" for a streamer | — | — | [Captions on KICK](https://help.kick.com/en/articles/18708498-captions-on-kick-how-to-watch-streams-in-your-language) |
| Amazon IVS | embedded (SEI user data, or RTMPS `onCaptionInfo`); players show CC1 only | one | with the picture | [IVS streaming configuration, Closed Captioning](https://docs.aws.amazon.com/ivs/latest/LowLatencyUserGuide/streaming-config.html) |
| Mux | embedded (CEA-608 in H.264, turned into WebVTT in the HLS) once the live stream names it in `embedded_subtitles` | one | with the picture | [Add your own live closed captions](https://www.mux.com/docs/guides/add-live-captions) |
| TikTok, Facebook, Instagram, X, LinkedIn, Rumble, Vimeo and every other place | none: we found no page of theirs that says a live stream's captions are taken (Facebook's and LinkedIn's developer pages answered 404, TikTok's help sent us to its front page) | — | — | — |

The catalogue says this in each entry's `captions { ways, note, docs }`; `catalogue.captionsOf(id or destination)`
answers `{ ways, why }`, and `GET /api/v1/platforms` carries `captions` (the ways, `[]` for none). A place without a
`captions` entry takes none ("We found no way … takes captions"): a way is added only after its platform's own page was
read, never guessed.

## The parts (built)

- `server/captions/cea608.js`: a line wrapped to the 608 screen, 32 characters by 2 rows, whole words only (only a
  word longer than a row is cut); each screen shows for 15 characters a second, at least 1.5 s and at most 6 s; the
  pop-on pairs (RCL, ENM, a PAC a row, the characters, EOC; EDM to clear), odd parity, control codes twice. Characters
  608 has not got are left out; a line of which more than a quarter of the letters are such is not sent.
- `workers/restream/captions-flv.js`: the bitstream step. FLV in, FLV out: each H.264 picture gets one SEI with one
  pair before its first slice; nothing is decoded or encoded, the video stays `-c copy`, tags keep their order and
  timestamps. Pairs follow presentation order (pts from the composition time, counted in frames from the key frame), so
  B-frames do not mix up the letters. A line older than 30 s, or one that would wait more than 10 s behind the others,
  is left out; with no line a picture carries the null pair. Not H.264 (enhanced RTMP: HEVC, AV1), a broken tag or no
  FLV at all goes on unchanged, and after a fault the step only passes bytes on: it never stops an output.
- `server/captions/youtube-post.js`: one POST a line to the broadcast's captions ingestion URL (only
  `upload.youtube.com`, through openvibe-shared/egress, 5 s at most): `&seq=` counting up from 1, `text/plain`, each
  screen of the line as `YYYY-MM-DDTHH:MM:SS.mmm` (UTC) and its rows joined by `<br>`, the next screen once the first
  is read. A line older than 60 s is not sent. A failure is an answer (`{ sent: false, why }`), never a throw.

`test/captions.test.js` runs a real x264 encoder (with B-frames) through the step into an ffmpeg `-c copy`, reads the
captions back with ffmpeg (`movie=…[out0+subcc]`) and compares every video and sound packet's pts, dts and key flag
with ffprobe: the same 360 frames, the same times. The POST form is checked against a fake YouTube on loopback.

## The session takes lines (built, `OPENRE_CAPTIONS`, off by default)

`PUT /api/v1/sessions/:id/captions` with `{ lines: [{ at, text, lang }] }` (1 to 50 lines; `at` in ms or an ISO time,
when the words were said; `lang` a BCP 47 tag, kept as `pt-BR` for `pt-br`) answers
`{ kept, already, left_out: [{ index, why }] }`. A line is left out as `not_a_line`, `bad_time`, `bad_lang`, `empty`
(after control characters are taken out and spaces folded), `too_long` (over 500 characters), `too_late` (said more
than a minute ago), `ahead` (more than 10 s ahead of this server) or `too_many` (over 600 a session a minute); the
others are kept. The same line sent again (session, language, time) is kept once, so a request sent twice changes
nothing. Only a live session takes lines (else 409 `openre.session_not_live`); switched off it is 404
`openre.captions_off`. The lines are in `session_captions` (migration 0037, `server/captions/lines.js`) one minute
from when they came: `store.captions.after(session, id, { lang })` is what the restream worker reads, in the order they
came, and the coordinator's tick deletes the older ones. The words are never logged; a person's export carries the
lines still kept (`captions.json`) and their deletion erases them.

The grant is its own, `openre.session.captions` (`docs/capabilities-proposal/openre.session.captions.json`): it lets a
service send a person's lines and nothing else. OpenVibe.Live's client in OpenVibe.Network's registry needs that one
only, not `openre.session.end` or `openre.output.write`. Until openvibe-contracts carries it, a service is refused
`capability.unknown`; the streamer's own sign-in already works.

## Each place's switch, and the words arrive there (built, `OPENRE_CAPTIONS`, off by default)

A destination has `captions` (off for every one until its owner turns it on) and `captions_lang`, the language of the
lines it gets (a BCP 47 tag: `en` takes `en` and `en-US`, `pt-BR` only `pt-BR`), in the API (`POST`/`PATCH`, answered
as `captions`, `captions_lang`, `has_captions_url`) and on the destination form ("Captions"). A place whose platform
takes none is refused with the catalogue's reason (`400 openre.captions_not_here`); a move to such a platform switches
them off. For YouTube, `captions_url` is the broadcast's captions ingestion URL (Studio, "POST captions to URL"): only
`upload.youtube.com`, sealed like the stream key (migration 0038, `captions_url_enc`), never answered or shown again,
`null` removes it, a move to another platform drops it. Switched off, nothing is answered or kept.

The restream worker (`workers/restream/captions-feed.js`) reads each session's lines once, however many places follow
it, every 500 ms from `store.captions.after`, and gives each place the lines of its language said within the last 10 s
(a place that starts never gets the minute the table keeps). Then, in `workers/restream/output-runner.js`:

- **YouTube with its address**: one POST a line (`server/captions/youtube-post.js`), one after the other, at most 3
  waiting (a slow YouTube loses lines, never holds up the video). What YouTube answered is in the place's log once
  when it changes ("captions to YouTube: refused (403)"), never the address or the words.
- **A copied RTMP place that takes them in the video** (Twitch, YouTube without the address, IVS, Mux): the runner reads
  the loopback FLV itself, through the captions step, into ffmpeg's stdin (`captionsCopyArgs`: `-f flv -i pipe:0`,
  still `-c copy`). A fault in the step passes the video on unchanged; a step that cannot be made lets the bytes go
  straight in; a read of the lines that fails is tried again at the next beat. Only the source itself failing (no
  answer, no data for 10 s) ends the run, as it would without captions.
- A place whose video is encoded here (a shape, JSMPEG, WebRTC) gets none yet.

Turned on, captions start with the place's next run; turned off (or another language, or the address removed) no more
lines go within 5 s. `test/captions-places.test.js` sends a real x264 stream through the worker's pipe to an RTMP
place (ffmpeg `-listen`), reads the words back from what it got, and counts every picture.

## Not yet

- A place whose video is encoded anyway (shape, JSMPEG, WebRTC) with the encoder's own `a53cc` way.
- The stream page saying, per place, whether captions reached it (the last answer, a count of lines).
- Live sending its lines (OpenVibe.Live), spoken translation (later).
