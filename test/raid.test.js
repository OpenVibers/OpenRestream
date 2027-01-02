'use strict';
// Raid anywhere (server/raid, server/api/raid.js): a live streamer picks the next streamer; after a countdown that can
// be stopped, OpenVibe's viewers go along, Twitch raids where the target is on Twitch, the other chats get a friendly
// line (a link where the platform takes links, else the name; on Twitch no other service named). Nobody goes before
// the countdown ended. Off by default. Fakes of Twitch and Kick only, never the real ones.
const assert = require('assert');
const { runtime, bootApi, request, userToken, manualClock, suite, silent, tmpDir, outboxEnvelopes, OWNER, OTHER } = require('./helpers');
const { load } = require('../server/config');
const { createRaids, RETRY_MS, TWITCH_RAID_MS } = require('../server/raid');
const { targetOf, planRaid } = require('../server/raid/plan');
const { createWriters } = require('../server/chat/writers');
const { purposesOf, scopesFor } = require('../server/accounts/providers');

const t = suite('raid');
const dir = tmpDir();
const RESET = ['output_logs', 'outputs', 'destinations', 'recordings', 'ingest_sessions', 'stream_definitions', 'workers', 'event_outbox', 'leases'];
const LIVE = 'https://openvibe.live';

function fakeWriter({ plain = false, links = false } = {}) {
    const w = { max: 500, plain, links, got: [], raids: [], unraids: 0, refuse: null, room: { lines: 15, perMs: 30_000 },
        limits: () => w.room,
        write: async (target, text, a) => { w.got.push({ room: target.room, text, as: a.login }); w.session = target.session_id; return { id: `m${w.got.length}` }; } };
    if (plain) {
        w.raid = async (login) => { if (w.refuse) throw new Error(w.refuse); w.raids.push(login); return { to_id: '42' }; };
        w.unraid = async (a) => { w.unraids++; w.unraidAs = a && a.token; };
    }
    return w;
}
const accountsWith = ({ raid = true } = {}) => ({
    forDestination: async (d, purpose = 'chat') => (purpose === 'raid' && !raid ? null : { token: 'tok_secret', login: `${d.platform}_me`, broadcaster_id: '7', user_id: '7' }),
});

/** A live stream with a Twitch and a Kick destination, and raids whose countdown the test fires by hand. */
async function setup({ raid = true, env = {}, accounts = accountsWith({ raid }) } = {}) {
    const clock = manualClock();
    const rt = await runtime({ clock, dir, env: { OPENRE_RAID: 'on', ...env } });
    for (const table of RESET) await rt.db.prepare(`DELETE FROM ${table}`).run();
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER });
    await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'alexlive' });
    await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', channel_ref: 'alexlive' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    const writers = { twitch: fakeWriter({ plain: true }), kick: fakeWriter() };
    const timers = [];
    const raids = createRaids({ rt, writers, accounts, log: silent,
        schedule: (fn, ms) => { const x = { fn, ms, off: false }; timers.push(x); return () => { x.off = true; }; } });
    const fire = async () => { const x = timers.pop(); if (x && !x.off) await x.fn(); await new Promise((r) => setImmediate(r)); };
    const types = async () => (await outboxEnvelopes(rt.db)).filter((e) => /^openre\.raid\./.test(e.event_type));
    return { rt, clock, definition, session: a.session, writers, raids, timers, fire, types };
}

t('off by default: no OPENRE_RAID, no raid route', async () => {
    assert.strictEqual(load({}).raid.enabled, false);
    const api = await bootApi({ dir });
    const r = await request(api.base, 'GET', '/api/v1/streams/std_01J00000000000000000000000/raid', { cookie: `ov_token=${userToken()}` });
    assert.strictEqual(r.status, 404);
    await api.close();
});

t('the target is checked: an OpenVibe channel or a platform channel, a name that can never be a link', () => {
    assert.deepStrictEqual(targetOf({ place: 'openvibe', channel: 'bob', name: 'Bob' }, { liveUrl: LIVE }), { place: 'openvibe', channel: 'bob', name: 'Bob', url: 'https://openvibe.live/bob' });
    assert.deepStrictEqual(targetOf({ place: 'twitch', channel: 'BobLive' }, { liveUrl: LIVE }), { place: 'twitch', channel: 'boblive', name: 'boblive', url: 'https://www.twitch.tv/boblive' });
    assert.strictEqual(targetOf({ place: 'openvibe', channel: 'bob', name: 'visit evil.example' }, { liveUrl: LIVE }).name, 'visit evilexample');
    assert.ok(targetOf({ place: 'openvibe', channel: 'bob/../x' }, { liveUrl: LIVE }).error);
    assert.ok(targetOf({ place: 'twitch', channel: 'no spaces' }, { liveUrl: LIVE }).error);
    assert.ok(targetOf({ place: 'robotstreamer', channel: 'bob' }, { liveUrl: LIVE }).error);
});

t('each platform in its own style: Twitch names no other service, a link only where links are taken', () => {
    const to = targetOf({ place: 'openvibe', channel: 'bob', name: 'Bob' }, { liveUrl: LIVE });
    const dests = [{ id: 'd1', platform: 'twitch', channel_ref: 'me' }, { id: 'd2', platform: 'kick', channel_ref: 'me' }, { id: 'd3', platform: 'youtube', channel_ref: 'UCabcdefghij' }];
    const rights = { d1: { chat: true }, d2: { chat: true }, d3: { chat: true } };
    const places = planRaid({ target: to, destinations: dests, writers: { twitch: fakeWriter({ plain: true }), kick: fakeWriter() }, rights });
    assert.deepStrictEqual(places, [
        { place: 'openvibe', does: 'move' },
        { place: 'twitch', destination_id: 'd1', does: 'line', text: 'Thanks for watching! Next we go to Bob.' },
        { place: 'kick', destination_id: 'd2', does: 'line', text: 'Thanks for watching! Next we go to Bob on OpenVibe.' },
        { place: 'youtube', destination_id: 'd3', does: 'nothing', why: 'no_chat' },
    ]);
    const linked = planRaid({ target: to, destinations: [dests[1]], writers: { kick: fakeWriter({ links: true }) }, rights });
    assert.strictEqual(linked[1].text, 'Thanks for watching! Next we go to Bob on OpenVibe: https://openvibe.live/bob');
    const notConnected = planRaid({ target: to, destinations: [dests[1]], writers: { kick: fakeWriter() }, rights: {} });
    assert.deepStrictEqual(notConnected[1], { place: 'kick', destination_id: 'd2', does: 'nothing', why: 'not_connected' });
});

t('a rerun is not the streamer live: no raid from it, and Twitch is never asked', async () => {
    const s = await setup();
    // Always on (workers/rerun-sessions.js): the stream's open session plays a recording again.
    await s.rt.db.prepare('UPDATE ingest_sessions SET media_info = ? WHERE id = ?').run(JSON.stringify({ source: 'rerun' }), s.session.id);
    await s.rt.store.sessions.transition(s.session.id, 'live');
    assert.strictEqual((await s.rt.store.sessions.get(s.session.id)).rerun, true);
    await assert.rejects(s.raids.start(s.definition, { to: { place: 'twitch', channel: 'bob' }, countdown_s: 10 }), { code: 'openre.not_live' });
    assert.deepStrictEqual(s.writers.twitch.raids, [], 'no raid asked of Twitch for a channel that is offline there');
    assert.deepStrictEqual(await s.types(), [], 'no countdown, so nobody is moved');
    assert.strictEqual(s.timers.length, 0);
});

t('the countdown comes first; nobody goes before it ended; then everybody goes', async () => {
    const s = await setup();
    await assert.rejects(s.raids.start(s.definition, { to: { place: 'openvibe', channel: 'bob' } }), { code: 'openre.not_live' });
    await s.rt.store.sessions.transition(s.session.id, 'live');
    const raid = await s.raids.start(s.definition, { to: { place: 'openvibe', channel: 'bob', name: 'Bob' }, from_name: 'Alex', countdown_s: 20 }, OWNER);
    assert.strictEqual(raid.state, 'counting');
    assert.strictEqual(s.timers[0].ms, 20000);
    await assert.rejects(s.raids.start(s.definition, { to: { place: 'openvibe', channel: 'eve' } }), { code: 'openre.raid_counting' });
    let events = await s.types();
    assert.deepStrictEqual(events.map((e) => e.event_type), ['openre.raid.counting']);
    assert.deepStrictEqual(events[0].payload.places, [{ place: 'openvibe', does: 'move' }, { place: 'twitch', does: 'line' }, { place: 'kick', does: 'line' }]);
    assert.strictEqual(events[0].payload.from_name, 'Alex');
    assert.doesNotMatch(JSON.stringify(events), /tok_secret/);

    s.clock.advance(5000);
    await s.fire(); // a timer that fires early (or a clock that jumped) moves nobody
    assert.deepStrictEqual((await s.types()).map((e) => e.event_type), ['openre.raid.counting']);
    assert.deepStrictEqual([s.writers.twitch.got, s.writers.kick.got], [[], []]);
    assert.strictEqual(s.timers.at(-1).ms, 15000, 'waits for the rest');

    s.clock.advance(15000);
    await s.fire();
    events = await s.types();
    assert.deepStrictEqual(events.map((e) => e.event_type), ['openre.raid.counting', 'openre.raid.go']);
    assert.strictEqual(events[1].payload.raid_id, events[0].payload.raid_id, 'Live moves the viewers who saw this countdown');
    assert.deepStrictEqual(s.writers.twitch.got, [{ room: 'alexlive', text: 'Thanks for watching! Next we go to Bob.', as: 'twitch_me' }]);
    assert.deepStrictEqual(s.writers.kick.got.map((g) => g.text), ['Thanks for watching! Next we go to Bob on OpenVibe.']);
    assert.strictEqual(s.raids.current(s.definition.id).state, 'gone');
});

t('a chat that takes no lines now (YouTube\'s day used up) gets none and says why; the line knows its session', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    s.writers.kick.room = { lines: 0, perMs: 60_000, why: 'Kick takes no lines today.' };
    await s.raids.start(s.definition, { to: { place: 'openvibe', channel: 'bob' } }, OWNER);
    s.clock.advance(30000);
    await s.fire();
    const gone = s.raids.current(s.definition.id);
    assert.strictEqual(gone.state, 'gone', 'everybody still goes');
    assert.deepStrictEqual(s.writers.kick.got, []);
    assert.deepStrictEqual(gone.places.find((p) => p.place === 'kick'), { place: 'kick', destination_id: gone.places[2].destination_id, does: 'line', why: undefined, error: 'Kick takes no lines today.', done: undefined });
    assert.strictEqual(s.writers.twitch.got.length, 1);
    assert.strictEqual(s.writers.twitch.session, s.session.id, 'YouTube finds its live chat by the session');
});

t('stopped during the countdown: nobody goes, Twitch\'s own raid is taken back', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    const raid = await s.raids.start(s.definition, { to: { place: 'twitch', channel: 'BobLive' } }, OWNER);
    assert.deepStrictEqual(raid.places.map((p) => p.does), ['move', 'raid', 'line']);
    assert.deepStrictEqual(s.writers.twitch.raids, ['boblive'], 'Twitch counts down with its own raid');
    assert.strictEqual((await s.raids.stop(s.definition, OWNER)).state, 'stopped');
    assert.strictEqual(s.writers.twitch.unraids, 1);
    s.clock.advance(60000);
    await s.fire();
    assert.deepStrictEqual((await s.types()).map((e) => e.event_type), ['openre.raid.counting', 'openre.raid.stopped']);
    assert.deepStrictEqual([s.writers.twitch.got, s.writers.kick.got], [[], []]);
    await assert.rejects(s.raids.stop(s.definition), { code: 'openre.no_raid' });
});

t('Twitch refuses the raid, or the right is missing: its friendly line instead; never your own channel', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    s.writers.twitch.refuse = 'Twitch answered with an error (409).';
    const raid = await s.raids.start(s.definition, { to: { place: 'twitch', channel: 'boblive' } });
    assert.deepStrictEqual(raid.places[1], { place: 'twitch', destination_id: raid.places[1].destination_id, does: 'line', why: undefined, error: 'Twitch answered with an error (409).', done: undefined });
    await s.raids.stop(s.definition);
    const n = await setup({ raid: false });
    await n.rt.store.sessions.transition(n.session.id, 'live');
    assert.strictEqual((await n.raids.start(n.definition, { to: { place: 'twitch', channel: 'boblive' } })).places[1].does, 'line');
    await n.raids.stop(n.definition);
    await assert.rejects(n.raids.start(n.definition, { to: { place: 'kick', channel: 'alexlive' } }), { code: 'openre.raid_self' });
    await assert.rejects(n.raids.start(n.definition, { to: { place: 'openvibe', channel: 'bob' }, countdown_s: 3 }), { code: 'openre.invalid_countdown' });
});

t('the countdown could not be announced: no raid stays behind, Twitch\'s is taken back', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    const enqueue = s.rt.events.enqueue;
    s.rt.events.enqueue = async () => { throw new Error('outbox down'); };
    await assert.rejects(s.raids.start(s.definition, { to: { place: 'twitch', channel: 'boblive' } }), /outbox down/);
    s.rt.events.enqueue = enqueue;
    assert.deepStrictEqual([s.writers.twitch.raids, s.writers.twitch.unraids, s.timers.length], [['boblive'], 1, 0]);
    assert.strictEqual(s.raids.current(s.definition.id), null);
    assert.strictEqual((await s.raids.start(s.definition, { to: { place: 'openvibe', channel: 'bob' } })).state, 'counting');
});

t('stop-outbox-down: stopped while the outbox is down, Twitch\'s raid is still taken back once and the event is sent again', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    await s.raids.start(s.definition, { to: { place: 'twitch', channel: 'boblive' } }, OWNER);
    const countdown = s.timers[0];
    const enqueue = s.rt.events.enqueue;
    s.rt.events.enqueue = async () => { throw new Error('outbox down'); };
    await assert.rejects(s.raids.stop(s.definition, OWNER), /outbox down/);
    assert.deepStrictEqual([s.writers.twitch.unraids, s.raids.current(s.definition.id).state, countdown.off], [1, 'stopped', true], 'nobody goes though the event failed');
    await assert.rejects(s.raids.stop(s.definition, OWNER), /outbox down/, 'a retry while it is still down says so again');
    s.rt.events.enqueue = enqueue;
    assert.strictEqual((await s.raids.stop(s.definition, OWNER)).state, 'stopped', 'the stop can be retried');
    assert.deepStrictEqual((await s.types()).map((e) => e.event_type), ['openre.raid.counting', 'openre.raid.stopped']);
    assert.strictEqual(s.writers.twitch.unraids, 1, 'the retry does not take the raid back again');
    while (s.timers.some((x) => !x.off)) await s.fire(); // the countdown and the retries that come by themselves
    assert.deepStrictEqual((await s.types()).map((e) => e.event_type), ['openre.raid.counting', 'openre.raid.stopped'], 'sent once');
    assert.deepStrictEqual([s.writers.twitch.got, s.writers.kick.got, s.writers.twitch.unraids], [[], [], 1]);
    await assert.rejects(s.raids.stop(s.definition), { code: 'openre.no_raid' });
});

t('go-outbox-down: the end while the outbox is down still writes each line once, openre.raid.go is sent again by itself', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    await s.raids.start(s.definition, { to: { place: 'openvibe', channel: 'bob', name: 'Bob' } }, OWNER);
    s.clock.advance(30000);
    const enqueue = s.rt.events.enqueue;
    s.rt.events.enqueue = async () => { throw new Error('outbox down'); };
    await s.fire();
    assert.strictEqual(s.raids.current(s.definition.id).state, 'gone');
    assert.deepStrictEqual([s.writers.twitch.got.length, s.writers.kick.got.length], [1, 1], 'the lines do not wait for the event');
    assert.deepStrictEqual((await s.types()).map((e) => e.event_type), ['openre.raid.counting']);
    assert.strictEqual(s.timers.at(-1).ms, RETRY_MS, 'the event is tried again by itself');
    await assert.rejects(s.raids.go(s.definition.id), /outbox down/);
    s.rt.events.enqueue = enqueue;
    await s.fire();
    const events = await s.types();
    assert.deepStrictEqual(events.map((e) => e.event_type), ['openre.raid.counting', 'openre.raid.go']);
    assert.strictEqual(events[1].payload.raid_id, events[0].payload.raid_id, 'Live moves the viewers who saw this countdown');
    assert.strictEqual((await s.raids.go(s.definition.id)).state, 'gone');
    while (s.timers.some((x) => !x.off)) await s.fire();
    assert.deepStrictEqual((await s.types()).map((e) => e.event_type), ['openre.raid.counting', 'openre.raid.go'], 'sent once');
    assert.deepStrictEqual([s.writers.twitch.got.length, s.writers.kick.got.length], [1, 1], 'no line twice');
});

t('twitch-reply-lost: Twitch started the raid but its answer was lost; a stop still takes it back', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    s.writers.twitch.raid = async (login) => { s.writers.twitch.raids.push(login); throw new Error('Could not reach Twitch (no answer in time).'); };
    const raid = await s.raids.start(s.definition, { to: { place: 'twitch', channel: 'boblive' } }, OWNER);
    assert.strictEqual(raid.places[1].does, 'line', 'its line is said instead at the end');
    await s.raids.stop(s.definition, OWNER);
    assert.strictEqual(s.writers.twitch.unraids, 1, 'a raid whose answer was lost may be running at Twitch');
    // The same when the countdown could not be announced.
    const n = await setup();
    await n.rt.store.sessions.transition(n.session.id, 'live');
    n.writers.twitch.raid = async () => { throw new Error('Twitch answered with an error (503).'); };
    n.rt.events.enqueue = async () => { throw new Error('outbox down'); };
    await assert.rejects(n.raids.start(n.definition, { to: { place: 'twitch', channel: 'boblive' } }), /outbox down/);
    assert.strictEqual(n.writers.twitch.unraids, 1);
});

t('stop-lookup-fails: the account cannot be looked up at the stop; Twitch\'s raid is still taken back, as the account it was asked as', async () => {
    let down = false;
    const accounts = { forDestination: async (d, purpose = 'chat') => {
        if (down) throw new Error('database unavailable');
        return { token: `tok_${purpose}`, login: `${d.platform}_me`, broadcaster_id: '7', user_id: '7' };
    } };
    const s = await setup({ accounts });
    await s.rt.store.sessions.transition(s.session.id, 'live');
    await s.raids.start(s.definition, { to: { place: 'twitch', channel: 'boblive' } }, OWNER);
    down = true;
    const stopped = await s.raids.stop(s.definition, OWNER);
    assert.deepStrictEqual([s.writers.twitch.unraids, s.writers.twitch.unraidAs], [1, 'tok_raid'], 'a failed lookup is not "nothing to take back"');
    assert.strictEqual(stopped.places[1].error, undefined);
    // Twitch refuses to take it back: the stop says so, never a quiet success.
    const n = await setup();
    await n.rt.store.sessions.transition(n.session.id, 'live');
    await n.raids.start(n.definition, { to: { place: 'twitch', channel: 'boblive' } }, OWNER);
    n.writers.twitch.unraid = async () => { throw new Error('Twitch answered with an error (500).'); };
    assert.match((await n.raids.stop(n.definition, OWNER)).places[1].error, /could not be taken back/);
});

t('twitch-long-countdown: Twitch\'s raid goes by itself after 90 s, so a 120 s countdown asks for it 90 s before its end', async () => {
    const s = await setup();
    await s.rt.store.sessions.transition(s.session.id, 'live');
    await s.raids.start(s.definition, { to: { place: 'twitch', channel: 'boblive' }, countdown_s: 120 }, OWNER);
    assert.deepStrictEqual(s.writers.twitch.raids, [], 'not asked at the start: Twitch would go 30 s early');
    assert.deepStrictEqual(s.timers.map((x) => x.ms), [120000, 120000 - TWITCH_RAID_MS]);
    s.clock.advance(120000 - TWITCH_RAID_MS);
    await s.fire();
    assert.deepStrictEqual(s.writers.twitch.raids, ['boblive'], 'asked 90 s before the end');
    await s.raids.stop(s.definition, OWNER);
    assert.strictEqual(s.writers.twitch.unraids, 1);
    // Stopped before Twitch was asked: it never is.
    const n = await setup();
    await n.rt.store.sessions.transition(n.session.id, 'live');
    await n.raids.start(n.definition, { to: { place: 'twitch', channel: 'boblive' }, countdown_s: 100 }, OWNER);
    await n.raids.stop(n.definition, OWNER);
    while (n.timers.some((x) => !x.off)) await n.fire();
    assert.deepStrictEqual([n.writers.twitch.raids, n.writers.twitch.unraids], [[], 0]);
    // Stopped while Twitch was being asked: taken back once it answered.
    const m = await setup();
    await m.rt.store.sessions.transition(m.session.id, 'live');
    await m.raids.start(m.definition, { to: { place: 'twitch', channel: 'boblive' }, countdown_s: 120 }, OWNER);
    let answer;
    const order = [];
    m.writers.twitch.raid = (login) => { m.writers.twitch.raids.push(login); return new Promise((res) => { answer = () => { order.push('raided'); res({ to_id: '42' }); }; }); };
    m.writers.twitch.unraid = async () => { order.push('unraid'); };
    m.clock.advance(120000 - TWITCH_RAID_MS);
    const asking = m.timers.pop().fn();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(m.writers.twitch.raids, ['boblive']);
    await m.raids.stop(m.definition, OWNER);
    answer();
    await asking;
    assert.deepStrictEqual(order, ['unraid', 'raided', 'unraid'], 'the raid that landed after the stop is taken back');
    assert.strictEqual(m.raids.current(m.definition.id).state, 'stopped');
    // A countdown of 90 s or less still asks at the start, so Twitch shows its own countdown.
    const q = await setup();
    await q.rt.store.sessions.transition(q.session.id, 'live');
    await q.raids.start(q.definition, { to: { place: 'twitch', channel: 'boblive' }, countdown_s: 90 }, OWNER);
    assert.deepStrictEqual(q.writers.twitch.raids, ['boblive']);
    await q.raids.stop(q.definition, OWNER);
});

t('Twitch\'s raid through Helix with channel:manage:raids; the right is asked for only with ?for=raid', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        calls.push(`${init.method || 'GET'} ${u.pathname}?${u.searchParams}`);
        if (u.pathname === '/helix/users') return { ok: true, status: 200, json: async () => ({ data: [{ id: '4242', login: 'boblive' }] }) };
        return { ok: true, status: 204, json: async () => ({}) };
    };
    const w = createWriters({ fetchImpl, urls: { twitch: 'https://twitch.fake' } }).twitch;
    assert.deepStrictEqual(await w.raid('boblive', { token: 't', broadcaster_id: '7' }), { to_id: '4242' });
    await w.unraid({ token: 't', broadcaster_id: '7' });
    assert.deepStrictEqual(calls, ['GET /helix/users?login=boblive', 'POST /helix/raids?from_broadcaster_id=7&to_broadcaster_id=4242', 'DELETE /helix/raids?broadcaster_id=7']);
    assert.deepStrictEqual(scopesFor('twitch', ['chat']), ['user:write:chat']);
    assert.deepStrictEqual(scopesFor('twitch', ['chat', 'raid']), ['user:write:chat', 'channel:manage:raids']);
    assert.deepStrictEqual(purposesOf('twitch', 'user:write:chat channel:manage:raids'), ['chat', 'raid']);
    assert.deepStrictEqual(purposesOf('kick', 'chat:write'), ['chat']);
});

t('the API: the owner starts, sees and stops a raid; somebody else finds no stream', async () => {
    const api = await bootApi({ dir, env: { OPENRE_RAID: 'on' } });
    for (const table of RESET) await api.rt.db.prepare(`DELETE FROM ${table}`).run();
    const { definition, key } = await api.rt.store.definitions.create({ owner_subject: OWNER });
    const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await api.rt.store.workers.ready(w.id);
    const a = await api.rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await api.rt.store.workers.get(w.id) });
    await api.rt.store.sessions.transition(a.session.id, 'live');
    const me = `ov_token=${userToken()}`;
    const path = `/api/v1/streams/${definition.id}/raid`;
    assert.strictEqual((await request(api.base, 'GET', path, { cookie: `ov_token=${userToken({ subjectId: OTHER })}` })).status, 404);
    const started = await request(api.base, 'POST', path, { token: userToken(), body: { to: { place: 'openvibe', channel: 'bob' } } });
    assert.strictEqual(started.status, 201);
    assert.strictEqual(started.body.raid.countdown_ms, 30000);
    assert.strictEqual((await request(api.base, 'GET', path, { cookie: me })).body.raid.state, 'counting');
    assert.strictEqual((await request(api.base, 'POST', path, { token: userToken(), body: { to: { place: 'openvibe', channel: '' } } })).status, 409);
    const stopped = await request(api.base, 'DELETE', path, { token: userToken() });
    assert.strictEqual(stopped.body.raid.state, 'stopped');
    await api.close();
});
t.run();
