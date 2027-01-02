'use strict';
// Account export and deletion (server/account-data.js, openvibe-sdk/account-data): every table of the schema is named
// in COVERAGE, and a column that names a person is listed as its owner; an export through the signed /internal/events
// carries the person's streams and everything under them and never a secret (only that there is one), nor anybody
// else's rows; a deletion first ends the live session (503 until it ended), then takes the sign-ins back at the
// platform, stops the person's machine and erases every row, keeping other people's rows without the name; a
// redelivery sends nothing twice. Network and Twitch are fakes behind fetchImpl.
const assert = require('assert');
const crypto = require('crypto');
const { uncovered } = require('openvibe-sdk/account-data');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { bootApi, runtime, suite, OWNER, OTHER } = require('./helpers');
const { COVERAGE, createStopFirst } = require('../server/account-data');

const t = suite('account-data');
const SECRET = 'e'.repeat(40);
const HOOK = 'https://discord.com/api/webhooks/123456789012/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc';
const STREAM_KEY = 'fake-twitch-stream-key';
const TWITCH_SIGN_IN = 'fake-twitch-sign-in-value';
const ulid = () => crypto.randomBytes(16).toString('hex').slice(0, 26).toUpperCase().replace(/[ILOU]/g, '0');

// Columns whose name reads like a person but which are a value of a row the person already owns (by its owner column),
// or no person at all.
const NOT_AN_OWNER = {
    'stream_sources.has_login': 'yes or no: whether the address came with a login (the login itself is sealed in the row)',
    'connected_accounts.account_id': 'the platform account of the row\'s owner_subject',
    'connected_accounts.login': 'the platform login of the row\'s owner_subject',
    'live_post_places.account_id': 'the account at the place, of the row\'s owner_subject',
    'live_post_places.handle': 'the handle at the place, of the row\'s owner_subject',
    'live_posts.account_id': 'the account the post went out as, of the row\'s owner_subject',
    'live_posts.account_server': 'the server of that account',
    'workers.link_id': 'the OpenVibe.Link machine of the row\'s owner_subject',
    'recordings.rtp_handle': 'a port handle of the recording worker',
    'account_data_events.subject': 'the ledger of the requests themselves',
};
const PERSONISH = /(owner|subject|user|person|author|actor|voter|_by$|account|login|handle|writer|body|envelope|link_id)/;

async function schema(db) {
    const rows = await db.many('SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY 1, 2');
    const tables = new Map();
    for (const r of rows) tables.set(r.t, [...(tables.get(r.t) || []), r.c]);
    return tables;
}

t('every table of the schema is covered, and every column that names a person is its owner column', async () => {
    const rt = await runtime();
    const tables = await schema(rt.db);
    const missing = [...tables.keys()].filter((name) => !COVERAGE[name]);
    assert.deepStrictEqual(missing, [], `a table nobody said how it is owned (add it to COVERAGE in server/account-data.js, and to the export and the erase): ${missing.join(', ')}`);
    assert.deepStrictEqual(Object.keys(COVERAGE).filter((name) => !tables.has(name)), [], 'COVERAGE names no table the schema lacks');
    for (const [name, how] of Object.entries(COVERAGE)) {
        assert.ok(how.owner || how.under || (typeof how.none === 'string' && how.none.length > 20), `${name}: owned, under a parent, or why not`);
        for (const c of how.owner || []) assert.ok(tables.get(name).includes(c), `${name}.${c} is in the schema`);
        if (how.under) assert.ok(COVERAGE[how.under] && !COVERAGE[how.under].none, `${name} hangs under an owned table`);
    }
    const unowned = [];
    for (const [name, cols] of tables) {
        for (const c of cols) if (PERSONISH.test(c) && !(COVERAGE[name].owner || []).includes(c) && !NOT_AN_OWNER[`${name}.${c}`]) unowned.push(`${name}.${c}`);
    }
    assert.deepStrictEqual(unowned, [], `a column that may name a person is neither an owner column nor explained: ${unowned.join(', ')}`);
    // openvibe-sdk's own guard agrees: each owner column is handled by server/account-data.js.
    const handled = Object.entries(COVERAGE).filter(([, how]) => how.owner).map(([table, how]) => ({ table, handles: how.owner }));
    const exempt = { ...NOT_AN_OWNER };
    assert.deepStrictEqual(await uncovered(rt.db, { tables: handled, exempt }), []);
    assert.deepStrictEqual(await uncovered(rt.db, { tables: handled.filter((e) => e.table !== 'polls'), exempt }), ['polls'], 'a forgotten owner column is reported');
});

t('the export carries the person\'s rows without a secret; the deletion ends the stream first, takes sign-ins back and erases everything', async () => {
    const network = { parts: [], confirmations: [], revoked: [] };
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (u.endsWith('/oauth/token')) return reply(200, { access_token: 'svc-token', token_type: 'Bearer', expires_in: 300 });
        if (/\/internal\/account-exports\/[^/]+\/parts$/.test(u)) { network.parts.push(JSON.parse(init.body)); return reply(200, { ok: true }); }
        if (/\/internal\/account-deletions\/[^/]+\/confirmations$/.test(u)) { network.confirmations.push(JSON.parse(init.body)); return reply(200, { ok: true }); }
        if (u === 'https://id.twitch.tv/oauth2/revoke') { network.revoked.push(String(init.body)); return reply(200, {}); }
        return reply(404, {});
    };
    const api = await bootApi({ fetchImpl, env: { OPENRE_EVENTS_SECRET: SECRET, OV_OAUTH_CLIENT_SECRET: 'client-secret', OV_NETWORK_INTERNAL_URL: 'http://network.test', TWITCH_CLIENT_ID: 'tw', TWITCH_CLIENT_SECRET: 'tws' } });
    const { store, db, events } = api.rt;
    const deliver = async (type, payload, headers = {}) => {
        const ev = { event_id: `evt_${ulid()}`, event_type: type, version: 1, source: 'network', actor: { type: 'user', id: payload.subject },
            timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: payload.subject }, payload };
        const raw = JSON.stringify({ event: ev, seq: 1 });
        const res = await fetch(`${api.base}/internal/events`, { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, SECRET), ...headers }, body: raw });
        return { status: res.status, body: await res.json() };
    };
    try {
        // The owner: a stream with a key, a Twitch destination, a Discord chat place, a connected Twitch, a machine, a
        // live session with an output, a poll, a Mastodon live post place, a control request, chat lines.
        const { definition: d } = await store.definitions.create({ owner_subject: OWNER, title: 'My stream', created_by: OWNER });
        const dest = await store.outputs.createDestination(d.id, { platform: 'twitch', server_url: 'rtmp://live.twitch.tv/app', stream_key: STREAM_KEY });
        await store.chatPlaces.add(d.id, { platform: 'discord', name: 'Lounge', secret: HOOK });
        await store.accounts.connect(OWNER, 'twitch', { access: TWITCH_SIGN_IN, refresh: 'twitch-refresh-SECRET', scopes: ['user:write:chat'], expiresIn: 3600_000 }, { account_id: '4242', login: 'owner', name: 'Owner' });
        const machine = await store.workers.registerOwn({ owner: OWNER, link: 'lnk_owner', sealKey: 'A'.repeat(43) });
        const worker = await store.workers.register({ kind: 'rtmp-ingest' });
        const { session } = await store.sessions.admit({ definition: await store.definitions.get(d.id), key: null, protocol: 'rtmp', worker });
        await store.sessions.transition(session.id, 'live', { reason: 'publish' });
        await db.exec("INSERT INTO outputs (id, session_id, destination_id, created_at, updated_at) VALUES ('out_1', $1, $2, 1, 1)", [session.id, dest.id]);
        await db.exec("INSERT INTO polls (id, stream_id, question, options, created_by, created_at, ends_at) VALUES ('pol_1', $1, 'Which?', '[\"a\",\"b\"]', $2, 1, 2)", [d.id, OWNER]);
        await db.exec("INSERT INTO poll_votes (poll_id, voter, choice, platform, at) VALUES ('pol_1', 'twitch:999', 0, 'twitch', 1)");
        await db.exec(`INSERT INTO live_post_places (owner_subject, place, server, account_id, secret_enc, created_at, updated_at)
            VALUES ($1, 'nostr', NULL, 'npub1', $2, 1, 1)`, [OWNER, api.rt.box.seal(JSON.stringify({ bunker: 'nostr-SECRET' }))]);
        await db.exec("INSERT INTO openre_control_log (caller, idempotency_key, owner_subject, digest, response, created_at) VALUES ('svc:services', 'k1', $1, 'x', '{\"state\":\"suspended\"}', 1)", [OWNER]);
        const line = (stream, writer, text) => events.enqueue({ event_type: 'openre.chat.message', actor: { type: 'service', id: 'openre' }, subject: { type: 'chat_line', id: `twitch:${text}` },
            visibility: 'internal', payload: { stream_id: stream, platform: 'twitch', id: text, text, writer, born_at: new Date().toISOString() } });
        // Somebody else: their stream, their poll the owner voted in (as their Twitch account), a key the owner made there.
        const { definition: other } = await store.definitions.create({ owner_subject: OTHER, title: 'Other stream', created_by: OWNER });
        await db.exec("INSERT INTO polls (id, stream_id, question, options, created_at, ends_at) VALUES ('pol_2', $1, 'Other?', '[\"a\",\"b\"]', 1, 2)", [other.id]);
        await db.exec("INSERT INTO poll_votes (poll_id, voter, choice, platform, at) VALUES ('pol_2', 'twitch:4242', 1, 'twitch', 1), ('pol_2', 'twitch:777', 0, 'twitch', 1)");
        await line(d.id, { id: '4242', name: 'Owner', owner: true }, 'hello from the streamer');
        await line(d.id, { id: '999', name: 'Viewer', owner: false }, 'a viewer says hi');
        await line(other.id, { id: '4242', name: 'Owner', owner: false }, 'the owner visiting');
        await line(other.id, { id: '777', name: 'Someone', owner: false }, 'someone else there');
        await db.exec('UPDATE event_outbox SET sent_at = 1');

        // Not signed, or through the proxy: refused, nothing done.
        const raw = JSON.stringify({ event: { event_type: 'network.account.deleted' } });
        assert.strictEqual((await fetch(`${api.base}/internal/events`, { method: 'POST', body: raw })).status, 401);
        assert.strictEqual((await deliver('network.account.deleted', { deletion_id: `del_${ulid()}`, subject: OWNER }, { 'X-Forwarded-For': '203.0.113.9' })).status, 403);
        assert.strictEqual(await db.value('SELECT state FROM stream_definitions WHERE id = $1', [d.id]), 'active');

        // The export.
        const exp = await deliver('network.account.export_requested', { export_id: `exp_${ulid()}`, subject: OWNER });
        assert.deepStrictEqual([exp.status, exp.body.outcome], [200, 'exported']);
        const part = network.parts[0];
        const text = JSON.stringify(part);
        const file = (name) => (part.files.find((f) => f.name === name) || {}).content || [];
        for (const secret of [STREAM_KEY, HOOK, 'AbCdEf', TWITCH_SIGN_IN, 'twitch-refresh', 'nostr-SECRET', '_enc"', 'key_hash', 'seal_key']) assert.ok(!text.includes(secret), `no ${secret} in the export`);
        assert.deepStrictEqual(file('streams.json').map((r) => r.id), [d.id]);
        assert.deepStrictEqual([file('destinations.json')[0].has_key, file('chat_places.json')[0].has_secret, file('chat_places.json')[0].secret_hint], [true, true, '-abc']);
        assert.deepStrictEqual([file('connected_accounts.json')[0].has_sign_in, file('live_post_places.json')[0].has_sign_in], [true, true]);
        assert.strictEqual(file('stream_keys.json').length, 1, 'the key of their stream, not the one they made on somebody else\'s');
        assert.deepStrictEqual([file('sessions.json')[0].id, file('outputs.json')[0].id, file('own_machines.json')[0].id], [session.id, 'out_1', machine.id]);
        assert.deepStrictEqual(file('votes.json').map((v) => v.poll_id), ['pol_2'], 'their own vote only, never who voted in their poll');
        assert.deepStrictEqual(file('chat_lines.json').map((l) => l.text).sort(), ['hello from the streamer', 'the owner visiting']);
        assert.deepStrictEqual(file('control_requests.json')[0].response, { state: 'suspended' });
        assert.ok(!text.includes('a viewer says hi') && !text.includes('someone else there') && !text.includes('twitch:999') && !text.includes(other.title), 'nobody else\'s rows');

        // The deletion: while the session is live nothing is erased; the stream is switched off, its keys revoked and the
        // session asked to end, the sign-ins are not taken back yet and the machine carries on.
        const del = { deletion_id: `del_${ulid()}`, subject: OWNER };
        const first = await deliver('network.account.deleted', del);
        assert.deepStrictEqual([first.status, first.body.code], [503, 'openre.sessions_ending']);
        assert.strictEqual(await db.value('SELECT state FROM stream_definitions WHERE id = $1', [d.id]), 'disabled');
        assert.strictEqual(await db.value("SELECT count(*)::int FROM ingest_keys WHERE definition_id = $1 AND status <> 'revoked'", [d.id]), 0);
        assert.strictEqual(await db.value('SELECT desired_state FROM ingest_sessions WHERE id = $1', [session.id]), 'end');
        assert.deepStrictEqual([network.revoked.length, network.confirmations.length, (await store.workers.get(machine.id)).state], [0, 0, 'ready']);

        await store.sessions.finish(session.id, { reason: 'requested', actor: 'worker' });
        const second = await deliver('network.account.deleted', del);
        assert.deepStrictEqual([second.status, second.body.outcome], [200, 'erased']);
        assert.strictEqual(network.revoked.length, 1);
        assert.ok(network.revoked[0].includes(encodeURIComponent(TWITCH_SIGN_IN)) || network.revoked[0].includes(TWITCH_SIGN_IN), 'the Twitch sign-in is taken back there');
        const c = network.confirmations[0];
        assert.strictEqual(c.subject, OWNER);
        for (const kind of ['streams', 'destinations', 'chat_places', 'stream_keys', 'sessions', 'outputs', 'polls', 'connected_accounts', 'own_machines', 'live_post_places', 'control_requests', 'events']) {
            assert.ok(c.erased[kind] >= 1, `${kind} erased: ${JSON.stringify(c.erased)}`);
        }
        assert.ok(c.retained.tombstones >= 1, 'the key they made on another stream stays, without them');

        // Nothing left that names them, their stream or their session (the ledger aside, and the session's end event,
        // which still goes to Live and is counted as kept); the other stream stays whole.
        assert.strictEqual(c.retained.events_not_sent_yet, 1);
        assert.strictEqual(await db.value("SELECT envelope->>'event_type' FROM event_outbox WHERE sent_at IS NULL"), 'openre.session.ended');
        const left = [];
        for (const [name] of await schema(db)) {
            if (name === 'account_data_events') continue;
            const n = await db.value(`SELECT count(*)::int FROM "${name}" x WHERE x::text LIKE ANY($1)${name === 'event_outbox' ? ' AND sent_at IS NOT NULL' : ''}`, [[OWNER, d.id, session.id, machine.id, '%4242%', 'twitch:999'].map((v) => `%${v.replace(/%/g, '')}%`)]);
            if (Number(n)) left.push(`${name} (${n})`);
        }
        assert.deepStrictEqual(left, [], 'rows still naming the deleted person');
        assert.strictEqual(await db.value('SELECT title FROM stream_definitions WHERE id = $1', [other.id]), 'Other stream');
        assert.deepStrictEqual(await db.many("SELECT voter FROM poll_votes WHERE poll_id = 'pol_2'"), [{ voter: 'twitch:777' }]);
        assert.strictEqual(await db.value('SELECT created_by FROM ingest_keys WHERE definition_id = $1', [other.id]), null);
        assert.strictEqual(await db.value("SELECT count(*)::int FROM event_outbox WHERE envelope->'payload'->>'text' = 'someone else there'"), 1, 'other people\'s lines elsewhere stay');

        // Delivered again: nothing twice.
        assert.deepStrictEqual((await deliver('network.account.deleted', del)).body.outcome, 'unchanged');
        assert.deepStrictEqual([network.confirmations.length, network.revoked.length], [1, 1]);
    } finally { await api.close(); }
});

t('a person with no live stream: their own machine is told to stop at once, what it carried goes back', async () => {
    const rt = await runtime();
    const w = await rt.store.workers.registerOwn({ owner: OWNER, link: 'lnk_one', sealKey: 'B'.repeat(43) });
    const { definition: d } = await rt.store.definitions.create({ owner_subject: OWNER });
    const dest = await rt.store.outputs.createDestination(d.id, { platform: 'custom', server_url: 'rtmp://example.com/live', stream_key: 'k' });
    const ingest = await rt.store.workers.register({ kind: 'rtmp-ingest' });
    const { session } = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(d.id), key: null, protocol: 'rtmp', worker: ingest });
    await rt.store.sessions.finish(session.id, { reason: 'done' });
    await rt.db.exec("INSERT INTO outputs (id, session_id, destination_id, worker_id, state, created_at, updated_at) VALUES ('out_m', $1, $2, $3, 'live', 1, 1)", [session.id, dest.id, w.id]);
    const stopFirst = createStopFirst({ rt, log: { warn() {} } });
    assert.strictEqual(await stopFirst([OWNER]), 0);
    const after = await rt.store.workers.get(w.id);
    assert.deepStrictEqual([after.state, after.stop_reason], ['stopped', 'account_deleted']);
    assert.strictEqual(await rt.db.value("SELECT worker_id FROM outputs WHERE id = 'out_m'"), null);
    assert.strictEqual(await stopFirst([OWNER]), 0, 'a second time finds nothing to do');
});

t.run();
