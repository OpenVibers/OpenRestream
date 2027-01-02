'use strict';
/**
 * The standalone UI (openre.stream). Server-rendered, useful without JavaScript, forms post back
 * to the same process and go through the same store rules as the API.
 *
 *   /                         what OpenRestream is, and the signed-in owner's streams
 *   /streams                  definitions + create
 *   /streams/:id              ingest URL, keys (rotate: the new key is shown once), settings,
 *                             destinations (add, edit, delete, test, start, stop), sessions
 *   /streams/:id/sources…     the Sources card's forms (OPENRE_SOURCES): add, start, stop, when nobody is live, remove (ui/sources.js)
 *   /streams/:id/audience     who came from where (OPENRE_AUDIENCE): a stream by place, the week, titles (ui/audience.js)
 *   /sessions                 recent sessions
 *   /sessions/:id             lifecycle, outputs with health and logs, recording, playback
 *
 * CSRF: every form carries a token derived from the session cookie (an attacker's page cannot
 * read the cookie, so it cannot produce the token); SameSite=Lax cookies are the second layer.
 */
const { PLATFORMS, markSvg, markStyle, catalogueMark } = require('./platforms');
const catalogue = require('../catalogue');
const crypto = require('crypto');
const cache = require('openvibe-shared/cache-policy');
const ovServe = require('openvibe-shared/serve');
const seo = require('openvibe-shared/seo');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const cards = require('./cards');
const pictures = require('./pictures');
const express = require('express');
const { renderPage, esc } = require('./layout');
const { TWIN_PATH_RE } = require('../agent-pages');
const { linkHeaderTags } = require('openvibe-shared/agent-layer');
const { StoreError } = require('../store/definitions');
const { roomFullWords } = require('../../workers/restream/shape-encodes');
const { testDestination } = require('../destination-test');
const { holdOf, MINUTES: HOLD_MINUTES } = require('../hold');
const { createChatQueue } = require('../chat/queue');
const { CHAT_PLATFORMS, readsFor, WRITES } = require('../chat');
const { connectLine } = require('../chat/relay-out');
const { sessionAudience } = require('../audience');
const { streamAudience, zoneOf } = require('../audience-days');
const { audiencePage } = require('./audience');
const { sourcesCard } = require('./sources');

const iso = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '—');
const { REASONS: LIVE_REASONS } = require('../live-link');
// A channel URL comes from Live's answer; only an http(s) URL becomes a link.
const httpUrl = (u) => (/^https?:\/\/[^\s"'<>]+$/.test(String(u || '')) ? String(u) : null);
const pill = (state) => `<span class="pill ${esc(state)}">${esc(state)}</span>`;
const positive = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
/**
 * A place's progress in words. Frames and fps only when ffmpeg counts them (ffmpeg 6 with -c copy says 0 while the
 * picture runs): else the time and bytes sent; nothing at all when it says none of these, never "0 fps" or "?".
 */
function progressWords(p) {
    if (!p) return '';
    const kbps = p.bitrate_kbps ?? p.kbps;
    const t = Math.floor(p.out_ms / 1000);
    const two = (n) => String(n).padStart(2, '0');
    const h = Math.floor(t / 3600);
    return [
        positive(p.fps) && `${p.fps} fps`,
        typeof kbps === 'number' && Number.isFinite(kbps) && `${kbps} kbit/s`,
        positive(p.out_ms) && `${h ? `${h}:${two(Math.floor(t / 60) % 60)}` : Math.floor(t / 60)}:${two(t % 60)} sent`,
        positive(p.bytes) && `${(p.bytes / 1e6).toFixed(1)} MB`,
        positive(p.speed) && `speed ${p.speed}`,
    ].filter(Boolean).map((x) => esc(x)).join(' · ');
}

// The front page's description reaches the <meta>, og:*/twitter:* and the softwareApp JSON-LD from
// one place (server/ui/layout.js clips it to 160 for the meta tags).
const FRONT_PAGE_DESCRIPTION = 'Go live once from OBS and restream to Twitch, YouTube, Kick and any RTMP or SRT server at once, with OpenVibe Live on by default. Free and open source.';
// What a search result and a shared link call the front page (" · OpenRe.Stream" follows): what it does and for whom, in
// the words people search with, within 60 characters.
const FRONT_PAGE_TITLE = 'Free restreaming to Twitch, YouTube and Kick';
// The share picture (server/ui/pictures/share.jpg) is the top of this page as it draws; these are its words.
const SHARE_ALT = 'OpenRe.Stream: go live once, stream everywhere. One stream goes to Twitch, YouTube, Kick and OpenVibe, each with its own switch.';

// The front page's questions, answered from what OpenRestream does today (README): shown as a list and as FAQPage JSON-LD.
const FRONT_FAQ = [
    { q: 'Is OpenRe.Stream free?', a: 'Yes. Any OpenVibe account can restream from the first minute, with no follower, subscriber or eligibility minimum. The code is open source (AGPL-3.0).' },
    { q: 'Which platforms can I stream to?', a: `Any platform that takes RTMP, RTMPS or SRT: Twitch, YouTube, Kick and others, ${catalogue.placeCount()} places in all, each with where its key is (openre.stream/platforms). Add each destination\'s server and key once; every destination has its own health, logs and retries.` },
    { q: 'Does OpenRe.Stream re-encode my stream?', a: 'Not for a stream sent from OBS or another RTMP encoder: it is copied to every destination as it arrives, so each platform gets the quality you sent.' },
    { q: 'Can I go live without OBS?', a: 'Yes. On OpenVibe.Live you can go live from your browser, with nothing to install and no follower minimum.' },
    { q: 'Are my keys safe?', a: 'Your OpenRe.Stream stream key is shown once and stored only as a hash; rotate it any time. Destination keys and SRT passphrases are encrypted (AES-256-GCM), the API only ever shows their last four characters, and logged command lines are redacted.' },
    { q: 'Does my stream also appear on OpenVibe Live?', a: 'By default, yes: every stream also goes live on your openvibe.live channel with chat, clips and VODs. Switch it off for any stream.' },
];

// The platforms a destination can be (store/outputs.js PLATFORMS): what each one needs, as the front page lists them and
// as the destination form sets them up. `server` is the platform's usual ingest, the same one Live's restream presets
// fill in (OpenVibe.Live server/streaming/restream-routes.js PLATFORM_PRESETS), so a stream set up on either site goes
// to the same place; empty where each account has its own (Kick) or there is none (custom). `channel` names the
// channel_ref the store checks (store/outputs.js), for that destination's viewer count.
const DESTINATIONS = [
    { id: 'twitch', name: 'Twitch', server: 'rtmps://live.twitch.tv/app', channel: 'channel name', text: 'Your Twitch ingest server and stream key from the Twitch dashboard.' },
    { id: 'youtube', name: 'YouTube', server: 'rtmp://a.rtmp.youtube.com/live2', channel: 'channel ID (UC…)', text: 'The RTMP or RTMPS URL and stream key from YouTube Studio\'s Go live page.' },
    { id: 'kick', name: 'Kick', server: '', channel: 'channel name', text: 'Kick\'s RTMPS server and stream key from your creator dashboard.' },
    { id: 'owncast', name: 'Owncast', server: '', channel: 'web address (https://…)', text: 'Your own Owncast server: its RTMP address and key, and its web address to bring its chat into the one chat.' },
    { id: 'peertube', name: 'PeerTube', server: '', channel: 'watch address of the live (https://…/w/…)', text: 'A PeerTube live: its RTMP address and key, and its watch address to bring its chat into the one chat.' },
    { id: 'goodgame', name: 'GoodGame', server: 'rtmp://msk.goodgame.ru:1940/live', channel: 'channel name (goodgame.ru/<name>)', text: 'The stream key from your GoodGame channel settings, and your channel name to bring its chat into the one chat.' },
    { id: 'zap-stream', name: 'zap.stream', server: '', channel: 'stream address (naddr1…) or your npub', text: 'The server and stream key from your zap.stream dashboard, and your stream\'s address, or your npub to follow each new stream, to bring its Nostr chat into the one chat.' },
    { id: 'twitcasting', name: 'TwitCasting', server: '', channel: 'user id (twitcasting.tv/<id>)', text: 'The RTMP address and stream key from your TwitCasting broadcast settings, and your user id to bring its chat into the one chat.' },
    { id: 'custom', name: 'Any RTMP, RTMPS or SRT server', server: '', channel: null, text: 'Another platform, a friend\'s server or your own: a URL and a key or passphrase.' },
];
// A catalogue entry (server/catalogue) as the form sets it up: the store platform it saves as (twitch, youtube, kick, or
// custom for every other place), its nearest server (empty where the key page gives the address), its channel label.
const platformOf = (id, outputs = {}) => {
    const p = catalogue.entry(id);
    if (!p || (p.setting && !outputs[p.setting])) return null;   // a place that waits for its setting is not offered
    const near = catalogue.nearestServer(p);
    return { id: p.id, name: p.name, store: p.store_platform, server: near ? near.url : '', channel: (DESTINATIONS.find((x) => x.id === id) || {}).channel || null };
};
// The catalogue id a saved destination shows as: its platform, or for a custom one the entry its server belongs to.
const shownId = (d) => (catalogue.entryOfDestination(d) || { id: d.platform }).id;
// A Rumble destination saved before Rumble had a platform of its own (migration 0027) is custom, and the catalogue lists
// no Rumble server to know it by: a server on rumble.com, or the name "Rumble" the picker gave it, says it is one. It is
// only asked to pick Rumble again (then it can take a Live Stream API address), never moved without its owner.
function oldRumble(d) {
    if (!d || d.platform !== 'custom') return false;
    let host = '';
    // "rtmp.rumble.com." (the root's dot at the end) is the same host.
    try { host = new URL(String(d.server_url || '')).hostname.toLowerCase().replace(/\.$/, ''); } catch { /* no address */ }
    return host === 'rumble.com' || host.endsWith('.rumble.com') || String(d.name || '').trim().toLowerCase() === 'rumble';
}
const OLD_RUMBLE = 'Saved before Rumble had its own place here: edit it and pick Rumble to show its chat on OpenVibe.';
// Whether a platform takes a server's transport (the catalogue's protocols: Kick only RTMPS, no SRT but on your own
// server). A platform not in the catalogue is not judged here.
const takesServer = (id, url) => {
    const p = catalogue.entry(id);
    const scheme = (/^([a-z]+):\/\//i.exec(String(url || '')) || [])[1];
    return !p || !scheme || p.protocols.includes(scheme.toLowerCase());
};
// Another entry's server, where a platform switch must not carry it over.
const othersServer = (id, url) => catalogue.CATALOGUE.some((p) => p.id !== id && p.servers.some((x) => x.url === url));

/**
 * The platform picker (restream-0101 step A): every catalogue entry as a radio tile with its mark, the most used ones
 * open first, then one fold a region or kind, and the 18+ fold last and closed: its entries stay out of a search until
 * it is opened. Without script it is the folds and the server field; with script the search filters the tiles (by
 * name, id and other spellings, folded as catalogue.fold does), the key's page follows the choice, and "Server near"
 * offers the platform's servers, the nearest chosen, writing the one picked into the server field.
 */
function platformPicker(cur, outputs = {}) {
    // The offered places, and the one a saved destination already is even where its setting is now off.
    const offered = catalogue.CATALOGUE.filter((p) => !p.setting || outputs[p.setting] || p.id === cur);
    const tile = (p) => {
        const m = catalogueMark(p);
        const near = catalogue.nearestServer(p);
        const sub = p.kind === 'own' ? 'Your own URL and key' : p.servers.length ? 'Server filled in for you' : 'Server from your key page';
        return `<label class="ore-option" data-find="${esc([p.name, p.id, ...p.aka].map(catalogue.fold).join(' '))}"><input type="radio" name="platform" value="${p.id}"${p.id === cur ? ' checked' : ''} data-key="${esc(p.key_page)}" data-limits="${esc(catalogue.limitsText(p))}" data-near="${esc(near ? near.url : '')}" data-servers="${esc(JSON.stringify(p.servers.map((x) => [x.region, x.url])))}"${outputs.shapes && p.shape ? ` data-shape="${p.shape}" data-name="${esc(p.name)}"` : ''}><span><span class="ore-platform"${m.style ? ` style="${m.style}"` : ''}>${m.svg}<span>${esc(p.name)}</span></span><span class="muted">${sub}</span></span></label>`;
    };
    const chosen = catalogue.entry(cur) || catalogue.entry('custom');
    const first = offered.filter((p) => p.tier === 1 && !p.adult);
    const fold = (title, list, cls = '') => `<details class="ore-group${cls}"${list.some((p) => p.id === cur) ? ' open' : ''}><summary>${esc(title)} <span class="muted">${list.length}</span></summary><div class="ore-options ore-tiles">${list.map(tile).join('')}</div></details>`;
    const groups = catalogue.GROUPS.map((g) => {
        const list = offered.filter((p) => p.group === g.group && !first.includes(p));
        return list.length ? fold(g.title, list, g.group === 'adult' ? ' ore-adult' : '') : '';
    }).join('');
    return `<fieldset class="ore-choice ore-picker"><legend>Platform</legend>
<label for="dest-find">Find a platform (${catalogue.placeCount(outputs)} places)</label><input type="search" id="dest-find" autocomplete="off" placeholder="Name or other spelling" aria-describedby="dest-find-none">
<p class="muted" id="dest-find-none" aria-live="polite"></p>
<div class="ore-options ore-tiles">${first.map(tile).join('')}</div>${groups}
<p class="muted" id="dest-key-where">Your key: <a href="${esc(chosen.key_page)}" rel="noopener" target="_blank">where ${esc(chosen.name)} shows it</a></p><p class="muted" id="dest-limits">${esc(catalogue.limitsText(chosen))}</p></fieldset>`;
}
const SHAPE_WORDS = { upright: 'upright 9:16', square: 'square 1:1' };
// A place waiting for the room of shape encodes offers the person's own machine: OpenVibe.Link makes any shape there.
const OWN_MACHINE_URL = 'https://openvibe.link/';
// A destination's shape as the form's word: the API's object (OPENRE_SHAPES, 'same' is as it is) or the word itself.
const kindOf = (s) => (s && typeof s === 'object' ? (s.kind === 'same' ? 'as_is' : s.kind) : s);
const fitOf = (s) => (s && typeof s === 'object' && s.fit === 'blurred_sides' ? 'blurred_sides' : 'crop');
// The platform picked likes another picture (the catalogue's `shape`): the line says so and its button picks it. The
// choice stays the person's: nothing changes until they press it.
const SHAPE_HINT_SCRIPT = "(function(){var f=document.currentScript.closest('form'),h=f&&f.querySelector('#dest-shape-hint');if(!h)return;var b=h.querySelector('button'),t=h.querySelector('span');"
    + "function likes(){var p=f.querySelector('input[name=platform]:checked'),k=p&&p.dataset.shape,c=f.querySelector('input[name=shape]:checked');if(!k||(c&&c.value===k)){h.hidden=true;return;}"
    + "t.textContent=p.dataset.name+' likes '+(k==='upright'?'upright':'square')+' pictures.';b.textContent='Use '+(k==='upright'?'upright':'square');b.dataset.kind=k;h.hidden=false;}"
    + "f.addEventListener('change',likes);b.addEventListener('click',function(){var r=f.querySelector('input[name=shape][value='+b.dataset.kind+']');if(r){r.checked=true;r.dispatchEvent(new Event('change',{bubbles:true}));}});likes();})();";
const CROP_SCRIPT = "(function(){var f=document.currentScript.closest('form'),r=f&&f.querySelector('#dest-crop'),b=f&&f.querySelector('.ore-crop-frame');if(!r||!b)return;r.addEventListener('input',function(){b.style.setProperty('--x',r.value);});})();";
// OPENRE_SHAPES: the shape's frame on the newest still, moved by pointer (mouse, pen or touch) and the arrow keys, with the
// result beside it (the same still, cut by object-position: no filter). The frame's size comes from the still's own sides;
// it moves across a wider picture and up and down a taller one, and writes crop_x or crop_y (0 to 100) for the form.
const FRAME_SCRIPT = "(function(){var f=document.currentScript.closest('form'),c=f&&f.querySelector('.ore-frame');if(!c)return;var still=c.querySelector('.ore-frame-still'),box=c.querySelector('.ore-frame-box'),img=still.querySelector('img'),"
    + "ix=f.querySelector('input[name=crop_x]'),iy=f.querySelector('input[name=crop_y]'),v={x:+ix.value,y:+iy.value},axis='x';"
    + "function shape(){var k=f.querySelector('input[name=shape]:checked');return k&&k.value==='square'?1:9/16;}"
    + "function draw(){var a=img&&img.naturalWidth?img.naturalWidth/img.naturalHeight:16/9,s=shape(),fw=Math.min(1,s/a),fh=Math.min(1,a/s);axis=fw<1?'x':'y';"
    + "c.style.setProperty('--fw',fw);c.style.setProperty('--fh',fh);c.style.setProperty('--x',v.x);c.style.setProperty('--y',v.y);c.style.setProperty('--shape',s);"
    + "box.setAttribute('aria-valuenow',v[axis]);box.setAttribute('aria-orientation',axis==='x'?'horizontal':'vertical');box.setAttribute('aria-valuetext',axis==='x'?(v.x<34?'left':v.x>66?'right':'middle')+', '+v.x+' of 100':(v.y<34?'top':v.y>66?'bottom':'middle')+', '+v.y+' of 100');}"
    + "function put(k,n){v[k]=Math.max(0,Math.min(100,Math.round(n)));(k==='x'?ix:iy).value=v[k];draw();}"
    + "function at(e){var r=still.getBoundingClientRect(),fw=+c.style.getPropertyValue('--fw'),fh=+c.style.getPropertyValue('--fh');"
    + "if(fw<1)put('x',((e.clientX-r.left)/r.width-fw/2)/(1-fw)*100);if(fh<1)put('y',((e.clientY-r.top)/r.height-fh/2)/(1-fh)*100);}"
    + "still.addEventListener('pointerdown',function(e){still.setPointerCapture(e.pointerId);box.focus();at(e);e.preventDefault();});"
    + "still.addEventListener('pointermove',function(e){if(still.hasPointerCapture(e.pointerId))at(e);});"
    + "box.addEventListener('keydown',function(e){var d={ArrowLeft:-1,ArrowUp:-1,ArrowRight:1,ArrowDown:1,PageUp:-10,PageDown:10}[e.key];"
    + "if(e.key==='Home'||e.key==='End')put(axis,e.key==='Home'?0:100);else if(d)put(axis,v[axis]+d*(e.shiftKey?10:1));else return;e.preventDefault();});"
    + "if(img)img.addEventListener('load',draw);f.addEventListener('change',draw);draw();})();";
const PICKER_SCRIPT = "(function(){var form=document.currentScript.closest('form'),f=form&&form.querySelector('.ore-picker');if(!f)return;var q=f.querySelector('#dest-find'),none=f.querySelector('#dest-find-none'),where=f.querySelector('#dest-key-where a'),lim=f.querySelector('#dest-limits');var url=form.querySelector('#dest-server'),box=form.querySelector('#dest-near'),sel=form.querySelector('#dest-region');"
    + "var all=[].slice.call(f.querySelectorAll('.ore-option'));function fold(s){return String(s).normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu,'');}"
    + "var known={};all.forEach(function(l){JSON.parse(l.querySelector('input').dataset.servers).forEach(function(s){known[s[1]]=1;});});"
    + "function find(){var w=q.value.split(/\\s+/).map(fold).filter(Boolean),n=0;all.forEach(function(l){var g=l.closest('details');var hit=w.every(function(x){return l.dataset.find.indexOf(x)>=0;})&&!(w.length&&g&&g.classList.contains('ore-adult')&&!g.open);l.hidden=!hit;if(hit)n++;});"
    + "[].forEach.call(f.querySelectorAll('details.ore-group:not(.ore-adult)'),function(d){if(w.length)d.open=!!d.querySelector('.ore-option:not([hidden])');});none.textContent=n?'':'No platform by that name. Your own server takes any RTMP, RTMPS or SRT address.';}"
    + "function pick(clear){var i=f.querySelector('input[name=platform]:checked');if(!i)return;where.href=i.dataset.key;where.textContent='where '+i.closest('label').querySelector('.ore-platform>span:last-child').textContent+' shows it';lim.textContent=i.dataset.limits;if(clear&&known[url.value])url.value='';"
    + "var s=JSON.parse(i.dataset.servers);sel.textContent='';s.forEach(function(x){var o=document.createElement('option');o.value=x[1];o.textContent=x[0]+(x[1]===i.dataset.near?' (nearest)':'');o.selected=url.value?x[1]===url.value:x[1]===i.dataset.near;sel.appendChild(o);});box.hidden=s.length<2;}"
    + "q.addEventListener('input',find);f.addEventListener('change',function(e){if(e.target.name==='platform')pick(true);});sel.addEventListener('change',function(){url.value=sel.value;});pick(false);})();";

function csrfFor(token) { return crypto.createHash('sha256').update(`openre-csrf:${token}`).digest('hex').slice(0, 32); }

function createUiRouter({ rt, auth, limits = null, liveLink = null }) {
    const { store, config } = rt;
    const router = express.Router();
    router.use(express.urlencoded({ extended: false, limit: '64kb' }));
    router.use(auth.middleware({ services: false }));
    // The API's per-person limits count these form posts too (a test, a new stream, a rotation): one budget per person.
    if (limits) router.use(limits);

    const page = (req, res, o, status = 200) => {
        // The Link header names the same twin as the head, where the site sets headers; a signed-in page has none.
        if (TWIN_PATH_RE.test(String(o.canonicalPath || '/').split('?')[0])) {
            res.set('Link', linkHeaderTags(config.baseUrl + (o.canonicalPath || '/'), '/llms.txt').header);
        }
        // A signed-out page is the same for everybody: a minute of reuse with a stale copy while the
        // next one is fetched. A signed-in page names the person, so it is private and uncached. No
        // page set a policy before, so every visit revalidated the whole page.
        res.vary('Cookie');
        if (!res.get('Cache-Control')) res.set('Cache-Control', cache.htmlHeaders(req.caller.kind === 'user' ? { private: true } : { maxAge: 60 }));
        return res.status(status).type('html').send(renderPage({ ...o, user: req.caller.kind === 'user' ? req.caller : null, config }));
    };
    const csrfField = (req) => `<input type="hidden" name="_csrf" value="${esc(csrfFor(req.caller.token))}">`;
    const form = (req, action, inner, { cls = '', confirm } = {}) => `<form method="post" action="${esc(action)}" class="${cls}"${confirm ? ` onsubmit="return confirm('${esc(confirm)}')"` : ''}>${csrfField(req)}${inner}</form>`;

    // `about`: one line on what the page does; a page the menus link to (Go live) answers a signed-out visitor and a
    // crawler with it, 200 and noindex (the owner, 11-21: a sign-in page is a real page, not a 401). The rest 401.
    function needUser(req, res, about = '', { title = 'Sign in', status = null } = {}) {
        if (req.caller.kind === 'user' && req.caller.subject) return true;
        page(req, res, {
            title, canonicalPath: req.path,
            body: `${kit.pageHead({ title, icon: 'user', back: { href: '/', label: 'Home' } })}${about ? `<p>${esc(about)}</p>` : ''}<p>OpenRe.Stream uses your OpenVibe account.</p><p><a class="sc-btn sc-primary" href="/auth/login?next=${encodeURIComponent(req.originalUrl)}">Sign in with OpenVibe</a></p>`,
        }, status != null ? status : (about ? 200 : 401));
        return false;
    }

    // What signing in opens on each private page. The line is the same for every id, so a guest learns nothing about
    // whether a stream, destination or session exists; these pages stay 401 and are checked before any lookup.
    const GUEST = {
        stream: { title: 'Sign in to open this stream', about: 'Signing in shows this stream\'s RTMP server and key, its destinations, its sessions and its settings, if the stream is yours.' },
        destination: { title: 'Sign in to open this destination', about: 'Signing in lets you change this destination\'s server and key, test it and read its log, if the stream it belongs to is yours.' },
        sessions: { title: 'Sign in to see your sessions', about: 'Signing in shows each time you went live: when it started and ended, where it went and its recording.' },
        session: { title: 'Sign in to open this session', about: 'Signing in shows this session\'s outputs, recording and history, and lets you end it while it runs, if the stream is yours.' },
        audience: { title: 'Sign in to see who came', about: 'Signing in shows where the viewers and chat of this stream came from, if the stream is yours.' },
        settings: { title: 'Sign in to see your settings', about: 'Signing in opens your stream settings, a link to your OpenVibe account settings and Sign out.' },
    };

    function checkCsrf(req, res) {
        const given = String((req.body && req.body._csrf) || '');
        const expected = csrfFor(req.caller.token || '');
        if (given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return true;
        page(req, res, { title: 'Expired form', body: kit.pageHead({ title: 'That form expired', icon: 'help', lede: 'Go back, reload the page and try again.', back: { href: '/', label: 'Home' } }) }, 403);
        return false;
    }

    /**
     * A thing that is not here (the owner, 12-09, on "Stream not found": "improve how error pages are … just improve the
     * page overall"): what happened in plain words, why it can be, and the ways on from here; the footer sits at the
     * window's bottom (openvibe-shared 4.385.0).
     */
    const GONE = {
        stream: { title: 'Stream not found', text: 'This stream was deleted, or it belongs to another OpenVibe account. A deleted stream does not come back; its sessions and recordings stay listed under Sessions.', go: [{ href: '/streams', label: 'Your streams', kind: 'primary' }, { href: '/go-live', label: 'Go live' }] },
        destination: { title: 'Destination not found', text: 'This destination was removed, or its stream belongs to another OpenVibe account.', go: [{ href: '/destinations', label: 'Your destinations', kind: 'primary' }, { href: '/streams', label: 'Your streams' }] },
        session: { title: 'Session not found', text: 'This session is not one of yours, or its stream was deleted.', go: [{ href: '/sessions', label: 'Your sessions', kind: 'primary' }, { href: '/streams', label: 'Your streams' }] },
    };
    function notFound(req, res, what) {
        const g = GONE[what];
        const actions = g.go.map((x) => `<a class="ovk-btn${x.kind === 'primary' ? ' ovk-btn--primary' : ''}" href="${x.href}">${x.label}</a>`).join('');
        // One centred card in the room the page has, the mark above the words, the ways on under them.
        const body = `<section class="ovr-gone" aria-labelledby="ovr-gone-h" style="display:grid;place-items:center;min-height:min(62vh,560px);padding:24px 0;text-align:center">
<div style="max-width:520px;display:grid;justify-items:center;gap:12px">
<span aria-hidden="true" style="display:grid;place-items:center;width:64px;height:64px;border-radius:20px;background:color-mix(in srgb,var(--ovk-accent,#2dd4bf) 14%,transparent);color:var(--ovk-accent,#2dd4bf)">${String(kit.icon('help')).replace('<svg', '<svg style="width:34px;height:34px"')}</span>
<h1 id="ovr-gone-h" style="margin:4px 0 0">${g.title}</h1>
<p style="margin:0;color:var(--ovk-muted,#9aa4b2);line-height:1.55">${g.text}</p>
<p class="ovr-gone-actions" style="display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin:10px 0 0">${actions}</p>
</div></section>`;
        return page(req, res, { title: 'Not found', body }, 404);
    }

    async function ownDefinition(req, res, id) {
        const d = await store.definitions.get(id);
        if (!d || d.state === 'archived' || !auth.canAccess(req.caller, d.owner_subject)) {
            notFound(req, res, 'stream');
            return null;
        }
        return d;
    }

    async function ownDestination(req, res, id) {
        const dest = await store.outputs.destinationRow(id);
        const d = dest ? await ownDefinition(req, res, dest.definition_id) : null;
        if (!dest && !res.headersSent) notFound(req, res, 'destination');
        return d ? { dest, definition: d } : null;
    }

    const post = (path, fn) => router.post(path, async (req, res, next) => {
        if (!needUser(req, res) || !checkCsrf(req, res)) return;
        try { await fn(req, res); } catch (err) {
            if (err instanceof StoreError || err.code === 'openre.secrets_unavailable') {
                return page(req, res, { title: 'Could not save', body: `<div class="flash bad">${esc(err.message)}</div><p><a href="javascript:history.back()">Back</a></p>` }, err.status || 400);
            }
            return next(err);
        }
    });

    // ── Pages ─────────────────────────────────────────────────

    // What shipped on OpenRestream: the shared update log every OpenVibe site has.
    router.get('/updates', (req, res) => page(req, res, { canonicalPath: '/updates', robots: 'index,follow', title: 'What shipped on OpenRe.Stream', body: frame.updatesBody({ service: 'openre', siteName: 'OpenRe.Stream' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>` }));
    // Everywhere you can stream: every place in the catalogue, the count from it, one page a place (server/ui/places.js).
    require('./places').mount(router, page, config);
    // The front page's real figures, read at most once a minute: streams set up, destinations by platform, sessions run
    // and the ones live now. A figure that is 0 is not shown, and a failed read shows none.
    let figuresCache = { at: 0, value: null };
    async function figures() {
        if (figuresCache.value && Date.now() - figuresCache.at < 60_000) return figuresCache.value;
        try {
            const one = async (sql) => Number(((await rt.db.prepare(sql).get()) || {}).n) || 0;
            const value = {
                streams: await one("SELECT count(*) AS n FROM stream_definitions WHERE state <> 'archived'"),
                destinations: await one('SELECT count(*) AS n FROM destinations'),
                sessions: await one('SELECT count(*) AS n FROM ingest_sessions'),
                live: await one("SELECT count(*) AS n FROM ingest_sessions WHERE state IN ('starting', 'live') AND COALESCE(NULLIF(media_info, '')::jsonb ->> 'source', '') <> 'rerun'"),
            };
            figuresCache = { at: Date.now(), value };
            return value;
        } catch { return null; }
    }

    router.get('/', async (req, res) => {
        const signedIn = req.caller.kind === 'user' && req.caller.subject;
        const f = await figures();
        const mine = signedIn ? await store.definitions.list({ owner_subject: req.caller.subject }) : [];
        page(req, res, {
            title: FRONT_PAGE_TITLE, canonicalPath: '/', robots: 'index,follow', styles: [showcase.STYLESHEET],
            description: FRONT_PAGE_DESCRIPTION,
            image: pictures.url('share.jpg'), imageAlt: SHARE_ALT, imageSize: pictures.size('share.jpg'),
            // Structured data for the front page only: the site is a web application (openre.stream), with its pictures.
            jsonLd: [seo.jsonLd.website({ name: 'OpenRe.Stream', url: `${config.baseUrl}/`, description: FRONT_PAGE_DESCRIPTION }), {
                ...seo.jsonLd.softwareApp({ name: 'OpenRe.Stream', url: `${config.baseUrl}/`, description: FRONT_PAGE_DESCRIPTION, category: 'MultimediaApplication', image: pictures.url('share.jpg', config.baseUrl) }),
                screenshot: [pictures.url('session-1280.webp', config.baseUrl), pictures.url('session-390.webp', config.baseUrl)].filter(Boolean),
            }, seo.jsonLd.faq(FRONT_FAQ)],
            body: `${frontPage(config, f)}
${signedIn ? kit.section({ title: 'Your streams', icon: 'live', actions: [kit.button({ href: '/streams', label: 'Manage streams', icon: 'gear', kind: 'quiet' })], body: mine.length ? await streamTable(mine) : cards.emptyStreams() }) : '<p><a href="/auth/login?next=/streams">Sign in with OpenVibe</a> to manage your streams.</p>'}
${frame.shipped({ service: 'openre', title: 'Recently shipped on OpenRe.Stream' })}`,
        });
    });

    /**
     * The front page (openvibe-shared/showcase). OpenRestream is an open restreaming platform with OpenVibe Live on by
     * default (owner, 2026-10-09). It says that RTMP ingest and RTMP/RTMPS/SRT restreaming run here, and that going live
     * from a browser happens on OpenVibe.Live for now (the WebRTC and JSMPEG workers are ported but not deployed).
     */
    // What streamers paste into OBS (config.rtmp.publicHost/publicPort): rtmp://<host>[:port]/live.
    const ingestServer = (cfg) => {
        const r = cfg.rtmp || {};
        const host = r.publicHost || 'ingest.openre.stream';
        return `rtmp://${host}${r.publicPort && Number(r.publicPort) !== 1935 ? `:${r.publicPort}` : ''}/live`;
    };

    /**
     * The free tier, in numbers (market outcome 1: state the real limits, not "free"): every figure is what the service
     * does today, the destination cap read from its own config, so the page can never promise more than it runs.
     */
    function freeTier() {
        const max = Number(config.outputs && config.outputs.maxPerStream) || 10;
        const rows = [
            ['Price', '$0. There is no paid tier'],
            ['Destinations', `Up to ${max} a stream, each with its own health, logs and retries`],
            ['Quality', 'What you send: a stream from OBS is copied, never re-encoded'],
            ['Watermark', 'None'],
            ['In', 'RTMP from OBS or any encoder; or your browser, on OpenVibe.Live'],
            ['Out', 'RTMP, RTMPS and SRT'],
            ['Recording', 'Per stream: a VOD, clips only, or nothing, saved to your OpenVibe.Video'],
            ['Minimum', 'None: no follower, subscriber or eligibility threshold'],
        ];
        return `<section class="sc-sec ore-tier" aria-labelledby="ore-tier-h"><h2 id="ore-tier-h" class="ovk-titled">${kit.icon('list', { cls: 'ovk-heading-icon' })}The free tier, in numbers</h2>
<dl class="ore-tier-grid">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl></section>`;
    }

    /** The hero's caption, as text: "Live on 4 places at once" (1: "place"). The words sit in .ore-v so that, without
     *  script, the CSS can take them out of layout and the accessibility tree and draw the live count instead. */
    function countText(n) {
        return `Live on <span class="ore-n"><span class="ore-v">${n}</span></span> <span class="ore-places"><span class="ore-v">${n === 1 ? 'place' : 'places'}</span></span> at once`;
    }
    // Keeps the caption's number and plural in step with the switches (also after the browser restores them on Back).
    // Marking the diagram tells the CSS the text is live, so the no-script counter steps aside.
    const COUNT_SCRIPT = "(function(){var f=document.querySelector('.ore-flow');if(!f)return;var n=f.querySelector('.ore-n .ore-v'),w=f.querySelector('.ore-places .ore-v');if(!n||!w)return;"
        + "function c(){var k=f.querySelectorAll('.ore-dest-in:checked').length;n.textContent=String(k);w.textContent=k===1?'place':'places';}"
        + "f.setAttribute('data-count','');f.addEventListener('change',c);window.addEventListener('pageshow',c);c();})();";

    function frontPage(cfg, f) {
        const live = cfg.liveUrl;
        const n = (v) => Number(v).toLocaleString('en-US');
        const stats = f ? [
            [f.live, f.live === 1 ? 'stream live right now' : 'streams live right now'],
            [f.streams, f.streams === 1 ? 'stream set up' : 'streams set up'],
            [f.destinations, f.destinations === 1 ? 'destination added' : 'destinations added'],
            [f.sessions, f.sessions === 1 ? 'time gone live' : 'times gone live'],
        ].filter(([v]) => v > 0) : [];
        // The hero (the owner, 11-07: "way cooler animations and effects … stand out … platforms front-facing and easy to
        // see … switches … different on mobile versus desktop"): the signal itself. One stream goes in, OpenRestream fans
        // it out, and each platform has its own switch; the wires carry pulses only while their switch is on, and the
        // count says how many places you would be live. Checkboxes and :has() draw the switches and wires with no script.
        // The count is real text (12-22, #2504: a CSS counter alone is no text, so a reader, a screen reader and the live
        // region all got "Live on places at once"): the server writes the starting number, a few lines of script keep it
        // and its plural right as switches change, and without JavaScript the server's words leave layout and the
        // accessibility tree while a CSS counter draws and voices the number and place/places from the switches.
        // Left to right on a wide screen, top to bottom on a phone. One fan joins the hub to every platform (the owner,
        // 12-16): a line from OpenRe.Stream to a rail that runs past each row, where that row's wire starts.
        const ON = 3;   // the first three platforms start on, and OpenVibe Live
        const dests = PLATFORMS.map((pl, i) => `<li class="ore-dest" style="${markStyle(pl)};--i:${i}"><label><input type="checkbox" class="ore-dest-in"${i < ON ? ' checked' : ''}><span class="ore-wire" aria-hidden="true"></span><span class="ore-dest-mark">${markSvg(pl)}</span><span class="ore-dest-name">${esc(pl.name)}</span><span class="ore-switch" aria-hidden="true"></span></label></li>`).join('');
        const flow = `<div class="ore-flow" role="group" aria-label="Try it: switch platforms on and off">
<div class="ore-src"><span class="ore-src-dot" aria-hidden="true"></span><b>Your stream</b><small>OBS, any encoder, or your browser</small></div>
<span class="ore-trunk" aria-hidden="true"></span>
<div class="ore-hub"><span class="ore-hub-ring" aria-hidden="true"></span><b>OpenRe.Stream</b></div>
<ul class="ore-dests">${dests}<li class="ore-dest ore-dest-own" style="--c:var(--accent,#3b82f6);--i:${PLATFORMS.length}"><label><input type="checkbox" class="ore-dest-in" checked><span class="ore-wire" aria-hidden="true"></span><span class="ore-dest-mark ore-dest-ov" aria-hidden="true">OV</span><span class="ore-dest-name">OpenVibe</span><span class="ore-switch" aria-hidden="true"></span></label></li></ul>
<p class="ore-total" aria-live="polite" aria-atomic="true">${countText(Math.min(ON, PLATFORMS.length) + 1)}</p>
<span class="ore-fan" aria-hidden="true"></span>
</div>
<script>${COUNT_SCRIPT}</script>`;
        const hero = `<section class="ore-hero" aria-label="OpenRe.Stream">
<div class="ore-hero-copy">
<p class="ore-eyebrow">Open restreaming · free · no follower minimum</p>
${kit.pageHead({ title: 'Go live once. Stream everywhere.', icon: 'live', lede: 'Send one stream from OBS or your browser to Twitch, YouTube, Kick and any RTMP or SRT server at once. Your OpenVibe Live channel comes with it.' })}
<ul data-ovk-scroll="drift" class="ore-logos" aria-label="Streams to">${PLATFORMS.map((pl) => `<li style="${markStyle(pl)}" title="${esc(pl.name)}">${markSvg(pl)}<span class="ore-sr">${esc(pl.name)}</span></li>`).join('')}</ul>

<div class="ore-actions"><a class="ore-btn ore-btn-primary" href="/streams">Start restreaming</a><a class="ore-btn" href="${esc(live)}">Go live from your browser</a></div>
<p class="ore-note">Alpha: RTMP in; RTMP, RTMPS and SRT out. Going live from a browser happens on OpenVibe.Live for now (<a href="${esc(live)}/docs/go-live-in-your-browser">how it works</a>).</p>
</div>
${flow}
</section>
${stats.length ? `<dl data-ovk-scroll class="ore-stats ore-stats-strip">${stats.map(([v, d]) => `<div><dt>${n(v)}</dt><dd>${esc(d)}</dd></div>`).join('')}</dl>` : ''}`;
        const content = hero + sessionPicture() + showcase.features({
            title: 'What OpenRe.Stream does',
            items: [
                { icon: 'ov:live', title: 'One stream, every platform', text: 'Twitch, YouTube, Kick and any RTMP, RTMPS or SRT server at once. Each destination has its own health, logs and retries.' },
                { icon: 'ov:stream', title: 'OpenVibe Live on by default', text: 'Every stream also goes live on your openvibe.live channel, with chat, clips and VODs. Switch it off for any stream.' },
                { icon: 'ov:check', title: 'Keys you control', text: 'Each stream has its own RTMP key, shown once and stored only as a hash. Rotate it any time.' },
                { icon: 'ov:video', title: 'Recording', text: 'Per stream: record a VOD, keep clips only, or record nothing. Or record only: nothing goes live, and each session lands privately in your OpenVibe.Video, ready for the AI edit.' },
                { icon: 'ov:code', title: 'Open API and SDK', text: 'Streams, keys, sessions and destinations through the OpenVibe API and SDK, for your own tools and bots.' },
                { icon: 'ov:community', title: 'Free, open, no minimum', text: 'Any OpenVibe account can restream from the first minute: no follower, subscriber or eligibility threshold, and the code is on GitHub.' },
            ],
        }) + freeTier() + showcase.features({
            id: 'destinations',
            title: 'Where it can stream',
            lede: 'Add each destination once, test it, and it goes live with you every time.',
            // The last card opens every place there is, its count read from the catalogue.
            items: [...DESTINATIONS.map((d) => ({ title: d.name, text: d.text })),
                { title: `All ${catalogue.placeCount()} places`, text: 'Every platform, with where its key is, its servers and its limits.', href: '/platforms' }],
        }) + showcase.steps({
            id: 'how-it-works', title: 'Restream with OBS',
            items: [
                { title: 'Sign in', text: 'With your OpenVibe account.', href: '/auth/login?next=/streams' },
                { title: 'Create a stream', text: 'Copy the RTMP server and key; the key is shown only once. OpenVibe Live is already ticked.' },
                { title: 'Add destinations', text: 'The server and key of each platform you also stream to. Test each one before you go live.' },
                { title: 'Go live from OBS', text: 'Every destination, and your OpenVibe Live channel, shows its health while you stream.' },
            ],
        }) + showcase.code({
            title: 'OBS settings',
            lede: 'In OBS, open Settings → Stream, choose Custom, and paste the server and the key from your stream\'s page.',
            samples: [{ label: 'Settings → Stream', code: `Service:     Custom...\nServer:      ${ingestServer(cfg)}\nStream Key:  (from your stream's page, shown once)` }],
        }) + `<section class="sc-sec ore-faq" aria-labelledby="ore-faq-h"><h2 id="ore-faq-h" class="ovk-titled">${kit.icon('help', { cls: 'ovk-heading-icon' })}Questions</h2>
${FRONT_FAQ.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('\n')}
</section>`;
        return content.replace(/<h2([^>]*)>(What OpenRe\.Stream does|Where it can stream|Restream with OBS|OBS settings)<\/h2>/g, (_, attrs, title) => `<h2${attrs} class="ovk-titled">${kit.icon('live', { cls: 'ovk-heading-icon' })}${title}</h2>`);
    }

    /**
     * A real picture of what a restream gives you (the owner, 10-22: "real screenshots and images"): the Sessions page,
     * drawn by scripts/home-pictures.js from the real page with an example stream, so the caption says it is one. A
     * phone gets the phone drawing and a wide screen the desktop one; both have their size, so nothing moves as they load.
     */
    function sessionPicture() {
        const wide = pictures.size('session-1280.webp'), phone = pictures.size('session-390.webp');
        if (!pictures.url('session-1280.webp') || !pictures.url('session-390.webp')) return '';
        return `<section class="sc-sec ore-shot" aria-labelledby="ore-shot-h"><h2 id="ore-shot-h" class="ovk-titled">${kit.icon('clock', { cls: 'ovk-heading-icon' })}What you see while you stream</h2>
<figure><picture><source media="(max-width: 640px)" srcset="${esc(pictures.url('session-390.webp'))}" width="${phone.width}" height="${phone.height}"><img src="${esc(pictures.url('session-1280.webp'))}" width="${wide.width}" height="${wide.height}" loading="lazy" decoding="async" alt="The Sessions page: one stream sent to Twitch, YouTube and Kick, live and delivering, above two earlier broadcasts that finished."></picture>
<figcaption>An example of your Sessions page: each time you go live, where it went and how it is doing. Open a session for the health of each destination.</figcaption></figure></section>`;
    }

    async function streamTable(list) {
        return kit.list(await Promise.all(list.map(async d => {
            const open = (await store.sessions.openFor(d.id))[0];
            const sub = open ? (open.rerun ? 'A rerun plays now' : 'Live now') : 'Ready for your next broadcast';
            return kit.row({ href: '/streams/' + d.id, mark: kit.icon('live'), title: d.title, sub, meta: d.state, badge: open ? kit.badge(open.rerun ? 'rerun' : open.state, open.rerun ? '' : 'live') : '' });
        })));
    }

    router.get('/streams', async (req, res) => {
        if (!needUser(req, res, 'Create a stream, copy its RTMP server and key for OBS, or use OpenVibe.Live to go live from your browser, and send it to every destination.', { title: 'Sign in to set up your streams', status: 401 })) return;
        const list = await store.definitions.list({ owner_subject: req.caller.subject });
        page(req, res, {
            title: 'Streams', canonicalPath: '/streams',
            body: `${kit.pageHead({ title: 'Streams', icon: 'live', back: { href: '/', label: 'Home' }, lede: 'Set up once. Send your next stream everywhere.', actions: [{ href: '#new-stream', icon: 'plus', label: 'New stream' }] })}${req.query.deleted ? '<div class="flash" role="status">Deleted. Its ingest keys no longer work.</div>' : ''}${list.length ? await streamTable(list) : cards.emptyStreams()}
<div class="card" id="new-stream"><h2 class="ovk-titled">${kit.icon('plus', { cls: 'ovk-heading-icon' })}New stream</h2>${form(req, '/streams', `
<label>Title</label><input type="text" name="title" maxlength="140" required>
${whereItGoes(null)}
<div class="ore-live-only"><div class="row"><div><label>Recording</label><select name="recording_mode"><option value="vod">Record a VOD</option><option value="clips">Clips only</option><option value="none">Do not record</option></select></div>
<div><label>Recording visibility</label><select name="recording_visibility"><option>public</option><option>unlisted</option><option>private</option></select></div></div>
<label><input type="checkbox" name="show_on_live" value="1" checked> Show it live on my OpenVibe Live channel too</label></div>
<button type="submit">Create stream</button><p class="muted">The ingest key is shown once, on the next page.</p>`)}</div>`,
        });
    });

    /** Where the stream shows on OpenVibe Live, or why it does not (the outcome of liveLink.link). */
    function liveNote(live) {
        if (!live) return '';
        if (live.linked) return `<div class="card"><p><strong>OpenVibe Live is on.</strong> When you go live, this stream also shows on ${httpUrl(live.channel_url) ? `<a href="${esc(live.channel_url)}">${esc(live.channel_url.replace(/^https?:\/\//, ''))}</a>` : 'your OpenVibe Live channel'}, with chat, clips and VODs. Switch it off in the stream's settings.</p></div>`;
        return `<div class="flash bad">${esc(live.reason || 'OpenVibe Live did not link this stream.')}</div>`;
    }

    /**
     * The choice between a normal stream and one that records only to the owner's videos (record_to 'videos', plan
     * 2026-10-22 §3 D1). Choosing "record only" hides the fields that only a stream going out uses (CSS :has, no
     * script); the server forces them anyway.
     */
    function whereItGoes(recordTo) {
        const option = (value, title, text) => `<label class="ore-option"><input type="radio" name="record_to" value="${value}"${(recordTo || '') === value ? ' checked' : ''}><span><strong>${title}</strong><span class="muted">${text}</span></span></label>`;
        return `<fieldset class="ore-choice"><legend>Where it goes</legend><div class="ore-options">
${option('', 'Go live', 'Restream to your destinations, and to your OpenVibe Live channel if you like. The recording follows the settings below.')}
${option('videos', 'Record only, to my videos', `Nothing goes live. Each session is recorded privately to your <a href="${esc(config.videoUrl)}/me/videos">OpenVibe.Video</a>, where the AI edit adds captions, chapters and a summary and can cut an edited copy.`)}
</div></fieldset>`;
    }

    /** What a record-only stream does, on its pages. */
    function recordNote(d) {
        if (d.record_to !== 'videos') return '';
        return `<div class="card"><p><span class="pill ok">record only</span> Each session is recorded privately to <a href="${esc(config.videoUrl)}/me/videos">your videos on OpenVibe.Video</a>, where the AI edit is one click away. Nothing goes live: OpenVibe Live and your restream destinations stay off until you switch this back in Settings.</p></div>`;
    }

    async function keyPage(req, res, definition, key, heading, live = null) {
        const ep = await store.definitions.ingestEndpoints(definition);
        res.set('Cache-Control', 'no-store');
        page(req, res, {
            title: heading, canonicalPath: `/streams/${definition.id}`,
            body: `${kit.pageHead({ title: heading, icon: 'key', back: { href: '/streams', label: 'Streams' } })}
<div class="card"><p><strong>Copy the key now.</strong> OpenRe.Stream stores only a hash of it; this page is the only time it is shown.</p>
<label>Server (OBS: Settings → Stream → Custom)</label><code class="secret">${esc(ep.rtmp ? ep.rtmp.url : '')}</code>
<label>Stream key</label><code class="secret">${esc(key.key)}</code></div>
${liveNote(live)}${recordNote(definition)}
<p><a href="/streams/${esc(definition.id)}">Continue to the stream</a></p>`,
        });
    }

    post('/streams', async (req, res) => {
        const b = req.body || {};
        const recordOnly = b.record_to === 'videos';
        const { definition, key } = await store.definitions.create({
            owner_subject: req.caller.subject, title: b.title, recording_mode: b.recording_mode,
            recording_visibility: b.recording_visibility, record_to: recordOnly ? 'videos' : null, created_by: req.caller.subject,
        });
        // OpenVibe Live on by default: the box is ticked on the form, unticking it opts out. A record-only stream never goes live.
        const live = liveLink && b.show_on_live === '1' && !recordOnly ? await liveLink.link(await store.definitions.get(definition.id)) : null;
        await keyPage(req, res, definition, key, 'Stream created', live);
    });

    router.get('/destinations', async (req, res) => {
        if (!needUser(req, res, 'Connect Twitch, YouTube, Kick or your own RTMP/SRT server, then check each destination before you go live.', { title: 'Sign in to connect your streaming destinations', status: 401 })) return;
        const definitions = await store.definitions.list({ owner_subject: req.caller.subject });
        const rows = (await Promise.all(definitions.map(async d => (await store.outputs.destinations(d.id)).map(x =>
            kit.row({ href: '/destinations/' + x.id, mark: cards.platform(shownId(x)), title: x.name || (catalogue.entry(shownId(x)) || x).name || x.platform, sub: d.title, meta: x.enabled ? 'Enabled' : 'Disabled' })
        )))).flat();
        page(req, res, { title: 'Destinations', canonicalPath: '/destinations', body: kit.pageHead({ title: 'Destinations', icon: 'link', back: { href: '/', label: 'Home' }, lede: 'Every place your streams go.', actions: [{ href: '/streams', icon: 'plus', label: 'Add a destination' }] }) + (rows.length ? kit.list(rows) : kit.empty({ icon: 'link', title: 'Choose your destinations', text: 'Open a stream to connect Twitch, YouTube, Kick or your own server.', action: { href: '/streams', icon: 'plus', label: 'Choose a stream' } })) });
    });
    router.get('/go-live', async (req, res) => {
        if (!needUser(req, res, 'Go live once and reach every place at the same time: OpenRe.Stream sends your stream from OBS or your browser to YouTube, Twitch, Kick and any RTMP server you add.')) return;
        const definitions = await store.definitions.list({ owner_subject: req.caller.subject });
        page(req, res, { title: 'Go live', canonicalPath: '/go-live', body: kit.pageHead({ title: 'Go live', icon: 'live', back: { href: '/', label: 'Home' }, lede: 'Choose your encoder, check your destinations and start broadcasting.' }) + kit.section({ title: 'From your browser', icon: 'video', body: kit.empty({ icon: 'video', text: 'Use your camera or share your screen on OpenVibe Live.', action: { href: config.liveUrl + '/broadcast', icon: 'live', label: 'Open the studio' } }) }) + kit.section({ title: 'From OBS or an encoder', icon: 'live', body: definitions.length ? await streamTable(definitions) : cards.emptyStreams() }) });
    });
    router.get('/settings', async (req, res) => {
        if (!needUser(req, res, GUEST.settings.about, { title: GUEST.settings.title, status: 401 })) return;
        page(req, res, { title: 'You', canonicalPath: '/settings', body: kit.pageHead({ title: 'You', icon: 'user', back: { href: '/', label: 'Home' }, lede: 'Your account and stream preferences.' }) + kit.section({ title: 'Stream settings', icon: 'gear', body: kit.empty({ icon: 'gear', text: 'Recording, playback and destination settings belong to each stream.', action: { href: '/streams', label: 'Manage streams', icon: 'gear' } }) }) + kit.section({ title: 'Your account', icon: 'user', body: kit.button({ href: 'https://openvibe.network/settings', label: 'Account settings', icon: 'gear', kind: 'quiet' }) + kit.button({ href: '/auth/logout', label: 'Sign out', icon: 'back', kind: 'quiet' }) }) });
    });

    router.get('/streams/:id', async (req, res) => {
        if (!needUser(req, res, GUEST.stream.about, { title: GUEST.stream.title, status: 401 })) return;
        const d = await ownDefinition(req, res, req.params.id);
        if (!d) return;
        const ep = await store.definitions.ingestEndpoints(d);
        const keys = (await store.definitions.keys(d.id)).filter(k => k.status !== 'revoked');
        const dests = await store.outputs.destinations(d.id);
        const sessions = await store.sessions.list({ definition_id: d.id, limit: 15 });
        const open = await sessions.find(s => ['starting', 'live', 'ending'].includes(s.state));
        const outputs = open ? await store.outputs.outputsOfSession(open.id) : [];
        const outFor = async (destId) => await outputs.find(o => o.destination_id === destId);
        page(req, res, {
            title: d.title, canonicalPath: `/streams/${d.id}`,
            body: `${kit.pageHead({ title: d.title, icon: 'live', back: { href: '/streams', label: 'Streams' }, actions: [...(config.whoCame.enabled ? [{ href: `/streams/${d.id}/audience`, label: 'Who came from where', icon: 'chart' }] : []), { href: '#stream-settings', label: 'Settings', icon: 'gear' }] })}${pill(d.state)}
<p class="muted mono">${esc(d.id)}${d.external_refs.length ? ` · linked to ${esc(d.external_refs.map(r => `${r.service}:${r.type}:${r.id}`).join(', '))}` : ''}</p>
${d.record_to ? recordNote(d) : liveStatus(d, req.query.live)}
<div class="card"><h2 class="ovk-titled">${kit.icon('live', { cls: 'ovk-heading-icon' })}Ingest</h2>
${ep.rtmp ? `<label>RTMP server</label><code class="secret">${esc(ep.rtmp.url)}</code>` : '<p class="muted">RTMP is not enabled for this stream.</p>'}
<table data-ovk-scroll><tr><th>Key</th><th>Status</th><th>Created</th><th>Last used</th></tr>${keys.map(k => `<tr><td class="mono">ork_…${esc(k.hint)}</td><td>${pill(k.status)}${k.grace_until ? ` until ${esc(iso(k.grace_until))}` : ''}</td><td>${esc(iso(k.created_at))}</td><td>${esc(iso(k.last_used_at))}</td></tr>`).join('') || '<tr><td colspan="4">No usable key: rotate to get one.</td></tr>'}</table>
${form(req, `/streams/${d.id}/rotate`, `<div class="row"><div><label>Old key stays valid for (seconds, 0 = revoke now)</label><input type="number" name="grace_seconds" min="0" max="604800" value="0"></div>
<div><label><input type="checkbox" name="end_sessions" value="1"> also disconnect a running session</label></div></div><button type="submit" class="danger">Rotate key</button>`, { confirm: 'Issue a new key and retire the current one?' })}
</div>
<div class="card"><h2 class="ovk-titled">${kit.icon('live', { cls: 'ovk-heading-icon' })}Now</h2>${open ? `<p>${pill(open.state)} since ${esc(iso(open.live_at || open.created_at))} on ${esc(open.worker_kind)} generation ${esc(open.worker_generation)} · <a href="/sessions/${esc(open.id)}">session</a></p>
${form(req, `/sessions/${open.id}/end`, '<button type="submit" class="danger">End session</button>', { cls: 'inline', confirm: 'Disconnect the encoder?' })}` : '<p class="muted">Offline.</p>'}</div>
${config.sources.enabled ? sourcesCard({ d, list: await store.sources.list(d.id), open, form: (action, inner, o) => form(req, action, inner, o) }) : ''}
<div class="card"><h2 class="ovk-titled">${kit.icon('link', { cls: 'ovk-heading-icon' })}Restream destinations</h2>${d.record_to ? '<p class="muted">Off while this stream records only to your videos.</p>' : ''}
${dests.length ? `<table data-ovk-scroll><tr><th>Destination</th><th>Output</th><th>Health</th><th>Actions</th></tr>${(await Promise.all(dests.map(async (x) => {
                const o = await outFor(x.id);
                return `<tr><td><strong>${esc(x.name || x.platform)}</strong> <span class="muted">${esc(x.platform)}</span><br><span class="mono">${esc(x.server_url)}</span><br><span class="muted">key ${esc(x.stream_key_hint || 'not set')}${x.stream_key_from === 'account' ? ` · from your ${esc(x.platform === 'youtube' ? 'YouTube' : x.platform === 'kick' ? 'Kick' : 'Twitch')} account` : ''}${x.enabled ? '' : ' · disabled'}${x.auto_start ? ' · auto-start' : ''}${SHAPE_WORDS[kindOf(x.shape)] ? ` · ${SHAPE_WORDS[kindOf(x.shape)]}${fitOf(x.shape) === 'blurred_sides' ? ', blurred sides' : ''}` : ''}${x.hold_reason ? ` · held: ${esc(x.hold_reason)}` : ''}${x.cooldown_ms ? ` · cooling down until ${esc(x.cooldown_until)}` : ''}</span>${x.stream_key_note ? `<br><span class="muted" role="status">${esc(x.stream_key_note)}</span>` : ''}${oldRumble(x) ? `<br><span class="muted" role="status">${OLD_RUMBLE}</span>` : ''}</td>
<td>${o ? pill(o.state) : '<span class="muted">—</span>'}</td>
<td>${o ? progressWords(o.progress) : ''}${o && o.last_error ? `<br><span class="muted">${esc(o.last_error)}</span>` : ''}${o && o.last_error === roomFullWords(config.outputs.shapesRoom) ? `<br><a class="ore-own-offer" href="${OWN_MACHINE_URL}" rel="noopener">Send it from your own machine</a>` : ''}${!o && x.last_error ? `<span class="muted">${esc(x.last_error)}</span>` : ''}</td>
<td>${form(req, `/destinations/${x.id}/test`, '<button type="submit" class="secondary">Test</button>', { cls: 'inline' })}${open && !d.record_to ? (o && ['pending', 'starting', 'live', 'error'].includes(o.state) ? form(req, `/destinations/${x.id}/stop`, '<button type="submit" class="secondary">Stop</button>', { cls: 'inline' }) : store.outputs.carries(x, open) ? form(req, `/destinations/${x.id}/start`, '<button type="submit">Start</button>', { cls: 'inline' }) : `<span class="muted">${esc(catalogue.rerunsOf(x).why)}</span> `) : ''}
<a href="/destinations/${esc(x.id)}">Edit</a>${form(req, `/destinations/${x.id}/delete`, '<button type="submit" class="danger">Delete</button>', { cls: 'inline', confirm: 'Delete this destination?' })}</td></tr>`;
            }))).join('')}</table>` : kit.empty({ icon: 'link', text: 'Add the places this stream should go below.' })}
<h3>Add a destination</h3>${form(req, `/streams/${d.id}/destinations`, destinationFields({}, { still: newestStill(sessions), where: d.run_where }))}</div>
${await chatCard(req, d, dests)}
<div class="card"><h2 class="ovk-titled" id="stream-settings">${kit.icon('gear', { cls: 'ovk-heading-icon' })}Settings</h2>${form(req, `/streams/${d.id}`, `
<label>Title</label><input type="text" name="title" maxlength="140" value="${esc(d.title)}">
${whereItGoes(d.record_to)}
<div class="row"><div class="ore-live-only"><label>Recording</label><select name="recording_mode">${['vod', 'clips', 'none'].map(m => `<option value="${m}"${d.recording_mode === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div>
<div class="ore-live-only"><label>Recording visibility</label><select name="recording_visibility">${['public', 'unlisted', 'private'].map(m => `<option${d.recording_visibility === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div>
<div class="ore-live-only"><label>Playback</label><select name="playback_visibility">${['public', 'unlisted', 'private'].map(m => `<option${d.playback_visibility === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div>
<div><label>State</label><select name="state">${['active', 'disabled'].map(m => `<option${d.state === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div></div>
<label class="ore-live-only"><input type="checkbox" name="mirror_to_live" value="1"${d.mirror_to_live ? ' checked' : ''}> Show it live on my OpenVibe Live channel too</label>
${config.hold.enabled ? holdFields(d) : ''}<button type="submit">Save</button>`)}
${form(req, `/streams/${d.id}/delete`, '<button type="submit" class="danger">Delete this stream</button>', { cls: 'ore-delete', confirm: 'Delete this stream? Its ingest keys stop working at once. Recordings already on OpenVibe.Video stay there.' })}</div>
<h2 class="ovk-titled">${kit.icon('clock', { cls: 'ovk-heading-icon' })}Sessions</h2>${await sessionTable(sessions)}`,
        });
    });

    /**
     * If the stream drops (OPENRE_HOLD, server/hold.js): how long everyone keeps a "Back in a moment" card instead of
     * losing the stream, and the card's two colours, with the card as it looks in them.
     */
    function holdFields(d) {
        const h = holdOf(d);
        const tile = (m) => `<label class="ore-option"><input type="radio" name="hold_minutes" value="${m}"${h.minutes === m ? ' checked' : ''}><span><strong>${m ? `${m} min` : 'Off'}</strong></span></label>`;
        return `<fieldset class="ore-choice ore-hold"><legend>If your stream drops</legend>
<p class="muted">Everyone watching gets a "Back in a moment" card until you are back, for up to:</p>
<div class="ore-options ore-tiles">${HOLD_MINUTES.map(tile).join('')}</div>
<div class="row"><div><label for="hold-background">Card colour</label><input type="color" id="hold-background" name="hold_background" value="${esc(h.background)}"></div>
<div><label for="hold-text">Words</label><input type="color" id="hold-text" name="hold_text" value="${esc(h.text)}"></div></div>
<p class="ore-hold-card" style="background:${esc(h.background)};color:${esc(h.text)}">Back in a moment</p></fieldset>`;
    }

    // ── Chat of the platforms (one chat everywhere): what the coordinator last saw of each, and its switches ──
    const chatQueue = createChatQueue({ db: rt.db, clock: rt.clock });
    const STATE_WORDS = { connected: ['ok', 'Connected'], reconnecting: ['error', 'Reconnecting'], stopped: ['failed', 'Stopped'] };
    async function chatCard(req, d, dests) {
        const list = dests.filter((x) => CHAT_PLATFORMS.includes(x.platform));
        // Chat places (server/chat/places.js) go beside the destinations, with the same switch as their API.
        const places = config.chat.enabled && config.chat.relayOut ? await store.chatPlaces.list(d.id) : [];
        if (!list.length && !places.length) return '';
        // The coordinator writes each chat's status every second or so while it reads it; older means nobody reads it now.
        const seen = new Map((await chatQueue.statusOf(d.id)).filter((s) => rt.clock.now() - s.updated_at < 30000).map((s) => [s.destination_id, s]));
        const name = (x) => (PLATFORMS.find((p) => p.id === x.platform) || catalogue.entry(x.platform) || {}).name || x.platform;
        const option = (x, field, title, sub, can) => `<label class="ore-option"><input type="checkbox" name="${field}" value="1"${x[field] ? ' checked' : ''}${can ? '' : ' disabled'}><span><strong>${title}</strong><span class="muted">${can ? sub : 'Not possible here yet.'}</span></span></label>`;
        const rows = list.map((x) => {
            const s = seen.get(x.id) || {};
            const [cls, word] = s.read ? STATE_WORDS[s.read.state] || ['pending', s.read.state]
                : s.write && s.write.state === 'error' ? ['error', 'Not writing']
                    // Listed for OpenVibe's own lines alone: "Writing" once lines went there, not before.
                    : s.write && (x.chat_write || s.write.written > 0) ? ['ok', 'Writing'] : ['pending', 'Not connected'];
            const errors = [s.read && s.read.last_error, s.write && s.write.last_error].filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
            const writeNote = x.platform === 'twitch' ? 'Lines from other chats go here, as your account. Twitch\'s simulcast guideline is reported to forbid bringing other platforms\' chat in.'
                : x.platform === 'owncast' ? (x.has_chat_token ? 'Lines from other chats go here, with the access token you pasted on this destination.' : 'Lines from other chats go here once you paste an access token from Owncast\'s admin on this destination.')
                    : x.platform === 'zap-stream' ? 'Lines from other chats go here, signed by your own Nostr signer once you connect Nostr in Go live with chat allowed.'
                        : 'Lines from other chats go here, as your account.';
            const readNote = x.platform === 'rumble' && !x.has_chat_url ? 'This chat\'s lines show on OpenVibe once you paste its Live Stream API address on this destination.' : 'This chat\'s lines show on OpenVibe.';
            return `<div class="ore-chat-one"><p><strong>${esc(x.name || name(x))}</strong> <span class="pill ${cls}">${esc(word)}</span>${s.read ? ` <span class="muted">${esc(s.read.lines_a_minute)} lines a minute</span>` : ''}</p>
${errors.length ? `<p class="muted">Last error: ${esc(errors[0].text)} (${esc(iso(Date.parse(errors[0].at)))})</p>` : ''}
${form(req, `/destinations/${x.id}/chat`, `<div class="ore-options">${option(x, 'chat_read', 'Read', readNote, readsFor(config).includes(x.platform))}${option(x, 'chat_write', 'Write', writeNote, WRITES.includes(x.platform))}</div><button type="submit">Save</button>`)}</div>`;
        });
        const placeRows = places.map((x) => placeRow(x, seen.get(x.id) || {}));
        const off = [!config.chat.enabled && 'Reading chats', !config.chat.relayOut && 'writing into them'].filter(Boolean);
        const connect = config.chat.enabled && config.chat.relayOut ? connectLine([...seen.values()].filter((s) => s.write).map((s) => ({ platform: s.platform, connect: s.write.connect }))) : null;
        return `<div class="card ore-chat"><h2 class="ovk-titled" id="chat">${kit.icon('chat', { cls: 'ovk-heading-icon' })}Chat</h2>
<p class="muted">One chat everywhere: each platform's chat can show on OpenVibe, and take the lines of the others.${off.length ? ` ${esc(off.join(' and '))} ${off.length > 1 ? 'are' : 'is'} off on this server for now.` : ''}</p>${connect ? `<div class="flash bad" role="status">${esc(connect)}</div>` : ''}${rows.join('')}${placeRows.length ? `<h3>Chat places</h3>${placeRows.join('')}` : ''}</div>`;
    }

    /**
     * One chat place: whether it is read and written now, and its `read` line as the coordinator last saw it (a bot in
     * privacy mode, another program reading the bot), or what to paste again. Never the secret: only its last 4.
     */
    function placeRow(x, s) {
        const telegram = x.platform === 'telegram';
        const [cls, word] = x.state === 'connect_again' ? ['error', 'Connect again'] : !x.on ? ['pending', 'Off']
            : s.read ? STATE_WORDS[s.read.state] || ['pending', s.read.state]
                : s.write && s.write.state === 'error' ? ['error', 'Not writing'] : s.write ? ['ok', 'Writing'] : ['pending', 'Not connected'];
        const now = x.state === 'connect_again' ? x.message : s.read && s.read.error ? s.read.error : null;
        const errors = [s.read && s.read.last_error, s.write && s.write.last_error].filter((e) => e && e.text !== now).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        const secret = `${telegram ? 'Bot token' : 'Webhook'} …${x.hint || ''}${telegram && x.room ? ` · chat ${x.room}` : ''}`;
        const note = telegram ? 'Lines from other chats go here as your bot, and this group\'s lines show on OpenVibe.'
            : 'Lines from other chats go here through the channel\'s webhook.';
        return `<div class="ore-chat-one"><p><strong>${esc(x.name)}</strong> <span class="muted">${telegram ? 'Telegram' : 'Discord'}</span> <span class="pill ${cls}">${esc(word)}</span>${s.read ? ` <span class="muted">${esc(s.read.lines_a_minute)} lines a minute</span>` : ''}</p>
<p class="muted">${esc(secret)}. ${esc(note)}</p>${now ? `<p role="status">${esc(now)}</p>` : ''}
${errors.length ? `<p class="muted">Last error: ${esc(errors[0].text)} (${esc(iso(Date.parse(errors[0].at)))})</p>` : ''}</div>`;
    }

    /** The stream page's OpenVibe Live line: where it shows, that it is off, or why switching it on failed. */
    function liveStatus(d, failed) {
        const slot = liveLink ? liveLink.slotOf(d) : null;
        const reason = failed && LIVE_REASONS[failed];
        const flash = failed ? `<div class="flash bad">${esc(reason || 'OpenVibe Live did not link this stream.')}</div>` : '';
        if (d.mirror_to_live && slot) return `${flash}<p><span class="pill live">on</span> OpenVibe Live: sessions show on ${httpUrl(slot.label) ? `<a href="${esc(slot.label)}">${esc(String(slot.label).replace(/^https?:\/\//, ''))}</a>` : 'your OpenVibe Live channel'}.</p>`;
        return `${flash}<p class="muted">OpenVibe Live is off for this stream: switch it on in Settings.</p>`;
    }

    /**
     * The destination form (plan new 66, scoped destination setup): the platform as tiles with its mark, then only the
     * key. The server is filled in for a platform with one usual ingest (shown as the placeholder), the channel is asked
     * for only where the platform has one, and the rarely needed settings (quality, SRT) fold into Advanced. What a
     * platform keeps for itself (its recording and visibility) is said, not offered as a switch we cannot work.
     */
    function destinationFields(x, around = {}) {
        const sel = (name, opts, cur, id) => `<select id="${id}" name="${name}">${opts.map(o => `<option${o === cur ? ' selected' : ''}>${o}</option>`).join('')}</select>`;
        const cur = x.id ? shownId(x) : 'twitch';
        const picker = platformPicker(cur, config.outputs);
        const channelLabels = DESTINATIONS.filter((p) => p.channel).map((p) => `${p.name}: ${p.channel}`).join(' · ');
        const advancedOpen = (x.quality_preset && x.quality_preset !== 'auto') || x.srt_latency_ms || x.has_srt_passphrase;
        // An edit form posts back what it was shown (from_*), so a save sent again (a double click, a retry after a
        // timeout) is judged against what the owner saw, not against what the first save already wrote.
        const shown = x.id ? `<input type="hidden" name="from_platform" value="${esc(cur)}"><input type="hidden" name="from_server" value="${esc(x.server_url || '')}"><input type="hidden" name="from_channel" value="${esc(x.channel_ref || '')}">` : '';
        return `${shown}${picker}
<label for="dest-name">Name</label><input type="text" id="dest-name" name="name" maxlength="80" value="${esc(x.name || '')}" placeholder="Shown only to you">
<label for="dest-key">Stream key ${x.id ? '(leave empty to keep the stored key)' : ''}</label><input type="password" id="dest-key" name="stream_key" autocomplete="off" maxlength="512">
<label for="dest-server">Server URL (rtmp://, rtmps:// or srt://)</label><input type="text" id="dest-server" name="server_url" maxlength="2048" value="${esc(x.server_url || '')}" placeholder="Empty: the usual server" aria-describedby="dest-server-hint">
<p class="muted" id="dest-server-hint">Empty uses the platform's nearest server, such as Twitch rtmps://live.twitch.tv/app or YouTube rtmp://a.rtmp.youtube.com/live2. Where the platform has none to share (Kick, TikTok …), paste the URL from the page with your key. When you switch platform, the old platform's server and channel are cleared; the URL of your own server is kept.</p>
<div id="dest-near" hidden><label for="dest-region">Server near</label><select id="dest-region"></select></div>
<label for="dest-channel">Channel (optional, for viewer counts and chat)</label><input type="text" id="dest-channel" name="channel_ref" maxlength="1000" value="${esc(x.channel_ref || '')}" autocomplete="off" aria-describedby="dest-channel-hint">
<p class="muted" id="dest-channel-hint">${esc(channelLabels)}. Not used for your own server.</p>
<label for="dest-chat-token">Owncast access token (optional, to write in its chat${x.has_chat_token ? '; empty keeps the one you saved' : ''})</label><input type="password" id="dest-chat-token" name="chat_token" autocomplete="off" maxlength="200" aria-describedby="dest-chat-token-hint">
<p class="muted" id="dest-chat-token-hint">Owncast only: make one in its admin under Integrations, Access tokens, allowed to send chat messages. Other chats' lines then go there.</p>
<label for="dest-chat-url">Rumble Live Stream API address (optional, to read its chat${x.has_chat_url ? '; empty keeps the one you saved' : ''})</label><input type="password" id="dest-chat-url" name="chat_url" autocomplete="off" maxlength="2000" aria-describedby="dest-chat-url-hint">
<p class="muted" id="dest-chat-url-hint">Rumble only: make one on rumble.com/account/livestream-api and paste it here. It is kept secret and used only to read your chat.</p>
${x.has_chat_url ? '<div class="ore-options"><label class="ore-option"><input type="checkbox" name="chat_url_remove" value="1"><span><strong>Remove the saved address</strong><span class="muted">Its chat is then no longer read here. A new address pasted above wins.</span></span></label></div>' : ''}
${config.captions.enabled ? captionFields(x) : ''}
${shapeFields(x, around)}
${kit.fold({ title: 'Advanced', meta: 'quality and SRT', open: Boolean(advancedOpen), body: `<div class="row"><div><label for="dest-quality">Quality (only used when re-encoding)</label>${sel('quality_preset', ['auto', 'low', 'medium', 'high', 'ultra', 'source'], x.quality_preset || 'auto', 'dest-quality')}</div>
<div><label for="dest-srt-latency">SRT latency (ms)</label><input type="number" id="dest-srt-latency" name="srt_latency_ms" min="20" max="8000" value="${esc(x.srt_latency_ms || '')}"></div>
<div><label for="dest-srt-pass">SRT passphrase ${x.id ? '(empty = keep)' : ''}</label><input type="password" id="dest-srt-pass" name="srt_passphrase" autocomplete="off" maxlength="79"></div></div>` })}
<label><input type="checkbox" name="enabled" value="1"${x.enabled === false ? '' : ' checked'}> enabled</label>
<label><input type="checkbox" name="auto_start" value="1"${x.auto_start === false ? '' : ' checked'}> start automatically when the stream goes live</label>
<p class="muted">An enabled destination needs its stream key. To save one without a key, untick enabled: it is kept as a draft and never starts.</p>
<p class="muted">Recording and visibility on Twitch, YouTube and Kick follow your settings there: OpenRe.Stream sends the video and does not change them.</p>
<button type="submit">${x.id ? 'Save destination' : 'Add destination'}</button><script>${PICKER_SCRIPT}</script>`;
    }

    /**
     * Captions on this place (OPENRE_CAPTIONS, docs/captions.md): the switch, the language of the lines, and for YouTube's
     * POST way its captions address (a secret: never shown again, empty keeps it).
     */
    function captionFields(x) {
        const saved = x.has_captions_url ? '; empty keeps the one you saved' : '';
        return `<fieldset class="ore-choice"><legend>Captions</legend><div class="ore-options"><label class="ore-option"><input type="checkbox" name="captions" value="1"${x.captions ? ' checked' : ''}><span><strong>Show captions here</strong><span class="muted">What you say, as text on this place, if it takes captions (Twitch and YouTube do). On: from the next time this place starts. Off: within seconds.</span></span></label></div>
<label for="dest-captions-lang">Language of the captions</label><input type="text" id="dest-captions-lang" name="captions_lang" maxlength="20" value="${esc(x.captions_lang || '')}" placeholder="en" autocomplete="off" aria-describedby="dest-captions-lang-hint">
<p class="muted" id="dest-captions-lang-hint">A code such as en, es or pt-BR. Inside the video only Latin letters show.</p>
<label for="dest-captions-url">YouTube captions address (optional${saved})</label><input type="password" id="dest-captions-url" name="captions_url" autocomplete="off" maxlength="2000" aria-describedby="dest-captions-url-hint">
<p class="muted" id="dest-captions-url-hint">YouTube only. In Studio set captions to "POST captions to URL" and paste the address here; it is kept secret. Without it, captions go inside the video: set Studio to "Embedded 608/708".</p>
${x.has_captions_url ? '<div class="ore-options"><label class="ore-option"><input type="checkbox" name="captions_url_remove" value="1"><span><strong>Remove the saved address</strong><span class="muted">Captions then go inside the video. A new address pasted above wins.</span></span></label></div>' : ''}</fieldset>`;
    }

    /**
     * The picture this place gets (01-01, "the right version for each place"): as it is, upright or square, and for the
     * two cut ones where the crop sits, moved once with the slider over a picture of the frame. As it is hides the
     * slider (CSS only); the little script only moves the frame while the slider is dragged.
     */
    function shapeFields(x, around = {}) {
        const cur = SHAPE_WORDS[kindOf(x.shape)] ? kindOf(x.shape) : 'as_is';
        const at = x.crop_x != null && Number.isInteger(Number(x.crop_x)) ? Number(x.crop_x) : 50;
        const options = [['as_is', 'As it is', 'The picture you send, untouched.'], ['upright', 'Upright 9:16', 'For TikTok, Shorts and Reels.'], ['square', 'Square 1:1', 'For feeds that show squares.']];
        return `<fieldset class="ore-choice ore-shape"><legend>Picture</legend><div class="ore-options">${options.map(([v, name, hint]) => `<label class="ore-option"><input type="radio" name="shape" value="${v}"${v === cur ? ' checked' : ''}><span><strong>${name}</strong><span class="muted">${hint}</span></span></label>`).join('')}</div>
${config.outputs.shapes ? fitFields(x) + frameFields(x, around) : `<div class="ore-crop"><label for="dest-crop">Where the crop sits</label><div class="ore-crop-frame" aria-hidden="true" style="--x:${at}"><span></span></div>
<input type="range" id="dest-crop" name="crop_x" min="0" max="100" step="1" value="${at}" aria-describedby="dest-crop-hint">
<p class="muted" id="dest-crop-hint">Drag it over what matters, like your camera. Upright and square are encoded again on our server.</p></div><script>${CROP_SCRIPT}</script>`}</fieldset>`;
    }

    /**
     * With OPENRE_SHAPES: the newest still of the stream with the shape's frame on it to drag, what the place gets beside
     * it, and one line on what it costs and where it is made. `around`: { still (its address), where (the stream's) }.
     */
    function frameFields(x, { still = null, where = 'server' } = {}) {
        const n = (v, d) => (v != null && Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 100 ? Number(v) : d);
        const cx = n(x.crop_x, 50);
        const cy = x.shape && typeof x.shape === 'object' ? n(Math.round(Number(x.shape.y) * 100), 50) : 50;
        const src = /^https?:\/\/[^\s"'<>]+$/.test(String(still || '')) ? esc(still) : '';
        const pic = src ? `<img src="${src}" alt="" draggable="false" decoding="async">` : '<span class="muted">Your picture shows here once you have been live.</span>';
        const costs = where === 'own'
            ? 'Free. Your own machine makes this shape with OpenVibe.Link; there it has no limit but your machine.'
            : `Free. Our server makes this shape once for all your places with the same shape and size, up to ${config.outputs.shapesRoom} shapes at once.`;
        return `<div class="ore-crop ore-frame" style="--x:${cx};--y:${cy}"><p class="ore-frame-label" id="dest-frame-label">Where the crop sits</p>
<div class="ore-frame-pair"><div class="ore-frame-still">${pic}<span class="ore-frame-box" role="slider" tabindex="0" aria-labelledby="dest-frame-label" aria-describedby="dest-frame-hint" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${cx}"></span></div>
<div class="ore-frame-result" aria-hidden="true">${src ? `<img src="${src}" alt="" draggable="false" decoding="async">` : ''}</div></div>
<input type="hidden" name="crop_x" value="${cx}"><input type="hidden" name="crop_y" value="${cy}">
<p class="muted" id="dest-frame-hint">Drag the frame over what matters, like your camera, or move it with the arrow keys. Beside it: what this place gets.</p></div>
<p class="ore-shape-cost" id="dest-shape-cost">${esc(costs)}</p><script>${FRAME_SCRIPT}</script>`;
    }

    /** With OPENRE_SHAPES: how the picture fills the shape, and the line proposing the shape the platform likes. */
    function fitFields(x) {
        const fit = fitOf(x.shape);
        const options = [['crop', 'Cut to fit', 'Only the part you place shows.'], ['blurred_sides', 'Blurred sides', 'All of it, over a blurred copy.']];
        return `<p class="ore-shape-hint" id="dest-shape-hint" role="status" hidden><span></span> <button type="button" class="secondary">Use upright</button></p>
<div class="ore-fit"><div class="ore-options">${options.map(([v, name, hint]) => `<label class="ore-option"><input type="radio" name="shape_fit" value="${v}"${v === fit ? ' checked' : ''}><span><strong>${name}</strong><span class="muted">${hint}</span></span></label>`).join('')}</div></div><script>${SHAPE_HINT_SCRIPT}</script>`;
    }

    /**
     * Form fields to store input. An empty server takes the platform's usual one; the store still checks every URL.
     * `stored` is the destination being edited (its row). When the edit switches platform, the server and channel the
     * form still shows from the old platform are not carried over: an unchanged server of the old platform (or another
     * platform's usual one) becomes the new platform's usual server, or empty so Kick asks for its own, and an unchanged
     * channel is cleared. Switching to or from your own server (custom) keeps its URL, unless the new platform does not
     * take its transport (an SRT server for Twitch, plain RTMP for Kick). A value changed in the same save stays, and on
     * the same platform every value is kept as posted. "Switched" and "unchanged" are measured against what the form
     * showed (from_platform, from_server, from_channel), so the same save sent twice gives the same row; a form without
     * them (a page from the previous release) is measured against the stored row.
     * An enabled destination needs a stream key (posted now, or already stored); without one it is refused unless the
     * owner unticks enabled and so saves it as a draft, which never starts. On edit a key that is empty or only spaces
     * keeps the stored key.
     */
    // A place saved as custom is named after it when the owner gives no name; on a switch, that name follows the place.
    function placeName(name, p, from) {
        if (from && name === (catalogue.entry(from) || {}).name) name = '';
        return name || (p && p.store === 'custom' && p.id !== 'custom' ? p.name : name);
    }
    function destInput(b, { stored = null } = {}) {
        const editing = Boolean(stored);
        const platform = b.platform || (stored && stored.platform);
        const p = platformOf(platform, config.outputs);
        const fromForm = editing && typeof b.from_platform === 'string';
        const shown = !editing ? null : fromForm
            ? { platform: b.from_platform, server: String(b.from_server || ''), channel: String(b.from_channel || '') }
            // A form without from_* is from a release before the catalogue: it showed the stored platform (twitch, youtube,
            // kick or custom), never the place a custom server belongs to, so a Castr server kept on "custom" is no switch.
            : { platform: stored.platform, server: String(stored.server_url || ''), channel: String(stored.channel_ref || '') };
        const switched = editing && Boolean(b.platform) && b.platform !== shown.platform;
        let server = String(b.server_url || '').trim();
        // The old server is dropped on a switch only when it is the old platform's (not your own server's), another
        // platform's usual one, or your own server's on a transport the new platform does not take; never for your own
        // server, which takes any URL. Dropping more would leave no way to keep a right URL: the form posts it back
        // unchanged, so retyping it would be dropped again on every save.
        const unchanged = Boolean(shown) && server === shown.server;
        if (switched && b.platform !== 'custom' && ((unchanged && (shown.platform !== 'custom' || !takesServer(b.platform, server)))
            || othersServer(b.platform, server))) server = '';
        server = server || (p && p.server) || '';
        let channel = b.channel_ref;
        if (switched && channel !== undefined && String(channel).trim().toLowerCase() === shown.channel.trim().toLowerCase()) channel = '';
        const out = {
            platform: p ? p.store : b.platform, name: placeName(b.name, p, switched && shown.platform), server_url: server, quality_preset: b.quality_preset,
            enabled: b.enabled === '1', auto_start: b.auto_start === '1',
            srt_latency_ms: b.srt_latency_ms === '' || b.srt_latency_ms == null ? null : b.srt_latency_ms,
        };
        // A form from before shapes posts neither: the stored shape stays.
        // With OPENRE_SHAPES the store takes the shape object; its y only from the frame's crop_y, so a y set in the API stays.
        if (b.shape !== undefined && config.outputs.shapes) out.shape = { kind: b.shape === 'as_is' ? 'same' : b.shape, ...(b.shape_fit !== undefined ? { fit: b.shape_fit } : {}) };
        else if (b.shape !== undefined) out.shape = b.shape;
        // The frame's place up and down (0 to 100), as the shape's y; anything else leaves y as it is.
        if (out.shape && typeof out.shape === 'object' && /^\d{1,3}$/.test(String(b.crop_y ?? '')) && Number(b.crop_y) <= 100) out.shape.y = Number(b.crop_y) / 100;
        if (b.crop_x !== undefined) out.crop_x = b.crop_x;
        if (channel !== undefined) out.channel_ref = p && p.channel ? channel : '';
        else if (switched) out.channel_ref = '';
        // On edit an empty key keeps the stored one, and so does a key of only spaces (the form posts it as typed): it
        // is no key, and passing it on would let the store trim it to nothing and erase the stored key.
        if (!editing || String(b.stream_key || '').trim()) out.stream_key = b.stream_key || '';
        if (!editing || b.srt_passphrase) out.srt_passphrase = b.srt_passphrase || '';
        // An Owncast token as the key: empty keeps the stored one; only an Owncast destination keeps one.
        if (String(b.chat_token || '').trim() && out.platform === 'owncast') out.chat_token = b.chat_token;
        // Rumble's Live Stream API address the same way: empty keeps it; only a Rumble destination keeps one. "Remove
        // the saved address" clears it, unless a new one is pasted in the same save.
        if (String(b.chat_url || '').trim() && out.platform === 'rumble') out.chat_url = b.chat_url;
        else if (b.chat_url_remove === '1' && editing && out.platform === 'rumble') out.chat_url = null;
        // Captions (OPENRE_CAPTIONS): a form from before them posts no language, so what is saved stays.
        if (config.captions.enabled && b.captions_lang !== undefined) {
            Object.assign(out, { captions: b.captions === '1', captions_lang: b.captions_lang });
            if (String(b.captions_url || '').trim() && out.platform === 'youtube') out.captions_url = b.captions_url;
            else if (b.captions_url_remove === '1' && editing) out.captions_url = null;
        }
        const hasKey = Boolean(String(out.stream_key || '').trim()) || Boolean(editing && stored.stream_key_enc);
        if (out.enabled && !hasKey) {
            throw new StoreError(400, 'openre.destination_incomplete', 'Paste the stream key to save an enabled destination, or untick enabled to keep it as a draft that never starts.');
        }
        return out;
    }

    /** The newest picture of a stream: its sessions' thumbnails, newest first. */
    function newestStill(list) {
        const s = (list || []).find((x) => x.thumbnail_url);
        return s ? s.thumbnail_url : null;
    }

    async function sessionTable(list) {
        if (!list.length) return cards.emptySessions();
        return `<div class="ore-session-grid">${(await Promise.all(list.map(async s => {
            const definition = await store.definitions.get(s.definition_id);
            const outputs = await store.outputs.outputsOfSession(s.id);
            const destinations = await Promise.all(outputs.map(o => store.outputs.getDestination(o.destination_id)));
            return cards.session(s, definition, outputs, destinations);
        }))).join('')}</div>`;
    }

    // Who came from where (server/ui/audience.js): a stream of the last 30 days (?session=, else the newest) and the days.
    router.get('/streams/:id/audience', async (req, res) => {
        if (!needUser(req, res, GUEST.audience.about, { title: GUEST.audience.title, status: 401 })) return;
        const d = await ownDefinition(req, res, req.params.id);
        if (!d) return;
        const head = { title: 'Who came from where', icon: 'chart', back: { href: `/streams/${d.id}`, label: d.title } };
        if (!config.whoCame.enabled) return page(req, res, { title: head.title, body: kit.pageHead({ ...head, lede: 'This is not switched on here yet.' }) }, 404);
        const tz = zoneOf(req.query.tz) || 'UTC';
        const days = await streamAudience(rt.db, d, { days: 30, tz, now: rt.clock.now() });
        const pick = days.sessions.find((x) => x.session_id === req.query.session) || days.sessions[0];
        const s = pick ? await store.sessions.get(pick.session_id) : null;
        const one = s ? await sessionAudience(rt.db, s, rt.clock.now()) : null;
        return page(req, res, { title: `${head.title}: ${d.title}`, canonicalPath: `/streams/${d.id}/audience`, body: audiencePage({ d, one, days, tz, askedTz: req.query.tz }) });
    });

    post('/streams/:id', async (req, res) => {
        const d = await ownDefinition(req, res, req.params.id);
        if (!d) return;
        const b = req.body || {};
        // Record only wins: the fields it hides are still posted, and the store sets them for a record-only stream.
        const recordTo = b.record_to === 'videos' ? 'videos' : null;
        const want = b.mirror_to_live === '1' && !recordTo;
        // The hold is on the form only while OPENRE_HOLD is on (holdFields).
        const hold = b.hold_minutes !== undefined ? { minutes: b.hold_minutes, background: b.hold_background, text: b.hold_text } : undefined;
        await store.definitions.update(d.id, { title: b.title, recording_mode: b.recording_mode, recording_visibility: b.recording_visibility, playback_visibility: b.playback_visibility, state: b.state, record_to: recordTo, mirror_to_live: want && liveLink ? undefined : want, hold });
        if (want && liveLink) {
            // Switching it on gets the Live slot first; refused, it stays off and the page says why.
            const r = await liveLink.link(await store.definitions.get(d.id));
            if (!r.linked) return res.redirect(303, `/streams/${d.id}?live=${encodeURIComponent(r.code)}`);
        }
        res.redirect(303, `/streams/${d.id}`);
    });

    // Delete (12-09, Codex's walk: a stream could be disabled but never removed): the same archive as DELETE /api/v1/streams/:id.
    // Its keys are revoked at once; a live stream is refused until its session ends.
    post('/streams/:id/delete', async (req, res) => {
        const d = await ownDefinition(req, res, req.params.id);
        if (!d) return;
        await store.definitions.archive(d.id);
        res.redirect(303, '/streams?deleted=1');
    });

    post('/streams/:id/rotate', async (req, res) => {
        const d = await ownDefinition(req, res, req.params.id);
        if (!d) return;
        const r = await store.definitions.rotateKey(d.id, { grace_seconds: Number(req.body.grace_seconds) || 0, rotated_by: req.caller.subject });
        if (req.body.end_sessions === '1') for (const s of await store.sessions.openFor(d.id)) await store.sessions.requestEnd(s.id, `key_rotation:${req.caller.subject}`);
        await keyPage(req, res, await store.definitions.get(d.id), r.key, 'New ingest key');
    });

    // The Sources card (server/ui/sources.js): the same store rules as /api/v1/streams/:id/sources, back to the card.
    async function ownSource(req, res) {
        const d = config.sources.enabled ? await ownDefinition(req, res, req.params.id) : (notFound(req, res, 'stream'), null);
        if (!d || !req.params.source) return d && { d };
        const s = await store.sources.row(req.params.source);
        if (!s || s.definition_id !== d.id) return void notFound(req, res, 'stream');
        return { d, s };
    }
    const toCard = (res, d) => res.redirect(303, `/streams/${d.id}#sources`);
    const autoOf = (b) => (b.auto === 'when_nobody_is_live' ? 'when_nobody_is_live' : 'manual');
    post('/streams/:id/sources', async (req, res) => {
        const o = await ownSource(req, res);
        if (!o) return;
        const b = req.body || {};
        await store.sources.add(o.d, { kind: b.kind, url: b.url, name: b.name, auto: autoOf(b) });
        toCard(res, o.d);
    });
    post('/streams/:id/sources/:source', async (req, res) => {
        const o = await ownSource(req, res);
        if (!o) return;
        await store.sources.change(o.s.id, { auto: autoOf(req.body || {}) });
        toCard(res, o.d);
    });
    for (const [verb, act] of [['start', (id) => store.sources.want(id, true)], ['stop', (id) => store.sources.want(id, false)], ['delete', (id) => store.sources.remove(id)]]) {
        post(`/streams/:id/sources/:source/${verb}`, async (req, res) => {
            const o = await ownSource(req, res);
            if (!o) return;
            await act(o.s.id);
            toCard(res, o.d);
        });
    }

    post('/streams/:id/destinations', async (req, res) => {
        const d = await ownDefinition(req, res, req.params.id);
        if (!d) return;
        await store.outputs.createDestination(d.id, destInput(req.body || {}));
        res.redirect(303, `/streams/${d.id}`);
    });

    router.get('/destinations/:id', async (req, res) => {
        if (!needUser(req, res, GUEST.destination.about, { title: GUEST.destination.title, status: 401 })) return;
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        const x = store.outputs.publicDest(own.dest);
        const logs = await store.outputs.logsOfDestination(x.id, 50);
        page(req, res, {
            title: `Destination ${x.name || x.platform}`, canonicalPath: `/destinations/${x.id}`,
            body: `${kit.pageHead({ title: x.name || x.platform, icon: 'link', back: { href: '/streams/' + own.definition.id, label: own.definition.title }, lede: 'Connection settings and delivery history.' })}
${oldRumble(x) ? '<div class="flash" role="status"><strong>Is this Rumble?</strong> It was saved before Rumble had its own place here. Pick Rumble below and save: then you can paste its Live Stream API address, and its chat shows on OpenVibe.</div>' : ''}
<div class="card">${form(req, `/destinations/${x.id}`, destinationFields(x, config.outputs.shapes ? { still: newestStill(await store.sessions.list({ definition_id: own.definition.id, limit: 15 })), where: own.definition.run_where } : {}))}</div>
<h2 class="ovk-titled">${kit.icon('list', { cls: 'ovk-heading-icon' })}Log</h2>${logs.length ? `<table data-ovk-scroll><tr><th>When</th><th>Level</th><th>Message</th></tr>${logs.map(l => `<tr><td>${esc(iso(l.at))}</td><td>${pill(l.level === 'error' ? 'failed' : l.level === 'warn' ? 'error' : 'ok')}</td><td class="mono">${esc(l.message)}</td></tr>`).join('')}</table>` : '<p class="muted">Nothing logged yet.</p>'}`,
        });
    });

    post('/destinations/:id', async (req, res) => {
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        await store.outputs.updateDestination(own.dest.id, destInput(req.body || {}, { stored: own.dest }));
        res.redirect(303, `/streams/${own.definition.id}`);
    });

    // The chat switches of one destination (the stream page's Chat card); a switch the platform cannot have keeps its value.
    post('/destinations/:id/chat', async (req, res) => {
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        // Staff may look, not switch: writing in a chat is done as the streamer's own accounts.
        if (own.definition.owner_subject !== req.caller.subject) return notFound(req, res, 'destination');
        const p = own.dest.platform;
        const change = {};
        if (readsFor(config).includes(p)) change.chat_read = req.body.chat_read === '1';
        if (WRITES.includes(p)) change.chat_write = req.body.chat_write === '1';
        await store.outputs.updateDestination(own.dest.id, change);
        res.redirect(303, `/streams/${own.definition.id}#chat`);
    });

    post('/destinations/:id/delete', async (req, res) => {
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        await store.outputs.deleteDestination(own.dest.id);
        res.redirect(303, `/streams/${own.definition.id}`);
    });

    post('/destinations/:id/test', async (req, res) => {
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        const result = await testDestination(own.dest, { allowPrivate: config.outputs.allowPrivateHosts });
        await store.outputs.log(null, own.dest.id, result.ok ? 'info' : 'warn', `test ${result.ok ? 'passed' : 'failed'}: ${result.checks.map(c => `${c.check} ${c.ok ? 'ok' : 'FAIL'} (${c.detail})`).join('; ')}`);
        page(req, res, {
            title: 'Destination test',
            body: `${kit.pageHead({ title: 'Destination test', icon: 'check', back: { href: '/destinations', label: 'Destinations' } })}${result.ok ? pill('ok') : pill('failed')}<table data-ovk-scroll>${result.checks.map(c => `<tr><td>${esc(c.check)}</td><td>${c.ok ? pill('ok') : pill('failed')}</td><td>${esc(c.detail)}</td></tr>`).join('')}</table>
<p class="muted">A passing test means the ingest is reachable. Whether the platform accepts the key shows once an output runs.</p><p><a href="/streams/${esc(own.definition.id)}">Back</a></p>`,
        });
    });

    post('/destinations/:id/start', async (req, res) => {
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        await store.outputs.startDestination(own.dest.id);
        res.redirect(303, `/streams/${own.definition.id}`);
    });

    post('/destinations/:id/stop', async (req, res) => {
        const own = await ownDestination(req, res, req.params.id);
        if (!own) return;
        await store.outputs.stopDestination(own.dest.id);
        res.redirect(303, `/streams/${own.definition.id}`);
    });

    router.get('/sessions', async (req, res) => {
        if (!needUser(req, res, GUEST.sessions.about, { title: GUEST.sessions.title, status: 401 })) return;
        const all = req.caller.staff && req.query.all === '1';
        page(req, res, { title: 'Sessions', canonicalPath: '/sessions', body: `${kit.pageHead({ title: 'Sessions', icon: 'clock', back: { href: '/', label: 'Home' }, lede: 'Your live history, from first frame to final viewer.', actions: [{ href: '/go-live', label: 'Go live', icon: 'live' }] })}${req.caller.staff ? cards.scope(all) : ''}${await sessionTable(await store.sessions.list({ owner_subject: all ? undefined : req.caller.subject, limit: 100 }))}` });
    });

    router.get('/sessions/:id', async (req, res) => {
        if (!needUser(req, res, GUEST.session.about, { title: GUEST.session.title, status: 401 })) return;
        const s = await store.sessions.get(req.params.id);
        const d = s ? await store.definitions.row(s.definition_id) : null;
        if (!s || !d || !auth.canAccess(req.caller, d.owner_subject)) return notFound(req, res, 'session');
        const outputs = await store.outputs.outputsOfSession(s.id);
        const rec = await store.recordings.bySession(s.id);
        const pb = await store.sessions.playback(s);
        const open = ['starting', 'live', 'ending'].includes(s.state);
        return page(req, res, {
            title: `Session ${s.id}`, canonicalPath: `/sessions/${s.id}`,
            body: `${kit.pageHead({ title: d.title || 'Session', icon: 'clock', back: { href: '/sessions', label: 'Sessions' }, lede: 'Session details, output health and lifecycle.' })}${pill(s.state)}
<div class="card"><table data-ovk-scroll>
<tr><th>Protocol</th><td>${esc(s.protocol)}</td></tr>
<tr><th>Worker</th><td>${esc(s.worker_kind)} generation ${esc(s.worker_generation)} <span class="mono muted">${esc(s.worker_id)}</span></td></tr>
<tr><th>Live since</th><td>${esc(iso(s.live_at))}</td></tr><tr><th>Ended</th><td>${esc(iso(s.ended_at))} ${esc(s.end_reason || s.failure_reason || '')}</td></tr>
<tr><th>Media</th><td>${s.media_info ? esc(`${s.media_info.video_codec || '?'} ${s.media_info.width || '?'}×${s.media_info.height || '?'} @${s.media_info.fps || '?'} · ${s.media_info.audio_codec || 'no audio'} · ${s.media_info.bitrate_kbps || '?'} kbit/s`) : '—'}</td></tr>
<tr><th>Recording</th><td>${rec ? `${pill(rec.state)} ${rec.media_vod_id ? `Media ${esc(rec.media_app)} VOD ${esc(rec.media_vod_id)}` : ''} ${esc(rec.last_error || '')}${rec.media_app === config.media.videosAppId ? `<br>Private, in <a href="${esc(config.videoUrl)}/me/videos">your videos on OpenVibe.Video</a> once it is ready.` : ''}` : '<span class="muted">none</span>'}</td></tr>
<tr><th>Playback</th><td>${pb && pb.flv && pb.flv.public_url && s.state === 'live' ? `<a class="mono" href="${esc(pb.flv.public_url)}">${esc(pb.flv.public_url)}</a> (HTTP-FLV)` : '—'}</td></tr>
</table>${open ? form(req, `/sessions/${s.id}/end`, '<button type="submit" class="danger">End session</button>', { confirm: 'Disconnect the encoder?' }) : ''}</div>
<h2 class="ovk-titled">${kit.icon('link', { cls: 'ovk-heading-icon' })}Outputs</h2>${outputs.length ? `<table data-ovk-scroll><tr><th>Output</th><th>State</th><th>Health</th><th>Restarts</th></tr>${(await outputs.map(o => `<tr><td class="mono">${esc(o.id)}<br><span class="muted">${esc(o.destination_id)}</span></td><td>${pill(o.state)}</td><td>${progressWords(o.progress)} ${esc(o.last_error || '')}</td><td>${esc(o.restart_attempts)}/${esc(o.max_restart_attempts)}</td></tr>`)).join('')}</table>` : kit.empty({ icon: 'link', text: 'Delivery health appears here when this session sends to a destination.' })}
<h2 class="ovk-titled">${kit.icon('clock', { cls: 'ovk-heading-icon' })}Lifecycle</h2><table data-ovk-scroll>${(await store.sessions.transitions(s.id)).map(t => `<tr><td>${esc(iso(t.at))}</td><td>${esc(t.from_state || '·')} → ${pill(t.to_state)}</td><td>${esc(t.reason || '')}</td><td class="mono muted">${esc(t.actor || '')}</td></tr>`).join('')}</table>`,
        });
    });

    post('/sessions/:id/end', async (req, res) => {
        const s = await store.sessions.get(req.params.id);
        const d = s ? await store.definitions.row(s.definition_id) : null;
        if (!s || !d || !auth.canAccess(req.caller, d.owner_subject)) return notFound(req, res, 'session');
        await store.sessions.requestEnd(s.id, req.caller.subject);
        return res.redirect(303, `/sessions/${s.id}`);
    });

    return router;
}

module.exports = { progressWords, createUiRouter, csrfFor };
