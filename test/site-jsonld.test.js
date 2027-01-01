'use strict';
// The public pages name the site once, as the page shows it: one WebSite in the JSON-LD, called OpenRe.Stream, and the
// footer's microdata gives the same #site the same name. OpenVibe.Host's browser check failed /updates on "jsonld":
// the page wrote none of its own, so openvibe-shared/seo filled in a WebSite named "OpenVibe.Restream" from the
// network directory, a name no page here shows, and the server footer called the same #site "OpenVibe".
const assert = require('assert');
const { jsonLdEntities, findText } = require('openvibe-shared/browser-harness');
const { bootApi, request, suite } = require('./helpers');

const t = suite('site-jsonld');

const blocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const visibleText = (html) => html.replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

t('/updates, /, /platforms and a place name one WebSite, OpenRe.Stream, a name the page shows', async () => {
    // The real address, so openvibe-shared/seo finds the site in the network directory as it does on openre.stream.
    const api = await bootApi({ env: { BASE_URL: 'https://openre.stream' } });
    try {
        for (const path of ['/updates', '/', '/platforms', '/platforms/twitch']) {
            const r = await request(api.base, 'GET', path, { headers: { Accept: 'text/html' } });
            assert.strictEqual(r.status, 200, path);
            const { parseErrors, entities } = jsonLdEntities(blocks(r.text));
            assert.deepStrictEqual(parseErrors, [], path);
            const sites = entities.filter((e) => e.type.split(',').includes('WebSite'));
            assert.deepStrictEqual(sites.map((e) => e.value), ['OpenRe.Stream'], `${path}: ${JSON.stringify(sites)}`);
            assert.ok(findText(visibleText(r.text), sites[0].value), `${path}: the WebSite's name is in the visible text`);
            assert.ok(!r.text.includes('OpenVibe.Restream'), `${path}: no second name for the site`);
            const micro = [...r.text.matchAll(/itemtype="https:\/\/schema\.org\/WebSite"[^>]*><meta itemprop="name" content="([^"]*)"/g)].map((m) => m[1]);
            assert.ok(micro.every((n) => n === 'OpenRe.Stream'), `${path}: the footer's WebSite is called ${JSON.stringify(micro)}`);
        }
    } finally {
        await api.close();
    }
});

t.run();
