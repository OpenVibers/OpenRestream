'use strict';
// Every place you can stream to, in one list (restream-0101 step A): the catalogue in server/catalogue/ is complete, its
// addresses are public ones OpenRestream can send to, search finds other spellings, and the destination form offers it
// all while saved destinations keep working.
const assert = require('assert');
const net = require('net');
const { bootApi, request, userToken, suite, OWNER } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');
const catalogue = require('../server/catalogue');
const { validateDestinationUrl } = require('../server/destination-url');
const { PLATFORMS: STORE_PLATFORMS } = require('../server/store/outputs');
const { buildDestUrl } = require('../workers/restream/ffmpeg-args');

const t = suite('catalogue');
const token = userToken({ subjectId: OWNER });
const cookie = `ov_token=${token}`;
const csrf = csrfFor(token);
const AREAS = ['auto', 'na', 'sa', 'eu', 'me', 'af', 'as', 'oc'];
const https = (u) => { try { return new URL(u).protocol === 'https:'; } catch { return false; } };

t('every entry is complete', () => {
    const { CATALOGUE, GROUPS } = catalogue;
    assert.ok(CATALOGUE.length > 100, `${CATALOGUE.length} entries`);
    assert.deepStrictEqual(GROUPS.map((g) => g.group), ['global', 'americas', 'europe', 'middle-east', 'asia-pacific', 'services', 'own', 'adult']);
    const ids = new Set();
    for (const p of CATALOGUE) {
        const at = `${p.id}:`;
        assert.match(p.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${at} id`);
        assert.ok(!ids.has(p.id), `${at} id is unique`);
        ids.add(p.id);
        assert.ok(typeof p.name === 'string' && p.name.trim() === p.name && p.name, `${at} name`);
        assert.ok(Array.isArray(p.aka) && p.aka.every((a) => typeof a === 'string' && a.trim()), `${at} aka`);
        assert.ok(['connect', 'key', 'own'].includes(p.kind), `${at} kind`);
        assert.ok([1, 2, 3].includes(p.tier), `${at} tier`);
        // A place reached by its own sender (kind connect) waits for a setting until it is tried.
        assert.ok(p.protocols.length && p.protocols.every((x) => ['rtmp', 'rtmps', 'srt'].includes(x) || (p.kind === 'connect' && x === 'webrtc')), `${at} protocols we can send`);
        assert.strictEqual(p.kind === 'connect', typeof p.setting === 'string', `${at} a connect place names the setting it waits for`);
        // What OpenVibe may do there: every ability stated, true or false, and nothing else.
        assert.deepStrictEqual(Object.keys(p.can), [...catalogue.ABILITIES], `${at} can states every ability, in order`);
        assert.ok(Object.values(p.can).every((v) => typeof v === 'boolean'), `${at} can is true or false`);
        if (p.can.chat_write || p.can.log) assert.ok(p.can.chat_read, `${at} chat is read before it is sent or kept`);
        if (p.channel !== undefined) {
            assert.deepStrictEqual(Object.keys(p.channel).filter((k) => !['label', 'pattern', 'normalize', 'url'].includes(k)), [], `${at} channel fields`);
            assert.ok(p.channel.label && new RegExp(p.channel.pattern) && /^https:\/\/[^{}]+\{channel\}$/.test(p.channel.url), `${at} channel label, pattern and address`);
        }
        assert.ok(p.keeps === undefined || (Array.isArray(p.keeps) && p.keeps.every((k) => ['recording', 'visibility'].includes(k))), `${at} keeps`);
        assert.ok(https(p.key_page), `${at} key page is an https link`);
        assert.ok(https(p.docs), `${at} docs is an https link`);
        const l = p.limits;
        assert.deepStrictEqual(Object.keys(l).sort(), ['bitrate_kbps', 'codecs', 'fps', 'note', 'resolution', 'simulcast'], `${at} limits`);
        assert.ok(l.bitrate_kbps === null || (Number.isInteger(l.bitrate_kbps) && l.bitrate_kbps > 0), `${at} bitrate`);
        assert.ok(l.resolution === null || /^\d{3,4}x\d{3,4}$/.test(l.resolution), `${at} resolution`);
        assert.ok(l.fps === null || [24, 25, 30, 50, 60].includes(l.fps), `${at} fps`);
        assert.ok(l.codecs.length && l.codecs.every((c) => ['h264', 'hevc', 'av1', 'aac', 'opus'].includes(c)), `${at} codecs`);
        assert.ok(['allowed', 'forbidden', 'contract', 'unstated'].includes(l.simulcast), `${at} simulcast`);
        assert.strictEqual(typeof l.note, 'string', `${at} note`);
        if (l.simulcast === 'contract' || l.simulcast === 'forbidden') assert.match(catalogue.limitsText(p), /forbid|anywhere else/, `${at} says it`);
        if (p.reruns !== undefined) {
            assert.deepStrictEqual(Object.keys(p.reruns).sort(), ['note', 'rule'], `${at} reruns`);
            assert.ok(['allowed', 'forbidden', 'unstated'].includes(p.reruns.rule), `${at} reruns rule`);
            assert.ok(p.reruns.note.length > 20 && p.reruns.note.includes(p.name), `${at} reruns says why, naming the place`);
        }
        if (p.captions !== undefined) {
            assert.deepStrictEqual(Object.keys(p.captions).sort(), ['docs', 'note', 'ways'], `${at} captions`);
            assert.ok(p.captions.ways.every((w) => catalogue.CAPTION_WAYS.includes(w)), `${at} captions ways`);
            assert.ok(https(p.captions.docs) && p.captions.note.includes(p.name), `${at} captions say why, naming the place, with a link`);
        }
        assert.ok(p.shape === undefined || ['upright', 'square'].includes(p.shape), `${at} shape it likes`);
        assert.ok(p.languages.length && p.languages.every((x) => /^([a-z]{2}|any)$/.test(x)), `${at} languages`);
        assert.strictEqual(typeof p.adult, 'boolean', `${at} adult`);
        assert.strictEqual(p.adult, p.group === 'adult', `${at} an 18+ place is in the 18+ group, and only there`);
        assert.strictEqual(p.kind === 'own', p.group === 'own', `${at} your own server is its own group`);
        assert.match(p.checked, /^\d{4}-\d{2}-\d{2}$/, `${at} checked`);
        assert.ok(p.checked >= '2026-12-01' && new Date(p.checked) <= new Date(), `${at} checked on a real day`);
        if (!p.servers.length) assert.ok(p.kind === 'own' || p.limits.note, `${at} without a server says where the address is`);
    }
    for (const id of STORE_PLATFORMS) assert.ok(ids.has(id), `${id} (saved destinations) is in the catalogue`);
});

t('every address is a valid public one OpenRestream can send to', () => {
    let n = 0;
    for (const p of catalogue.CATALOGUE) {
        for (const s of p.servers) {
            const at = `${p.id} ${s.url}`;
            n++;
            assert.ok(s.region && typeof s.region === 'string', `${at} region`);
            assert.ok(AREAS.includes(s.area), `${at} area`);
            const v = validateDestinationUrl(s.url);
            assert.ok(v.ok, `${at}: ${v.error}`);
            assert.strictEqual(net.isIP(v.host), 0, `${at} is a name, not an address`);
            assert.ok(!/(^|\.)(example\.(com|net|org)|invalid|test|localhost)$/i.test(v.host), `${at} is a real domain`);
            assert.ok(p.protocols.includes(v.url.protocol.replace(':', '')), `${at} protocol is listed`);
            assert.ok(!v.url.search && !v.url.hash, `${at} has no query: the key is added after the path`);
            assert.ok(buildDestUrl({ platform: p.store_platform, server_url: s.url, stream_key: 'k' }), `${at} builds an output URL`);
        }
    }
    assert.ok(n > 250, `${n} addresses`);
    assert.strictEqual(validateDestinationUrl('rtmp://10.0.0.8/live').ok, false, 'a private range is refused by the same check');
});

t('search finds other spellings; the nearest server is chosen; a saved custom server finds its place', () => {
    const ids = (q) => catalogue.search(q).map((p) => p.id);
    assert.deepStrictEqual(ids('goodgame.ru'), ['goodgame']);
    assert.deepStrictEqual(ids('Twitter'), ['x']);
    assert.deepStrictEqual(ids('afreeca'), ['soop']);
    assert.deepStrictEqual(ids('斗鱼'), ['douyu']);
    assert.deepStrictEqual(ids('ニコ生'), ['niconico']);
    assert.ok(ids('').length === catalogue.CATALOGUE.length);
    assert.deepStrictEqual(catalogue.CATALOGUE.slice(0, 3).map((p) => p.id), ['twitch', 'youtube', 'facebook'], 'the most used first');
    assert.strictEqual(catalogue.nearestServer(catalogue.entry('twitch')).url, 'rtmps://live.twitch.tv/app', 'Twitch\'s own nearest-server name');
    assert.strictEqual(catalogue.nearestServer(catalogue.entry('youtube')).url, 'rtmp://a.rtmp.youtube.com/live2');
    assert.strictEqual(catalogue.nearestServer(catalogue.entry('castr'), 'oc').url, 'rtmp://au.castr.io/static', 'in this host\'s area');
    assert.strictEqual(catalogue.nearestServer(catalogue.entry('castr'), '').url, 'rtmp://cg.castr.io/static', 'else the first');
    assert.strictEqual(catalogue.nearestServer(catalogue.entry('kick')), null, 'Kick gives its server with the key');
    assert.strictEqual(catalogue.entryOfDestination({ platform: 'custom', server_url: 'rtmp://ny.castr.io/static' }).id, 'castr');
    assert.strictEqual(catalogue.entryOfDestination({ platform: 'custom', server_url: 'rtmps://live.twitch.tv/app' }), null, 'a custom one on Twitch\'s server stays custom');
    assert.strictEqual(catalogue.entryOfDestination({ platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2' }).id, 'youtube');
    assert.strictEqual(catalogue.placeCount(), catalogue.CATALOGUE.length - 1, 'counted from the data');
    // Reruns only where the catalogue says so; elsewhere off, with the reason.
    const reruns = (platform, server_url) => catalogue.rerunsOf({ platform, server_url });
    assert.strictEqual(reruns('youtube', 'rtmp://a.rtmp.youtube.com/live2').allowed, true);
    assert.deepStrictEqual([reruns('twitch', 'rtmps://live.twitch.tv/app').allowed, reruns('kick', '').allowed], [false, false]);
    assert.match(reruns('custom', 'rtmp://ny.castr.io/static').why, /^Castr's rules we read say nothing about reruns/);
    assert.match(reruns('custom', 'rtmp://stream.my-own-server.net/live').why, /does not know this server's rules/);
    // Captions only where the catalogue read how the place takes them; none elsewhere, with why.
    assert.deepStrictEqual(catalogue.captionsOf('youtube').ways, ['embedded', 'http']);
    assert.deepStrictEqual(catalogue.captionsOf({ platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app' }).ways, ['embedded']);
    assert.deepStrictEqual(catalogue.captionsOf('kick').ways, [], 'Kick makes its own');
    assert.match(catalogue.captionsOf('tiktok').why, /^We found no way TikTok takes captions/);
    assert.match(catalogue.captionsOf({ platform: 'custom', server_url: 'rtmp://stream.my-own-server.net/live' }).why, /does not know this server/);
});

t('one list decides what each place may do', () => {
    for (const id of ['twitch', 'kick', 'youtube']) assert.strictEqual(catalogue.can(id, 'chat_read'), true, `${id} chat is read`);
    assert.strictEqual(catalogue.can('no-such-place', 'video'), false, 'an unknown place may do nothing');
    assert.throws(() => catalogue.can('twitch', 'chat'), /unknown ability/, 'a misspelt ability is a mistake, not a no');
});

t('a session card names a place by the catalogue, and your own server as custom, never by its row id', () => {
    const cards = require('../server/ui/cards');
    const html = cards.session({ id: 'ses_1', state: 'live', created_at: 1 }, null, [], [
        { id: 'dst_01OWNSERVER', platform: 'custom', server_url: 'rtmp://my.own.example/live' },
        { id: 'dst_01CASTR', platform: 'custom', server_url: 'rtmp://ny.castr.io/static' },
    ]);
    assert.ok(!html.includes('dst_01'), 'no row id on the card');
    assert.ok(html.includes(cards.platform('custom')) && html.includes(cards.platform('castr')), 'both are named');
});

t('the picker offers every place, 18+ closed, and saves one as the store allows', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const page = await request(api.base, 'GET', `/streams/${def.id}`, { cookie });
        assert.strictEqual(page.status, 200);
        const add = page.text.slice(page.text.indexOf(`action="/streams/${def.id}/destinations"`));
        const form = add.slice(0, add.indexOf('</form>'));
        for (const p of catalogue.CATALOGUE) {
            const tile = new RegExp(`<input type="radio" name="platform" value="${p.id}"`);
            if (p.setting) assert.doesNotMatch(form, tile, `${p.id} waits for its setting`); else assert.match(form, tile, p.id);
        }
        assert.match(form, new RegExp(`Find a platform \\(${catalogue.placeCount()} places\\)`));
        assert.match(form, /<details class="ore-group ore-adult"><summary>18\+/, 'the 18+ group is closed');
        const adult = form.slice(form.indexOf('ore-group ore-adult'));
        assert.ok(adult.includes('value="chaturbate"') && !form.slice(0, form.indexOf('ore-group ore-adult')).includes('value="chaturbate"'), '18+ places only in their group');
        assert.match(form, /id="dest-key-where">Your key: <a href="https:\/\/dashboard\.twitch\.tv\/settings\/stream"/, 'where the key is, as a link');
        assert.match(form, /Simulcasting Guidelines/, 'what the chosen platform allows');
        assert.match(form, /data-servers="[^"]*rtmp:\/\/ny\.castr\.io\/static/, 'each platform\'s servers for the server choice');

        const post = (f) => request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { enabled: '1', auto_start: '1', quality_preset: 'auto', name: '', server_url: '', channel_ref: '', _csrf: csrf, ...f } });
        assert.strictEqual((await post({ platform: 'castr', stream_key: 'castr_key_1111' })).status, 303);
        assert.strictEqual((await post({ platform: 'picarto', server_url: 'rtmp://live.eu-west1.picarto.tv/golive', stream_key: 'pic_key_2222' })).status, 303);
        assert.strictEqual((await post({ platform: 'no-such-place', server_url: 'rtmp://ingest.example.com/app', stream_key: 'x_3333' })).status, 400, 'an unknown place is refused');
        const [castr, picarto] = await api.rt.store.outputs.destinations(def.id);
        assert.deepStrictEqual([castr.platform, castr.name, castr.server_url], ['custom', 'Castr', 'rtmp://cg.castr.io/static'], 'saved as custom with its nearest server and its name');
        assert.deepStrictEqual([picarto.platform, picarto.server_url], ['custom', 'rtmp://live.eu-west1.picarto.tv/golive'], 'a server chosen is kept');

        const edit = await request(api.base, 'GET', `/destinations/${castr.id}`, { cookie });
        assert.match(edit.text, /value="castr" checked/, 'the edit page shows the place it is');
        assert.match(edit.text, /<details class="ore-group" open><summary>Video services and networks/, 'its group is open');
        assert.match(edit.text, /name="from_platform" value="castr"/);
        // Switching Castr to Picarto: Castr's server is not carried over, Picarto's nearest is taken.
        const moved = await request(api.base, 'POST', `/destinations/${castr.id}`, { cookie, form: { platform: 'picarto', from_platform: 'castr', from_server: castr.server_url, from_channel: '', server_url: castr.server_url, name: 'Castr', stream_key: '', quality_preset: 'auto', enabled: '1', auto_start: '1', _csrf: csrf } });
        assert.strictEqual(moved.status, 303);
        const after = await api.rt.store.outputs.getDestination(castr.id);
        assert.deepStrictEqual([after.server_url, after.name], ['rtmp://live.us.picarto.tv/golive', 'Picarto'], 'the name given for Castr follows the switch');
        const list = await request(api.base, 'GET', '/destinations', { cookie });
        assert.match(list.text, /Picarto/, 'the list names the place');
    } finally { await api.close(); }
});

t('a form from before from_* keeps a Castr server on custom as it is, name and all', async () => {
    const api = await bootApi();
    try {
        const { definition: def } = await api.rt.store.definitions.create({ owner_subject: OWNER, protocols: ['rtmp'] });
        const made = await request(api.base, 'POST', `/streams/${def.id}/destinations`, { cookie, form: { platform: 'castr', stream_key: 'castr_key_1111', enabled: '1', auto_start: '1', quality_preset: 'auto', name: '', server_url: '', channel_ref: '', _csrf: csrf } });
        assert.strictEqual(made.status, 303);
        const [castr] = await api.rt.store.outputs.destinations(def.id);
        assert.deepStrictEqual([castr.platform, castr.name], ['custom', 'Castr']);
        // A tab from a release without the catalogue or from_*: it showed the "custom" tile and posts it back unchanged.
        const saved = await request(api.base, 'POST', `/destinations/${castr.id}`, { cookie, form: { platform: 'custom', server_url: castr.server_url, name: 'Castr', stream_key: '', quality_preset: 'auto', enabled: '1', auto_start: '1', _csrf: csrf } });
        assert.strictEqual(saved.status, 303);
        const after = await api.rt.store.outputs.getDestination(castr.id);
        assert.deepStrictEqual([after.platform, after.server_url, after.name], ['custom', castr.server_url, 'Castr'], 'no switch: the name stays');
    } finally { await api.close(); }
});

t.run();
