'use strict';
// Owncast answers back (server/chat/writers.js owncast, server/chat/index.js ownTokens) and its viewer count
// (server/destination-viewers.js): over a fake Owncast on loopback, never a real server. The access token is sealed on
// the destination and never shown; the other chats' lines go to POST /api/integrations/chat/send with it; our copy
// coming back is known; a token Owncast refuses is said plainly; no request ever goes to an address that is not public.
const assert = require('assert');
const http = require('http');
const { runtime, suite, silent, manualClock, OWNER } = require('./helpers');
const catalogue = require('../server/catalogue');
const { WRITES, ownTokens } = require('../server/chat');
const { createRelayOut } = require('../server/chat/relay-out');
const { createWriters } = require('../server/chat/writers');
const { createDestinationViewers } = require('../server/destination-viewers');

const t = suite('owncast-answers');
const toLoopback = (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
const fakeNet = { lookup: toLoopback, isAllowed: () => true, tls: false };
const TOKEN = 'owncast_token_0123456789abcdef';

/** Owncast on loopback: takes lines with TOKEN, answers its status; records every request. */
async function fakeOwncast({ status = { online: true, viewerCount: 7 } } = {}) {
    const got = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            got.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null });
            const json = (code, j) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(j));
            if (req.method === 'GET' && req.url === '/api/status') return json(200, status);
            if (req.method !== 'POST' || req.url !== '/api/integrations/chat/send') return res.writeHead(404).end();
            if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { message: 'invalid access token' });
            json(200, { success: true, message: 'sent' });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { got, room: `https://owncast.test:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

async function owncastDestination(rt, over = {}) {
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    return rt.store.outputs.createDestination(definition.id, { platform: 'owncast', server_url: 'rtmp://owncast.example.org:1935/live', enabled: false, ...over });
}

t('the access token is sealed on an Owncast destination, never shown, kept on an edit, and only for Owncast', async () => {
    assert.strictEqual(catalogue.can('owncast', 'chat_write'), true);
    assert.ok(WRITES.includes('owncast'), 'the Write switch is offered for Owncast');
    const rt = await runtime();
    const d = await owncastDestination(rt, { channel_ref: 'https://owncast.example.org', chat_token: TOKEN });
    assert.strictEqual(d.has_chat_token, true);
    assert.ok(!JSON.stringify(d).includes(TOKEN), 'never in what the API shows');
    const row = await rt.store.outputs.destinationRow(d.id);
    assert.ok(row.chat_token_enc && !row.chat_token_enc.includes(TOKEN), 'sealed in the row');
    assert.strictEqual((await rt.store.outputs.chatTokenOf(d.id)).token, TOKEN);
    assert.strictEqual((await rt.store.outputs.updateDestination(d.id, { name: 'mine', chat_token: '__keep__' })).has_chat_token, true);
    await assert.rejects(rt.store.outputs.updateDestination(d.id, { chat_token: 'has spaces in it' }), /access token from Owncast/);
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    await assert.rejects(rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', enabled: false, chat_token: TOKEN }), /only for owncast/);
    // Moved to another platform: the token names nothing there and goes.
    const moved = await rt.store.outputs.updateDestination(d.id, { platform: 'custom', server_url: 'rtmp://owncast.example.org:1935/live' });
    assert.strictEqual(moved.has_chat_token, false);
    assert.strictEqual(await rt.store.outputs.chatTokenOf(d.id), null);
});

t('another chat\'s line goes into Owncast with the token, and our copy coming back is known once', async () => {
    const owncast = await fakeOwncast();
    const rt = await runtime();
    const d = await owncastDestination(rt, { channel_ref: 'https://owncast.example.org', chat_token: TOKEN });
    const target = { session_id: 'ses_1', stream_id: d.stream_id, destination_id: d.id, platform: 'owncast', room: owncast.room, chat_write: true };
    const out = createRelayOut({ writers: { owncast: createWriters({ own: fakeNet }).owncast }, accounts: ownTokens(null, rt.store.outputs), clock: manualClock(), log: silent });
    out.sync([target]);
    assert.strictEqual(out.offer({ id: 'twitch:1', stream_id: d.stream_id, born_on: 'twitch', text: 'hello <b>there</b>', writer: { id: '7', name: 'alex' }, may_go_out: true }), 1);
    await out.flush();
    assert.deepStrictEqual(owncast.got, [{ method: 'POST', url: '/api/integrations/chat/send', auth: `Bearer ${TOKEN}`, body: { body: 'alex (Twitch): hello <b>there</b>' } }]);
    assert.strictEqual(out.status()[0].written, 1);
    const back = { id: 'm-9', text: 'alex (Twitch): hello <b>there</b>', writer: { id: 'u-int', login: null, name: 'OpenVibe', badges: [{ id: 'bot', version: null }] } };
    assert.strictEqual(out.isEcho(target, { ...back, writer: { ...back.writer, badges: [] } }), false, 'a person typing the same words is a real line');
    assert.strictEqual(out.isEcho(target, back), true);
    assert.strictEqual(out.isEcho(target, back), false, 'each copy once');
    out.stopAll();
    await owncast.close();
});

t('without a token, or with one Owncast refuses, it says what to do; a private address is never written to', async () => {
    const owncast = await fakeOwncast();
    const rt = await runtime();
    const none = await owncastDestination(rt, { channel_ref: 'https://owncast.example.org' });
    const wrong = await owncastDestination(rt, { channel_ref: 'https://owncast.example.org', chat_token: 'owncast_token_not_this_one' });
    const out = createRelayOut({ writers: { owncast: createWriters({ own: fakeNet }).owncast }, accounts: ownTokens(null, rt.store.outputs), clock: manualClock(), log: silent });
    const targets = [none, wrong].map((d) => ({ session_id: 'ses_1', stream_id: d.stream_id, destination_id: d.id, platform: 'owncast', room: owncast.room, chat_write: true }));
    out.sync(targets);
    for (const d of [none, wrong]) out.offer({ id: `kick:${d.id}`, stream_id: d.stream_id, born_on: 'kick', text: 'hi', writer: { id: '1', name: 'bo' }, may_go_out: true });
    await out.flush();
    const [a, b] = targets.map((x) => out.status().find((s) => s.destination_id === x.destination_id));
    assert.strictEqual(a.error, 'Paste an access token from Owncast\'s admin (Integrations, Access tokens, allowed to send chat messages) on the destination, so OpenVibe can write your chat there.');
    assert.strictEqual(a.connect, 'no_token');
    assert.match(b.error, /^Owncast does not take the access token any more\. Make a new one in Owncast's admin/);
    assert.strictEqual(owncast.got.length, 1, 'the refused token was tried once');
    out.stopAll();

    const strict = createWriters({ own: { lookup: toLoopback, tls: false } }).owncast;
    await assert.rejects(strict.write({ room: owncast.room }, 'hi', { token: TOKEN }), /not a public server, so nothing is written there/);
    await assert.rejects(createWriters().owncast.write({ room: 'https://10.0.0.8' }, 'hi', { token: TOKEN }), /not a public https server/);
    assert.strictEqual(owncast.got.length, 1, 'nothing reached the loopback server');
    await owncast.close();
});

t('Owncast viewers: the server\'s own count, 0 when it is offline, never from an address that is not public', async () => {
    const at = Date.parse('2027-01-01T12:00:00Z');
    const live = await fakeOwncast();
    const viewers = createDestinationViewers({ now: () => at, own: fakeNet });
    assert.deepStrictEqual(await viewers.viewersFor({ id: 'dst_a', platform: 'owncast', channel_ref: live.room }),
        { platform: 'owncast', viewers: 7, at: new Date(at).toISOString() });
    const off = await fakeOwncast({ status: { online: false, viewerCount: 3 } });
    assert.strictEqual((await viewers.viewersFor({ id: 'dst_b', platform: 'owncast', channel_ref: off.room })).viewers, 0);
    const odd = await fakeOwncast({ status: { online: true, viewerCount: 'many' } });
    assert.deepStrictEqual(await viewers.viewersFor({ id: 'dst_c', platform: 'owncast', channel_ref: odd.room }), { platform: 'owncast', viewers: null, reason: 'unavailable', at: new Date(at).toISOString() });
    const strict = createDestinationViewers({ now: () => at, own: { lookup: toLoopback, tls: false } });
    assert.deepStrictEqual(await strict.viewersFor({ id: 'dst_d', platform: 'owncast', channel_ref: live.room }), { platform: 'owncast', viewers: null, reason: 'unavailable', at: new Date(at).toISOString() });
    assert.deepStrictEqual(live.got.map((g) => g.url), ['/api/status'], 'asked once; the strict reader never reached loopback');
    for (const f of [live, off, odd]) await f.close();
});

t.run();
