'use strict';
/**
 * Relay-only WebRTC for OpenRestream browsers (plan-streaming-core, "TURN over TLS on 443"): when the
 * shared coturn relay is configured, ICE lists handed to broadcasters and viewers carry its REST
 * credential (or the static pair) and its TLS sibling, so a broadcast still relays where the plain
 * TURN port is blocked. No TURN URL or no credential means no entry at all.
 *   node test/webrtc-turn.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const turn = require('../workers/webrtc/turn');
const { iceList } = require('../workers/webrtc/signaling');

// Unconfigured: nothing added (the worker's configured STUN list stays its own).
assert.deepStrictEqual(turn.turnIceServers({}), []);

// A plain turn: URL with the static pair gets its udp and tcp entries, with the same credential.
const staticEnv = { OPENRE_WEBRTC_TURN_URL: 'turn:turn.example.org:3478', OPENRE_WEBRTC_TURN_USERNAME: 'static-user', OPENRE_WEBRTC_TURN_CREDENTIAL: 'static-pass' };
let list = turn.turnIceServers(staticEnv, { tag: 'u7' });
assert.deepStrictEqual(list, [
    { urls: 'turn:turn.example.org:3478', username: 'static-user', credential: 'static-pass' },
    { urls: 'turn:turn.example.org:3478?transport=tcp', username: 'static-user', credential: 'static-pass' },
]);

// TURN_TLS_URL adds the TLS sibling next to it (normalized; 443 and 5349 both valid).
list = turn.turnIceServers({ ...staticEnv, OPENRE_WEBRTC_TURN_TLS_URL: 'turns://turn.example.org:443' }, { tag: 'u7' });
assert.strictEqual(list.length, 3);
assert.strictEqual(list[2].urls, 'turns:turn.example.org:443', 'the // form is normalized');
assert.strictEqual(list[2].username, 'static-user');
assert.strictEqual(list[2].credential, 'static-pass');

// A turn: URL is not a TLS URL: refused, so the plain relay is never listed twice.
assert.strictEqual(turn.turnIceServers({ ...staticEnv, OPENRE_WEBRTC_TURN_TLS_URL: 'turn:turn.example.org:3478' }).length, 2);
assert.strictEqual(turn.normalizeTurnsUrl('turn:turn.example.org:3478'), '');
assert.strictEqual(turn.normalizeTurnsUrl('turns://user@turn.example.org:443'), '', 'no credentials in the URL');

// A TURN url that is already turns: over TCP stays one entry, with no duplicate transport parameter.
list = turn.turnIceServers({ OPENRE_WEBRTC_TURN_URL: 'turns:turn.example.org:443?transport=tcp', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' });
assert.deepStrictEqual(list.map((e) => e.urls), ['turns:turn.example.org:443?transport=tcp']);
// A plain turn with another query keeps it and adds the tcp fallback.
list = turn.turnIceServers({ TURN_URL: 'turn:turn.example.org:3478?token=abc', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' });
assert.deepStrictEqual(list.map((e) => e.urls), ['turn:turn.example.org:3478?token=abc', 'turn:turn.example.org:3478?token=abc&transport=tcp']);

// The plain TURN_* names work as a fallback; the OPENRE_WEBRTC_TURN_* names win when both are set.
list = turn.turnIceServers({ TURN_URL: 'turn:shared.example.org:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' });
assert.strictEqual(list[0].urls, 'turn:shared.example.org:3478');
list = turn.turnIceServers({ TURN_URL: 'turn:shared.example.org:3478', OPENRE_WEBRTC_TURN_URL: 'turn:openre.example.org:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' });
assert.strictEqual(list[0].urls, 'turn:openre.example.org:3478');

// With TURN_AUTH_SECRET every entry (TLS included) carries the same expiring credential.
const secretEnv = { TURN_URL: 'turn:turn.example.org:3478', TURN_AUTH_SECRET: 'top-secret', TURN_TLS_URL: 'turns:turn.example.org:5349' };
const now = 1_800_000_000_000;
list = turn.turnIceServers(secretEnv, { tag: 'openre', now, ttlSeconds: 3600 });
assert.strictEqual(list.length, 3);
assert.strictEqual(list[2].urls, 'turns:turn.example.org:5349');
const [expiry, tag] = list[0].username.split(':');
assert.strictEqual(Number(expiry), Math.floor(now / 1000) + 3600);
assert.strictEqual(tag, 'openre');
assert.strictEqual(list[0].credential, crypto.createHmac('sha1', 'top-secret').update(list[0].username).digest('base64'));
assert.ok(list.every((e) => e.username === list[0].username && e.credential === list[0].credential));

// Without any credential there is no entry at all: a browser refuses an unauthenticated turn: url.
assert.deepStrictEqual(turn.turnIceServers({ TURN_URL: 'turn:turn.example.org:3478', TURN_TLS_URL: 'turns:turn.example.org:443' }), []);

// Signaling keeps URL-only STUN strings and passes TURN entries through with their credentials.
assert.deepStrictEqual(iceList(['stun:stun.example.org', { urls: 'turns:turn.example.org:443', username: 'u', credential: 'c', extra: 1 }, { urls: '' }, null, '']), [
    { urls: 'stun:stun.example.org' }, { urls: 'turns:turn.example.org:443', username: 'u', credential: 'c' },
]);
assert.deepStrictEqual(iceList(null), []);


// TLS-only and invalid primary plus valid TLS still relay over TLS.
const tlsOnly = turn.turnIceServers({ OPENRE_WEBRTC_TURN_TLS_URL: 'turns:relay.example.org:443', TURN_AUTH_SECRET: 's' });
assert.strictEqual(tlsOnly.length, 1); assert.strictEqual(tlsOnly[0].urls, 'turns:relay.example.org:443');
const badPrimary = turn.turnIceServers({ OPENRE_WEBRTC_TURN_URL: 'turn:relay.example.org:99999', OPENRE_WEBRTC_TURN_TLS_URL: 'turns:relay.example.org:443', TURN_AUTH_SECRET: 's' });
assert.strictEqual(badPrimary.length, 1); assert.strictEqual(badPrimary[0].urls, 'turns:relay.example.org:443');
// A turns: primary still gets its distinct TLS sibling.
const turnsPlusTls = turn.turnIceServers({ TURN_URL: 'turns:relay.example.org:5349', TURN_TLS_URL: 'turns:relay.example.org:443', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' });
assert.ok(turnsPlusTls.some(e => e.urls === 'turns:relay.example.org:443'));
// Bracket hosts must carry numeric ports; empty hosts are refused.
assert.strictEqual(turn.normalizeTurnsUrl('turns:[::1]:abc'), '');
assert.strictEqual(turn.normalizeTurnUrl('turn::3478'), '');
assert.strictEqual(turn.normalizeTurnsUrl('turns:[::1]:443'), 'turns:[::1]:443');
assert.strictEqual(turn.normalizeTurnUrl('turn:[::1]:3478'), 'turn:[::1]:3478');
// Blank/invalid OPENRE_* overrides fall back to the shared TURN_* names instead of dropping relay.
const fallback = turn.turnIceServers({ OPENRE_WEBRTC_TURN_URL: '   ', OPENRE_WEBRTC_TURN_AUTH_SECRET: '   ', OPENRE_WEBRTC_TURN_USERNAME: '  ', TURN_URL: 'turn:shared.example.org:3478', TURN_AUTH_SECRET: 'shared-secret' }, { now });
assert.strictEqual(fallback.length, 2); assert.strictEqual(fallback[0].urls, 'turn:shared.example.org:3478'); assert.ok(fallback[0].credential);

console.log('webrtc turn: TURN and TURN-over-TLS credentials join OpenRestream ICE lists; no credentials means no entry');
