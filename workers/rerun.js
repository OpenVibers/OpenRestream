'use strict';
/**
 * Always on, the player (the plan is server/always-on.js): a stream's chosen recordings play one after the other, and
 * round again after the last, as the card of its hold relay (workers/hold-relay.js). So a rerun is handed over exactly as
 * "Back in a moment" is: every reader (the outputs, Live, thumbnails) keeps its one connection, and when the streamer
 * goes live their picture takes over at its first keyframe and the recording stops. A live source that is lost after
 * that gets the ordinary hold card, never a recording again by itself.
 *
 * Rules first. Each recording is asked of Media right before it plays, so one made private, deleted or cut down to clips
 * since the plan was saved never plays: only public, ready, whole recordings with a picture, and none that Media marks
 * as muted or struck. While one plays it is asked again every 30 s: made private, deleted or struck meanwhile, it stops
 * and the next is asked for; Media that cannot be asked then stops it too. Every picture carries a small "Recorded <day>"
 * mark. The mark is drawn on the picture, so the picture is encoded: once for the session (every place reads the same
 * relay), at the lowest priority (nice 19).
 */
const { createHoldRelay, cardArgs } = require('./hold-relay');
const { recordedDay } = require('../server/always-on');

const URL_TTL_S = 6 * 3600; // Media's longest; a URL is asked for again at each play
const RECHECK_MS = 30 * 1000; // how often what plays is asked of Media again
const KBPS = 2500;
// What Media would say of a recording whose sound was muted or struck (its answer, or its meta). Media says none of
// these today; any of them, once it does, keeps the recording from playing.
const MUTED = ['audio_muted', 'sound_muted', 'muted', 'struck', 'strike'];

/** Why Media's answer for a recording keeps it from playing, in plain words; null when it may play. */
function notPlayable(vod) {
    if (!vod) return 'Media no longer has it.';
    if (vod.visibility !== 'public') return 'It is not public.';
    if (vod.status !== 'ready' || vod.is_recording) return 'It is not ready.';
    if (vod.clips_only) return 'Only clips of it are kept.';
    if (vod.audio_only) return 'It has no picture.';
    if (MUTED.some((k) => vod[k] || (vod.meta && vod.meta[k]))) return 'Its sound was muted or struck.';
    return null;
}

/**
 * The next recording to play of `recordings` (the plan's, in its order: { id, media_app, media_vod_id, live_at }), after
 * the one named `after` and round to the start, asked of Media each time: { recording, url }, or { why } when none may
 * play. Media that cannot be asked throws: nothing is played on a guess.
 */
async function pick({ media, recordings, after = null }) {
    const from = recordings.findIndex((r) => r.id === after) + 1;
    const why = [];
    for (let i = 0; i < recordings.length; i++) {
        const r = recordings[(from + i) % recordings.length];
        const m = media.forApp(r.media_app);
        let vod = null;
        try { vod = await m.getVod(r.media_vod_id); } catch (err) { if (err.status !== 404) throw err; }
        const no = notPlayable(vod);
        if (no) { why.push(`${r.id}: ${no}`); continue; }
        let signed = null;
        try { signed = await m.signedUrl(r.media_vod_id, URL_TTL_S); } catch (err) { if (err.status !== 404) throw err; } // deleted in between
        if (!signed) { why.push(`${r.id}: Media no longer has it.`); continue; }
        if (!/^https?:\/\//.test(String(signed.url))) { why.push(`${r.id}: Media gave no address to play it from.`); continue; }
        return { recording: r, url: signed.url };
    }
    return { why: why.length ? `None of the chosen recordings may play. ${why.join(' ')}` : 'Choose a recording to play.' };
}

/** The mark every rerun picture carries: "Recorded 20 December 2026", in the plan's time zone (letters and digits only). */
const markOf = (recordedAt, timeZone) => `Recorded ${recordedDay(recordedAt, timeZone)}`.replace(/[^0-9A-Za-z ]/g, '');

/**
 * The player's arguments: the recording from Media's URL at its own pace, size and rate, the mark in the top left corner,
 * as H.264 + AAC FLV with a keyframe every 2 s (where the live picture can take over) for the relay.
 */
function rerunArgs({ url, recordedAt, timeZone = 'UTC' }) {
    const vf = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,'
        + `drawtext=text='${markOf(recordedAt, timeZone)}':fontcolor=white:fontsize=h/24:box=1:boxcolor=black@0.6:boxborderw=6:x=w/40:y=h/40`;
    return ['-hide_banner', '-loglevel', 'error', '-re', '-i', url, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-vf', vf,
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*2)',
        '-b:v', `${KBPS}k`, '-maxrate', `${KBPS}k`, '-bufsize', `${KBPS * 2}k`,
        '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-f', 'flv', 'pipe:1'];
}

/**
 * createRerunPlayer({ sessionId, rawUrl, recordings, timeZone, media, config, log, spawnImpl, params, onEnd })
 *   → { start, relay, playing, stop }
 * One session's reruns. start() plays the first recording that may play (→ { playing: recording id } or { why }); each
 * one that ends is followed by the next, asked of Media again; onEnd(why) once none may play any more, none could be
 * played, or Media could not be asked. relay is the session's hold relay: subscribe() its readers, attach() the
 * streamer's source when they go live (the hand-over), and params() the card's look after that.
 */
function createRerunPlayer({ sessionId, rawUrl, recordings, timeZone = 'UTC', media, config, log = console, spawnImpl, params = () => ({}), onEnd = () => {},
    recheckMs = RECHECK_MS }) {
    let now = null; // { recording, url, withdrawn }: what plays now; null between two, once the live picture took over, or at the end
    let cursor = null; // the recording id played last: the next is asked for after it
    let ended = false;
    let live = false; // the streamer's picture took over: no recording plays in this session again
    let failed = 0;
    let timer = null; // the next time what plays is asked of Media again
    const relay = createHoldRelay({
        sessionId, rawUrl, config, log, params, ...(spawnImpl ? { spawnImpl } : {}),
        cardNice: 19,
        // After the live picture took over, a lost source gets the ordinary card; before, only a recording: none while
        // the next is asked of Media (a source lost then never brings back the one that just ended).
        cardArgsOf: (p) => (live ? cardArgs(p) : now ? rerunArgs({ url: now.url, recordedAt: now.recording.live_at, timeZone }) : null),
        onCardEnd: (code) => {
            const p = now;
            if (!p || ended || live) return;
            now = null; // it is over: a late answer about it changes nothing
            clearTimeout(timer);
            if (!p.withdrawn) { // one we stopped goes straight on to the next; else 0: the file played to its end
                failed = code === 0 ? 0 : failed + 1;
                if (failed >= recordings.length) return end('None of the chosen recordings could be played.');
            }
            next().catch((err) => end(`Media could not be asked: ${err.message}`));
        },
        onBack: () => {
            if (now) log.log(`[rerun] ${sessionId}: the streamer is live; ${now.recording.id} stopped`);
            now = null;
            live = true;
            clearTimeout(timer);
        },
    });

    function end(why) {
        if (ended || live) return;
        ended = true;
        now = null;
        clearTimeout(timer);
        log.log(`[rerun] ${sessionId}: ends (${why})`);
        onEnd(why);
    }

    async function next() {
        let p;
        try {
            p = await pick({ media, recordings, after: cursor });
        } catch (err) {
            if (ended || live) return { why: ended ? 'ended' : 'The streamer is live.' }; // a late error: the session moved on
            throw err;
        }
        if (ended || live) return { why: ended ? 'ended' : 'The streamer is live.' };
        if (!p.url) { end(p.why); return { why: p.why }; }
        now = p;
        cursor = p.recording.id;
        relay.play();
        log.log(`[rerun] ${sessionId}: plays ${p.recording.id}`);
        watch(p);
        return { playing: p.recording.id };
    }

    /** While `p` plays, ask Media again now and then: one that may no longer play stops (the next is asked for). */
    function watch(p) {
        clearTimeout(timer);
        timer = setTimeout(async () => {
            if (now !== p || ended || live) return;
            let vod = null;
            let failure = null;
            try { vod = await media.forApp(p.recording.media_app).getVod(p.recording.media_vod_id); } catch (err) { if (err.status !== 404) failure = err; }
            if (now !== p || ended || live) return; // a late answer: it ended, or the next one or the streamer took over
            if (failure) { end(`Media could not be asked: ${failure.message}`); return void relay.endCard(); }
            const no = notPlayable(vod);
            if (!no) return watch(p);
            log.log(`[rerun] ${sessionId}: ${p.recording.id} stops (${no})`);
            p.withdrawn = true;
            relay.endCard();
        }, recheckMs);
        timer.unref?.();
    }

    return {
        start: next,
        relay,
        playing: () => (now ? now.recording.id : null),
        stop() { ended = true; now = null; clearTimeout(timer); relay.close(); },
    };
}

module.exports = { createRerunPlayer, pick, notPlayable, rerunArgs, markOf };
