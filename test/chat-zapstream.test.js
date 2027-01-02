'use strict';
// zap.stream chat (server/chat/zapstream.js): a zap.stream destination saved with its stream's naddr, read from two
// fake Nostr relays on loopback (NIP-01 REQ/EVENT/EOSE; never a real relay). The events are NIP-53's and NIP-30's own
// example shapes, signed with made-up keys: lines with custom emoji, the same line from both relays, another stream's
// line, a forged one, the host, a profile, a deletion by the line's author and one by somebody else.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { runtime, bootApi, request, userToken, suite, silent, waitFor, OWNER, ROOT } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');
const { load } = require('../server/config');
const catalogue = require('../server/catalogue');
const { createChatRelay } = require('../server/chat/relay');
const { driversFor, readsFor, CHAT_PLATFORMS, WRITES } = require('../server/chat');
const { createZapStreamDriver, parseNaddr, encodeNaddr, zapRoom, emojify } = require('../server/chat/zapstream');
const { signWith } = require('../server/live-post/nostr');
const { schnorr } = require('@noble/curves/secp256k1');

const t = suite('chat-zapstream');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}

const key = (c) => c.repeat(64);
const pub = (sk) => Buffer.from(schnorr.getPublicKey(sk)).toString('hex');
const SERVICE = key('1'); // the stream event's author (zap.stream's own key)
const HOST = key('2');
const VIEWER = key('3');
const OTHER = key('4');
const D = 'demo-cf-stream'; // NIP-53's example
const ADDR = `30311:${pub(SERVICE)}:${D}`;
const NOW = 1798761600; // 2027-01-01T00:00:00Z
const ev = (sk, kind, tags, content = '', at = NOW + 1) => signWith(sk, { kind, created_at: at, tags, content });
const U = (c) => c.repeat(26);
const target = (room) => ({ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'zap-stream', room });

/** A NIP-01 relay on loopback: keeps what it is sent (`got`), answers each REQ with EOSE; `push` sends an event to every socket. */
async function fakeRelay() {
    const conns = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
        const c = { ws, got: [] };
        conns.push(c);
        ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            c.got.push(m);
            if (m[0] === 'REQ') ws.send(JSON.stringify(['EOSE', m[1]]));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { conns, url: `ws://127.0.0.1:${server.address().port}`,
        push: (sub, e) => { for (const c of conns) c.ws.send(JSON.stringify(['EVENT', sub, e])); },
        close: () => new Promise((r) => { for (const c of conns) c.ws.terminate(); wss.close(); server.close(r); }) };
}

t('an naddr is read as NIP-19 says; saved with the public wss relays that fit 200 characters', () => {
    const relays = ['wss://relay.example.org', 'wss://nos.example.net/'];
    const naddr = encodeNaddr({ author: pub(SERVICE), d: D, relays });
    assert.deepStrictEqual(parseNaddr(naddr), { d: D, relays: ['wss://relay.example.org', 'wss://nos.example.net'], author: pub(SERVICE), kind: 30311 });
    for (const same of [`nostr:${naddr}`, `https://zap.stream/${naddr}`, ` ${naddr.toUpperCase()} `]) assert.strictEqual(parseNaddr(same).d, D, same);
    const withPrivate = encodeNaddr({ author: pub(SERVICE), d: D, relays: ['ws://relay.example.org', 'wss://localhost', 'wss://10.0.0.1', ...relays] });
    assert.deepStrictEqual(parseNaddr(withPrivate).relays, ['wss://relay.example.org', 'wss://nos.example.net'], 'no ws://, no private host');
    const long = encodeNaddr({ author: pub(SERVICE), d: D, relays: ['wss://relay.example.org', 'wss://a-much-longer-relay-name.example.net', 'wss://third.example.com'] });
    assert.ok(long.length > 200);
    const room = zapRoom(long);
    assert.ok(room.length <= 200);
    assert.deepStrictEqual(parseNaddr(room).relays, ['wss://relay.example.org'], 'the first relays that fit');
    const bad = naddr.slice(0, -1) + (naddr.endsWith('q') ? 'p' : 'q');
    for (const x of [bad, encodeNaddr({ kind: 30023, author: pub(SERVICE), d: D, relays }), encodeNaddr({ author: pub(SERVICE), d: D }),
        'https://zap.stream/p/npub1xyz', 'naddr1', '']) assert.strictEqual(zapRoom(x), null, x);
    assert.deepStrictEqual(emojify('hi :wave: :nope: 😀 :wave:', [['emoji', 'wave', 'https://emoji.example.org/wave.png'], ['emoji', 'bad', 'http://x/y.png']]), {
        text: 'hi wave :nope: 😀 wave',
        emotes: [{ id: 'https://emoji.example.org/wave.png', name: 'wave', start: 3, end: 6 }, { id: 'https://emoji.example.org/wave.png', name: 'wave', start: 17, end: 20 }],
    }, 'only shortcodes with an emoji tag; places in code points');
});

t('a zap.stream destination keeps its naddr; its chat is read only when asked, and may be written', async () => {
    assert.strictEqual(catalogue.can('zap-stream', 'chat_read'), true);
    assert.strictEqual(catalogue.can('zap-stream', 'chat_write'), true, 'with the Nostr signer\'s sign_event:1311 (chat-zapstream-write.test.js)');
    assert.ok(CHAT_PLATFORMS.includes('zap-stream') && WRITES.includes('zap-stream'));
    assert.deepStrictEqual(Object.keys(driversFor(load({}).chat.platforms, silent)), ['twitch'], 'off by default');
    assert.deepStrictEqual(readsFor(load({ OPENRE_CHAT_PLATFORMS: 'zap-stream' })), ['zap-stream']);
    const rt = await runtime();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const naddr = encodeNaddr({ author: pub(SERVICE), d: D, relays: ['wss://relay.example.org'] });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'zap-stream', server_url: 'rtmp://ingest.example.org/live', channel_ref: `https://zap.stream/${naddr}` });
    assert.deepStrictEqual([d.platform, d.channel_ref, d.chat_read], ['zap-stream', naddr, false]);
    for (const bad of [encodeNaddr({ author: pub(SERVICE), d: D, relays: ['wss://localhost'] }), 'npub1abc']) {
        await assert.rejects(rt.store.outputs.updateDestination(d.id, { channel_ref: bad }), /channel_ref for zap-stream is the stream's address/, bad);
    }
});

t('lines come from every relay once, signed, with emoji and the host; a profile names later lines; only the author deletes', async () => {
    const [r1, r2] = [await fakeRelay(), await fakeRelay()];
    const events = [];
    const logged = [];
    const log = { info: (...a) => logged.push(a.join(' ')), warn: (...a) => logged.push(a.join(' ')), error: (...a) => logged.push(a.join(' ')) };
    const driver = createZapStreamDriver({ tls: false, isAllowed: () => true, clock: { now: () => NOW * 1000 }, whoMs: 20 });
    const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => { events.push(e); } }, drivers: { 'zap-stream': driver }, log });
    const room = encodeNaddr({ author: pub(SERVICE), d: D, relays: [r1.url, r2.url] });
    relay.sync([target(room)]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    await waitFor(() => r1.conns.length && r2.conns.length, { what: 'both relays' });
    assert.deepStrictEqual(r1.conns[0].got, [['REQ', 'chat', { kinds: [1311], '#a': [ADDR], since: NOW }, { kinds: [30311], authors: [pub(SERVICE)], '#d': [D] }]]);
    const live = ev(SERVICE, 30311, [['d', D], ['status', 'live'], ['p', pub(HOST), '', 'Host']], '', NOW);
    const hello = ev(VIEWER, 1311, [['a', ADDR, '', 'root'], ['emoji', 'zap', 'https://emoji.example.org/zap.png']], 'Zaps to live streams is beautiful :zap:');
    r1.push('chat', live);
    r1.push('chat', hello);
    r2.push('chat', hello);
    r1.push('chat', ev(OTHER, 1311, [['a', `30311:${pub(SERVICE)}:another`]], 'another stream'));
    r1.push('chat', { ...ev(OTHER, 1311, [['a', ADDR]], 'said'), content: 'forged' });
    r2.push('chat', ev(HOST, 1311, [['a', ADDR], ['e', hello.id]], 'thanks!'));
    await waitFor(() => r1.conns[0].got.length === 2, { what: 'the writers asked for' });
    assert.deepStrictEqual(r1.conns[0].got[1], ['REQ', 'who', { kinds: [0], authors: [pub(VIEWER), pub(HOST)] }, { kinds: [5], authors: [pub(VIEWER), pub(HOST)], since: NOW }]);
    r1.push('who', ev(VIEWER, 0, [], JSON.stringify({ name: 'viewer_one', picture: 'https://pics.example.org/v.png' })));
    const again = ev(VIEWER, 1311, [['a', ADDR]], 'again', NOW + 2);
    r1.push('chat', again);
    // The line first (a deletion that comes before its line is the next test's).
    await waitFor(() => events.some((e) => e.subject.id === `zap-stream:${again.id}`), { what: 'the line to take away' });
    r2.push('who', ev(OTHER, 5, [['e', again.id], ['k', '1311']]));
    r2.push('who', ev(VIEWER, 5, [['e', again.id], ['k', '1311']]));
    r1.push('who', ev(VIEWER, 5, [['e', again.id], ['k', '1311']], '', NOW + 3));
    await waitFor(() => events.some((e) => e.event_type === 'openre.chat.deleted'), { what: 'a line taken away' });
    await relay.flush();
    const lines = events.filter((e) => e.event_type === 'openre.chat.message');
    for (const l of lines) assert.ok(schemaOf['openre.chat.message'](l.payload), JSON.stringify(schemaOf['openre.chat.message'].errors));
    assert.deepStrictEqual(lines.map((l) => l.subject.id), [`zap-stream:${hello.id}`, `zap-stream:${lines[1].payload.id}`, `zap-stream:${again.id}`], 'once each, this stream\'s, signed');
    const [a, b, c] = lines.map((l) => l.payload);
    assert.deepStrictEqual([a.text, a.emotes, a.writer.id, a.writer.owner, a.born_at, a.room],
        ['Zaps to live streams is beautiful zap', [{ id: 'https://emoji.example.org/zap.png', name: 'zap', start: 34, end: 36 }], pub(VIEWER), false, '2027-01-01T00:00:01.000Z', room]);
    assert.match(a.writer.name, /^npub1.{11}…$/, 'no profile yet: the start of the npub');
    assert.deepStrictEqual([b.text, b.writer.owner, b.reply_to], ['thanks!', true, hello.id], 'the Host is the streamer');
    assert.deepStrictEqual([c.writer.name, c.writer.picture], ['viewer_one', 'https://pics.example.org/v.png']);
    const gone = events.filter((e) => e.event_type === 'openre.chat.deleted');
    for (const g of gone) assert.ok(schemaOf['openre.chat.deleted'](g.payload), JSON.stringify(schemaOf['openre.chat.deleted'].errors));
    assert.deepStrictEqual(gone.map((g) => g.payload.ids), [[again.id]], 'by its author only, once');
    // One relay going away is nothing; both, and the relay reconnects after its pause.
    r1.conns[0].ws.terminate();
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(relay.status()[0].state, 'connected');
    r2.conns[0].ws.terminate();
    await waitFor(() => relay.status()[0].state === 'reconnecting', { what: 'reconnecting' });
    relay.stopAll();
    await relay.flush();
    for (const e of events.filter((x) => x.event_type === 'openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](e.payload), JSON.stringify(schemaOf['openre.chat.status'].errors));
    assert.ok(!logged.some((x) => /beautiful|thanks|again/.test(x)), 'no line is logged');
    await r1.close();
    await r2.close();
});

// Review of 5d781e84 (C2): a deletion from a faster relay can come before its line from a slower one.
t('delete-before-line: the author\'s deletion that comes first keeps the line away; another\'s, or a forged one, does not', async () => {
    const [r1, r2] = [await fakeRelay(), await fakeRelay()];
    const got = [];
    const on = { open() {}, line: (l) => got.push(['line', l.text]), deleted: (d) => got.push(['deleted', d.ids]), closed() {}, ended() {} };
    const driver = createZapStreamDriver({ tls: false, isAllowed: () => true, clock: { now: () => NOW * 1000 }, whoMs: 5 });
    const h = driver.connect(encodeNaddr({ author: pub(SERVICE), d: D, relays: [r1.url, r2.url] }), on);
    await waitFor(() => r1.conns.length && r2.conns.length, { what: 'both relays' });
    const marks = { n: 0 };
    // A line on the same socket after the others: once it is here, the relay's earlier events were read.
    const mark = async (r) => { const m = `mark ${++marks.n}`; r.push('chat', ev(HOST, 1311, [['a', ADDR]], m, NOW + 10 + marks.n)); await waitFor(() => got.some((g) => g[1] === m), { what: m }); };
    r1.push('chat', ev(VIEWER, 1311, [['a', ADDR]], 'hello'));
    await waitFor(() => got.length === 1, { what: 'hello' });
    await waitFor(() => r1.conns[0].got.some((m) => m[1] === 'who'), { what: 'the who subscription' });
    const again = ev(VIEWER, 1311, [['a', ADDR]], 'again', NOW + 2);
    const kept = ev(VIEWER, 1311, [['a', ADDR]], 'kept', NOW + 3);
    const forgedFor = ev(VIEWER, 1311, [['a', ADDR]], 'not forged away', NOW + 4);
    r2.push('who', ev(VIEWER, 5, [['e', again.id], ['k', '1311']], '', NOW + 5));
    r2.push('who', ev(OTHER, 5, [['e', kept.id], ['k', '1311']], '', NOW + 5));
    r2.push('who', { ...ev(VIEWER, 5, [['e', forgedFor.id], ['k', '1311']], '', NOW + 5), created_at: NOW + 6 });
    await mark(r2);
    r1.push('chat', again);
    r1.push('chat', kept);
    r1.push('chat', forgedFor);
    await mark(r1);
    r2.push('chat', again);
    r2.push('who', ev(VIEWER, 5, [['e', again.id], ['k', '1311']], '', NOW + 7));
    await mark(r2);
    assert.deepStrictEqual(got.filter((g) => !/^mark /.test(g[1])), [['line', 'hello'], ['line', 'kept'], ['line', 'not forged away']],
        'again never shows, from either relay, and is not taken away again; another author\'s or a forged deletion keeps the line');
    h.close();
    await r1.close();
    await r2.close();
});

// Review of 63efe7e5 (C3): one NIP-09 deletion may name more lines than an openre.chat.deleted carries (100).
t('delete-101: one deletion naming 101 lines, from both relays, takes all 101 away once, in events of at most 100', async () => {
    for (const n of [101, 100]) {
        const [r1, r2] = [await fakeRelay(), await fakeRelay()];
        const events = [];
        const driver = createZapStreamDriver({ tls: false, isAllowed: () => true, clock: { now: () => NOW * 1000 }, whoMs: 5 });
        const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => { events.push(e); } }, drivers: { 'zap-stream': driver }, log: silent });
        relay.sync([target(encodeNaddr({ author: pub(SERVICE), d: D, relays: [r1.url, r2.url] }))]);
        await waitFor(() => relay.status()[0].state === 'connected' && r1.conns.length && r2.conns.length, { what: 'both relays' });
        const lines = Array.from({ length: n }, (_, i) => ev(VIEWER, 1311, [['a', ADDR]], `line ${i}`, NOW + 1 + i));
        for (const l of lines) { r1.push('chat', l); r2.push('chat', l); }
        const said = (text) => events.some((e) => e.event_type === 'openre.chat.message' && e.payload.text === text);
        const mark = async (r, m) => { r.push('chat', ev(HOST, 1311, [['a', ADDR]], m, NOW + 500)); await waitFor(() => said(m), { what: m }); };
        await mark(r1, 'mark 1');
        await mark(r2, 'mark 2');
        const del = ev(VIEWER, 5, [...lines.map((l) => ['e', l.id]), ['e', lines[0].id], ['k', '1311']], '', NOW + 400);
        r1.push('who', del);
        r2.push('who', del);
        await mark(r1, 'mark 3');
        await mark(r2, 'mark 4');
        await relay.flush();
        assert.strictEqual(events.filter((e) => e.event_type === 'openre.chat.message' && /^line /.test(e.payload.text)).length, n, 'each line once');
        const gone = events.filter((e) => e.event_type === 'openre.chat.deleted');
        for (const g of gone) assert.ok(schemaOf['openre.chat.deleted'](g.payload), JSON.stringify(schemaOf['openre.chat.deleted'].errors));
        assert.deepStrictEqual(gone.map((g) => g.payload.ids.length), n > 100 ? [100, 1] : [100], `${n} lines: batches of at most 100`);
        const ids = gone.flatMap((g) => g.payload.ids);
        assert.deepStrictEqual(ids.slice().sort(), lines.map((l) => l.id).sort(), `all ${n} taken away, each once, the second relay's copy nothing`);
        relay.stopAll();
        await relay.flush();
        await r1.close();
        await r2.close();
    }
});

// Review of 5d781e84 (C1): the form's channel field let a browser cut a pasted naddr with three relays (252) to 200.
t('long-form-paste: the stream address pasted in the form is kept whole and saved as a room that fits 200', async () => {
    const api = await bootApi();
    try {
        const token = userToken({ subjectId: OWNER });
        const cookie = `ov_token=${token}`;
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /<input type="radio" name="platform" value="zap-stream"/);
        const max = Number(/name="channel_ref" maxlength="(\d+)"/.exec(page.text)[1]);
        const long = encodeNaddr({ author: pub(SERVICE), d: D, relays: ['wss://relay.example.org', 'wss://a-much-longer-relay-name.example.net', 'wss://third.example.com'] });
        const one = encodeNaddr({ author: pub(SERVICE), d: D, relays: ['wss://relay.example.org'] });
        assert.strictEqual(long.length, 252);
        assert.strictEqual(one.length, 142);
        const post = (pasted) => request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { platform: 'zap-stream', server_url: 'rtmp://ingest.example.org/live',
            stream_key: 'sk_zap_1111', channel_ref: [...pasted].slice(0, max).join(''), quality_preset: 'auto', enabled: '1', auto_start: '1', _csrf: csrfFor(token) } });
        for (const pasted of [long, `https://zap.stream/${long}`, one]) {
            const res = await post(pasted);
            assert.strictEqual(res.status, 303, `${pasted.length} characters pasted, as a browser keeps them (maxlength ${max}): ${res.text}`);
        }
        const saved = (await api.rt.store.outputs.destinations(def.id)).map((d) => d.channel_ref);
        assert.deepStrictEqual(saved.map((r) => r.length), [142, 142, 142], 'saved within 200');
        assert.deepStrictEqual(saved, [one, one, one], 'the first relay that fits, the stream\'s own address');
        await assert.rejects(api.rt.store.outputs.createDestination(def.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'x'.repeat(65) }), /channel_ref for twitch/,
            'the other platforms keep their own lengths in the store');
    } finally { await api.close(); }
});

t('an address without a relay we may open is stopped, not tried again; a relay that refuses is said', async () => {
    const driver = createZapStreamDriver({ tls: false, isAllowed: (ip) => ip === '127.0.0.1' });
    const got = [];
    const on = { open: () => got.push(['open']), line() {}, deleted() {}, closed: (w) => got.push(['closed', w]), ended: (w) => got.push(['ended', w]) };
    driver.connect(encodeNaddr({ author: pub(SERVICE), d: D, relays: ['wss://relay.example.org'] }), on);
    await waitFor(() => got.length === 1, { what: 'stopped' });
    assert.deepStrictEqual(got, [['ended', 'This is not a zap.stream address with its relays, so its chat is not read.']], 'a relay that is not ws:// on an allowed address here (wss on a public host in production) is never opened');
    got.length = 0;
    const refusing = await fakeRelay();
    const h = driver.connect(encodeNaddr({ author: pub(SERVICE), d: D, relays: [refusing.url] }), on);
    await waitFor(() => refusing.conns.length, { what: 'a socket' });
    refusing.conns[0].ws.send(JSON.stringify(['CLOSED', 'chat', 'restricted: paid relay']));
    await waitFor(() => got.length === 2, { what: 'refused' });
    assert.deepStrictEqual(got, [['open'], ['closed', 'The Nostr relay would not send this chat (restricted: paid relay).']]);
    h.close();
    await refusing.close();
});

t('replay-after-reconnect: a relay that ignores since brings no line from before we connected, so a reconnect says none twice', async () => {
    // A relay that answers every REQ with all it keeps of this chat, since or not (NIP-01 asks relays to honour it).
    const kept = [];
    const conns = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
        conns.push(ws);
        ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            if (m[0] !== 'REQ') return;
            if (m[1] === 'chat') for (const e of kept) ws.send(JSON.stringify(['EVENT', 'chat', e]));
            ws.send(JSON.stringify(['EOSE', m[1]]));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const clock = { t: NOW * 1000, now: () => clock.t };
    const events = [];
    const driver = createZapStreamDriver({ tls: false, isAllowed: () => true, clock });
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { 'zap-stream': driver }, clock, log: silent });
    kept.push(ev(VIEWER, 1311, [['a', ADDR]], 'an hour before we came', NOW - 3600));
    relay.sync([target(encodeNaddr({ author: pub(SERVICE), d: D, relays: [`ws://127.0.0.1:${server.address().port}`] }))]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    const hello = ev(VIEWER, 1311, [['a', ADDR]], 'hello', NOW);
    kept.push(hello);
    for (const ws of conns) ws.send(JSON.stringify(['EVENT', 'chat', hello]));
    await waitFor(() => events.some((e) => e.subject.id === `zap-stream:${hello.id}`), { what: 'hello' });
    // A minute on, the relay drops us; the next connection asks since then, and is answered with everything again.
    clock.t += 60000;
    for (const ws of conns.splice(0)) ws.terminate();
    await waitFor(() => events.some((e) => e.event_type === 'openre.chat.status' && e.payload.state === 'reconnecting'), { what: 'reconnecting' });
    await waitFor(() => relay.status()[0].state === 'connected' && conns.length === 1, { what: 'connected again' });
    const after = ev(VIEWER, 1311, [['a', ADDR]], 'after the reconnect', NOW + 61);
    conns[0].send(JSON.stringify(['EVENT', 'chat', after]));
    await waitFor(() => events.some((e) => e.subject.id === `zap-stream:${after.id}`), { what: 'a line after it' });
    relay.stopAll();
    await relay.flush();
    assert.deepStrictEqual(events.filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload.text), ['hello', 'after the reconnect'],
        'never the line from before, and hello once');
    for (const ws of conns) ws.terminate();
    wss.close();
    await new Promise((r) => server.close(r));
});

t.run();
