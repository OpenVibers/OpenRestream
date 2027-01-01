#!/usr/bin/env node
'use strict';
/**
 * Looks once whether each catalogue server answers: not in CI and not a monitor (that is step D). Run it from the
 * server, by hand, when the catalogue changes:
 *
 *   node scripts/check-ingest.js                     # every server in server/catalogue/
 *   node scripts/check-ingest.js twitch kick         # only these ids
 *   node scripts/check-ingest.js rtmp://host/app     # one address
 *   node scripts/check-ingest.js --gap 3000          # wait between servers, in ms (default 2000)
 *
 * One server at a time, with a gap between them, and one hello each: rtmp:// opens TCP and sends the RTMP C0+C1
 * hello (it answers when S0 comes back), rtmps:// does a TLS handshake with the server's name, srt:// sends one SRT
 * induction handshake over UDP. An address that resolves to a private range is not contacted. It sends no key.
 * Prints one line a server and exits 1 when one did not answer.
 */
const dgram = require('dgram');
const dns = require('dns').promises;
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { isPrivateAddress } = require('../server/destination-url');
const { CATALOGUE } = require('../server/catalogue');

const PORTS = { 'rtmp:': 1935, 'rtmps:': 443, 'srt:': 9000 };

function rtmpHello() {
    return Buffer.concat([Buffer.from([3]), Buffer.alloc(8), crypto.randomBytes(1528)]);
}

function streamHello(url, address, timeoutMs) {
    return new Promise((resolve) => {
        const port = Number(url.port) || PORTS[url.protocol];
        const secure = url.protocol === 'rtmps:';
        const done = (ok, why) => { clearTimeout(timer); sock.destroy(); resolve({ ok, why }); };
        const sock = secure
            ? tls.connect({ host: address, port, servername: url.hostname, timeout: timeoutMs })
            : net.connect({ host: address, port });
        const timer = setTimeout(() => done(false, 'no answer'), timeoutMs);
        sock.once(secure ? 'secureConnect' : 'connect', () => sock.write(rtmpHello()));
        sock.once('data', (b) => done(b[0] === 3, b[0] === 3 ? (secure ? 'TLS + RTMP hello' : 'RTMP hello') : `unexpected byte ${b[0]}`));
        sock.once('error', (err) => done(false, err.code || err.message));
    });
}

function srtHello(url, address, timeoutMs) {
    return new Promise((resolve) => {
        const s = dgram.createSocket(net.isIPv6(address) ? 'udp6' : 'udp4');
        const done = (ok, why) => { clearTimeout(timer); s.close(); resolve({ ok, why }); };
        const timer = setTimeout(() => done(false, 'no answer'), timeoutMs);
        const p = Buffer.alloc(64);
        p.writeUInt32BE(0x80000000, 0);          // control packet, type 0: handshake
        p.writeUInt32BE(4, 16);                  // version 4 (induction)
        p.writeUInt16BE(2, 22);                  // extension field: 2
        p.writeUInt32BE(crypto.randomInt(2 ** 31), 24);
        p.writeUInt32BE(1500, 28);
        p.writeUInt32BE(8192, 32);
        p.writeInt32BE(1, 36);                   // induction
        p.writeUInt32BE(crypto.randomInt(2 ** 31), 40);
        s.on('message', (m) => done(m.length >= 64 && (m.readUInt32BE(0) >>> 16) === 0x8000, 'SRT induction'));
        s.on('error', (err) => done(false, err.code || err.message));
        s.send(p, Number(url.port) || PORTS['srt:'], address);
    });
}

async function check(raw, timeoutMs) {
    let url;
    try { url = new URL(raw); } catch { return { ok: false, why: 'not a URL' }; }
    if (!PORTS[url.protocol]) return { ok: false, why: `cannot check ${url.protocol}` };
    let address;
    try { ({ address } = await dns.lookup(url.hostname)); } catch (err) { return { ok: false, why: `no DNS (${err.code})` }; }
    if (isPrivateAddress(address)) return { ok: false, why: `private address ${address}` };
    return url.protocol === 'srt:' ? srtHello(url, address, timeoutMs) : streamHello(url, address, timeoutMs);
}

async function main(argv) {
    let gap = 2000;
    const timeoutMs = 8000;
    const words = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--gap') gap = Number(argv[++i]);
        else words.push(argv[i]);
    }
    const urls = words.filter((w) => w.includes('://')).map((url) => ({ id: '-', region: '-', url }));
    const ids = new Set(words.filter((w) => !w.includes('://')));
    const servers = CATALOGUE.filter((p) => (!ids.size && !urls.length) || ids.has(p.id))
        .flatMap((p) => p.servers.map((s) => ({ id: p.id, region: s.region, url: s.url })));
    let failed = 0;
    for (const s of urls.concat(servers)) {
        const r = await check(s.url, timeoutMs);
        if (!r.ok) failed++;
        console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${s.id} | ${s.region} | ${s.url} | ${r.why}`);
        await new Promise((res) => setTimeout(res, gap));
    }
    console.log(`${urls.length + servers.length - failed} answered, ${failed} did not`);
    return failed ? 1 : 0;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
module.exports = { check };
