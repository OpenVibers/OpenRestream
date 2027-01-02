'use strict';
/**
 * Anything in, step 1 (OPENRE_SOURCES, off by default; the plan is docs/anything-in.md): a stream can take its picture
 * from an address OpenRestream pulls itself, not only from an encoder. Started, a source is an ordinary session of its
 * stream (workers/pull-sessions.js); the streamer going live always wins.
 *
 * Every address is somebody's choice, so it is reached only under openvibe-shared/egress's rule: public addresses only
 * (a literal checked here, a name when it is saved and again by the socket's own lookup, which connects to the address
 * it checked), never a redirect, one connection of its own each time. A login in the address (user:pass@) and its query
 * are sealed with the whole address (the destination-key box) and are never in an answer, a log, an error or ffmpeg's
 * command line: answers carry `url` without them and `has_login`. Kinds today: http_flv. RTSP, SRT, HLS and RTMP come
 * next, each with its own guard; a camera inside a home network is never reached from here (OpenVibe.Link, step 2).
 *
 *   address(kind, raw, { isAllowed }) -> { url, shown, login } | { error }
 *   createSources({ db, box, clock, config })   the store: list, get, row, add, change, remove, want, ran, failed, wanted, urlOf
 *   words(err)   what went wrong at the address, in plain words, never the address itself
 */
const dns = require('dns');
const net = require('net');
const { isPublicAddress, isInternalName, createSafeLookup } = require('openvibe-shared/egress');
const { StoreError, cleanText } = require('./store/definitions');
const { newId } = require('./ids');

const KINDS = Object.freeze(['http_flv']);
const AUTO = Object.freeze(['manual', 'when_nobody_is_live']);
const PROTOCOLS = { http_flv: ['http:', 'https:'] };
const INSIDE = 'That address is not on the public internet. OpenRestream does not reach into a home or company network; a camera there will go through OpenVibe.Link on your own machine.';

const bad = (detail) => new StoreError(400, 'openre.invalid_source', detail);

function address(kind, raw, { isAllowed = isPublicAddress } = {}) {
    const value = String(raw || '').trim();
    if (!value || value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) return { error: 'url is a full address of at most 2048 characters, with no spaces' };
    let u;
    try { u = new URL(value); } catch { return { error: 'url is a full address, like https://example.com/live/stream.flv' }; }
    if (!PROTOCOLS[kind].includes(u.protocol)) return { error: `A ${kind} address starts with ${PROTOCOLS[kind].map((p) => `${p}//`).join(' or ')}` };
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!host || (net.isIP(host) ? !isAllowed(host) : isInternalName(host))) return { error: INSIDE };
    const shown = `${u.protocol}//${u.host}${u.pathname}${u.search ? '?…' : ''}`;
    return { url: u, shown, login: Boolean(u.username || u.password) };
}

/** Words for what the address did, never the address (nor its login): the person reads them on the source. */
function words(err) {
    const c = err && err.code;
    if (c === 'EGRESS_DENIED') return INSIDE;
    if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'The name in the address could not be found.';
    if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(c)) return 'Nothing answered at the address.';
    if (c === 'OPENRE_SOURCE') return err.message; // our own words (workers/pull-sessions.js), never the address
    return 'The address could not be read.';
}

/**
 * The rule every source address is reached under: openvibe-shared/egress's public-only lookup. config.sources.egress
 * ({ lookup, isAllowed }) lets a test reach its local fakes; it is never read from the environment.
 */
function ruleOf(config) {
    const e = (config.sources && config.sources.egress) || {};
    const isAllowed = e.isAllowed || isPublicAddress;
    return { isAllowed, lookup: createSafeLookup({ lookup: e.lookup || dns.lookup, isAllowed }) };
}

function createSources({ db, box, clock = { now: () => Date.now() }, config }) {
    const now = () => clock.now();
    const q = {
        list: db.prepare('SELECT * FROM stream_sources WHERE definition_id = ? ORDER BY created_at, id'),
        get: db.prepare('SELECT * FROM stream_sources WHERE id = ?'),
        count: db.prepare(`SELECT COUNT(*) AS n FROM stream_sources s JOIN stream_definitions d ON d.id = s.definition_id
            WHERE d.owner_subject = ? AND d.state <> 'archived'`),
        add: db.prepare(`INSERT INTO stream_sources (id, definition_id, kind, name, url_enc, url_shown, has_login, auto, wanted, created_at, updated_at)
            VALUES (@id, @stream, @kind, @name, @url_enc, @url_shown, @has_login, @auto, 0, @now, @now)`),
        change: db.prepare(`UPDATE stream_sources SET name = @name, url_enc = @url_enc, url_shown = @url_shown, has_login = @has_login, auto = @auto,
            last_error = @last_error, updated_at = @now WHERE id = @id`),
        remove: db.prepare('DELETE FROM stream_sources WHERE id = ?'),
        want: db.prepare('UPDATE stream_sources SET wanted = ?, last_error = NULL, updated_at = ? WHERE id = ?'),
        others: db.prepare('UPDATE stream_sources SET wanted = 0, updated_at = ? WHERE definition_id = ? AND id <> ? AND wanted = 1'),
        ran: db.prepare('UPDATE stream_sources SET session_id = ?, last_error = NULL, updated_at = ? WHERE id = ?'),
        failed: db.prepare('UPDATE stream_sources SET last_error = ?, updated_at = ? WHERE id = ?'),
        wanted: db.prepare(`SELECT s.* FROM stream_sources s JOIN stream_definitions d ON d.id = s.definition_id
            WHERE d.state = 'active' AND (s.wanted = 1 OR s.auto = 'when_nobody_is_live') ORDER BY s.wanted DESC, s.created_at, s.id`),
    };
    const iso = (ms) => new Date(Number(ms)).toISOString();
    const view = (r) => r && ({
        id: r.id, stream_id: r.definition_id, kind: r.kind, name: r.name, url: r.url_shown, has_login: Boolean(Number(r.has_login)),
        auto: r.auto, started: Boolean(Number(r.wanted)), session_id: r.session_id || null, error: r.last_error || null,
        created_at: iso(r.created_at), updated_at: iso(r.updated_at),
    });

    /** The row's columns after `input`: the address checked (its name looked up too) and sealed. */
    async function fields(input, base = null) {
        const kind = base ? base.kind : input.kind;
        if (!KINDS.includes(kind)) throw bad(`kind is one of ${KINDS.join(', ')} for now`);
        if (base && input.kind !== undefined && input.kind !== kind) throw bad('a source keeps its kind: remove it and add another');
        const f = base ? { name: base.name, url_enc: base.url_enc, url_shown: base.url_shown, has_login: Number(base.has_login), auto: base.auto, last_error: base.last_error }
            : { name: null, auto: 'manual', last_error: null };
        if (input.name !== undefined) f.name = cleanText(input.name, 80, '');
        f.name = f.name || 'Camera';
        if (input.auto !== undefined) {
            if (!AUTO.includes(input.auto)) throw bad(`auto is ${AUTO.join(' or ')}`);
            f.auto = input.auto;
        }
        if (!base || input.url !== undefined) {
            const { isAllowed, lookup } = ruleOf(config);
            const a = address(kind, input.url, { isAllowed });
            if (a.error) throw bad(a.error);
            await new Promise((ok, no) => lookup(a.url.hostname, { all: true }, (err) => (err ? no(bad(words(err))) : ok())));
            Object.assign(f, { url_enc: box.seal(a.url.href), url_shown: a.shown, has_login: a.login ? 1 : 0, last_error: null });
        }
        return f;
    }

    return {
        KINDS,
        view,
        row: async (id) => await q.get.get(id),
        get: async (id) => view(await q.get.get(id)),
        list: async (streamId) => (await q.list.all(streamId)).map(view),
        async add(definition, input) {
            const f = await fields(input || {});
            const id = newId('source', now());
            await db.tx(async () => {
                if (Number((await q.count.get(definition.owner_subject)).n) >= config.sources.max) {
                    throw new StoreError(409, 'openre.too_many_sources', `You have ${config.sources.max} sources already: remove one first.`);
                }
                await q.add.run({ ...f, id, stream: definition.id, kind: input.kind, now: now() });
            });
            return view(await q.get.get(id));
        },
        async change(id, input) {
            const r = await q.get.get(id);
            await q.change.run({ ...(await fields(input || {}, r)), id, now: now() });
            return view(await q.get.get(id));
        },
        remove: async (id) => { await q.remove.run(id); },
        /** Started by hand (one a stream: the others of the stream stop), or stopped. */
        async want(id, yes) {
            await db.tx(async () => {
                const r = await q.get.get(id);
                if (yes && r) await q.others.run(now(), r.definition_id, id);
                await q.want.run(yes ? 1 : 0, now(), id);
            });
            return view(await q.get.get(id));
        },
        ran: async (id, sessionId) => { await q.ran.run(sessionId, now(), id); },
        failed: async (id, why) => { await q.failed.run(String(why).slice(0, 300), now(), id); },
        /** What the ingest workers should run: each source started by hand, then each that runs while nobody is live. */
        wanted: async () => await q.wanted.all(),
        /** The whole address, login and all: only for the puller, never logged. */
        urlOf: (r) => new URL(box.open(r.url_enc)),
    };
}

module.exports = { createSources, address, words, ruleOf, KINDS, AUTO };
