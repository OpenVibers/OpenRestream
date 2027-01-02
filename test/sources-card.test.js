'use strict';
// The stream page's Sources card (server/ui/sources.js, OPENRE_SOURCES): add a source by its address, start and stop
// it, let it run "when nobody is live", remove it, and read what went wrong in plain words; through the same store
// rules as the API, never showing a login, a passphrase or an RTMP key. Off by default: no card and no forms.
const assert = require('assert');
const { suite, OWNER, OTHER, bootApi, request, userToken } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');

const t = suite('sources-card');
const PUBLIC_IP = '93.184.215.14';
const resolver = (names) => (host, opts, cb) => (names[host] ? cb(null, [{ address: names[host], family: 4 }]) : cb(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })));

t('off by default: the stream page has no Sources card and its forms answer "not found"', async () => {
    const api = await bootApi();
    const token = userToken({ subjectId: OWNER });
    const cookie = `ov_token=${token}`;
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden' });
        const page = await request(api.base, 'GET', `/streams/${d.id}`, { cookie });
        assert.strictEqual(page.status, 200);
        assert.ok(!page.text.includes('id="sources"'));
        const r = await request(api.base, 'POST', `/streams/${d.id}/sources`, { cookie, form: { _csrf: csrfFor(token), kind: 'rtmp', url: 'rtmp://x.example.com/live/k' } });
        assert.strictEqual(r.status, 404);
    } finally { await api.close(); }
});

t('on: add by address, start and stop, when nobody is live, the error in words, remove; the secret never on the page', async () => {
    const api = await bootApi({ env: { OPENRE_SOURCES: 'on' } });
    api.config.sources.egress.lookup = resolver({ 'rtmp.example.com': PUBLIC_IP, 'srt.example.com': PUBLIC_IP, 'inside.example.com': '192.168.1.20' });
    const token = userToken({ subjectId: OWNER });
    const cookie = `ov_token=${token}`;
    const _csrf = csrfFor(token);
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Garden' });
        const base = `/streams/${d.id}/sources`;
        const empty = await request(api.base, 'GET', `/streams/${d.id}`, { cookie });
        assert.match(empty.text, /id="sources"/);
        assert.match(empty.text, /No source yet/);
        assert.match(empty.text, /<option value="srt">SRT<\/option>/);

        const added = await request(api.base, 'POST', base, { cookie, form: { _csrf, kind: 'rtmp', url: 'rtmp://rtmp.example.com/live/live_42_s3cretkey', name: 'Drone' } });
        assert.deepStrictEqual([added.status, added.headers.get('location')], [303, `/streams/${d.id}#sources`]);
        await request(api.base, 'POST', base, { cookie, form: { _csrf, kind: 'srt', url: 'srt://srt.example.com:9000?passphrase=averysecretphrase', auto: 'when_nobody_is_live' } });
        const [rtmp, srt] = await api.rt.store.sources.list(d.id);
        assert.deepStrictEqual([rtmp.name, rtmp.auto, srt.name, srt.auto], ['Drone', 'manual', 'Camera', 'when_nobody_is_live']);

        let page = (await request(api.base, 'GET', `/streams/${d.id}`, { cookie })).text;
        assert.ok(!/s3cretkey|averysecretphrase|live_42/.test(page), 'neither the key nor the passphrase is on the page');
        assert.ok(page.includes('rtmp://rtmp.example.com/live/…') && page.includes('srt://srt.example.com:9000?…'));
        assert.match(page, /Its key is kept sealed/);
        assert.match(page, /<strong>Drone<\/strong> <span class="muted">RTMP<\/span> <span class="pill ">Off<\/span>/);
        assert.match(page, /<strong>Camera<\/strong> <span class="muted">SRT<\/span> <span class="pill ">When nobody is live<\/span>/);

        // A refused address comes back in plain words, and nothing is saved.
        for (const [form, why] of [[{ kind: 'rtmp', url: 'rtmp://inside.example.com/live/k' }, /not on the public internet/], [{ kind: 'srt', url: 'srt://srt.example.com' }, /names its port/]]) {
            const r = await request(api.base, 'POST', base, { cookie, form: { _csrf, ...form } });
            assert.strictEqual(r.status, 400);
            assert.match(r.text, why);
        }
        assert.strictEqual((await api.rt.store.sources.list(d.id)).length, 2);

        await request(api.base, 'POST', `${base}/${rtmp.id}/start`, { cookie, form: { _csrf } });
        assert.strictEqual((await api.rt.store.sources.get(rtmp.id)).started, true);
        await api.rt.store.sources.failed(rtmp.id, 'The server closed the connection.');
        page = (await request(api.base, 'GET', `/streams/${d.id}`, { cookie })).text;
        assert.match(page, /<span class="pill error">Trying again soon<\/span>/);
        assert.match(page, /<p class="ore-source-error" role="status">The server closed the connection\.<\/p>/);
        assert.match(page, new RegExp(`action="${base}/${rtmp.id}/stop"`));
        await request(api.base, 'POST', `${base}/${rtmp.id}/stop`, { cookie, form: { _csrf } });
        assert.strictEqual((await api.rt.store.sources.get(rtmp.id)).started, false);

        // The box unticked saves "manual"; ticked, "when nobody is live".
        await request(api.base, 'POST', `${base}/${srt.id}`, { cookie, form: { _csrf } });
        assert.strictEqual((await api.rt.store.sources.get(srt.id)).auto, 'manual');
        await request(api.base, 'POST', `${base}/${srt.id}`, { cookie, form: { _csrf, auto: 'when_nobody_is_live' } });
        assert.strictEqual((await api.rt.store.sources.get(srt.id)).auto, 'when_nobody_is_live');

        // Another person's stream, or a source of another stream, is not found; a form without its token is refused.
        const { definition: other } = await api.rt.store.definitions.create({ owner_subject: OTHER, title: 'Theirs' });
        assert.strictEqual((await request(api.base, 'POST', `/streams/${other.id}/sources`, { cookie, form: { _csrf, kind: 'rtmp', url: 'rtmp://rtmp.example.com/live/k' } })).status, 404);
        const { definition: mine2 } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Second' });
        assert.strictEqual((await request(api.base, 'POST', `/streams/${mine2.id}/sources/${srt.id}/delete`, { cookie, form: { _csrf } })).status, 404);
        assert.strictEqual((await request(api.base, 'POST', `${base}/${srt.id}/delete`, { cookie, form: {} })).status, 403);

        await request(api.base, 'POST', `${base}/${srt.id}/delete`, { cookie, form: { _csrf } });
        assert.deepStrictEqual((await api.rt.store.sources.list(d.id)).map((x) => x.id), [rtmp.id]);
    } finally { await api.close(); }
});

t.run();
