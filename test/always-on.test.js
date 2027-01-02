'use strict';
// Always on (the owner, 2027-01-01: "a channel that plays its best when nobody is live"): a stream keeps a rerun plan of
// its own finished recordings and hours; the API says, for each place, whether it takes reruns (the catalogue) and why
// not, and what would play right now: never while the streamer is live, only in the hours chosen, only while the server
// has room. Off unless OPENRE_ALWAYS_ON is on. Fake platforms only: nothing here reaches one.
const assert = require('assert');
const { bootApi, request, userToken, serviceToken, manualClock, suite, OWNER, OTHER } = require('./helpers');

const t = suite('always-on');
const owner = userToken({ subjectId: OWNER });
const other = userToken({ subjectId: OTHER });
// Monday 4 January 2027, 23:30 in Berlin (22:30 UTC).
const MONDAY_NIGHT = Date.parse('2027-01-04T22:30:00Z');

async function session(api, definitionId, { state = 'ended', liveAt, recording = null }) {
    const id = `ses_${Math.random().toString(36).slice(2, 12)}`;
    await api.rt.db.prepare(`INSERT INTO ingest_sessions (id, definition_id, protocol, state, created_at, live_at, ended_at, updated_at)
        VALUES (?, ?, 'rtmp', ?, ?, ?, ?, ?)`).run(id, definitionId, state, liveAt, liveAt, state === 'ended' ? liveAt + 3600000 : null, liveAt);
    if (!recording) return id;
    await api.rt.db.prepare(`INSERT INTO recordings (id, session_id, mode, state, media_app, media_vod_id, created_at, updated_at)
        VALUES (?, ?, 'vod', ?, 'live', ?, ?, ?)`).run(recording.id, id, recording.state || 'finalized', recording.vod || null, liveAt, liveAt);
    return id;
}

t('off by default: the API says so and keeps nothing', async () => {
    const api = await bootApi();
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'x' });
        const get = await request(api.base, 'GET', `/api/v1/streams/${d.id}/always-on`, { token: owner });
        assert.strictEqual(get.status, 404);
        assert.strictEqual(get.body.code, 'openre.always_on_off');
        const put = await request(api.base, 'PUT', `/api/v1/streams/${d.id}/always-on`, { token: owner, body: { on: true } });
        assert.strictEqual(put.status, 404);
        assert.strictEqual(await api.rt.store.alwaysOn.get(d.id), null);
    } finally { await api.close(); }
});

t('a plan of your own recordings; each place says whether it takes reruns; what plays now and why not', async () => {
    const clock = manualClock(MONDAY_NIGHT);
    const api = await bootApi({ clock, env: { OPENRE_ALWAYS_ON: 'on', OPENRE_ALWAYS_ON_ROOM: '2' } });
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Evening build', mirror_to_live: true });
        for (const [platform, server_url] of [['youtube', 'rtmp://a.rtmp.youtube.com/live2'], ['twitch', 'rtmps://live.twitch.tv/app'], ['custom', 'rtmp://stream.my-own-server.net/live']]) {
            await api.rt.store.outputs.createDestination(d.id, { platform, name: '', server_url, stream_key: `fake_${platform}_1234`, enabled: true, auto_start: true });
        }
        await session(api, d.id, { liveAt: Date.parse('2026-12-12T19:00:00Z'), recording: { id: 'rec_december', vod: '901' } });
        await session(api, d.id, { liveAt: Date.parse('2026-12-20T19:00:00Z'), recording: { id: 'rec_best', vod: '902' } });
        await session(api, d.id, { liveAt: Date.parse('2026-12-21T19:00:00Z'), recording: { id: 'rec_failed', state: 'failed' } });
        const { definition: theirs } = await api.rt.store.definitions.create({ owner_subject: OTHER, title: 'Not yours' });
        await session(api, theirs.id, { liveAt: Date.parse('2026-12-01T19:00:00Z'), recording: { id: 'rec_theirs', vod: '903' } });

        const url = `/api/v1/streams/${d.id}/always-on`;
        const first = await request(api.base, 'GET', url, { token: owner });
        assert.strictEqual(first.status, 200);
        assert.strictEqual(first.body.always_on.on, false, 'no plan yet: off');
        assert.deepStrictEqual(first.body.recordings.map((r) => r.id), ['rec_best', 'rec_december'], 'only this stream\'s finished recordings, newest first');
        assert.strictEqual(first.body.recordings[1].title, 'Rerun · recorded 12 December 2026 · Evening build');
        assert.deepStrictEqual(first.body.recordings[1].media, { app: 'live', vod_id: '901' }, 'played from Media, never copied');
        const places = first.body.places.map((p) => [p.place, p.reruns]);
        assert.deepStrictEqual(places, [['openvibe-live', true], ['youtube', true], ['twitch', false], ['custom', false]]);
        assert.match(first.body.places[2].why, /Twitch's guidelines we read do not say how a rerun has to be marked/);
        assert.match(first.body.places[3].why, /does not know this server's rules/);
        assert.deepStrictEqual(first.body.now, { plays: false, why: 'Always on is off.', next: null });

        const put = (body, token = owner) => request(api.base, 'PUT', url, { token, body });
        for (const [body, words] of [
            [{ recordings: ['rec_best'] }, /on must be/],
            [{ on: true, recordings: ['rec_theirs'] }, /not a finished recording of this stream/],
            [{ on: true, recordings: ['rec_failed'] }, /not a finished recording/],
            [{ on: true, recordings: ['rec_best', 'rec_best'] }, /each one once/],
            [{ on: true, hours: [{ days: [8], from: '18:00', to: '20:00' }] }, /1 \(Monday\) to 7/],
            [{ on: true, hours: [{ days: [1], from: '18:00', to: '18:00' }] }, /two different times/],
            [{ on: true, time_zone: 'Mars/Olympus' }, /time zone/],
        ]) {
            const r = await put(body);
            assert.strictEqual(r.status, 400, JSON.stringify(body));
            assert.match(r.body.detail, words);
        }
        assert.strictEqual((await put({ on: true }, other)).status, 404, 'somebody else\'s stream is not there');
        assert.strictEqual((await put({ on: true }, serviceToken('live', ['openre.stream.read']))).status, 403, 'writing needs openre.stream.write');

        // Mondays from 22:00 to 06:00 in Berlin, the best one first.
        const plan = { on: true, recordings: ['rec_best', 'rec_december'], hours: [{ days: [1], from: '22:00', to: '06:00' }], time_zone: 'Europe/Berlin' };
        const saved = await put(plan);
        assert.strictEqual(saved.status, 200);
        assert.deepStrictEqual({ ...saved.body.always_on, updated_at: undefined }, { ...plan, updated_at: undefined });
        assert.deepStrictEqual(saved.body.now, {
            plays: true, why: 'Up next: “Rerun · recorded 20 December 2026 · Evening build” on 2 places.',
            next: { recording_id: 'rec_best', title: 'Rerun · recorded 20 December 2026 · Evening build' },
        });
        const now = async () => (await request(api.base, 'GET', url, { token: owner })).body.now;
        clock.t = Date.parse('2027-01-05T04:30:00Z');
        assert.strictEqual((await now()).plays, true, 'Tuesday 05:30 is still Monday night\'s window');
        clock.t = Date.parse('2027-01-05T11:00:00Z');
        assert.deepStrictEqual(await now(), { plays: false, why: 'It is outside the hours you chose.', next: null });

        // Real streams first: with two streams open on the server (room 2), reruns wait.
        clock.t = MONDAY_NIGHT;
        await session(api, theirs.id, { state: 'live', liveAt: MONDAY_NIGHT - 60000 });
        assert.strictEqual((await now()).plays, true, 'one open stream leaves room');
        await session(api, theirs.id, { state: 'live', liveAt: MONDAY_NIGHT - 30000 });
        assert.deepStrictEqual(await now(), { plays: false, why: 'The server is full with live streams; reruns wait until there is room.', next: null });
        // The streamer goes live: their own stream plays, whatever else is true.
        await session(api, d.id, { state: 'live', liveAt: MONDAY_NIGHT });
        assert.strictEqual((await now()).why, 'You are live, so your own stream plays.');
    } finally { await api.close(); }
});

t('cold-storage: the picker does not offer a recording Media keeps only in Backblaze, and says why; Media not answering is not a no', async () => {
    const clock = manualClock(MONDAY_NIGHT);
    const vods = {
        901: { visibility: 'public', status: 'ready', storage_provider: 'b2', view_count: 40 },
        902: { visibility: 'public', status: 'ready', storage_provider: 'local', view_count: 12 },
        903: { visibility: 'private', status: 'ready', storage_provider: 'r2', view_count: 3 },
    };
    const asked = [];
    let mediaDown = false;
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/oauth/token') return json(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
        const m = /^\/api\/v1\/live\/vods\/(\d+)$/.exec(u.pathname);
        if (!m) return json(404, { error: 'not here' });
        asked.push(u.pathname + u.search);
        if (mediaDown) throw new Error('connect ECONNREFUSED');
        return vods[m[1]] ? json(200, vods[m[1]]) : json(404, { error: 'VOD not found' });
    };
    const api = await bootApi({ clock, fetchImpl, env: { OPENRE_ALWAYS_ON: 'on', OV_OAUTH_CLIENT_SECRET: 'fixture-client-secret', MEDIA_URL: 'http://media.test' } });
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Evening build', mirror_to_live: true });
        await session(api, d.id, { liveAt: Date.parse('2026-12-12T19:00:00Z'), recording: { id: 'rec_cold', vod: '901' } });
        await session(api, d.id, { liveAt: Date.parse('2026-12-20T19:00:00Z'), recording: { id: 'rec_warm', vod: '902' } });
        await session(api, d.id, { liveAt: Date.parse('2026-12-21T19:00:00Z'), recording: { id: 'rec_private', vod: '903' } });
        await session(api, d.id, { liveAt: Date.parse('2026-12-22T19:00:00Z'), recording: { id: 'rec_unknown', vod: '904' } });
        const url = `/api/v1/streams/${d.id}/always-on`;
        const view = (await request(api.base, 'GET', url, { token: owner })).body;
        const by = Object.fromEntries(view.recordings.map((r) => [r.id, [r.offered, r.why_not, r.views]]));
        assert.deepStrictEqual(by.rec_cold, [false, 'It is kept only in cold storage (Backblaze), which reruns never read.', 40]);
        assert.deepStrictEqual(by.rec_warm, [true, null, 12]);
        assert.deepStrictEqual(by.rec_private, [false, 'It is not public.', 3]);
        assert.deepStrictEqual(by.rec_unknown, [false, 'Media no longer has it.', null]);
        assert.ok(asked.every((a) => !a.includes('signed-url')), 'only what Media says of each, never its bytes');
        const n = asked.length;
        await request(api.base, 'GET', url, { token: owner });
        assert.strictEqual(asked.length, n, 'the answers are kept: the page opened again asks Media nothing');

        clock.advance(10 * 60 * 1000); // kept no longer, and Media is down now
        mediaDown = true;
        const down = (await request(api.base, 'GET', url, { token: owner })).body;
        for (const r of down.recordings) {
            assert.strictEqual(r.offered, null, `${r.id}: not known, not "not offered"`);
            assert.match(r.why_not, /Media could not be asked just now/);
        }
    } finally { await api.close(); }
});

t('private recordings are never played; a record-only stream has no reruns', async () => {
    const api = await bootApi({ clock: manualClock(MONDAY_NIGHT), env: { OPENRE_ALWAYS_ON: 'on' } });
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Diary', mirror_to_live: true, recording_visibility: 'private' });
        await session(api, d.id, { liveAt: Date.parse('2026-12-12T19:00:00Z'), recording: { id: 'rec_private', vod: '904' } });
        const r = await request(api.base, 'PUT', `/api/v1/streams/${d.id}/always-on`, { token: owner, body: { on: true, recordings: ['rec_private'] } });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.now, { plays: false, why: 'Your recordings of this stream are private, so none is played.', next: null });
        const { definition: only } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'x', record_to: 'videos' });
        const refused = await request(api.base, 'PUT', `/api/v1/streams/${only.id}/always-on`, { token: owner, body: { on: true } });
        assert.strictEqual(refused.status, 409);
        assert.strictEqual(refused.body.code, 'openre.record_only');
    } finally { await api.close(); }
});

t('selection-beyond-first-page: a chosen recording stays chosen however many newer ones come after it', async () => {
    const api = await bootApi({ clock: manualClock(MONDAY_NIGHT), env: { OPENRE_ALWAYS_ON: 'on' } });
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Evening build', mirror_to_live: true });
        const day = Date.parse('2026-01-01T19:00:00Z');
        await session(api, d.id, { liveAt: day - 2 * 86400000, recording: { id: 'rec_old_failed', state: 'failed' } });
        await session(api, d.id, { liveAt: day - 86400000, recording: { id: 'rec_best', vod: '902' } });
        let newer = 0;
        const add = async (n) => {
            for (const end = newer + n; newer < end; newer++) await session(api, d.id, { liveAt: day + newer * 3600000, recording: { id: `rec_n${newer}`, vod: String(1000 + newer) } });
        };
        const url = `/api/v1/streams/${d.id}/always-on`;
        const plan = { on: true, recordings: ['rec_best'], hours: [], time_zone: 'UTC' };
        assert.strictEqual((await request(api.base, 'PUT', url, { token: owner, body: plan })).status, 200);
        // rec_best is number 99, 100 and then 101 of the stream's recordings, newest first; the picker shows 100.
        for (const [n, rank] of [[98, 99], [1, 100], [1, 101]]) {
            await add(n);
            const get = await request(api.base, 'GET', url, { token: owner });
            assert.strictEqual(get.status, 200);
            assert.strictEqual(get.body.recordings.length, Math.min(rank, 100), 'the picker is still the newest 100');
            assert.strictEqual(get.body.now.plays, true, `rank ${rank}: ${get.body.now.why}`);
            assert.strictEqual(get.body.now.next.recording_id, 'rec_best', `rank ${rank}`);
            const again = await request(api.base, 'PUT', url, { token: owner, body: plan });
            assert.strictEqual(again.status, 200, `rank ${rank}: the same plan saves again`);
            assert.deepStrictEqual(again.body.always_on.recordings, ['rec_best']);
            assert.strictEqual(again.body.now.next.recording_id, 'rec_best');
        }
        const failed = await request(api.base, 'PUT', url, { token: owner, body: { ...plan, recordings: ['rec_best', 'rec_old_failed'] } });
        assert.strictEqual(failed.status, 400, 'a failed recording is refused, however old');
        assert.match(failed.body.detail, /rec_old_failed is not a finished recording/);
    } finally { await api.close(); }
});

// OpenVibe.Live's lineage answer as the coordinator keeps it (server/lineage.js): slot 12 and the owner's subject name
// Live user 45, whose Network subject is the stream's owner.
const LINEAGE = { status: 'resolved', channel: { id: '3', slug: 'alex', owner_subject: OWNER, legacy_ids: { live_user_id: 45 } },
    resolved_by: 'slot_id', checked: [{ input: 'slot_id', outcome: 'decided' }, { input: 'owner_subject', outcome: 'agrees' }] };
const lineage = (api, id, answer = LINEAGE, at = MONDAY_NIGHT) => api.rt.db.prepare('INSERT INTO definition_lineage (definition_id, resolution, checked_at) VALUES (?, ?, ?)')
    .run(id, JSON.stringify(answer), at);

t('live-made: OpenVibe.Live\'s recordings of the stream are listed beside ours and may be chosen; never somebody else\'s', async () => {
    const clock = manualClock(MONDAY_NIGHT);
    const theirs = { app_id: 'live', user_id: 45, managed_stream_id: 12, visibility: 'public', status: 'ready', is_recording: false, storage_provider: 'local', view_count: 7 };
    const vods = {
        901: { ...theirs, id: 901, title: 'Made here', created_at: '2026-12-12 19:00:00' }, // OpenRestream's own, in Live's app too
        950: { ...theirs, id: 950, title: 'Boss fight', created_at: '2026-12-24 19:00:00', duration_seconds: 5400.4, thumbnail_url: 'https://media.test/t/950.jpg' },
        951: { ...theirs, id: 951, title: 'Speedrun', created_at: '2026-12-02T19:00:00Z', duration_seconds: 600, storage_provider: 'b2' },
        960: { ...theirs, id: 960, user_id: 99, title: 'Somebody else on slot 12' },
        961: { ...theirs, id: 961, managed_stream_id: 13, title: 'Another slot' },
    };
    let mediaDown = false;
    const lists = [];
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/oauth/token') return json(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
        if (mediaDown) throw new Error('connect ECONNREFUSED');
        // A Media that lists more than it was asked for: OpenRestream checks each answer itself.
        if (u.pathname === '/api/v1/live/vods') { lists.push(u.search); return json(200, { vods: Object.values(vods) }); }
        const m = /^\/api\/v1\/live\/vods\/(\d+)$/.exec(u.pathname);
        return m && vods[m[1]] ? json(200, vods[m[1]]) : json(404, { error: 'VOD not found' });
    };
    const api = await bootApi({ clock, fetchImpl, env: { OPENRE_ALWAYS_ON: 'on', OV_OAUTH_CLIENT_SECRET: 'fixture-client-secret', MEDIA_URL: 'http://media.test' } });
    try {
        const refs = [{ service: 'live', type: 'managed_stream', id: '12' }, { service: 'live', type: 'user', id: '45' }];
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Evening build', mirror_to_live: true, external_refs: refs });
        await session(api, d.id, { liveAt: Date.parse('2026-12-12T19:00:00Z'), recording: { id: 'rec_mine', vod: '901' } });
        const url = `/api/v1/streams/${d.id}/always-on`;
        const put = (body, token = owner) => request(api.base, 'PUT', url, { token, body });

        // A stream whose Live ref nobody confirmed (typed on it, say) offers none of Live's recordings.
        const before = (await request(api.base, 'GET', url, { token: owner })).body;
        assert.deepStrictEqual(before.recordings.map((r) => r.id), ['rec_mine']);
        assert.strictEqual(before.live_recordings.listed, false);
        assert.match(before.live_recordings.why, /has not confirmed that this stream's slot is yours/);
        assert.strictEqual(lists.length, 0, 'Media is not even asked');
        assert.strictEqual((await put({ on: true, recordings: ['live:vod:950'] })).status, 400, 'nor may one be chosen');

        await lineage(api, d.id);
        const view = (await request(api.base, 'GET', url, { token: owner })).body;
        assert.deepStrictEqual(lists, ['?user_id=45&managed_stream_id=12&order=newest&limit=100'], 'by the Live user and slot Live confirmed');
        assert.deepStrictEqual(view.recordings.map((r) => [r.id, r.kind]), [['live:vod:950', 'live'], ['rec_mine', 'openrestream'], ['live:vod:951', 'live']],
            'both kinds, newest first; ours once; somebody else\'s and another slot\'s never');
        const boss = view.recordings[0];
        assert.deepStrictEqual([boss.recorded_at, boss.day, boss.duration_seconds, boss.title, boss.picture, boss.offered, boss.media],
            ['2026-12-24T19:00:00.000Z', '24 December 2026', 5400, 'Rerun · recorded 24 December 2026 · Boss fight', 'https://media.test/t/950.jpg', true, { app: 'live', vod_id: '950' }]);
        assert.deepStrictEqual([view.recordings[2].offered, view.recordings[2].why_not], [false, 'It is kept only in cold storage (Backblaze), which reruns never read.']);

        for (const [id, words] of [['live:vod:960', /not a recording of this stream by you/], ['live:vod:961', /not a recording of this stream by you/], ['live:vod:404', /Media no longer has it/]]) {
            const r = await put({ on: true, recordings: [id] });
            assert.strictEqual(r.status, 400, id);
            assert.match(r.body.detail, words);
        }
        assert.strictEqual((await put({ on: true, recordings: ['live:vod:950'] }, other)).status, 404, 'somebody else\'s stream is not there');
        const saved = await put({ on: true, recordings: ['live:vod:950', 'rec_mine'] });
        assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
        assert.deepStrictEqual(saved.body.always_on.recordings, ['live:vod:950', 'rec_mine'], 'PUT takes ids of both kinds');
        assert.strictEqual(saved.body.now.next.title, 'Rerun · recorded 24 December 2026 · Evening build');

        // Made private at Media since: it is no longer listed, stays in the plan, and the answer says why it does not play.
        vods[950] = { ...vods[950], visibility: 'private' };
        clock.advance(10 * 60 * 1000);
        const withdrawn = (await request(api.base, 'GET', url, { token: owner })).body;
        assert.deepStrictEqual(withdrawn.always_on.recordings, ['live:vod:950', 'rec_mine']);
        assert.deepStrictEqual(withdrawn.live_recordings.not_playing, [{ id: 'live:vod:950', offered: false, why_not: 'It is not public.' }]);
        assert.strictEqual(withdrawn.now.next.recording_id, 'rec_mine', 'what is fine plays');

        // Media down: the plan saves as it was (a Live one already in it stays), nothing new from Live is added.
        mediaDown = true;
        clock.advance(10 * 60 * 1000);
        const again = await put({ on: true, recordings: ['live:vod:950', 'rec_mine'] });
        assert.strictEqual(again.status, 200);
        assert.strictEqual(again.body.live_recordings.listed, false);
        assert.deepStrictEqual(again.body.live_recordings.not_playing.map((x) => [x.id, x.offered]), [['live:vod:950', null]], 'not known, not "not offered"');
        const added = await put({ on: true, recordings: ['live:vod:950', 'rec_mine', 'live:vod:951'] });
        assert.strictEqual(added.status, 503);
        assert.strictEqual(added.body.code, 'openre.media_unreachable');
        assert.deepStrictEqual((await api.rt.store.alwaysOn.get(d.id)).recordings, ['live:vod:950', 'rec_mine'], 'the plan is as it was');
    } finally { await api.close(); }
});

t('live-owner: only Live\'s fresh answer that the slot and the owner are one person counts', () => {
    const { ownerOf } = require('../server/live-recordings');
    const d = { owner_subject: OWNER, external_refs: [{ service: 'live', type: 'managed_stream', id: '12' }] };
    const row = (answer, at = MONDAY_NIGHT) => ({ resolution: JSON.stringify(answer), checked_at: at });
    assert.deepStrictEqual(ownerOf(d, row(LINEAGE), MONDAY_NIGHT), { owner: { user_id: '45', slot: '12' } });
    for (const [what, def, lin] of [
        ['no Live slot', { ...d, external_refs: [] }, row(LINEAGE)],
        ['two slots', { ...d, external_refs: [...d.external_refs, { service: 'live', type: 'managed_stream', id: '13' }] }, row(LINEAGE)],
        ['no answer', d, null],
        ['an answer older than an hour', d, row(LINEAGE, MONDAY_NIGHT - 61 * 60 * 1000)],
        ['the slot is somebody else\'s', d, row({ status: 'unresolved', reason: 'conflict', checked: [{ input: 'slot_id', outcome: 'decided' }, { input: 'owner_subject', outcome: 'conflict' }] })],
        ['Live\'s account is linked to another person', d, row({ ...LINEAGE, channel: { ...LINEAGE.channel, owner_subject: OTHER } })],
        ['the slot was not found', d, row({ ...LINEAGE, checked: [{ input: 'slot_id', outcome: 'not_found' }, { input: 'owner_subject', outcome: 'decided' }] })],
    ]) assert.ok(ownerOf(def, lin, MONDAY_NIGHT).why && !ownerOf(def, lin, MONDAY_NIGHT).owner, what);
});

t.run();
