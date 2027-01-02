'use strict';
/**
 * Anything in, step 1 (OPENRE_SOURCES, off by default; the plan is docs/anything-in.md): a stream can take its picture
 * from an address OpenRestream pulls itself, not only from an encoder. Started, a source is an ordinary session of its
 * stream (workers/pull-sessions.js); the streamer going live always wins.
 *
 * Every address is somebody's choice, so it is reached only under openvibe-shared/egress's rule: public addresses only
 * (a literal checked here, a name when it is saved and again by the socket's own lookup, which connects to the address
 * it checked), never a redirect (HLS alone follows at most 3, each checked again), one connection of its own each time. A login in the address (user:pass@) and its query
 * are sealed with the whole address (the destination-key box) and are never in an answer, a log, an error or ffmpeg's
 * command line: answers carry `url` without them and `has_login`. Kinds today: http_flv, hls (workers/hls-pull.js: every
 * address a playlist names is checked under the same rule), rtsp (rtsp:// and rtsps://, workers/rtsp-relay.js), srt
 * (caller) and rtmp (rtmp:// and rtmps://, workers/pull-relay.js). A camera inside a home network is never reached from
 * here (OpenVibe.Link, step 2).
 *
 *   address(kind, raw, { isAllowed, isOwn }) -> { url, shown, login } | { error }
 *   createSources({ db, box, clock, config })   the store: list, get, row, add, change, remove, want, ran, failed, wanted, urlOf
 *   words(err)   what went wrong at the address, in plain words, never the address itself
 *   ruleOf(config) -> { isAllowed, isOwn, lookup, refusal, tls }   the egress rule, never this server's own addresses
 */
const dns = require('dns');
const net = require('net');
const os = require('os');
const { isPublicAddress, isInternalName, createSafeLookup, embeddedV4, expandV6 } = require('openvibe-shared/egress');
const { StoreError, cleanText } = require('./store/definitions');
const { newId } = require('./ids');

const KINDS = Object.freeze(['http_flv', 'hls', 'rtsp', 'srt', 'rtmp']);
const AUTO = Object.freeze(['manual', 'when_nobody_is_live']);
const PROTOCOLS = { http_flv: ['http:', 'https:'], hls: ['http:', 'https:'], rtsp: ['rtsp:', 'rtsps:'], srt: ['srt:'], rtmp: ['rtmp:', 'rtmps:'] };
const NAMES = { http_flv: 'An HTTP-FLV', hls: 'An HLS', rtsp: 'A camera\'s (RTSP)', srt: 'An SRT', rtmp: 'An RTMP' };
const SRT_KEYS = ['streamid', 'passphrase', 'pbkeylen', 'mode'];
const CONTROL = /[\u0000-\u001f\u007f]/;
const INSIDE = 'That address is not on the public internet. OpenRestream does not reach into a home or company network; a camera there will go through OpenVibe.Link on your own machine.';
const OWN = 'That address is this OpenRestream server itself. A source has to come from somewhere else.';

const bad = (detail) => new StoreError(400, 'openre.invalid_source', detail);

function address(kind, raw, { isAllowed = isPublicAddress, isOwn = () => false } = {}) {
    const value = String(raw || '').trim();
    if (!value || value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) return { error: 'url is a full address of at most 2048 characters, with no spaces' };
    let u;
    try { u = new URL(value); } catch { return { error: 'url is a full address, like https://example.com/live/stream.flv' }; }
    if (!PROTOCOLS[kind].includes(u.protocol)) return { error: `${NAMES[kind]} address starts with ${PROTOCOLS[kind].map((p) => `${p}//`).join(' or ')}` };
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isOwn(host)) return { error: OWN };
    if (!host || (net.isIP(host) ? !isAllowed(host) : isInternalName(host))) return { error: INSIDE };
    // The relay writes the login into RTSP's own headers: nothing in it may end a header or a quoted value.
    if (kind === 'rtsp' && /[\u0000-\u001f\u007f"\\]/.test(safeDecode(u.username) + safeDecode(u.password))) return { error: 'The login may not hold quotes, backslashes or control characters' };
    const more = kind === 'srt' ? srtError(u) : kind === 'rtmp' ? rtmpError(u) : null;
    if (more) return { error: more };
    const secret = kind === 'srt' ? u.searchParams.has('passphrase') || u.searchParams.has('streamid') : kind === 'rtmp' || Boolean(u.username || u.password);
    return { url: u, shown: shownOf(kind, u), login: secret };
}

/** SRT as a caller: a port, and of the query only streamid, passphrase (10 to 79 characters, as SRT asks) and pbkeylen. */
function srtError(u) {
    if (!u.port) return 'An SRT address names its port, like srt://example.com:9000';
    if (u.username || u.password || u.pathname.replace(/^\/$/, '')) return 'An SRT address is srt://server:port, with streamid or passphrase after a ?';
    const q = u.searchParams;
    const other = [...q.keys()].find((k) => !SRT_KEYS.includes(k));
    if (other) return `An SRT address takes only ${SRT_KEYS.slice(0, 3).join(', ')} after the ?`;
    if (q.has('mode') && q.get('mode') !== 'caller') return 'OpenRestream calls the SRT server: it has to be a listener (mode=caller here)';
    const pass = q.get('passphrase');
    if (pass !== null && (pass.length < 10 || pass.length > 79)) return 'An SRT passphrase has 10 to 79 characters';
    if (q.has('pbkeylen') && !['16', '24', '32'].includes(q.get('pbkeylen'))) return 'pbkeylen is 16, 24 or 32';
    if (CONTROL.test((q.get('streamid') || '') + (pass || '')) || (q.get('streamid') || '').length > 512) return 'The streamid or passphrase holds characters that cannot be sent';
    return null;
}

/** RTMP pull: rtmp://server/app/stream (the stream name is the key), never a login. */
function rtmpError(u) {
    if (u.username || u.password) return 'An RTMP address has no login: the key is the stream name, rtmp://server/app/key';
    if (!/^\/[^/]+\/./.test(u.pathname)) return 'An RTMP address names its app and stream, like rtmp://example.com/live/key';
    return null;
}

/** What a person sees of an address: never a login, a query or (RTMP) the stream name, which is its key. */
function shownOf(kind, u) {
    if (kind === 'rtmp') return `${u.protocol}//${u.host}/${u.pathname.split('/')[1]}/…`;
    return `${u.protocol}//${u.host}${kind === 'srt' ? '' : u.pathname}${u.search ? '?…' : ''}`;
}

function safeDecode(s) { try { return decodeURIComponent(s); } catch { return '\u0000'; } }

/** Words for what the address did, never the address (nor its login): the person reads them on the source. */
function words(err) {
    const c = err && err.code;
    if (c === 'EGRESS_DENIED') return INSIDE;
    if (c === 'OPENRE_OWN') return OWN;
    if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'The name in the address could not be found.';
    if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(c)) return 'Nothing answered at the address.';
    if (c === 'OPENRE_SOURCE') return err.message; // our own words (workers/pull-sessions.js), never the address
    return 'The address could not be read.';
}

/** One spelling for an address, so ::ffff:1.2.3.4 and 1.2.3.4 (or two ways of writing an IPv6) are the same. */
function sameForm(ip) {
    const s = String(ip || '').split('%')[0].toLowerCase();
    if (net.isIPv4(s)) return s;
    const v4 = embeddedV4(s);
    if (v4) return v4;
    const w = expandV6(s);
    return w ? w.map((x) => x.toString(16)).join(':') : s;
}

/** This server's own addresses: every address of every interface now, and the public one the config names. */
function ownAddresses(config) {
    const own = new Set();
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) own.add(sameForm(a.address));
    const w = config.webrtc || {};
    for (const h of [w.media && w.media.announcedIp, w.publicHost, config.rtmp && config.rtmp.publicHost, config.jsmpeg && config.jsmpeg.publicHost]) {
        if (h && net.isIP(h)) own.add(sameForm(h));
    }
    return own;
}

/**
 * The rule every source address is reached under: openvibe-shared/egress's public-only lookup, and never this server
 * itself (its ports from the inside, or a stream pulled into itself), by numbers or by any answer of a name.
 * config.sources.egress ({ lookup, isAllowed, tls }) lets a test reach its local fakes; it is never read from the
 * environment, and it cannot let a source reach this server's own addresses.
 */
function ruleOf(config) {
    const e = (config.sources && config.sources.egress) || {};
    const own = ownAddresses(config);
    const isOwn = (ip) => own.has(sameForm(ip));
    const base = e.isAllowed || isPublicAddress;
    const isAllowed = (ip) => !isOwn(ip) && base(ip);
    const safe = createSafeLookup({ lookup: e.lookup || dns.lookup, isAllowed: base });
    // Every answer is checked (all: true), then the one asked for is given: the socket connects to a checked address.
    const lookup = (host, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        const o = typeof opts === 'number' ? { family: opts } : { ...(opts || {}) };
        safe(host, { ...o, all: true }, (err, list) => {
            if (err) return cb(err);
            if (list.some((a) => isOwn(a.address))) return cb(Object.assign(new Error('own address'), { code: 'OPENRE_OWN' }));
            return o.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
        });
    };
    /** null when `host` (numbers) may be reached, else the error to say. */
    const refusal = (host) => (isOwn(host) ? Object.assign(new Error('own address'), { code: 'OPENRE_OWN' })
        : !base(host) ? Object.assign(new Error('not public'), { code: 'EGRESS_DENIED' }) : null);
    return { isAllowed, isOwn, lookup, refusal, tls: e.tls || {} };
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
            const { isAllowed, isOwn, lookup } = ruleOf(config);
            const a = address(kind, input.url, { isAllowed, isOwn });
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
