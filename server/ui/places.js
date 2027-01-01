'use strict';
/**
 * "Everywhere you can stream" (restream-0101 step A.3): /platforms lists every place in the catalogue
 * (server/catalogue) with the count from catalogue.placeCount(), never a number written by hand, and the picker's
 * search (name, id and other spellings, folded as catalogue.fold does); /platforms/<id> says how to get that place's
 * key, its servers and what it limits. Public and signed out alike, with JSON-LD and a sitemap entry each
 * (server/discovery.js reads sitemapPaths). The 18+ places stay in a closed fold, out of a search until it is opened,
 * and their pages are noindex and out of the sitemap. The catch-all "any server" entry is not a place and has no page.
 */
const kit = require('openvibe-shared/kit');
const seo = require('openvibe-shared/seo');
const catalogue = require('../catalogue');
const { catalogueMark } = require('./platforms');

const esc = kit.esc;
const PATH = '/platforms';
const TITLE = 'Everywhere you can stream';
const places = () => catalogue.CATALOGUE.filter((p) => p.id !== 'custom');
const place = (id) => (id === 'custom' ? null : catalogue.entry(id));
/** The public pages for the sitemap: the list and every place that is not 18+. */
const sitemapPaths = () => [PATH, ...places().filter((p) => !p.adult).map((p) => `${PATH}/${p.id}`)];

const LANGUAGE = new Intl.DisplayNames(['en'], { type: 'language' });
const language = (c) => { if (c === 'any') return 'Any'; try { return LANGUAGE.of(c); } catch { return c; } };
const ALONGSIDE = {
    allowed: 'Yes',
    forbidden: 'No: it does not let you stream anywhere else at the same time',
    contract: 'Maybe not: a partner or signed-streamer contract with it can forbid it',
    unstated: 'Its documents do not say',
};
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };

function mark(p) {
    const m = catalogueMark(p);
    return `<span class="ore-platform"${m.style ? ` style="${m.style}"` : ''}>${m.svg}<span>${esc(p.name)}</span></span>`;
}
const item = (p) => `<li data-find="${esc([p.name, p.id, ...p.aka].map(catalogue.fold).join(' '))}"><a href="${PATH}/${esc(p.id)}">${mark(p)}</a></li>`;
const list = (ps) => `<ul class="ore-place-list">${ps.map(item).join('')}</ul>`;

// The same search as the picker: every word, folded, in the name, id or another spelling; the 18+ fold only once open.
// A page opened with ?q= holds only what was found: the first other word fetches the whole list and searches that.
const FIND_SCRIPT = "(function(){var q=document.getElementById('ovk-find-q'),box=document.getElementById('ore-where'),none=document.getElementById('ore-where-none');if(!q||!box)return;"
    + "function fold(s){return String(s).normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu,'');}"
    + "var all,part=box.hasAttribute('data-asked'),asked=false;function take(){all=[].slice.call(box.querySelectorAll('li[data-find]'));}take();function find(){var w=q.value.split(/\\s+/).map(fold).filter(Boolean),n=0;"
    + "all.forEach(function(l){var a=l.closest('.ore-adult');var hit=w.every(function(x){return l.dataset.find.indexOf(x)>=0;})&&!(w.length&&a&&!a.open);l.hidden=!hit;if(hit)n++;});"
    + "[].forEach.call(box.querySelectorAll('[data-group]'),function(g){g.hidden=!g.querySelector('li:not([hidden])')&&!g.classList.contains('ore-adult');});"
    + "none.textContent=w.length?(n?n+(n===1?' place':' places')+' found':'No place by that name. Your own server takes any RTMP, RTMPS or SRT address.'):'';}"
    + "function typed(){if(!part){find();return;}if(asked)return;asked=true;fetch(q.form.getAttribute('action'),{headers:{Accept:'text/html'}}).then(function(r){if(!r.ok)throw 0;return r.text();}).then(function(t){"
    + "var d=new DOMParser().parseFromString(t,'text/html').getElementById('ore-where');if(!d)throw 0;box.replaceChildren.apply(box,[].slice.call(d.childNodes));part=false;take();find();}).catch(function(){asked=false;});}"
    + "q.addEventListener('input',typed);box.addEventListener('toggle',function(){if(!part)find();},true);if(!part)find();})();";

/** The list: the count, the search, the most used places first, then one part a region or kind, 18+ closed and last. */
function indexPage({ q = '', baseUrl }) {
    const n = catalogue.placeCount();
    const query = String(q || '').slice(0, 80).trim();
    const found = query ? catalogue.search(query).filter((p) => p.id !== 'custom' && !p.adult) : null;
    const first = places().filter((p) => p.tier === 1 && !p.adult);
    const groups = catalogue.GROUPS.map((g) => {
        const ps = places().filter((p) => p.group === g.group && !first.includes(p));
        if (!ps.length) return '';
        if (g.group === 'adult') return `<details class="ore-group ore-adult" data-group><summary>${esc(g.title)} <span class="muted">${ps.length}, for adults only</span></summary>${list(ps)}</details>`;
        return `<section data-group><h2>${esc(g.title)} <span class="muted">${ps.length}</span></h2>${list(ps)}</section>`;
    }).join('');
    const body = kit.pageHead({ title: TITLE, icon: 'link', back: { href: '/', label: 'Home' },
        lede: `${n} places take your stream from here, all at the same time. Pick one to see where its key is, its servers and what it allows.` })
        + kit.find({ action: PATH, name: 'q', value: query, label: 'Find a place', placeholder: 'Name or other spelling' })
        + `<p class="muted" id="ore-where-none" aria-live="polite">${found ? esc(found.length ? `${found.length} ${found.length === 1 ? 'place' : 'places'} found` : 'No place by that name. Your own server takes any RTMP, RTMPS or SRT address.') : ''}</p>`
        + `<div id="ore-where"${found ? ' data-asked' : ''}>${found
            ? `<section data-group>${list(found)}</section><p><a href="${PATH}">All ${n} places</a></p>`
            : `<section data-group><h2>Most used</h2>${list(first)}</section>${groups}`}</div>`
        + `<p class="muted">Not here? Any other RTMP, RTMPS or SRT server works too: add it as your own server under <a href="/destinations">Destinations</a>.</p>`
        + `<script>${FIND_SCRIPT}</script>`;
    const url = baseUrl + PATH;
    return {
        title: `${TITLE}: ${n} places`, canonicalPath: PATH, robots: query ? 'noindex,follow' : 'index,follow', body,
        description: `Restream to ${n} places at once: Twitch, YouTube, Kick and more, each with where its key is, its servers and its limits.`,
        jsonLd: [
            seo.jsonLd.breadcrumbs([{ name: 'Home', url: `${baseUrl}/` }, { name: TITLE, url }]),
            seo.jsonLd.itemList(TITLE, places().filter((p) => !p.adult).map((p) => ({ name: p.name, url: `${url}/${p.id}` })), { url }),
        ],
    };
}

/** The steps to stream there, as the page shows them and as its HowTo says them. */
function steps(p) {
    const near = catalogue.nearestServer(p);
    const own = p.kind === 'own';
    return [
        { name: own ? 'Set up your server' : `Find your ${p.name} key`, text: own
            ? `Set up ${p.name} as its documents say, then copy its RTMP, RTMPS or SRT address and its stream key.`
            : `Sign in to ${p.name} and open the page with your stream key (${host(p.key_page)}). Copy the key; it is like a password, so keep it to yourself.` },
        { name: 'The server', text: own
            ? 'Your server is yours: paste its full address.'
            : near ? `You need no address: ${near.area === 'auto' ? `${p.name} sends you to its nearest server` : `the ${near.region} server is chosen for you`}${p.servers.length > 1 ? ', and you can pick another' : ''}.`
                : 'Copy the server address from the same page as your key: it starts with rtmp://, rtmps:// or srt://.' },
        { name: 'Add it', text: `Open Destinations, add a destination to your stream, pick ${p.name} and paste the key.` },
        { name: 'Go live', text: p.limits.simulcast === 'forbidden'
            ? `Go live once from OBS or your browser. ${p.name} does not let you stream anywhere else at the same time, so leave your other destinations off.`
            : `Go live once from OBS or your browser: it reaches ${p.name} and every other destination at the same time.` },
    ];
}

/** One place: how to get its key, its servers, what it limits and where its own documents are. */
function placePage(p, { baseUrl }) {
    const l = p.limits;
    const s = steps(p);
    const near = catalogue.nearestServer(p);
    const keyLink = `<a href="${esc(p.key_page)}" rel="noopener">${esc(host(p.key_page))}</a>`;
    // The key page and Destinations are links in the steps a person reads; the HowTo says the same words without them.
    const linked = (text) => esc(text).replace(`(${esc(host(p.key_page))})`, `(${keyLink})`).replace('Open Destinations', 'Open <a href="/destinations">Destinations</a>');
    const how = `<ol class="ore-steps">${s.map((x) => `<li><strong>${esc(x.name)}.</strong> ${linked(x.text)}</li>`).join('')}</ol>`;
    const servers = p.servers.length
        ? kit.table({ label: `${p.name} servers`, columns: [{ key: 'region', label: 'Where', primary: true }, { key: 'url', label: 'Address', html: true }],
            rows: p.servers.map((x) => ({ region: x === near ? `${x.region}, chosen for you` : x.region, url: `<code>${esc(x.url)}</code>` })) })
        : `<p>${p.kind === 'own' ? 'Your own address: the server is yours.' : 'Each account has its own address: it is on the same page as your key.'}</p>`;
    const row = (k, v) => (v ? `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>` : '');
    const facts = `<dl class="ore-facts">${[
        row('Bitrate', l.bitrate_kbps && `Up to ${esc(l.bitrate_kbps.toLocaleString('en-US'))} kbps`),
        row('Picture', l.resolution && esc(l.resolution.replace('x', '×'))),
        row('Frame rate', l.fps && `${esc(String(l.fps))} fps`),
        row('Video and sound', esc(l.codecs.map((c) => c.toUpperCase().replace('H264', 'H.264')).join(', '))),
        row('Ways in', esc(p.protocols.map((x) => x.toUpperCase()).join(', '))),
        row('Stream elsewhere at once', esc(ALONGSIDE[l.simulcast] || ALONGSIDE.unstated)),
        row('Note', l.note && esc(l.note)),
        row('Languages', esc(p.languages.map(language).join(', '))),
        row('18+', p.adult ? 'Yes, for adults only' : 'No'),
        row('Its documents', `<a href="${esc(p.docs)}" rel="noopener">${esc(host(p.docs))}</a>`),
        row('Checked', `<time datetime="${esc(p.checked)}">${esc(p.checked)}</time>`),
    ].join('')}</dl>`;
    const body = kit.pageHead({ title: `Stream to ${p.name}`, icon: 'live', back: { href: PATH, label: TITLE },
        lede: `Go live once and reach ${p.name} and your other destinations at the same time.` })
        + `<p class="ore-place-mark">${mark(p)}</p>`
        + (p.adult ? kit.notice({ kind: 'warn', text: `${p.name} is for adults only (18+).` }) : '')
        + `<h2>How to get your key</h2>${how}`
        + `<p><a class="sc-btn sc-primary" href="/destinations">Add ${esc(p.name)} to a stream</a></p>`
        + `<h2>Servers</h2>${servers}<h2>What it allows</h2>${facts}`;
    const url = `${baseUrl}${PATH}/${p.id}`;
    return {
        title: `Stream to ${p.name}: key, servers and limits`, canonicalPath: `${PATH}/${p.id}`, robots: p.adult ? 'noindex,follow' : 'index,follow', body,
        description: `How to stream to ${p.name} and everywhere else at once: where your ${p.name} key is, ${p.servers.length ? `its ${p.servers.length} ${p.servers.length === 1 ? 'server' : 'servers'}` : 'its server'} and what it allows.`,
        jsonLd: [
            seo.jsonLd.breadcrumbs([{ name: 'Home', url: `${baseUrl}/` }, { name: TITLE, url: baseUrl + PATH }, { name: p.name, url }]),
            seo.jsonLd.howTo({ name: `How to stream to ${p.name}`, description: `Get your ${p.name} stream key and restream to it.`, steps: s }),
        ],
    };
}

/** The two routes on the UI router, rendered through its page(). An unknown id falls through to the site's 404. */
function mount(router, page, config) {
    router.get(PATH, (req, res) => page(req, res, indexPage({ q: req.query && req.query.q, baseUrl: config.baseUrl })));
    router.get(`${PATH}/:id`, (req, res, next) => {
        const p = place(String(req.params.id));
        if (!p) return next();
        return page(req, res, placePage(p, { baseUrl: config.baseUrl }));
    });
}

module.exports = { mount, sitemapPaths, indexPage, placePage, PATH };
