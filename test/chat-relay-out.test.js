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
function fakeWriter({ lines = 15, max = 500, plain = false } = {}) {
    const w = { max, links: false, plain, got: [], removed: [], held: [], hold: false, n: 0,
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

t('Twitch: the name alone, no other place named and no link; the real writer says so; the one list says who may be written to', async () => {
    const { out, tw } = relayOut({ twitch: { plain: true } });
    out.offer(line('kick:b', { born_on: 'kick', text: 'look https://kick.com/alex and kick.com/alex, ok?', writer: { id: '9', name: 'viewer' } }));
    out.offer(line('openvibe:d', { text: 'see you at 5.30' }));
    await out.flush();
    assert.deepStrictEqual(tw.got.map((g) => g.text), ['alex: see you at 5.30', 'viewer: look [link] and [link] ok?'], 'OpenVibe\'s people first');
    assert.strictEqual(require('../server/chat/writers').createWriters({}).twitch.plain, true);
    out.sync([{ ...TARGETS[0], destination_id: 'dst_no', platform: 'rumble' }]);
    assert.strictEqual(out.status().length, 0, 'a place whose chat is off in the list is never written to');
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
    await assert.rejects(w.twitch.write({}, 'x', a), (err) => !err.message.includes('tok_secret') && /Connect Twitch again/.test(err.message) && err.signInGone === true);
    answers.push(res(204, null));
    assert.strictEqual(await w.twitch.remove({}, 'm1', a), true);
    assert.strictEqual(calls[3].url, 'http://twitch.fake/helix/moderation/chat?broadcaster_id=99&moderator_id=12&message_id=m1');
    answers.push(res(200, { data: { is_sent: true, message_id: 'k1' } }));
    assert.deepStrictEqual(await w.kick.write({}, 'alex (Twitch): hi', a), { id: 'k1' });
    assert.deepStrictEqual([calls[4].url, JSON.parse(calls[4].init.body)], ['http://kick.fake/public/v1/chat', { broadcaster_user_id: 99, content: 'alex (Twitch): hi', type: 'user' }]);
    assert.strictEqual(await w.kick.remove({}, 'k1', { ...a, can_delete: false }), false, 'no right to delete: not asked');
});

t('the coordinator writes to destinations with chat_write on (and OpenVibe\'s own lines to Twitch, Kick and YouTube), for their live session; losing the lease stops it', async () => {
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
    const kick = await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', channel_ref: 'alexlive' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    await coordinator.tick();
    // Kick has chat_write off: it takes lines said on OpenVibe alone (Chat's own switch said yes), never Twitch's.
    assert.deepStrictEqual(chat.out.status().map((s) => s.destination_id).sort(), [dest.id, kick.id].sort());
    assert.strictEqual(chat.out.offer({ id: 'twitch:9', stream_id: definition.id, born_on: 'twitch', text: 'from twitch', writer: { name: 'bo' }, may_go_out: true }), 0);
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

t('a cleared line without a writer or with odd emotes still goes, and never stops the lines after it', async () => {
    const { out, kk } = relayOut();
    assert.strictEqual(out.offer(line('openvibe:w1', { writer: undefined })), 2);
    out.offer(line('openvibe:w2', { text: 'odd', emotes: { name: 'x' } }));
    out.offer(line('openvibe:w3', { text: 'odder', emotes: [null, { name: 'Kappa', start: 0, end: 1 }] }));
    out.offer(line('openvibe:w4', { text: 'after' }));
    await out.flush();
    assert.deepStrictEqual(kk.got.map((g) => g.text), ['someone (OpenVibe): hello', 'alex (OpenVibe): odd', 'alex (OpenVibe): Kappader', 'alex (OpenVibe): after']);
    assert.strictEqual(out.status().find((s) => s.platform === 'kick').waiting, 0);
});

t('the platform says "too fast" (429): nothing more is written for a window, the refused line waits and then goes; other failures count as dropped', async () => {
    const answers = [];
    const calls = [];
    const res = (status, body) => ({ status, ok: status < 300, json: async () => body });
    const kick = createWriters({ urls: { kick: 'http://kick.fake' }, fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body).content); return answers.shift(); } }).kick;
    const clock = manualClock();
    const out = createRelayOut({ writers: { kick }, accounts: ACCOUNTS, clock, log: silent });
    out.sync([TARGETS[1]]);
    answers.push(res(429, {}));
    for (const n of [1, 2, 3]) out.offer(line(`openvibe:r${n}`, { text: `l${n}` }));
    await out.flush();
    assert.deepStrictEqual(calls, ['alex (OpenVibe): l1'], 'one refusal, then quiet');
    let s = out.status()[0];
    assert.deepStrictEqual([s.state, s.waiting, s.written, s.dropped], ['error', 3, 0, 0]);
    out.pumpAll();
    await out.flush();
    assert.strictEqual(calls.length, 1, 'still inside the window');
    clock.advance(30000);
    for (let i = 0; i < 3; i++) answers.push(res(200, { data: { is_sent: true, message_id: `k${i}` } }));
    out.pumpAll();
    await out.flush();
    assert.deepStrictEqual(calls.slice(1), ['alex (OpenVibe): l1', 'alex (OpenVibe): l2', 'alex (OpenVibe): l3']);
    answers.push(res(503, {}));
    out.offer(line('openvibe:r4', { text: 'l4' }));
    await out.flush();
    s = out.status()[0];
    assert.deepStrictEqual([s.written, s.dropped, s.waiting], [3, 1, 0], 'a 5xx is not tried again and is counted as lost');
});

t('a ban, timeout or clear on the platform: that person\'s lines waiting elsewhere never go, their copies out are deleted', async () => {
    const { out, clock, kk } = relayOut({ kick: { lines: 1 } });
    const rooms = {};
    const relay = createChatRelay({ config: load({}), events: { enqueue: async () => {} }, out, clock, log: silent,
        drivers: { twitch: { connect: (room, on) => { rooms.twitch = on; return { close() {} }; } } } });
    relay.sync([TARGETS[0]]);
    const spam = { id: '77', login: 'spammer', name: 'spammer' };
    out.offer(line('twitch:s1', { born_on: 'twitch', text: 'first', writer: spam }));
    await out.flush();
    out.offer(line('twitch:s2', { born_on: 'twitch', text: 'second', writer: spam }));
    out.offer(line('twitch:v1', { born_on: 'twitch', text: 'fine', writer: { id: '8', login: 'viewer', name: 'viewer' } }));
    await out.flush();
    assert.deepStrictEqual(kk.got.map((g) => g.text), ['spammer (Twitch): first']);
    rooms.twitch.deleted({ writer_id: '77', writer_login: 'spammer' });
    await out.flush();
    assert.deepStrictEqual(kk.removed, ['kick-1'], 'the copy already on Kick is deleted');
    clock.advance(30000);
    out.pumpAll();
    await out.flush();
    assert.deepStrictEqual(kk.got.map((g) => g.text), ['spammer (Twitch): first', 'viewer (Twitch): fine'], 'the banned person\'s waiting line never went');
    out.offer(line('twitch:v2', { born_on: 'twitch', text: 'later', writer: { id: '9', name: 'x' } }));
    out.offer(line('openvibe:o1', { text: 'from home' }));
    await out.flush();
    rooms.twitch.deleted({ all: true });
    clock.advance(30000);
    out.pumpAll();
    await out.flush();
    assert.deepStrictEqual(kk.got.slice(2).map((g) => g.text), ['alex (OpenVibe): from home'], 'a clear on Twitch takes Twitch\'s lines only');
    assert.deepStrictEqual(kk.removed.sort(), ['kick-1', 'kick-2']);
    relay.stopAll();
});

t('the account cannot be checked (its lookup fails): an error, not "ready"; the lines wait and go when it answers', async () => {
    let failing = true;
    const accounts = { forDestination: async (d) => { if (failing) throw new Error('503'); return ACCOUNTS.forDestination(d); } };
    const { out, kk } = relayOut({ accounts });
    out.offer(line('openvibe:a1'));
    await out.flush();
    const s = out.status().find((x) => x.platform === 'kick');
    assert.deepStrictEqual([s.state, s.waiting, s.dropped], ['error', 1, 0]);
    assert.match(s.error, /Could not check the connected Kick account/);
    failing = false;
    out.pumpAll();
    await out.flush();
    assert.deepStrictEqual(kk.got.map((g) => g.text), ['alex (OpenVibe): hello']);
    out.stopAll();
});

t('a long line of emoji: the copy fits what the reader keeps, so it comes back known as ours before Twitch answers', async () => {
    const { out, clock, tw } = relayOut();
    const events = [];
    const rooms = {};
    const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => events.push(e) }, out, clock, log: silent,
        drivers: { twitch: { connect: (room, on) => { rooms.twitch = on; return { close() {} }; } } } });
    relay.sync([TARGETS[0]]);
    tw.hold = true;
    out.offer(line('openvibe:e1', { text: '🎉'.repeat(300), writer: { id: 'usr_a', name: `${'a'.repeat(24)}🎉` } }));
    await new Promise((r) => setImmediate(r));
    const copy = tw.got[0].text;
    assert.ok(copy.length <= 500, `${copy.length} UTF-16 units`);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(copy), 'no pair split');
    assert.ok(copy.startsWith(`${'a'.repeat(24)}🎉 (OpenVibe): 🎉`) && copy.endsWith('…'));
    rooms.twitch.line({ id: 'x1', text: copy, writer: { id: 'twitch-bot-id', login: 'twitch_bot' } });
    tw.held.shift()();
    await out.flush();
    await relay.flush();
    assert.deepStrictEqual(events.filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload.echo), [true]);
    relay.stopAll();
});

t.run();
