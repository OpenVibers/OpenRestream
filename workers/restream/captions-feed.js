'use strict';
/**
 * The lines of each live session for the places that take captions (docs/captions.md, OPENRE_CAPTIONS): one reader a
 * session in the restream worker, however many places follow it, reading `store.captions.after` every EVERY_MS.
 *
 *   const feed = createCaptionFeed({ lines: store.captions, log })
 *   const stop = feed.follow(sessionId, lang, (line) => …)   line: { id, at, lang, text }, in the order they came
 *   feed.close()
 *
 * A place gets the lines of its language: "en" takes "en" and "en-US", "pt-BR" only "pt-BR". A line said more than
 * FRESH_MS before it is read is left out, so a place that starts never gets the minute the table keeps. A read that
 * fails is tried again at the next beat and a follower that throws is left alone: nothing here stops or holds up an
 * output. The words are never logged, nor an error that might carry them.
 */
const EVERY_MS = 500;
const FRESH_MS = 10000;
const PAGE = 200;

const takes = (want, lang) => lang === want || lang.startsWith(`${want}-`);

function createCaptionFeed({ lines, log = console, now = () => Date.now(), everyMs = EVERY_MS } = {}) {
    const sessions = new Map();   // session id → { cursor, followers: Set, timer }
    let closed = false;

    async function read(id, s) {
        try {
            for (;;) {
                const rows = await lines.after(id, s.cursor);
                if (sessions.get(id) !== s) return;
                for (const line of rows) {
                    s.cursor = Math.max(s.cursor, line.id);
                    if (now() - line.at > FRESH_MS) continue;
                    for (const f of [...s.followers]) {
                        if (!takes(f.lang, line.lang)) continue;
                        try { f.fn(line); } catch { log.warn('[captions] a place did not take a line; it goes on without'); }
                    }
                }
                if (rows.length < PAGE) break;
            }
            s.failing = false;
        } catch (err) {
            if (!s.failing) log.warn(`[captions] the lines of ${id} could not be read (${err.code || 'error'}); trying again`);
            s.failing = true;
        }
    }

    function beat(id, s) {
        s.timer = setTimeout(async () => {
            await read(id, s);
            if (!closed && sessions.get(id) === s) beat(id, s);
        }, everyMs);
        s.timer.unref?.();
    }

    function follow(sessionId, lang, fn) {
        if (closed || !sessionId || !lang) return () => {};
        let s = sessions.get(sessionId);
        if (!s) { s = { cursor: 0, followers: new Set(), timer: null }; sessions.set(sessionId, s); beat(sessionId, s); }
        const f = { lang, fn };
        s.followers.add(f);
        return () => {
            s.followers.delete(f);
            if (!s.followers.size && sessions.get(sessionId) === s) { clearTimeout(s.timer); sessions.delete(sessionId); }
        };
    }

    function close() { closed = true; for (const s of sessions.values()) clearTimeout(s.timer); sessions.clear(); }

    return { follow, close, get size() { return sessions.size; } };
}

module.exports = { createCaptionFeed, takes, FRESH_MS };
