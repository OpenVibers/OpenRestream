'use strict';
// The WebRTC hold relay (workers/webrtc/rtp-hold.js) on its own: RTP over loopback UDP from a fake consumer and a fake
// card encoder to a fake output, which checks what its ffmpeg would: one SSRC and payload type, sequence numbers with
// no step back or hole at a switch, an RTP clock that moves with the wall, and a switch only at a key frame.
const assert = require('assert');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { createRtpHold, rtpInfo, isKeyframe, vp8Size, rtpCardArgs, segmentIndex } = require('../workers/webrtc/rtp-hold');
const { suite, sleep, waitFor, silent } = require('./helpers');

const t = suite('rtp-hold');

/** A VP8 RTP packet: descriptor with a 15-bit picture id, then a key frame header of width×height (or an inter frame). */
function vp8(seq, ts, ssrc, { key = false, start = true, width = 320, height = 240, pt = 101 } = {}) {
    const head = Buffer.alloc(12);
    head[0] = 0x80;
    head[1] = pt;
    head.writeUInt16BE(seq & 0xffff, 2);
    head.writeUInt32BE(ts >>> 0, 4);
    head.writeUInt32BE(ssrc >>> 0, 8);
    const desc = Buffer.from([0x80 | (start ? 0x10 : 0), 0x80, 0x80, 0x01]);
    const frame = Buffer.alloc(10);
    frame[0] = key ? 0x00 : 0x01;
    if (key) { frame[3] = 0x9d; frame[4] = 0x01; frame[5] = 0x2a; frame.writeUInt16LE(width, 6); frame.writeUInt16LE(height, 8); }
    return Buffer.concat([head, desc, frame]);
}

function sink() {
    const s = dgram.createSocket('udp4');
    s.got = [];
    s.on('message', (b) => s.got.push({ ...rtpInfo(b), key: isKeyframe('video/VP8', b, rtpInfo(b)), at: Date.now() }));
    return new Promise((resolve) => s.bind(0, '127.0.0.1', () => { s.port = s.address().port; resolve(s); }));
}

function sender() { return dgram.createSocket('udp4'); }
const send = (sock, buf, port) => new Promise((r) => sock.send(buf, port, '127.0.0.1', r));

/** A card encoder that is not ffmpeg: it sends VP8 packets to the video port its arguments name, a key frame first. */
function fakeSpawn(log) {
    return (bin, args) => {
        const p = new EventEmitter();
        p.stderr = new EventEmitter();
        p.args = args;
        const port = Number(/rtp:\/\/127\.0\.0\.1:(\d+)/.exec(args.find(a => /^rtp:/.test(a)))[1]);
        const s = sender();
        let seq = 40000;
        let ts = 7;
        const timer = setInterval(() => { send(s, vp8(seq++, ts += 3000, 0xcafe, { key: seq % 10 === 1 || seq === 40001, width: 640, height: 360 }), port); }, 20);
        p.kill = () => { clearInterval(timer); s.close(); p.killed = true; };
        log.push(p);
        return p;
    };
}

t('the pieces: RTP fields, a VP8 key frame and its size, H.264 key frames in each packetization', () => {
    const b = vp8(65535, 123456, 42, { key: true, width: 1280, height: 720 });
    const r = rtpInfo(b);
    assert.deepStrictEqual([r.pt, r.seq, r.ts, r.ssrc], [101, 65535, 123456, 42]);
    assert.strictEqual(isKeyframe('video/VP8', b, r), true);
    assert.deepStrictEqual(vp8Size(b, r), { width: 1280, height: 720 });
    const inter = vp8(1, 1, 42);
    assert.strictEqual(isKeyframe('video/VP8', inter, rtpInfo(inter)), false);
    const middle = vp8(1, 1, 42, { key: true, start: false });
    assert.strictEqual(isKeyframe('video/VP8', middle, rtpInfo(middle)), false, 'not the start of a frame');
    const h264 = (payload) => { const x = Buffer.concat([vp8(1, 1, 1).subarray(0, 12), Buffer.from(payload)]); return isKeyframe('video/H264', x, rtpInfo(x)); };
    assert.strictEqual(h264([0x65, 0]), true, 'IDR');
    assert.strictEqual(h264([0x67, 0]), true, 'SPS');
    assert.strictEqual(h264([0x41, 0]), false, 'a P slice');
    assert.strictEqual(h264([0x18, 0, 2, 0x67, 0, 0, 1, 0x68]), true, 'STAP-A with an SPS');
    assert.strictEqual(h264([0x7c, 0x85, 0]), true, 'FU-A starting an IDR');
    assert.strictEqual(h264([0x7c, 0x05, 0]), false, 'FU-A in the middle of an IDR');
    assert.strictEqual(rtpInfo(Buffer.from([0x40, 0, 0])), null, 'not RTP');
});

t('the card is drawn in the outputs\' codec, the source\'s size and the stream\'s colours', () => {
    const vp = rtpCardArgs({ video: { codec: 'video/VP8', port: 5000, rtcpPort: 5001 }, audio: { port: 5002, rtcpPort: 5003 }, size: { width: 640, height: 360 }, look: { background: '#ffeecc', text: '#112233' } });
    const s = vp.join(' ');
    assert.match(s, /color=c=0xffeecc:s=640x360/);
    assert.match(s, /fontcolor=0x112233/);
    assert.match(s, /-c:v libvpx .*rtp:\/\/127\.0\.0\.1:5000\?rtcpport=5001/);
    assert.match(s, /-c:a libopus .*rtp:\/\/127\.0\.0\.1:5002\?rtcpport=5003/);
    const h = rtpCardArgs({ video: { codec: 'video/H264', port: 5000, rtcpPort: 5001 }, audio: null, size: {}, look: {} }).join(' ');
    assert.match(h, /-c:v libx264/);
    assert.match(h, /s=1280x720/, 'no size known: 720p');
    assert.doesNotMatch(h, /libopus/, 'no audio output, no audio');
});

t('source → card → source: one SSRC and payload type, no step back or hole, the clock moves with the wall, switches at key frames', async () => {
    const out = await sink();
    const cards = [];
    let asks = 0;
    let comebacks = 0;
    const relay = createRtpHold({ onSource: () => { comebacks++; }, sessionId: 'ses_test', config: { outputs: { ffmpegPath: 'ffmpeg' } }, log: silent, spawnImpl: fakeSpawn(cards), askKeyframe: () => { asks++; }, look: () => ({ background: '#ffeecc', text: '#112233' }) });
    const to = await relay.open('h1', { video: out.port, audio: 0 });
    assert.strictEqual(to.audio, null);
    relay.describe('h1', 'video', { payloadType: 101, clockRate: 90000, mimeType: 'video/VP8', ssrc: 0x1234 });
    const src = sender();
    // The source: an inter frame first (not passed on: an output starts at a key frame), then a key frame and more.
    let seq = 100;
    let ts = 1000;
    await send(src, vp8(seq++, ts, 0x77), to.video.port);
    for (let i = 0; i < 10; i++) { await send(src, vp8(seq++, ts += 3000, 0x77, { key: i === 0 }), to.video.port); await sleep(10); }
    await send(src, vp8(seq++, ts, 0x77, { pt: 96 }), to.video.port);   // RTX or anything else: not for the output
    await waitFor(() => out.got.length === 10, { what: 'the source passed on' });
    assert.ok(out.got[0].key, 'the output starts at a key frame');
    // The source stops: the card, at its first key frame, in the size the source had.
    relay.lost();
    assert.strictEqual(relay.state(), 'card');
    await waitFor(() => out.got.length > 25, { what: 'the card at the output' });
    assert.strictEqual(cards.length, 1, 'one card encoder');
    assert.match(cards[0].args.join(' '), /s=320x240/, 'the source\'s own size');
    // Back from a new sender (a new consumer: its own SSRC and numbers): its first packet switches the relay, and a key
    // frame is asked for at once; the output goes on from the key frame, and only then is the hold over for the worker.
    const back = sender();
    let seq2 = 9;
    let ts2 = 4000000000;
    asks = 0;
    for (let i = 0; i < 3; i++) await send(back, vp8(seq2++, ts2 += 3000, 0x99), to.video.port);
    await waitFor(() => relay.state() === 'source', { what: 'the comeback' });
    assert.ok(asks >= 1, 'a key frame is asked for at once');
    await sleep(50);
    assert.strictEqual(comebacks, 0, 'no picture of the source is out yet: the hold time goes on');
    const before = out.got.length;
    for (let i = 0; i < 10; i++) { await send(back, vp8(seq2++, ts2 += 3000, 0x99, { key: i === 0 }), to.video.port); await sleep(10); }
    await waitFor(() => cards[0].killed, { what: 'the card stopped once the output is back' });
    assert.strictEqual(comebacks, 1, 'the worker is told once, when the output shows the source again');
    const got = out.got.slice();   // a copy: what came after the card stopped is compared with it below
    const fromBack = got.slice(before).findIndex(x => x.key);
    assert.ok(fromBack >= 0, 'the new sender\'s key frame reached the output');
    for (let i = 0; i < got.length; i++) {
        assert.strictEqual(got[i].ssrc, 0x1234, 'the SSRC its ffmpeg was told');
        assert.strictEqual(got[i].pt, 101, 'the payload type its ffmpeg was told');
        if (!i) continue;
        assert.strictEqual(got[i].seq, (got[i - 1].seq + 1) & 0xffff, `sequence numbers follow on at ${i}`);
        const dts = (got[i].ts - got[i - 1].ts) >>> 0;
        assert.ok(dts < 0x80000000, `the clock never goes back at ${i}`);
        assert.ok(dts / 90 <= got[i].at - got[i - 1].at + 100, `the clock moves no faster than the wall at ${i} (${dts / 90} ms)`);
    }
    const last = got[got.length - 1];
    await sleep(60);
    assert.strictEqual(out.got.length, got.length, 'nothing from the card after it stopped');
    assert.ok(last);
    relay.close();
    assert.strictEqual(relay.outputs(), 0);
    src.close();
    back.close();
    out.close();
});

t('rtp-hold::long-segment: a segment is measured from its latest packet, so a source that never stops is never cut off', () => {
    // One source from its first key frame, seq 101, for 32769 + 100 packets and through the 65535 → 0 wrap: every one has
    // its own place, one after the other.
    const seg = { lastSeq: 101, lastAt: 0 };
    for (let i = 0; i < 32869 + 65536; i++) assert.strictEqual(segmentIndex(seg, (101 + i) & 0xffff), i, `packet ${i} of the segment`);
    // Across the wrap: 65534 → 65535 → 0 → 1.
    const wrap = { lastSeq: 65534, lastAt: 0 };
    assert.deepStrictEqual([65534, 65535, 0, 1].map((q) => segmentIndex(wrap, q)), [0, 1, 2, 3]);
    // A late packet (reordered) keeps its place; a packet from before the segment began stays out, however long it has run.
    assert.strictEqual(segmentIndex(wrap, 0), 2, 'late, in its place');
    assert.strictEqual(segmentIndex(wrap, 65533), -1, 'from before the switch');
    assert.strictEqual(segmentIndex(wrap, 2), 4, 'and on from the latest');
    const long = { lastSeq: 500, lastAt: 0 };
    for (let i = 1; i <= 40000; i++) segmentIndex(long, (500 + i) & 0xffff);
    assert.strictEqual(segmentIndex(long, (500 + 40000 - 100) & 0xffff), 39900, 'late, deep into a long segment');
    assert.strictEqual(segmentIndex(long, (500 + 40001) & 0xffff), 40001);
});

t('rtp-hold::long-segment through the relay: 32869 packets of one source all reach the output, in order, across the wrap', async () => {
    const out = await sink();
    const relay = createRtpHold({ sessionId: 'ses_long', config: { outputs: { ffmpegPath: 'ffmpeg' } }, log: silent, spawnImpl: fakeSpawn([]) });
    const to = await relay.open('h1', { video: out.port, audio: 0 });
    relay.describe('h1', 'video', { payloadType: 101, clockRate: 90000, mimeType: 'video/VP8', ssrc: 0x1234 });
    const src = sender();
    const total = 32869;
    // Sent in batches, each taken in before the next, so no packet is lost on loopback and a missing one is the relay's.
    for (let i = 0; i < total;) {
        const upTo = Math.min(total, i + 200);
        for (; i < upTo; i++) await send(src, vp8(101 + i, 1000 + i * 3000, 0x77, { key: i === 0 }), to.video.port);
        // After the first batch, a packet from before the segment began (the source's own inter frame, seq 100, reordered
        // past its key frame) comes in: it stays out, and the next one takes the next place.
        if (i === 200) await send(src, vp8(100, 1, 0x77), to.video.port);
        await waitFor(() => out.got.length === upTo, { what: `${upTo} packets at the output`, intervalMs: 2 });
    }
    assert.strictEqual(out.got.length, total, 'every packet of the source, none more');
    const first = out.got[0].seq;
    out.got.forEach((x, i) => {
        assert.strictEqual(x.seq, (first + i) & 0xffff, `packet ${i} in its place`);
        assert.strictEqual(x.ts, (out.got[0].ts + i * 3000) >>> 0, `packet ${i} at its time`);
        assert.strictEqual(x.ssrc, 0x1234);
    });
    relay.close();
    src.close();
    out.close();
});

t('an output that joins while the source is away starts the card; lost again before every output is back keeps the one card', async () => {
    const out = await sink();
    const cards = [];
    const relay = createRtpHold({ sessionId: 'ses_test2', config: { outputs: { ffmpegPath: 'ffmpeg' } }, log: silent, spawnImpl: fakeSpawn(cards) });
    relay.lost();
    await sleep(30);
    assert.strictEqual(cards.length, 0, 'no output yet: no card');
    const to = await relay.open('h1', { video: out.port, audio: 0 });
    relay.describe('h1', 'video', { payloadType: 100, clockRate: 90000, mimeType: 'video/VP8', ssrc: 5 });
    await waitFor(() => out.got.length > 5, { what: 'the card for the output that joined' });
    assert.strictEqual(cards.length, 1);
    relay.back();
    relay.lost();   // no source key frame came in between: the output never left the card
    await sleep(300);
    assert.strictEqual(cards.length, 1, 'still the one card');
    assert.ok(!cards[0].killed);
    assert.ok(to.video.port > 0);
    relay.close();
    assert.ok(cards[0].killed, 'closed with the session');
    out.close();
});

t('lost and back before the card\'s first key frame: the output never left the source, and its next packet ends the hold', async () => {
    const out = await sink();
    let comebacks = 0;
    const quiet = () => { const p = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {}; return p; };   // a card that sends nothing yet
    const relay = createRtpHold({ sessionId: 'ses_test4', config: { outputs: { ffmpegPath: 'ffmpeg' } }, log: silent, spawnImpl: quiet, onSource: () => { comebacks++; } });
    const to = await relay.open('h1', { video: out.port, audio: 0 });
    relay.describe('h1', 'video', { payloadType: 101, clockRate: 90000, mimeType: 'video/VP8', ssrc: 3 });
    const src = sender();
    await send(src, vp8(1, 1, 0x77, { key: true }), to.video.port);
    await waitFor(() => out.got.length === 1, { what: 'the source at the output' });
    assert.strictEqual(relay.sourceQuietMs() < 5000, true);
    relay.lost();
    assert.strictEqual(comebacks, 0);
    await send(src, vp8(2, 3001, 0x77), to.video.port);
    await waitFor(() => out.got.length === 2, { what: 'the source still at the output' });
    assert.strictEqual(relay.state(), 'source');
    assert.strictEqual(comebacks, 1, 'its picture went out: the hold is over');
    relay.close();
    src.close();
    out.close();
});

t('an output\'s relay takes the source only from its own consumer\'s port: nothing else on the machine can send into it', async () => {
    const out = await sink();
    const relay = createRtpHold({ sessionId: 'ses_test3', config: { outputs: { ffmpegPath: 'ffmpeg' } }, log: silent, spawnImpl: fakeSpawn([]) });
    const to = await relay.open('h1', { video: out.port, audio: 0 });
    const consumer = sender();
    await new Promise((r) => consumer.bind(0, '127.0.0.1', r));
    relay.describe('h1', 'video', { payloadType: 101, clockRate: 90000, mimeType: 'video/VP8', ssrc: 9, localPort: consumer.address().port });
    const stranger = sender();
    await send(stranger, vp8(1, 1, 0x66, { key: true }), to.video.port);
    await sleep(50);
    assert.strictEqual(out.got.length, 0, 'a stranger\'s packet is dropped');
    await send(consumer, vp8(2, 2, 0x77, { key: true }), to.video.port);
    await waitFor(() => out.got.length === 1, { what: 'the consumer\'s packet' });
    relay.close();
    for (const s of [consumer, stranger, out]) s.close();
});

t.run();
