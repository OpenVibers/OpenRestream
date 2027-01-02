'use strict';
// Paid lines, gifts and subs in the one chat (server/chat/paid.js and the drivers): openre.chat.message's paid, gift and
// member_months filled as openvibe-contracts PR #665 maps them, from each platform's own shapes (test/fixtures/chat-paid.json):
// Twitch bits, subs, a resub without words, an anonymous gift of many (one line, not one a person); YouTube's API (JPY, the
// top tier, a sticker, members, a gift and the lines of those who got one) and its page (a currency it names, one it does
// not); Kick's gifted subs; Rumble's rants. Every line goes out even without an amount, and every event fits the schema.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const { suite, silent, waitFor, manualClock, ROOT } = require('./helpers');
const { load } = require('../server/config');
const { createChatRelay, cleanLine } = require('../server/chat/relay');
const { createRelayOut, render } = require('../server/chat/relay-out');
const { createTwitchDriver } = require('../server/chat/twitch');
const { createKickDriver } = require('../server/chat/kick');
const { fromApi, fromPage } = require('../server/chat/youtube');
const { linesOf } = require('../server/chat/rumble');
const { minorDigits, intlDigits, forChat, fromMicros, fromShown, marksOf, paidWords } = require('../server/chat/paid');
const { digitsOf, read: readLines } = require('openvibe-shared/ov-relay-lines');

const t = suite('chat-paid');
const F = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'chat-paid.json'), 'utf8'));
const ajv = addFormats(new Ajv({ strict: false }));
const schema = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'capabilities-proposal', 'events', 'openre.chat.message.v1.json'), 'utf8')));
const U = (c) => c.repeat(26);
const target = (platform, room) => ({ session_id: `ses_${U('1')}`, stream_id: `std_${U('2')}`, destination_id: `dst_${U(platform === 'twitch' ? '3' : '4')}`, platform, room });
const marks = (l) => ({ paid: l.paid, gift: l.gift, member_months: l.member_months });
const fits = (platform, line) => {
    const payload = { ...target(platform, 'room'), platform, ...cleanLine(line, Date.now()), echo: false };
    assert.ok(schema(payload), `${platform} ${line.id}: ${JSON.stringify(schema.errors)}`);
    return payload;
};

/** A WebSocket as a fake: opens at once, records what is sent, and the test says what the platform sends. */
class FakeWs extends EventEmitter {
    constructor(url) { super(); this.url = url; this.sent = []; FakeWs.last = this; setImmediate(() => this.emit('open')); }
    send(s) { this.sent.push(s); }
    close() { this.emit('close'); }
    terminate() { this.emit('close'); }
}

/** A relay reading one platform through its driver, and the events it wrote. */
function relayWith(platform, driver, out = null) {
    const events = [];
    const relay = createChatRelay({ config: load({}), events: { enqueue: async (e) => { events.push(e); } }, drivers: { [platform]: driver }, out, log: silent });
    const lines = async () => { await relay.flush(); return events.filter((e) => e.event_type === 'openre.chat.message').map((e) => e.payload); };
    return { relay, lines };
}

t('the money rules: minor units by ISO 4217, micros cut to them, a shown amount only when it names one currency', () => {
    assert.deepStrictEqual(['USD', 'JPY', 'KWD', 'EUR'].map(minorDigits), [2, 0, 3, 2]);
    assert.deepStrictEqual(['usd', 'XXY', '', null, 'DOLLAR'].map(minorDigits), [null, null, null, null, null], 'not a currency: none, never a guess');
    assert.deepStrictEqual(fromMicros('1000000000', 'JPY'), { amount_minor: 1000, currency: 'JPY' }, '¥1,000 is 1000, not 100000');
    assert.deepStrictEqual(fromMicros('5000000', 'USD'), { amount_minor: 500, currency: 'USD' });
    assert.deepStrictEqual(fromMicros('1500000', 'KWD'), { amount_minor: 1500, currency: 'KWD' });
    assert.deepStrictEqual([fromMicros('0', 'USD'), fromMicros('5000000', null), fromMicros('5e6', 'USD'), fromMicros('9000', 'USD')], [null, null, null, null]);
    assert.deepStrictEqual(fromShown('$5.00'), { amount_minor: 500, currency: 'USD' });
    assert.deepStrictEqual(fromShown('¥1,000'), { amount_minor: 1000, currency: 'JPY' });
    assert.deepStrictEqual(fromShown('CA$10.00'), { amount_minor: 1000, currency: 'CAD' });
    assert.deepStrictEqual(fromShown('CN¥68.00'), { amount_minor: 6800, currency: 'CNY' });
    assert.deepStrictEqual(fromShown('SEK\u00a050.00'), { amount_minor: 5000, currency: 'SEK' });
    assert.deepStrictEqual(['kr 50,00', '5.00', '₿1', '¥10.5', 'XYZ 5.00', '$0.00', ''].map(fromShown), [null, null, null, null, null, null, null],
        'a currency the page does not name, a fraction the currency has not, or nothing: no paid');
});

t('every currency by ISO 4217, as Chat reads amount_minor (openvibe-shared digitsOf), never by Intl: IDR, HUF, PKR, COP have cents', () => {
    const codes = ['IDR', 'HUF', 'PKR', 'COP', 'IQD', 'KWD', 'JPY', 'USD'];
    assert.deepStrictEqual(codes.map(minorDigits), [2, 2, 2, 2, 3, 3, 0, 2]);
    assert.deepStrictEqual(codes.map(minorDigits), codes.map(digitsOf), 'the same digits Chat reads the amount with');
    // YouTube's amountMicros: Rp50.000, Ft1.000, Rs 500, COL$20.000, IQD 25.000, KWD 1.500, ¥1,000, $5.00.
    const superChat = (amountMicros, currency) => {
        const y = F.youtubeApi.superChatJpy;
        return fromApi({ ...y, snippet: { ...y.snippet, superChatDetails: { ...y.snippet.superChatDetails, amountMicros, currency } } }).line.paid.amount_minor;
    };
    assert.deepStrictEqual([['50000000000', 'IDR'], ['1000000000', 'HUF'], ['500000000', 'PKR'], ['20000000000', 'COP'], ['25000000000', 'IQD'],
        ['1500000', 'KWD'], ['1000000000', 'JPY'], ['5000000', 'USD']].map(([m, c]) => superChat(m, c)),
    [5000000, 100000, 50000, 2000000, 25000000, 1500, 1000, 500], 'IDR 50,000 is 5000000, not 50000');
    assert.deepStrictEqual(fromMicros('1234567', 'IDR'), { amount_minor: 123, currency: 'IDR' }, 'a part of a cent is cut');
    // An amount as the page shows it, with and without decimals.
    assert.deepStrictEqual(['IDR 50,000', 'IDR\u00a050,000.50', 'HUF 1,000.00', 'PKR 500', 'KWD 1.500', '¥1,000', '$5'].map(fromShown), [
        { amount_minor: 5000000, currency: 'IDR' }, { amount_minor: 5000050, currency: 'IDR' }, { amount_minor: 100000, currency: 'HUF' },
        { amount_minor: 50000, currency: 'PKR' }, { amount_minor: 1500, currency: 'KWD' }, { amount_minor: 1000, currency: 'JPY' },
        { amount_minor: 500, currency: 'USD' }]);
    assert.deepStrictEqual(['Rp50,000', 'Rp 50,000.00', 'IDR 5.001', '¥1,000.5'].map(fromShown), [null, null, null, null],
        '"Rp" names no single currency here, and no more digits than the currency has');
    // Written in another platform's chat, the amount says what Chat shows for it.
    assert.deepStrictEqual([{ kind: 'super_chat', amount_minor: 5000000, currency: 'IDR' }, { kind: 'rant', amount_minor: 25000000, currency: 'IQD' },
        { kind: 'tip', amount_minor: 123456, currency: 'HUF' }].map(paidWords),
    ['IDR 50,000.00 Super Chat', 'IQD 25,000.000 rant', 'HUF 1,234.56 tip']);
    assert.strictEqual(paidWords({ kind: 'super_chat', amount_minor: 5000000, currency: 'IDR' }), `${readLines({ paid: { kind: 'super_chat', amount_minor: 5000000, currency: 'IDR' } }).chip.replace(/\s/g, ' ')} Super Chat`);
});

// Chat main (OpenVibe.Chat 7aea242c public/web/paid-lines.js amount()), the reader every line has met until now: Intl's
// digits ('en'). Chat #1367 reads with openvibe-shared ov-relay-lines (readLines, ISO 4217's digits) instead.
function chatMainChip(p) {
    const money = new Intl.NumberFormat('en', { style: 'currency', currency: p.currency });
    const digits = money.resolvedOptions().maximumFractionDigits;
    let s = String(p.amount_minor);
    if (digits > 0) { s = s.length > digits ? s : '0'.repeat(digits - s.length + 1) + s; s = `${s.slice(0, -digits)}.${s.slice(-digits)}`; }
    return money.format(s).replace(/\s/g, ' ');
}

t('reader-cutover: Chat main reads every amount as it did (IDR 50,000 is 50000) until OPENRE_CHAT_PAID_ISO4217, whose lines say version 2', async () => {
    const y = F.youtubeApi.superChatJpy;
    const item = (amountMicros, currency) => ({ ...y, id: `${y.id}-${currency}`, snippet: { ...y.snippet, superChatDetails: { ...y.snippet.superChatDetails, amountMicros, currency } } });
    const read = async (env) => {
        const events = [];
        const kept = [];
        const out = { isEcho: () => false, paid: (id, p) => kept.push(p) };
        const relay = createChatRelay({ config: load(env), events: { enqueue: async (e) => { events.push(e); } }, log: silent, out,
            drivers: { youtube: { connect: (room, on) => { setImmediate(() => { on.open(); for (const [m, c] of [['50000000000', 'IDR'], ['5000000', 'USD']]) on.line(fromApi(item(m, c)).line); }); return { close() {} }; } } } });
        relay.sync([target('youtube', 'UCsomeone')]);
        await waitFor(() => events.filter((e) => e.event_type === 'openre.chat.message').length >= 2, { what: 'two lines' });
        relay.stopAll();
        return { got: events.filter((e) => e.event_type === 'openre.chat.message'), kept };
    };
    const off = await read({});
    assert.deepStrictEqual(off.got.map((e) => chatMainChip(e.payload.paid)), ['IDR 50,000', '$5.00'], 'Chat main: IDR 50,000, not IDR 5,000,000');
    assert.deepStrictEqual(off.got.map((e) => [e.version === undefined ? 1 : e.version, e.payload.paid.amount_minor, e.payload.paid.currency]),
        [[1, 50000, 'IDR'], [1, 500, 'USD']], 'as base f228b738 sent it: version 1, Intl\'s digits');
    assert.strictEqual(load({}).chat.paidIso4217, false, 'off by default');
    for (const e of off.got) assert.ok(schema(e.payload), JSON.stringify(schema.errors));
    const on = await read({ OPENRE_CHAT_PAID_ISO4217: 'on' });
    assert.deepStrictEqual(on.got.map((e) => [e.version, e.payload.paid.amount_minor, e.payload.paid.currency]), [[2, 5000000, 'IDR'], [2, 500, 'USD']]);
    assert.deepStrictEqual(on.got.map((e) => readLines({ paid: e.payload.paid }).chip.replace(/\s/g, ' ')), ['IDR 50,000.00', '$5.00'], 'Chat #1367: the same amounts');
    // A reader of both tells an old amount from a new one by the version, on replay too: the same money either way.
    const either = (e) => (e.version >= 2 ? readLines({ paid: e.payload.paid }).chip.replace(/\s/g, ' ') : chatMainChip(e.payload.paid)).replace(/\.00$/, '');
    assert.deepStrictEqual([...off.got, ...on.got].map(either), ['IDR 50,000', '$5', 'IDR 50,000', '$5']);
    // Written into another platform's chat, the words are by ISO 4217 whatever Chat reads.
    assert.deepStrictEqual([...off.kept, ...on.kept].map(paidWords), ['IDR 50,000.00 Super Chat', '$5.00 Super Chat', 'IDR 50,000.00 Super Chat', '$5.00 Super Chat']);
    // Lines with no money stay version 1; a part of Chat main's unit is cut, less than one is no paid (the line goes).
    assert.deepStrictEqual([forChat({ kind: 'bits', bits: 5 }, true).version, forChat(undefined, true).version], [1, 1]);
    assert.deepStrictEqual(['IDR', 'HUF', 'JPY', 'KWD', 'USD'].map(intlDigits), [0, 0, 0, 3, 2]);
    assert.deepStrictEqual(forChat({ kind: 'tip', amount_minor: 5000050, currency: 'IDR' }, false), { paid: { kind: 'tip', amount_minor: 50000, currency: 'IDR' }, version: 1 });
    assert.deepStrictEqual(forChat({ kind: 'tip', amount_minor: 50, currency: 'IDR' }, false), { paid: undefined, version: 1 });
    assert.strictEqual(cleanLine({ id: 'a', text: 'hi', writer: { name: 'a' }, paid: { kind: 'tip', amount_minor: 50, currency: 'IDR' } }, Date.now()).paid, undefined);
});

t('Twitch: bits are paid in bits with the cheer tier, subs and resubs their months, a gift of many one line', async () => {
    const driver = createTwitchDriver({ WebSocketImpl: FakeWs, answerMs: 60000 });
    const { relay, lines } = relayWith('twitch', driver);
    relay.sync([target('twitch', 'some_one')]);
    await waitFor(() => FakeWs.last && FakeWs.last.sent.length >= 3, { what: 'the join' });
    const ws = FakeWs.last;
    const tw = F.twitch;
    ws.emit('message', [':tmi.twitch.tv ROOMSTATE #some_one', tw.cheer, tw.bigCheer, tw.resubWithWords, tw.resubWithoutWords, tw.newSub,
        tw.anonMysteryGift, ...tw.anonMysteryGiftEach, tw.singleGift, tw.raid].join('\r\n'));
    await waitFor(async () => (await lines()).length >= 7, { what: 'seven lines' });
    const got = await lines();
    relay.stopAll();
    assert.deepStrictEqual(got.map((l) => [l.writer.login, l.text]), [
        ['ronni', 'cheer100 Hello'],
        ['big', 'Cheer5000 Cheer5000 so good'],
        ['ronni', 'Great stream -- keep it up!'],
        ['quiet_one', 'Quiet_One subscribed at Tier 2. They\'ve subscribed for 14 months!'],
        ['new_here', 'New_Here subscribed at Tier 1.'],
        ['ananonymousgifter', 'An anonymous user is gifting 3 Tier 1 Subs to some_one\'s community!'],
        ['tww2', 'TWW2 gifted a Tier 3 sub to Mr_Woodchuck!'],
    ], 'a resub without words says Twitch\'s words; the gift of three is one line, the three it gave are none; a raid is no line');
    assert.deepStrictEqual(got.map(marks), [
        { paid: { kind: 'bits', bits: 100, tier: 2 }, gift: undefined, member_months: undefined },
        { paid: { kind: 'bits', bits: 10000, tier: 5 }, gift: undefined, member_months: undefined },
        { paid: undefined, gift: undefined, member_months: 6 },
        { paid: undefined, gift: undefined, member_months: 14 },
        { paid: undefined, gift: undefined, member_months: 1 },
        { paid: undefined, gift: { count: 3, tier: 1 }, member_months: undefined },
        { paid: undefined, gift: { count: 1, tier: 3 }, member_months: undefined },
    ], 'a Prime resub has no paid (Twitch gives no amount); a new sub counted 0 months is 1');
    assert.deepStrictEqual(got[0].writer, { id: '12345678', login: 'ronni', name: 'Ronni', color: '#FF0000', picture: null, owner: false, badges: [{ id: 'bits', version: '100' }] });
    assert.strictEqual(got[2].writer.id, '87654321', 'a notice\'s writer from its tags');
    for (const l of got) assert.ok(schema(l), JSON.stringify(schema.errors));
    assert.ok(!JSON.stringify(got).includes('Got_One') && !JSON.stringify(got).includes('got_two'), 'never who got a gift');
});

t('YouTube API: Super Chats in their own currency (JPY), the tier at most 5, a sticker, members, one gift line and none a person', () => {
    const y = F.youtubeApi;
    const l = (k) => (fromApi(y[k]) || {}).line;
    assert.deepStrictEqual([l('superChatJpy').text, l('superChatJpy').paid], ['がんばって！', { kind: 'super_chat', amount_minor: 1000, currency: 'JPY', tier: 4 }]);
    assert.deepStrictEqual(l('superChatTopTier').paid, { kind: 'super_chat', amount_minor: 50000, currency: 'USD', tier: 5 });
    assert.deepStrictEqual([l('superSticker').text, l('superSticker').paid], ['A cat waving', { kind: 'super_sticker', amount_minor: 200, currency: 'EUR', tier: 1 }]);
    assert.deepStrictEqual([l('newMember').member_months, l('upgrade').member_months, l('upgrade').text], [1, undefined, 'Upgraded to Big Fans!'], 'an upgrade is no new month');
    assert.deepStrictEqual([l('milestoneWithoutWords').text, l('milestoneWithoutWords').member_months], ['Member for 12 months', 12]);
    assert.deepStrictEqual([l('gifting').gift, l('gifting').paid], [{ count: 5 }, undefined], 'no tier: YouTube names its levels');
    assert.strictEqual(fromApi(y.giftReceived), null, 'one who got a gifted membership: no line, the gift would count twice');
    const noCurrency = { ...y.superChatJpy, snippet: { ...y.superChatJpy.snippet, superChatDetails: { amountMicros: '1000000000', tier: 4 } } };
    assert.deepStrictEqual([l('superChatJpy') && fromApi(noCurrency).line.text, fromApi(noCurrency).line.paid], ['がんばって！', undefined], 'no currency: no paid, the line still goes');
    for (const k of Object.keys(y)) if (l(k)) fits('youtube', l(k));
});

t('YouTube page: an amount only where the page names its currency, stickers, months from the header, gifts from theirs', () => {
    const p = F.youtubePage;
    const l = (k) => (fromPage(p[k]) || {}).line;
    assert.deepStrictEqual([l('paidUsd').text, l('paidUsd').paid, l('paidUsd').writer.picture], ['take my money', { kind: 'super_chat', amount_minor: 500, currency: 'USD' }, 'https://yt4.ggpht.test/d64.jpg']);
    assert.deepStrictEqual([l('paidJpyNoWords').text, l('paidJpyNoWords').paid], ['¥1,000', { kind: 'super_chat', amount_minor: 1000, currency: 'JPY' }], 'no words: the amount shown is its text');
    assert.deepStrictEqual([l('paidCad').text, l('paidCad').paid], ['eh 🍁', { kind: 'super_chat', amount_minor: 1000, currency: 'CAD' }]);
    assert.deepStrictEqual(l('paidCode').paid, { kind: 'super_chat', amount_minor: 5000, currency: 'SEK' });
    assert.deepStrictEqual([l('paidUnnamed').text, l('paidUnnamed').paid], ['which crowns?', undefined], '"kr" is several currencies: no paid, never a guess, the line goes');
    assert.deepStrictEqual([l('sticker').text, l('sticker').paid], ['A cat waving', { kind: 'super_sticker', amount_minor: 200, currency: 'EUR' }]);
    assert.deepStrictEqual([l('milestone').text, l('milestone').member_months, l('milestone').writer.badges], ['a whole year!', 12, [{ id: 'member', version: null }]]);
    assert.deepStrictEqual([l('newMember').text, l('newMember').member_months], ['Welcome to Fans!', undefined], 'the header says no months: none');
    assert.deepStrictEqual([l('giftPurchase').text, l('giftPurchase').gift, l('giftPurchase').writer.name, l('giftPurchase').id],
        ['Gifted 20 Some Channel memberships', { count: 20 }, 'Giver', 'ChwKGkNQ-gift']);
    assert.strictEqual(fromPage(p.giftRedeemed), null, 'one who got one: no line');
    for (const k of Object.keys(p)) if (l(k)) fits('youtube', l(k));
});

t('Kick: gifted subs are one line of the gifter with how many, never whom; an anonymous one still goes; subs their months', async () => {
    const fetchImpl = async (url) => (url.endsWith('/api/v2/channels/some_one') ? Response.json({ id: 7, slug: 'some_one', chatroom: { id: 668 } })
        : Response.json({ data: { connections: [{ provider: 'pusher', credentials: { app_key: 'a'.repeat(20), cluster: 'eu1' } }] } }));
    const driver = createKickDriver({ fetchImpl, WebSocketImpl: FakeWs, urls: { site: 'https://kick.test', web: 'https://web.kick.test' }, log: silent });
    FakeWs.last = null;
    const { relay, lines } = relayWith('kick', driver);
    relay.sync([target('kick', 'some_one')]);
    await waitFor(() => FakeWs.last, { what: 'the socket' });
    const ws = FakeWs.last;
    const frame = (f) => ws.emit('message', JSON.stringify(f));
    frame({ event: 'pusher_internal:subscription_succeeded', channel: 'chatrooms.668.v2', data: '{}' });
    for (const k of ['giftedSubs', 'anonGift', 'resub', 'newSub']) frame(F.kick[k]);
    frame(F.kick.giftedSubs); // Pusher again with the same event: the same id, so Chat keeps it once
    frame({ ...F.kick.resub, channel: 'channel.7' }); // not the chat room: no line
    await waitFor(async () => (await lines()).length >= 5, { what: 'five lines' });
    const got = await lines();
    relay.stopAll();
    assert.strictEqual(got.length, 5);
    assert.deepStrictEqual(got.map((l) => [l.writer.name, l.text, l.gift, l.member_months]), [
        ['Generous_One', 'Generous_One gifted 3 subs', { count: 3 }, undefined],
        ['someone', 'Someone gifted 1 sub', { count: 1 }, undefined],
        ['Loyal_Fan', 'Loyal_Fan subscribed for 6 months', undefined, 6],
        ['Fresh', 'Fresh subscribed', undefined, 1],
        ['Generous_One', 'Generous_One gifted 3 subs', { count: 3 }, undefined],
    ]);
    assert.strictEqual(got[4].id, got[0].id, 'an id from the event\'s body');
    assert.match(got[0].id, /^s[A-Za-z0-9_-]{23}$/);
    assert.ok(got.every((l) => l.paid === undefined), 'Kick gives no amount');
    assert.ok(!/got_one|got_two|lucky/.test(JSON.stringify(got)), 'never the gifted names');
    for (const l of got) assert.ok(schema(l), JSON.stringify(schema.errors));
});

t('Rumble: a rant\'s amount is paid in US dollars and its text the person\'s words; no amount, no paid', () => {
    const rant = (username, text, cents, extra = {}) => ({ username, badges: [], text, created_on: '2027-01-01T00:00:01+00:00', amount_cents: cents, expires_on: '2027-01-01T00:05:01+00:00', ...extra });
    const lines = linesOf({ livestreams: [{ id: 'v1', chat: { recent_messages: [], recent_rants: [rant('A', 'thanks!', 500), rant('B', '', 1000), rant('C', 'nothing said', 0)] } }] });
    assert.deepStrictEqual(lines.map((l) => [l.text, l.paid]), [['thanks!', { kind: 'rant', amount_minor: 500, currency: 'USD' }],
        ['Rant', { kind: 'rant', amount_minor: 1000, currency: 'USD' }], ['nothing said', undefined]]);
    for (const l of lines) fits('rumble', l);
});

t('the relay keeps only whole marks: bits never with money, money never without its currency, bounds as the schema has them', () => {
    const base = { id: 'x', text: 'hi', writer: { name: 'a' } };
    const k = (extra) => marksOf({ ...base, ...extra });
    assert.deepStrictEqual(k({ paid: { kind: 'bits', bits: 5, amount_minor: 5, currency: 'USD' } }), { paid: { kind: 'bits', bits: 5 } }, 'bits: no money amount made up');
    assert.deepStrictEqual(k({ paid: { kind: 'rant', amount_minor: 500 } }), {}, 'no currency: no paid');
    assert.deepStrictEqual(k({ paid: { kind: 'rant', amount_minor: 500, currency: 'usd' } }), {});
    assert.deepStrictEqual(k({ paid: { kind: 'rant', amount_minor: 0, currency: 'USD' } }), {});
    assert.deepStrictEqual(k({ paid: { kind: 'bribe', amount_minor: 500, currency: 'USD' } }), {});
    assert.deepStrictEqual(k({ paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 9 } }), { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD' } });
    assert.deepStrictEqual(k({ gift: { count: 10001 } }), {});
    assert.deepStrictEqual(k({ gift: { count: 2, to: ['x'] } }), { gift: { count: 2 } }, 'never whom');
    assert.deepStrictEqual([k({ member_months: 0 }), k({ member_months: 1201 }), k({ member_months: 1.5 })], [{}, {}, {}]);
    const plain = cleanLine(base, Date.now());
    assert.ok(!('paid' in plain) && !('gift' in plain) && !('member_months' in plain), 'a line nobody paid for has none of them');
});

t('written into other chats, a paid line names it in words: "gave 500 bits", "$5.00 rant", "¥1,000 Super Chat"', async () => {
    assert.deepStrictEqual([{ kind: 'bits', bits: 500 }, { kind: 'bits', bits: 1 }, { kind: 'rant', amount_minor: 500, currency: 'USD' },
        { kind: 'super_chat', amount_minor: 1000, currency: 'JPY' }, { kind: 'super_sticker', amount_minor: 1500, currency: 'KWD' }, null].map(paidWords),
    ['gave 500 bits', 'gave 1 bit', '$5.00 rant', '¥1,000 Super Chat', 'KWD 1.500 Super Sticker', null]);
    assert.strictEqual(render({ text: 'hi', paid: { kind: 'bits', bits: 500 } }), 'gave 500 bits: hi');
    // The relay reads a cheer on Twitch; Chat clears it by its id alone; relay-out writes it in Kick with its words.
    const written = [];
    const kick = { max: 500, links: false, plain: false, limits: () => ({ lines: 15, perMs: 30000 }),
        write: async (d, text) => { written.push(text); return { id: `k-${written.length}` }; }, remove: async () => true };
    const out = createRelayOut({ writers: { kick }, accounts: { forDestination: async () => ({ token: 'tok', user_id: '1', login: 'bot' }) }, clock: manualClock(), log: silent });
    out.sync([target('kick', 'some_one')]);
    FakeWs.last = null;
    const { relay, lines } = relayWith('twitch', createTwitchDriver({ WebSocketImpl: FakeWs, answerMs: 60000 }), out);
    relay.sync([target('twitch', 'some_one')]);
    await waitFor(() => FakeWs.last && FakeWs.last.sent.length >= 3, { what: 'the join' });
    FakeWs.last.emit('message', `:tmi.twitch.tv ROOMSTATE #some_one\r\n${F.twitch.cheer}\r\n${F.twitch.resubWithWords}`);
    await waitFor(async () => (await lines()).length >= 2, { what: 'the cheer and the resub' });
    relay.stopAll();
    const [cheer, resub] = await lines();
    const cleared = (l) => ({ id: `twitch:${l.id}`, stream_id: target('kick').stream_id, born_on: 'twitch', text: l.text, writer: { id: l.writer.id, name: l.writer.name }, may_go_out: true });
    assert.strictEqual(out.offer(cleared(cheer)), 1);
    assert.strictEqual(out.offer(cleared(resub)), 1);
    await out.flush();
    assert.deepStrictEqual(written, ['Ronni (Twitch): gave 100 bits: cheer100 Hello', 'Ronni (Twitch): Great stream -- keep it up!']);
});

t.run();
