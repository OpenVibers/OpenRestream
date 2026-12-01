'use strict';
// What Media's RTP recording is told about a WebRTC session's video (12-01: every robot recording was deleted as zero
// bytes). The describe step said VP8 whatever the producer sent; a robot's camera (Link, rpicam-vid) sends H.264, so
// Media's ffmpeg listened for VP8 at VP8's payload type and wrote nothing. egressCodec picks the router's entry for the
// producer's own codec, with its payload type and fmtp parameters.
const assert = require('assert');
const { egressCodec } = require('../workers/webrtc/sfu');
const { load } = require('../server/config');

// The router's capabilities as mediasoup builds them from config.webrtc.media.mediaCodecs (payload types assigned in
// order, an rtx entry after each video codec).
const ROUTER = [
    { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2, preferredPayloadType: 100 },
    { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, preferredPayloadType: 101, parameters: { 'x-google-start-bitrate': 2500 } },
    { kind: 'video', mimeType: 'video/rtx', clockRate: 90000, preferredPayloadType: 102, parameters: { apt: 101 } },
    { kind: 'video', mimeType: 'video/H264', clockRate: 90000, preferredPayloadType: 103, parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f', 'level-asymmetry-allowed': 1 } },
    { kind: 'video', mimeType: 'video/rtx', clockRate: 90000, preferredPayloadType: 104, parameters: { apt: 103 } },
];

assert.deepStrictEqual(egressCodec(ROUTER, 'video', 'video/H264'),
    { payloadType: 103, codec: 'H264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f', 'level-asymmetry-allowed': 1 } },
    'a robot\'s H.264 camera is described as H.264, at H.264\'s payload type, with its fmtp');
assert.deepStrictEqual(egressCodec(ROUTER, 'video', 'video/VP8'), { payloadType: 101, codec: 'VP8', clockRate: 90000 },
    'a browser\'s VP8 stays VP8 (no x-google-* in an SDP)');
assert.strictEqual(egressCodec(ROUTER, 'video', 'video/h264').codec, 'H264', 'mime types compare without case');
assert.strictEqual(egressCodec(ROUTER, 'video', null).codec, 'VP8', 'unknown: the first video codec, never rtx');
assert.deepStrictEqual(egressCodec(ROUTER, 'audio', 'audio/opus'), { payloadType: 100, codec: 'opus', clockRate: 48000, channels: 2 });
assert.strictEqual(egressCodec(ROUTER, 'audio', null).codec, 'opus');
assert.strictEqual(egressCodec([], 'video', 'video/H264'), null);

// Every codec the router is configured with can be described (the robot's H.264 among them).
const cfg = load({ env: {} });
const configured = cfg.webrtc.media.mediaCodecs.map((c, i) => ({ ...c, preferredPayloadType: 100 + i }));
assert.strictEqual(egressCodec(configured, 'video', 'video/H264').codec, 'H264');
console.log('egress codec: Media records what the producer sends (H.264 from a robot, VP8 from a browser)');
