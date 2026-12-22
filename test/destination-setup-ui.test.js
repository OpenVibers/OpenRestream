'use strict';
// Destination setup on the stream page (plan new 66, scoped destination setup across Live and OpenRestream): the
// platform as tiles, only the key for a platform with one usual server (the same one Live fills in), the channel for
// viewer counts, quality and SRT folded into Advanced, and what a platform keeps for itself said plainly.
const assert = require('assert');
const { bootApi, request, userToken, suite, OWNER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');

const t = suite('destination-setup-ui');
const token = userToken({ subjectId: OWNER });
const cookie = `ov_token=${token}`;
const csrf = csrfFor(token);

t('the add form: platform tiles, key first, server optional, channel, Advanced folded, platform settings named', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.strictEqual(page.status, 200);
        const add = page.text.slice(page.text.indexOf(`action="/streams/${def.id}/destinations"`));
        const form = add.slice(0, add.indexOf('</form>'));
        for (const id of ['twitch', 'youtube', 'kick', 'custom']) assert.match(form, new RegExp(`<input type="radio" name="platform" value="${id}"`), id);
        assert.match(form, /value="twitch" checked/, 'Twitch is chosen until another tile is');
        assert.match(form, /Your own server/);
        assert.ok(!/<select name="platform"/.test(form), 'no platform drop-down');
        assert.ok(!/name="server_url"[^>]*required/.test(form), 'the server may be left empty');
        assert.match(form, /rtmps:\/\/live\.twitch\.tv\/app/);
        assert.match(form, /rtmp:\/\/a\.rtmp\.youtube\.com\/live2/);
        assert.match(form, /name="channel_ref"/);
        assert.match(form, /<details class="ovk-fold"><summary><span>Advanced[\s\S]*name="quality_preset"[\s\S]*name="srt_latency_ms"[\s\S]*name="srt_passphrase"[\s\S]*<\/details>/, 'quality and SRT fold away');
        assert.ok(form.indexOf('name="stream_key"') < form.indexOf('name="server_url"'), 'the key comes before the server');
        assert.match(form, /Recording and visibility on Twitch, YouTube and Kick follow your settings there/);
    } finally { await api.close(); }
});

t('an empty server takes the platform\'s usual one; Kick and custom still need theirs; channel stored where it applies', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const post = (form) => request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { enabled: '1', auto_start: '1', quality_preset: 'auto', _csrf: csrf, ...form } });
        assert.strictEqual((await post({ platform: 'twitch', name: 'T', server_url: '', stream_key: 'live_setup_1111', channel_ref: 'SomeOne' })).status, 303);
        assert.strictEqual((await post({ platform: 'youtube', server_url: '  ', stream_key: 'yt-setup-2222', channel_ref: '' })).status, 303);
        const kick = await post({ platform: 'kick', server_url: '', stream_key: 'sk_setup_3333' });
        assert.strictEqual(kick.status, 400, 'Kick has no shared server: it must be pasted');
        assert.match(kick.text, /Server URL is required/);
        assert.strictEqual((await post({ platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'c_setup_4444', channel_ref: 'ignored' })).status, 303);

        const list = await api.rt.store.outputs.destinations(def.id);
        const by = Object.fromEntries(list.map((d) => [d.platform, d]));
        assert.strictEqual(list.length, 3);
        assert.strictEqual(by.twitch.server_url, 'rtmps://live.twitch.tv/app');
        assert.strictEqual(by.twitch.channel_ref, 'someone');
        assert.strictEqual(by.twitch.stream_key_hint, '****1111');
        assert.strictEqual(by.youtube.server_url, 'rtmp://a.rtmp.youtube.com/live2');
        assert.strictEqual(by.youtube.channel_ref, null);
        assert.strictEqual(by.custom.server_url, 'rtmp://ingest.example.com/app');
        assert.strictEqual(by.custom.channel_ref, null, 'a channel typed for your own server is not stored');

        // Editing: the form reads the destination back (channel, Advanced open when SRT is set), and a cleared server
        // on a Twitch destination returns to Twitch's usual one rather than failing.
        await api.rt.store.outputs.updateDestination(by.custom.id, { srt_latency_ms: 300 });
        const editCustom = await request(api.base, 'GET', `/destinations/${by.custom.id}`, { cookie });
        assert.match(editCustom.text, /<details class="ovk-fold" open><summary><span>Advanced/);
        assert.match(editCustom.text, /value="custom" checked/);
        const editTwitch = await request(api.base, 'GET', `/destinations/${by.twitch.id}`, { cookie });
        assert.match(editTwitch.text, /name="channel_ref" maxlength="64" value="someone"/);
        assert.match(editTwitch.text, /<details class="ovk-fold"><summary>/, 'Advanced stays closed with nothing in it');
        const saved = await request(api.base, 'POST', `/destinations/${by.twitch.id}`, { cookie, form: { platform: 'twitch', server_url: '', stream_key: '', channel_ref: 'other_name', quality_preset: 'auto', enabled: '1', auto_start: '1', _csrf: csrf } });
        assert.strictEqual(saved.status, 303);
        const after = await api.rt.store.outputs.getDestination(by.twitch.id);
        assert.strictEqual(after.server_url, 'rtmps://live.twitch.tv/app');
        assert.strictEqual(after.channel_ref, 'other_name');
        assert.strictEqual(after.stream_key_hint, '****1111', 'an empty key keeps the stored one');
    } finally { await api.close(); }
});

t.run();
