'use strict';
// Owncast chat (server/chat/owncast.js): an Owncast destination saved with its web address, read over a fake Owncast on
// loopback (never a real server). One chat user a server, lines with emoji, hidden lines, a drop and a new sign-up when
// Owncast asks, a server that stays silent, and no request ever to an address that is not public.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { runtime, suite, silent, waitFor, OWNER, ROOT } = require('./helpers');
const { load } = require('../server/config');
const catalogue = require('../server/catalogue');
const { createChatRelay } = require('../server/chat/relay');
const { driversFor } = require('../server/chat');
const { createOwncastDriver, ownAddress, parseBody } = require('../server/chat/owncast');

const t = suite('chat-owncast');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}
// The fake's name resolves to loopback here only, and only these tests let loopback through.
const toLoopback = (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
const fakeNet = { lookup: toLoopback, isAllowed: () => true, tls: false };

/** Owncast on loopback: signs a chat user up, then says who we are on the socket unless quiet; records what it got. */
async function fakeOwncast({ quiet = false } = {}) {
    const signups = [];
    const conns = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            if (req.method !== 'POST' || req.url !== '/api/chat/register') { res.writeHead(404).end(); return; }
            signups.push(JSON.parse(body));
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: `u${signups.length}`, accessToken: `tok-${signups.length}`, displayName: 'OpenVibe' }));
        });
    });
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (ws, req) => {
        const c = { ws, token: new URL(req.url, 'http://x').searchParams.get('accessToken'), send: (...m) => ws.send(m.map((x) => JSON.stringify(x)).join('\n')) };
        conns.push(c);
        if (!quiet) c.send({ type: 'CONNECTED_USER_INFO', user: { id: 'u1', displayName: 'OpenVibe' } });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { signups, conns, room: `https://owncast.test:${server.address().port}`,
        close: () => new Promise((r) => { for (const c of conns) c.ws.terminate(); wss.close(); server.close(r); }) };
}

const chat = (id, body, user = {}) => ({ type: 'CHAT', id, timestamp: '2027-01-01T10:00:00Z', visible: true, body,
    user: { id: 'w1', displayName: 'Someone', displayColor: 3, scopes: [], isBot: false, ...user } });

t('an Owncast line: emoji pictures become their names in place, tags go, words and moderators stay', () => {
    assert.deepStrictEqual(parseBody('<p>🎉  hi &amp; <img class="emoji" alt=":wave:" title=":wave:" src="/img/emoji/wave.gif"> <strong>you</strong></p>'),
        { text: '🎉 hi & wave you', emotes: [{ id: '/img/emoji/wave.gif', name: 'wave', start: 7, end: 10 }] });
    assert.deepStrictEqual(parseBody('  <img alt=":a:" src="/a.png">x<br>y  '), { text: 'ax y', emotes: [{ id: '/a.png', name: 'a', start: 0, end: 0 }] });
});

t('the address is the server\'s own public https page, or nothing', () => {
    assert.strictEqual(ownAddress('https://Owncast.Example.org/'), 'https://owncast.example.org');
    assert.strictEqual(ownAddress(' https://watch.example.net:8443 '), 'https://watch.example.net:8443');
    for (const bad of ['http://owncast.example.org', 'https://owncast.example.org/admin', 'https://me:pw@owncast.example.org', 'https://owncast.example.org/?x=1',
        'https://10.0.0.8', 'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://box.local', 'https://intranet', 'rtmp://owncast.example.org/live', 'owncast.example.org']) {
        assert.strictEqual(ownAddress(bad), null, bad);
    }
});

t('an Owncast destination keeps its web address, and its chat is read only when asked and allowed', async () => {
    assert.strictEqual(catalogue.can('owncast', 'chat_read'), true);
    assert.strictEqual(catalogue.can('owncast', 'chat_write'), true, 'written with the access token pasted on the destination (test/owncast-answers.test.js)');
    assert.deepStrictEqual(Object.keys(driversFor(['twitch'], silent)), ['twitch'], 'off by default');
    assert.strictEqual(driversFor(['owncast'], silent).owncast.platform, 'owncast');
    const rt = await runtime();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'owncast', server_url: 'rtmp://owncast.example.org:1935/live', channel_ref: 'https://OwnCast.example.org/' });
    assert.deepStrictEqual([d.platform, d.channel_ref, d.chat_read], ['owncast', 'https://owncast.example.org', false]);
    for (const bad of ['http://owncast.example.org', 'https://192.168.1.5', `https://${'a'.repeat(190)}.example.org`]) {
        await assert.rejects(rt.store.outputs.updateDestination(d.id, { channel_ref: bad }), /channel_ref for owncast is the web address/, bad);
    }
});

// An address exactly n long: "https://" + labels of a's + ".example.org" (no label over 50).
const addressOf = (n) => {
    let host = 'a'.repeat(n - 20);
    for (let i = 50; i < host.length - 1; i += 51) host = `${host.slice(0, i)}.${host.slice(i + 1)}`;
    return `https://${host}.example.org`;
};

t('room-length: every Owncast address the store keeps goes out whole in all three chat events; longer is refused', async () => {
    const rt = await runtime();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'owncast', server_url: 'rtmp://owncast.example.org:1935/live' });
    const U = (c) => c.repeat(26);
    for (const n of [64, 65, 200]) {
        const want = addressOf(n);
        assert.strictEqual(want.length, n);
        const saved = await rt.store.outputs.updateDestination(d.id, { channel_ref: want });
        assert.strictEqual(saved.channel_ref, want, `${n} kept whole`);
        const events = [];
        const driver = { connect: (room, on) => {
            on.open();
            on.line({ id: 'm-1', text: 'hi', writer: { id: 'w1', login: null, name: 'Someone' }, emotes: [] });
            on.deleted({ ids: ['m-1'] });
            return { close() {} };
        } };
        const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => { events.push(e); } }, drivers: { owncast: driver }, log: silent });
        relay.sync([{ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: d.id, platform: 'owncast', room: saved.channel_ref }]);
        relay.stopAll();
        await relay.flush();
        assert.deepStrictEqual([...new Set(events.map((e) => e.event_type))].sort(), ['openre.chat.deleted', 'openre.chat.message', 'openre.chat.status']);
        for (const e of events) {
            assert.strictEqual(e.payload.room, want, `${e.event_type} carries the whole room at ${n}`);
            assert.ok(schemaOf[e.event_type](e.payload), `${e.event_type} at ${n}: ${JSON.stringify(schemaOf[e.event_type].errors)}`);
        }
        // The other platforms keep their 64.
        if (n > 64) {
            const status = events.find((e) => e.event_type === 'openre.chat.status');
            assert.strictEqual(schemaOf['openre.chat.status']({ ...status.payload, platform: 'twitch' }), false, `a ${n}-long Twitch room is refused`);
        }
    }
    // 201 as typed, or more than 200 once saved (a name in other letters grows as punycode): refused, never cut.
    const grows = `https://${Array(8).fill('ü'.repeat(20)).join('.')}.org`;
    assert.ok(grows.length <= 200 && new URL(grows).origin.length > 200);
    for (const bad of [addressOf(201), grows]) {
        await assert.rejects(rt.store.outputs.updateDestination(d.id, { channel_ref: bad }), /channel_ref for owncast is the web address/, `${bad.length}`);
    }
    assert.strictEqual((await rt.store.outputs.getDestination(d.id)).channel_ref, addressOf(200), 'the saved address is untouched');
});

t('an Owncast chat is read: one sign-up, lines and hidden lines as events, a drop read again with the same user', async () => {
    const owncast = await fakeOwncast();
    const events = [];
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { owncast: createOwncastDriver(fakeNet) }, log: silent });
    const U = (c) => c.repeat(26);
    relay.sync([{ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'owncast', room: owncast.room }]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    assert.deepStrictEqual(owncast.signups, [{ displayName: 'OpenVibe' }], 'named for what it is');
    const c = owncast.conns[0];
    assert.strictEqual(c.token, 'tok-1');
    c.send(chat('m-1', 'hi <img class="emoji" alt=":wave:" src="/img/emoji/wave.gif">', { scopes: ['MODERATOR'] }), chat('m-2', 'gone soon'),
        { type: 'USER_JOINED', user: {} }, chat('m-3', 'stays'), { type: 'VISIBILITY-UPDATE', ids: ['m-2'], visible: false });
    c.send({ ...chat('m-4', 'hidden'), visible: false });
    await waitFor(() => events.some((e) => e.event_type === 'openre.chat.deleted'), { what: 'a hidden line' });
    await relay.flush();
    const lines = events.filter((e) => e.event_type === 'openre.chat.message');
    for (const l of lines) assert.ok(schemaOf['openre.chat.message'](l.payload), JSON.stringify(schemaOf['openre.chat.message'].errors));
    assert.deepStrictEqual(lines.map((l) => l.subject.id), ['owncast:m-1', 'owncast:m-2', 'owncast:m-3'], 'a line Owncast already hid is not passed on');
    assert.deepStrictEqual([lines[0].payload.text, lines[0].payload.writer.name, lines[0].payload.writer.badges], ['hi wave', 'Someone', [{ id: 'moderator', version: null }]]);
    assert.deepStrictEqual(lines[0].payload.emotes, [{ id: '/img/emoji/wave.gif', name: 'wave', start: 3, end: 6 }]);
    const [gone] = events.filter((e) => e.event_type === 'openre.chat.deleted');
    assert.ok(schemaOf['openre.chat.deleted'](gone.payload), JSON.stringify(schemaOf['openre.chat.deleted'].errors));
    assert.deepStrictEqual(gone.payload.ids, ['m-2']);

    c.ws.terminate();
    await waitFor(() => owncast.conns.length === 2 && relay.status()[0].state === 'connected', { what: 'read again' });
    assert.strictEqual(relay.status()[0].last_error.text, 'Owncast chat closed the connection.');
    assert.deepStrictEqual([owncast.signups.length, owncast.conns[1].token], [1, 'tok-1'], 'the same chat user, not a new one a drop');
    owncast.conns[1].send({ type: 'ERROR_NEEDS_REGISTRATION' });
    await waitFor(() => owncast.conns.length === 3 && relay.status()[0].state === 'connected', { what: 'signed up again' });
    assert.strictEqual(relay.status()[0].last_error.text, 'Owncast asked us to join its chat again.');
    assert.deepStrictEqual([owncast.signups.length, owncast.conns[2].token], [2, 'tok-2']);
    await relay.flush();
    for (const s of events.filter((e) => e.event_type === 'openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](s.payload), JSON.stringify(schemaOf['openre.chat.status'].errors));
    relay.stopAll();
    await owncast.close();
});

t('a silent server is given up in plain words; an address that is not public is never asked', async () => {
    const quiet = await fakeOwncast({ quiet: true });
    const closed = [];
    createOwncastDriver({ ...fakeNet, answerMs: 50 }).connect(quiet.room, { open() { throw new Error('not in'); }, line() {}, deleted() {}, closed: (w) => closed.push(w) });
    await waitFor(() => closed.length, { what: 'given up' });
    assert.deepStrictEqual(closed, ['Owncast chat did not answer in time.']);
    await quiet.close();

    const owncast = await fakeOwncast();
    const said = [];
    const on = { open() {}, line() {}, deleted() {}, closed: (w) => said.push(['closed', w]), ended: (w) => said.push(['ended', w]) };
    // The name resolves to loopback and the real rule is in force: refused before any request.
    createOwncastDriver({ lookup: toLoopback, tls: false }).connect(owncast.room, on);
    createOwncastDriver({ ...fakeNet, isAllowed: undefined }).connect('https://10.0.0.8', on);
    await waitFor(() => said.length === 2, { what: 'both refused' });
    assert.deepStrictEqual(said.sort(), [['closed', 'This Owncast address is not a public server, so its chat is not read.'],
        ['ended', 'This Owncast address is not a public https server, so its chat is not read.']]);
    assert.deepStrictEqual([owncast.signups.length, owncast.conns.length], [0, 0]);
    await owncast.close();
});

t.run();
