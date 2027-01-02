'use strict';
/**
 * FFmpeg argument building for restream outputs, ported from OpenVibe.Live
 * server/streaming/restream-manager.js (quality presets, destination URL normalisation, SRT,
 * output flags, friendly errors). Kept byte-for-byte equivalent where it matters so a stream that
 * restreams correctly from Live restreams the same way from OpenRestream.
 *
 * RTMP → destination is a codec copy (zero CPU); a JSMPEG source (the worker's MPEG-TS data tap,
 * read over HTTP) is re-encoded with encodingArgs(). A WebRTC source is mediasoup PlainRTP read
 * from an SDP file the owning worker wrote (rtpInputArgs/webrtcArgs), also re-encoded.
 */

const SRT_DEFAULT_LATENCY_MS = 120;

const QUALITY_PRESETS = {
    low: { label: 'Low (720p 1500k)', videoBitrate: '1500k', maxrate: '1800k', bufsize: '1500k', audioBitrate: '96k', preset: 'ultrafast', scale: '1280:720', fps: 30, gop: 60 },
    medium: { label: 'Medium (720p 2500k)', videoBitrate: '2500k', maxrate: '3000k', bufsize: '2500k', audioBitrate: '128k', preset: 'ultrafast', scale: '1280:720', fps: 30, gop: 60 },
    high: { label: 'High (720p 4000k)', videoBitrate: '4000k', maxrate: '4500k', bufsize: '4000k', audioBitrate: '160k', preset: 'superfast', scale: '1280:720', fps: 30, gop: 60 },
    ultra: { label: 'Ultra (1080p 6000k)', videoBitrate: '6000k', maxrate: '6500k', bufsize: '6000k', audioBitrate: '192k', preset: 'veryfast', scale: null, fps: 30, gop: 60 },
    source: { label: 'Source (native 8000k)', videoBitrate: '8000k', maxrate: '8500k', bufsize: '16000k', audioBitrate: '192k', preset: 'fast', scale: null, fps: 0, gop: 60 },
};
const PLATFORM_DEFAULT_PRESET = { twitch: 'medium', youtube: 'high', kick: 'medium', custom: 'medium' };
const ENCODER_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'];
// The picture each place gets (01-01, the owner: "the right version for each place"): as it is, upright 9:16 (TikTok,
// Shorts, Reels) or square. Not as it is means a re-encode, also from RTMP, which is otherwise a codec copy.
const SHAPES = Object.freeze(['as_is', 'upright', 'square']);
// How the picture fills a shape: cut where it was placed (crop), or whole over its own blurred copy (blurred_sides).
const FITS = Object.freeze(['crop', 'blurred_sides']);

function isSrtUrl(url) { return /^srt:\/\//i.test(String(url || '')); }

/**
 * Full output URL from server_url + stream key. Twitch is normalised to RTMPS and Kick gets its
 * required /app path, exactly as Live does. `dest` carries the decrypted stream_key/srt_passphrase.
 */
function buildDestUrl(dest) {
    if (!dest.server_url || !dest.stream_key) return null;
    if (!/^(rtmps?|srt):\/\/[^\s/]+/i.test(String(dest.server_url).trim())) return null;
    let url = dest.server_url.replace(/\/+$/, '');
    if (dest.platform === 'twitch' && url.startsWith('rtmp://')) url = url.replace(/^rtmp:\/\//, 'rtmps://');
    if (dest.platform === 'kick' && !url.endsWith('/app')) url += '/app';
    if (isSrtUrl(url)) return buildSrtUrl(url, dest);
    return `${url}/${dest.stream_key}`;
}

function buildSrtUrl(base, dest) {
    const u = new URL(base);
    const q = u.searchParams;
    if (dest.stream_key && !q.has('streamid')) q.set('streamid', dest.stream_key);
    const latency = Number(dest.srt_latency_ms) > 0 ? Number(dest.srt_latency_ms) : SRT_DEFAULT_LATENCY_MS;
    q.set('latency', String(latency * 1000));
    if (dest.srt_passphrase) q.set('passphrase', dest.srt_passphrase);
    if (!q.has('mode')) q.set('mode', 'caller');
    if (!q.has('pkt_size')) q.set('pkt_size', '1316');
    return u.toString();
}

/**
 * Pin an output to the address its host was checked against (DNS rebinding guard): ffmpeg would otherwise resolve the
 * name again when it connects, and a name with a zero TTL could answer a loopback or private address then. rtmp:// and
 * srt:// carry no name past the connect, so the host becomes the address; RTMP keeps the name in its tcUrl
 * (`-rtmp_tcurl`), as a server that routes by it expects. rtmps:// is left as it is: TLS needs the name (SNI), and
 * a rebound name only ever receives a TLS ClientHello. Returns { url, extra } (extra goes before the output URL).
 */
function pinDestUrl(destUrl, address) {
    const s = String(destUrl || '');
    const m = /^(rtmp|srt):\/\/(\[[^\]]+\]|[^/:?#]+)(:\d+)?([/?].*)?$/i.exec(s);
    if (!address || !m) return { url: s, extra: [] };
    const [, proto, , port, rest = ''] = m;
    const host = address.includes(':') ? `[${address}]` : address;
    const url = `${proto}://${host}${port || ''}${rest}`;
    if (proto.toLowerCase() !== 'rtmp') return { url, extra: [] };
    // ffmpeg's own tcUrl is proto://host:port/app; the app is the path before the stream key.
    const app = rest.slice(1, Math.max(rest.lastIndexOf('/'), 0));
    return { url, extra: ['-rtmp_tcurl', `rtmp://${m[2]}${port || ':1935'}/${app}`] };
}

function outputArgs(destUrl) {
    const common = ['-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1', '-max_muxing_queue_size', '4096'];
    if (isSrtUrl(destUrl)) return [...common, '-f', 'mpegts', '-mpegts_flags', '+resend_headers', destUrl];
    return [...common, '-rtmp_live', 'live', '-f', 'flv', '-flvflags', 'no_duration_filesize', destUrl];
}

/** RTMP source → destination, codec copy (Live's _startRtmpRestream). */
function rtmpCopyArgs(flvUrl, destUrl) {
    return [
        '-hide_banner',
        '-loglevel', 'warning',
        '-rw_timeout', '10000000',
        '-i', flvUrl,
        '-c', 'copy',
        '-fflags', '+nobuffer+discardcorrupt',
        ...outputArgs(destUrl),
    ];
}

/**
 * The same copy as rtmpCopyArgs, but from stdin (OPENRE_CAPTIONS): the loopback FLV after the captions step
 * (restream/captions-flv.js), which the runner reads and pipes in. The video stays -c copy.
 */
function captionsCopyArgs(destUrl) {
    return ['-hide_banner', '-loglevel', 'warning', '-f', 'flv', '-i', 'pipe:0', '-c', 'copy', '-fflags', '+nobuffer+discardcorrupt', ...outputArgs(destUrl)];
}

/**
 * The crop and size for a shape, or null for as it is. The crop takes the whole height of a wide source (the whole
 * width of a taller one) and sits where the streamer placed it: cropX 0 is the left edge, 100 the right, 50 (or none)
 * the middle; cropY the same from the top, for a source taller than the shape. Sizes stay even for H.264; 720 wide
 * for the 720p presets, 1080 for ultra and source. Blurred sides shows the whole picture over its own copy, blurred:
 * that copy is scaled down to a sixteenth first, blurred there and scaled up, never blurred at full size.
 */
function shapeFilter(shape, cropX, preset, { fit = 'crop', cropY = null } = {}) {
    if (shape !== 'upright' && shape !== 'square') return null;
    const short = preset && preset.scale ? 720 : 1080;
    const upright = shape === 'upright';
    const [W, H] = [short, upright ? short * 16 / 9 : short];
    if (fit === 'blurred_sides') {
        const [w, h] = [2 * Math.round(W / 32), 2 * Math.round(H / 32)];
        return `split=2[bg][fg];[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=4:2,scale=${W}:${H}[b];`
            + `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2[f];[b][f]overlay=(W-w)/2:(H-h)/2,setsar=1`;
    }
    const at = (v) => {
        const n = v == null || v === '' ? NaN : Number(v);
        return Number.isInteger(n) && n >= 0 && n <= 100 ? n / 100 : null;
    };
    const w = upright ? 'min(iw,ih*9/16)' : 'min(iw,ih)';
    const h = upright ? 'min(ih,iw*16/9)' : 'min(iw,ih)';
    const y = at(cropY) === null ? "'(ih-oh)/2'" : `'(ih-oh)*${at(cropY)}'`;
    return `crop=w='2*trunc(${w}/2)':h='2*trunc(${h}/2)':x='(iw-ow)*${at(cropX) ?? 0.5}':y=${y},scale=${W}:${H},setsar=1`;
}

/** RTMP source in another shape than it has: the same pull as rtmpCopyArgs, re-encoded through the shape's crop. */
function rtmpShapeArgs(flvUrl, destUrl, preset, { shape, cropX = null, cropY = null, fit = 'crop', overrides = {} } = {}) {
    return [
        '-hide_banner',
        '-loglevel', 'warning',
        '-rw_timeout', '10000000',
        '-fflags', '+nobuffer+discardcorrupt',
        '-i', flvUrl,
        ...encodingArgs(preset, { hasAudio: true, overrides, shape, cropX, cropY, fit }),
        ...outputArgs(destUrl),
    ];
}

/**
 * One shape for every place that gets it (OPENRE_SHAPES): the session's source (RTMP's loopback FLV, JSMPEG's MPEG-TS
 * tap) encoded once in the shape, as MPEG-TS on stdout with its tables again and again, so a place that joins later
 * starts on them. restream/shape-encodes.js hands it on; each place copies it (shareCopyArgs).
 */
function shapeEncodeArgs(source, inputUrl, preset, { overrides = {}, shape, cropX = null, cropY = null, fit = 'crop' } = {}) {
    const input = source === 'jsmpeg' ? ['-thread_queue_size', '1024', '-f', 'mpegts', '-i', inputUrl]
        : ['-rw_timeout', '10000000', '-fflags', '+nobuffer+discardcorrupt', '-i', inputUrl];
    return ['-hide_banner', '-loglevel', 'warning', ...input, ...encodingArgs(preset, { hasAudio: true, overrides, shape, cropX, cropY, fit }),
        '-muxdelay', '0', '-flush_packets', '1', '-f', 'mpegts', '-mpegts_flags', '+resend_headers', 'pipe:1'];
}

/** A place of a shared shape: the shape's loopback MPEG-TS, passed on as it is (no second encode). */
function shareCopyArgs(tsUrl, destUrl) {
    return ['-hide_banner', '-loglevel', 'warning', '-rw_timeout', '10000000', '-f', 'mpegts', '-i', tsUrl, '-c', 'copy', ...outputArgs(destUrl)];
}

/** MPEG-TS source (JSMPEG data tap) → destination, re-encoded (Live's _startJsmpegRestream). */
function jsmpegArgs(tsUrl, destUrl, preset, { overrides = {}, shape = 'as_is', cropX = null, cropY = null, fit = 'crop' } = {}) {
    return [
        '-hide_banner',
        '-loglevel', 'warning',
        '-thread_queue_size', '1024',
        '-f', 'mpegts',
        '-i', tsUrl,
        ...encodingArgs(preset, { hasAudio: true, overrides, shape, cropX, cropY, fit }),
        ...outputArgs(destUrl),
    ];
}

/** `-progress pipe:1 -stats_period 1` after the global flags: the live ACK and the health line. */
function withProgress(args) {
    return args[0] === '-hide_banner'
        ? ['-hide_banner', '-progress', 'pipe:1', '-stats_period', '1', ...args.slice(1)]
        : ['-progress', 'pipe:1', ...args];
}

/**
 * ffmpeg input flags for a PlainRTP consumer described by an SDP file (Live's
 * RestreamManager._startWebrtcRestream): enough analyze/probe room and reorder space that a VP8
 * keyframe is never dropped as "old packet received too late" (which would leave the encoder with
 * no size and never go live). Kept byte-for-byte with Live's working flags.
 */
function rtpInputArgs(sdpPath) {
    return [
        '-protocol_whitelist', 'file,rtp,udp',
        '-thread_queue_size', '2048',
        '-analyzeduration', '10000000',
        '-probesize', '10000000',
        '-reorder_queue_size', '2048',
        '-use_wallclock_as_timestamps', '1',
        '-fflags', '+genpts+discardcorrupt+nobuffer+igndts',
        '-err_detect', 'ignore_err',
        '-avoid_negative_ts', 'make_zero',
        '-i', sdpPath,
    ];
}

/** WebRTC (mediasoup PlainRTP → SDP file) → destination, re-encoded (VP8/Opus → H.264/AAC). */
function webrtcArgs(sdpPath, destUrl, preset, { hasAudio = true, overrides = {}, shape = 'as_is', cropX = null, cropY = null, fit = 'crop' } = {}) {
    return ['-hide_banner', '-loglevel', 'warning', ...rtpInputArgs(sdpPath), ...encodingArgs(preset, { hasAudio, overrides, shape, cropX, cropY, fit }), ...outputArgs(destUrl)];
}

function resolvePreset(destination) {
    const key = destination && destination.quality_preset || 'auto';
    if (key !== 'auto' && QUALITY_PRESETS[key]) return QUALITY_PRESETS[key];
    return QUALITY_PRESETS[PLATFORM_DEFAULT_PRESET[destination && destination.platform || 'custom'] || 'medium'];
}

function customOverrides(d) {
    const o = {};
    if (d && d.custom_video_bitrate && Number.isFinite(Number(d.custom_video_bitrate))) o.videoBitrate = `${d.custom_video_bitrate}k`;
    if (d && d.custom_audio_bitrate && Number.isFinite(Number(d.custom_audio_bitrate))) o.audioBitrate = `${d.custom_audio_bitrate}k`;
    if (d && d.custom_fps && Number(d.custom_fps) > 0) o.fps = Number(d.custom_fps);
    if (d && d.custom_encoder_preset && ENCODER_PRESETS.includes(d.custom_encoder_preset)) o.encoderPreset = d.custom_encoder_preset;
    return o;
}

/**
 * What a place gets when it is encoded for it, as numbers a person's own machine (OpenVibe.Link) can encode to: the
 * same preset, overrides and shape encodingArgs() uses here. width and height null: the source's size (ultra and source
 * as they are); fps null: the source's rate. A picture `as_is` from an RTMP feed is passed on as it is here (a copy), so
 * the numbers then matter only to a machine that has to encode anyway.
 */
function shapeOf(destination) {
    const d = destination || {};
    const preset = resolvePreset(d);
    const o = customOverrides(d);
    const picture = SHAPES.includes(d.shape) ? d.shape : 'as_is';
    const short = preset.scale ? 720 : 1080;
    const [w, h] = picture === 'upright' ? [short, short * 16 / 9] : picture === 'square' ? [short, short]
        : preset.scale ? preset.scale.split(':').map(Number) : [null, null];
    const fps = o.fps || preset.fps;
    return {
        picture, fit: picture !== 'as_is' && FITS.includes(d.shape_fit) ? d.shape_fit : 'crop',
        crop_x: picture === 'as_is' || d.crop_x == null ? null : Number(d.crop_x), crop_y: picture === 'as_is' || d.crop_y == null ? null : Number(d.crop_y),
        width: w, height: h, fps: fps > 0 ? fps : null,
        video_kbps: parseInt(o.videoBitrate || preset.videoBitrate, 10), audio_kbps: parseInt(o.audioBitrate || preset.audioBitrate, 10),
        encoder_preset: o.encoderPreset || preset.preset, keyframe_frames: preset.gop,
    };
}

/** H.264/AAC CBR encode args (Live's _getEncodingArgs), for re-encoding sources. */
function encodingArgs(preset, { hasAudio = true, overrides = {}, shape = 'as_is', cropX = null, cropY = null, fit = 'crop' } = {}) {
    const videoBitrate = overrides.videoBitrate || preset.videoBitrate;
    const audioBitrate = overrides.audioBitrate || preset.audioBitrate;
    const fps = overrides.fps || preset.fps;
    const encoderPreset = overrides.encoderPreset || preset.preset;
    let maxrate = videoBitrate;
    let bufsize = preset.bufsize;
    if (overrides.videoBitrate) { const kbps = parseInt(overrides.videoBitrate, 10); maxrate = `${kbps}k`; bufsize = `${kbps}k`; }
    const args = ['-map', '0:v:0', '-c:v', 'libx264', '-preset', encoderPreset, '-tune', 'zerolatency', '-b:v', videoBitrate,
        '-minrate', videoBitrate, '-maxrate', maxrate, '-bufsize', bufsize, '-g', String(preset.gop), '-keyint_min', String(preset.gop),
        '-sc_threshold', '0', '-flags', '+cgop', '-pix_fmt', 'yuv420p', '-threads', '2', '-x264-params', 'nal-hrd=cbr:force-cfr=1'];
    const shaped = shapeFilter(shape, cropX, preset, { fit, cropY });
    if (shaped) args.push('-vf', shaped);
    else if (preset.scale) args.push('-vf', `scale=${preset.scale}:force_original_aspect_ratio=decrease,pad=${preset.scale}:(ow-iw)/2:(oh-ih)/2`);
    if (fps > 0) args.push('-r', String(fps), '-fps_mode', 'cfr');
    // The trailing '?' keeps a video-only source (a jsmpeg tap without audio) restreamable.
    if (hasAudio) args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', audioBitrate, '-ar', '48000', '-ac', '2');
    return args;
}

/** ffmpeg stderr → something a streamer can act on (Live's friendlyFfmpegError). */
function friendlyError(raw, platform = 'the destination') {
    const t = String(raw || '');
    const name = platform === 'custom' ? 'the destination' : platform.charAt(0).toUpperCase() + platform.slice(1);
    if (/NetStream\.Publish\.BadName|Authentication|Unauthorized|403|Access denied|invalid stream key|bad name|not authorized|Publish rejected/i.test(t)) return `${name} rejected the stream key — check the key (and that it is a live key, not an expired one)`;
    if (/Name or service not known|Temporary failure in name resolution|getaddrinfo|could not resolve/i.test(t)) return 'Could not resolve the ingest host name — check the server URL';
    if (/Connection refused|No route to host|Network is unreachable|Connection timed out|timed out|Failed to connect|Cannot open connection/i.test(t)) return `Could not connect to ${name}'s ingest server — it may be down or the URL/port is wrong`;
    if (/TLS|SSL|gnutls|handshake|certificate/i.test(t)) return `TLS handshake with ${name} failed — try the plain rtmp:// ingest URL or the platform's rtmps:// address`;
    if (/Broken pipe|Connection reset|End of file|EOF|I\/O error|Input\/output error|Server closed/i.test(t)) return `${name} closed the connection — usually a rejected key, a second stream on the same key, or a platform-side hiccup (auto-retrying)`;
    if (/srt|SRT/.test(t) && /passphrase|encrypt|crypto|Wrong password/i.test(t)) return 'SRT passphrase rejected — the passphrase (or its length, 10–79 characters) does not match the receiver';
    if (/SRT.*(Connection setup failure|rejected|timeout)/i.test(t)) return 'SRT receiver did not accept the connection — check host, port, streamid and that the receiver is in listener mode';
    if (/Unrecognized option|Invalid argument|Option .* not found/i.test(t)) return `Encoder configuration was rejected by ffmpeg (${t.slice(0, 80)})`;
    if (/No such file|not found/i.test(t) && /ffmpeg/i.test(t)) return 'ffmpeg is not installed on the server';
    if (!t.trim()) return 'Restream process stopped without a message';
    return redactText(t).slice(0, 160);
}

/** Redact every rtmp(s)/srt URL inside a free text (ffmpeg stderr echoes its output URL). */
function redactText(text) {
    return String(text || '').replace(/(?:rtmps?|srt):\/\/[^\s'"|]+/gi, (u) => {
        const tail = /[:;,.)\]]+$/.exec(u);
        const url = tail ? u.slice(0, -tail[0].length) : u;
        return redactUrl(url) + (tail ? tail[0] : '');
    });
}

/** Mask keys in URLs before anything is logged (rtmp path key, SRT streamid/passphrase). */
function redactUrl(value) {
    const s = String(value || '');
    if (/^srt:\/\//i.test(s)) {
        try {
            const u = new URL(s);
            for (const k of ['streamid', 'passphrase']) if (u.searchParams.has(k)) u.searchParams.set(k, '****');
            return u.toString();
        } catch { return 'srt://****'; }
    }
    return s.replace(/^(rtmps?:\/\/[^/\s]+(?:\/[^/\s]+)*)\/([^/\s]{5,})$/i, (m, base, key) => `${base}/****${key.slice(-4)}`);
}

module.exports = {
    QUALITY_PRESETS, PLATFORM_DEFAULT_PRESET, ENCODER_PRESETS, SRT_DEFAULT_LATENCY_MS, SHAPES, FITS,
    isSrtUrl, buildDestUrl, buildSrtUrl, pinDestUrl, outputArgs, rtmpCopyArgs, captionsCopyArgs, rtmpShapeArgs, shapeEncodeArgs, shareCopyArgs, shapeFilter, jsmpegArgs, webrtcArgs, rtpInputArgs, withProgress, resolvePreset, customOverrides, shapeOf, encodingArgs, friendlyError, redactUrl, redactText,
};
