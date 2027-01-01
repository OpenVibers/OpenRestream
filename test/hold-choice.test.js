'use strict';
// The stream that never drops, as the streamer chooses it (server/hold.js): how long a lost source stays on the card
// (off, 2, 5, 15, 60 minutes; 5 to begin with) and the card's colours, saved on the stream, changed in the API and on the
// stream page, and drawn by the card encoder. The worker's use of them runs with real ffmpeg in hold-relay.test.js.
const assert = require('assert');
const { runtime, suite, OWNER, OTHER, bootApi, request, userToken } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');
const { cardArgs } = require('../workers/hold-relay');
const { holdOf, contrast } = require('../server/hold');

const t = suite('hold-choice');
const invalid = (p) => assert.rejects(p, (err) => err.code === 'openre.invalid_hold' && err.status === 400);

t('a stream is held for 5 minutes in our colours until its streamer chooses', async () => {
    const rt = await runtime();
    const { definition: d } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Hold' });
    assert.deepStrictEqual(holdOf(d), { minutes: 5, background: '#1d2433', text: '#f3f4f6' });
    for (const m of [0, 2, 15, 60, '5']) assert.strictEqual(holdOf(await rt.store.definitions.update(d.id, { hold: { minutes: m } })).minutes, Number(m));
    for (const m of [1, 10, 61, -5, 5.5, null, '', 'five', '0x5', ' 5', '5.0', '05 ', true]) await invalid(rt.store.definitions.update(d.id, { hold: { minutes: m } }));
    await invalid(rt.store.definitions.update(d.id, { hold: 'long' }));
    assert.strictEqual(holdOf(await rt.store.definitions.get(d.id)).minutes, 5, 'a refused change leaves the stream as it was');

    const coloured = await rt.store.definitions.update(d.id, { hold: { background: '#FFEECC', text: '#112233' } });
    assert.deepStrictEqual(holdOf(coloured), { minutes: 5, background: '#ffeecc', text: '#112233' });
    for (const c of ['red', '#fff', 'url(x)', '#12345g', "#112233'"]) await invalid(rt.store.definitions.update(d.id, { hold: { text: c } }));
    // Words that would be hard to read on the chosen colour are refused, in either order of the change.
    await invalid(rt.store.definitions.update(d.id, { hold: { text: '#fff0dd' } }));
    await invalid(rt.store.definitions.update(d.id, { hold: { background: '#102030' } }));
    assert.ok(contrast('#ffeecc', '#112233') >= 3);
    // Two changes at once, each of one colour and each readable against the colour it read: the second one to write
    // is refused, so the stream never keeps an unreadable pair.
    await rt.store.definitions.update(d.id, { hold: { background: '#ffffff', text: '#000000' } });
    assert.ok(contrast('#666666', '#000000') >= 3 && contrast('#ffffff', '#777777') >= 3 && contrast('#666666', '#777777') < 3);
    const both = await Promise.allSettled([
        rt.store.definitions.update(d.id, { hold: { background: '#666666' } }),
        rt.store.definitions.update(d.id, { hold: { text: '#777777' } }),
    ]);
    assert.strictEqual(both.filter((r) => r.status === 'rejected').length, 1, 'one of the two is refused');
    assert.ok(contrast(holdOf(await rt.store.definitions.get(d.id)).background, holdOf(await rt.store.definitions.get(d.id)).text) >= 3);
    // Back to ours: stored as nothing, so the stream follows our colours.
    const ours = await rt.store.definitions.update(d.id, { hold: { background: null, text: '#F3F4F6' } });
    assert.deepStrictEqual([ours.hold_background, ours.hold_text], [null, null]);
    assert.deepStrictEqual(holdOf(ours), { minutes: 5, background: '#1d2433', text: '#f3f4f6' });
});

t('the card is drawn in the streamer\'s colours, and only in a colour that is one', async () => {
    const args = cardArgs({ width: 640, height: 360, background: '#ffeecc', text: '#112233' }).join(' ');
    assert.match(args, /color=c=0xffeecc:s=640x360/);
    assert.match(args, /fontcolor=0x112233:fontsize/);
    assert.match(args, /fontcolor=0x112233@0\.7/);
    const bad = cardArgs({ background: "#000000:x='", text: 'white' }).join(' ');
    assert.match(bad, /color=c=0x1d2433:/);
    assert.doesNotMatch(bad, /white|x='/);
});

t('the API shows the choice on the stream and changes it with PATCH', async () => {
    const api = await bootApi();
    const token = userToken({ subjectId: OWNER });
    try {
        const made = await request(api.base, 'POST', '/api/v1/streams', { token, body: { title: 'Hold API', show_on_live: false } });
        const id = made.body.stream.id;
        assert.deepStrictEqual(made.body.stream.hold, { minutes: 5, background: '#1d2433', text: '#f3f4f6' });
        const ok = await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token, body: { hold: { minutes: 15, background: '#0b3d2e', text: '#eafff5' } } });
        assert.strictEqual(ok.status, 200);
        assert.deepStrictEqual(ok.body.stream.hold, { minutes: 15, background: '#0b3d2e', text: '#eafff5' });
        const bad = await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token, body: { hold: { minutes: 30 } } });
        assert.deepStrictEqual([bad.status, bad.body.code], [400, 'openre.invalid_hold']);
        assert.match(bad.body.detail, /0 \(off\), 2, 5, 15 or 60/);
        const other = await request(api.base, 'PATCH', `/api/v1/streams/${id}`, { token: userToken({ subjectId: OTHER }), body: { hold: { minutes: 0 } } });
        assert.strictEqual(other.status, 404, 'somebody else\'s stream is not found');
        assert.strictEqual((await request(api.base, 'GET', `/api/v1/streams/${id}`, { token })).body.stream.hold.minutes, 15);
    } finally {
        await api.close();
    }
});

t('the stream page has the control while the hold is switched on, and saves it', async () => {
    const off = await bootApi();
    const cookie = `ov_token=${userToken({ subjectId: OWNER })}`;
    const token = cookie.slice('ov_token='.length);
    try {
        const { definition: d } = await off.rt.store.definitions.create({ owner_subject: OWNER, title: 'Hold page' });
        const page = await request(off.base, 'GET', `/streams/${d.id}`, { cookie });
        assert.strictEqual(page.status, 200);
        assert.doesNotMatch(page.text, /If your stream drops/, 'no control for a switch that is off');
    } finally {
        await off.close();
    }
    const api = await bootApi({ env: { OPENRE_HOLD: '1' } });
    try {
        const { definition: d } = await api.rt.store.definitions.create({ owner_subject: OWNER, title: 'Hold page' });
        const page = await request(api.base, 'GET', `/streams/${d.id}`, { cookie });
        assert.match(page.text, /<legend>If your stream drops<\/legend>/);
        assert.deepStrictEqual([...page.text.matchAll(/name="hold_minutes" value="(\d+)"/g)].map((m) => m[1]), ['0', '2', '5', '15', '60']);
        assert.match(page.text, /name="hold_minutes" value="5" checked/, '5 minutes to begin with');
        assert.match(page.text, /<strong>Off<\/strong>/);
        assert.match(page.text, /<label for="hold-background">Card colour<\/label><input type="color" id="hold-background" name="hold_background" value="#1d2433">/);
        assert.match(page.text, /<label for="hold-text">Words<\/label><input type="color" id="hold-text" name="hold_text" value="#f3f4f6">/);
        assert.match(page.text, /class="ore-hold-card" style="background:#1d2433;color:#f3f4f6">Back in a moment</);

        const base = { title: 'Hold page', record_to: '', recording_mode: 'vod', recording_visibility: 'public', playback_visibility: 'public', state: 'active', _csrf: csrfFor(token) };
        const saved = await request(api.base, 'POST', `/streams/${d.id}`, { cookie, form: { ...base, hold_minutes: '60', hold_background: '#fdf6e3', hold_text: '#073642' } });
        assert.strictEqual(saved.status, 303);
        assert.deepStrictEqual(holdOf(await api.rt.store.definitions.get(d.id)), { minutes: 60, background: '#fdf6e3', text: '#073642' });
        const again = await request(api.base, 'GET', `/streams/${d.id}`, { cookie });
        assert.match(again.text, /name="hold_minutes" value="60" checked/);
        assert.match(again.text, /style="background:#fdf6e3;color:#073642">Back in a moment/);

        const unreadable = await request(api.base, 'POST', `/streams/${d.id}`, { cookie, form: { ...base, hold_minutes: '0', hold_background: '#777777', hold_text: '#888888' } });
        assert.strictEqual(unreadable.status, 400);
        assert.match(unreadable.text, /hard to read/);
        assert.strictEqual(holdOf(await api.rt.store.definitions.get(d.id)).minutes, 60, 'nothing of a refused form is saved');
    } finally {
        await api.close();
    }
});

t.run();
