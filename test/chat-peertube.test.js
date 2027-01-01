'use strict';
// PeerTube chat (server/chat/peertube.js): a PeerTube destination saved with its live's watch address, read over a fake
// PeerTube with the livechat plugin's XMPP WebSocket on loopback (never a real server). An anon joins without history;
// lines, moderators, lines taken back, a name already taken, and no request or socket anywhere but the watch address.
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
const { driversFor, CHAT_PLATFORMS } = require('../server/chat');
const { createPeerTubeDriver, watchAddress, parseXml } = require('../server/chat/peertube');

const t = suite('chat-peertube');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}
const toLoopback = (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
const fakeNet = { lookup: toLoopback, isAllowed: () => true, tls: false };
const UUID = '9c9de5e8-0a1e-484a-b099-e80766180a6d';
const SHORT = 'kkGMgK9ZtnKfYAgnEtQxbv';
const ROOM = `${UUID}@room.tube.test`;
const MUC_USER = 'http://jabber.org/protocol/muc#user';

/**
 * PeerTube with livechat on loopback: the video, its chat's configuration (`config` changes it) and a Prosody that lets
 * an anon in. Records every request and what each socket was sent; `taken` names already in the room.
 */
async function fakePeerTube({ config = {}, taken = [] } = {}) {
    const asked = [];
    const conns = [];
    const server = http.createServer((req, res) => {
        asked.push(req.url);
        const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        if (req.url === `/api/v1/videos/${SHORT}`) return json(200, { uuid: UUID, shortUUID: SHORT, isLive: true });
        if (req.url === `/plugins/livechat/router/api/configuration/room/${UUID}`) {
            return json(200, { isRemoteChat: false, localAnonymousJID: 'anon.tube.test', room: ROOM,
                localWebsocketServiceUrl: '/plugins/livechat/14.0.0/ws/xmpp-websocket', ...config });
        }
        res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server, path: '/plugins/livechat/14.0.0/ws/xmpp-websocket' });
    wss.on('connection', (ws) => {
        const c = { ws, got: [], protocol: ws.protocol, send: (s) => ws.send(s) };
        conns.push(c);
        ws.on('message', (data) => {
            const s = data.toString();
            c.got.push(s);
            const el = parseXml(s);
            if (el.local === 'open') {
                const bound = c.got.some((x) => x.startsWith('<auth'));
                c.send(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="anon.tube.test" id="s${c.got.length}" version="1.0"/>`);
                c.send(bound ? '<stream:features xmlns:stream="http://etherx.jabber.org/streams"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/></stream:features>'
                    : '<stream:features xmlns:stream="http://etherx.jabber.org/streams"><mechanisms xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><mechanism>ANONYMOUS</mechanism></mechanisms></stream:features>');
            } else if (el.local === 'auth') c.send('<success xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/>');
            else if (el.local === 'iq' && el.attrs.id === 'bind') c.send('<iq type="result" id="bind" xmlns="jabber:client"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>x1@anon.tube.test/r</jid></bind></iq>');
            else if (el.local === 'presence') {
                const nick = el.attrs.to.split('/')[1];
                if (taken.includes(nick)) {
                    return c.send(`<presence type="error" from="${ROOM}/${nick}" xmlns="jabber:client"><error type="cancel"><conflict xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></presence>`);
                }
                c.send(`<presence from="${ROOM}/mod" xmlns="jabber:client"><x xmlns="${MUC_USER}"><item affiliation="owner" role="moderator"/></x></presence>`);
                c.send(`<presence from="${ROOM}/${nick}" xmlns="jabber:client"><x xmlns="${MUC_USER}"><item affiliation="none" role="visitor"/><status code="110"/></x></presence>`);
            }
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { asked, conns, room: `https://tube.test:${server.address().port}/w/${SHORT}`,
        close: () => new Promise((r) => { for (const c of conns) c.ws.terminate(); wss.close(); server.close(r); }) };
}
const said = (nick, id, body, extra = '') => `<message type="groupchat" id="o-${id}" from="${ROOM}/${nick}" xmlns="jabber:client"><body>${body}</body><origin-id xmlns="urn:xmpp:sid:0" id="o-${id}"/><stanza-id xmlns="urn:xmpp:sid:0" id="${id}" by="${ROOM}"/><occupant-id xmlns="urn:xmpp:occupant-id:0" id="occ-${nick}"/>${extra}</message>`;

t('the address is a live\'s public https watch page on its own server, or nothing', () => {
    assert.strictEqual(watchAddress(`https://Tube.Example.org/videos/watch/${UUID.toUpperCase()}?start=10`), `https://tube.example.org/w/${UUID}`);
    assert.strictEqual(watchAddress(`https://tube.example.org:8443/w/${SHORT}/`), `https://tube.example.org:8443/w/${SHORT}`);
    for (const bad of [`http://tube.example.org/w/${SHORT}`, `https://tube.example.org/w/p/${SHORT}`, 'https://tube.example.org/', `https://me:pw@tube.example.org/w/${SHORT}`,
        `https://10.0.0.8/w/${SHORT}`, `https://[::1]/w/${SHORT}`, `https://localhost/w/${SHORT}`, `https://tube.local/w/${SHORT}`, 'https://tube.example.org/w/not-an-id!']) {
        assert.strictEqual(watchAddress(bad), null, bad);
    }
    assert.strictEqual(parseXml('<a><b></a>'), null, 'not one whole element');
    assert.strictEqual(parseXml('<!DOCTYPE x><a/>'), null, 'no DTD');
});

t('a PeerTube destination keeps its watch address; its chat is read only when asked and allowed', async () => {
    assert.strictEqual(catalogue.can('peertube', 'chat_read'), true);
    assert.strictEqual(catalogue.can('peertube', 'chat_write'), false, 'reading only');
    assert.ok(CHAT_PLATFORMS.includes('peertube'), 'its chat switch is on the stream page');
    assert.deepStrictEqual(Object.keys(driversFor(['twitch'], silent)), ['twitch'], 'off by default');
    assert.strictEqual(driversFor(['peertube'], silent).peertube.platform, 'peertube');
    const rt = await runtime();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'peertube', server_url: 'rtmps://tube.example.org:1936/live',
        channel_ref: `https://Tube.example.org/videos/watch/${UUID}` });
    assert.deepStrictEqual([d.platform, d.channel_ref, d.chat_read], ['peertube', `https://tube.example.org/w/${UUID}`, false]);
    for (const bad of [`http://tube.example.org/w/${SHORT}`, `https://192.168.1.5/w/${SHORT}`, 'https://tube.example.org', `https://${'a'.repeat(170)}.example.org/w/${UUID}`]) {
        await assert.rejects(rt.store.outputs.updateDestination(d.id, { channel_ref: bad }), /channel_ref for peertube is the watch address/, bad);
    }
});

t('a PeerTube chat is read as an anon: no history, lines and moderators as events, lines taken back, our own never', async () => {
    const tube = await fakePeerTube();
    const events = [];
    const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => { events.push(e); } }, drivers: { peertube: createPeerTubeDriver(fakeNet) }, log: silent });
    const U = (c) => c.repeat(26);
    relay.sync([{ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'peertube', room: tube.room }]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    const c = tube.conns[0];
    assert.strictEqual(c.protocol, 'xmpp');
    assert.ok(c.got[0].includes('to="anon.tube.test"'), 'signs in on the anon host');
    assert.ok(c.got.includes('<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="ANONYMOUS"/>'));
    assert.ok(c.got.some((s) => s.startsWith(`<presence to="${ROOM}/OpenVibe"`) && s.includes('<history maxstanzas="0"/>')), 'named for what it is, without history');
    c.send(`<message type="groupchat" from="${ROOM}/old" xmlns="jabber:client"><body>from before</body><delay xmlns="urn:xmpp:delay" stamp="2027-01-01T09:00:00Z"/></message>`);
    c.send(said('mod', 's-1', 'hi &amp; welcome   all'));
    c.send(said('viewer', 's-2', 'gone soon'));
    c.send(said('OpenVibe', 's-3', 'our own'));
    c.send(said('viewer', 's-4', 'oops'));
    c.send(said('viewer', 's-5', 'a reply', '<reply xmlns="urn:xmpp:reply:0" to="mod" id="s-1"/>'));
    c.send(`<message type="groupchat" from="${ROOM}" xmlns="jabber:client"><retract id="s-2" xmlns="urn:xmpp:message-retract:1"><moderated by="${ROOM}/mod" xmlns="urn:xmpp:message-moderate:1"/></retract></message>`);
    c.send(`<message type="groupchat" from="${ROOM}/viewer" xmlns="jabber:client"><apply-to xmlns="urn:xmpp:fasten:0" id="o-s-4"><retract xmlns="urn:xmpp:message-retract:0"/></apply-to></message>`);
    c.send(`<message type="groupchat" from="${ROOM}/viewer" xmlns="jabber:client"><apply-to xmlns="urn:xmpp:fasten:0" id="s-1"><retract xmlns="urn:xmpp:message-retract:0"/></apply-to></message>`);
    await waitFor(() => events.filter((e) => e.event_type === 'openre.chat.deleted').length === 2, { what: 'two lines taken back' });
    await relay.flush();
    const lines = events.filter((e) => e.event_type === 'openre.chat.message');
    for (const l of lines) assert.ok(schemaOf['openre.chat.message'](l.payload), JSON.stringify(schemaOf['openre.chat.message'].errors));
    assert.deepStrictEqual(lines.map((l) => l.subject.id), ['peertube:s-1', 'peertube:s-2', 'peertube:s-4', 'peertube:s-5'], 'no history, never our own line');
    assert.deepStrictEqual([lines[0].payload.text, lines[0].payload.writer.name, lines[0].payload.writer.id, lines[0].payload.writer.badges],
        ['hi & welcome all', 'mod', 'occ-mod', [{ id: 'moderator', version: null }]]);
    assert.deepStrictEqual([lines[1].payload.writer.badges, lines[3].payload.reply_to, lines[0].payload.room], [[], 's-1', tube.room]);
    const gone = events.filter((e) => e.event_type === 'openre.chat.deleted');
    for (const g of gone) assert.ok(schemaOf['openre.chat.deleted'](g.payload), JSON.stringify(schemaOf['openre.chat.deleted'].errors));
    assert.deepStrictEqual(gone.map((g) => g.payload.ids), [['s-2'], ['s-4']], 'by a moderator, and by its writer; a writer cannot take back another\'s line');
    assert.deepStrictEqual(tube.asked, [`/api/v1/videos/${SHORT}`, `/plugins/livechat/router/api/configuration/room/${UUID}`]);
    relay.stopAll();
    await relay.flush();
    for (const s of events.filter((e) => e.event_type === 'openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](s.payload), JSON.stringify(schemaOf['openre.chat.status'].errors));
    await tube.close();
});

t('a name already taken: once more with a number after it', async () => {
    const tube = await fakePeerTube({ taken: ['OpenVibe'] });
    let open = 0;
    const conn = createPeerTubeDriver(fakeNet).connect(tube.room, { open: () => { open++; }, line() {}, deleted() {}, closed() {}, ended() {} });
    await waitFor(() => open === 1, { what: 'in the room' });
    const joins = tube.conns[0].got.filter((s) => s.startsWith('<presence'));
    assert.strictEqual(joins.length, 2);
    assert.match(joins[1], new RegExp(`to="${ROOM}/OpenVibe-\\d{4}"`));
    conn.close();
    await tube.close();
});

t('a chat elsewhere, closed to anons or on another server\'s socket is said and not retried; a private address is never asked', async () => {
    const cases = [
        [{ localWebsocketServiceUrl: 'wss://elsewhere.example.org/ws' }, 'This PeerTube server\'s chat has no WebSocket of its own, so OpenVibe cannot read it.'],
        [{ localWebsocketServiceUrl: null }, 'This PeerTube server\'s chat has no WebSocket of its own, so OpenVibe cannot read it.'],
        [{ isRemoteChat: true }, 'This live\'s chat is on another PeerTube server: use the watch address on the server the live comes from.'],
        [{ localAnonymousJID: null }, 'This PeerTube chat is closed to anons, so OpenVibe cannot read it.'],
    ];
    for (const [config, want] of cases) {
        const tube = await fakePeerTube({ config });
        const got = [];
        createPeerTubeDriver(fakeNet).connect(tube.room, { open() {}, line() {}, deleted() {}, closed: (w) => got.push(['closed', w]), ended: (w) => got.push(['ended', w]) });
        await waitFor(() => got.length, { what: want });
        assert.deepStrictEqual(got, [['ended', want]]);
        assert.strictEqual(tube.conns.length, 0, 'no socket opened');
        await tube.close();
    }
    const tube = await fakePeerTube();
    const got = [];
    const on = { open() {}, line() {}, deleted() {}, closed: (w) => got.push(['closed', w]), ended: (w) => got.push(['ended', w]) };
    // The name resolves to loopback and the real rule is in force: refused before any request.
    createPeerTubeDriver({ lookup: toLoopback, tls: false }).connect(tube.room, on);
    createPeerTubeDriver({ ...fakeNet, isAllowed: undefined }).connect(`https://10.0.0.8/w/${SHORT}`, on);
    await waitFor(() => got.length === 2, { what: 'both refused' });
    assert.deepStrictEqual(got.sort(), [['closed', 'This PeerTube address is not a public server, so its chat is not read.'],
        ['ended', 'This PeerTube address is not a public https watch page (…/w/…), so its chat is not read.']]);
    assert.deepStrictEqual([tube.asked.length, tube.conns.length], [0, 0]);
    await tube.close();
});

t.run();
