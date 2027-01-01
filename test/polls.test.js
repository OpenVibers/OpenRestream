'use strict';
// Everybody plays (server/polls.js, server/api/polls.js): one poll counted from every chat (fake Twitch and Kick
// drivers, never the real platforms) and from OpenVibe's button; each person once, the newest vote wins, live counts
// over SSE, the final counts as openre.poll.result, who voted deleted at the end, OPENRE_POLLS off by default.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { bootApi, request, userToken, serviceToken, suite, OWNER, OTHER, silent, manualClock, outboxEnvelopes, ROOT } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { createChat } = require('../server/chat');
const { choiceOf, checkPoll } = require('../server/polls');

const t = suite('polls');
const ajv = addFormats(new Ajv({ strict: false }));
const compiled = new Map();
const schema = (type) => compiled.get(type) || compiled.set(type, ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', `${type}.v1.json`), 'utf8')))).get(type);

/** A platform's chat that the test speaks into: say(line) once the relay joined. */
function fakeChat() {
    const rooms = [];
    return {
        rooms,
        say: (line) => rooms[rooms.length - 1].on.line(line),
        connect(room, on) { rooms.push({ room, on }); on.open(); return { close() {} }; },
    };
}

/** Reads a Server-Sent Events answer until an event whose data matches. */
async function events(base, p) {
    const res = await fetch(base + p);
    const reader = res.body.getReader();
    let buf = '';
    return {
        res,
        async until(event, pred = () => true) {
            const deadline = Date.now() + 5000;
            for (;;) {
                for (const block of buf.split('\n\n').slice(0, -1)) {
                    buf = buf.slice(block.length + 2);
                    const m = /^event: (\w+)\ndata: (.*)$/s.exec(block);
                    if (m && m[1] === event && pred(JSON.parse(m[2]).poll)) return JSON.parse(m[2]).poll;
                }
                assert.ok(Date.now() < deadline, `no ${event} event`);
                const { value, done } = await reader.read();
                assert.ok(!done, `the stream closed before ${event}`);
                buf += Buffer.from(value).toString('utf8');
            }
        },
        close: () => reader.cancel().catch(() => {}),
    };
}

t('a vote is a number, a choice\'s words or an emote named as a choice, with or without "!"', () => {
    const o = ['Left', 'Right', 'PogChamp'];
    assert.deepStrictEqual(['!1', '2', ' !left ', 'RIGHT', 'PogChamp', '! 3'].map((x) => choiceOf(x, o)), [0, 1, 0, 1, 2, 2]);
    assert.deepStrictEqual(['!4', '0', 'hello', 'left right', '', '!'].map((x) => choiceOf(x, o)), [null, null, null, null, null, null]);
    assert.throws(() => checkPoll({ question: 'Q', options: ['a'] }), /2 to 10 choices/);
    assert.throws(() => checkPoll({ question: 'Q', options: ['a', ' A '] }), /the same/);
    assert.throws(() => checkPoll({ question: 'Q', options: ['a', 'b'], seconds: 5 }), /10 to 3600 seconds/);
});

t('off by default: no poll starts and the chat counts nothing', async () => {
    const api = await bootApi();
    try {
        const { definition } = await api.rt.store.definitions.create({ owner_subject: OWNER });
        const r = await request(api.base, 'POST', `/api/v1/streams/${definition.id}/polls`, { token: userToken(), body: { question: 'Q', options: ['a', 'b'] } });
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.code, 'openre.polls_off');
        assert.strictEqual(createChat({ rt: api.rt, drivers: {}, log: silent }).votes, null);
    } finally { await api.close(); }
});

t('one poll from Twitch, Kick and the button: each person once, the newest vote wins, live over SSE, final as an event', async () => {
    const clock = manualClock();
    const api = await bootApi({ env: { OPENRE_POLLS: 'on', OPENRE_CHAT_RELAY: 'on' }, clock });
    const { rt } = api;
    const twitch = fakeChat();
    const kick = fakeChat();
    const chat = createChat({ rt, drivers: { twitch, kick }, log: silent });
    const coordinator = createCoordinator({ rt, media: null, chat, log: silent });
    let live = null;
    try {
        const me = userToken();
        const viewer = userToken({ subjectId: OTHER });
        const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
        await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_abc', channel_ref: 'some_one', chat_read: true });
        await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', stream_key: 'sk_abc', channel_ref: 'some-one', chat_read: true });
        const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
        await rt.store.workers.ready(w.id);
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
        await rt.store.sessions.transition(a.session.id, 'live');
        // The viewer connected their Twitch account (id 100) to OpenVibe: on Twitch and on the button they are one person.
        await rt.db.prepare("INSERT INTO connected_accounts (owner_subject, platform, account_id, created_at, updated_at) VALUES (?, 'twitch', '100', 1, 1)").run(OTHER);

        const body = { question: 'Which way?', options: ['Left', 'Right'], seconds: 60 };
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/streams/${definition.id}/polls`, { token: viewer, body })).status, 404, 'only the owner starts one');
        const started = await request(api.base, 'POST', `/api/v1/streams/${definition.id}/polls`, { token: me, body });
        assert.strictEqual(started.status, 201, started.text);
        const poll = started.body.poll;
        assert.deepStrictEqual([poll.state, poll.options, poll.total], ['open', [{ n: 1, label: 'Left', votes: 0 }, { n: 2, label: 'Right', votes: 0 }], 0]);
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/streams/${definition.id}/polls`, { token: me, body })).status, 409, 'one at a time');

        live = await events(api.base, `/api/v1/polls/${poll.id}/live`);
        assert.strictEqual(live.res.headers.get('content-type'), 'text/event-stream');
        assert.strictEqual((await live.until('result')).total, 0);

        await coordinator.tick();
        assert.deepStrictEqual([twitch.rooms[0].room, kick.rooms[0].room], ['some_one', 'some-one']);
        twitch.say({ id: 't1', text: '!1', writer: { id: '100', login: 'ann' } });
        twitch.say({ id: 't2', text: 'right', writer: { id: '200', login: 'bob' } });
        twitch.say({ id: 't3', text: 'hello !1', writer: { id: '300', login: 'cy' } });
        kick.say({ id: 'k1', text: 'Right', writer: { id: '100', login: 'dee' } }); // Kick's 100 is somebody else
        kick.say({ id: 'k2', text: '!9', writer: { id: '400', login: 'eve' } });
        twitch.say({ id: 't4', text: '!left', writer: { id: '200', login: 'bob' } });
        await chat.votes.flush();
        let v = await live.until('result', (p) => p.total === 3);
        assert.deepStrictEqual(v.options.map((o) => o.votes), [2, 1], 'ann left, bob changed to left, dee right');
        assert.deepStrictEqual(v.by_platform, { twitch: 2, kick: 1 });

        // The button: the viewer changes their mind; still one vote (their Twitch one is replaced).
        const b = await request(api.base, 'POST', `/api/v1/polls/${poll.id}/votes`, { token: viewer, body: { choice: 2 } });
        assert.strictEqual(b.status, 200, b.text);
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/polls/${poll.id}/votes`, { token: viewer, body: { choice: 3 } })).status, 400);
        v = await live.until('result', (p) => p.by_platform.openvibe === 1);
        assert.deepStrictEqual([v.total, v.options.map((o) => o.votes), v.by_platform], [3, [1, 2], { twitch: 1, kick: 1, openvibe: 1 }]);

        const pub = await request(api.base, 'GET', `/api/v1/polls/${poll.id}`);
        assert.strictEqual(pub.status, 200);
        assert.ok(!/ann|bob|dee|usr_/.test(pub.text), 'who voted is never answered');

        assert.strictEqual((await request(api.base, 'POST', `/api/v1/polls/${poll.id}/end`, { token: viewer })).status, 404);
        const ended = await request(api.base, 'POST', `/api/v1/polls/${poll.id}/end`, { token: me });
        assert.deepStrictEqual([ended.body.poll.state, ended.body.poll.total], ['ended', 3]);
        assert.strictEqual((await live.until('ended')).state, 'ended');
        assert.strictEqual(Number((await rt.db.prepare('SELECT count(*) AS n FROM poll_votes').get()).n), 0, 'who voted is deleted');
        assert.strictEqual((await request(api.base, 'POST', `/api/v1/polls/${poll.id}/votes`, { token: viewer, body: { choice: 1 } })).status, 409);
        await coordinator.tick();
        twitch.say({ id: 't5', text: '!2', writer: { id: '500', login: 'fay' } });
        await chat.votes.flush();
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/polls/${poll.id}`)).body.poll.total, 3, 'nothing counts after the end');

        const sent = (await outboxEnvelopes(rt.db)).filter((e) => e.event_type.startsWith('openre.poll.'));
        assert.deepStrictEqual(sent.map((e) => e.event_type), ['openre.poll.started', 'openre.poll.result']);
        for (const e of sent) assert.ok(schema(e.event_type)(e.payload), `${e.event_type}: ${JSON.stringify(e.payload)}`);
        assert.deepStrictEqual(sent[1].payload.options.map((o) => o.votes), [1, 2]);

        // Time up: the coordinator ends it by itself.
        const next = await request(api.base, 'POST', `/api/v1/streams/${definition.id}/polls`, { token: me, body: { ...body, seconds: 10 } });
        assert.strictEqual(next.status, 201, next.text);
        clock.advance(11000);
        assert.strictEqual((await coordinator.tick()).pollsEnded, 1);
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${definition.id}/polls/current`, { token: me })).body.poll.state, 'ended');
    } finally {
        if (live) await live.close();
        await coordinator.stop();
        await api.close();
    }
});

t('an anon on OpenVibe counts once, named by a service only, never shown, at most OPENRE_POLL_ANONS a poll', async () => {
    const api = await bootApi({ env: { OPENRE_POLLS: 'on', OPENRE_POLL_ANONS: '2' } });
    const { rt } = api;
    try {
        const me = userToken();
        const live = serviceToken('live', ['openre.stream.write']);
        const { definition } = await rt.store.definitions.create({ owner_subject: OWNER });
        const started = await request(api.base, 'POST', `/api/v1/streams/${definition.id}/polls`, { token: me, body: { question: 'Which way?', options: ['Left', 'Right'] } });
        assert.strictEqual(started.status, 201, started.text);
        assert.strictEqual(started.body.poll.anons, 0);
        const id = started.body.poll.id;
        const vote = (voter, choice, opts = { token: live }) => request(api.base, 'POST', `/api/v1/polls/${id}/votes`, { ...opts, body: { voter, choice } });

        let r = await vote('anon:Opaque_viewer-1', 1);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.poll.total, r.body.poll.anons], [1, 1]);
        r = await vote('anon:Opaque_viewer-1', 2);
        assert.deepStrictEqual([r.body.poll.options.map((o) => o.votes), r.body.poll.anons], [[0, 1], 1], 'a later vote replaces the earlier one');
        r = await vote('anon:b', 1);
        assert.deepStrictEqual([r.body.poll.total, r.body.poll.anons], [2, 2]);

        // Full: a new anon is refused in plain words; one already counted may still change their mind; people still count.
        r = await vote('anon:c', 1);
        assert.deepStrictEqual([r.status, r.body.code], [429, 'openre.poll_anons_full']);
        assert.match(r.body.detail, /at most 2 votes from people without an account/);
        assert.strictEqual((await vote('anon:Opaque_viewer-1', 1)).status, 200);
        r = await vote(OTHER, 2);
        assert.deepStrictEqual([r.status, r.body.poll.total, r.body.poll.anons, r.body.poll.options.map((o) => o.votes)], [200, 3, 2, [2, 1]]);

        // Only 1 to 64 of [A-Za-z0-9_-] after the colon.
        for (const bad of ['anon:', `anon:${'x'.repeat(65)}`, 'anon:a b', 'anon:é', 'anon:a:b', ' anon:a', 'anon']) {
            assert.strictEqual((await vote(bad, 1)).status, 400, bad);
        }
        assert.strictEqual((await vote(`anon:${'x'.repeat(64)}`, 1)).status, 429, '64 is allowed, and the poll is full');
        // A person's own token never names an anon, nor anybody else; a service acting for another person may not vote here.
        assert.deepStrictEqual([(await vote('anon:z', 1, { token: userToken({ subjectId: OTHER }) })).status, (await vote(OTHER, 1, { token: me })).status], [403, 403]);
        assert.strictEqual((await vote('anon:z', 1, { token: live, headers: { 'X-OV-Subject': OTHER } })).status, 404);

        // Kept apart from a platform's own writers: a chat viewer whose id looks like an anon's is somebody else.
        await rt.store.polls.vote(id, { platform: 'twitch', account: 'anon:b', choice: 0 });
        await rt.store.polls.vote(id, { platform: 'anon', account: 'b', choice: 0 });
        const pub = await request(api.base, 'GET', `/api/v1/polls/${id}`);
        assert.deepStrictEqual([pub.body.poll.total, pub.body.poll.anons, pub.body.poll.by_platform], [5, 2, { openvibe: 3, twitch: 1, anon: 1 }]);
        assert.ok(!/Opaque_viewer|usr_|~anon/.test(pub.text), 'who voted is never answered');
        const rows = await rt.db.prepare('SELECT voter FROM poll_votes').all();
        assert.ok(!rows.some((x) => /Opaque_viewer/.test(x.voter)), 'the opaque id is kept hashed');

        const ended = await request(api.base, 'POST', `/api/v1/polls/${id}/end`, { token: me });
        assert.deepStrictEqual([ended.body.poll.total, ended.body.poll.anons], [5, 2]);
        assert.strictEqual(Number((await rt.db.prepare('SELECT count(*) AS n FROM poll_votes').get()).n), 0, 'deleted with the poll\'s votes');
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/polls/${id}`)).body.poll.anons, 2, 'the count is kept');
        assert.strictEqual((await vote('anon:b', 1)).status, 409);
        for (const e of (await outboxEnvelopes(rt.db)).filter((x) => x.event_type.startsWith('openre.poll.'))) {
            assert.ok(schema(e.event_type)(e.payload), `${e.event_type}: ${JSON.stringify(e.payload)}`);
        }
    } finally { await api.close(); }
});

t.run();
