'use strict';
// Who came from where over the days (server/audience-days.js, OPENRE_AUDIENCE): GET /api/v1/streams/:id/audience per
// place, as a week by hour in a time zone the caller passes and we check (a session over midnight, a week boundary that
// exists in one time zone only), per title and category from 5 streams on (else how many are missing); the title and
// category come from one title everywhere (in the export and deletion); openre.session.audience goes out once when a
// counted session ended; the page.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { bootApi, request, userToken, manualClock, suite, silent, outboxEnvelopes, OWNER, OTHER, ROOT, SECRETS_KEY } = require('./helpers');
const { createAudience, writerKeys } = require('../server/audience');
const { zoneOf, daysOf } = require('../server/audience-days');
const { exportFiles, eraseRows } = require('../server/account-data');

const t = suite('audience-days');
const MIN = 60_000;
const DAY = 24 * 3600_000;
const NOW = Date.UTC(2027, 0, 4, 12, 0, 0);           // Monday 4 January 2027, 12:00 UTC
const A = Date.UTC(2027, 0, 3, 23, 58);                // Sunday 23:58 UTC: over midnight, and into Monday
const B = Date.UTC(2026, 11, 27, 22, 58);              // Sunday 22:58 UTC, in Berlin 23:58: Monday there only
const schema = addFormats(new Ajv({ strict: false })).compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', 'openre.session.audience.v1.json'), 'utf8')));

async function stream(rt, owner = OWNER) {
    const { definition, key } = await rt.store.definitions.create({ owner_subject: owner, title: 'My stream' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await rt.store.workers.ready(w.id);
    /** An ended session counted from `start`: places → viewers a minute (null: no number), with its title and category. */
    const session = async (start, places, { title = 'My stream', category = null, rows = {} } = {}) => {
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
        const id = a.session.id;
        const len = Math.max(...Object.values(places).map((v) => v.length));
        await rt.db.exec("UPDATE ingest_sessions SET state = 'ended', live_at = $2, ended_at = $3 WHERE id = $1", [id, start, start + len * MIN]);
        for (const [place, viewers] of Object.entries(places)) {
            for (const [i, v] of viewers.entries()) {
                const r = { why: v == null ? 'no_credentials' : null, lines: 0, people: 0, came_back: 0, paid: 0, ...(i === 0 ? rows[place] : {}) };
                await rt.db.exec('INSERT INTO audience_minutes (session_id, place, minute, viewers, why, lines, people, came_back, paid) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
                    [id, place, start + i * MIN, v, r.why, r.lines, r.people, r.came_back, r.paid]);
            }
        }
        await rt.db.exec('INSERT INTO audience_sessions (session_id, stream_id, title, category, told_at) VALUES ($1, $2, $3, $4, 1)', [id, definition.id, title, category]);
        return id;
    };
    /** A writer's row (one a writer of the stream): its place (null: written before 0035), last line, last come back. */
    const writer = (name, place, seen, back = null) => rt.db.exec("INSERT INTO audience_writers (stream_id, writer_key, session_id, seen_at, place, came_back_at) VALUES ($1, $2, 'ses_old', $3, $4, $5)",
        [definition.id, `${place}:${name}`, seen, place, back]);
    return { definition, key, worker: w, session, writer };
}

t('the days: per place, the week in a checked time zone, a session over midnight and a week boundary; 5 streams to compare', async () => {
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' }, clock: manualClock(NOW) });
    try {
        const { definition, session, writer } = await stream(api.rt);
        const get = (q = '', token = userToken()) => request(api.base, 'GET', `/api/v1/streams/${definition.id}/audience${q}`, { token });
        await session(A, { twitch: [10, null, 12, 12], openvibe: [4, 4, 4, 4], kick: [null] }, { title: 'Chess night', category: 'Chess', rows: { twitch: { lines: 3, people: 2, came_back: 1 }, kick: { lines: 1, people: 1 } } });
        await writer('ann', 'twitch', A);
        await writer('bo', 'twitch', A, A);
        await writer('cy', 'kick', A);
        // B's first minute is only some of Twitch's destinations (one did not say): a part, named as such.
        await session(B, { twitch: [5, 5, 5, 5] }, { title: 'Chess night', category: 'Chess', rows: { twitch: { why: 'unavailable' } } });

        let r = await get();
        assert.strictEqual(r.status, 200, r.text);
        let au = r.body.audience;
        assert.deepStrictEqual([au.days, au.time_zone, au.streams], [30, 'UTC', 2]);
        const by = Object.fromEntries(au.places.map((p) => [p.place, p]));
        assert.deepStrictEqual([by.twitch.streams, by.twitch.sampled_minutes, by.twitch.average, by.twitch.peak], [2, 7, 8, 12]);
        assert.deepStrictEqual(by.twitch.minutes_watched, { value: 54, estimate: true, sampled_minutes: 7 });
        assert.deepStrictEqual(by.twitch.chat, { lines: 3, people: 2, wrote_before: 1 });
        assert.deepStrictEqual(by.twitch.not_given, [{ what: 'viewers_in_part', why: 'unavailable', minutes: 1 }], 'a part is named, as per session');
        assert.deepStrictEqual([by.openvibe.average, by.openvibe.chat, by.openvibe.not_given], [4, null, [{ what: 'chat', why: 'counted_by_openvibe_chat' }]]);
        assert.deepStrictEqual([by.kick.average, by.kick.peak, by.kick.minutes_watched, by.kick.not_given], [null, null, null, [{ what: 'viewers', why: 'no_credentials' }]], 'never guessed');
        assert.deepStrictEqual(by.kick.chat, { lines: 1, people: 1, wrote_before: 0 });

        // UTC: A runs Sunday 23:58 to Monday 00:01 (the week turns in it); B is all Sunday.
        const cell = (a, wd, h) => a.week.hours[wd][h];
        assert.strictEqual(au.week.weekdays[6], 'Sun');
        assert.deepStrictEqual(cell(au, 6, 22), { average: 5, minutes: 2, streams: 1 });
        assert.deepStrictEqual(cell(au, 6, 23), { average: 7, minutes: 4, streams: 2 }, '(14 + 4 + 5 + 5) / 4: all places together');
        assert.deepStrictEqual(cell(au, 0, 0), { average: 16, minutes: 2, streams: 1 }, 'after midnight is Monday');
        assert.strictEqual(au.week.hours.flat().filter(Boolean).length, 3);

        // Berlin (UTC+1 in winter): A is all Monday; B crosses from Sunday into Monday there.
        r = await get('?tz=Europe/Berlin');
        au = r.body.audience;
        assert.strictEqual(au.time_zone, 'Europe/Berlin');
        assert.deepStrictEqual(cell(au, 6, 23), { average: 5, minutes: 2, streams: 1 });
        assert.deepStrictEqual(cell(au, 0, 0), { average: 7, minutes: 4, streams: 2 });
        assert.deepStrictEqual(cell(au, 0, 1), { average: 16, minutes: 2, streams: 1 });
        assert.strictEqual(cell(au, 6, 22), null, 'an hour never counted is null, not 0');

        // A quarter-hour offset (Kathmandu, +5:45) moves the hour boundary inside the quarter: still by the minute.
        au = (await get('?tz=Asia/Kathmandu')).body.audience;
        assert.deepStrictEqual([cell(au, 0, 4), cell(au, 0, 5)], [{ average: 5, minutes: 4, streams: 1 }, { average: 13, minutes: 4, streams: 1 }], 'B from 04:43, A from 05:43: each in one hour');

        assert.deepStrictEqual(au.brought, { given: false, streams: 2, needed: 5, missing: 3 });
        // The last 7 days leave B out.
        assert.strictEqual((await get('?days=7')).body.audience.streams, 1);

        for (const [q, code] of [['?tz=Mars/Base', 'validation.tz'], ['?tz=' + 'x'.repeat(65), 'validation.tz'], ['?days=31', 'validation.days'], ['?days=0', 'validation.days'], ['?days=2.5', 'validation.days']]) {
            const bad = await get(q);
            assert.deepStrictEqual([bad.status, bad.body.code], [400, code], q);
        }
        assert.strictEqual((await get('', userToken({ subjectId: OTHER }))).status, 404, 'only the streamer');

        // Five streams: titles and categories compare, the best first; a stream without a category is its own group.
        for (const k of [1, 2, 3]) await session(NOW - k * DAY, { twitch: [20, 22] }, { title: 'Art' });
        au = (await get()).body.audience;
        assert.strictEqual(au.brought.given, true);
        assert.deepStrictEqual(au.brought.titles.map((x) => [x.title, x.streams, x.average]), [['Art', 3, 21], ['Chess night', 2, 9]]);
        assert.deepStrictEqual(au.brought.categories.map((x) => [x.category, x.streams]), [[null, 3], ['Chess', 2]]);
        assert.deepStrictEqual(au.brought.titles[0].minutes_watched, { value: 126, estimate: true, sampled_minutes: 6 });
        assert.deepStrictEqual(au.sessions.map((s) => s.live_at), [A, NOW - DAY, NOW - 2 * DAY, NOW - 3 * DAY, B].map((x) => new Date(x).toISOString()), 'newest first');
    } finally { await api.close(); }
});

t('a writer in five streams is one person over the days, and came back once; rows from before the place are not guessed', async () => {
    const clock = manualClock(NOW - 5 * DAY);
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' }, clock });
    const { rt } = api;
    const audience = createAudience({ rt, viewersFor: async () => ({ viewers: null, reason: 'unavailable' }), log: silent });
    try {
        const { definition, key, worker, writer } = await stream(rt);
        const get = async () => (await request(api.base, 'GET', `/api/v1/streams/${definition.id}/audience`, { token: userToken() })).body.audience;
        const ids = [];
        // Five streams a day apart: Twitch's 100 writes in each, Twitch's 200 in the first only, Kick's 100 in the last.
        for (let k = 0; k < 5; k++) {
            const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(worker.id) });
            await rt.store.sessions.transition(a.session.id, 'live');
            ids.push(a.session.id);
            const say = (platform, id) => audience.line({ session_id: a.session.id, stream_id: definition.id, platform }, { writer: { id } });
            say('twitch', '100');
            say('twitch', '100');
            if (k === 0) say('twitch', '200');
            if (k === 4) say('kick', '100');
            clock.advance(MIN);
            await audience.tick();
            await audience.idle();
            await rt.store.sessions.transition(a.session.id, 'ending');
            await rt.store.sessions.transition(a.session.id, 'ended');
            clock.advance(DAY - MIN);
        }
        // Each session's own answer is as it was: 100 is a person of each, and came back from the second on.
        const own = [];
        for (const id of ids) {
            const r = await request(api.base, 'GET', `/api/v1/sessions/${id}/audience`, { token: userToken() });
            own.push(r.body.audience.places.find((p) => p.place === 'twitch').chat);
        }
        assert.deepStrictEqual(own.map((c) => [c.people, c.wrote_before]), [[2, 0], [1, 1], [1, 1], [1, 1], [1, 1]]);

        let by = Object.fromEntries((await get()).places.map((p) => [p.place, p]));
        assert.deepStrictEqual(by.twitch.chat, { lines: 11, people: 2, wrote_before: 1 }, 'not 6 people of whom 4 came back: each writer once');
        assert.deepStrictEqual(by.kick.chat, { lines: 1, people: 1, wrote_before: 0 }, "Kick's 100 is somebody else, new there");
        assert.deepStrictEqual(by.twitch.not_given, [{ what: 'viewers', why: 'no_sample' }]);
        const kept = await rt.db.many('SELECT place, came_back_at FROM audience_writers WHERE stream_id = $1 ORDER BY place, came_back_at', [definition.id]);
        assert.deepStrictEqual(kept.map((r) => r.place), ['kick', 'twitch', 'twitch'], 'the place only, beside the hash');

        // A row from before the place was kept, last seen in the first stream: it could be Twitch's, so Twitch's people
        // are not given; Kick's writers all came after it, so theirs still are.
        await writer('old', null, NOW - 5 * DAY);
        by = Object.fromEntries((await get()).places.map((p) => [p.place, p]));
        assert.deepStrictEqual(by.twitch.chat, { lines: 11, people: null, wrote_before: null });
        assert.deepStrictEqual(by.twitch.not_given, [{ what: 'viewers', why: 'no_sample' }, { what: 'people', why: 'counted_before_places' }, { what: 'wrote_before', why: 'counted_before_places' }]);
        assert.deepStrictEqual([by.kick.chat, by.kick.not_given], [{ lines: 1, people: 1, wrote_before: 0 }, [{ what: 'viewers', why: 'no_sample' }]]);
    } finally { await audience.idle(); await api.close(); }
});

t('a stream live over the migration: its writers keep no place until their next stream, where they came back', async () => {
    const clock = manualClock(NOW - DAY);
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' }, clock });
    const { rt } = api;
    const audience = createAudience({ rt, viewersFor: async () => null, log: silent });
    try {
        const { definition, key, worker } = await stream(rt);
        const hash = writerKeys(SECRETS_KEY)(definition.id, 'twitch', '100');
        const live = async () => {
            const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(worker.id) });
            await rt.store.sessions.transition(a.session.id, 'live');
            return a.session.id;
        };
        const said = async (id) => {
            audience.line({ session_id: id, stream_id: definition.id, platform: 'twitch' }, { writer: { id: '100' } });
            clock.advance(MIN);
            await audience.tick();
            await audience.idle();
        };
        const row = () => rt.db.one('SELECT session_id, place, came_back_at FROM audience_writers WHERE writer_key = $1', [hash]);
        const first = await live();
        // 100 wrote in this stream before 0035 came (and may have come back in it then): no place, no come back.
        const then = clock.now() - (clock.now() % MIN) - 10 * MIN;
        await rt.db.exec('INSERT INTO audience_writers (stream_id, writer_key, session_id, seen_at) VALUES ($1, $2, $3, $4)', [definition.id, hash, first, then]);
        await rt.db.exec("INSERT INTO audience_minutes (session_id, place, minute, lines, people) VALUES ($1, 'twitch', $2, 1, 1)", [first, then]);
        await said(first);
        assert.deepStrictEqual(await row(), { session_id: first, place: null, came_back_at: null }, 'what that stream was for them is not known, so still not said');
        const days = async () => (await request(api.base, 'GET', `/api/v1/streams/${definition.id}/audience`, { token: userToken() })).body.audience.places[0].chat;
        assert.deepStrictEqual(await days(), { lines: 2, people: null, wrote_before: null });
        await rt.store.sessions.transition(first, 'ending');
        await rt.store.sessions.transition(first, 'ended');
        clock.advance(DAY / 2);
        const next = await live();
        await said(next);
        assert.deepStrictEqual(await row(), { session_id: next, place: 'twitch', came_back_at: clock.now() - MIN - (clock.now() % MIN) });
        assert.deepStrictEqual(await days(), { lines: 3, people: 1, wrote_before: 1 }, 'counted once, with its place');
    } finally { await audience.idle(); await api.close(); }
});

t('legacy-writer-crosses-window: a row from before the place whose first minute left the days is still not guessed', async () => {
    const M0 = Date.UTC(2027, 0, 3, 23, 59);             // 23:59 UTC: 100's first line, before 0035
    const M1 = M0 + MIN;                                  // 00:00: their next line, same session, after it
    const clock = manualClock(M1 + MIN / 2);
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' }, clock });
    const { rt } = api;
    const audience = createAudience({ rt, viewersFor: async () => null, log: silent });
    try {
        const { definition, key, worker } = await stream(rt);
        const hash = writerKeys(SECRETS_KEY)(definition.id, 'twitch', '100');
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(worker.id) });
        await rt.store.sessions.transition(a.session.id, 'live');
        await rt.db.exec('INSERT INTO audience_writers (stream_id, writer_key, session_id, seen_at) VALUES ($1, $2, $3, $4)', [definition.id, hash, a.session.id, M0]);
        await rt.db.exec("INSERT INTO audience_minutes (session_id, place, minute, lines, people) VALUES ($1, 'twitch', $2, 1, 1)", [a.session.id, M0]);
        audience.line({ session_id: a.session.id, stream_id: definition.id, platform: 'twitch' }, { writer: { id: '100' } });
        clock.t = M1 + MIN + MIN / 2;
        await audience.tick();
        await audience.idle();
        assert.deepStrictEqual(await rt.db.one('SELECT seen_at, place FROM audience_writers WHERE writer_key = $1', [hash]), { seen_at: M1, place: null });
        assert.deepStrictEqual(await rt.db.many("SELECT minute, lines, people FROM audience_minutes WHERE place = 'twitch' ORDER BY minute"),
            [{ minute: M0, lines: 1, people: 1 }, { minute: M1, lines: 1, people: 0 }], 'their second minute has the line, not the person');
        const twitch = async (now) => {
            clock.t = now;
            const au = (await request(api.base, 'GET', `/api/v1/streams/${definition.id}/audience?days=1`, { token: userToken() })).body.audience;
            return au.places.find((p) => p.place === 'twitch');
        };
        const unknown = [{ what: 'people', why: 'counted_before_places' }, { what: 'wrote_before', why: 'counted_before_places' }];
        for (const [now, lines] of [[M0 + DAY - 1, 2], [M0 + DAY, 2], [M0 + DAY + 1, 1], [M0 + DAY + 2, 1], [M1 + DAY, 1]]) {
            const p = await twitch(now);
            assert.deepStrictEqual(p.chat, { lines, people: null, wrote_before: null }, `at ${now - M0 - DAY} ms past the first minute's day`);
            assert.deepStrictEqual(p.not_given.filter((x) => x.why === 'counted_before_places'), unknown);
        }
        assert.strictEqual(await twitch(M1 + DAY + 1), undefined, 'both minutes out of the days: no line, no place');
        // The same writer with its place known: counted, new.
        await rt.db.exec("UPDATE audience_writers SET place = 'twitch' WHERE writer_key = $1", [hash]);
        const p = await twitch(M0 + DAY + 1);
        assert.deepStrictEqual([p.chat, p.not_given.filter((x) => x.why === 'counted_before_places')], [{ lines: 1, people: 1, wrote_before: 0 }, []]);
    } finally { await audience.idle(); await api.close(); }
});

t('off by default, and the checks alone', async () => {
    const api = await bootApi();
    try {
        const { definition } = await stream(api.rt);
        const r = await request(api.base, 'GET', `/api/v1/streams/${definition.id}/audience`, { token: userToken() });
        assert.deepStrictEqual([r.status, r.body.code], [404, 'openre.audience_off']);
        assert.deepStrictEqual([zoneOf(undefined), zoneOf('utc'), zoneOf('Europe/Berlin'), zoneOf('Nowhere/Land'), zoneOf(['UTC'])], ['UTC', 'UTC', 'Europe/Berlin', null, null]);
        assert.deepStrictEqual([daysOf(undefined), daysOf('7'), daysOf('-1'), daysOf('ten')], [30, 7, null, null]);
    } finally { await api.close(); }
});

t('the title and category sent with one title everywhere name the session; its totals go out once, after its last minute', async () => {
    const clock = manualClock(Date.UTC(2027, 0, 3, 20, 0, 5));
    const env = { OPENRE_AUDIENCE: 'on', OPENRE_ACCOUNTS: 'on', OPENRE_CHANNEL_INFO: 'on' };
    const api = await bootApi({ env, clock, fetchImpl: async () => new Response('{}', { status: 404 }) });
    const { rt } = api;
    // Two destinations on Twitch, one silent: the totals carry the part (viewers_in_part), as the session's answer does.
    const audience = createAudience({ rt, viewersFor: async (d) => (d.channel_ref === 'other_one' ? { viewers: null, reason: 'unavailable' } : { viewers: 3, reason: null }), log: silent });
    try {
        const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'My stream', mirror_to_live: false });
        await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_abc' });
        await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_def', channel_ref: 'other_one' });
        // Nothing is connected, so no platform changes; the streamer's words are kept for the audience all the same.
        const put = await request(api.base, 'PUT', `/api/v1/streams/${definition.id}/channel-info`, { token: userToken(), body: { title: 'Chess night', category: 'chatting' } });
        assert.strictEqual(put.status, 200, put.text);
        assert.deepStrictEqual(await rt.db.one('SELECT title, category FROM audience_channel WHERE stream_id = $1', [definition.id]), { title: 'Chess night', category: 'Just Chatting' }, 'our map\'s name');

        const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
        await rt.store.workers.ready(w.id);
        const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
        await rt.store.sessions.transition(a.session.id, 'live');
        await rt.store.outputs.ensureAutoOutputs();
        const tick = async () => { await audience.tick(); await audience.idle(); };
        const told = async () => (await outboxEnvelopes(rt.db)).filter((e) => e.event_type === 'openre.session.audience');
        await tick();
        clock.advance(MIN);
        await tick();                                   // 20:00 written
        assert.deepStrictEqual(await rt.db.one('SELECT title, category, told_at FROM audience_sessions WHERE session_id = $1', [a.session.id]), { title: 'Chess night', category: 'Just Chatting', told_at: null });
        clock.advance(MIN);
        await tick();                                   // 20:01 written
        clock.advance(MIN / 2);                         // 20:02:35: it ends within the minute
        await rt.store.sessions.transition(a.session.id, 'ending');
        await rt.store.sessions.transition(a.session.id, 'ended');
        await tick();
        assert.deepStrictEqual(await told(), [], 'not before its last minute is written');
        clock.advance(MIN / 2);                         // 20:03:05: 20:02 is written, then the totals go
        await tick();
        clock.advance(MIN);
        await tick();
        const sent = await told();
        assert.strictEqual(sent.length, 1, 'once');
        assert.ok(schema(sent[0].payload), JSON.stringify(schema.errors));
        assert.deepStrictEqual(sent[0].subject, { type: 'ingest_session', id: a.session.id });
        assert.deepStrictEqual([sent[0].payload.minutes, sent[0].payload.owner.id], [2, OWNER]);
        assert.deepStrictEqual(sent[0].payload.places, [{ place: 'twitch', name: 'Twitch', average: 3, peak: 3, minutes_watched: { value: 6, estimate: true, sampled_minutes: 2 },
            chat: { lines: 0, people: 0, wrote_before: 0 }, not_given: [{ what: 'viewers_in_part', why: 'unavailable', minutes: 2 }] }]);

        // In the person's export, and gone with the deletion.
        const files = Object.fromEntries((await exportFiles(rt.db, OWNER, { rowLimit: 100 })).map((f) => [f.name, f.content]));
        assert.deepStrictEqual(files['audience_sessions.json'].map((x) => [x.session_id, x.title, x.category]), [[a.session.id, 'Chess night', 'Just Chatting']]);
        assert.deepStrictEqual(files['audience_titles.json'].map((x) => [x.stream_id, x.title]), [[definition.id, 'Chess night']]);
        const c = { erased: {}, retained: {}, add: (m, k, v) => { m[k] = (m[k] || 0) + Number(v || 0); } };
        await rt.db.tx((tx) => eraseRows(tx, [OWNER], c));
        assert.deepStrictEqual([c.erased.audience_sessions, c.erased.audience_titles], [1, 1]);
        assert.strictEqual(Number(await rt.db.value('SELECT count(*) FROM audience_sessions')) + Number(await rt.db.value('SELECT count(*) FROM audience_channel')), 0);
    } finally { await audience.idle(); await api.close(); }
});

t('the page: signed out, off, not theirs; the picture, a line per place, the week and how many streams are missing', async () => {
    const api = await bootApi({ env: { OPENRE_AUDIENCE: 'on' }, clock: manualClock(NOW) });
    const off = await bootApi();
    try {
        const { definition, session } = await stream(api.rt);
        const page = (q = '', subjectId = OWNER, base = api.base, id = definition.id) => request(base, 'GET', `/streams/${id}/audience${q}`, { cookie: subjectId ? `ov_token=${userToken({ subjectId })}` : undefined });
        assert.strictEqual((await page('', null)).status, 401);
        assert.strictEqual((await page('', OTHER)).status, 404);
        const { definition: offDef } = await stream(off.rt);
        assert.match((await page('', OWNER, off.base, offDef.id)).text, /not switched on here yet/);

        let r = await page('?tz=UTC');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /Nothing was counted for this stream/);
        assert.match(r.text, /No stream was counted in the last 30 days yet/);

        const a = await session(A, { twitch: [10, null, 12, 12], openvibe: [4, 4, 4, 4], kick: [null] }, { title: 'Chess night', rows: { twitch: { lines: 3, people: 2, came_back: 1 } } });
        const b = await session(B, { twitch: [5, 5, 5, 5] }, { rows: { twitch: { why: 'unavailable' } } });
        assert.match((await page(`?tz=UTC&session=${b}`)).text, /Twitch: 5 watching on average, 5 at most, about 20 minutes watched\. For 1 minute only some of its places said how many watch, so it had more than that\./);
        r = await page('?tz=Europe/Berlin');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((r.text.match(/<div class="ore-au-band"><span class="ore-au-name">/g) || []).length, 3, 'a band per place');
        assert.match(r.text, /<path d="M0,32L0,[0-9.]+L1,[0-9.]+L1,32ZM2,32/, 'the gap at the second minute draws nothing');
        assert.match(r.text, /Twitch: 11 watching on average, 12 at most, about 34 minutes watched\. 3 chat lines from 2 people, 1 of them wrote before\./);
        assert.match(r.text, /Kick does not say how many watch: we cannot ask it yet\./);
        assert.match(r.text, /OpenVibe: 4 watching on average.*Its chat: OpenVibe\.Chat counts it\./);
        assert.match(r.text, /from 00:58 to 01:02/, 'in the time zone asked for');
        assert.match(r.text, /3 more to go\./);
        assert.match(r.text, /<caption>The busiest hours<\/caption>/);
        assert.ok(!r.text.includes('location.replace'), 'a time zone was asked for: no script asks again');
        assert.ok((await page()).text.includes('location.replace'), 'without one the browser is asked once');
        // Another stream of the 30 days by its link.
        assert.match(r.text, new RegExp(`href="/streams/${definition.id}/audience\\?session=${a}&amp;tz=Europe%2FBerlin" aria-current="page"`));
    } finally { await api.close(); await off.close(); }
});

t.run();
