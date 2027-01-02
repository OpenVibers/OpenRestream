'use strict';
// Captions from the session (server/captions/lines.js, PUT /api/v1/sessions/:id/captions, docs/captions.md): Live's
// lines for a live session, kept one minute in session_captions for the restream worker. Off without OPENRE_CAPTIONS;
// its own grant, openre.session.captions (not openre.session.end or openre.output.write); a line that cannot be read or
// is late is left out with its reason (staff by themselves never send any), the others are kept; a line sent again is kept once; a minute later none is read.
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { bootApi, request, serviceToken, userToken, manualClock, suite, OWNER, OTHER } = require('./helpers');

const t = suite('session-captions');
const owner = userToken({ subjectId: OWNER });
const other = userToken({ subjectId: OTHER });
const path = (id) => `/api/v1/sessions/${id}/captions`;

async function liveSession(api, { live = true } = {}) {
    const rt = api.rt;
    const { definition } = await rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { publicPort: 1936, rtmpPlayPort: 19370, flvPort: 19371 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition: await rt.store.definitions.get(definition.id), key: null, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    if (live) await rt.store.sessions.transition(a.session.id, 'live');
    return a.session.id;
}

t('off by default: nothing is kept', async () => {
    const api = await bootApi();
    try {
        const id = await liveSession(api);
        const r = await request(api.base, 'PUT', path(id), { token: owner, body: { lines: [{ at: Date.now(), text: 'hello', lang: 'en' }] } });
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.code, 'openre.captions_off');
        assert.deepStrictEqual(await api.rt.store.captions.after(id), []);
    } finally { await api.close(); }
});

t('a live session takes lines: kept, already, left out with why; a minute later none is read', async () => {
    const clock = manualClock(Date.parse('2027-01-02T12:00:00Z'));
    const api = await bootApi({ env: { OPENRE_CAPTIONS: 'on' }, clock });
    try {
        const waiting = await liveSession(api, { live: false });
        const one = [{ at: clock.now(), text: 'hello', lang: 'en' }];
        assert.strictEqual((await request(api.base, 'PUT', path(waiting), { token: owner, body: { lines: one } })).status, 409, 'not live yet');
        const id = await liveSession(api);
        const now = clock.now();

        // The grant: its own, never one of the wider ones. Until openvibe-contracts carries the proposal
        // (docs/capabilities-proposal/openre.session.captions.json) a service is refused as not knowing it.
        const known = Boolean(contracts.capabilities.get('openre.session.captions'));
        const wide = await request(api.base, 'PUT', path(id), { token: serviceToken('live', ['openre.session.end', 'openre.output.write', 'openre.session.read']), body: { lines: one } });
        assert.strictEqual(wide.status, 403, 'openre.session.end or openre.output.write is not enough');
        assert.strictEqual(wide.body.code, known ? 'capability.denied' : 'capability.unknown');
        const svc = await request(api.base, 'PUT', path(id), { token: serviceToken('live', ['openre.session.captions']), body: { lines: [{ ...one[0], at: now - 1 }] } });
        assert.strictEqual(svc.status, known ? 200 : 403);
        if (known) assert.strictEqual(svc.body.kept, 1);
        else assert.strictEqual(svc.body.code, 'capability.unknown');

        assert.strictEqual((await request(api.base, 'PUT', path(id), { token: other, body: { lines: one } })).status, 404, 'somebody else\'s session');
        const staff = userToken({ subjectId: 'usr_01J0000000000000000000000C', role: 'admin' });
        assert.strictEqual((await request(api.base, 'PUT', path(id), { token: staff, body: { lines: one } })).status, 404, 'staff never put words on a stream');
        for (const body of [{}, { lines: [] }, { lines: 'hello' }, { lines: Array.from({ length: 51 }, () => one[0]) }]) {
            assert.strictEqual((await request(api.base, 'PUT', path(id), { token: owner, body })).status, 400, JSON.stringify(body).slice(0, 40));
        }

        const lines = [
            { at: now - 2000, text: '  Hello\nand\twelcome   back ', lang: 'en' },
            { at: new Date(now - 1000).toISOString(), text: 'Olá a todos', lang: 'pt-br' },
            { at: now - 61000, text: 'said long ago', lang: 'en' },
            { at: now + 60000, text: 'not said yet', lang: 'en' },
            { at: now, text: 'x', lang: 'english please' },
            { at: 'soon', text: 'x', lang: 'en' },
            { at: now, text: ' \u200b ', lang: 'en' },
            { at: now, text: 'y'.repeat(501), lang: 'en' },
            'hello',
        ];
        const r = await request(api.base, 'PUT', path(id), { token: owner, body: { lines } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.deepStrictEqual(r.body, { kept: 2, already: 0, left_out: [
            { index: 2, why: 'too_late' }, { index: 3, why: 'ahead' }, { index: 4, why: 'bad_lang' }, { index: 5, why: 'bad_time' },
            { index: 6, why: 'empty' }, { index: 7, why: 'too_long' }, { index: 8, why: 'not_a_line' },
        ] });
        const again = await request(api.base, 'PUT', path(id), { token: owner, body: { lines: lines.slice(0, 2) } });
        assert.deepStrictEqual(again.body, { kept: 0, already: 2, left_out: [] }, 'the same request twice keeps each line once');

        // What the restream worker reads: in the order they came, after its cursor, in one language if it asks.
        const store = api.rt.store.captions;
        const all = await store.after(id);
        const mine = all.filter((l) => l.at !== now - 1);
        assert.deepStrictEqual(mine.map(({ at, lang, text }) => ({ at, lang, text })), [
            { at: now - 2000, lang: 'en', text: 'Hello and welcome back' },
            { at: now - 1000, lang: 'pt-BR', text: 'Olá a todos' },
        ]);
        assert.deepStrictEqual((await store.after(id, all[0].id)).map((l) => l.text), all.slice(1).map((l) => l.text));
        assert.deepStrictEqual((await store.after(id, 0, { lang: 'pt-BR' })).map((l) => l.text), ['Olá a todos']);
        assert.deepStrictEqual(await store.after(waiting), [], 'another session reads none of them');

        // A minute after they came they are not read, and the coordinator's tick deletes them.
        clock.advance(60001);
        assert.deepStrictEqual(await store.after(id), []);
        assert.ok((await store.prune()) >= 2);
        const n = await api.rt.db.prepare('SELECT count(*)::int AS n FROM session_captions').get();
        assert.strictEqual(Number(n.n), 0);
        // An ended session takes no more lines.
        await api.rt.store.sessions.finish(id, { reason: 'test' });
        assert.strictEqual((await request(api.base, 'PUT', path(id), { token: owner, body: { lines: [{ at: clock.now(), text: 'bye', lang: 'en' }] } })).status, 409);
    } finally { await api.close(); }
});

t('at most 600 lines a session a minute: the rest are left out as too many', async () => {
    const clock = manualClock(Date.parse('2027-01-02T12:00:00Z'));
    const api = await bootApi({ env: { OPENRE_CAPTIONS: 'on' }, clock });
    try {
        const id = await liveSession(api);
        const store = api.rt.store.captions;
        let kept = 0;
        for (let b = 0; b < 13; b++) {
            const r = await store.take(id, Array.from({ length: 50 }, (_, i) => ({ at: clock.now() - 50000 + b * 50 + i, text: `line ${b}.${i}`, lang: 'en' })));
            kept += r.kept;
            if (b === 12) assert.deepStrictEqual(r.left_out, Array.from({ length: 50 }, (_, index) => ({ index, why: 'too_many' })));
        }
        assert.strictEqual(kept, 600);
    } finally { await api.close(); }
});

t.run();
