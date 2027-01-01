'use strict';
/**
 * Crawl and machine-readability artifacts for openre.stream, built from openvibe-shared/seo the
 * same way every other OpenVibe site builds them:
 *
 *   GET /robots.txt    welcomes search and AI crawlers, keeps the signed-in owner pages, sign-in,
 *                      the API and playback out of the index, and always names the sitemap
 *   GET /sitemap.xml   the public, server-rendered pages (server/ui/routes.js) only
 *   GET /llms.txt      what OpenRestream does today, in plain language
 *
 * Read-only and viewer-independent: built from the config (the public base URL) and nothing else.
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const seo = require('openvibe-shared/seo');

// Public pages only. /streams, /streams/:id, /sessions, /sessions/:id and /destinations/:id render
// one signed-in owner's data (server/ui/routes.js), so they never appear in the sitemap.
// The places' pages come from the catalogue (server/ui/places.js), the 18+ ones left out.
const PUBLIC_PATHS = ['/', '/updates', ...require('./ui/places').sitemapPaths()];
const DISALLOW = ['/streams', '/sessions', '/destinations', '/auth/', '/api/', '/play/'];

function createDiscoveryRoutes({ config, releaseLastmod }) {
    const router = express.Router();
    const abs = (p) => seo.absolute(p, config.baseUrl);

    router.get('/robots.txt', (_req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders()).send(
        seo.robotsTxt({ sitemaps: [abs('/sitemap.xml')], disallow: DISALLOW })
        + `# Agent manifest: ${abs('/.well-known/agent.json')}\n`));

    router.get('/sitemap.xml', (_req, res) => res.type('application/xml').set('Cache-Control', cache.htmlHeaders()).send(
        seo.sitemapXml(PUBLIC_PATHS.map((loc) => ({ loc: abs(loc), lastmod: releaseLastmod })))));

    // The site as llms.txt describes it, shared by /llms.txt and /llms-full.txt (SEO-33).
    const llmsSite = () => ({
            name: 'OpenRe.Stream',
            summary: 'OpenRe.Stream (openre.stream) is an open restreaming platform: send one stream from OBS or any RTMP encoder and it goes to Twitch, YouTube, Kick and any RTMP, RTMPS or SRT server at the same time, with the person\'s OpenVibe Live channel on by default. It is free and open source, with no follower minimum. With no OBS, people go live from their browser on OpenVibe.Live (openvibe.live, the Go Live button).',
            details: [
                'OpenRe.Stream is also the ingest and restream engine of the OpenVibe network. It serves a JSON/REST API and server-rendered pages at openre.stream (sign in, streams, keys, destinations, sessions). Channels, chat, discovery and watch pages are on openvibe.live. The service is alpha.',
                '',
                'OpenVibe Live on by default: a stream someone creates on openre.stream also goes live on their openvibe.live channel (its own slot there, managed on OpenRe.Stream), with chat, clips and VODs. It can be switched off for any stream; the other destinations keep working. A person needs an OpenVibe Live account, made by signing in to openvibe.live once.',
                '',
                'Going live, as it runs today:',
                '- From a browser, with nothing to install: on OpenVibe.Live (https://openvibe.live, the Go Live button; guide at https://openvibe.live/docs/go-live-in-your-browser). There is no follower, subscriber or eligibility threshold.',
                '- With an encoder such as OBS: RTMP to rtmp://ingest.openre.stream:1936/live with the stream key OpenRe.Stream shows once when the stream is created. Any signed-in OpenVibe account can create a stream.',
                '- Browser WebRTC: WHIP (RFC 9725) to https://ingest.openre.stream/whip/<ingest key>, open to browsers (CORS), on OpenRe.Stream\'s WebRTC worker with its SFU for viewers. OpenVibe.Bot\'s robots and phones publish their cameras there. JSMPEG ingest runs on its own worker too. OpenVibe.Live\'s Go Live button keeps its own WHIP endpoint.',
                '',
                'Restream: a session can fan out to several RTMP and SRT destinations at once, with per-output health, logs, backoff and a rapid-crash circuit breaker. Recording: OpenRe.Stream asks OpenVibe.Media to record a VOD or clips of an RTMP session. Playback: a live, non-private session is served as HTTP-FLV at https://openre.stream/play/<session id>.flv.',
                '',
                'Ingest keys are random, stored only as a SHA-256 hash and shown once at creation or rotation.',
            ].join('\n'),
            sections: [
                { title: 'Start here', links: [
                    { title: 'OpenRe.Stream home', url: abs('/') },
                    { title: 'What shipped', url: abs('/updates') },
                    { title: 'Everywhere you can stream', url: abs('/platforms'), note: `The ${require('./catalogue').placeCount()} places a stream can go, each with where its key is, its servers and its limits.` },
                    { title: 'Source code', url: 'https://github.com/OpenVibers/OpenRestream' },
                ] },
                { title: 'Machine-readable', links: [
                    { title: 'Sitemap', url: abs('/sitemap.xml') },
                    { title: 'robots.txt', url: abs('/robots.txt') },
                ] },
            ],
        });
    // AGT-5: the home and /updates link their Markdown twins (openvibe-shared 4.108.0's markdown mode); the sitemap and
    // robots.txt are files and keep their URL. The machine-readable files are ## Optional, last.
    router.get('/llms.txt', (_req, res) => {
        const d = llmsSite();
        const machine = (d.sections || []).find((x) => x.title === 'Machine-readable');
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders()).send(seo.llmsTxt({
            ...d,
            markdown: true,
            base: config.baseUrl,
            sections: (d.sections || []).filter((x) => x !== machine),
            optional: [...(machine ? machine.links : []), { title: 'Full text for language models', url: abs('/llms-full.txt') }],
        }));
    });
    // The same, in full (SEO-33): what the site is, then every page llms.txt lists with what it holds.
    router.get('/llms-full.txt', (_req, res) => {
        const d = llmsSite();
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders()).send(seo.llmsFull({
            site: d.name, summary: d.summary, base: abs('/'),
            sections: [
                { title: 'About', pages: [{ title: d.name, url: abs('/'), text: [d.summary, Array.isArray(d.details) ? d.details.join('\n') : d.details].filter(Boolean).join('\n\n') }] },
                ...(d.sections || []).map((x) => ({ title: x.title, pages: (x.links || []).map((l) => ({ title: l.title, url: l.url, text: l.note || '' })) })),
            ],
        }));
    });

    return router;
}

module.exports = { createDiscoveryRoutes };
