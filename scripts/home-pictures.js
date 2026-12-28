#!/usr/bin/env node
'use strict';
/**
 * Draws the front page's pictures from the real pages (plan 203: "real screenshots and images"), so they show what the
 * site draws, not a mock: `node scripts/home-pictures.js`, then commit server/ui/pictures/. Run it again when the pages
 * they show change.
 *
 *   session-1280.webp, session-390.webp   /sessions with one live restream, at a desktop and a phone width
 *   share.jpg                             the front page's top at 1200×630: the share picture (og:image)
 *
 * A temporary database and a test sign-in, no network: the session, its destinations and their health are an example
 * made here, and the front page says so under the picture. The theme is the default dark one, with motion off.
 */
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootApi, userToken, manualClock, OWNER } = require('../test/helpers');

const OUT = path.join(__dirname, '..', 'server', 'ui', 'pictures');

// Three restreams of one stream to Twitch, YouTube and Kick: two that ended, and one live now, every output delivering.
async function example(store, clock) {
    const { definition, key } = await store.definitions.create({ owner_subject: OWNER, title: 'Friday night build stream' });
    const w = await store.workers.register({ kind: 'rtmp-ingest', endpoints: { publicPort: 1936, rtmpPlayPort: 19360, flvPort: 19361 } });
    await store.workers.ready(w.id);
    for (const [platform, server] of [['twitch', 'rtmp://live.twitch.tv/app'], ['youtube', 'rtmps://a.rtmps.youtube.com/live2'], ['kick', 'rtmps://global-contribute.live-video.net/app']]) {
        await store.outputs.createDestination(definition.id, { platform, server_url: server, stream_key: `example-${platform}-key` });
    }
    for (const minutes of [125, 98, 0]) {
        await store.workers.heartbeat(w.id);
        const a = await store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await store.workers.get(w.id) });
        await store.sessions.transition(a.session.id, 'live', { reason: 'media_flowing' });
        await store.outputs.ensureAutoOutputs();
        for (const o of await store.outputs.outputsOfSession(a.session.id)) {
            await store.outputs.report(o.id, { state: 'live', progress: { fps: 60, bitrate_kbps: 6000, speed: 1 } });
        }
        if (!minutes) return;
        clock.advance(minutes * 60_000);
        await store.sessions.finish(a.session.id, { reason: 'publisher_disconnected' });
        clock.advance(2 * 86_400_000 - minutes * 60_000);
    }
}

async function shot(p, file, { format, quality, clip }) {
    const { data } = await p.send('Page.captureScreenshot', { format, quality, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    fs.writeFileSync(path.join(OUT, file), Buffer.from(data, 'base64'));
    console.log(`${file}: ${Math.round(Buffer.from(data, 'base64').length / 1024)} KB`);
}

async function main() {
    fs.mkdirSync(OUT, { recursive: true });
    const clock = manualClock(Date.UTC(2026, 11, 16, 19, 0));
    const t = await bootApi({ clock });
    const b = await h.launch({ tmpDir: t.dir });
    try {
        const ctx = await b.newContext();
        const open = async (width, height, url, signedIn) => {
            const p = await h.openPage(b, ctx, { width, height, block: ['*://openvibe.network/*'] });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            if (signedIn) await p.send('Network.setCookie', { name: 'ov_token', value: userToken(), url: t.base });
            else await p.send('Network.deleteCookies', { name: 'ov_token', url: t.base });
            await p.goto(t.base + url);
            await p.evaluate('document.fonts.ready.then(() => true)');
            return p;
        };
        // The share picture first, on an empty database, so it shows no figures: the top of the page, its header left out.
        let p = await open(1200, 900, '/', false);
        // The bar and everything under the hero leave the picture (the page's own background stays); the hero, 630 px
        // tall, centres its own content.
        const top = await p.evaluate(`(() => { document.documentElement.style.overflow = 'hidden'; document.getElementById('navbar-mount').style.display = 'none';
            for (const el of document.querySelectorAll('body > :not(main), main.ore > :not(.ore-hero)')) el.style.visibility = 'hidden';
            const hero = document.querySelector('.ore-hero'); hero.style.minHeight = '630px'; hero.style.padding = '0';
            return hero.getBoundingClientRect().top + scrollY; })()`);
        await shot(p, 'share.jpg', { format: 'jpeg', quality: 86, clip: { x: 0, y: Math.round(top), width: 1200, height: 630 } });
        await p.close();
        await example(t.rt.store, clock);
        for (const [width, height] of [[1280, 640], [390, 760]]) {
            p = await open(width, height, '/sessions', true);
            await shot(p, `session-${width}.webp`, { format: 'webp', quality: 82 });
            await p.close();
        }
    } finally { await b.close(); await t.close(); }
}

main().catch((err) => { console.error(err); process.exit(1); });
