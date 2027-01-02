'use strict';
// Who came from where (server/audience.js, OPENRE_AUDIENCE): a live session's places are counted a minute (viewers, chat
// lines, people, wrote before, paid) and answered per place at GET /api/v1/sessions/:id/audience. A minute without a
// sample is a gap (null), a place that joins late starts late, a session over midnight is one line, a place that does
// not say is null and named; "wrote before" keeps only a keyed hash for 30 days; export and deletion carry it.
const assert = require('assert');
const { bootApi, request, userToken, manualClock, suite, silent, OWNER, OTHER, SECRETS_KEY } = require('./helpers');
const { createCoordinator } = require('../server/coordinator');
const { createChat } = require('../server/chat');
const { createAudience, writerKeys, LIFE_MS } = require('../server/audience');
const { exportFiles, eraseRows } = require('../server/account-data');

const t = suite('audience');
const MIN = 60_000;
const DAY = 24 * 3600_000;

function fakeChat() {
    const rooms = [];
    return { rooms, say: (line) => rooms[rooms.length - 1].on.line(line), connect(room, on) { rooms.push({ room, on }); on.open(); return { close() {} }; } };
}

// Live's viewers answer for OpenVibe's place; everything else is not reached.
const live = { count: 4, asked: [] };
async function fetchImpl(url) {
    const u = String(url);
    if (u.includes('/api/streams/channel/')) { live.asked.push(u); return new Response(JSON.stringify({ places: [{ key: 'openvibe', count: live.count }] }), { status: 200 }); }
    return new Response('{}', { status: 404 });
}

t('off by default: the route says so and the coordinator counts nothing', async () => {
    const api = await bootApi();
    try {
        const { definition, key } = await api.rt.store.definitions.create({ owner_subject: OWNER });
        const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
        await api.rt.store.workers.ready(w.id);
        const a = await api.rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await api.rt.store.workers.get(w.id) });
        const r = await request(api.base, 'GET', `/api/v1/sessions/${a.session.id}/audience`, { token: userToken() });
        assert.deepStrictEqual([r.status, r.body.code], [404, 'openre.audience_off']);
        assert.strictEqual(createCoordinator({ rt: api.rt, media: null, log: silent }).audience, null);
    } finally { await api.close(); }
});

t('a session over midnight: a gap, a place that joins late, wrote before, no names kept; export and deletion', async () => {
    const clock = manualClock(Date.UTC(2026, 11, 31, 23, 58, 5));
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on', OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_PLATFORMS: 'twitch,kick' }, clock, fetchImpl });
    const { rt } = api;
    const twitch = fakeChat();
    const kick = fakeChat();
    const chat = createChat({ rt, drivers: { twitch, kick }, log: silent });
    // The platforms' counts: Twitch says 10, then 12; Kick says nothing (no credentials), its relay says 7.
    const said = { twitch: [10, 12, 12], kick: [] };
    const viewersFor = async (d) => (d.platform === 'twitch' ? { viewers: said.twitch.shift() ?? null, reason: 'unavailable' } : { viewers: null, reason: 'no_credentials' });
    const audience = createAudience({ rt, viewersFor, relayViewers: () => chat.status(), log: silent });
    const coordinator = createCoordinator({ rt, media: null, chat, audience, log: silent });
    const keyOf = writerKeys(SECRETS_KEY);
    try {
        const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, mirror_to_live: true });
        await rt.store.definitions.addRef(definition.id, { service: 'live', type: 'managed_stream', id: '12', label: 'https://openvibe.live/@streamer' });
        await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_abc', channel_ref: 'some_one', chat_read: true });
        const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
        await rt.store.workers.ready(w.id);
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
        await rt.store.sessions.transition(a.session.id, 'live');
        // Before: 100 wrote here 10 days ago (wrote before), 300 wrote 31 days ago (past its life: new, and that row goes).
        const before = (id, ago) => rt.db.exec("INSERT INTO audience_writers (stream_id, writer_key, session_id, seen_at) VALUES ($1, $2, 'ses_old', $3)", [definition.id, keyOf(definition.id, 'twitch', id), clock.now() - ago]);
        await before('100', 10 * DAY);
        await before('300', LIFE_MS + DAY);
        // The worker beats before each tick (a session of a worker without one would fail).
        const tick = async () => { await rt.store.workers.heartbeat(w.id); await coordinator.tick(); await audience.idle(); };

        await tick();
        twitch.say({ id: 't1', text: 'hi from ann', writer: { id: '100', login: 'ann' } });
        twitch.say({ id: 't2', text: 'again', writer: { id: '100', login: 'ann' } });
        twitch.say({ id: 't3', text: 'yo', writer: { id: '300', login: 'cy' } });
        clock.advance(MIN);                       // 23:59:05: 23:58 is written
        await tick();
        clock.advance(MIN);                       // 00:00:05, no tick: 23:59 gets no sample
        // Kick joins late, after midnight.
        await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', stream_key: 'sk_abc', channel_ref: 'some-one', chat_read: true });
        clock.advance(MIN);                       // 00:01:05: written as 00:00
        await tick();
        twitch.say({ id: 't4', text: 'still here', writer: { id: '100', login: 'ann' } });
        kick.say({ id: 'k1', text: 'hello', writer: { id: '100', login: 'dee' } });   // Kick's 100 is somebody else
        kick.rooms[0].on.viewers({ count: 7, live: true });
        clock.advance(MIN);                       // 00:02:05: 00:01 is written
        await tick();

        const r = await request(api.base, 'GET', `/api/v1/sessions/${a.session.id}/audience`, { token: userToken() });
        assert.strictEqual(r.status, 200, r.text);
        const au = r.body.audience;
        assert.deepStrictEqual([au.start, au.minutes, au.step_seconds], ['2026-12-31T23:58:00.000Z', 4, 60], 'one line over midnight, 23:58 to 00:01');
        const by = Object.fromEntries(au.places.map((p) => [p.place, p]));
        assert.deepStrictEqual(Object.keys(by).sort(), ['kick', 'openvibe', 'twitch']);
        assert.deepStrictEqual(by.twitch.viewers, [10, null, 12, 12], 'the minute without a sample is a gap');
        assert.deepStrictEqual([by.twitch.average, by.twitch.peak], [11, 12]);
        assert.deepStrictEqual(by.twitch.minutes_watched, { value: 34, estimate: true, sampled_minutes: 3 });
        assert.deepStrictEqual(by.twitch.chat, { lines: 4, people: 2, wrote_before: 1 }, '100 wrote 10 days ago; 300 only 31 days ago; no paid lines, no paid key');
        assert.deepStrictEqual(by.kick.viewers, [null, null, null, 7], 'joined late; its count from the relay');
        assert.deepStrictEqual(by.kick.chat, { lines: 1, people: 1, wrote_before: 0 });
        assert.deepStrictEqual(by.openvibe.viewers, [4, null, 4, 4]);
        assert.strictEqual(by.openvibe.chat, null);
        assert.deepStrictEqual(by.openvibe.not_given, [{ what: 'chat', why: 'counted_by_openvibe_chat' }]);
        assert.match(live.asked[0], /\/api\/streams\/channel\/streamer\/viewers\?slot=12$/);

        // Only counts and keyed hashes: no login, id or text of anybody, and 300's old row is gone (its life ended).
        const kept = JSON.stringify([...await rt.db.many('SELECT * FROM audience_minutes'), ...await rt.db.many('SELECT * FROM audience_writers')]);
        for (const word of ['ann', 'dee', 'cy', 'hello', 'still here', '"100"', '"300"']) assert.ok(!kept.includes(word), `${word} is not kept`);
        const writers = await rt.db.many('SELECT writer_key, seen_at FROM audience_writers WHERE stream_id = $1 ORDER BY writer_key', [definition.id]);
        assert.strictEqual(writers.length, 3, 'twitch 100, twitch 300 (new again), kick 100');
        assert.ok(writers.every((x) => Number(x.seen_at) > clock.now() - 5 * MIN), 'the 31-day-old row was replaced, none older kept');
        assert.notStrictEqual(keyOf(definition.id, 'twitch', '100'), keyOf(definition.id, 'kick', '100'), 'by platform');
        assert.notStrictEqual(keyOf(definition.id, 'twitch', '100'), keyOf('str_other', 'twitch', '100'), 'by stream');
        assert.notStrictEqual(keyOf(definition.id, 'twitch', '100'), writerKeys('f'.repeat(64))(definition.id, 'twitch', '100'), 'by key');
        // Its end of life: 30 days after the last line, the next minute written deletes it.
        clock.advance(LIFE_MS + MIN);
        await tick();
        assert.strictEqual(Number(await rt.db.value('SELECT count(*) FROM audience_writers')), 0);

        // Export and deletion. OTHER connected Twitch 100: their "wrote before" in OWNER's stream goes with their account.
        await before('100', DAY);
        await before('400', DAY);
        await rt.db.prepare("INSERT INTO connected_accounts (owner_subject, platform, account_id, created_at, updated_at) VALUES (?, 'twitch', '100', 1, 1)").run(OTHER);
        const files = Object.fromEntries((await exportFiles(rt.db, OWNER, { rowLimit: 100 })).map((f) => [f.name, f.content]));
        assert.ok(files['audience.json'].length >= 6 && files['audience.json'].every((x) => x.session_id === a.session.id));
        assert.deepStrictEqual(files['audience_wrote_before.json'].map((x) => [x.stream_id, x.people_kept]), [[definition.id, 2]]);
        assert.ok(!JSON.stringify(files['audience_wrote_before.json']).includes(keyOf(definition.id, 'twitch', '400')), 'never the hashes');
        const counts = () => ({ erased: {}, retained: {}, add: (m, k, n) => { m[k] = (m[k] || 0) + Number(n || 0); } });
        const writerKey = keyOf;
        let c = counts();
        await rt.db.tx((tx) => eraseRows(tx, [OTHER], c, { writerKey }));
        assert.strictEqual(c.erased.audience_wrote_before, 1);
        assert.deepStrictEqual((await rt.db.many('SELECT writer_key FROM audience_writers')).map((x) => x.writer_key), [keyOf(definition.id, 'twitch', '400')]);
        await rt.store.sessions.transition(a.session.id, 'ending');
        await rt.store.sessions.transition(a.session.id, 'ended');
        c = counts();
        await rt.db.tx((tx) => eraseRows(tx, [OWNER], c, { writerKey }));
        assert.ok(c.erased.audience >= 6);
        assert.strictEqual(Number(await rt.db.value('SELECT count(*) FROM audience_minutes')) + Number(await rt.db.value('SELECT count(*) FROM audience_writers')), 0);
    } finally { await coordinator.stop(); await api.close(); }
});

t('no data: a session nobody sampled answers no places, not zeros', async () => {
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' } });
    try {
        const { definition, key } = await api.rt.store.definitions.create({ owner_subject: OWNER });
        const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
        await api.rt.store.workers.ready(w.id);
        const a = await api.rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await api.rt.store.workers.get(w.id) });
        const r = await request(api.base, 'GET', `/api/v1/sessions/${a.session.id}/audience`, { token: userToken() });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.audience.places, r.body.audience.minutes, r.body.audience.start], [[], 0, null]);
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/sessions/${a.session.id}/audience`, { token: userToken({ subjectId: OTHER }) })).status, 404, 'only the streamer');
    } finally { await api.close(); }
});

t.run();
