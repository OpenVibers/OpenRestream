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
        assert.match(editTwitch.text, /name="channel_ref" maxlength="1000" value="someone"/);
        assert.match(editTwitch.text, /<details class="ovk-fold"><summary>/, 'Advanced stays closed with nothing in it');
        const saved = await request(api.base, 'POST', `/destinations/${by.twitch.id}`, { cookie, form: { platform: 'twitch', server_url: '', stream_key: '', channel_ref: 'other_name', quality_preset: 'auto', enabled: '1', auto_start: '1', _csrf: csrf } });
        assert.strictEqual(saved.status, 303);
        const after = await api.rt.store.outputs.getDestination(by.twitch.id);
        assert.strictEqual(after.server_url, 'rtmps://live.twitch.tv/app');
        assert.strictEqual(after.channel_ref, 'other_name');
        assert.strictEqual(after.stream_key_hint, '****1111', 'an empty key keeps the stored one');
    } finally { await api.close(); }
});

// Review of a71e5175 (1): the form's defaults (Twitch, enabled, no key) must not save a destination that is on but can
// never start. Without a key it is refused unless enabled is unticked, which keeps it as an explicit draft.
t('a blank form is refused; without a key a destination is only saved as a draft, and enabling it needs the key', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const blank = { platform: 'twitch', name: '', stream_key: '', server_url: '', channel_ref: '', quality_preset: 'auto', srt_latency_ms: '', srt_passphrase: '', _csrf: csrf };
        const refused = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { ...blank, enabled: '1', auto_start: '1' } });
        assert.strictEqual(refused.status, 400, 'the untouched form does not save');
        assert.match(refused.text, /Paste the stream key to save an enabled destination, or untick enabled to keep it as a draft/);
        const spaces = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { ...blank, stream_key: '   ', enabled: '1' } });
        assert.strictEqual(spaces.status, 400, 'a key of spaces is no key');
        assert.strictEqual((await api.rt.store.outputs.destinations(def.id)).length, 0);

        const draft = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { ...blank, auto_start: '1' } });
        assert.strictEqual(draft.status, 303, 'enabled unticked: saved as a draft');
        const [saved] = await api.rt.store.outputs.destinations(def.id);
        assert.strictEqual(saved.enabled, false);
        assert.strictEqual(saved.has_stream_key, false);

        const edit = (form) => request(api.base, 'POST', `/destinations/${saved.id}`, { cookie, form: { ...blank, ...form } });
        assert.strictEqual((await edit({ enabled: '1' })).status, 400, 'a draft without a key cannot be switched on');
        assert.strictEqual((await api.rt.store.outputs.getDestination(saved.id)).enabled, false);
        assert.strictEqual((await edit({ enabled: '1', stream_key: 'live_draft_5555' })).status, 303);
        const on = await api.rt.store.outputs.getDestination(saved.id);
        assert.strictEqual(on.enabled, true);
        assert.strictEqual(on.stream_key_hint, '****5555');
        assert.strictEqual((await edit({ enabled: '1' })).status, 303, 'once stored, an empty key keeps it');
        assert.strictEqual((await api.rt.store.outputs.getDestination(saved.id)).stream_key_hint, '****5555');
        // Review of 7122c783 (1): a key of only spaces on edit is no key either, so it keeps the stored one too
        // instead of erasing it and leaving an enabled destination that can never start.
        assert.strictEqual((await edit({ enabled: '1', stream_key: '   ' })).status, 303, 'spaces on edit keep the stored key');
        const kept = await api.rt.store.outputs.getDestination(saved.id);
        assert.strictEqual(kept.has_stream_key, true);
        assert.strictEqual(kept.stream_key_hint, '****5555');
        assert.strictEqual(kept.enabled, true);
        assert.strictEqual((await edit({ stream_key: '\t ' })).status, 303, 'and when the edit unticks enabled');
        const draftKept = await api.rt.store.outputs.getDestination(saved.id);
        assert.strictEqual(draftKept.enabled, false);
        assert.strictEqual(draftKept.stream_key_hint, '****5555');
    } finally { await api.close(); }
});

// Review of a71e5175 (2): switching an existing destination's platform does not carry the old platform's server and
// channel over; edits made in the same save, and every value on the same platform, are kept.
t('switching platform resets the old server and channel; same-platform edits and overrides stay', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const make = () => api.rt.store.outputs.createDestination(def.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_switch_6666', channel_ref: 'someone' });
        // The edit form posts back what it shows: the stored server and channel, unless the owner changed them.
        const post = (id, form) => request(api.base, 'POST', `/destinations/${id}`, { cookie, form: { name: '', stream_key: '', quality_preset: 'auto', enabled: '1', auto_start: '1', srt_latency_ms: '', _csrf: csrf, ...form } });

        const a = await make();
        const page = await request(api.base, 'GET', `/destinations/${a.id}`, { cookie });
        assert.match(page.text, /name="server_url" maxlength="2048" value="rtmps:\/\/live\.twitch\.tv\/app"/);
        assert.strictEqual((await post(a.id, { platform: 'youtube', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'someone' })).status, 303);
        const yt = await api.rt.store.outputs.getDestination(a.id);
        assert.strictEqual(yt.platform, 'youtube');
        assert.strictEqual(yt.server_url, 'rtmp://a.rtmp.youtube.com/live2', 'Twitch\'s server is not kept for YouTube');
        assert.strictEqual(yt.channel_ref, null, 'the Twitch login is not kept as a YouTube channel');
        assert.strictEqual(yt.stream_key_hint, '****6666');

        // Twitch → Kick: Kick has no usual server, so the owner is asked for it instead of keeping Twitch's.
        const b = await make();
        const kick = await post(b.id, { platform: 'kick', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'someone' });
        assert.strictEqual(kick.status, 400);
        assert.match(kick.text, /Server URL is required/);
        assert.strictEqual((await api.rt.store.outputs.getDestination(b.id)).platform, 'twitch', 'nothing changed');
        // Values typed for the new platform in the same save are kept.
        assert.strictEqual((await post(b.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net', channel_ref: 'kickname' })).status, 303);
        const k = await api.rt.store.outputs.getDestination(b.id);
        assert.strictEqual(k.server_url, 'rtmps://fa723fc1b171.global-contribute.live-video.net');
        assert.strictEqual(k.channel_ref, 'kickname');

        // Same platform: a server override and a channel edit are saved as posted, and kept on the next save.
        const c = await make();
        assert.strictEqual((await post(c.id, { platform: 'twitch', server_url: 'rtmps://fra.contribute.live-video.net/app', channel_ref: 'other_name' })).status, 303);
        assert.strictEqual((await post(c.id, { platform: 'twitch', server_url: 'rtmps://fra.contribute.live-video.net/app', channel_ref: 'other_name' })).status, 303);
        const tw = await api.rt.store.outputs.getDestination(c.id);
        assert.strictEqual(tw.server_url, 'rtmps://fra.contribute.live-video.net/app');
        assert.strictEqual(tw.channel_ref, 'other_name');

        // The store (and so the API): a platform change that names no channel clears the old one.
        const d = await make();
        const moved = await api.rt.store.outputs.updateDestination(d.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net' });
        assert.strictEqual(moved.channel_ref, null);
        const same = await make();
        assert.strictEqual((await api.rt.store.outputs.updateDestination(same.id, { platform: 'twitch', name: 'N' })).channel_ref, 'someone', 'the same platform keeps it');
    } finally { await api.close(); }
});

// Switching to Kick or to your own server with the right server already stored: the form posts that server back
// unchanged, and a reset of it would refuse the save every time, even with the URL typed again. Kept; the old
// platform's server is still dropped where it cannot be the new one's.
t('switching to Kick or your own server keeps a server that can be theirs', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const KICK = 'rtmps://fa723fc1b171.global-contribute.live-video.net/app';
        const out = api.rt.store.outputs;
        const post = (id, form) => request(api.base, 'POST', `/destinations/${id}`, { cookie, form: { name: '', stream_key: '', channel_ref: '', quality_preset: 'auto', enabled: '1', auto_start: '1', srt_latency_ms: '', _csrf: csrf, ...form } });

        // A Kick destination set up as a custom server becomes Kick, its URL and key kept.
        const a = await out.createDestination(def.id, { platform: 'custom', server_url: KICK, stream_key: 'sk_keep_1111' });
        assert.strictEqual((await post(a.id, { platform: 'kick', server_url: KICK, channel_ref: 'kickname' })).status, 303);
        const k = await out.getDestination(a.id);
        assert.strictEqual(k.platform, 'kick');
        assert.strictEqual(k.server_url, KICK);
        assert.strictEqual(k.channel_ref, 'kickname');
        assert.strictEqual(k.stream_key_hint, '****1111');

        // Kick to your own server: any URL is right for your own server, so Kick's stays; its channel does not.
        assert.strictEqual((await post(a.id, { platform: 'custom', server_url: KICK, channel_ref: 'kickname' })).status, 303);
        const c = await out.getDestination(a.id);
        assert.strictEqual(c.platform, 'custom');
        assert.strictEqual(c.server_url, KICK);
        assert.strictEqual(c.channel_ref, null);

        // Your own server to Twitch with a Twitch regional ingest: kept, not swapped for the usual one.
        const b = await out.createDestination(def.id, { platform: 'custom', server_url: 'rtmps://fra.contribute.live-video.net/app', stream_key: 'sk_keep_2222' });
        assert.strictEqual((await post(b.id, { platform: 'twitch', server_url: 'rtmps://fra.contribute.live-video.net/app' })).status, 303);
        assert.strictEqual((await out.getDestination(b.id)).server_url, 'rtmps://fra.contribute.live-video.net/app');

        // Still dropped: another platform's usual server, even when it was stored for your own server.
        const d = await out.createDestination(def.id, { platform: 'custom', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'sk_keep_3333' });
        const refused = await post(d.id, { platform: 'kick', server_url: 'rtmps://live.twitch.tv/app' });
        assert.strictEqual(refused.status, 400);
        assert.match(refused.text, /Server URL is required/);
        assert.strictEqual((await out.getDestination(d.id)).platform, 'custom', 'nothing changed');
    } finally { await api.close(); }
});

// A platform switch sent twice (a double click, a retry after the reply was lost): the second save must give the row
// the first one gave, not read the first save's result as the owner's choice and store the old platform's server
// (a YouTube key sent to Twitch's ingest) or its channel (a Twitch login counted as someone's Kick channel).
t('a platform switch sent again gives the same row', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const out = api.rt.store.outputs;
        // The edit page's own form, as the browser posts it: every field it shows, hidden ones included.
        const shownForm = async (id) => {
            const html = (await request(api.base, 'GET', `/destinations/${id}`, { cookie })).text;
            const f = html.slice(html.indexOf(`action="/destinations/${id}"`));
            const form = {};
            for (const m of f.slice(0, f.indexOf('</form>')).matchAll(/<input type="(?:text|number|hidden)"[^>]*\bname="([^"]+)"[^>]*\bvalue="([^"]*)"/g)) form[m[1]] = m[2].replace(/&amp;/g, '&');
            return form;
        };
        const send = (id, form) => request(api.base, 'POST', `/destinations/${id}`, { cookie, form: { stream_key: '', quality_preset: 'auto', enabled: '1', auto_start: '1', _csrf: csrf, ...form } });

        const a = await out.createDestination(def.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_twice_1111' });
        const toYoutube = { ...(await shownForm(a.id)), platform: 'youtube', stream_key: 'yt-twice-2222' };
        assert.strictEqual(toYoutube.server_url, 'rtmps://live.twitch.tv/app');
        assert.strictEqual((await send(a.id, toYoutube)).status, 303);
        assert.strictEqual((await out.getDestination(a.id)).server_url, 'rtmp://a.rtmp.youtube.com/live2');
        assert.strictEqual((await send(a.id, toYoutube)).status, 303, 'sent again');
        const yt = await out.getDestination(a.id);
        assert.strictEqual(yt.platform, 'youtube');
        assert.strictEqual(yt.server_url, 'rtmp://a.rtmp.youtube.com/live2', 'Twitch\'s server does not come back on the resend');
        assert.strictEqual(toYoutube.from_platform, 'twitch', 'the edit form says what it showed');

        const b = await out.createDestination(def.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_twice_3333', channel_ref: 'someone' });
        const toKick = { ...(await shownForm(b.id)), platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app' };
        assert.strictEqual(toKick.channel_ref, 'someone');
        assert.strictEqual((await send(b.id, toKick)).status, 303);
        assert.strictEqual((await send(b.id, toKick)).status, 303, 'sent again');
        const k = await out.getDestination(b.id);
        assert.strictEqual(k.platform, 'kick');
        assert.strictEqual(k.channel_ref, null, 'the Twitch login is not stored as a Kick channel on the resend');

        // Then a save on the new platform's own page keeps what that page shows.
        assert.strictEqual((await send(b.id, { ...(await shownForm(b.id)), platform: 'kick', channel_ref: 'kickname' })).status, 303);
        assert.strictEqual((await out.getDestination(b.id)).channel_ref, 'kickname');
    } finally { await api.close(); }
});

// Your own server kept on a switch only when the new platform takes its transport (server/platforms.js): an SRT relay
// switched to Twitch, or a plain RTMP server switched to Kick, would send the platform's key where it cannot go.
t('switching your own server to a platform drops a server on a transport that platform does not take', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const out = api.rt.store.outputs;
        const post = (id, form) => request(api.base, 'POST', `/destinations/${id}`, { cookie, form: { name: '', stream_key: '', channel_ref: '', quality_preset: 'auto', enabled: '1', auto_start: '1', srt_latency_ms: '', _csrf: csrf, ...form } });

        const s = await out.createDestination(def.id, { platform: 'custom', server_url: 'srt://relay.example.com:9000', stream_key: 'sk_srt_1111', srt_latency_ms: 300 });
        assert.strictEqual((await post(s.id, { platform: 'twitch', server_url: 'srt://relay.example.com:9000' })).status, 303);
        const tw = await out.getDestination(s.id);
        assert.strictEqual(tw.platform, 'twitch');
        assert.strictEqual(tw.server_url, 'rtmps://live.twitch.tv/app', 'Twitch takes no SRT: its usual server');

        const r = await out.createDestination(def.id, { platform: 'custom', server_url: 'rtmp://ingest.example.com/app', stream_key: 'sk_rtmp_2222' });
        const refused = await post(r.id, { platform: 'kick', server_url: 'rtmp://ingest.example.com/app' });
        assert.strictEqual(refused.status, 400, 'Kick takes only RTMPS: its URL is asked for');
        assert.match(refused.text, /Server URL is required/);
        assert.strictEqual((await out.getDestination(r.id)).platform, 'custom', 'nothing changed');

        // Your own server on a transport the platform takes is still kept (a Twitch regional ingest over RTMP).
        const ok = await out.createDestination(def.id, { platform: 'custom', server_url: 'rtmp://fra.contribute.live-video.net/app', stream_key: 'sk_rtmp_3333' });
        assert.strictEqual((await post(ok.id, { platform: 'twitch', server_url: 'rtmp://fra.contribute.live-video.net/app' })).status, 303);
        assert.strictEqual((await out.getDestination(ok.id)).server_url, 'rtmp://fra.contribute.live-video.net/app');
    } finally { await api.close(); }
});

// Rumble was saved as custom before it had a platform of its own (0027), and the catalogue lists no Rumble server to know
// such a destination by: it is asked to pick Rumble again, keeps its server when it does, and can then take the Live
// Stream API address, which the form can also remove again.
t('an old custom Rumble is asked to pick Rumble again; the saved Live Stream API address can be removed on the form', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const old = await api.rt.store.outputs.createDestination(def.id, { platform: 'custom', name: 'Rumble', server_url: 'rtmp://rtmp.rumble.com/live', stream_key: 'rumble_old_5555' });
        const other = await api.rt.store.outputs.createDestination(def.id, { platform: 'custom', name: 'Mine', server_url: 'rtmp://ingest.example.com/app', stream_key: 'c_other_6666' });
        const ASK = /Is this Rumble\?<\/strong> It was saved before Rumble had its own place here\. Pick Rumble below and save/;
        assert.match((await request(api.base, 'GET', `/destinations/${old.id}`, { cookie })).text, ASK);
        assert.doesNotMatch((await request(api.base, 'GET', `/destinations/${other.id}`, { cookie })).text, ASK, 'your own server is not asked');
        const dotted = await api.rt.store.outputs.createDestination(def.id, { platform: 'custom', name: 'Live', server_url: 'rtmp://live.rumble.com./app', stream_key: 'c_dot_7777' });
        assert.match((await request(api.base, 'GET', `/destinations/${dotted.id}`, { cookie })).text, ASK, 'a Rumble server written with the root\'s dot at the end is Rumble too');
        await api.rt.store.outputs.deleteDestination(dotted.id);
        const stream = (await request(api.base, 'GET', `/streams/${def.id}`, { cookie })).text;
        assert.strictEqual(stream.split('Saved before Rumble had its own place here: edit it and pick Rumble').length - 1, 1, 'the stream page says it once, on that row');

        const post = (form) => request(api.base, 'POST', `/destinations/${old.id}`, { cookie, form: { name: 'Rumble', stream_key: '', quality_preset: 'auto', enabled: '1', auto_start: '1', srt_latency_ms: '', _csrf: csrf, ...form } });
        const shown = { from_platform: 'custom', from_server: 'rtmp://rtmp.rumble.com/live', from_channel: '', server_url: 'rtmp://rtmp.rumble.com/live', channel_ref: '' };
        assert.strictEqual((await post({ ...shown, platform: 'rumble' })).status, 303);
        const moved = await api.rt.store.outputs.getDestination(old.id);
        assert.deepStrictEqual([moved.platform, moved.server_url, moved.stream_key_hint, moved.has_chat_url], ['rumble', 'rtmp://rtmp.rumble.com/live', '****5555', false]);
        const page = (await request(api.base, 'GET', `/destinations/${old.id}`, { cookie })).text;
        assert.doesNotMatch(page, ASK, 'asked no more');
        assert.doesNotMatch(page, /name="chat_url_remove"/, 'nothing saved, nothing to remove');

        const again = { from_platform: 'rumble', from_server: 'rtmp://rtmp.rumble.com/live', from_channel: '', server_url: 'rtmp://rtmp.rumble.com/live', channel_ref: '', platform: 'rumble' };
        const SECRET = 'https://rumble.com/-livestream-api/get-data?key=form_secret_key';
        assert.strictEqual((await post({ ...again, chat_url: SECRET })).status, 303);
        assert.strictEqual((await api.rt.store.outputs.getDestination(old.id)).has_chat_url, true);
        const saved = (await request(api.base, 'GET', `/destinations/${old.id}`, { cookie })).text;
        assert.match(saved, /<label class="ore-option"><input type="checkbox" name="chat_url_remove" value="1"><span><strong>Remove the saved address<\/strong>/);
        assert.ok(!saved.includes('form_secret_key'), 'the address is never shown');
        assert.strictEqual((await post({ ...again, chat_url: '' })).status, 303);
        assert.strictEqual((await api.rt.store.outputs.getDestination(old.id)).has_chat_url, true, 'empty keeps it');
        assert.strictEqual((await post({ ...again, chat_url: SECRET, chat_url_remove: '1' })).status, 303);
        assert.strictEqual(await api.rt.store.outputs.chatUrlOf(old.id), SECRET, 'a new address pasted in the same save wins');
        assert.strictEqual((await post({ ...again, chat_url: '', chat_url_remove: '1' })).status, 303);
        assert.strictEqual((await api.rt.store.outputs.getDestination(old.id)).has_chat_url, false, 'removed');
        assert.strictEqual(await api.rt.store.outputs.chatUrlOf(old.id), null);
    } finally { await api.close(); }
});

// Review of a71e5175 (3): every field in the destination form has a label tied to it.
t('every destination field has an associated label', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const dest = await api.rt.store.outputs.createDestination(def.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_label_7777' });
        const stream = (await request(api.base, 'GET', `/streams/${def.id}`, { cookie })).text;
        const add = stream.slice(stream.indexOf(`action="/streams/${def.id}/destinations"`));
        const edit = (await request(api.base, 'GET', `/destinations/${dest.id}`, { cookie })).text;
        for (const html of [add.slice(0, add.indexOf('</form>')), edit]) {
            assert.match(html, /<label for="dest-channel">Channel \(optional, for viewer counts and chat\)<\/label><input type="text" id="dest-channel" name="channel_ref"[^>]*aria-describedby="dest-channel-hint"/);
            assert.match(html, /<p class="muted" id="dest-channel-hint">/);
            for (const name of ['name', 'stream_key', 'server_url', 'channel_ref', 'chat_token', 'chat_url', 'quality_preset', 'srt_latency_ms', 'srt_passphrase']) {
                const id = (new RegExp(`<(?:input|select)[^>]*\\bid="([^"]+)"[^>]*\\bname="${name}"`).exec(html) || [])[1];
                assert.ok(id, `${name} has an id`);
                assert.strictEqual(html.split(`<label for="${id}">`).length - 1, 1, `${name} has one label`);
                assert.strictEqual(html.split(`id="${id}"`).length - 1, 1, `${id} is unique`);
            }
        }
    } finally { await api.close(); }
});

t.run();
