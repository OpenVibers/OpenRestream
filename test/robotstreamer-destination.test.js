'use strict';
// RobotStreamer as a destination (01-01, the owner): a robot is connected with its id and RobotStreamer token, checked
// once against RobotStreamer, the token sealed as every key; off by a setting; and no chat: nothing of RobotStreamer is
// read for, sent to or kept from its chat. A fake RobotStreamer on 127.0.0.1 stands in: no test reaches the real site.
const assert = require('assert');
const http = require('http');
const net = require('net');
const { bootApi, request, userToken, suite, OWNER, OTHER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');
const { createRobotStreamer, SAID, MAX_CALLS, MAX_CALLS_EACH } = require('../server/robotstreamer');

const t = suite('robotstreamer-destination');
const token = userToken({ subjectId: OWNER });
const cookie = `ov_token=${token}`;
const csrf = csrfFor(token);
const RS_TOKEN = 'rs-token-of-the-lab-account-7f3a';

/** A fake RobotStreamer API: robot 6980 belongs to "labowner" with RS_TOKEN. Its page names a chat server (chat). */
async function fakeRobotStreamer() {
    const chat = net.createServer((s) => { chat.hits++; s.destroy(); });
    chat.hits = 0;
    await new Promise((r) => chat.listen(0, '127.0.0.1', r));
    const seen = [];
    const fake = { hook: null };
    const api = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            if (fake.hook) await fake.hook(req.url);
            const body = JSON.parse(raw || '{}');
            seen.push({ path: req.url, body });
            const json = (o) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
            const good = body.token === RS_TOKEN;
            if (req.url === '/v1/robot_page_load') {
                if (!good) return json({ status: false, error: 'bad token' });
                return json({ status: 'ok', title_data: { robot_id: body.robot_id, owner_name: 'labowner', robot_name: 'Secret Lab Bot', status: 'online' },
                    chat_ssl: { host: '127.0.0.1', port: chat.address().port }, control_service: { host: '127.0.0.1', port: chat.address().port },
                    robots: [{ robots: [{ robot_id: body.robot_id, viewers: 41, last_online: '2026-12-31 20:00:00' }] }],
                    chat_history: [{ user: 'someviewer', message: 'hello from chat' }] });
            }
            if (req.url === '/v1/get_user_settings') {
                if (!good || body.user_name !== 'labowner') return json({ status: false, error: [{ field: 'token', error: 'no' }] });
                return json({ status: true, email: 'lab@example.org', robots: [JSON.stringify({ robot_id: 6980, robot_name: 'Secret Lab Bot' }), { robot_id: '1837' }] });
            }
            res.writeHead(404).end();
        });
    });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    return Object.assign(fake, { seen, chat, origin: `http://127.0.0.1:${api.address().port}`, close: () => { api.close(); chat.close(); } });
}

const formOf = (text, defId) => { const add = text.slice(text.indexOf(`action="/streams/${defId}/destinations"`)); return add.slice(0, add.indexOf('</form>')); };

t('off by default: in the list as not offered here, not in the picker, refused by the store, RobotStreamer never asked', async () => {
    const rs = await fakeRobotStreamer();
    const api = await bootApi({ env: { OPENRE_ROBOTSTREAMER_API: rs.origin } });
    try {
        const list = await request(api.base, 'GET', '/api/v1/platforms');
        const entry = list.body.platforms.find((p) => p.id === 'robotstreamer');
        assert.deepStrictEqual([entry.offered, entry.can.video, entry.can.chat_read, entry.can.chat_write, entry.can.log], [false, true, false, false, false], 'the one list names it, not offered here, never chat');
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.ok(!/value="robotstreamer"/.test(formOf(page.text, def.id)) && !/RobotStreamer/.test(page.text), 'not named on the page');
        await assert.rejects(api.rt.store.outputs.createDestination(def.id, { platform: 'robotstreamer', channel_ref: '6980', stream_key: RS_TOKEN }), { code: 'openre.invalid_platform' });
        assert.strictEqual(rs.seen.length, 0);
    } finally { await api.close(); rs.close(); }
});

t('on: offered like the others; the robot id and token are checked once and the token sealed', async () => {
    const rs = await fakeRobotStreamer();
    const api = await bootApi({ env: { OPENRE_ROBOTSTREAMER: '1', OPENRE_ROBOTSTREAMER_API: rs.origin } });
    try {
        const out = api.rt.store.outputs;
        const list = await request(api.base, 'GET', '/api/v1/platforms');
        const entry = list.body.platforms.find((p) => p.id === 'robotstreamer');
        assert.deepStrictEqual([entry.name, entry.transports, entry.channel_format.label], ['RobotStreamer', ['webrtc'], 'robot id']);
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp', 'webrtc'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        const form = formOf(page.text, def.id);
        assert.match(form, /<input type="radio" name="platform" value="robotstreamer"/, 'a tile in the picker');
        assert.match(form, /RobotStreamer: robot id/, 'its channel is the robot id');
        assert.match(form, /no chat is read or sent/, 'its help says so');

        const post = (f) => request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { platform: 'robotstreamer', enabled: '1', auto_start: '1', quality_preset: 'auto', name: '', server_url: '', _csrf: csrf, ...f } });
        const wrong = await post({ channel_ref: '6980', stream_key: 'not-the-token' });
        assert.strictEqual(wrong.status, 400);
        assert.ok(wrong.text.includes(SAID.refused.replace(/'/g, '&#39;')) || wrong.text.includes(SAID.refused), 'said in plain words');
        assert.ok(!wrong.text.includes('not-the-token') && !wrong.text.includes('bad token'), 'neither the key nor RobotStreamer\'s own text');
        await assert.rejects(out.createDestination(def.id, { platform: 'robotstreamer', channel_ref: '4242', stream_key: RS_TOKEN }), { code: 'openre.robotstreamer_refused', message: SAID.notYours });
        assert.strictEqual((await out.destinations(def.id)).length, 0, 'a refusal saves nothing');

        const ok = await post({ channel_ref: '6980', stream_key: RS_TOKEN });
        assert.strictEqual(ok.status, 303, ok.text);
        const [d] = await out.destinations(def.id);
        assert.deepStrictEqual([d.platform, d.channel_ref, d.server_url, d.transport, d.stream_key_hint], ['robotstreamer', '6980', 'https://robotstreamer.com/robot/6980', 'webrtc', '****7f3a']);
        assert.ok(d.checked_at, 'connected since');
        const row = await out.destinationRow(d.id);
        assert.notStrictEqual(row.stream_key_enc, RS_TOKEN, 'kept encrypted');
        assert.strictEqual((await out.destinationForWorker(d.id)).stream_key, RS_TOKEN);
        assert.match((await request(api.base, 'GET', `/streams/${def.id}`, { cookie })).text, /connected since 20\d\d-/);

        const calls = rs.seen.length;
        await out.updateDestination(d.id, { name: 'Lab robot', channel_ref: '6980' });
        assert.strictEqual(rs.seen.length, calls, 'checked once: a new name asks RobotStreamer nothing');
        await assert.rejects(out.updateDestination(d.id, { stream_key: 'another-token' }), { code: 'openre.robotstreamer_refused' });
        assert.strictEqual((await out.destinationForWorker(d.id)).stream_key, RS_TOKEN, 'a refused new token keeps the old one');
        await assert.rejects(out.startDestination(d.id), { code: 'openre.not_sending_yet' }, 'nothing goes out until the sender lands');

        // Another save lands while RobotStreamer is asked: this one must not write a pair nobody checked.
        rs.hook = async (path) => { if (path === '/v1/get_user_settings') { rs.hook = null; await api.rt.db.prepare("UPDATE destinations SET channel_ref = '1837' WHERE id = ?").run(d.id); } };
        await assert.rejects(out.updateDestination(d.id, { stream_key: RS_TOKEN }), { code: 'openre.destination_changed' });
        assert.strictEqual((await out.destinationRow(d.id)).channel_ref, '1837', 'the other save stands');
    } finally { await api.close(); rs.close(); }
});

t('no chat: only the two checks are asked, no chat socket opens, nothing but the destination is stored', async () => {
    const rs = await fakeRobotStreamer();
    const api = await bootApi({ env: { OPENRE_ROBOTSTREAMER: '1', OPENRE_ROBOTSTREAMER_API: rs.origin } });
    try {
        const db = api.rt.db;
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['webrtc'] });
        const tables = (await db.prepare("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'").all()).map((r) => r.t);
        const count = async () => Object.fromEntries(await Promise.all(tables.map(async (x) => [x, Number((await db.prepare(`SELECT count(*) AS n FROM "${x}"`).get()).n)])));
        const before = await count();
        const d = await api.rt.store.outputs.createDestination(def.id, { platform: 'robotstreamer', channel_ref: '6980', stream_key: RS_TOKEN });
        await new Promise((r) => setTimeout(r, 200));
        const after = await count();
        const changed = tables.filter((x) => before[x] !== after[x]);
        assert.deepStrictEqual(changed, ['destinations'], 'one destination row, and nothing else anywhere');
        assert.deepStrictEqual(rs.seen.map((s) => s.path), ['/v1/robot_page_load', '/v1/get_user_settings'], 'no chat, control or viewer call');
        assert.strictEqual(rs.chat.hits, 0, 'no chat or control socket opened');
        const stored = JSON.stringify(await db.prepare('SELECT * FROM destinations WHERE id = ?').get(d.id));
        for (const word of ['labowner', 'Secret Lab Bot', 'someviewer', 'hello from chat', 'lab@example.org', String(rs.chat.address().port), RS_TOKEN]) {
            assert.ok(!stored.includes(word), `${word} is not stored`);
        }
    } finally { await api.close(); rs.close(); }
});

t('the check: a shared cap of 30 calls a minute; a test reaches only 127.0.0.1; errors never carry the token', async () => {
    let now = 0, fetched = 0;
    const answers = { '/v1/robot_page_load': { status: 'ok', title_data: { owner_name: 'o' } }, '/v1/get_user_settings': { status: true, robots: [{ robot_id: 7 }] } };
    const fetchImpl = async (url) => { fetched++; return new Response(JSON.stringify(answers[new URL(url).pathname])); };
    const config = { nodeEnv: 'test', outputs: { robotstreamerApi: 'http://127.0.0.1:9' } };
    const rs = createRobotStreamer({ config, fetchImpl, now: () => now });
    for (let i = 0; i < MAX_CALLS / 2; i++) await rs.check({ robotId: '7', token: 'tok', owner: `usr_${i % 5}` });
    await assert.rejects(rs.check({ robotId: '7', token: 'tok', owner: 'usr_new' }), { message: SAID.busy });
    assert.strictEqual(fetched, MAX_CALLS, 'the busy answer sends nothing');
    now += 60000;
    await rs.check({ robotId: '7', token: 'tok' });

    let sent = 0;
    const real = createRobotStreamer({ config: { nodeEnv: 'test', outputs: { robotstreamerApi: 'https://api.robotstreamer.com' } }, fetchImpl: async () => { sent++; throw new Error('no'); } });
    await assert.rejects(real.check({ robotId: '7', token: 'tok' }), /fake RobotStreamer on 127\.0\.0\.1/);
    assert.strictEqual(sent, 0, 'refused before anything is sent');

    const echo = createRobotStreamer({ config, fetchImpl: async () => new Response('token tok-secret-1 refused', { status: 500 }) });
    await assert.rejects(echo.check({ robotId: '7', token: 'tok-secret-1' }), (err) => err.message === SAID.down && !String(err.stack).includes('tok-secret-1'));
    await assert.rejects(echo.check({ robotId: 'robotstreamer.com/robot/7', token: 'x' }), { message: SAID.refused }, 'a robot id is a number');
});

t('a switch, a full stream, a deleted stream and another account: RobotStreamer is asked only for a save that can land', async () => {
    const rs = await fakeRobotStreamer();
    const api = await bootApi({ env: { OPENRE_ROBOTSTREAMER: '1', OPENRE_ROBOTSTREAMER_API: rs.origin, OPENRE_MAX_DESTINATIONS: '2' } });
    try {
        const out = api.rt.store.outputs;
        const robot = { platform: 'robotstreamer', channel_ref: '6980', stream_key: RS_TOKEN };
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });

        // A Twitch destination switched to RobotStreamer with no new key: its Twitch key is never posted to RobotStreamer.
        const tw = await out.createDestination(def.id, { platform: 'twitch', server_url: 'rtmp://live.twitch.tv/app', stream_key: 'live_twitch_secret_key' });
        await assert.rejects(out.updateDestination(tw.id, { platform: 'robotstreamer', channel_ref: '6980' }), { code: 'openre.stream_key_needed' });
        const form = await request(api.base, 'POST', `/destinations/${tw.id}`, { cookie, form: { _csrf: csrf, platform: 'robotstreamer', from_platform: 'twitch', from_server: 'rtmp://live.twitch.tv/app', from_channel: '', channel_ref: '6980', stream_key: '', server_url: 'rtmp://live.twitch.tv/app', enabled: '1', auto_start: '1', quality_preset: 'auto', name: '' } });
        assert.strictEqual(form.status, 400, 'the form\'s "empty keeps the stored key" does not carry it to RobotStreamer');
        assert.ok(!form.text.includes('live_twitch_secret_key'));
        assert.deepStrictEqual(rs.seen.map((x) => x.body.token), [], 'RobotStreamer never saw the Twitch key');
        assert.deepStrictEqual([(await out.destinationRow(tw.id)).platform, (await out.destinationForWorker(tw.id)).stream_key], ['twitch', 'live_twitch_secret_key']);
        // With its own token the switch is checked; switched away again, the RobotStreamer token does not become a stream key.
        await out.updateDestination(tw.id, { platform: 'robotstreamer', channel_ref: '6980', stream_key: RS_TOKEN });
        assert.strictEqual((await out.destinationRow(tw.id)).platform, 'robotstreamer');
        await assert.rejects(out.updateDestination(tw.id, { platform: 'custom', server_url: 'rtmp://rtmp.example.org/live' }), { code: 'openre.stream_key_needed' });
        assert.strictEqual((await out.destinationForWorker(tw.id)).stream_key, RS_TOKEN);

        // A stream at its limit is refused before RobotStreamer is asked.
        await out.createDestination(def.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', stream_key: 'sk_kick' });
        rs.seen.length = 0;
        await assert.rejects(out.createDestination(def.id, robot), { code: 'openre.too_many_destinations' });
        assert.strictEqual(rs.seen.length, 0, 'no token sent for a save that cannot land');

        // The stream is deleted while RobotStreamer is asked: nothing is saved onto it.
        const { definition: gone } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        rs.hook = async (path) => { if (path === '/v1/get_user_settings') { rs.hook = null; await api.rt.store.definitions.archive(gone.id); } };
        await assert.rejects(out.createDestination(gone.id, robot), { code: 'openre.stream_not_found' });
        assert.strictEqual((await api.rt.db.prepare('SELECT count(*) AS n FROM destinations WHERE definition_id = ?').get(gone.id)).n * 1, 0, 'no robot on a deleted stream');

        // One account's refused saves use up its own share, not the minute of every other account.
        const { definition: mine } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const { definition: theirs } = await api.rt.store.definitions.create({ owner_subject: OTHER, protocols: ['rtmp'] });
        let refused = 0;
        for (let i = 0; i < MAX_CALLS; i++) {
            await out.createDestination(mine.id, { ...robot, stream_key: `wrong-${i}` }).catch((err) => { if (err.code === 'openre.robotstreamer_unavailable') refused++; });
        }
        assert.ok(refused > 0, 'the owner meets its own share');
        const theirsRobot = await out.createDestination(theirs.id, robot);
        assert.ok(theirsRobot.checked_at, 'another account still connects its robot');
    } finally { await api.close(); rs.close(); }
});

t('one owner has a share of the minute; the minute stays 30 for all', async () => {
    let now = 0, fetched = 0;
    const answers = { '/v1/robot_page_load': { status: 'ok', title_data: { owner_name: 'o' } }, '/v1/get_user_settings': { status: true, robots: [{ robot_id: 7 }] } };
    const fetchImpl = async (url) => { fetched++; return new Response(JSON.stringify(answers[new URL(url).pathname])); };
    const rs = createRobotStreamer({ config: { nodeEnv: 'test', outputs: { robotstreamerApi: 'http://127.0.0.1:9' } }, fetchImpl, now: () => now });
    for (let i = 0; i < MAX_CALLS_EACH / 2; i++) await rs.check({ robotId: '7', token: 'tok', owner: 'usr_a' });
    await assert.rejects(rs.check({ robotId: '7', token: 'tok', owner: 'usr_a' }), { message: SAID.busy });
    assert.strictEqual(fetched, MAX_CALLS_EACH, 'over its share, nothing is sent');
    await rs.check({ robotId: '7', token: 'tok', owner: 'usr_b' });
    now += 60000;
    await rs.check({ robotId: '7', token: 'tok', owner: 'usr_a' });
});

t.run();
