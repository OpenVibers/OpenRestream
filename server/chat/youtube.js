'use strict';
/**
 * YouTube chat (moved from OpenVibe.Live chat-relay-service.js _connectYouTubeApi / _connectYouTube, 00cd997f). The room
 * is the channel id (UC…, destinations.channel_ref).
 *
 * With the streamer's YouTube sign-in (`token(target)` answers an access token), the official liveChat API:
 *   - the chat is the newest active broadcast's, else the newest upcoming one's (a reconnect makes YouTube start a new
 *     broadcast with a new chat; the first listed may be a stale one). None yet: asked again after 15 s, 30 s, 1 min …
 *     at most 5 min, so a channel that never gets a chat cannot drain the day's quota.
 *   - a rotated broadcast is followed: asked again every 90 s, 5 min when the quota is filling, not at all near its end.
 *   - polls follow YouTube's pollingIntervalMillis within a floor and a cap that rise with the quota used. The first
 *     answer of a chat is its backlog and is not relayed.
 *   - a chat that ended (403/404) is left for good within this bridge and the next one is looked for.
 * The quota is the project's for a day (YouTube resets it at midnight Pacific): `quota.note(units)` counts, and
 * `quota.pressure()` answers 0…1; liveBroadcasts.list costs 1 unit, liveChatMessages.list 5.
 * Without a sign-in, the page YouTube shows to everybody: the channel's /live page names the video, its live_chat page
 * the first continuation, and get_live_chat the lines after it. YouTube blocks this often: after 5 tries in a row that
 * found no chat the bridge stops (on.ended) until the next session, instead of asking forever.
 * Both carry pictures, badges (owner, moderator, member, verified) and deletions; the page also carries emotes.
 * Super Chats and Super Stickers are `paid` (the API's amountMicros and currency; the page's shown amount only when it
 * names exactly one currency), new members and milestones `member_months`, gifted memberships one line with
 * `gift.count`; the line of each one who got a gifted membership is left out (server/chat/paid.js).
 */
const { fromMicros, fromShown } = require('./paid');
const DAY_MS = 86400000;
const PACIFIC_MS = 8 * 3600000;
const PAGE_MAX = 4 * 1024 * 1024; // a live page is about 1 MB
const BROWSER = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' };
const SIGN_IN = 'YouTube no longer accepts the sign-in. Connect YouTube again.';

const MEMORY_MAX = 2000;

/** An error in plain words for the streamer's "last error". */
const plain = (err) => (err && err.message === SIGN_IN ? SIGN_IN : err && err.name === 'TimeoutError' ? 'YouTube did not answer in time.'
    : `Could not reach YouTube (${(err && err.cause && err.cause.code) || (err && err.message) || 'no answer'}).`);
const https = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const str = (v) => (typeof v === 'string' && v ? v : null);

/** Units used today against the day's quota (Pacific midnight, without summer time: an hour early half the year). */
function createQuota({ dailyUnits = 10000, clock = { now: () => Date.now() } } = {}) {
    let day = null;
    let used = 0;
    const roll = () => { const d = Math.floor((clock.now() - PACIFIC_MS) / DAY_MS); if (d !== day) { day = d; used = 0; } };
    return { note: (n) => { roll(); used += n; }, pressure: () => { roll(); return Math.min(1, used / dailyUnits); } };
}

/** An official liveChatMessages item as the relay's line, a deletion, or null. */
function fromApi(it) {
    const sn = (it && it.snippet) || {};
    const a = (it && it.authorDetails) || {};
    if (sn.type === 'messageDeletedEvent') return { deleted: { ids: [sn.messageDeletedDetails && sn.messageDeletedDetails.deletedMessageId].filter(str) } };
    if (sn.type === 'userBannedEvent') {
        const who = sn.userBannedDetails && sn.userBannedDetails.bannedUserDetails;
        return who && str(who.channelId) ? { deleted: { writer_id: who.channelId } } : null;
    }
    // One who got a gifted membership: the gift is its own line (membershipGiftingEvent), never one a person.
    if (sn.type === 'giftMembershipReceivedEvent') return null;
    const sticker = sn.superStickerDetails;
    const text = str(sn.displayMessage) || str(sn.textMessageDetails && sn.textMessageDetails.messageText)
        || str(sticker && sticker.superStickerMetadata && sticker.superStickerMetadata.altText);
    if (!text) return null;
    const badges = [['owner', a.isChatOwner], ['moderator', a.isChatModerator], ['member', a.isChatSponsor], ['verified', a.isVerified]]
        .filter(([, on]) => on === true).map(([id]) => ({ id, version: null }));
    const marks = {};
    const money = sn.type === 'superChatEvent' ? ['super_chat', sn.superChatDetails] : sn.type === 'superStickerEvent' ? ['super_sticker', sticker] : null;
    const amount = money && money[1] && fromMicros(money[1].amountMicros, money[1].currency);
    if (amount) marks.paid = { kind: money[0], ...amount, ...(Number.isInteger(money[1].tier) && money[1].tier >= 1 ? { tier: Math.min(money[1].tier, 5) } : {}) };
    if (sn.type === 'newSponsorEvent' && !(sn.newSponsorDetails && sn.newSponsorDetails.isUpgrade === true)) marks.member_months = 1;
    const month = sn.type === 'memberMilestoneChatEvent' && sn.memberMilestoneChatDetails && Number(sn.memberMilestoneChatDetails.memberMonth);
    if (Number.isInteger(month) && month >= 1) marks.member_months = Math.min(month, 1200);
    const gifts = sn.type === 'membershipGiftingEvent' && sn.membershipGiftingDetails && Number(sn.membershipGiftingDetails.giftMembershipsCount);
    if (Number.isInteger(gifts) && gifts >= 1) marks.gift = { count: Math.min(gifts, 10000) };
    return { line: { id: str(it.id), text, ...marks, emotes: [], reply_to: null, born_at: Date.parse(sn.publishedAt) || null,
        writer: { id: str(a.channelId), login: null, name: str(a.displayName), color: null, picture: https(a.profileImageUrl), badges, owner: a.isChatOwner === true } } };
}

// The page's lines: plain, Super Chat, Super Sticker, membership (new or milestone), gifted memberships bought. A gifted
// membership someone got (liveChatSponsorshipsGiftRedemptionAnnouncementRenderer) is not one: the gift is its own line.
const PAGE_ITEMS = ['liveChatTextMessageRenderer', 'liveChatPaidMessageRenderer', 'liveChatPaidStickerRenderer',
    'liveChatMembershipItemRenderer', 'liveChatSponsorshipsGiftPurchaseAnnouncementRenderer'];
/** A page text ({ simpleText } or { runs }) as a string. */
const textOf = (t) => (t && typeof t === 'object' ? (str(t.simpleText) || (Array.isArray(t.runs) ? t.runs.map((x) => (x && str(x.text)) || '').join('') : '')).trim() : '');

/** A get_live_chat action as the relay's line, a deletion, or null. */
function fromPage(action) {
    if (!action || typeof action !== 'object') return null;
    const gone = action.markChatItemAsDeletedAction || action.removeChatItemAction;
    if (gone && str(gone.targetItemId)) return { deleted: { ids: [gone.targetItemId] } };
    const byAuthor = action.markChatItemsByAuthorAsDeletedAction || action.removeChatItemByAuthorAction;
    if (byAuthor && str(byAuthor.externalChannelId)) return { deleted: { writer_id: byAuthor.externalChannelId } };
    const item = (action.addChatItemAction && action.addChatItemAction.item) || {};
    const kind = PAGE_ITEMS.find((k) => item[k]);
    if (!kind) return null;
    // A gift purchase keeps its author and header one level down.
    const r = kind === 'liveChatSponsorshipsGiftPurchaseAnnouncementRenderer'
        ? { ...item[kind], ...((item[kind].header && item[kind].header.liveChatSponsorshipsHeaderRenderer) || {}) } : item[kind];
    let text = '';
    let at = 0;
    const emotes = [];
    for (const run of (r.message && Array.isArray(r.message.runs) ? r.message.runs : [])) {
        const e = run && run.emoji;
        // A channel's own emoji is an emote; a Unicode emoji's id is the emoji itself.
        const name = e && e.isCustomEmoji ? str(Array.isArray(e.shortcuts) && e.shortcuts[0]) || str(e.emojiId) : null;
        const part = name || (e ? str(e.emojiId) : str(run && run.text)) || '';
        if (name) emotes.push({ id: String(e.emojiId || name), name, start: at, end: at + [...name].length - 1 });
        text += part;
        at += [...part].length;
    }
    const marks = {};
    const shown = textOf(r.purchaseAmountText);
    if (kind === 'liveChatPaidMessageRenderer' || kind === 'liveChatPaidStickerRenderer') {
        const amount = fromShown(shown);
        if (amount) marks.paid = { kind: kind === 'liveChatPaidMessageRenderer' ? 'super_chat' : 'super_sticker', ...amount };
        const label = r.sticker && r.sticker.accessibility && r.sticker.accessibility.accessibilityData && r.sticker.accessibility.accessibilityData.label;
        if (!text) text = str(label) || shown;
    }
    const header = [textOf(r.headerPrimaryText), textOf(r.headerSubtext), textOf(r.primaryText)].filter(Boolean).join(' ');
    if (kind === 'liveChatMembershipItemRenderer') {
        const months = /\b(\d{1,4}) months?\b/i.exec(textOf(r.headerPrimaryText) || textOf(r.headerSubtext));
        if (months && Number(months[1]) >= 1 && Number(months[1]) <= 1200) marks.member_months = Number(months[1]);
    }
    if (kind === 'liveChatSponsorshipsGiftPurchaseAnnouncementRenderer') {
        const count = /\b(\d{1,3}(?:,\d{3})*|\d+)\b/.exec(textOf(r.primaryText));
        const n = count ? Number(count[1].replace(/,/g, '')) : 0;
        if (n >= 1 && n <= 10000) marks.gift = { count: n };
    }
    if (!text) text = header;
    if (!text) return null;
    const badges = (Array.isArray(r.authorBadges) ? r.authorBadges : []).map((b) => b && b.liveChatAuthorBadgeRenderer).filter(Boolean)
        .map((b) => ({ id: b.customThumbnail ? 'member' : String((b.icon && b.icon.iconType) || '').toLowerCase(), version: null })).filter((b) => b.id);
    const photos = r.authorPhoto && Array.isArray(r.authorPhoto.thumbnails) ? r.authorPhoto.thumbnails : [];
    return { line: { id: str(r.id), text, ...marks, emotes, reply_to: null, born_at: Math.floor(Number(r.timestampUsec) / 1000) || null,
        writer: { id: str(r.authorExternalChannelId), login: null, name: str(r.authorName && r.authorName.simpleText) || 'YouTube user', color: null,
            picture: https(photos.length ? photos[photos.length - 1].url : null), badges, owner: badges.some((b) => b.id === 'owner') } } };
}

const continuationOf = (c) => c && ((c.invalidationContinuationData && c.invalidationContinuationData.continuation)
    || (c.timedContinuationData && c.timedContinuationData.continuation) || (c.reloadContinuationData && c.reloadContinuationData.continuation));

async function readCapped(res, max = PAGE_MAX) {
    if (!res.body || !res.body.getReader) return (await res.text()).slice(0, max);
    const reader = res.body.getReader();
    const parts = [];
    let n = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (n > max) { await reader.cancel().catch(() => {}); throw new Error('the page is too big'); }
        parts.push(value);
    }
    return Buffer.concat(parts).toString('utf8');
}

function createYouTubeDriver({ fetchImpl = globalThis.fetch, urls = {}, token = null, quota = null, clock = { now: () => Date.now() },
    maxFailures = 5, timers: clockTimers = { set: setTimeout, clear: clearTimeout }, log = console } = {}) {
    const base = { api: 'https://www.googleapis.com', site: 'https://www.youtube.com', ...urls };
    const meter = quota || createQuota({ clock });
    // What a bridge remembers across its reconnects: tries in a row, chats that ended. Dropped when the relay stops it.
    const memory = new Map();
    const call = (url, init = {}) => fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), ...init });

    function connect(room, on, target = {}) {
        const key = `${target.session_id || ''}:${target.destination_id || room}`;
        if (!memory.has(key)) {
            if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value);
            memory.set(key, { failures: 0, discovery: 0, dead: new Set() });
        }
        const mem = memory.get(key);
        let done = false;
        const timers = new Set();
        const later = (ms, fn) => {
            if (done) return;
            const t = clockTimers.set(() => { timers.delete(t); if (!done) fn().catch((err) => end(plain(err))); }, ms);
            if (t && t.unref) t.unref();
            timers.add(t);
        };
        const stopTimers = () => { for (const t of timers) clockTimers.clear(t); timers.clear(); };
        const end = (why) => { if (done) return; done = true; stopTimers(); on.closed(why || 'The YouTube chat closed.'); };
        const emit = (r) => { if (done || !r) return; if (r.line) on.line(r.line); else if (r.deleted) on.deleted(r.deleted); };

        async function viaApi(tok) {
            const H = { Authorization: `Bearer ${tok}`, Accept: 'application/json' };
            const get = async (path) => {
                const res = await call(`${base.api}${path}`, { headers: H, redirect: 'error' });
                if (res.status === 401) throw new Error(SIGN_IN);
                return res;
            };
            const findChat = async () => {
                let best = null;
                for (const status of ['active', 'upcoming']) {
                    meter.note(1);
                    const res = await get(`/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=${status}&broadcastType=all&maxResults=20`);
                    const j = res.ok ? await res.json().catch(() => null) : null;
                    for (const b of (j && Array.isArray(j.items) ? j.items : [])) {
                        const s = (b && b.snippet) || {};
                        if (!str(s.liveChatId) || mem.dead.has(s.liveChatId)) continue;
                        const started = Date.parse(s.actualStartTime || s.scheduledStartTime || s.publishedAt || '') || 0;
                        if (!best || started > best.started) best = { id: s.liveChatId, started };
                    }
                    if (best) break; // an active broadcast beats an upcoming one
                }
                return best && best.id;
            };
            const pressure = () => meter.pressure();
            let chat = null;
            let page = null;
            let first = true;

            const discover = async () => {
                chat = await findChat();
                if (done) return; // stopped while YouTube answered: nothing more is asked
                if (!chat) { mem.discovery++; return later(Math.min(15000 * 2 ** (mem.discovery - 1), 300000), discover); }
                mem.discovery = 0;
                on.open();
                resolveLater();
                return poll();
            };
            const resolveLater = () => {
                const pr = pressure();
                later(pr >= 0.85 ? 600000 : pr >= 0.6 ? 300000 : 90000, async () => {
                    if (pressure() < 0.85) {
                        const now = await findChat().catch((err) => { if (err.message === SIGN_IN) throw err; return null; });
                        if (now && now !== chat) { chat = now; page = null; first = true; } // the new chat's backlog is not relayed
                    }
                    resolveLater();
                });
            };
            const poll = async () => {
                const qs = new URLSearchParams({ liveChatId: chat, part: 'snippet,authorDetails', maxResults: '200' });
                if (page) qs.set('pageToken', page);
                meter.note(5);
                let res;
                try { res = await get(`/youtube/v3/liveChat/messages?${qs}`); } catch (err) { if (err.message === SIGN_IN) throw err; return later(6000, poll); }
                if (done) return;
                if (res.status === 403 || res.status === 404) {
                    mem.dead.add(chat);
                    return end('The YouTube live chat ended, or we may no longer read it.');
                }
                if (!res.ok) return later(5000, poll);
                const j = await res.json().catch(() => ({}));
                page = str(j.nextPageToken);
                if (!first) for (const it of (Array.isArray(j.items) ? j.items : [])) emit(fromApi(it));
                first = false;
                const pr = pressure();
                const floor = pr >= 0.85 ? 20000 : pr >= 0.6 ? 12000 : 2500;
                const cap = pr >= 0.6 ? 30000 : 15000;
                return later(Math.max(floor, Math.min(cap, Number(j.pollingIntervalMillis) || 5000)), poll);
            };
            return discover();
        }

        async function viaPage() {
            if (mem.failures >= maxFailures) return;
            const failed = (why) => {
                mem.failures++;
                if (mem.failures < maxFailures) return end(why);
                done = true;
                stopTimers();
                (on.ended || on.closed)(`We stopped reading this YouTube chat after ${maxFailures} tries in a row (${why}) until the next time you go live.`);
            };
            let html;
            try {
                let video = /^[A-Za-z0-9_-]{11}$/.test(room) ? room : null;
                if (!video) {
                    const page = await readCapped(await call(`${base.site}/channel/${encodeURIComponent(room)}/live`, { headers: BROWSER }));
                    const m = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/.exec(page)
                        || /content="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/.exec(page) || /"videoId":"([A-Za-z0-9_-]{11})"/.exec(page);
                    video = m && m[1];
                }
                if (!video) return failed('YouTube did not show a live video on the channel');
                if (done) return;
                html = await readCapped(await call(`${base.site}/live_chat?v=${video}&pbj=1`, { headers: BROWSER }));
            } catch (err) {
                return failed(plain(err).replace(/\.$/, ''));
            }
            if (done) return;
            const m = /ytInitialData\s*=\s*({.+?});\s*<\/script>/s.exec(html);
            let data = null;
            try { data = m && JSON.parse(m[1]); } catch { /* not the page we know */ }
            const renderer = data && data.contents && data.contents.liveChatRenderer;
            let next = renderer && Array.isArray(renderer.continuations) ? continuationOf(renderer.continuations[0]) : null;
            if (!next) return failed(renderer ? 'the chat page had nothing to follow' : 'YouTube showed no live chat');
            mem.failures = 0;
            on.open();
            const poll = async () => {
                const res = await call(`${base.site}/youtubei/v1/live_chat/get_live_chat?prettyPrint=false`, {
                    method: 'POST', headers: { ...BROWSER, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00' } }, continuation: next }),
                });
                const j = res.ok ? await res.json().catch(() => null) : null;
                if (done) return;
                const c = j && j.continuationContents && j.continuationContents.liveChatContinuation;
                if (!c) return end(`YouTube chat answered ${res.status} without lines.`);
                for (const action of (Array.isArray(c.actions) ? c.actions : [])) emit(fromPage(action));
                const cont = Array.isArray(c.continuations) ? c.continuations[0] : null;
                next = continuationOf(cont);
                if (!next) return end('The YouTube live chat ended.');
                return later(Number(cont.timedContinuationData && cont.timedContinuationData.timeoutMs) || 6000, poll);
            };
            return poll();
        }

        (async () => {
            let tok = null;
            if (token) {
                try { tok = await token(target); } catch (err) { log.warn(`[chat] youtube: no sign-in for ${target.destination_id || room} (${err && err.message})`); }
            }
            if (done) return;
            await (tok ? viaApi(tok) : viaPage());
        })().catch((err) => end(plain(err)));

        return {
            close() {
                done = true;
                stopTimers();
                memory.delete(key);
            },
        };
    }
    return { platform: 'youtube', connect };
}

module.exports = { createYouTubeDriver, createQuota, fromApi, fromPage };
