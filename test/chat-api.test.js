'use strict';
// The chat of a stream as an API (server/chat/queue.js, server/api/v1.js, the stream page's Chat card): Chat's cleared
// lines and deletions reach the writers through the coordinator; an app's own line is answered per platform (sent with
// its id, or held and why, never sent late); apps read the relay's lines live over SSE without our own copies; the page
// shows each chat's state with its switches. Fakes of the platforms only, never the real ones.
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { parseSSE } = require('openvibe-sdk/realtime');
const { bootApi, runtime, request, serviceToken, userToken, manualClock, suite, tmpDir, waitFor, OWNER, OTHER, silent } = require('./helpers');
const { csrfFor } = require('../server/ui/routes');
const { createCoordinator } = require('../server/coordinator');
const { createChat, readsFor, WRITES } = require('../server/chat');
const { createRelayOut } = require('../server/chat/relay-out');
const { createChatQueue } = require('../server/chat/queue');
const { load } = require('../server/config');

const t = suite('chat-api');
const dir = tmpDir();
const ENV = { OPENRE_CHAT_RELAY: 'on', OPENRE_CHAT_RELAY_OUT: 'on', OPENRE_CHAT_FEED_POLL_MS: '50' };
const owner = userToken({ subjectId: OWNER });
const cookie = `ov_token=${owner}`;
const chatService = (headers = {}) => ({ token: serviceToken('chat', ['openre.chat.write', 'openre.chat.read']), headers });

// openvibe-contracts has no openre.chat.read/write yet (docs/capabilities-proposal): until its release does, a service
// is refused. After the first test this stands in for that release, deciding by the grant as contracts will.
const realCheck = contracts.capabilities.check;
function withChatCapabilities() {
    contracts.capabilities.check = (claims, id, o) => (/^openre\.chat\./.test(id) && !contracts.capabilities.get(id)
        ? (contracts.capabilities.grants(claims && claims.cap, id) ? { allowed: true, code: null, reason: null } : { allowed: false, code: 'capability.denied', reason: `${id} not granted` })
        : realCheck(claims, id, o));
}

function fakeWriter() {
    const w = { max: 500, links: false, lines: 15, got: [], removed: [], fail: null, n: 0,
        limits: () => ({ lines: w.lines, perMs: 30000 }),
        async write(target, text) {
            if (w.fail) throw new Error(w.fail);
            w.got.push(text);
            return { id: `${target.platform}-${++w.n}` };
        },
        remove: async (target, id) => { w.removed.push(id); return true; },
    };
    return w;
}
const ACCOUNTS = { forDestination: async (d) => ({ token: 'tok_secret', user_id: `${d.platform}-bot`, login: `${d.platform}_bot`, broadcaster_id: '99', can_delete: true }) };

const f = {};
async function live() {
    if (f.api) return f;
    f.clock = manualClock();
    f.api = await bootApi({ dir, env: ENV, clock: f.clock });
    const rt = await runtime({ dir, env: ENV, clock: f.clock });
    f.rt = rt;
    f.tw = fakeWriter();
    f.kk = fakeWriter();
    f.chat = createChat({ rt, writers: { twitch: f.tw, kick: f.kk }, accounts: ACCOUNTS, log: silent,
        drivers: { twitch: { connect: (room, on) => { f.onTwitch = on; return { close() {} }; } } } });
    f.coordinator = createCoordinator({ rt, media: null, chat: f.chat, log: silent });
    const { definition, key } = await rt.store.definitions.create({ owner_subject: OWNER, title: 'Chat stream' });
    f.stream = definition.id;
    f.twitch = await rt.store.outputs.createDestination(definition.id, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', channel_ref: 'alexlive', chat_read: true, chat_write: true });
    f.kick = await rt.store.outputs.createDestination(definition.id, { platform: 'kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', channel_ref: 'alexlive', chat_write: true });
    f.youtube = await rt.store.outputs.createDestination(definition.id, { platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2', channel_ref: 'UCabcdefgh123' });
    const w = await rt.store.workers.register({ kind: 'rtmp-ingest', endpoints: { flvPort: 19371, rtmpPlayPort: 19370 } });
    await rt.store.workers.ready(w.id);
    const a = await rt.store.sessions.admit({ definition, key, protocol: 'rtmp', worker: await rt.store.workers.get(w.id) });
    await rt.store.sessions.transition(a.session.id, 'live');
    await f.coordinator.tick();
    return f;
}
const tick = async () => { await f.coordinator.tick(); await f.chat.out.flush(); await f.chat.flush(); };
const line = (id, over = {}) => ({ id, stream_id: f.stream, born_on: 'openvibe', text: 'hello', writer: { id: 'usr_a', name: 'alex' }, may_go_out: true, ...over });
/** An app's line, answered once the coordinator has taken it. */
async function say(body, { token = owner } = {}) {
    const answer = request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { token, body });
    await waitFor(async () => (await f.rt.db.prepare("SELECT 1 FROM chat_out WHERE kind = 'say' AND taken_at IS NULL").get()), { what: 'the queued line', timeoutMs: 2500 });
    await tick();
    return await answer;
}

t('off by default, and a service is refused until openvibe-contracts has openre.chat.*', async () => {
    const api = await bootApi();
    const refused = await request(api.base, 'POST', '/api/v1/chat/lines', { ...chatService(), body: { lines: [] } });
    assert.deepStrictEqual([refused.status, refused.body.code], [403, 'capability.unknown']);
    withChatCapabilities();
    for (const [method, path] of [['POST', '/api/v1/chat/lines'], ['POST', '/api/v1/streams/std_x/chat'], ['GET', '/api/v1/streams/std_x/chat']]) {
        const r = await request(api.base, method, path, { ...chatService(), body: method === 'POST' ? { text: 'hi' } : undefined });
        assert.deepStrictEqual([path, r.status, r.body.code], [path, 503, 'openre.chat_off']);
    }
    await api.close();
    // Writing on but reading off: the writers run in the relay, so nothing would take what waits (its text kept for ever).
    const half = await bootApi({ env: { OPENRE_CHAT_RELAY_OUT: 'on' } });
    for (const [path, body] of [['/api/v1/chat/lines', { lines: [] }], ['/api/v1/streams/std_x/chat', { text: 'hi' }]]) {
        const r = await request(half.base, 'POST', path, { ...chatService({ 'X-OV-Subject': OWNER }), body });
        assert.deepStrictEqual([path, r.status, r.body.code], [path, 503, 'openre.chat_off']);
    }
    await half.close();
});

t("Chat's cleared lines go to the other platforms through the coordinator; what may not go out stays; a deletion follows", async () => {
    await live();
    const person = await request(f.api.base, 'POST', '/api/v1/chat/lines', { token: owner, body: { lines: [line('openvibe:0')] } });
    assert.strictEqual(person.status, 403, 'a person cannot pass lines as cleared');
    const r = await request(f.api.base, 'POST', '/api/v1/chat/lines', { ...chatService(), body: { lines: [
        line('openvibe:1'), line('openvibe:2', { may_go_out: false, text: 'held' }), line('openvibe:3', { text: 'nowhere', stream_id: 'std_nope' }),
        line('twitch:t9', { born_on: 'twitch', text: 'from twitch', writer: { name: 'bob' } }),
    ] } });
    assert.deepStrictEqual([r.status, r.body], [202, { accepted: 2, ignored: 2, deleted: 0 }]);
    const other = await request(f.api.base, 'POST', '/api/v1/chat/lines', { ...chatService({ 'X-OV-Subject': OTHER }), body: { lines: [line('openvibe:4')] } });
    assert.deepStrictEqual(other.body, { accepted: 0, ignored: 1, deleted: 0 }, 'a service for another person passes nothing of this stream');
    assert.deepStrictEqual(f.tw.got, [], 'nothing goes out before the coordinator takes it');
    await tick();
    assert.deepStrictEqual(f.tw.got, ['alex (OpenVibe): hello']);
    assert.deepStrictEqual(f.kk.got, ['alex (OpenVibe): hello', 'bob (Twitch): from twitch'], 'never back to Twitch, where it was born');
    assert.strictEqual(Number((await f.rt.db.prepare('SELECT count(*) AS n FROM chat_out').get()).n), 0, 'no chat text stays once passed on');
    const del = await request(f.api.base, 'POST', '/api/v1/chat/lines', { ...chatService(), body: { deleted: ['openvibe:1'] } });
    assert.deepStrictEqual(del.body, { accepted: 0, ignored: 0, deleted: 1 });
    await tick();
    assert.deepStrictEqual([f.tw.removed, f.kk.removed], [['twitch-1'], ['kick-1']]);
});

t("an app's line: each platform says sent with its id, or held and why; a line nobody took never goes out late", async () => {
    await live();
    const stranger = await request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { token: userToken({ subjectId: OTHER }), body: { text: 'hi' } });
    assert.strictEqual(stranger.status, 404);
    const staff = await request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { token: userToken({ subjectId: OTHER, role: 'admin' }), body: { text: 'hi' } });
    assert.strictEqual(staff.status, 404, 'staff never write as the streamer');
    const anyone = await request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { ...chatService(), body: { text: 'hi' } });
    assert.deepStrictEqual([anyone.status, anyone.body.code], [400, 'openre.invalid_owner'], 'a service names the streamer');
    for (const body of [{ text: ' ' }, { text: 'hi', as: 'x'.repeat(26) }, { text: 'hi', to: ['robotstreamer'] }]) {
        assert.strictEqual((await request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { token: owner, body })).status, 400, JSON.stringify(body));
    }
    const r = await say({ text: 'thanks for the raid' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.platforms.map((p) => [p.platform, p.sent, p.id || p.why]), [
        ['twitch', true, 'twitch-2'], ['kick', true, 'kick-3'], ['youtube', false, "Writing is off for this destination: switch it on in the stream's chat settings."],
    ]);
    assert.deepStrictEqual([f.tw.got.at(-1), f.kk.got.at(-1)], ['thanks for the raid', 'thanks for the raid'], 'as the streamer: the text as it is');
    f.tw.lines = 1;
    f.kk.fail = 'Kick says we wrote too fast. We write less for a while.';
    const busy = await say({ text: 'hello', as: 'Vibebot', to: ['twitch', 'kick'] });
    assert.deepStrictEqual(busy.body.platforms.map((p) => [p.platform, p.sent, p.why || null]), [
        ['twitch', false, 'Twitch is busy: too many lines in the last 30 s. Try again in 30 s.'], ['kick', false, 'Kick says we wrote too fast. We write less for a while.'],
    ]);
    f.tw.lines = 15;
    f.kk.fail = null;
    const named = await say({ text: 'hello', as: 'Vibebot', to: ['kick'] });
    assert.deepStrictEqual([named.body.platforms.length, f.kk.got.at(-1)], [1, 'Vibebot: hello']);
    await f.rt.store.outputs.updateDestination(f.kick.id, { chat_write: false });
    const off = await say({ text: 'only twitch' });
    assert.deepStrictEqual(off.body.platforms.find((p) => p.platform === 'kick').why, "Writing is off for this destination: switch it on in the stream's chat settings.");
    await f.rt.store.outputs.updateDestination(f.kick.id, { chat_write: true });
    await tick();
    // No coordinator takes it in time: the app is told, and the line never goes out behind its back.
    const before = f.tw.got.length;
    const late = await request(f.api.base, 'POST', `/api/v1/streams/${f.stream}/chat`, { token: owner, body: { text: 'too late', to: ['twitch'] } });
    assert.deepStrictEqual(late.body.platforms.map((p) => [p.sent, p.why]), [[false, 'Nothing writes chats right now, so the line was not sent.']]);
    await tick();
    assert.strictEqual(f.tw.got.length, before);
});

t("an app's line keeps each platform's own rules: no link on Twitch, no lines when the day is used up, an account check that fails", async () => {
    // What is read follows OPENRE_CHAT_PLATFORMS, what is written every writer the one list allows (catalogue.can).
    assert.deepStrictEqual(readsFor(load({})), ['twitch']);
    assert.deepStrictEqual(readsFor(load({ OPENRE_CHAT_PLATFORMS: 'twitch,kick,youtube' })), ['twitch', 'kick', 'youtube']);
    assert.deepStrictEqual(WRITES, ['twitch', 'kick', 'youtube', 'owncast']);
    const clock = manualClock();
    const tw = { ...fakeWriter(), plain: true };
    tw.limits = () => ({ lines: 15, perMs: 30000 });
    const yt = fakeWriter();
    yt.limits = () => ({ lines: 0, perMs: 60000, why: 'YouTube\'s chat allowance for today is used up.' });
    const kk = fakeWriter();
    kk.write = async () => { throw Object.assign(new Error('Kick says we wrote too fast. We write less for a while.'), { rateLimited: true }); };
    let broken = false;
    const accounts = { forDestination: async (d) => { if (broken) throw new Error('database away'); return ACCOUNTS.forDestination(d); } };
    const out = createRelayOut({ writers: { twitch: tw, youtube: yt, kick: kk }, accounts, clock, log: silent });
    out.sync(['twitch', 'youtube', 'kick'].map((p) => ({ destination_id: `dst_${p}`, stream_id: 'std_1', platform: p, room: 'alexlive' })));
    const r = await out.say({ stream_id: 'std_1', text: 'clips at openvibe.live/alex', as: 'Vibebot' });
    assert.deepStrictEqual(r.map((a) => [a.platform, a.sent, a.why || null]), [
        ['twitch', true, null], ['youtube', false, "YouTube's chat allowance for today is used up."], ['kick', false, 'Kick says we wrote too fast. We write less for a while.'],
    ]);
    assert.deepStrictEqual(tw.got, ['Vibebot: clips at [link]'], 'Twitch: no other place linked');
    assert.strictEqual(out.isEcho({ destination_id: 'dst_kick' }, { text: 'Vibebot: clips at openvibe.live/alex', writer: { id: 'kick-bot' } }), false, 'a refused line leaves no echo behind');
    const again = await out.say({ stream_id: 'std_1', text: 'hi', as: 'streamer', to: ['kick'] });
    assert.match(again[0].why, /^Kick is busy: too many lines in the last 30 s/, 'after a 429 nothing more goes there for the window');
    broken = true;
    const unsure = await out.say({ stream_id: 'std_1', text: 'hi', as: 'streamer', to: ['twitch'] });
    assert.deepStrictEqual(unsure.map((a) => [a.sent, a.why]), [[false, 'Could not check the connected Twitch account; try again in a few seconds.']]);
    out.stopAll();
});

t('apps read the relay\'s lines live over SSE, without our own copies, and resume from the last id', async () => {
    await live();
    const stranger = await request(f.api.base, 'GET', `/api/v1/streams/${f.stream}/chat`, { token: userToken({ subjectId: OTHER }) });
    assert.strictEqual(stranger.status, 404);
    const open = async (headers = {}) => {
        const ctrl = new AbortController();
        const res = await fetch(`${f.api.base}/api/v1/streams/${f.stream}/chat`, { headers: { Authorization: `Bearer ${owner}`, ...headers }, signal: ctrl.signal });
        assert.deepStrictEqual([res.status, res.headers.get('content-type')], [200, 'text/event-stream; charset=utf-8']);
        return { ctrl, events: parseSSE(res.body)[Symbol.asyncIterator]() };
    };
    const next = async (s) => {
        let timer;
        const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('no chat event in 10 s')), 10000); });
        try { for (;;) { const { value } = await Promise.race([s.events.next(), late]); if (value.event !== 'message') return value; } } finally { clearTimeout(timer); }
    };
    const a = await open();
    f.onTwitch.open();
    f.onTwitch.line({ id: 'twitch-1', text: 'alex (OpenVibe): hello', writer: { id: 'twitch-bot', login: 'twitch_bot' } });
    f.onTwitch.line({ id: 'x1', text: 'hi from twitch', writer: { id: 'u1', login: 'bob', name: 'Bob' } });
    await f.chat.flush();
    const status = await next(a);
    assert.deepStrictEqual([status.event, JSON.parse(status.data).state, JSON.parse(status.data).platform], ['status', 'connected', 'twitch']);
    const got = await next(a);
    const data = JSON.parse(got.data);
    assert.deepStrictEqual([got.event, data.text, data.writer.name, data.stream_id, 'echo' in data], ['line', 'hi from twitch', 'Bob', f.stream, false], 'our own copy is left out');
    a.ctrl.abort();
    const b = await open({ 'Last-Event-ID': status.id });
    assert.strictEqual(JSON.parse((await next(b)).data).text, 'hi from twitch', 'resumed after the status');
    b.ctrl.abort();
});

t('a deletion reaches only the streams the caller may act on; an id alone only from a service acting for no one', async () => {
    await live();
    const theirs = (await f.rt.store.definitions.create({ owner_subject: OTHER, title: 'Their stream' })).definition.id;
    await request(f.api.base, 'POST', '/api/v1/chat/lines', { ...chatService(), body: { lines: [line('openvibe:60', { text: 'keep me' })] } });
    await tick();
    const copies = [`twitch-${f.tw.n}`, `kick-${f.kk.n}`];
    assert.deepStrictEqual([f.tw.got.at(-1), f.kk.got.at(-1)], ['alex (OpenVibe): keep me', 'alex (OpenVibe): keep me']);
    const before = [f.tw.removed.length, f.kk.removed.length];
    const removed = () => [...f.tw.removed.slice(before[0]), ...f.kk.removed.slice(before[1])];
    const other = await request(f.api.base, 'POST', '/api/v1/chat/lines', { ...chatService({ 'X-OV-Subject': OTHER }), body: { deleted: [
        'openvibe:60', { id: 'openvibe:60', stream_id: f.stream }, { id: 'openvibe:60', stream_id: theirs },
    ] } });
    assert.deepStrictEqual([other.status, other.body], [202, { accepted: 0, ignored: 0, deleted: 1, deletions_ignored: 2 }]);
    await tick();
    assert.deepStrictEqual(removed(), [], "a service acting for another person deletes no copy of this stream's lines");
    const own = await request(f.api.base, 'POST', '/api/v1/chat/lines', { ...chatService({ 'X-OV-Subject': OWNER }), body: { deleted: [{ id: 'openvibe:60', stream_id: f.stream }] } });
    assert.deepStrictEqual(own.body, { accepted: 0, ignored: 0, deleted: 1 });
    await tick();
    assert.deepStrictEqual(removed(), copies, "the owner's deletion, naming the stream, removes both copies");
});

t('a deletion on one stream does not stop the same id on another; a cleared line the coordinator finds a minute late is dropped', async () => {
    await live();
    const clock = manualClock();
    const w = fakeWriter();
    const out = createRelayOut({ writers: { twitch: w }, accounts: ACCOUNTS, clock, log: silent });
    out.sync([{ destination_id: 'dst_1', stream_id: 'std_1', platform: 'twitch', room: 'alexlive' }]);
    out.deleted(['openvibe:7'], { stream_id: 'std_2' });
    out.offer({ id: 'openvibe:7', stream_id: 'std_1', born_on: 'openvibe', text: 'still here', writer: { name: 'alex' }, may_go_out: true });
    await out.flush();
    assert.deepStrictEqual(w.got, ['alex (OpenVibe): still here']);
    out.stopAll();
    // The coordinator was away (or the release beside this one does not pass the queue): old lines are not written now.
    const queue = createChatQueue({ db: f.rt.db, clock, log: silent });
    await queue.cleared([line('openvibe:70', { text: 'old news' })], []);
    clock.advance(30_000);
    await queue.cleared([line('openvibe:71', { text: 'fresh' })], [{ id: 'openvibe:1', stream_id: null }]);
    clock.advance(31_000);
    const got = [];
    const gone = [];
    await queue.pass({ offer: (l) => got.push(l.text), deleted: (ids) => gone.push(...ids), say: async () => [] });
    assert.deepStrictEqual([got, gone], [['fresh'], ['openvibe:1']], 'a line 61 s old is dropped, one 31 s old goes, a deletion goes whenever it comes');
    assert.strictEqual(Number((await f.rt.db.prepare("SELECT count(*) AS n FROM chat_out WHERE kind <> 'say'").get()).n), 0, 'and no line stays');
});

t("the stream page shows each chat's state, lines a minute and last error, with read and write switches", async () => {
    await live();
    f.kk.fail = 'Kick says we wrote too fast. We write less for a while.';
    await say({ text: 'one more', to: ['kick'] });
    f.kk.fail = null;
    await tick();
    const page = await request(f.api.base, 'GET', `/streams/${f.stream}`, { cookie });
    const card = /<div class="card ore-chat">[\s\S]*?<\/form><\/div><\/div>/.exec(page.text);
    assert.ok(card, 'the Chat card');
    const html = card[0];
    assert.match(html, /<strong>[^<]+<\/strong> <span class="pill ok">Connected<\/span> <span class="muted">2 lines a minute<\/span>/, 'Twitch');
    assert.match(html, /<span class="pill error">Not writing<\/span>[\s\S]*Last error: Kick says we wrote too fast/);
    assert.match(html, /<span class="pill pending">Not connected<\/span>/, 'YouTube');
    assert.match(html, /Twitch's simulcast guideline is reported to forbid/);
    assert.strictEqual((html.match(/ disabled>/g) || []).length, 2, "Kick's and YouTube's read: not read on this server (OPENRE_CHAT_PLATFORMS is Twitch alone)");
    assert.doesNotMatch(html, /style=|#[0-9a-f]{3}/i, 'theme tokens only');
    const save = await request(f.api.base, 'POST', `/destinations/${f.twitch.id}/chat`, { cookie, form: { chat_read: '1', _csrf: csrfFor(owner) } });
    assert.deepStrictEqual([save.status, save.headers.get('location')], [303, `/streams/${f.stream}#chat`]);
    const tw = await f.rt.store.outputs.getDestination(f.twitch.id);
    assert.deepStrictEqual([tw.chat_read, tw.chat_write], [true, false]);
    await request(f.api.base, 'POST', `/destinations/${f.youtube.id}/chat`, { cookie, form: { chat_read: '1', chat_write: '1', _csrf: csrfFor(owner) } });
    const yt = await f.rt.store.outputs.getDestination(f.youtube.id);
    assert.deepStrictEqual([yt.chat_read, yt.chat_write], [false, true], 'a switch the platform cannot have here stays off; YouTube is written to');
    const forged = await request(f.api.base, 'POST', `/destinations/${f.twitch.id}/chat`, { cookie, form: { chat_write: '1' } });
    assert.notStrictEqual(forged.status, 303, 'no CSRF token, no change');
    await f.coordinator.stop();
    await f.api.close();
});

t.run();
