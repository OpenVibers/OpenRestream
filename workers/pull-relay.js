'use strict';
/**
 * Anything in, SRT (caller) and RTMP(S) pull (OPENRE_SOURCES, off by default; workers/pull-sessions.js). As for RTSP
 * (workers/rtsp-relay.js), ffmpeg never reaches the address somebody typed: it talks to a relay of ours on 127.0.0.1,
 * and the relay alone reaches the address checked under the egress rule (server/sources.js ruleOf: public, never this
 * server), looked up once, every packet to those same numbers:
 * - RTMP and RTMPS: one TCP connection, taken once from 127.0.0.1, relayed to the server (TLS for RTMPS, the
 *   certificate checked for the name). ffmpeg's RTMP follows no redirect, and -protocol_whitelist keeps it to rtmp
 *   over tcp, so the relay's is the only address it opens.
 * - SRT: UDP datagrams between ffmpeg (the first 127.0.0.1 port that speaks) and the server. SRT carries its own
 *   encryption, so the relay adds nothing secret and keeps no queue: SRT's flow window (ffmpeg acknowledges what it
 *   has room for) holds the server back, and a datagram that finds the loopback queue full is dropped, as a network
 *   would.
 * The key (RTMP's stream name) and the passphrase and streamid (SRT) are never on a command line: a reader ffmpeg gets
 * them in an ffconcat list on its stdin (`option` lines), remuxes the picture and sound as they are (-c copy) to
 * MPEG-TS on its stdout, and the relay pauses the server whenever that ffmpeg is behind, so a server that sends faster
 * fills no memory here. The TS's own table says the codecs; its first picture must come within timeoutMs.
 *
 *   openRelayed(kind, url, { rule, timeoutMs, spawnImpl }) -> { video, audio (null: no sound), first, out, close(), done }
 *   listOf(kind, url, port) -> { list (the ffconcat text), protocols }
 *   tsReader(onTable) -> (chunk) => void   the codecs of an MPEG-TS, once its first picture starts
 */
const net = require('net');
const tls = require('tls');
const dgram = require('dgram');
const { spawn } = require('child_process');

const fail = (message) => Object.assign(new Error(message), { code: 'OPENRE_SOURCE' });
const FIRST_MAX = 8 * 1024 * 1024;
const UDP_QUEUE = 256; // datagrams waiting for the loopback at most
// MPEG-TS stream types (ISO 13818-1 and its amendments) as the pull names them; any other is 'other'.
const TYPES = { 0x1b: ['video', 'h264'], 0x24: ['video', 'h265'], 0x01: ['video', 'other'], 0x02: ['video', 'other'], 0x10: ['video', 'other'],
    0x0f: ['audio', 'aac'], 0x03: ['audio', 'other'], 0x04: ['audio', 'other'], 0x11: ['audio', 'other'], 0x81: ['audio', 'other'] };

/** ffconcat's own quoting: one token in '…', a ' in it as '\''. */
const token = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

/** What the reader ffmpeg opens (the relay, by numbers) and the options it opens it with, as an ffconcat list. */
function listOf(kind, url, port) {
    const opts = [];
    let file;
    if (kind === 'rtmp') {
        const [, app, ...rest] = url.pathname.split('/');
        file = `rtmp://127.0.0.1:${port}`;
        opts.push(['rtmp_app', app], ['rtmp_playpath', rest.join('/') + url.search], ['rtmp_tcurl', `${url.protocol}//${url.host}/${app}`], ['rtmp_live', 'live']);
    } else {
        file = `srt://127.0.0.1:${port}`;
        const q = url.searchParams;
        for (const k of ['passphrase', 'pbkeylen', 'streamid']) if (q.has(k)) opts.push([k, q.get(k)]);
    }
    // A stream without sound is known for one in 2 s, not ffmpeg's usual 5.
    opts.push(['analyzeduration', '2000000']);
    const list = ['ffconcat version 1.0', `file ${token(file)}`, ...opts.map(([k, v]) => `option ${k} ${token(v)}`)].join('\n') + '\n';
    return { list, protocols: kind === 'rtmp' ? 'pipe,rtmp,tcp' : 'pipe,srt' };
}

/** The first table of an MPEG-TS, once the first packet of its picture comes: onTable({ video, audio }). */
function tsReader(onTable) {
    let rest = Buffer.alloc(0);
    let pmt = null;
    let streams = null;
    let said = false;
    return (chunk) => {
        let b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        let i = 0;
        for (; !said && i + 188 <= b.length; i += 188) {
            if (b[i] !== 0x47) { const next = b.indexOf(0x47, i + 1); if (next < 0) { i = b.length; break; } i = next - 188; continue; }
            const start = b[i + 1] & 0x40;
            const pid = ((b[i + 1] & 0x1f) << 8) | b[i + 2];
            const afc = (b[i + 3] >> 4) & 3;
            if (!(afc & 1)) continue;
            const at = i + 4 + (afc & 2 ? 1 + b[i + 4] : 0);
            if (streams && start && streams.video && pid === streams.video.pid) { said = true; onTable({ video: streams.video.codec, audio: streams.audio ? streams.audio.codec : null }); break; }
            if (!start || (pid !== 0 && pid !== pmt) || at >= i + 188) continue;
            const s = at + 1 + b[at]; // after the pointer field
            const end = Math.min(i + 188, s + 3 + (((b[s + 1] & 0x0f) << 8) | b[s + 2]) - 4);
            if (pid === 0 && b[s] === 0) {
                for (let p = s + 8; p + 4 <= end; p += 4) if ((b[p] << 8 | b[p + 1]) !== 0) { pmt = ((b[p + 2] & 0x1f) << 8) | b[p + 3]; break; }
            } else if (pid === pmt && b[s] === 2 && !streams) {
                streams = {};
                for (let p = s + 12 + (((b[s + 10] & 0x0f) << 8) | b[s + 11]); p + 5 <= end; p += 5 + (((b[p + 3] & 0x0f) << 8) | b[p + 4])) {
                    const [what, codec] = TYPES[b[p]] || [null, null];
                    if (what && !streams[what]) streams[what] = { pid: ((b[p + 1] & 0x1f) << 8) | b[p + 2], codec };
                }
                if (!streams.video) { said = true; onTable({ video: null, audio: null }); break; }
            }
        }
        rest = said ? Buffer.alloc(0) : b.subarray(i);
    };
}

/** The server's numbers: an address is checked here, a name looked up once under the rule. */
async function targetOf(url, rule) {
    const name = url.hostname.replace(/^\[|\]$/g, '');
    const denied = net.isIP(name) ? rule.refusal(name) : null;
    if (denied) throw denied;
    const ip = net.isIP(name) ? name : await new Promise((ok, no) => rule.lookup(name, {}, (err, a) => (err ? no(err) : ok(a))));
    return { ip, name };
}

/** RTMP(S): ffmpeg's one connection from 127.0.0.1, relayed to the server; the server waits while ffmpeg is behind. */
function tcpRelay(target, { secure, port, tlsOpts, timeoutMs, onEnd }) {
    const server = net.createServer();
    let up = null;
    let ff = null;
    let ended = false;
    let idle = null;
    const end = (err) => {
        if (ended) return;
        ended = true;
        clearTimeout(idle);
        server.close();
        if (ff) ff.destroy();
        if (up) up.destroy();
        onEnd(err || null);
    };
    const quiet = () => { clearTimeout(idle); idle = setTimeout(() => end(fail(`Nothing came from the server for ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs); };
    server.on('connection', (sock) => {
        if (ff || ended || sock.remoteAddress !== '127.0.0.1') return void sock.destroy();
        ff = sock;
        server.close();
        quiet();
        up = secure ? tls.connect({ host: target.ip, port, servername: net.isIP(target.name) ? undefined : target.name, ...tlsOpts }) : net.connect({ host: target.ip, port });
        up.on('error', end);
        up.on('close', () => end(fail('The server closed the connection.')));
        up.on('data', (d) => { quiet(); if (!ff.write(d)) up.pause(); });
        ff.on('drain', () => up.resume());
        ff.on('data', (d) => up.write(d));
        ff.on('error', () => end(null));
        ff.on('close', () => end(null));
    });
    return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ port: server.address().port, close: () => end(null) })));
}

/** SRT: datagrams between the first 127.0.0.1 port that speaks (ffmpeg) and the server, nothing kept. */
function udpRelay(target, { port, timeoutMs, onEnd }) {
    const local = dgram.createSocket('udp4');
    const remote = dgram.createSocket(net.isIPv6(target.ip) ? 'udp6' : 'udp4');
    let peer = null;
    let ended = false;
    let idle = null;
    const end = (err) => {
        if (ended) return;
        ended = true;
        clearTimeout(idle);
        local.close();
        remote.close();
        onEnd(err || null);
    };
    const quiet = () => { clearTimeout(idle); idle = setTimeout(() => end(fail(`Nothing came from the server for ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs); };
    local.on('error', end);
    remote.on('error', end);
    local.on('message', (m, from) => {
        if (from.address !== '127.0.0.1' || (peer !== null && from.port !== peer)) return;
        if (peer === null) { peer = from.port; quiet(); }
        remote.send(m, port, target.ip);
    });
    remote.on('message', (m, from) => {
        if (from.address !== target.ip || from.port !== port || peer === null) return;
        quiet();
        if (local.getSendQueueCount() < UDP_QUEUE) local.send(m, peer, '127.0.0.1');
    });
    return new Promise((ok, no) => {
        remote.bind(0, () => local.bind(0, '127.0.0.1', () => ok({ port: local.address().port, close: () => end(null) })));
        remote.once('error', no);
    });
}

async function openRelayed(kind, url, { rule, timeoutMs, spawnImpl = spawn }) {
    const target = await targetOf(url, rule);
    const secure = url.protocol === 'rtmps:';
    const port = Number(url.port) || (secure ? 443 : 1935);
    let resolveDone;
    const done = new Promise((ok) => { resolveDone = ok; });
    const relay = kind === 'srt' ? await udpRelay(target, { port, timeoutMs, onEnd: (err) => resolveDone(err) })
        : await tcpRelay(target, { secure, port, tlsOpts: rule.tls, timeoutMs, onEnd: (err) => resolveDone(err) });
    const { list, protocols } = listOf(kind, url, relay.port);
    // stderr is never read: a server's own error text can name the key.
    const proc = spawnImpl('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', protocols, '-f', 'concat', '-safe', '0', '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-f', 'mpegts', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const close = () => { relay.close(); proc.kill('SIGKILL'); };
    proc.on('error', () => relay.close());
    proc.on('close', () => relay.close());
    proc.stdin.on('error', () => {});
    proc.stdin.end(list);
    const first = [];
    let size = 0;
    let timer;
    try {
        const codecs = await new Promise((ok, no) => {
            timer = setTimeout(() => no(fail(`No picture came from the server within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
            done.then((err) => no(err || fail('The server closed the connection.')));
            proc.on('close', () => no(fail('The server did not send a stream that can be read.')));
            const read = tsReader((t) => (t.video ? ok(t) : no(fail('The server sends no picture.'))));
            const onData = (c) => {
                first.push(c);
                size += c.length;
                read(c);
                if (size > FIRST_MAX) no(fail('No picture came in the first 8 MB.'));
            };
            proc.stdout.on('data', onData);
            proc.stdout.once('end', () => no(fail('The server stopped before it sent a picture.')));
        }).finally(() => { clearTimeout(timer); proc.stdout.removeAllListeners('data'); proc.stdout.pause(); });
        return { video: codecs.video, audio: codecs.audio, first, out: proc.stdout, close, done };
    } catch (err) { close(); throw err; }
}

module.exports = { openRelayed, listOf, tsReader, udpRelay, tcpRelay };
