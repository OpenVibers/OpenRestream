'use strict';
/**
 * One encode for each shape (OPENRE_SHAPES, the one system idea 6): the places of one session that get the same picture
 * (shape, fit, crop, size, rate and bitrates: ffmpeg-args shapeOf) share one ffmpeg on this worker. It reads the source
 * once, makes the shape, and hands it on as MPEG-TS at a loopback address no one can guess; each place's own ffmpeg
 * copies that to its platform, so a place that fails or retries never touches the others.
 *
 * The room: at most `room` encodes at once here (OPENRE_SHAPES_ROOM). A place of a shape not yet made while the room is
 * full gets no lease: it waits, says so in words, and is never sent in another shape. A WebRTC place still encodes
 * itself (its source is its own RTP feed) and holds a room of its own, without a process here.
 *
 * createShapeEncodes({ room }) -> { acquire(key, args) -> lease | null, inUse(), close() }; lease { url, release() }.
 */
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PACKET = 188;
const MAX_QUEUED = 8 * 1024 * 1024; // a place this far behind is cut off (its ffmpeg retries) rather than held in memory

/** The words a place in a full room shows, on its output and the stream page. */
function roomFullWords(room) {
    return `Our server makes ${room} ${room === 1 ? 'picture' : 'pictures'} in another shape at once, and all are in use. `
        + 'This place starts as soon as one is free, and is never sent in another shape. '
        + 'Your own machine has no such limit: send this stream from it with OpenVibe.Link.';
}

function createShapeEncodes({ room = 2, ffmpegPath = 'ffmpeg', spawnImpl = spawn, log = console } = {}) {
    const encodes = new Map(); // key → { id, proc, readers, holders }
    let server = null;
    let port = 0;
    let listening = null;
    let closed = false;

    function listen() {
        listening ??= new Promise((resolve, reject) => {
            server = http.createServer((req, res) => {
                const m = req.method === 'GET' && /^\/shape\/([0-9a-f]{32})\.ts$/.exec(req.url || '');
                const e = m && [...encodes.values()].find((x) => x.id === m[1] && x.proc);
                if (!e) { res.writeHead(404); res.end(); return; }
                res.writeHead(200, { 'content-type': 'video/mp2t', 'cache-control': 'no-store' });
                e.readers.add(res);
                res.on('close', () => e.readers.delete(res));
            });
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
        });
        return listening;
    }

    /** The one encoder of a shape: its stdout in whole packets to every place reading it. */
    function run(key, e, args) {
        let proc;
        try { proc = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) {
            log.error(`[restream] shape encode did not start: ${err.message}`);
            return false;
        }
        e.proc = proc;
        let rest = Buffer.alloc(0);
        let said = '';
        proc.stdout.on('data', (chunk) => {
            const all = rest.length ? Buffer.concat([rest, chunk]) : chunk;
            const n = all.length - (all.length % PACKET);
            rest = Buffer.from(all.subarray(n));
            if (!n) return;
            const out = all.subarray(0, n);
            for (const res of e.readers) { if (res.writableLength > MAX_QUEUED) res.destroy(); else res.write(out); }
        });
        proc.stderr.on('data', (d) => { said = (said + d).slice(-600); });
        let done = false;
        const end = (code) => {
            if (done) return;
            done = true;
            if (encodes.get(key) === e) encodes.delete(key);
            e.proc = null;
            // The source ended: the places end too. Anything else cuts them off, so their ffmpeg retries and starts it again.
            for (const res of e.readers) { if (code === 0) res.end(); else res.destroy(); }
            e.readers.clear();
            if (code !== 0 && e.holders.size) log.error(`[restream] shape encode stopped (${code}): ${said.trim().split('\n').pop() || 'no message'}`);
        };
        proc.on('error', () => end(null));
        proc.on('close', (code) => end(code));
        return true;
    }

    function release(key, e, lease) {
        if (!e.holders.delete(lease) || e.holders.size) return;
        if (encodes.get(key) === e) encodes.delete(key);
        if (e.proc) { try { e.proc.kill('SIGTERM'); } catch { /* gone */ } }
    }

    /**
     * A place's share of the encode for `key`, started with `args` when it is the first (no args: a room without a
     * process, for a place that encodes itself). null: the room is full, or the encode could not start.
     */
    async function acquire(key, args = null) {
        if (args) await listen();
        if (closed) return null;
        let e = encodes.get(key);
        if (!e) {
            if (encodes.size >= room) return null;
            e = { id: crypto.randomBytes(16).toString('hex'), proc: null, readers: new Set(), holders: new Set() };
            encodes.set(key, e);
            if (args && !run(key, e, args)) { encodes.delete(key); return null; }
        }
        const lease = { url: e.proc ? `http://127.0.0.1:${port}/shape/${e.id}.ts` : null };
        lease.release = () => release(key, e, lease);
        e.holders.add(lease);
        return lease;
    }

    function close() {
        closed = true;
        for (const e of encodes.values()) { e.holders.clear(); try { e.proc?.kill('SIGTERM'); } catch { /* gone */ } }
        encodes.clear();
        server?.close();
        server?.closeAllConnections?.();
    }

    return { acquire, inUse: () => encodes.size, processes: () => [...encodes.values()].map((e) => e.proc).filter(Boolean), close };
}

module.exports = { createShapeEncodes, roomFullWords };
