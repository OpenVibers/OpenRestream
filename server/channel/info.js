'use strict';
/**
 * One title everywhere (OPENRE_CHANNEL_INFO, off by default; needs OPENRE_ACCOUNTS): the title, category and tags a
 * streamer sets once in Live's Go live panel go to each of their connected platforms, before and during the stream,
 * as the streamer's own account (the `channel` right), on their own channel only.
 *
 *   search(q)              our one map of categories (categories.json): our name, other spellings, each platform's name
 *   set(owner, change)     change = { title?, category?, category_ids?: { twitch?, kick? }, tags? } → one answer per
 *                          platform: { platform, name, state, message, category, unsure, connect_url }
 *
 * A category is looked up at the platform by its exact name (ours from the map, else what was typed), never guessed:
 * with no exact match that platform is "unsure", keeps its category and offers up to 5 of its own to pick from
 * (category_ids then names the one picked). Title and tags still go. One platform failing stops no other.
 *   Twitch  GET /helix/games?name= (exact), else /helix/search/categories; PATCH /helix/channels (channel:manage:broadcast)
 *   Kick    GET /public/v2/categories?name=; PATCH /public/v1/channels { stream_title, category_id, custom_tags } (channel:write)
 * Limits we hold for both: a title of 1 to 140 characters (Twitch's longest), at most 10 tags of letters and digits,
 * 25 characters each (Twitch's rule; Kick publishes none). Errors are in plain words; a token is never in one.
 */
const MAP = require('./categories.json').categories;

const TIMEOUT_MS = 5000;
const TITLE_MAX = 140;
const TAGS_MAX = 10;
const TAG_LEN = 25;
const CHOICES = 5;
const NAMES = { twitch: 'Twitch', kick: 'Kick' };
const PLATFORMS = Object.keys(NAMES);

/** Kick's category id as the number its API takes, or null: only an id that survives JSON's numbers exactly (1 to 2^53-1,
 *  written without leading zeros), so the id we send is the id we report. Twitch's ids stay strings and are never numbers. */
const kickId = (v) => {
    const s = typeof v === 'number' ? String(v) : v;
    if (typeof s !== 'string' || !/^[1-9][0-9]{0,15}$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) && String(n) === s ? n : null;
};

const fold = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const entryOf = (text) => {
    const f = fold(text);
    return f ? MAP.find((c) => c.id === text || fold(c.name) === f || c.also.some((a) => fold(a) === f)) || null : null;
};

/** Our map, best match first: exact, then starting with, then containing. At most 10. */
function search(q) {
    const f = fold(q);
    const view = (c) => ({ id: c.id, name: c.name, twitch: c.twitch, kick: c.kick });
    if (!f) return MAP.slice(0, 10).map(view);
    const rank = (c) => {
        const all = [c.name, c.id, ...c.also].map(fold);
        if (all.includes(f)) return 0;
        if (all.some((a) => a.startsWith(f))) return 1;
        if (all.some((a) => a.includes(f))) return 2;
        return 3;
    };
    return MAP.map((c) => [rank(c), c]).filter(([r]) => r < 3).sort((a, b) => a[0] - b[0]).slice(0, 10).map(([, c]) => view(c));
}

/** The one title: control characters out, spaces folded; null when it is not 1 to 140 characters. */
function cleanTitle(t) {
    if (typeof t !== 'string') return null;
    const s = t.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
    return s.length >= 1 && [...s].length <= TITLE_MAX ? s : null;
}

/** Tags as both platforms take them: letters and digits only, 25 at most each, no two the same, the first 10. */
function cleanTags(list) {
    const seen = new Set();
    const out = [];
    for (const t of list) {
        const s = [...String(t).replace(/[^\p{L}\p{N}]/gu, '')].slice(0, TAG_LEN).join('');
        if (!s || seen.has(fold(s))) continue;
        seen.add(fold(s));
        out.push(s);
        if (out.length === TAGS_MAX) break;
    }
    return out;
}

function createChannelInfo({ accounts, fetchImpl = globalThis.fetch, clientId = '', baseUrl = '', urls = {} }) {
    const base = { twitch: 'https://api.twitch.tv', kick: 'https://api.kick.com', ...urls };

    async function call(platform, url, init) {
        const name = NAMES[platform];
        let res;
        try {
            res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (err) {
            throw new Error(`Could not reach ${name} (${err && err.name === 'TimeoutError' ? 'no answer in time' : 'no connection'}).`);
        }
        if (res.status === 401) throw new Error(`${name} no longer accepts the sign-in. Connect ${name} again in Go live.`);
        if (res.status === 403) throw new Error(`${name} does not let this account change the channel.`);
        if (res.status === 429) throw new Error(`${name} says we asked too often. Try again in a minute.`);
        if (!res.ok) throw new Error(`${name} answered with an error (${res.status}).`);
        return res.status === 204 ? {} : res.json().catch(() => ({}));
    }
    const headers = (platform, a, json = false) => ({
        Authorization: `Bearer ${a.token}`, Accept: 'application/json',
        ...(platform === 'twitch' ? { 'Client-Id': clientId } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}),
    });
    const listOf = (j) => (j && Array.isArray(j.data) ? j.data : []).filter((c) => c && c.id != null && typeof c.name === 'string')
        .map((c) => ({ id: String(c.id), name: c.name }));

    /** { id, name } for the exact name, else { choices }. */
    async function lookup(platform, name, a) {
        if (platform === 'twitch') {
            const exact = listOf(await call(platform, `${base.twitch}/helix/games?${new URLSearchParams({ name })}`, { headers: headers(platform, a) }));
            if (exact.length) return exact[0];
            const near = await call(platform, `${base.twitch}/helix/search/categories?${new URLSearchParams({ query: name, first: String(CHOICES) })}`, { headers: headers(platform, a) });
            return { choices: listOf(near).slice(0, CHOICES) };
        }
        // An id past 2^53 has already lost digits in JSON.parse: it is not offered, as it would name some other category.
        const found = listOf(await call(platform, `${base.kick}/public/v2/categories?${new URLSearchParams({ name })}`, { headers: headers(platform, a) }))
            .filter((c) => kickId(c.id) !== null);
        return found.find((c) => fold(c.name) === fold(name)) || { choices: found.slice(0, CHOICES) };
    }

    async function send(platform, a, { title, categoryId, tags }) {
        if (platform === 'twitch') {
            const body = { ...(title != null ? { title } : {}), ...(categoryId ? { game_id: categoryId } : {}), ...(tags ? { tags } : {}) };
            return call(platform, `${base.twitch}/helix/channels?${new URLSearchParams({ broadcaster_id: a.broadcaster_id })}`,
                { method: 'PATCH', headers: headers(platform, a, true), body: JSON.stringify(body) });
        }
        const kickCategory = categoryId ? kickId(categoryId) : null;
        if (categoryId && kickCategory === null) throw new Error('Kick cannot take that category id.');
        const body = { ...(title != null ? { stream_title: title } : {}), ...(kickCategory ? { category_id: kickCategory } : {}), ...(tags ? { custom_tags: tags } : {}) };
        return call(platform, `${base.kick}/public/v1/channels`, { method: 'PATCH', headers: headers(platform, a, true), body: JSON.stringify(body) });
    }

    const WHY = {
        not_connected: (n) => `${n} is not connected. Connect it to set its title here.`,
        no_right: (n) => `${n} is connected without the right to change the channel. Connect ${n} again and allow it.`,
        connect_again: (n) => `${n} took the sign-in back. Connect ${n} again in Go live.`,
        unavailable: (n) => `${n}'s sign-in could not be renewed just now. Nothing changed there; try again in a minute.`,
    };

    async function one(platform, owner, change) {
        const name = NAMES[platform];
        const answer = { platform, name, state: 'set', message: null, category: null, unsure: null, connect_url: null };
        const got = await accounts.forChannel(owner, platform);
        if (!got.account) {
            const connect = got.why !== 'unavailable' ? `${baseUrl}/accounts/${platform}/connect?for=channel` : null;
            return { ...answer, state: got.why, message: WHY[got.why](name), connect_url: connect };
        }
        const a = got.account;
        try {
            let categoryId = null;
            const picked = change.category_ids && change.category_ids[platform];
            if (picked) {
                categoryId = picked;
                answer.category = { id: picked, name: null };
            } else if (change.category) {
                const entry = entryOf(change.category);
                const asked = entry ? entry[platform] : change.category;
                const found = await lookup(platform, asked, a);
                if (found.id) { categoryId = found.id; answer.category = found; } else answer.unsure = { asked, choices: found.choices };
            }
            const sent = [change.title != null && 'title', categoryId && 'category', change.tags && 'tags'].filter(Boolean);
            if (!sent.length && !answer.unsure) return { ...answer, state: 'unchanged', message: `Nothing to change on ${name}.` };
            if (!sent.length) {
                return { ...answer, state: 'unsure', message: `${name} has no category called "${answer.unsure.asked}". Pick one of its own; nothing changed there.` };
            }
            await send(platform, a, { title: change.title, categoryId, tags: change.tags });
            const words = sent.length === 1 ? sent[0] : `${sent.slice(0, -1).join(', ')} and ${sent[sent.length - 1]}`;
            answer.message = `${name} has the new ${words}.${answer.unsure ? ` It has no category called "${answer.unsure.asked}": pick one of its own.` : ''}`;
            return answer;
        } catch (err) {
            return { ...answer, state: 'failed', category: null, message: `${err.message} Nothing changed there.` };
        }
    }

    return {
        search,
        set: async (owner, change) => ({ platforms: await Promise.all(PLATFORMS.map((p) => one(p, owner, change))) }),
    };
}

module.exports = { createChannelInfo, search, cleanTitle, cleanTags, kickId, PLATFORMS, TITLE_MAX };
