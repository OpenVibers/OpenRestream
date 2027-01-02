'use strict';
/**
 * Captions from the session (docs/captions.md): the lines OpenVibe.Live sends for a live session, kept one minute in
 * session_captions (migration 0037) for the restream worker, which puts them on the places that take captions.
 *
 *   const lines = createCaptionLines({ db, clock })
 *   await lines.take(sessionId, [{ at, text, lang }, …]) -> { kept, already, left_out: [{ index, why }] }
 *   await lines.after(sessionId, id = 0, { lang }) -> [{ id, at, lang, text }]   newer than `id`, in the order they came
 *   await lines.prune() -> how many were deleted                                   lines kept longer than a minute
 *
 * A line is { at: ms or an ISO time (when it was said), text, lang: a BCP 47 tag such as "en" or "pt-BR" }. One that
 * cannot be read, is empty, older than a minute, more than 10 s ahead, or one too many for the session's minute is left
 * out with its reason; the others are kept. The same line sent again (session, language and time) is kept once, so a
 * request sent twice changes nothing. The words are never logged; they are deleted a minute after they came.
 */
const KEEP_MS = 60000;
const AHEAD_MS = 10000;
const MAX_TEXT = 500;
const MAX_LINES = 50;
const PER_MINUTE = 600;

/** The language tag in its usual form ("pt-br" → "pt-BR"), or null. */
function langOf(raw) {
    if (typeof raw !== 'string' || raw.length > 20 || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(raw)) return null;
    try { return Intl.getCanonicalLocales(raw)[0]; } catch { return null; }
}

/** When the line was said, in ms, or null. */
function timeOf(raw) {
    const ms = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

/** The words on one line: no control characters, spaces folded. */
const textOf = (raw) => (typeof raw === 'string' ? raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim() : '');

/** One line checked against the time now: { line } or { why }. */
function check(raw, now) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { why: 'not_a_line' };
    const at = timeOf(raw.at);
    const lang = langOf(raw.lang);
    const text = textOf(raw.text);
    if (at === null) return { why: 'bad_time' };
    if (!lang) return { why: 'bad_lang' };
    if (!text) return { why: 'empty' };
    if ([...text].length > MAX_TEXT) return { why: 'too_long' };
    if (at < now - KEEP_MS) return { why: 'too_late' };
    if (at > now + AHEAD_MS) return { why: 'ahead' };
    return { line: { at, lang, text } };
}

function createCaptionLines({ db, clock = { now: () => Date.now() } }) {
    const q = {
        prune: db.prepare('DELETE FROM session_captions WHERE kept_at < ?'),
        count: db.prepare('SELECT count(*)::int AS n FROM session_captions WHERE session_id = ? AND kept_at >= ?'),
        put: db.prepare(`INSERT INTO session_captions (session_id, lang, at, text, kept_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (session_id, lang, at) DO NOTHING RETURNING id`),
        after: db.prepare(`SELECT id, at, lang, text FROM session_captions
            WHERE session_id = ? AND id > ? AND kept_at >= ? AND (? = '' OR lang = ?) ORDER BY id LIMIT 200`),
    };
    const prune = async () => (await q.prune.run(clock.now() - KEEP_MS)).changes;

    async function take(sessionId, lines) {
        const now = clock.now();
        await prune();
        let room = PER_MINUTE - Number((await q.count.get(sessionId, now - KEEP_MS)).n);
        const out = { kept: 0, already: 0, left_out: [] };
        for (const [index, raw] of lines.entries()) {
            const { line, why } = check(raw, now);
            if (!line) { out.left_out.push({ index, why }); continue; }
            if (room <= 0) { out.left_out.push({ index, why: 'too_many' }); continue; }
            if (await q.put.get(sessionId, line.lang, line.at, line.text, now)) { out.kept++; room--; } else out.already++;
        }
        return out;
    }

    async function after(sessionId, id = 0, { lang = '' } = {}) {
        const rows = await q.after.all(sessionId, Number(id) || 0, clock.now() - KEEP_MS, lang || '', lang || '');
        return rows.map((r) => ({ id: Number(r.id), at: Number(r.at), lang: r.lang, text: r.text }));
    }

    return { take, after, prune };
}

module.exports = { createCaptionLines, check, langOf, KEEP_MS, AHEAD_MS, MAX_TEXT, MAX_LINES, PER_MINUTE };
