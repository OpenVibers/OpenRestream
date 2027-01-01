'use strict';
// One chat everywhere (server/chat/relay-out.js, server/chat/writers.js): a cleared line goes to every other platform of
// the stream once, in the platform's style; our own copies coming back are recognised (by id, else by our account and
// the exact text within a minute, each once); limits gather lines instead of losing them, OpenVibe's people first;
// deletions follow; the switches are off by default. Fakes of Twitch and Kick only, never the real ones.
const assert = require('assert');
const { runtime, manualClock, suite, OWNER, silent, tmpDir, outboxEnvelopes } = require('./helpers');
const { load } = require('../server/config');
const { createCoordinator } = require('../server/coordinator');
const { createChat } = require('../server/chat');
const { createChatRelay } = require('../server/chat/relay');
const { createRelayOut, render } = require('../server/chat/relay-out');
const { createWriters } = require('../server/chat/writers');

const t = suite('chat-relay-out');
const dir = tmpDir();
const RESET = ['output_logs', 'outputs', 'destinations', 'recordings', 'ingest_sessions', 'stream_definitions', 'workers', 'event_outbox', 'leases'];

/** A platform's writer as a fake: records each line, answers with an id; `hold` keeps the answer back (a slow platform). */
function fakeWriter({ lines = 15, max = 500 } = {}) {
    const w = { max, links: false, got: [], removed: [], held: [], hold: false, n: 0,
        limits: () => ({ lines, perMs: 30000 }),
        write(target, text, account) {
            const id = `${target.platform}-${++w.n}`;
            w.got.push({ room: target.room, text, as: account.login });
            if (!w.hold) return Promise.resolve({ id });
            return new Promise((resolve) => w.held.push(() => resolve({ id })));
        },
        remove: async (target, id) => { w.removed.push(id); return true; },
    };
    return w;
}
const ACCOUNTS = { forDestination: async (d) => ({ token: 'tok_secret', user_id: `${d.platform}-bot-id`, login: `${d.platform}_bot`, broadcaster_id: '99', can_delete: true }) };
const TARGETS = [
    { session_id: 'ses_1', stream_id: 'std_1', destination_id: 'dst_tw', platform: 'twitch', room: 'alexlive' },
    { session_id: 'ses_1', stream_id: 'std_1', destination_id: 'dst_kk', platform: 'kick', room: 'alexlive' },
    { session_id: 'ses_2', stream_id: 'std_2', destination_id: 'dst_other', platform: 'kick', room: 'someone' },
];
const line = (id, over = {}) => ({ id, stream_id: 'std_1', born_on: 'openvibe', text: 'hello', writer: { id: 'usr_a', name: 'alex' }, may_go_out: true, ...over });
function relayOut(opts = {}) {
    const clock = manualClock();
    const writers = { twitch: fakeWriter(opts.twitch), kick: fakeWriter(opts.kick) };
    const out = createRelayOut({ writers, accounts: opts.accounts || ACCOUNTS, clock, log: silent });
    out.sync(TARGETS);
    return { out, clock, tw: writers.twitch, kk: writers.kick };
}

t('off by default: no OPENRE_CHAT_RELAY_OUT, no writing; a new destination does not take other chats', async () => {
    assert.strictEqual(load({}).chat.relayOut, false);
    const rt = await runtime({ clock: manualClock(), dir, env: { OPENRE_CHAT_RELAY: 'on' } });
    assert.strictEqual(createChat({ rt, drivers: {} }).out, null);
    for (const table of RESET) await rt.db.prepare(`DELETE FROM ${table}`).run();
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
    const d = await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', channel_ref: 'alexlive' });
    assert.strictEqual(d.chat_write, false);
    assert.strictEqual((await rt.store.outputs.updateDestination(d.id, { chat_write: true })).chat_write, true);
});

t('a line from OpenVibe goes to each other platform once, named, emotes as names, a reply as "→ name"', async () => {
    const { out, tw, kk } = relayOut();
    const l = line('openvibe:1', { text: 'gg :catJam: nice', emotes: [{ name: 'catJam', start: 3, end: 10 }], reply_to_name: 'bo' });
    assert.strictEqual(out.offer(l), 2);
    assert.strictEqual(out.offer({ ...l }), 0, 'Live or Chat restarted and offered it again: still once');
    await out.flush();
    assert.deepStrictEqual(tw.got, [{ room: 'alexlive', text: 'alex (OpenVibe): → bo gg catJam nice', as: 'twitch_bot' }]);
    assert.deepStrictEqual(kk.got.map((g) => g.text), ['alex (OpenVibe): → bo gg catJam nice']);
    assert.strictEqual(render({ text: '🎉 Kappa hi', emotes: [{ name: 'Kappa', start: 2, end: 6 }] }), '🎉 Kappa hi', 'places count code points');
});

t('a line never goes back where it was born; held, commands, bot lines and echoes stay home', async () => {
    const { out, tw, kk } = relayOut();
    out.offer(line('twitch:a', { born_on: 'twitch', text: 'from twitch', writer: { id: '7', name: 'viewer' } }));
    for (const l of [
        line('openvibe:held', { may_go_out: false }), line('openvibe:none', { may_go_out: undefined }),
        line('openvibe:cmd', { text: '!points' }), line('openvibe:slash', { text: ' /me waves' }),
        line('openvibe:bot', { writer: { name: 'VibeBot', bot: true } }), line('kick:echo', { born_on: 'kick', echo: true }),
    ]) assert.strictEqual(out.offer(l), 0, l.id);
    await out.flush();
    assert.deepStrictEqual(tw.got, []);
    assert.deepStrictEqual(kk.got.map((g) => g.text), ['viewer (Twitch): from twitch']);
});

t('no echoes: our copy read back is known by id, or by account + text within a minute, even before a slow answer; once each', async () => {
    const { out, clock, tw } = relayOut();
    const events = [];
    const rooms = {};
    const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => events.push(e) }, out, clock, log: silent,
        drivers: { twitch: { connect: (room, on) => { rooms.twitch = on; return { close() {} }; } } } });
    relay.sync([TARGETS[0]]);
    rooms.twitch.open();
    tw.hold = true; // Twitch answers slowly: the copy comes back through the reader first
    out.offer(line('openvibe:1'));
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(tw.got.map((g) => g.text), ['alex (OpenVibe): hello']);
    const bot = { id: 'twitch-bot-id', login: 'twitch_bot', name: 'twitch_bot' };
    rooms.twitch.line({ id: 'x1', text: 'alex (OpenVibe): hello', writer: bot });
    rooms.twitch.line({ id: 'x2', text: 'alex (OpenVibe): hello', writer: { id: '55', login: 'copycat', name: 'copycat' } });
    rooms.twitch.line({ id: 'x3', text: 'alex (OpenVibe): hello', writer: bot });
    tw.held.shift()();
    await out.flush();
    tw.hold = false;
    out.offer(line('openvibe:2', { text: 'second' }));
    await out.flush();
    clock.advance(61000);
    rooms.twitch.line({ id: 'twitch-2', text: 'alex (OpenVibe): second', writer: { id: 'x', login: 'x' } });
    rooms.twitch.line({ id: 'x4', text: 'alex (OpenVibe): second', writer: bot });
    await relay.flush();
    const echo = events.filter((e) => e.event_type === 'openre.chat.message').map((e) => [e.payload.id, e.payload.echo]);
    assert.deepStrictEqual(echo, [['x1', true], ['x2', false], ['x3', false], ['twitch-2', true], ['x4', false]],
        'the same words from somebody else, or a second time, or after a minute are real lines');
    relay.stopAll();
});

t('busy: lines are gathered into one instead of lost, OpenVibe\'s people first, the rest after the window', async () => {
    const { out, clock, kk } = relayOut({ kick: { lines: 2, max: 70 } });
    out.offer(line('twitch:t1', { born_on: 'twitch', text: 'one', writer: { name: 'tw' } }));
    for (const n of [2, 3, 4, 5]) out.offer(line(`openvibe:${n}`, { text: `l${n}`, writer: { name: `p${n}` } }));
    await out.flush();
    assert.deepStrictEqual(kk.got.map((g) => g.text), [
        '3 people: p2 (OpenVibe): l2 · p3 (OpenVibe): l3 · p4 (OpenVibe): l4',
        '2 people: p5 (OpenVibe): l5 · tw (Twitch): one',
    ]);
    out.offer(line('openvibe:6', { text: 'later' }));
    await out.flush();
    assert.strictEqual(kk.got.length, 2, 'two lines in 30 s: the third waits');
    assert.strictEqual(out.status().find((s) => s.platform === 'kick').waiting, 1);
    clock.advance(30000);
    out.pumpAll();
    await out.flush();
    assert.strictEqual(kk.got[2].text, 'alex (OpenVibe): later');
    assert.deepStrictEqual(createWriters().twitch.limits({}), { lines: 15, perMs: 30000 }, 'Twitch: 20 in 30 s, with room');
    assert.deepStrictEqual(createWriters().twitch.limits({ moderator: true }), { lines: 75, perMs: 30000 });
});

t('deleted: a waiting line never goes out, a copy already out is deleted there, a platform\'s own deletion too', async () => {
    const { out, clock, tw, kk } = relayOut({ twitch: { lines: 1 } });
    out.offer(line('openvibe:1'));
    out.offer(line('openvibe:2', { text: 'gone' }));
    out.deleted(['openvibe:2']);
    await out.flush();
    assert.deepStrictEqual(tw.got.map((g) => g.text), ['alex (OpenVibe): hello']);
    out.deleted(['openvibe:1']);
    await out.flush();
    assert.deepStrictEqual(tw.removed, ['twitch-1']);
    assert.deepStrictEqual(kk.removed.sort(), ['kick-1']);
    clock.advance(30000);
    out.pumpAll();
    await out.flush();
    assert.strictEqual(tw.got.length, 1, 'the deleted line did not go out later either');
    assert.strictEqual(out.offer(line('openvibe:2', { text: 'gone' })), 0);
});

t('not connected: nothing is written and the platform says so in plain words', async () => {
    const { out, tw } = relayOut({ accounts: { forDestination: async () => null } });
    out.offer(line('openvibe:1'));
    await out.flush();
    assert.deepStrictEqual(tw.got, []);
    const s = out.status().find((x) => x.platform === 'twitch');
    assert.strictEqual(s.error, 'Not connected: sign in to Twitch from Go live to let OpenVibe write in that chat.');
    assert.strictEqual(s.dropped, 1);
});

t('the Twitch and Kick writers speak each platform\'s API; a refusal is plain words and never shows the token', async () => {
    const calls = [];
    const answers = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return answers.shift(); };
    const res = (status, body) => ({ status, ok: status < 300, json: async () => body });
    const w = createWriters({ fetchImpl, env: { TWITCH_CLIENT_ID: 'cid' }, urls: { twitch: 'http://twitch.fake', kick: 'http://kick.fake' } });
    const a = { token: 'tok_secret', user_id: '12', broadcaster_id: '99', can_delete: true };
    answers.push(res(200, { data: [{ message_id: 'm1', is_sent: true }] }));
    assert.deepStrictEqual(await w.twitch.write({}, 'alex (Kick): hi', a), { id: 'm1' });
    assert.strictEqual(calls[0].url, 'http://twitch.fake/helix/chat/messages');
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { broadcaster_id: '99', sender_id: '12', message: 'alex (Kick): hi' });
    assert.strictEqual(calls[0].init.headers['Client-Id'], 'cid');
    answers.push(res(200, { data: [{ message_id: '', is_sent: false, drop_reason: { code: 'automod', message: 'Your message is being checked by mods' } }] }));
    await assert.rejects(w.twitch.write({}, 'x', a), { message: 'Twitch did not post the line (Your message is being checked by mods).' });
    answers.push(res(401, {}));
    await assert.rejects(w.twitch.write({}, 'x', a), (err) => !err.message.includes('tok_secret') && /Connect Twitch again/.test(err.message));
    answers.push(res(204, null));
    assert.strictEqual(await w.twitch.remove({}, 'm1', a), true);
    assert.strictEqual(calls[3].url, 'http://twitch.fake/helix/moderation/chat?broadcaster_id=99&moderator_id=12&message_id=m1');
    answers.push(res(200, { data: { is_sent: true, message_id: 'k1' } }));
    assert.deepStrictEqual(await w.kick.write({}, 'alex (Twitch): hi', a), { id: 'k1' });
    assert.deepStrictEqual([calls[4].url, JSON.parse(calls[4].init.body)], ['http://kick.fake/public/v1/chat', { broadcaster_user_id: 99, content: 'alex (Twitch): hi', type: 'user' }]);
    assert.strictEqual(await w.kick.remove({}, 'k1', { ...a, can_delete: false }), false, 'no right to delete: not asked');
});

t('the coordinator writes to destinations with chat_write on, for their live session; losing the lease stops it', async () => {
    const clock = manualClock();
    const rt = await runtime({ clock, dir, env: { OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_RELAY_OUT: 'on' } });
    for (const table of RESET) await rt.db.prepare(`DELETE FROM ${table}`).run();
    const tw = fakeWriter();
    let onTwitch = null;
    const chat = createChat({ rt, writers: { twitch: tw, kick: fakeWriter() }, accounts: ACCOUNTS, log: silent,
        drivers: { twitch: { connect: (room, on) => { onTwitch = on; return { close() {} }; } } } });
    const coordinator = createCoordinator({ rt, media: null, chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    const dest = await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'alexlive', chat_read: true, chat_write: true });
    await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', channel_ref: 'alexlive' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    await coordinator.tick();
    assert.deepStrictEqual(chat.out.status().map((s) => s.destination_id), [dest.id], 'Kick has chat_write off');
    chat.out.offer({ id: 'openvibe:9', stream_id: definition.id, born_on: 'openvibe', text: 'hi all', writer: { name: 'alex' }, may_go_out: true });
    await chat.out.flush();
    assert.deepStrictEqual(tw.got.map((g) => g.text), ['alex (OpenVibe): hi all']);
    onTwitch.open();
    onTwitch.line({ id: 'twitch-1', text: 'alex (OpenVibe): hi all', writer: { id: 'twitch-bot-id', login: 'twitch_bot' } });
    await chat.flush();
    const msg = (await outboxEnvelopes(rt.db)).find((e) => e.event_type === 'openre.chat.message');
    assert.strictEqual(msg.payload.echo, true, 'the copy is hidden on OpenVibe');
    assert.ok(!JSON.stringify(await outboxEnvelopes(rt.db)).includes('tok_secret'));
    clock.advance(rt.config.workers.leaseMs + 1);
    const other = createCoordinator({ rt, media: null, log: silent, holder: 'coordinator:other' });
    await other.tick();
    await coordinator.tick();
    assert.deepStrictEqual(chat.out.status(), []);
    await other.stop();
    await coordinator.stop();
});

t.run();
