'use strict';
// The shape's frame on the stream page (OPENRE_SHAPES): the newest still with the frame to drag, what the place gets
// beside it, one line on what it costs and where it is made, the frame's place up and down saved as the shape's y, and a
// place waiting for the room of shape encodes offering the person's own machine. Off: the form of before.
const assert = require('assert');
const { bootApi, request, userToken, suite, OWNER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');
const { roomFullWords } = require('../workers/restream/shape-encodes');

const t = suite('shape-frame');
const STILL = 'https://media.test/live/thumb-2.jpg';

async function liveStream(api, { thumb = STILL } = {}) {
    const { definition, key } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
    const w = await api.rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19361, rtmpPlayPort: 19360 } });
    await api.rt.store.workers.ready(w.id);
    const a = await api.rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await api.rt.store.workers.get(w.id) });
    await api.rt.store.sessions.transition(a.session.id, 'live');
    if (thumb) await api.rt.store.sessions.setThumbnail(a.session.id, thumb);
    return { def: definition, session: a.session };
}

t('the frame sits on the newest still, with the result beside it and what it costs; a full room offers the own machine', async () => {
    const api = await bootApi({ env: { OPENRE_SHAPES: 'on' } });
    try {
        const user = userToken({ subjectId: OWNER });
        const cookie = `ov_token=${user}`;
        const { def, session } = await liveStream(api);
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.strictEqual(page.status, 200);
        assert.match(page.text, new RegExp(`<div class="ore-frame-still"><img src="${STILL}" alt="" draggable="false" decoding="async"><span class="ore-frame-box" role="slider" tabindex="0"`));
        assert.match(page.text, new RegExp(`<div class="ore-frame-result" aria-hidden="true"><img src="${STILL}"`), 'the result beside it, from the same still');
        assert.match(page.text, /<input type="hidden" name="crop_x" value="50"><input type="hidden" name="crop_y" value="50">/);
        assert.match(page.text, /<p class="ore-shape-cost" id="dest-shape-cost">Free\. Our server makes this shape once for all your places with the same shape and size, up to 2 shapes at once\.<\/p>/);
        assert.ok(!/type="range" id="dest-crop"/.test(page.text), 'the frame is the control now');

        const saved = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: {
            _csrf: csrfFor(user), platform: 'tiktok', server_url: 'rtmp://push.example.com/live', stream_key: 'sk_frame_1', enabled: '1', auto_start: '1', quality_preset: 'auto',
            shape: 'square', shape_fit: 'crop', crop_x: '20', crop_y: '80' } });
        assert.strictEqual(saved.status, 303, saved.text);
        const [dest] = await api.rt.store.outputs.destinations(def.id);
        assert.deepStrictEqual(dest.shape, { kind: 'square', fit: 'crop', x: 0.2, y: 0.8 }, 'the frame\'s place up and down is the shape\'s y');
        const edit = await request(api.base, 'GET', `/destinations/${dest.id}`, { cookie });
        assert.match(edit.text, /name="crop_x" value="20"><input type="hidden" name="crop_y" value="80">/, 'the edit page puts the frame where it was saved');
        assert.match(edit.text, new RegExp(`<img src="${STILL}"`), 'on the stream\'s newest still');
        for (const y of ['abc', '101', '-1']) {
            await request(api.base, 'POST', `/destinations/${dest.id}`, { cookie, form: {
                _csrf: csrfFor(user), platform: 'custom', from_platform: 'custom', from_server: 'rtmp://push.example.com/live', from_channel: '', name: 'TikTok',
                server_url: 'rtmp://push.example.com/live', enabled: '1', auto_start: '1', quality_preset: 'auto', shape: 'square', shape_fit: 'crop', crop_x: '20', crop_y: y } });
            assert.strictEqual((await api.rt.store.outputs.destinations(def.id))[0].shape.y, 0.8, `crop_y ${y}: y stays`);
        }

        await api.rt.store.outputs.ensureAutoOutputs();
        await api.rt.db.prepare("UPDATE outputs SET state = 'error', last_error = ? WHERE session_id = ?").run(roomFullWords(2), session.id);
        const full = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.ok(full.text.includes(roomFullWords(2)), 'the place says so in words');
        assert.match(full.text, /<a class="ore-own-offer" href="https:\/\/openvibe\.link\/" rel="noopener">Send it from your own machine<\/a>/);
        await api.rt.db.prepare("UPDATE outputs SET last_error = 'Twitch closed the connection' WHERE session_id = ?").run(session.id);
        assert.ok(!/ore-own-offer/.test((await request(api.base, 'GET', `/streams/${def.id}`, { cookie })).text), 'only a full room offers it');

        await api.rt.db.prepare("UPDATE stream_definitions SET run_where = 'own' WHERE id = ?").run(def.id);
        const own = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.match(own.text, /id="dest-shape-cost">Free\. Your own machine makes this shape with OpenVibe\.Link; there it has no limit but your machine\.<\/p>/);
    } finally { await api.close(); }
});

t('no still yet, or an address that is not http(s): words instead of a picture; switch off: the slider of before', async () => {
    const api = await bootApi({ env: { OPENRE_SHAPES: 'on', OPENRE_SHAPES_ROOM: '3' } });
    try {
        const cookie = `ov_token=${userToken({ subjectId: OWNER })}`;
        const { def } = await liveStream(api, { thumb: 'javascript:alert(1)' });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.match(page.text, /<div class="ore-frame-still"><span class="muted">Your picture shows here once you have been live\.<\/span>/);
        assert.ok(!/javascript:alert/.test(page.text));
        assert.match(page.text, /up to 3 shapes at once/);
    } finally { await api.close(); }
    const off = await bootApi();
    try {
        const { def } = await liveStream(off);
        const page = await request(off.base, 'GET', `/streams/${def.id}`, { cookie: `ov_token=${userToken({ subjectId: OWNER })}` });
        assert.match(page.text, /type="range" id="dest-crop" name="crop_x"/);
        assert.ok(!/class="ore-crop ore-frame|id="dest-shape-cost"|name="crop_y"/.test(page.text), 'nothing new without the switch');
    } finally { await off.close(); }
});

t.run();
