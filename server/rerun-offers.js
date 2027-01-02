'use strict';
/**
 * Always on, the picker: which of a stream's recordings may be chosen for reruns, as Media says it now (the same rules the
 * player asks right before it plays, server/always-on.js notPlayable). A recording Media keeps only in cold storage
 * (Backblaze) is not offered, with the reason: reruns never read it. Only Media's answer about the recording is read
 * (GET /vods/:id), never its bytes, and each answer is kept for a few minutes, so opening the page again asks nothing.
 * Media that cannot be asked is "not known" (offered: null), never "not offered".
 */
const { notPlayable } = require('./always-on');

const KEEP_MS = 5 * 60 * 1000;
const AT_ONCE = 8;
const WAIT_MS = 3000; // the page never waits longer for Media; an answer that comes later is kept for the next time
const LATE = Object.freeze({ offered: null, why: 'Media did not answer in time; try again in a minute.', views: null, picture: null });

function createRerunOffers({ media, clock = { now: () => Date.now() }, keepMs = KEEP_MS, waitMs = WAIT_MS }) {
    const kept = new Map(); // `${app}/${vod}` → { at, offer }

    async function one(r) {
        // A recording OpenVibe.Live made is asked for one owner: another stream's answer is never theirs.
        const k = `${r.media_app}/${r.media_vod_id}${r.owner ? `/${r.owner.user_id}/${r.owner.slot}` : ''}`;
        const c = kept.get(k);
        if (c && clock.now() - c.at < keepMs) return c.offer;
        let vod = null;
        try {
            vod = await media.forApp(r.media_app).getVod(r.media_vod_id);
        } catch (err) {
            if (err.status !== 404) return { offered: null, why: 'Media could not be asked just now; try again in a minute.', views: null, picture: null };
        }
        const no = notPlayable(vod, r.owner || null);
        const offer = { offered: !no, why: no, views: vod && Number.isFinite(Number(vod.view_count)) ? Number(vod.view_count) : null,
            picture: !no && /^https:\/\//.test(String(vod.thumbnail_url || '')) ? vod.thumbnail_url : null };
        kept.set(k, { at: clock.now(), offer });
        if (kept.size > 5000) kept.delete(kept.keys().next().value);
        return offer;
    }

    return {
        /** recordings ({ id, media_app, media_vod_id, owner? }) → Map id → { offered: true | false | null, why, views, picture }. */
        async of(recordings) {
            const out = new Map();
            if (!media.configured) {
                for (const r of recordings) out.set(r.id, { offered: null, why: 'Media is not connected here, so it cannot say which recordings may play.', views: null, picture: null });
                return out;
            }
            let timer;
            const late = new Promise((ok) => { timer = setTimeout(() => ok(LATE), waitMs); timer.unref?.(); });
            let over = false;
            late.then(() => { over = true; });
            try {
                for (let i = 0; i < recordings.length; i += AT_ONCE) {
                    const part = recordings.slice(i, i + AT_ONCE);
                    const got = over ? part.map(() => LATE) : await Promise.all(part.map((r) => Promise.race([one(r), late])));
                    part.forEach((r, j) => out.set(r.id, got[j]));
                }
            } finally { clearTimeout(timer); }
            return out;
        },
    };
}

module.exports = { createRerunOffers };
