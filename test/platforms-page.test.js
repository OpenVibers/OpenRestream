'use strict';
// "Everywhere you can stream" (restream-0101 step A.3, server/ui/places.js): /platforms names the count the catalogue
// gives (catalogue.placeCount(), never a number by hand) and lists every place, the 18+ ones in a closed fold; ?q=
// searches other spellings without script; /platforms/<id> says where the key is, the servers and the limits, with
// HowTo and BreadcrumbList data; the sitemap lists the list and every place that is not 18+; a twin answers Markdown.
const assert = require('assert');
const seo = require('openvibe-shared/seo');
const catalogue = require('../server/catalogue');
const { bootApi, request, suite } = require('./helpers');

const t = suite('platforms-page');
const html = { Accept: 'text/html' };
const ld = (text) => [...text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

t('/platforms counts every place from the catalogue, lists each one, and keeps 18+ closed', async () => {
    const api = await bootApi({ env: { BASE_URL: 'https://openre.stream' } });
    try {
        const n = catalogue.placeCount();
        const r = await request(api.base, 'GET', '/platforms', { headers: html });
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<h1>Everywhere you can stream<\/h1>/);
        assert.match(r.text, new RegExp(`<title>Everywhere you can stream: ${n} places · `));
        assert.ok(r.text.includes(`${n} places take your stream from here`), 'the count is the catalogue\'s');
        assert.match(r.text, /<meta name="robots" content="index,follow"/);
        const links = [...r.text.matchAll(/<li data-find="[^"]*"><a href="\/platforms\/([a-z0-9-]+)">/g)].map((m) => m[1]);
        assert.strictEqual(links.length, n, 'one link a place');
        assert.strictEqual(new Set(links).size, n, 'each place once');
        assert.ok(!links.includes('custom'), 'the catch-all is not a place');
        const adult = /<details class="ore-group ore-adult" data-group>[\s\S]*?<\/details>/.exec(r.text)[0];
        assert.ok(adult.includes('href="/platforms/chaturbate"'), '18+ places are in their fold');
        assert.doesNotMatch(adult, /<details[^>]* open/, 'and it is closed');
        const list = ld(r.text).find((x) => x['@type'] === 'ItemList');
        assert.strictEqual(list.numberOfItems, n - catalogue.CATALOGUE.filter((p) => p.adult).length, 'the list data names every place but 18+');
        assert.ok(list.itemListElement.some((x) => x.url === 'https://openre.stream/platforms/twitch'));
        assert.ok(ld(r.text).some((x) => x['@type'] === 'BreadcrumbList'));

        const found = await request(api.base, 'GET', '/platforms?q=goodgame.ru', { headers: html });
        assert.strictEqual(found.status, 200);
        assert.deepStrictEqual([...found.text.matchAll(/<a href="\/platforms\/([a-z0-9-]+)">/g)].map((m) => m[1]), ['goodgame'], 'another spelling, without script');
        assert.match(found.text, /1 place found/);
        assert.match(found.text, /<meta name="robots" content="noindex,follow"/, 'a search is not a page to index');
        const adultSearch = await request(api.base, 'GET', '/platforms?q=chaturbate', { headers: html });
        assert.doesNotMatch(adultSearch.text, /href="\/platforms\/chaturbate"/, 'a search keeps 18+ out');
        assert.match(adultSearch.text, /No place by that name/);

        const home = await request(api.base, 'GET', '/', { headers: html });
        assert.ok(home.text.includes(`href="/platforms"`) && home.text.includes(`All ${n} places`), 'the front page opens the list with the same count');
    } finally { await api.close(); }
});

t('/platforms/<id> says where the key is, its servers and limits, as a HowTo', async () => {
    const api = await bootApi({ env: { BASE_URL: 'https://openre.stream' } });
    try {
        const castr = catalogue.entry('castr');
        const r = await request(api.base, 'GET', '/platforms/castr', { headers: html });
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<h1>Stream to Castr<\/h1>/);
        assert.ok(r.text.includes(`<a href="${castr.key_page}" rel="noopener">`), 'the key page is a link');
        assert.ok(r.text.includes('<a href="/destinations">Destinations</a>'));
        for (const s of castr.servers) assert.ok(r.text.includes(`<code>${s.url}</code>`), s.url);
        assert.match(r.text, /Chicago, US, chosen for you/, 'the nearest server is named');
        assert.ok(r.text.includes(`href="${castr.docs}"`), 'its own documents');
        assert.ok(r.text.includes(`<time datetime="${castr.checked}">`), 'the day it was checked');
        const how = ld(r.text).find((x) => x['@type'] === 'HowTo');
        assert.strictEqual(how.name, 'How to stream to Castr');
        assert.strictEqual(how.step.length, 4);
        const crumbs = ld(r.text).find((x) => x['@type'] === 'BreadcrumbList');
        assert.deepStrictEqual(crumbs.itemListElement.map((x) => x.item), ['https://openre.stream/', 'https://openre.stream/platforms', 'https://openre.stream/platforms/castr']);

        const kick = await request(api.base, 'GET', '/platforms/kick', { headers: html });
        assert.match(kick.text, /Copy the server address from the same page as your key/, 'a place with no shared server says where it is');
        const adult = await request(api.base, 'GET', '/platforms/chaturbate', { headers: html });
        assert.strictEqual(adult.status, 200);
        assert.match(adult.text, /<meta name="robots" content="noindex,follow"/, '18+ pages are not indexed');
        assert.match(adult.text, /for adults only \(18\+\)/);
        for (const p of ['/platforms/custom', '/platforms/no-such-place']) assert.strictEqual((await request(api.base, 'GET', p, { headers: html })).status, 404, p);
    } finally { await api.close(); }
});

t('the sitemap lists the list and every place not 18+; the list has a Markdown twin', async () => {
    const api = await bootApi({ env: { BASE_URL: 'https://openre.stream' } });
    try {
        const r = await request(api.base, 'GET', '/sitemap.xml');
        const locs = [...r.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
        const abs = (p) => seo.absolute(p, api.config.baseUrl);
        assert.ok(locs.includes(abs('/platforms')));
        for (const p of catalogue.CATALOGUE.filter((x) => x.id !== 'custom')) assert.strictEqual(locs.includes(abs(`/platforms/${p.id}`)), !p.adult, p.id);
        const md = await request(api.base, 'GET', '/platforms.md', { headers: html });
        assert.strictEqual(md.status, 200);
        assert.match(md.headers.get('content-type'), /^text\/markdown/);
        assert.match(md.text, /# Everywhere you can stream/);
    } finally { await api.close(); }
});
