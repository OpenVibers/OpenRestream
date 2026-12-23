'use strict';
// A guest who opens a private page (a stream, a destination, the sessions, a session, settings) gets one line saying
// what signing in opens there, a sign-in link that returns to that page, a 401, and nothing about whether the id exists.
const assert = require('assert');
const { bootApi, request, userToken, suite, OWNER, OTHER } = require('./helpers');
const { newId } = require('../server/ids');

const t = suite('guest-signin-pages');

const owner = userToken({ subjectId: OWNER });
const html = { Accept: 'text/html' };
// The page minus the per-request parts (nonce, CSRF, request id), so two guest pages can be compared.
const stable = (text) => text.replace(/nonce="[^"]*"/g, '').replace(/\/(streams|destinations|sessions)\/[a-z]+_[0-9A-Za-z]+/g, '/$1/ID').replace(/[0-9A-Za-z_-]{20,}/g, 'X');

t('each private page tells a guest what signing in opens there, and returns them to it', async () => {
    const api = await bootApi();
    try {
        const stream = await request(api.base, 'POST', '/api/v1/streams', { token: owner, body: { title: 'Secret evening show' } });
        assert.strictEqual(stream.status, 201, stream.text);
        const sid = stream.body.stream.id;
        const dest = await request(api.base, 'POST', `/api/v1/streams/${sid}/destinations`, { token: owner, body: { platform: 'youtube', name: 'Private YT name', server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'abcd-efgh-ijkl-mnop' } });
        assert.strictEqual(dest.status, 201, dest.text);
        const did = dest.body.destination.id;
        const now = Date.now();
        const pages = [
            { path: `/streams/${sid}`, missing: `/streams/${newId('stream', now)}`, title: 'Sign in to open this stream', line: /RTMP server and key, its destinations, its sessions and its settings, if the stream is yours\./ },
            { path: `/destinations/${did}`, missing: `/destinations/${newId('destination', now)}`, title: 'Sign in to open this destination', line: /change this destination(&#39;|')s server and key, test it and read its log/ },
            { path: '/sessions', title: 'Sign in to see your sessions', line: /each time you went live: when it started and ended, where it went and its recording\./ },
            { path: `/sessions/${newId('session', now)}`, title: 'Sign in to open this session', line: /outputs, recording and history, and lets you end it while it runs/ },
            { path: '/settings', title: 'Sign in to see your settings', line: /your stream settings, a link to your OpenVibe account settings and Sign out\./ },
        ];
        for (const p of pages) {
            const r = await request(api.base, 'GET', p.path, { headers: html });
            assert.strictEqual(r.status, 401, `${p.path} stays a private page`);
            assert.ok(r.text.includes(`<h1>${p.title}</h1>`) || r.text.includes(`>${p.title}</h1>`), `${p.path}: heading "${p.title}"`);
            assert.match(r.text, p.line, `${p.path}: the line on what signing in opens`);
            assert.ok(r.text.includes(`href="/auth/login?next=${encodeURIComponent(p.path)}"`), `${p.path}: sign-in returns to the same local page`);
            assert.ok(!/Secret evening show|Private YT name|mnop/.test(r.text), `${p.path}: nothing private before sign-in`);
            if (p.missing) {
                const m = await request(api.base, 'GET', p.missing, { headers: html });
                assert.strictEqual(m.status, 401);
                assert.strictEqual(stable(m.text), stable(r.text), `${p.path}: a guest cannot tell a real id from a made-up one`);
            }
        }

        // Signed in, the owner gets the page itself, and someone else gets the usual not found: no sign-in line.
        const mine = await request(api.base, 'GET', `/streams/${sid}`, { headers: html, cookie: `ov_token=${owner}` });
        assert.strictEqual(mine.status, 200);
        assert.ok(mine.text.includes('Secret evening show') && !mine.text.includes('Sign in to open this stream'));
        const other = await request(api.base, 'GET', `/streams/${sid}`, { headers: html, cookie: `ov_token=${userToken({ subjectId: OTHER })}` });
        assert.strictEqual(other.status, 404);
        assert.ok(!other.text.includes('Secret evening show') && !other.text.includes('Sign in to open this stream'));
    } finally {
        await api.close();
    }
});

t.run();
