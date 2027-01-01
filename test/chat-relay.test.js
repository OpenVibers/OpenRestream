'use strict';
// The chat relay (server/chat/): Twitch read over a fake IRC server on loopback (never the real Twitch), lines,
// deletions and status as OpenVibe.Events envelopes that match the proposed payload schemas, reconnects, the
// per-minute limit, the switches (OPENRE_CHAT_RELAY off by default, chat_read off by default) and the lease.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const contracts = require('openvibe-contracts');
const { runtime, manualClock, suite, OWNER, silent, tmpDir, waitFor, outboxEnvelopes, ROOT } = require('./helpers');
const { load } = require('../server/config');
const { createCoordinator } = require('../server/coordinator');
const { createChat } = require('../server/chat');
const net = require('net');
const { createChatRelay, cleanLine } = require('../server/chat/relay');
const { createTwitchDriver, parseIrc, lineOf } = require('../server/chat/twitch');

const t = suite('chat-relay');
const dir = tmpDir();
const RESET = ['output_logs', 'outputs', 'destinations', 'recordings', 'ingest_sessions', 'stream_definitions', 'workers', 'event_outbox', 'leases'];
const ajv = addFormats(new Ajv({ strict: false }));
const schemaOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events'))) {
    schemaOf[f.replace(/\.v1\.json$/, '')] = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', f), 'utf8')));
}

/** A Twitch IRC server on loopback: records what each connection sent, answers nothing by itself. */
async function fakeTwitch() {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const conns = [];
    wss.on('connection', (ws) => {
        const c = { ws, got: [], send: (line) => ws.send(`${line}\r\n`) };
        conns.push(c);
        ws.on('message', (d) => { for (const l of d.toString().split('\r\n')) if (l) c.got.push(l); });
    });
    await new Promise((r) => wss.on('listening', r));
    return {
        url: `ws://127.0.0.1:${wss.address().port}`,
        conns,
        close: () => new Promise((r) => { for (const c of conns) c.ws.terminate(); wss.close(r); }),
    };
}

async function setup(env = {}) {
    const clock = manualClock();
    const rt = await runtime({ clock, dir, env: { OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_RECONNECT_BASE_MS: '20', ...env } });
    for (const table of RESET) await rt.db.prepare(`DELETE FROM ${table}`).run();
    const twitch = await fakeTwitch();
    const chat = createChat({ rt, drivers: { twitch: createTwitchDriver({ url: twitch.url }) }, log: silent });
    const coordinator = createCoordinator({ rt, media: null, chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    const dest = await rt.store.outputs.createDestination(definition.id, {
        platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_abc', channel_ref: 'Some_One', chat_read: true,
    });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const worker = await rt.store.workers.get(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker });
    await rt.store.sessions.transition(a.session.id, 'live');
    const chatEvents = async () => { await chat.flush(); return (await outboxEnvelopes(rt.db)).filter((e) => e.event_type.startsWith('openre.chat.')); };
    const done = async () => { await coordinator.stop(); await twitch.close(); };
    return { rt, clock, twitch, chat, coordinator, definition, dest, session: a.session, chatEvents, done };
}

const joined = async (twitch, n = 1) => waitFor(() => twitch.conns.length >= n && twitch.conns[n - 1].got.includes('JOIN #some_one') && twitch.conns[n - 1], { what: `connection ${n} joined` });

t('IRC lines: tags unescaped, /me unwrapped, emotes placed by code points, badges, reply', () => {
    const m = parseIrc('@badges=broadcaster/1,subscriber/12;color=#FF0000;display-name=Some\\sOne;emotes=25:2-6;id=abc-1;reply-parent-msg-id=xyz;tmi-sent-ts=1700000000000;user-id=42 :some_one!some_one@some_one.tmi.twitch.tv PRIVMSG #some_one :\u0001ACTION 🎉 Kappa hi\u0001');
    const line = lineOf(m);
    assert.strictEqual(line.text, '🎉 Kappa hi');
    assert.deepStrictEqual(line.emotes, [{ id: '25', name: 'Kappa', start: 2, end: 6 }], 'places count code points, not UTF-16 units');
    assert.strictEqual(line.writer.name, 'Some One');
    assert.strictEqual(line.writer.login, 'some_one');
    assert.strictEqual(line.writer.owner, true);
    assert.deepStrictEqual(line.writer.badges, [{ id: 'broadcaster', version: '1' }, { id: 'subscriber', version: '12' }]);
    assert.strictEqual(line.reply_to, 'xyz');
    assert.strictEqual(line.born_at, 1700000000000);
    assert.strictEqual(parseIrc('PING :tmi.twitch.tv').command, 'PING');
});

t('off by default: no OPENRE_CHAT_RELAY, no relay; a new destination does not have its chat read', async () => {
    assert.strictEqual(load({}).chat.enabled, false);
    const { rt, definition, done } = await setup();
    const other = await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'another' });
    assert.strictEqual(other.chat_read, false);
    assert.deepStrictEqual((await rt.store.outputs.chatTargets()).map((x) => x.room), ['some_one']);
    await done();
});

t('a live session reads its destination\'s Twitch chat: lines, deletions and status go out as events', async () => {
    const { twitch, coordinator, dest, session, definition, chatEvents, done } = await setup();
    await coordinator.tick();
    const c = await joined(twitch);
    assert.ok(c.got.some((l) => /^NICK justinfan\d+$/.test(l)), 'anonymous login, no account and no right');
    assert.ok(c.got.includes('CAP REQ :twitch.tv/tags twitch.tv/commands'));
    c.send(':justinfan1!justinfan1@justinfan1.tmi.twitch.tv JOIN #some_one');
    c.send('PING :tmi.twitch.tv');
    c.send('@badges=moderator/1;color=#1E90FF;display-name=Viewer;emotes=;id=line-1;tmi-sent-ts=1700000000000;user-id=7 :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #some_one :hello there');
    c.send('@login=viewer;target-msg-id=line-1 :tmi.twitch.tv CLEARMSG #some_one :hello there');
    c.send('@target-user-id=7 :tmi.twitch.tv CLEARCHAT #some_one :viewer');
    c.send(':tmi.twitch.tv CLEARCHAT #some_one');
    await waitFor(async () => (await chatEvents()).length >= 5, { what: 'five chat events' });
    await waitFor(() => c.got.includes('PONG :tmi.twitch.tv'), { what: 'the PONG' });
    const evs = await chatEvents();
    assert.deepStrictEqual(evs.map((e) => e.event_type), ['openre.chat.status', 'openre.chat.message', 'openre.chat.deleted', 'openre.chat.deleted', 'openre.chat.deleted']);
    for (const ev of evs) {
        const v = contracts.validate('events.event-envelope@1', ev);
        assert.ok(v.valid, JSON.stringify(v.errors));
        assert.ok(schemaOf[ev.event_type](ev.payload), `${ev.event_type}: ${JSON.stringify(schemaOf[ev.event_type].errors)}`);
        assert.strictEqual(ev.source, 'openre');
        assert.strictEqual(ev.visibility, 'internal');
        assert.ok(!JSON.stringify(ev).includes('live_abc'), 'never the destination key');
        assert.deepStrictEqual([ev.payload.session_id, ev.payload.stream_id, ev.payload.destination_id, ev.payload.room], [session.id, definition.id, dest.id, 'some_one']);
    }
    assert.deepStrictEqual([evs[0].payload.state, evs[0].payload.error], ['connected', null]);
    const msg = evs[1];
    assert.deepStrictEqual(msg.subject, { type: 'chat_line', id: 'twitch:line-1' });
    assert.strictEqual(msg.payload.text, 'hello there');
    assert.deepStrictEqual(msg.payload.writer, { id: '7', login: 'viewer', name: 'Viewer', color: '#1E90FF', picture: null, owner: false, badges: [{ id: 'moderator', version: '1' }] });
    assert.strictEqual(msg.payload.born_at, new Date(1700000000000).toISOString());
    assert.strictEqual(msg.payload.echo, false);
    assert.deepStrictEqual(evs[2].payload.ids, ['line-1']);
    assert.deepStrictEqual(evs[3].payload.writer, { id: '7', login: 'viewer' });
    assert.strictEqual(evs[4].payload.all, true);
    await done();
});

t('a dropped connection says why in plain words and comes back by itself; an ended session lets the chat go', async () => {
    const { rt, twitch, coordinator, session, chat, chatEvents, done } = await setup();
    await coordinator.tick();
    const first = await joined(twitch);
    first.send(':justinfan1!justinfan1@justinfan1.tmi.twitch.tv JOIN #some_one');
    await waitFor(() => chat.status()[0] && chat.status()[0].state === 'connected', { what: 'connected' });
    first.ws.terminate();
    const second = await joined(twitch, 2);
    second.send(':justinfan2!justinfan2@justinfan2.tmi.twitch.tv JOIN #some_one');
    await waitFor(() => chat.status()[0].state === 'connected', { what: 'connected again' });
    assert.strictEqual(chat.status()[0].last_error.text, 'Twitch chat closed the connection.');
    await rt.store.sessions.finish(session.id, { reason: 'publisher_disconnected' });
    await coordinator.tick();
    assert.deepStrictEqual(chat.status(), []);
    await waitFor(() => second.ws.readyState === second.ws.CLOSED, { what: 'socket closed' });
    const states = (await chatEvents()).map((e) => [e.payload.state, e.payload.error]);
    assert.deepStrictEqual(states, [['connected', null], ['reconnecting', 'Twitch chat closed the connection.'], ['connected', null], ['stopped', null]]);
    await done();
});

t('at most OPENRE_CHAT_MAX_LINES_PER_MINUTE lines a destination; the rest are counted as held back', async () => {
    const { rt, twitch, coordinator, chat, clock, chatEvents, done } = await setup({ OPENRE_CHAT_MAX_LINES_PER_MINUTE: '2' });
    await coordinator.tick();
    const c = await joined(twitch);
    for (const n of [1, 2, 3]) c.send(`@id=l${n} :v!v@v.tmi.twitch.tv PRIVMSG #some_one :line ${n}`);
    await waitFor(() => chat.status()[0].held_back === 1, { what: 'one held back' });
    clock.advance(60000);
    chat.hold(clock.now() + rt.config.workers.leaseMs); // a minute on, the coordinator has renewed its lease many times
    c.send('@id=l4 :v!v@v.tmi.twitch.tv PRIVMSG #some_one :line 4');
    await waitFor(async () => (await chatEvents()).filter((e) => e.event_type === 'openre.chat.message').length === 3, { what: 'fourth line' });
    assert.deepStrictEqual((await chatEvents()).filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload.text), ['line 1', 'line 2', 'line 4']);
    await done();
});

t('switching chat_read off stops the reading at the next tick; losing the lease stops every chat', async () => {
    const { rt, twitch, coordinator, chat, dest, clock, done } = await setup();
    await coordinator.tick();
    await joined(twitch);
    await rt.store.outputs.updateDestination(dest.id, { chat_read: false });
    await coordinator.tick();
    assert.deepStrictEqual(chat.status(), []);
    await rt.store.outputs.updateDestination(dest.id, { chat_read: true });
    await coordinator.tick();
    await joined(twitch, 2);
    assert.strictEqual(chat.status().length, 1);
    clock.advance(rt.config.workers.leaseMs + 1);
    const other = createCoordinator({ rt, media: null, log: silent, holder: 'coordinator:other' });
    assert.ok(!(await other.tick()).skipped, 'the other coordinator takes the expired lease');
    assert.strictEqual((await coordinator.tick()).skipped, 'lease held by another coordinator');
    assert.deepStrictEqual(chat.status(), []);
    await other.stop();
    await done();
});

t('one destination is read for its newest live session only; a platform without a driver is never read', async () => {
    const connects = [];
    const relay = createChatRelay({
        config: load({}), events: { enqueue: async () => {} }, log: silent,
        drivers: { twitch: { connect: (room) => { connects.push(room); return { close() {} }; } } },
    });
    const base = { stream_id: 'std_x', destination_id: 'dst_1', platform: 'twitch', room: 'a' };
    relay.sync([{ ...base, session_id: 'ses_1' }, { ...base, session_id: 'ses_2' }, { ...base, destination_id: 'dst_2', platform: 'robotstreamer', session_id: 'ses_2' }]);
    assert.deepStrictEqual(relay.status().map((s) => `${s.session_id}:${s.destination_id}`), ['ses_2:dst_1']);
    assert.deepStrictEqual(connects, ['a']);
    relay.stopAll();
});

t('a coordinator whose lease ran out sends no line, even before its next tick; a renewed lease sends again', async () => {
    const { rt, twitch, coordinator, chat, clock, chatEvents, done } = await setup();
    await coordinator.tick();
    const c = await joined(twitch);
    c.send(':justinfan1!justinfan1@justinfan1.tmi.twitch.tv JOIN #some_one');
    await waitFor(() => chat.status()[0] && chat.status()[0].state === 'connected', { what: 'connected' });
    const messages = async () => (await chatEvents()).filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload.text);
    // The tick hangs (Media slow, the database slow): the lease passes its end while the chat is still open.
    clock.advance(rt.config.workers.leaseMs);
    c.send('@id=late-1 :v!v@v.tmi.twitch.tv PRIVMSG #some_one :after the lease');
    c.send('PING :after-late-1');
    await waitFor(() => c.got.includes('PONG :after-late-1'), { what: 'the line was read' });
    assert.deepStrictEqual(await messages(), [], 'another coordinator may read this chat now: the line is not sent twice');
    await coordinator.tick();
    c.send('@id=again-1 :v!v@v.tmi.twitch.tv PRIVMSG #some_one :lease renewed');
    await waitFor(async () => (await messages()).length === 1, { what: 'a line after the renewal' });
    assert.deepStrictEqual(await messages(), ['lease renewed']);
    await done();
});

t('a time Twitch sends that no Date can hold dates the line when it came in and does not end the process', async () => {
    assert.strictEqual(cleanLine({ id: 'x', text: 'hi', born_at: 99999999999999999 }, 1700000000000).born_at, new Date(1700000000000).toISOString());
    const { twitch, coordinator, clock, chatEvents, done } = await setup();
    await coordinator.tick();
    const c = await joined(twitch);
    c.send('@id=odd-1;tmi-sent-ts=99999999999999999 :v!v@v.tmi.twitch.tv PRIVMSG #some_one :odd time');
    c.send('@id=next-1;tmi-sent-ts=1700000000000 :v!v@v.tmi.twitch.tv PRIVMSG #some_one :next');
    await waitFor(async () => (await chatEvents()).filter((e) => e.event_type === 'openre.chat.message').length === 2, { what: 'both lines' });
    const [odd, next] = (await chatEvents()).filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload);
    assert.deepStrictEqual([odd.text, odd.born_at], ['odd time', new Date(clock.now()).toISOString()]);
    assert.strictEqual(next.born_at, new Date(1700000000000).toISOString());
    await done();
});

t('a line the relay cannot handle is dropped with a warning, never thrown into the driver', () => {
    const warned = [];
    let on = null;
    const relay = createChatRelay({
        config: load({}), events: { enqueue: async () => {} }, log: { ...silent, warn: (m) => warned.push(m) },
        drivers: { twitch: { connect: (room, handlers) => { on = handlers; return { close() {} }; } } },
    });
    relay.sync([{ session_id: 'ses_1', stream_id: 'std_x', destination_id: 'dst_1', platform: 'twitch', room: 'a' }]);
    assert.doesNotThrow(() => on.line({ id: 'x', get text() { throw new Error('bad line'); } }));
    assert.strictEqual(warned.length, 1);
    assert.match(warned[0], /^\[chat\] twitch dst_1: a line was dropped \(bad line\)$/);
    relay.stopAll();
});

t('a Twitch server that never answers, or goes quiet after the join, is given up in plain words', async () => {
    // Accepts the TCP connection and never answers the WebSocket handshake (slow or blackholed upstream).
    const mute = net.createServer(() => {});
    const held = [];
    mute.on('connection', (s) => held.push(s));
    await new Promise((r) => mute.listen(0, '127.0.0.1', r));
    let why = null;
    const hung = createTwitchDriver({ url: `ws://127.0.0.1:${mute.address().port}`, answerMs: 50 })
        .connect('some_one', { open() {}, line() {}, deleted() {}, closed: (e) => { why = e; } });
    await waitFor(() => why, { what: 'the hung connection given up' });
    assert.strictEqual(why, 'Twitch chat did not answer in time.');
    hung.close();
    for (const s of held) s.destroy();
    await new Promise((r) => mute.close(r));

    // Joins, answers one PING, then says nothing more (a half-open connection).
    const twitch = await fakeTwitch();
    let opened = 0;
    why = null;
    createTwitchDriver({ url: twitch.url, answerMs: 2000, quietMs: 50 })
        .connect('some_one', { open: () => { opened++; }, line() {}, deleted() {}, closed: (e) => { why = e; } });
    const c = await joined(twitch);
    c.send(':justinfan1!justinfan1@justinfan1.tmi.twitch.tv JOIN #some_one');
    await waitFor(() => c.got.includes('PING :openre'), { what: 'a PING after the quiet' });
    c.send(':tmi.twitch.tv PONG tmi.twitch.tv :openre');
    await waitFor(() => c.got.filter((l) => l === 'PING :openre').length === 2, { what: 'a second PING after the answer' });
    assert.strictEqual(why, null, 'an answered PING keeps the connection');
    await waitFor(() => why, { what: 'the quiet connection given up' });
    assert.strictEqual(why, 'Twitch chat stopped answering.');
    assert.strictEqual(opened, 1);
    await twitch.close();
});

t.run();
