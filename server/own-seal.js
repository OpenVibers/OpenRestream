'use strict';
/**
 * A stream key for one of a person's own machines, sealed to that machine's X25519 key for this run (the key it
 * gave at sign-in). Only the machine opens it; it never needs to be written to its disk.
 *
 *   sealed = { alg: 'X25519-HKDF-SHA256-A256GCM', epk, iv, ct, tag }   (base64url)
 *   key    = HKDF-SHA256(ikm = X25519(ephemeral, machine), salt = "<epk>.<machine key>", info = "openre.own-machine.v1:<context>", 32)
 *   AES-256-GCM with a 12-byte iv and the same info as additional data; context = "<worker>/<output>/<epoch>/<field>"
 *
 * The context binds a sealed value to one machine, one output and one epoch: it cannot be replayed into another.
 */
const crypto = require('crypto');

const ALG = 'X25519-HKDF-SHA256-A256GCM';
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

function publicKeyOf(x) {
    if (typeof x !== 'string' || !B64URL_32.test(x)) return null;
    try { return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' }); } catch { return null; }
}

/**
 * A key a run may give at sign-in: an X25519 public key that agrees on a secret. A low-order point (all zeros, one, …)
 * parses but no shared secret comes of it, so every seal to it would throw.
 */
function usableSealKey(x) {
    const k = publicKeyOf(x);
    if (!k) return false;
    try { crypto.diffieHellman({ privateKey: crypto.generateKeyPairSync('x25519').privateKey, publicKey: k }); return true; } catch { return false; }
}

const info = (context) => Buffer.from(`openre.own-machine.v1:${context}`);
const keyOf = (shared, epk, machineKey, context) => Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(`${epk}.${machineKey}`), info(context), 32));

function seal(plain, machineKey, context) {
    const recipient = publicKeyOf(machineKey);
    if (!recipient) throw new Error('not an X25519 public key');
    const eph = crypto.generateKeyPairSync('x25519');
    const epk = eph.publicKey.export({ format: 'jwk' }).x;
    const key = keyOf(crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recipient }), epk, machineKey, context);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(info(context));
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return { alg: ALG, epk, iv: iv.toString('base64url'), ct: ct.toString('base64url'), tag: c.getAuthTag().toString('base64url') };
}

/** The machine's side (and the tests'): its private KeyObject opens what was sealed to it for this context. */
function open(sealed, privateKey, context) {
    const machineKey = crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x;
    const key = keyOf(crypto.diffieHellman({ privateKey, publicKey: publicKeyOf(sealed.epk) }), sealed.epk, machineKey, context);
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64url')).setAAD(info(context));
    d.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(sealed.ct, 'base64url')), d.final()]).toString('utf8');
}

module.exports = { seal, open, publicKeyOf, usableSealKey, ALG };
