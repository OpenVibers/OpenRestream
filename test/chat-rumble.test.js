'use strict';
// Rumble chat (server/chat/rumble.js): a Rumble destination with its Live Stream API address sealed on it, read over a
// fake Rumble on loopback (never the real one). The answers are the shape of the example in Rumble's help article with
// made-up people: lines Rumble gives no id, the same words twice, lines from before we came, an address Rumble no longer
// takes, then a new one pasted. The address is never shown, logged or in an event.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { runtime, suite, silent, waitFor, OWNER, ROOT } = require('./helpers');
const { load } = require('../server/config');
const catalogue = require('../server/catalogue');
const { createChatRelay } = require('../server/chat/relay');
const { driversFor, readsFor, CHAT_PLATFORMS } = require('../server/chat');
const { createRumbleDriver, rumbleUrl, linesOf, viewersOf } = require('../server/chat/rumble');

const t = suite('chat-rumble');
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}
const toLoopback = (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
const net = { lookup: toLoopback, isAllowed: () => true, tls: false };
const NOW = 1798761600; // 2027-01-01T00:00:00Z
const at = (s) => new Date((NOW + s) * 1000).toISOString().replace('.000Z', '+00:00');
const U = (c) => c.repeat(26);
const said = (username, s, text, badges = []) => ({ username, badges, text, created_on: at(s) });
const rant = (username, s, text, cents) => ({ ...said(username, s, text, ['premium']), expires_on: at(s + 120), amount_cents: cents, amount_dollars: cents / 100 });

/** Rumble's Live Stream API on loopback: answers `chat` (recent_messages) for the key in `keys`, 401 for any other. */
async function fakeRumble() {
    const asked = [];
    const state = { keys: new Set(['first_secret_key']), chat: [], rants: [], watching: 4, live: true, now: NOW };
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        asked.push(u.searchParams.get('key'));
        if (u.pathname !== '/-livestream-api/get-data' || !state.keys.has(u.searchParams.get('key'))) return res.writeHead(401).end();
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            now: state.now, type: 'user', user_id: 'X1', channel_id: null, since: null, max_num_results: 50,
            followers: { num_followers: 2, recent_followers: [] },
            livestreams: state.live ? [{ id: 'v1abc', title: 'a stream', is_live: true, watching_now: state.watching,
                chat: { latest_message: state.chat[state.chat.length - 1] || null, recent_messages: state.chat, recent_rants: state.rants } }] : [],
        }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = (key) => `https://rumble.com:${server.address().port}/-livestream-api/get-data?key=${key}`;
    return { asked, state, url, close: () => new Promise((r) => server.close(r)) };
}

t('an address is Rumble\'s own https one; lines are told apart by livestream, writer, time and text', () => {
    assert.strictEqual(rumbleUrl(' https://rumble.com/-livestream-api/get-data?key=abc '), 'https://rumble.com/-livestream-api/get-data?key=abc');
    assert.ok(rumbleUrl('https://www.rumble.com/-livestream-api/get-data?key=abc'));
    for (const bad of ['', 'http://rumble.com/-livestream-api/get-data?key=a', 'https://rumble.com.example.org/x', 'https://evil.example/rumble.com',
        'https://me:pw@rumble.com/x', 'https://rumble.com/x#y', `https://rumble.com/${'a'.repeat(2000)}`]) assert.strictEqual(rumbleUrl(bad), null, bad);
    const body = { livestreams: [{ id: 'v1', chat: { recent_messages: [said('B_Viewer', 2, 'again'), said('A_Viewer', 1, 'hi', ['admin', 'whale-blue']),
        said('B_Viewer', 2, 'again'), { username: 'C', text: '', created_on: at(3) }, null] } }] };
    const lines = linesOf(body);
    assert.deepStrictEqual(lines.map((l) => [l.writer.name, l.text]), [['A_Viewer', 'hi'], ['B_Viewer', 'again'], ['B_Viewer', 'again']], 'oldest first, empty ones left out');
    assert.deepStrictEqual(lines[0].writer, { id: 'a_viewer', login: 'a_viewer', name: 'A_Viewer', color: null, picture: null, owner: false,
        badges: [{ id: 'admin', version: null }, { id: 'whale-blue', version: null }] });
    assert.strictEqual(lines[0].born_at, (NOW + 1) * 1000);
    assert.match(lines[1].id, /^[A-Za-z0-9_-]{24}$/);
    assert.strictEqual(lines[2].id, `${lines[1].id}.1`, 'the same words in the same second are a second line');
    assert.strictEqual(linesOf(body)[0].id, lines[0].id, 'the same line has the same id every poll');
    assert.notStrictEqual(linesOf({ livestreams: [{ id: 'v2', chat: body.livestreams[0].chat }] })[0].id, lines[0].id, 'another livestream, another line');
});

t('a rant is a line with its amount in paid, once, apart from plain lines; the viewers are what the live ones watch', () => {
    // The shape of the help article's recent_rants: amount_cents and amount_dollars, the rant also in recent_messages.
    const body = { livestreams: [{ id: 'v1', is_live: true, watching_now: 19, chat: {
        recent_messages: [said('A_Viewer', 1, 'hi'), said('B_Viewer', 2, 'Rant Message', ['premium'])],
        recent_rants: [rant('B_Viewer', 2, 'Rant Message', 500), rant('C_Viewer', 3, 'a bit more', 550), { ...rant('D_Viewer', 4, '', 0), amount_dollars: 2 }, rant('E_Viewer', 5, 'none said', 0)] } }] };
    const lines = linesOf(body);
    assert.deepStrictEqual(lines.map((l) => [l.writer.name, l.text, l.paid]), [['A_Viewer', 'hi', undefined],
        ['B_Viewer', 'Rant Message', { kind: 'rant', amount_minor: 500, currency: 'USD' }], ['C_Viewer', 'a bit more', { kind: 'rant', amount_minor: 550, currency: 'USD' }],
        ['D_Viewer', 'Rant', { kind: 'rant', amount_minor: 200, currency: 'USD' }], ['E_Viewer', 'none said', undefined]],
        'the rant is not a plain line too; its own words, the amount in paid (dollars when cents are not given); no amount, no paid, the line still goes');
    assert.deepStrictEqual(lines[1].writer.badges, [{ id: 'rant', version: '500' }, { id: 'premium', version: null }]);
    assert.deepStrictEqual(lines[4].writer.badges[0], { id: 'rant', version: null });
    assert.match(lines[1].id, /^r[A-Za-z0-9_-]{23}$/);
    assert.notStrictEqual(lines[1].id, linesOf({ livestreams: [{ id: 'v1', chat: { recent_messages: [said('B_Viewer', 2, 'Rant Message', ['premium'])] } }] })[0].id, 'a rant is not the plain line\'s id');
    assert.strictEqual(linesOf(body)[1].id, lines[1].id, 'the same rant has the same id every poll');
    assert.deepStrictEqual(viewersOf(body.livestreams), { count: 19, live: true });
    assert.deepStrictEqual(viewersOf([{ is_live: true, watching_now: 3 }, { is_live: true, watching_now: 2 }, { is_live: false, watching_now: 9 }]), { count: 5, live: true }, 'every live one, summed');
    assert.deepStrictEqual(viewersOf([]), { count: 0, live: false }, 'nothing live: 0');
    assert.strictEqual(viewersOf([{ is_live: true }]), null, 'not said: not known');
    assert.strictEqual(viewersOf([{ is_live: true, watching_now: 3 }, { is_live: true }]), null, 'one live one not said: not known, never a sum without it');
    assert.strictEqual(viewersOf([{ is_live: true, watching_now: 3 }, { is_live: true, watching_now: null }]), null, 'null is not 0 watching');
});

t('a rant that expires while its words stay in recent_messages is not sent again as a plain line', async () => {
    const words = said('B_Viewer', 1, 'paid words', ['premium']);
    const answer = (rants) => ({ now: NOW + 2, livestreams: [{ id: 'v1', is_live: true, watching_now: 3, chat: { recent_messages: [words, said('A_Viewer', 2, 'hi')], recent_rants: rants } }] });
    const answers = [answer([rant('B_Viewer', 1, 'paid words', 500)]), answer([])];
    let polls = 0;
    const got = [];
    const driver = createRumbleDriver({ urlOf: async () => 'https://rumble.com/-livestream-api/get-data?key=k', net, pollMs: 1,
        request: async () => ({ status: 200, json: answers[Math.min(polls++, answers.length - 1)] }) });
    const h = driver.connect('live-stream-api', { open() {}, line: (l) => got.push(l.text), deleted() {}, viewers() {}, closed: (w) => got.push(`closed: ${w}`) }, { destination_id: 'dst_expired' });
    await waitFor(() => polls >= 4, { what: 'polls after the rant expired' });
    h.close();
    assert.deepStrictEqual(got, ['paid words', 'hi'], 'the rant once, its copy never');
});

t('the address is sealed on a Rumble destination, never shown, kept on an edit, only for Rumble, and the room says only that one is saved', async () => {
    assert.strictEqual(catalogue.can('rumble', 'chat_read'), true);
    assert.strictEqual(catalogue.can('rumble', 'chat_write'), false, 'reading only');
    assert.ok(CHAT_PLATFORMS.includes('rumble'), 'its chat switch is on the stream page');
    assert.deepStrictEqual(Object.keys(driversFor(load({}).chat.platforms, silent)), ['twitch'], 'off by default');
    assert.deepStrictEqual(readsFor(load({ OPENRE_CHAT_PLATFORMS: 'rumble' })), ['rumble']);
    const rt = await runtime({ env: { OPENRE_CHAT_RELAY: 'on' } });
    assert.strictEqual(driversFor(['rumble'], silent, null, rt.store.outputs).rumble.platform, 'rumble');
    const SECRET = 'https://rumble.com/-livestream-api/get-data?key=sealed_secret_key';
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'rumble', server_url: 'rtmp://rtmp.rumble.com/live', stream_key: 'k1',
        chat_url: SECRET, chat_read: true });
    assert.deepStrictEqual([d.platform, d.has_chat_url, d.chat_read], ['rumble', true, true]);
    assert.ok(!JSON.stringify(d).includes('sealed_secret_key'), 'never in what the API shows');
    const row = await rt.store.outputs.destinationRow(d.id);
    assert.ok(row.chat_url_enc && !row.chat_url_enc.includes('sealed_secret_key'), 'sealed in the row');
    assert.strictEqual(await rt.store.outputs.chatUrlOf(d.id), SECRET);
    assert.strictEqual((await rt.store.outputs.updateDestination(d.id, { name: 'mine', chat_url: '__keep__' })).has_chat_url, true);
    await assert.rejects(rt.store.outputs.updateDestination(d.id, { chat_url: 'https://example.org/x' }), /Live Stream API address from rumble\.com/);
    await assert.rejects(rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', enabled: false, chat_url: SECRET }), /only for rumble/);
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    const mine = async () => (await rt.store.outputs.chatTargets()).filter((x) => x.destination_id === d.id).map((x) => x.room);
    assert.deepStrictEqual(await mine(), ['live-stream-api'], 'the room is never the address');
    assert.strictEqual((await rt.store.outputs.updateDestination(d.id, { chat_url: null })).has_chat_url, false);
    assert.deepStrictEqual(await mine(), [], 'without an address there is nothing to read');
    await rt.store.outputs.updateDestination(d.id, { chat_url: SECRET });
    const moved = await rt.store.outputs.updateDestination(d.id, { platform: 'custom', server_url: 'rtmp://rtmp.rumble.com/live' });
    assert.strictEqual(moved.has_chat_url, false, 'moved to another platform, the address goes');
    assert.strictEqual(await rt.store.outputs.chatUrlOf(d.id), null);
});

t('a Rumble chat is polled: recent lines once each, old ones not, an address refused is said, a new one pasted is read, nothing logged', async () => {
    const rumble = await fakeRumble();
    let saved = rumble.url('first_secret_key');
    const events = [];
    const logged = [];
    const log = { info: (...a) => logged.push(a.join(' ')), warn: (...a) => logged.push(a.join(' ')), error: (...a) => logged.push(a.join(' ')) };
    const relay = createChatRelay({ config: load({ OPENRE_CHAT_RECONNECT_BASE_MS: '20', OPENRE_CHAT_RECONNECT_MAX_MS: '40' }), events: { enqueue: async (e) => { events.push(e); } },
        drivers: { rumble: createRumbleDriver({ urlOf: async () => saved, net, pollMs: 20 }) }, log });
    const lines = () => events.filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload);
    rumble.state.chat = [said('Old_One', -600, 'said before we came'), said('A_Viewer', -5, 'hello', ['premium'])];
    relay.sync([{ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'rumble', room: 'live-stream-api' }]);
    await waitFor(() => lines().length === 1, { what: 'the recent line' });
    assert.strictEqual(relay.status()[0].state, 'connected');
    assert.deepStrictEqual([relay.status()[0].viewers.count, relay.status()[0].viewers.live], [4, true], 'watching_now is the viewer count');
    rumble.state.watching = 7;
    rumble.state.rants.push(rant('R_Viewer', 1, 'paid words', 1000));
    await waitFor(() => lines().length === 2 && relay.status()[0].viewers.count === 7, { what: 'the rant and the new count' });
    assert.deepStrictEqual([lines()[1].text, lines()[1].paid, lines()[1].writer.badges[0]], ['paid words', { kind: 'rant', amount_minor: 1000, currency: 'USD' }, { id: 'rant', version: '1000' }]);
    rumble.state.rants = [];
    rumble.state.chat.push(said('B_Viewer', 1, 'twice'), said('B_Viewer', 1, 'twice'));
    rumble.state.now = NOW + 2;
    await waitFor(() => lines().length === 4, { what: 'the new lines' });
    const polls = rumble.asked.length;
    await waitFor(() => rumble.asked.length >= polls + 3, { what: 'more polls' });
    assert.deepStrictEqual(lines().map((l) => [l.writer.name, l.text]), [['A_Viewer', 'hello'], ['R_Viewer', 'paid words'], ['B_Viewer', 'twice'], ['B_Viewer', 'twice']], 'each once, old ones never');
    const [a] = lines();
    assert.deepStrictEqual([a.room, a.platform, a.writer.badges, a.born_at, a.emotes, a.reply_to], ['live-stream-api', 'rumble', [{ id: 'premium', version: null }], '2026-12-31T23:59:55.000Z', [], null]);
    for (const l of lines()) assert.ok(schemaOf['openre.chat.message'](l), JSON.stringify(schemaOf['openre.chat.message'].errors));
    // The streamer resets the address on Rumble: said plainly, tried again after the pause, nothing sent twice.
    rumble.state.keys = new Set(['second_secret_key']);
    await waitFor(() => relay.status()[0].state === 'reconnecting', { what: 'refused' });
    assert.match(relay.status()[0].error, /no longer takes this Live Stream API address/);
    assert.strictEqual(relay.status()[0].viewers, null, 'closed: no count');
    rumble.state.chat.push(said('C_Viewer', 3, 'after the new one'));
    saved = rumble.url('second_secret_key');
    await waitFor(() => lines().length === 5, { what: 'the line after the new address' });
    assert.strictEqual(relay.status()[0].state, 'connected');
    assert.deepStrictEqual(lines().map((l) => l.text), ['hello', 'paid words', 'twice', 'twice', 'after the new one'], 'a reconnect sends nothing twice');
    rumble.state.live = false;
    await waitFor(() => relay.status()[0].viewers && relay.status()[0].viewers.live === false, { what: 'the stream ended there' });
    assert.strictEqual(relay.status()[0].viewers.count, 0);
    relay.stopAll();
    await relay.flush();
    for (const e of events.filter((x) => x.event_type === 'openre.chat.status')) assert.ok(schemaOf['openre.chat.status'](e.payload), JSON.stringify(schemaOf['openre.chat.status'].errors));
    assert.ok(!JSON.stringify(events).includes('secret_key'), 'the address is in no event');
    assert.ok(!logged.some((x) => /hello|twice|after the new|secret_key/.test(x)), 'no line and no address is logged');
    await rumble.close();
});

t('an answer that is not the Live Stream API closes, and no address saved reads nothing', async () => {
    const server = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>sign in</html>'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const got = [];
    const on = { open: () => got.push(['open']), line: () => got.push(['line']), deleted() {}, closed: (w) => got.push(['closed', w]) };
    const page = createRumbleDriver({ urlOf: async () => `https://rumble.com:${server.address().port}/account/livestream-api`, net });
    page.connect('live-stream-api', on, { destination_id: 'dst_a' });
    await waitFor(() => got.length === 1, { what: 'closed' });
    createRumbleDriver({ urlOf: async () => null, net }).connect('live-stream-api', on, { destination_id: 'dst_b' });
    await waitFor(() => got.length === 2, { what: 'closed again' });
    assert.deepStrictEqual(got, [['closed', 'This address did not answer as Rumble\'s Live Stream API does.'], ['closed', 'No Rumble Live Stream API address is saved on this destination.']]);
    await new Promise((r) => server.close(r));
});

t.run();
