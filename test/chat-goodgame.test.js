'use strict';
// GoodGame chat (server/chat/goodgame.js): a GoodGame destination saved with its channel name, read as a guest over a
// fake GoodGame on loopback (its API v4 stream lookup and its chat protocol v2 socket; never the real one). The shapes
// are protocol2.md's own examples with made-up people: the join, lines with rights and smiles, a line a moderator took
// away, another channel's lines, a server that will not have us, and a channel that does not exist.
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
const { driversFor, readsFor, CHAT_PLATFORMS } = require('../server/chat');
const { createGoodGameDriver, parseSmiles, channelKey } = require('../server/chat/goodgame');

const t = suite('chat-goodgame');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}

/** GoodGame on loopback: /api/4/streams/<key> answers `channels`, the socket welcomes, joins and `refuse`s if asked. */
async function fakeGoodGame({ channels = { Streamer_A: 15365 }, refuse = false } = {}) {
    const asked = [];
    const conns = [];
    const server = http.createServer((req, res) => {
        asked.push(req.url);
        const key = decodeURIComponent(req.url.replace(/^\/api\/4\/streams\//, ''));
        if (!(key in channels)) return res.writeHead(404).end();
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: channels[key], key, title: 'a stream', viewers: 3 }));
    });
    const wss = new WebSocketServer({ server, path: '/chat2/' });
    wss.on('connection', (ws) => {
        const c = { ws, got: [], send: (type, data) => ws.send(JSON.stringify({ type, data })) };
        conns.push(c);
        ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            c.got.push(m);
            if (m.type !== 'join') return;
            if (refuse) return c.send('error', { channel_id: m.data.channel_id, errorMsg: 'Канал недоступен' });
            c.send('success_join', { channel_id: m.data.channel_id, channel_name: 'a stream', channel_streamer: { id: 77, name: 'Streamer_A' }, user_id: '0', name: '', access_rights: 0 });
        });
        c.send('welcome', { protocolVersion: 2 });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    return { asked, conns, api: `http://127.0.0.1:${port}/api/4/streams`, url: `ws://127.0.0.1:${port}/chat2/`,
        close: () => new Promise((r) => { for (const c of conns) c.ws.terminate(); wss.close(); server.close(r); }) };
}
const said = (user_id, user_name, message_id, text, extra = {}) => ['message', { channel_id: '15365', user_id, user_name, user_rights: 0, premium: 0,
    staff: 0, color: 'silver', icon: 'none', role: '', mobile: 0, message_id, timestamp: 1798761600, text, ...extra }];
const U = (c) => c.repeat(26);
const target = (room) => ({ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'goodgame', room });

t('smiles keep their names and places; a channel name is what goodgame.ru/<name> says', () => {
    assert.deepStrictEqual(parseSmiles('Streamer_A, :panic: &amp; :thup::thup: no:'), {
        text: 'Streamer_A, panic & thupthup no:',
        emotes: [{ id: 'panic', name: 'panic', start: 12, end: 16 }, { id: 'thup', name: 'thup', start: 20, end: 23 }, { id: 'thup', name: 'thup', start: 24, end: 27 }],
    });
    assert.deepStrictEqual(parseSmiles('привет 😀 :peka:').emotes, [{ id: 'peka', name: 'peka', start: 9, end: 12 }], 'places count code points');
    assert.strictEqual(channelKey(' Streamer_A '), 'Streamer_A');
    for (const bad of ['', 'goodgame.ru/x', 'a b', 'x'.repeat(41), '../api']) assert.strictEqual(channelKey(bad), null, bad);
});

t('a GoodGame destination keeps its channel name; its chat is read only when asked, and an older custom one is GoodGame still', async () => {
    assert.strictEqual(catalogue.can('goodgame', 'chat_read'), true);
    assert.strictEqual(catalogue.can('goodgame', 'chat_write'), false, 'reading only');
    assert.ok(CHAT_PLATFORMS.includes('goodgame'), 'its chat switch is on the stream page');
    assert.deepStrictEqual(Object.keys(driversFor(load({}).chat.platforms, silent)), ['twitch'], 'off by default');
    assert.deepStrictEqual(readsFor(load({ OPENRE_CHAT_PLATFORMS: 'goodgame' })), ['goodgame']);
    assert.strictEqual(driversFor(['goodgame'], silent).goodgame.platform, 'goodgame');
    const rt = await runtime();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'goodgame', server_url: 'rtmp://msk.goodgame.ru:1940/live', channel_ref: ' Streamer_A ' });
    assert.deepStrictEqual([d.platform, d.channel_ref, d.chat_read], ['goodgame', 'Streamer_A', false]);
    for (const bad of ['https://goodgame.ru/Streamer_A', 'a b']) {
        await assert.rejects(rt.store.outputs.updateDestination(d.id, { channel_ref: bad }), /channel_ref for goodgame is the channel name/, bad);
    }
    assert.strictEqual(catalogue.entryOfDestination({ platform: 'custom', server_url: 'rtmp://msk.goodgame.ru:1940/live' }).id, 'goodgame');
    assert.strictEqual(catalogue.entryOfDestination({ platform: 'custom', server_url: 'rtmps://live.twitch.tv/app' }), null, 'another platform\'s server stays custom');
});

t('a GoodGame chat is read as a guest: lines with rights, smiles and the streamer, another channel never, a line taken away, nothing logged', async () => {
    const gg = await fakeGoodGame();
    const events = [];
    const logged = [];
    const log = { info: (...a) => logged.push(a.join(' ')), warn: (...a) => logged.push(a.join(' ')), error: (...a) => logged.push(a.join(' ')) };
    const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { goodgame: createGoodGameDriver({ api: gg.api, url: gg.url }) }, log });
    relay.sync([target('Streamer_A')]);
    await waitFor(() => relay.status()[0].state === 'connected', { what: 'connected' });
    const c = gg.conns[0];
    assert.deepStrictEqual(c.got, [{ type: 'join', data: { channel_id: '15365', hidden: false, mobile: false, reload: false } }], 'no auth: a guest, one join');
    c.send(...said(162675, 'viewer_one', 1693043578692, 'Streamer_A, :panic: &lt;3', { premium: 1 }));
    c.send(...said(500, 'helper_two', 1693043578693, 'gone soon', { user_rights: 10, color: 'none' }));
    c.send(...said(77, 'Streamer_A', 1693043578694, 'hello all', { user_rights: 20 }));
    c.send(...said(9, 'elsewhere', 1693043578695, 'another channel', { channel_id: '5' }));
    c.send('remove_message', { channel_id: '5', message_id: 1693043578692, adminName: 'x' });
    c.send('remove_message', { channel_id: '163568', message_id: 1693043578693, adminName: 'x' });
    c.send('remove_message', { channel_id: '15365', message_id: 1693043578693, adminName: 'helper_two' });
    await waitFor(() => events.some((e) => e.event_type === 'openre.chat.deleted'), { what: 'a line taken away' });
    await relay.flush();
    const lines = events.filter((e) => e.event_type === 'openre.chat.message');
    for (const l of lines) assert.ok(schemaOf['openre.chat.message'](l.payload), JSON.stringify(schemaOf['openre.chat.message'].errors));
    assert.deepStrictEqual(lines.map((l) => l.subject.id), ['goodgame:1693043578692', 'goodgame:1693043578693', 'goodgame:1693043578694'], 'only this channel');
    const [a, b, s] = lines.map((l) => l.payload);
    assert.deepStrictEqual([a.text, a.emotes, a.writer.id, a.writer.name, a.writer.color, a.writer.badges, a.writer.owner, a.born_at, a.room],
        ['Streamer_A, panic <3', [{ id: 'panic', name: 'panic', start: 12, end: 16 }], '162675', 'viewer_one', 'silver', [{ id: 'premium', version: null }], false, '2027-01-01T00:00:00.000Z', 'Streamer_A']);
    assert.deepStrictEqual([b.writer.badges, b.writer.color, s.writer.badges, s.writer.owner], [[{ id: 'stream_moder', version: null }], null, [{ id: 'streamer', version: null }], true]);
    const gone = events.filter((e) => e.event_type === 'openre.chat.deleted');
    for (const g of gone) assert.ok(schemaOf['openre.chat.deleted'](g.payload), JSON.stringify(schemaOf['openre.chat.deleted'].errors));
    assert.deepStrictEqual(gone.map((g) => g.payload.ids), [['1693043578693']], 'only this channel\'s');
    // GoodGame restarts: the relay comes back after its pause without asking for the channel again.
    c.ws.terminate();
    await waitFor(() => relay.status()[0].state === 'reconnecting', { what: 'reconnecting' });
    relay.stopAll();
    await relay.flush();
    for (const e of events.filter((x) => x.event_type === 'openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](e.payload), JSON.stringify(schemaOf['openre.chat.status'].errors));
    assert.deepStrictEqual(gg.asked, ['/api/4/streams/Streamer_A']);
    assert.ok(!logged.some((x) => /panic|gone soon|hello all/.test(x)), 'no line is logged');
    await gg.close();
});

t('the channel is asked once a process; a refusal is said and tried again, a channel that does not exist is not', async () => {
    const gg = await fakeGoodGame({ refuse: true });
    const driver = createGoodGameDriver({ api: gg.api, url: gg.url });
    const got = [];
    const on = { open: () => got.push(['open']), line() {}, deleted() {}, closed: (w) => got.push(['closed', w]), ended: (w) => got.push(['ended', w]) };
    driver.connect('Streamer_A', on);
    await waitFor(() => got.length === 1, { what: 'refused' });
    driver.connect('Streamer_A', on);
    await waitFor(() => got.length === 2, { what: 'refused again' });
    assert.deepStrictEqual(got, [['closed', 'GoodGame chat did not let us in (Канал недоступен).'], ['closed', 'GoodGame chat did not let us in (Канал недоступен).']]);
    assert.deepStrictEqual(gg.asked, ['/api/4/streams/Streamer_A'], 'its id is kept');
    got.length = 0;
    driver.connect('nobody_here', on);
    driver.connect('not a name', on);
    await waitFor(() => got.length === 2, { what: 'both stopped' });
    assert.deepStrictEqual(got.sort(), [['ended', 'GoodGame has no channel by this name.'], ['ended', 'This is not a GoodGame channel name, so its chat is not read.']]);
    assert.strictEqual(gg.conns.length, 2, 'no socket for either');
    await gg.close();
});

t.run();
