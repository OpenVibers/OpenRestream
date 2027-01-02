'use strict';
/**
 * Anything in, RTSP and RTSPS (OPENRE_SOURCES, off by default; workers/pull-sessions.js): ffmpeg never talks to a
 * camera. It reads rtsp://127.0.0.1:<port>/<token>, a relay of ours on loopback, and the relay alone speaks to the
 * camera:
 * - only to the address checked under the egress rule (server/sources.js ruleOf: public, never this server), looked
 *   up once; every later connection goes to those same numbers;
 * - over TCP only: a SETUP asking for UDP is answered 461 here, an answer naming UDP ends the pull;
 * - no 3xx is followed: the pull ends and says so;
 * - RTSPS over TLS, its certificate checked for the name;
 * - the login added by the relay (Basic or Digest, as the camera asks), so ffmpeg's command line, requests and answers
 *   hold neither the address nor the login. Answers are rewritten so every rtsp:// in them names the relay.
 * One connection is taken on the listener (with the token), then it closes. Silent for timeoutMs: it ends. A camera is
 * read only as fast as ffmpeg reads the relay, so one that sends faster than that fills no memory here.
 *
 *   openRtsp(url, { rule, timeoutMs }) -> { url (the loopback one), video, audio (null: no sound), close(), done }
 *     rejects with an OPENRE_SOURCE error in plain words, or the socket's own error (server/sources.js words()).
 */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const METHODS = new Set(['OPTIONS', 'DESCRIBE', 'SETUP', 'PLAY', 'PAUSE', 'GET_PARAMETER', 'SET_PARAMETER', 'TEARDOWN']);
const MAX_HEAD = 16 * 1024;
const MAX_BODY = 64 * 1024;
const STATIC = { 0: 'pcmu', 8: 'pcma', 14: 'mpa', 26: 'jpeg', 32: 'mpv' };
const fail = (message) => Object.assign(new Error(message), { code: 'OPENRE_SOURCE' });
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const head = (m, name) => { const h = m.headers.find(([n]) => n.toLowerCase() === name); return h ? h[1] : null; };

/** RTSP over one TCP stream, in order: each interleaved '$' frame as it came, each message as { first, headers, body }. */
function reader(onFrame, onMessage, onBad) {
    let buf = Buffer.alloc(0);
    return (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        while (buf.length) {
            if (buf[0] === 0x24) {
                if (buf.length < 4 || buf.length < 4 + buf.readUInt16BE(2)) return;
                const end = 4 + buf.readUInt16BE(2);
                onFrame(buf.subarray(0, end));
                buf = buf.subarray(end);
                continue;
            }
            const h = buf.indexOf('\r\n\r\n');
            if (h < 0) return buf.length > MAX_HEAD ? onBad() : undefined;
            const lines = buf.toString('latin1', 0, h).split('\r\n');
            const headers = lines.slice(1).filter((l) => l.includes(':')).map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]);
            const len = Number(head({ headers }, 'content-length') || 0);
            if (!Number.isInteger(len) || len < 0 || len > MAX_BODY) return onBad();
            if (buf.length < h + 4 + len) return;
            const body = buf.toString('latin1', h + 4, h + 4 + len);
            buf = buf.subarray(h + 4 + len);
            onMessage({ first: lines[0], headers, body });
        }
    };
}
const write = (m) => {
    const headers = m.headers.filter(([n]) => n.toLowerCase() !== 'content-length');
    if (m.body) headers.push(['Content-Length', String(Buffer.byteLength(m.body, 'latin1'))]);
    return Buffer.from(`${m.first}\r\n${headers.map(([n, v]) => `${n}: ${v}`).join('\r\n')}\r\n\r\n${m.body}`, 'latin1');
};

/** The first picture and sound of an SDP: 'h264', 'h265', … and 'aac', …, or null (audio) / undefined (video) when there is none. */
function codecsOf(sdp) {
    const out = { video: undefined, audio: null };
    for (const part of String(sdp).split(/\r?\n(?=m=)/)) {
        const m = /^m=(video|audio) \S+ \S+ (\d+)/.exec(part);
        if (!m || (m[1] === 'video' ? out.video !== undefined : out.audio !== null)) continue;
        const map = new RegExp(`^a=rtpmap:${m[2]} ([\\w.-]+)/`, 'mi').exec(part);
        const name = map ? map[1].toLowerCase() : STATIC[m[2]] || 'other';
        out[m[1]] = { 'mpeg4-generic': 'aac', hevc: 'h265' }[name] || name;
    }
    return out;
}

/** The Authorization a challenge asks for (Basic or Digest MD5), or null when the relay cannot answer it. */
function answer(challenges, login, method, uri, nc) {
    const digest = challenges.find((c) => /^digest\s/i.test(c));
    if (!digest) return challenges.some((c) => /^basic\b/i.test(c)) ? `Basic ${Buffer.from(`${login.user}:${login.pass}`).toString('base64')}` : null;
    const p = {};
    for (const [, k, q, v] of digest.slice(7).matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g)) p[k.toLowerCase()] = q !== undefined ? q : v;
    if (p.algorithm && p.algorithm.toUpperCase() !== 'MD5') return null;
    const ha1 = md5(`${login.user}:${p.realm}:${login.pass}`);
    const ha2 = md5(`${method}:${uri}`);
    const qop = p.qop && p.qop.split(',').map((x) => x.trim()).includes('auth') ? 'auth' : null;
    const cnonce = crypto.randomBytes(8).toString('hex');
    const count = nc.toString(16).padStart(8, '0');
    const response = qop ? md5(`${ha1}:${p.nonce}:${count}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
    return `Digest username="${login.user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"`
        + (p.opaque !== undefined ? `, opaque="${p.opaque}"` : '') + (qop ? `, qop=auth, nc=${count}, cnonce="${cnonce}"` : '') + (p.algorithm ? `, algorithm=${p.algorithm}` : '');
}

/**
 * One conversation with the camera: requests go out with the login added as the camera asks, answers come back.
 * `onFrame` takes the interleaved media; `onEnd(err)` is called once.
 */
function camera(target, login, { onFrame, onEnd, timeoutMs }) {
    const sock = target.secure ? tls.connect({ host: target.ip, port: target.port, servername: net.isIP(target.name) ? undefined : target.name, ...target.tls })
        : net.connect({ host: target.ip, port: target.port });
    const waiting = new Map(); // CSeq → { m, done, asked }
    let challenges = null;
    let nc = 0;
    let ended = false;
    let idle = null;
    const end = (err) => { if (ended) return; ended = true; clearTimeout(idle); sock.destroy(); for (const w of waiting.values()) w.done(null, err); waiting.clear(); onEnd(err); };
    const quiet = (why = `Nothing came from the camera for ${Math.round(timeoutMs / 1000)} s.`) => { clearTimeout(idle); idle = setTimeout(() => end(fail(why)), timeoutMs); };
    quiet();
    const send = (w) => {
        const m = { ...w.m, headers: w.m.headers.filter(([n]) => n.toLowerCase() !== 'authorization') };
        if (challenges && login) m.headers.push(['Authorization', answer(challenges, login, m.first.split(' ')[0], m.first.split(' ')[1], ++nc)]);
        sock.write(write(m));
    };
    sock.on('error', end);
    sock.on('close', () => end(fail('The camera closed the connection.')));
    sock.on('data', reader((f) => { quiet(); onFrame(f); }, (m) => {
        quiet();
        const w = waiting.get(head(m, 'cseq'));
        if (!/^RTSP\/1\.0 \d{3}/.test(m.first) || !w) return; // a request of the camera's own (a keepalive): nobody asked
        const status = Number(m.first.slice(9, 12));
        if (status >= 300 && status < 400) return end(fail('The camera answered with a move to another address, and OpenRestream does not follow it.'));
        if (status === 401) {
            const asks = m.headers.filter(([n]) => n.toLowerCase() === 'www-authenticate').map(([, v]) => v);
            if (!login) return end(fail('The camera asks for a login: add it to the address (user:password@).'));
            if (w.asked || !answer(asks, login, 'DESCRIBE', '/', 1)) return end(fail('The camera did not take the login.'));
            challenges = asks;
            nc = 0;
            w.asked = true;
            return send(w);
        }
        const transport = head(m, 'transport');
        if (transport && !/interleaved=/i.test(transport)) return end(fail('The camera wants to send over UDP; OpenRestream takes RTSP over TCP only.'));
        waiting.delete(head(m, 'cseq'));
        w.done(m);
    }, () => end(fail('The camera does not speak RTSP.'))));
    return {
        ask: (m) => new Promise((done) => {
            if (ended) return done(null);
            const w = { m, asked: false, done: (r) => done(r || null) };
            waiting.set(head(m, 'cseq'), w);
            send(w);
        }),
        media: (f) => { if (!ended) sock.write(f); },
        // ffmpeg is behind: nothing more is read from the camera until it has caught up, for timeoutMs at most.
        pause: () => { if (!ended) { sock.pause(); quiet('The camera sends more than can be taken in here.'); } },
        resume: () => { if (!ended && sock.isPaused()) { quiet(); sock.resume(); } },
        end,
    };
}

async function openRtsp(url, { rule, timeoutMs }) {
    const name = url.hostname.replace(/^\[|\]$/g, '');
    const denied = net.isIP(name) ? rule.refusal(name) : null;
    if (denied) throw denied;
    const ip = net.isIP(name) ? name : await new Promise((ok, no) => rule.lookup(name, {}, (err, a) => (err ? no(err) : ok(a))));
    const secure = url.protocol === 'rtsps:';
    const target = { ip, name, secure, port: Number(url.port) || (secure ? 322 : 554), tls: rule.tls };
    const login = url.username || url.password ? { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } : null;
    const origin = `${url.protocol}//${url.host}`;
    const real = `${origin}${url.pathname}${url.search}`;
    const token = crypto.randomBytes(12).toString('hex');
    const server = net.createServer();
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const mine = `rtsp://127.0.0.1:${server.address().port}/${token}`;
    // Ours → the camera's (the address itself, or its host with a path the camera named); the camera's → ours.
    const out = (u) => (u.startsWith(`${mine}/@/`) ? origin + u.slice(mine.length + 2) : u.startsWith(mine) ? real + u.slice(mine.length) : null);
    const back = (s) => s.replace(/rtsps?:\/\/[^\s;,"]+/gi, (u) => (u.startsWith(real) ? mine + u.slice(real.length) : `${mine}/@${u.replace(/^rtsps?:\/\/[^\s/;,"]+/i, '')}`));
    let closing = null;
    let closed = false;
    const close = () => { closed = true; server.close(); if (closing) closing(); };

    // First the relay asks the camera what it sends (and whether the login works), within timeoutMs, wall clock.
    let codecs;
    let timer;
    let c = null;
    try {
        codecs = await Promise.race([new Promise((ok, no) => {
            // Its own idle limit comes after the wall clock's, so a silent camera is said the one way.
            c = camera(target, login, { onFrame: () => {}, onEnd: (err) => no(err || fail('The camera closed the connection.')), timeoutMs: timeoutMs + 1000 });
            c.ask({ first: `DESCRIBE ${real} RTSP/1.0`, headers: [['CSeq', '1'], ['Accept', 'application/sdp']], body: '' }).then((m) => {
                if (m && m.first.slice(9, 12) !== '200') no(fail(`The camera answered RTSP ${m.first.slice(9, 12)}.`));
                if (m) ok(codecsOf(m.body));
                c.end(null);
            });
        }), new Promise((ok, no) => { timer = setTimeout(() => no(fail(`No answer came from the camera within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs); })]);
    } catch (err) { server.close(); throw err; } finally { clearTimeout(timer); if (c) c.end(null); }
    if (codecs.video === undefined) { server.close(); throw fail('The camera sends no picture.'); }

    // Then ffmpeg's one connection, relayed request by request.
    const done = new Promise((resolve) => {
        server.on('connection', (ff) => {
            let cam = null;
            const stop = (err) => { ff.destroy(); if (!cam) return; cam.end(null); resolve(err || null); };
            ff.setTimeout(timeoutMs, () => { if (!cam) ff.destroy(); });
            ff.on('error', () => stop(null));
            ff.on('close', () => stop(null));
            ff.on('drain', () => { if (cam) cam.resume(); });
            ff.on('data', reader((f) => cam && cam.media(f), async (m) => {
                const [method, u, v] = m.first.split(' ');
                const cseq = head(m, 'cseq');
                const no = (code, why) => ff.write(write({ first: `RTSP/1.0 ${code} ${why}`, headers: [['CSeq', cseq || '0']], body: '' }));
                const to = out(u || '');
                if (!cam) {
                    // Only a client that names the token is taken; the first one taken is the only one.
                    if (to === null || (method !== 'OPTIONS' && method !== 'DESCRIBE') || closed) return ff.destroy();
                    server.close();
                    closing = () => stop(null);
                    cam = camera(target, login, { onFrame: (f) => { if (!ff.write(f)) cam.pause(); }, onEnd: (err) => stop(err), timeoutMs });
                }
                if (to === null || v !== 'RTSP/1.0') return no(400, 'Bad Request');
                if (!METHODS.has(method)) return no(405, 'Method Not Allowed');
                if (method === 'SETUP' && !/RTP\/AVP\/TCP[^,]*interleaved=/i.test(head(m, 'transport') || '')) return no(461, 'Unsupported Transport');
                const r = await cam.ask({ ...m, first: `${method} ${to} RTSP/1.0` });
                if (!r) return;
                const h = r.headers.map(([n, val]) => [n, back(val)]);
                ff.write(write({ first: r.first, headers: h, body: back(r.body) }));
            }, () => stop(null)));
        });
    });
    return { url: mine, video: codecs.video, audio: codecs.audio, close, done };
}

module.exports = { openRtsp, codecsOf, answer, reader };
