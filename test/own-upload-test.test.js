'use strict';
// OpenVibe.Link's upload test (docs/restream.md there, "Measuring, and the panel"): POST /api/v1/own-workers/upload-test
// takes any bytes from an anon, at most 64 MB, answers 204 once it read them all and keeps nothing. A few at once only.
const assert = require('assert');
const http = require('http');
const { bootApi, suite, sleep } = require('./helpers');

const t = suite('own-upload-test');
const PATH = '/api/v1/own-workers/upload-test';
const MAX = 64 * 1024 * 1024;

/**
 * POST as Link sends it (chunked octet-stream, no credential). `bytes` go out in 1 MB writes; `hold` keeps the body open
 * until the returned `finish()`. `length` declares a Content-Length and sends no body. Resolves { status, body }.
 */
function upload(base, { bytes = 0, hold = false, length } = {}) {
    const u = new URL(base + PATH);
    let req;
    const done = new Promise((resolve, reject) => {
        const headers = { 'Content-Type': 'application/octet-stream', ...(length !== undefined ? { 'Content-Length': String(length) } : {}) };
        req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        // Writes after the answer may meet a closed connection; the answer is what counts.
        req.on('error', (err) => setTimeout(() => reject(err), 50));
    });
    const block = Buffer.alloc(1024 * 1024, 7);
    const send = async (n) => {
        while (n > 0 && !req.destroyed) {
            const part = n >= block.length ? block : block.subarray(0, n);
            n -= part.length;
            if (!req.write(part)) await new Promise((r) => { req.once('drain', r); req.once('close', r); });
        }
    };
    if (length !== undefined) { req.flushHeaders(); return { done }; }
    const sent = send(bytes);
    if (!hold) { sent.then(() => req.end(), () => {}); return { done }; }
    return { done, abort: () => req.destroy(), finish: () => sent.then(() => req.end()).then(() => done) };
}

t('off by default: no upload test', async () => {
    const api = await bootApi();
    try {
        assert.strictEqual((await upload(api.base, { bytes: 1000 }).done).status, 404);
    } finally { await api.close(); }
});

t('reads the whole body, up to exactly 64 MB, answers 204 with nothing; one byte more is refused', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' } });
    try {
        const r = await upload(api.base, { bytes: 3 * 1024 * 1024 + 5 }).done;
        assert.deepStrictEqual(r, { status: 204, body: '' });
        assert.strictEqual((await upload(api.base, { bytes: MAX }).done).status, 204, 'Link sends at most 64 MB, all of it is taken');
        const over = await upload(api.base, { bytes: MAX + 1 }).done;
        assert.strictEqual(over.status, 413);
        assert.strictEqual(JSON.parse(over.body).code, 'openre.upload_test_too_big');
        const said = await upload(api.base, { length: MAX + 1 }).done;
        assert.strictEqual(said.status, 413, 'a body that says it is bigger is refused before it is sent');
    } finally { await api.close(); }
});

t('only a few run at once; one that ends or breaks off makes room', async () => {
    const api = await bootApi({ env: { OPENRE_OWN_MACHINES: '1' } });
    try {
        const held = [0, 1, 2, 3].map(() => upload(api.base, { bytes: 1024, hold: true }));
        // The four are counted when their headers arrive; ask until the fifth is turned away (a bounded wait).
        let fifth;
        for (let i = 0; i < 40 && (!fifth || fifth.status !== 503); i++) {
            if (fifth) await sleep(50);
            fifth = await upload(api.base, { length: 0 }).done;
        }
        assert.strictEqual(fifth.status, 503);
        assert.strictEqual(JSON.parse(fifth.body).code, 'openre.upload_test_busy');
        held[0].abort();
        await held[0].done.catch(() => {});
        let next;
        for (let i = 0; i < 40 && (!next || next.status === 503); i++) {
            if (next) await sleep(50);
            next = await upload(api.base, { bytes: 2048 }).done;
        }
        assert.strictEqual(next.status, 204, 'a test that broke off gives its place back');
        for (const h of held.slice(1)) assert.strictEqual((await h.finish()).status, 204);
        assert.strictEqual((await upload(api.base, { bytes: 10 }).done).status, 204);
    } finally { await api.close(); }
});

t.run();
