'use strict';
/**
 * Always on, the player (the plan is server/always-on.js): a stream's chosen recordings play one after the other, and
 * round again after the last, as the card of its hold relay (workers/hold-relay.js). So a rerun is handed over exactly as
 * "Back in a moment" is: every reader (the outputs, Live, thumbnails) keeps its one connection, and when the streamer
 * goes live their picture takes over at its first keyframe and the recording stops. A live source that is lost after
 * that gets the ordinary hold card, never a recording again by itself.
 *
 * Rules first. Each recording is asked of Media right before it plays, so one made private, deleted or cut down to clips
 * since the plan was saved never plays: only public, ready, whole recordings with a picture, none that Media marks as
 * muted or struck, and none Media keeps only in cold storage (Backblaze is never read for a rerun: it has a daily limit;
 * server/always-on.js notPlayable). While one plays it is asked again every 30 s: made private, deleted or struck
 * meanwhile, it stops and the next is asked for; Media that cannot be asked then stops it too.
 * Cost: a recording that fits every place of the rerun as it was streamed (H.264 + AAC within each place's catalogue
 * limits, server/always-on.js copies) is passed on as it is, never encoded; its day is then in the rerun's name only
 * (OpenVibe.Live and the stream page). One that does not fit is encoded once for the session (every place reads the
 * same relay) at the lowest priority (nice 19), with a small "Recorded <day>" mark on the picture.
 */
const { createHoldRelay, cardArgs } = require('./hold-relay');
const { recordedDay, notPlayable } = require('../server/always-on');
const { startOf } = require('../server/live-recordings');

const URL_TTL_S = 6 * 3600; // Media's longest; a URL is asked for again at each play
const RECHECK_MS = 30 * 1000; // how often what plays is asked of Media again
const KBPS = 2500;

/**
 * The next recording to play of `recordings` (the plan's, in its order: { id, media_app, media_vod_id, live_at, owner? }),
 * after the one named `after` and round to the start, asked of Media each time: { recording, url }, or { why } when none
 * may play. One OpenVibe.Live made (owner set) must still be that owner's own, and gets its day from Media's answer.
 * One Media cannot answer for is passed over (nothing plays on a guess) and the next is asked; when none played and Media
 * failed for one, it throws: the session ends and its plan stays as it is.
 */
async function pick({ media, recordings, after = null }) {
    const from = recordings.findIndex((r) => r.id === after) + 1;
    const why = [];
    let failure = null;
    for (let i = 0; i < recordings.length; i++) {
        const r = recordings[(from + i) % recordings.length];
        const m = media.forApp(r.media_app);
        let vod = null;
        try { vod = await m.getVod(r.media_vod_id); } catch (err) { if (err.status !== 404) { failure ??= err; continue; } }
        const no = notPlayable(vod, r.owner || null);
        if (no) { why.push(`${r.id}: ${no}`); continue; }
        let signed = null;
        try { signed = await m.signedUrl(r.media_vod_id, URL_TTL_S); } catch (err) { if (err.status !== 404) { failure ??= err; continue; } } // deleted in between
        if (!signed) { why.push(`${r.id}: Media no longer has it.`); continue; }
        if (!/^https?:\/\//.test(String(signed.url))) { why.push(`${r.id}: Media gave no address to play it from.`); continue; }
        return { recording: r.live_at == null ? { ...r, live_at: startOf(vod) } : r, url: signed.url, ...(why.length ? { passed: why } : {}) };
    }
    if (failure) throw failure;
    return { why: why.length ? `None of the chosen recordings may play. ${why.join(' ')}` : 'Choose a recording to play.' };
}

/** The mark every rerun picture carries: "Recorded 20 December 2026", in the plan's time zone (letters and digits only). */
const markOf = (recordedAt, timeZone) => (recordedAt == null ? 'Rerun' : `Recorded ${recordedDay(recordedAt, timeZone)}`).replace(/[^0-9A-Za-z ]/g, '');

/**
 * The player's arguments: the recording from Media's URL at its own pace. copy: its H.264 + AAC as they are, into FLV
 * for the relay (no decode, no encode). Otherwise its size and rate, the mark in the top left corner, as H.264 + AAC FLV
 * with a keyframe every 2 s. The live picture takes over at its own first keyframe either way.
 */
function rerunArgs({ url, recordedAt, timeZone = 'UTC', copy = false }) {
    if (copy) return ['-hide_banner', '-loglevel', 'error', '-re', '-i', url, '-map', '0:v:0', '-map', '0:a:0', '-sn', '-dn', '-c', 'copy', '-f', 'flv', 'pipe:1'];
    const vf = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,'
        + `drawtext=text='${markOf(recordedAt, timeZone)}':fontcolor=white:fontsize=h/24:box=1:boxcolor=black@0.6:boxborderw=6:x=w/40:y=h/40`;
    return ['-hide_banner', '-loglevel', 'error', '-re', '-i', url, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-vf', vf,
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*2)',
        '-b:v', `${KBPS}k`, '-maxrate', `${KBPS}k`, '-bufsize', `${KBPS * 2}k`,
        '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-f', 'flv', 'pipe:1'];
}

/**
 * createRerunPlayer({ sessionId, rawUrl, recordings, timeZone, media, config, log, spawnImpl, params, onEnd, copyOf })
 *   → { start, relay, playing, copying, handOver, stop }
 * One session's reruns. start() plays the first recording that may play (→ { playing: recording id } or { why }); each
 * one that ends is followed by the next, asked of Media again; onEnd(why) once none may play any more, none could be
 * played, or Media could not be asked. copyOf(recording): whether it is passed on as it is (asked each time one plays,
 * so a place added meanwhile counts). onPlay(recording): a new one starts playing (each time, the first too; never once
 * the streamer took over), so the session can say which and from which day. relay is the session's hold relay:
 * subscribe() its readers.
 * handOver({ params, card, onLost, onBack }): the streamer goes live in this same session. What plays goes on until the
 * streamer's first keyframe, then stops; no recording is asked for or started again, and after that the relay is the
 * caller's (a lost source: the ordinary card with params(), or none when card is false).
 */
function createRerunPlayer({ sessionId, rawUrl, recordings, timeZone = 'UTC', media, config, log = console, spawnImpl, params = () => ({}), onEnd = () => {},
    recheckMs = RECHECK_MS, copyOf = () => false, onPlay = () => {} }) {
    let now = null; // { recording, url, withdrawn }: what plays now; null between two, once the live picture took over, or at the end
    let cursor = null; // the recording id played last: the next is asked for after it
    let ended = false;
    let live = false; // the streamer's picture took over: no recording plays in this session again
    let taken = null; // handOver(): the streamer is going live in this session; its hooks
    let failed = 0;
    let timer = null; // the next time what plays is asked of Media again
    const relay = createHoldRelay({
        sessionId, rawUrl, config, log, ...(spawnImpl ? { spawnImpl } : {}),
        cardNice: 19,
        // After the live picture took over, a lost source gets the ordinary card; before, only a recording: none while
        // the next is asked of Media (a source lost then never brings back the one that just ended).
        cardArgsOf: (p) => (live ? (taken && !taken.card ? null : cardArgs(taken ? taken.params() : p))
            : now && !taken ? rerunArgs({ url: now.url, recordedAt: now.recording.live_at, timeZone, copy: now.copy }) : null),
        params,
        onLost: () => { if (live && taken) taken.onLost(); },
        onCardEnd: (code) => {
            const p = now;
            if (taken) { now = null; return; } // the file ended before the streamer's first keyframe: the readers wait for it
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
            if (taken) taken.onBack();
        },
    });

    function end(why) {
        if (ended || live || taken) return;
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
            if (ended || live || taken) return { why: ended ? 'ended' : 'The streamer is live.' }; // a late error: the session moved on
            throw err;
        }
        if (ended || live || taken) return { why: ended ? 'ended' : 'The streamer is live.' };
        if (!p.url) { end(p.why); return { why: p.why }; }
        p.copy = Boolean(copyOf(p.recording));
        now = p;
        cursor = p.recording.id;
        relay.play();
        if (p.passed) log.log(`[rerun] ${sessionId}: passed over: ${p.passed.join(' ')}`);
        log.log(`[rerun] ${sessionId}: plays ${p.recording.id} (${p.copy ? 'copied' : 'encoded'})`);
        try { onPlay(p.recording); } catch (err) { log.error(`[rerun] ${sessionId}: onPlay: ${err.message}`); }
        watch(p);
        return { playing: p.recording.id };
    }

    /** While `p` plays, ask Media again now and then: one that may no longer play stops (the next is asked for). */
    function watch(p) {
        clearTimeout(timer);
        timer = setTimeout(async () => {
            if (now !== p || ended || live || taken) return;
            let vod = null;
            let failure = null;
            try { vod = await media.forApp(p.recording.media_app).getVod(p.recording.media_vod_id); } catch (err) { if (err.status !== 404) failure = err; }
            if (now !== p || ended || live || taken) return; // a late answer: it ended, or the next one or the streamer took over
            if (failure) { end(`Media could not be asked: ${failure.message}`); return void relay.endCard(); }
            const no = notPlayable(vod, p.recording.owner || null);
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
        copying: () => Boolean(now && now.copy),
        handOver({ params: look = () => ({}), card = true, onLost = () => {}, onBack = () => {} } = {}) {
            if (ended || taken) return false;
            taken = { params: look, card, onLost, onBack };
            clearTimeout(timer);
            return true;
        },
        stop() { ended = true; now = null; clearTimeout(timer); relay.close(); },
    };
}

module.exports = { createRerunPlayer, pick, notPlayable, rerunArgs, markOf };
