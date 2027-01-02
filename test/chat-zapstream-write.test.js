'use strict';
// zap.stream chat written and followed (server/chat/zapstream.js, server/live-post/nostr.js): the person's Nostr signer
// asked for sign_event:1311 only when chat is asked for; a line the relay writes there signed by that signer, only in the
// person's own stream, and its copy taken away with a NIP-09 deletion; a destination naming the streamer's npub follows
// their newest live stream, trusting only their own events, a listed publisher's and those with a NIP-53 proof. Fakes
// only: Nostr relays and a remote signer on loopback, made-up keys, NIP-53's own example shapes.
const assert = require('assert');
const crypto = require('crypto');
const WebSocket = require('ws');
const { schnorr } = require('@noble/curves/secp256k1');
const { suite, waitFor, silent } = require('./helpers');
const { load } = require('../server/config');
const nostr = require('../server/live-post/nostr');
const { createZapStreamDriver, createZapStreamWriter, encodeNaddr, encodeProfile, parseProfile, zapRoom, followed } = require('../server/chat/zapstream');
const { createRelayOut, connectLine } = require('../server/chat/relay-out');
const { ownTokens, nostrAccounts } = require('../server/chat');

const t = suite('chat-zapstream-write');
const hex = (b) => Buffer.from(b).toString('hex');
const key = (c) => c.repeat(64);
const pub = (sk) => hex(schnorr.getPublicKey(sk));
const SERVICE = key('1'); // zap.stream's own key: it signs the stream events
const STRANGER = key('5');
const VIEWER = key('3');
const NOW = Math.floor(Date.now() / 1000);
const ev = (sk, kind, tags, content = '', at = NOW) => nostr.signWith(sk, { kind, created_at: at, tags, content });
const U = (c) => c.repeat(26);
const target = (room) => ({ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U('3')}`, platform: 'zap-stream', room });
const proof = (sk, addr) => hex(schnorr.sign(crypto.createHash('sha256').update(addr).digest('hex'), sk));

/** A NIP-01 relay on loopback: keeps what it is sent (EVENT answered OK), answers a REQ with what it keeps that fits, then EOSE. */
async function fakeRelay() {
    const wss = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const r = { events: [], reqs: [], url: `ws://127.0.0.1:${wss.address().port}`, subs: [] };
    const tagIs = (e, k, vs) => !vs || e.tags.some((x) => x[0] === k && vs.includes(x[1]));
    const fits = (f, e) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey))
        && tagIs(e, 'p', f['#p']) && tagIs(e, 'd', f['#d']) && tagIs(e, 'a', f['#a']) && (!f.since || e.created_at >= f.since);
    r.keep = (e) => {
        r.events.push(e);
        for (const s of r.subs) if (s.ws.readyState === 1 && s.fs.some((f) => fits(f, e))) s.ws.send(JSON.stringify(['EVENT', s.id, e]));
    };
    wss.on('connection', (ws) => ws.on('message', (data) => {
        const m = JSON.parse(data);
        if (m[0] === 'REQ') {
            r.reqs.push(m);
            r.subs = r.subs.filter((s) => !(s.ws === ws && s.id === m[1]));
            r.subs.push({ ws, id: m[1], fs: m.slice(2) });
            for (const e of r.events) if (m.slice(2).some((f) => fits(f, e))) ws.send(JSON.stringify(['EVENT', m[1], e]));
            ws.send(JSON.stringify(['EOSE', m[1]]));
        }
        if (m[0] === 'EVENT') {
            ws.send(JSON.stringify(['OK', m[1].id, nostr.valid(m[1]), '']));
            if (nostr.valid(m[1])) r.keep(m[1]);
        }
    }));
    r.close = () => new Promise((res) => { for (const c of wss.clients) c.terminate(); wss.close(res); });
    return r;
}

/** The person's NIP-46 signer: like a real one, it signs only the kinds the connection was granted. */
async function fakeSigner(relay) {
    const s = { sk: crypto.randomBytes(32), userSk: crypto.randomBytes(32), rights: null, asked: [] };
    s.pk = pub(s.sk);
    s.userPk = pub(s.userSk);
    s.bunker = `bunker://${s.pk}?relay=${encodeURIComponent(relay.url)}&secret=sec`;
    const ws = new WebSocket(relay.url);
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify(['REQ', 'signer', { kinds: [24133], '#p': [s.pk] }]));
    ws.on('message', (data) => {
        const m = JSON.parse(data);
        if (m[0] !== 'EVENT' || m[2].pubkey === s.pk) return;
        const k = nostr.conversationKey(s.sk, m[2].pubkey);
        const req = JSON.parse(nostr.decrypt(m[2].content, k));
        let result;
        let error;
        if (req.method === 'connect') { s.rights = String(req.params[2] || '').split(','); result = 'ack'; }
        if (req.method === 'get_public_key') result = s.userPk;
        if (req.method === 'sign_event') {
            const e = JSON.parse(req.params[0]);
            s.asked.push(e.kind);
            if (s.rights.includes(`sign_event:${e.kind}`)) result = JSON.stringify(nostr.signWith(s.userSk, e));
            else error = 'not allowed';
        }
        ws.send(JSON.stringify(['EVENT', nostr.signWith(s.sk, { kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', m[2].pubkey]],
            content: nostr.encrypt(JSON.stringify({ id: req.id, result, error }), k) })]));
    });
    s.close = () => ws.terminate();
    return s;
}

t('an npub or nprofile is saved as the streamer\'s nprofile with relays that fit; an npub alone only where relays are set', () => {
    const pk = pub(VIEWER);
    const profile = encodeProfile({ pubkey: pk, relays: ['wss://relay.example.org'] });
    assert.deepStrictEqual(parseProfile(profile), { pubkey: pk, relays: ['wss://relay.example.org'] });
    for (const same of [`nostr:${profile}`, `https://zap.stream/p/${profile}`, ` ${profile.toUpperCase()} `]) assert.strictEqual(zapRoom(same), profile, same);
    assert.strictEqual(zapRoom(encodeProfile({ pubkey: pk, relays: ['wss://localhost'] })), null, 'no relay we may open');
    const asNpub = encodeNpub(pk);
    assert.strictEqual(zapRoom(asNpub), null, 'an npub names no relays, and none are set');
    assert.strictEqual(zapRoom(asNpub, { relays: ['wss://relay.example.org', 'ws://private.example'] }), profile, 'with the operator\'s relays (only public wss)');
    assert.strictEqual(zapRoom(`https://zap.stream/p/${asNpub}`, { relays: ['wss://relay.example.org'] }), profile);
    assert.deepStrictEqual(load({}).chat.zapStream, { relays: [], publishers: [] }, 'both empty by default');
    assert.strictEqual(load({}).livePost.nostrChat, false, 'chat writing is off by default');
});

/** NIP-19's npub: bech32 (BIP-173) of the 32-byte key, written out here so the test does not lean on the module's own. */
function encodeNpub(pk) {
    const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
    const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    const polymod = (v) => { let c = 1; for (const x of v) { const top = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((top >>> i) & 1) c ^= GEN[i]; } return c >>> 0; };
    const data = [];
    let acc = 0;
    let bits = 0;
    for (const b of Buffer.from(pk, 'hex')) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); } }
    if (bits) data.push((acc << (5 - bits)) & 31);
    const hrp = [...'npub'];
    const pm = polymod([...hrp.map((c) => c.charCodeAt(0) >> 5), 0, ...hrp.map((c) => c.charCodeAt(0) & 31), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
    return `npub1${[...data, ...[0, 1, 2, 3, 4, 5].map((i) => (pm >>> (5 * (5 - i))) & 31)].map((v) => CHARSET[v]).join('')}`;
}

t('whose live stream it is: their own, a listed publisher\'s naming them Host, or any naming them Host with their proof', () => {
    const me = VIEWER;
    const live = (sk, d, p) => ev(sk, 30311, [['d', d], ['status', 'live'], ...(p ? [p] : [])]);
    assert.strictEqual(followed(live(me, 'mine'), pub(me)), `30311:${pub(me)}:mine`);
    assert.strictEqual(followed(live(SERVICE, 'zs', ['p', pub(me), '', 'host']), pub(me), [pub(SERVICE)]), `30311:${pub(SERVICE)}:zs`, 'zap.stream\'s own shape');
    assert.strictEqual(followed(live(STRANGER, 'lure', ['p', pub(me), '', 'Host']), pub(me), [pub(SERVICE)]), null, 'a stranger naming them Host');
    const addr = `30311:${pub(STRANGER)}:agreed`;
    assert.strictEqual(followed(live(STRANGER, 'agreed', ['p', pub(me), '', 'Host', proof(me, addr)]), pub(me)), addr, 'with their proof');
    assert.strictEqual(followed(live(STRANGER, 'agreed', ['p', pub(me), '', 'Host', proof(STRANGER, addr)]), pub(me)), null, 'a proof by somebody else');
    assert.strictEqual(followed(live(SERVICE, 'zs', ['p', pub(me), '', 'Speaker']), pub(me), [pub(SERVICE)]), null, 'a guest, not the host');
    assert.strictEqual(followed(ev(me, 30311, [['d', 'old'], ['status', 'ended']]), pub(me)), null, 'an ended stream');
});

t('follow-npub: a destination naming the streamer follows their newest live stream; a stranger\'s lure is never read', async () => {
    const relay = await fakeRelay();
    const me = VIEWER;
    const got = [];
    const on = { open: () => got.push(['open']), line: (l) => got.push(['line', l.text, l.writer.owner]), deleted() {}, closed: (w) => got.push(['closed', w]), ended: (w) => got.push(['ended', w]) };
    const driver = createZapStreamDriver({ tls: false, isAllowed: () => true, clock: { now: () => NOW * 1000 }, whoMs: 5, publishers: [pub(SERVICE)] });
    const lure = ev(STRANGER, 30311, [['d', 'lure'], ['status', 'live'], ['p', pub(me), '', 'Host']], '', NOW + 5);
    relay.keep(lure);
    const h = driver.connect(encodeProfile({ pubkey: pub(me), relays: [relay.url] }), on);
    await waitFor(() => got.length, { what: 'open' });
    assert.deepStrictEqual(relay.reqs[0], ['REQ', 'live', { kinds: [30311], authors: [pub(me)] }, { kinds: [30311], '#p': [pub(me)] }]);
    assert.ok(!relay.reqs.some((m) => m[1] === 'chat'), 'no chat asked for: the only live event naming them is a stranger\'s');
    relay.keep(ev(VIEWER, 1311, [['a', `30311:${pub(STRANGER)}:lure`]], 'come to my stream', NOW + 6));
    const first = `30311:${pub(SERVICE)}:first`;
    relay.keep(ev(SERVICE, 30311, [['d', 'first'], ['status', 'live'], ['p', pub(me), '', 'host']], '', NOW + 10));
    await waitFor(() => relay.reqs.some((m) => m[1] === 'chat'), { what: 'the chat of their stream' });
    assert.deepStrictEqual(relay.reqs.find((m) => m[1] === 'chat'), ['REQ', 'chat', { kinds: [1311], '#a': [first], since: NOW }]);
    relay.keep(ev(STRANGER, 1311, [['a', first]], 'hello from the first', NOW + 11));
    relay.keep(ev(me, 1311, [['a', first]], 'thanks', NOW + 12));
    await waitFor(() => got.filter((g) => g[0] === 'line').length === 2, { what: 'two lines' });
    // A new stream, a new address: followed without a new paste; the old stream's lines no longer come.
    const second = `30311:${pub(SERVICE)}:second`;
    relay.keep(ev(SERVICE, 30311, [['d', 'second'], ['status', 'live'], ['p', pub(me), '', 'host']], '', NOW + 20));
    await waitFor(() => relay.reqs.filter((m) => m[1] === 'chat').length === 2, { what: 'the chat of the new stream' });
    assert.deepStrictEqual(relay.reqs.filter((m) => m[1] === 'chat')[1][2]['#a'], [second]);
    relay.keep(ev(STRANGER, 1311, [['a', second]], 'hello from the second', NOW + 21));
    await waitFor(() => got.filter((g) => g[0] === 'line').length === 3, { what: 'the new stream\'s line' });
    assert.deepStrictEqual(got, [['open'], ['line', 'hello from the first', false], ['line', 'thanks', true], ['line', 'hello from the second', false]],
        'never the lure\'s line; the streamer is the owner');
    h.close();
    await relay.close();
});

t('the signer is asked for sign_event:1311 only with chat; a line goes out signed as the person, in their own stream only', async () => {
    const relay = await fakeRelay();
    const signer = await fakeSigner(relay);
    const n = nostr.createNostr({ tls: false, isAllowed: () => true, answerMs: 3000 });
    const plain = await n.connect(signer.bunker);
    assert.deepStrictEqual([signer.rights, plain.chat], [['sign_event:30311', 'sign_event:5'], false]);
    const conn = await n.connect(signer.bunker, { chat: true });
    assert.deepStrictEqual([signer.rights, conn.chat], [['sign_event:30311', 'sign_event:5', 'sign_event:1311'], true]);
    const writer = createZapStreamWriter({ nostr: n, publishers: [pub(SERVICE)], opts: { tls: false, isAllowed: () => true } });
    const d = 'demo-cf-stream';
    relay.keep(ev(SERVICE, 30311, [['d', d], ['status', 'live'], ['p', signer.userPk, '', 'host']], '', NOW - 5));
    const mine = target(encodeNaddr({ author: pub(SERVICE), d, relays: [relay.url] }));

    await assert.rejects(writer.write(mine, 'hello', { nostr: plain, user_id: plain.pubkey }), /Connect Nostr again in Go live and allow chat/);
    assert.deepStrictEqual(signer.asked, [], 'a connection without the right is never asked to sign a chat line');
    const { id } = await writer.write(mine, 'alex (Twitch): hello', { nostr: conn, user_id: conn.pubkey });
    const line = relay.events.find((e) => e.id === id);
    assert.deepStrictEqual([line.kind, line.pubkey, line.content, line.tags], [1311, signer.userPk, 'alex (Twitch): hello', [['a', `30311:${pub(SERVICE)}:${d}`, relay.url]]]);
    assert.strictEqual(await writer.remove(mine, id, { nostr: conn }), true);
    const del = relay.events.at(-1);
    assert.deepStrictEqual([del.kind, del.pubkey, del.tags], [5, signer.userPk, [['e', id], ['k', '1311']]], 'a NIP-09 deletion by the same author');

    relay.keep(ev(SERVICE, 30311, [['d', 'theirs'], ['status', 'live'], ['p', pub(STRANGER), '', 'host']], '', NOW - 5));
    const before = relay.events.length;
    await assert.rejects(writer.write(target(encodeNaddr({ author: pub(SERVICE), d: 'theirs', relays: [relay.url] })), 'hi', { nostr: conn }), /not a host of this zap\.stream stream/);
    assert.strictEqual(relay.events.length, before, 'nothing written in somebody else\'s stream');
    const follow = target(encodeProfile({ pubkey: signer.userPk, relays: [relay.url] }));
    const again = await writer.write(follow, 'in the stream I follow', { nostr: conn });
    assert.deepStrictEqual(relay.events.find((e) => e.id === again.id).tags[0].slice(0, 2), ['a', `30311:${pub(SERVICE)}:${d}`], 'the npub\'s live stream');
    signer.close();
    await relay.close();
});

t('one chat everywhere writes zap.stream as the owner\'s Nostr with chat allowed; its copy comes back as an echo, a deletion follows', async () => {
    const relay = await fakeRelay();
    const signer = await fakeSigner(relay);
    const n = nostr.createNostr({ tls: false, isAllowed: () => true, answerMs: 3000 });
    const conn = await n.connect(signer.bunker, { chat: true });
    const writer = createZapStreamWriter({ nostr: n, publishers: [pub(SERVICE)], opts: { tls: false, isAllowed: () => true } });
    relay.keep(ev(SERVICE, 30311, [['d', 'demo'], ['status', 'live'], ['p', signer.userPk, '', 'host']], '', NOW - 5));
    const row = { state: 'connected', secret: { ...conn, chat: true } };
    const store = { definitions: { row: async () => ({ owner_subject: 'usr_x' }) }, livePost: { account: async () => row } };
    const accounts = ownTokens(null, null, null, nostrAccounts(store));
    const out = createRelayOut({ writers: { 'zap-stream': writer }, accounts, log: silent });
    const tg = { ...target(encodeNaddr({ author: pub(SERVICE), d: 'demo', relays: [relay.url] })), chat_write: 1 };
    out.sync([tg]);
    out.offer({ id: 'twitch:1', stream_id: tg.stream_id, born_on: 'twitch', text: 'hello', writer: { id: '9', name: 'alex' }, may_go_out: true });
    await out.flush();
    const line = relay.events.find((e) => e.kind === 1311);
    assert.deepStrictEqual([line.content, line.pubkey, out.status()[0].written], ['alex (Twitch): hello', signer.userPk, 1]);
    assert.strictEqual(out.isEcho(tg, { id: line.id, text: line.content, writer: { id: line.pubkey } }), true, 'our copy, read back');
    out.deleted(['twitch:1']);
    await out.flush();
    assert.deepStrictEqual(relay.events.at(-1).tags, [['e', line.id], ['k', '1311']]);

    // Why not, in plain words: each way a Nostr connection can be missing the right.
    const need = async (r, room = tg.room) => ownTokens(null, null, null, nostrAccounts({ ...store, livePost: { account: async () => r } })).chatNeed({ ...tg, room });
    assert.strictEqual(await need(null), 'not_connected');
    assert.strictEqual(await need({ state: 'connected', secret: { ...conn, chat: false } }), 'no_right');
    assert.strictEqual(await need(row, encodeProfile({ pubkey: pub(STRANGER), relays: [relay.url] })), 'other_channel');
    assert.strictEqual(await need(row), null);
    assert.strictEqual(await ownTokens(null, null, null, null).chatNeed(tg), 'writes_off', 'the switch off: nobody is asked to connect');
    const off = createRelayOut({ writers: { 'zap-stream': writer }, accounts: ownTokens(null, null, null, nostrAccounts({ ...store, livePost: { account: async () => ({ ...row, secret: { ...conn, chat: false } }) } })), log: silent });
    off.sync([tg]);
    off.offer({ id: 'twitch:2', stream_id: tg.stream_id, born_on: 'twitch', text: 'hi', writer: { id: '9', name: 'alex' }, may_go_out: true });
    await off.flush();
    assert.deepStrictEqual([off.status()[0].error, off.status()[0].connect], ['Connect Nostr again in Go live and allow chat: your signer was asked for live posts only.', 'no_right']);
    assert.strictEqual(connectLine(off.status()), 'Connect your Nostr account in Go live, with chat, so OpenVibe can write your chat there.');
    signer.close();
    await relay.close();
});

/** One chat everywhere over the owner's Nostr with chat allowed, and live-post's own kind 30311 events (d = the session). */
async function goLive() {
    const relay = await fakeRelay();
    const signer = await fakeSigner(relay);
    const n = nostr.createNostr({ tls: false, isAllowed: () => true, answerMs: 3000 });
    const conn = await n.connect(signer.bunker, { chat: true });
    const store = { definitions: { row: async () => ({ owner_subject: 'usr_x' }) }, livePost: { account: async () => ({ state: 'connected', secret: conn }) } };
    const writer = createZapStreamWriter({ nostr: n, publishers: [pub(SERVICE)], opts: { tls: false, isAllowed: () => true } });
    const out = createRelayOut({ writers: { 'zap-stream': writer }, accounts: ownTokens(null, null, null, nostrAccounts(store)), log: silent });
    const post = (c) => ({ session_id: `ses_${U(c)}`, title: 'Demo', text: 'Live now', end_text: 'Thanks', link: 'https://live.example.org/s/demo', live_at: Date.now() - 1000 });
    const at = (room, c, dst = '3') => ({ ...target(room), session_id: `ses_${U(c)}`, destination_id: `dst_${U(dst)}`, chat_write: 1 });
    const say = (text) => out.say({ stream_id: `std_${U('2')}`, text, as: 'streamer' });
    const tagOf = (r) => (r.sent ? relay.events.find((e) => e.id === r.id).tags[0][1] : null);
    const close = async () => { signer.close(); await relay.close(); };
    return { relay, n, conn, out, post, at, say, tagOf, close };
}

t('restart-within-minute: following an npub, a new session on the same destination writes in its own live stream, never the ended one', async () => {
    const z = await goLive();
    const [p1, p2] = [z.post('a'), z.post('b')];
    const room = encodeProfile({ pubkey: z.conn.pubkey, relays: [z.relay.url] });
    await z.n.live(z.conn, p1);
    z.out.sync([z.at(room, 'a')]);
    const one = `30311:${z.conn.pubkey}:${p1.session_id}`;
    assert.deepStrictEqual((await z.say('first')).map(z.tagOf), [one]);
    assert.deepStrictEqual((await z.say('again')).map(z.tagOf), [one], 'an unchanged session keeps its stream');
    await z.n.ended(z.conn, { ...p1, ended_at: Date.now() });
    z.out.sync([]);
    await z.n.live(z.conn, p2);
    z.out.sync([z.at(room, 'b')]);
    const got = await z.say('second');
    assert.deepStrictEqual(got.map((r) => [r.sent, z.tagOf(r)]), [[true, `30311:${z.conn.pubkey}:${p2.session_id}`]], 'session 2 only, within the minute');
    assert.strictEqual(z.relay.events.filter((e) => e.kind === 1311 && e.tags[0][1] === one).length, 2, 'nothing more in the ended stream');
    await z.close();
});

t('a fixed naddr is written only while its newest event says live: after its end, nothing, even on a cold lookup; a live one is written', async () => {
    const z = await goLive();
    const [p1, p2] = [z.post('a'), z.post('b')];
    const naddr = (p) => encodeNaddr({ author: z.conn.pubkey, d: p.session_id, relays: [z.relay.url] });
    await z.n.live(z.conn, p1);
    z.out.sync([z.at(naddr(p1), 'a')]);
    assert.deepStrictEqual((await z.say('while live')).map((r) => r.sent), [true]);
    await z.n.ended(z.conn, { ...p1, ended_at: Date.now() });
    await z.n.live(z.conn, p2);
    const lines = () => z.relay.events.filter((e) => e.kind === 1311).length;
    const before = lines();
    // The same destination in session 2 (its naddr still names session 1), and another naming session 2.
    z.out.sync([z.at(naddr(p1), 'b'), z.at(naddr(p2), 'b', '4')]);
    const got = await z.say('during 2');
    assert.deepStrictEqual(got.map((r) => [r.destination_id, r.sent, r.why || null]), [
        [`dst_${U('3')}`, false, 'Your zap.stream stream is not live on Nostr now, so nothing is written there. We look again shortly.'],
        [`dst_${U('4')}`, true, null]]);
    assert.strictEqual(z.tagOf(got[1]), `30311:${z.conn.pubkey}:${p2.session_id}`);
    assert.strictEqual(lines(), before + 1, 'nothing in the ended stream');
    // A writer that never looked before (a restart): the ended stream is still not written to.
    const cold = createZapStreamWriter({ nostr: z.n, opts: { tls: false, isAllowed: () => true } });
    await assert.rejects(cold.write(z.at(naddr(p1), 'b'), 'cold', { nostr: z.conn, user_id: z.conn.pubkey }), (e) => e.rateLimited === true && /not live on Nostr now/.test(e.message));
    assert.strictEqual(lines(), before + 1);
    await z.close();
});

t.run();
