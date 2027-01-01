'use strict';
/**
 * Ban once (design "One system for every outside platform", further 4): one ban, time-out or lift is carried to every
 * platform where the streamer's connected account may do it, for the same person.
 *
 *   act(owner, { act: 'ban' | 'timeout' | 'lift', minutes, reason, person: [{ platform, id?, login? }] })
 *     → { act, minutes, places: [{ platform, name, done, login, why }], suggestions: [{ platform, login }], undo }
 *
 * The person is the accounts the caller knows are theirs: linked on OpenVibe, or confirmed by the moderator. A name on
 * one platform is never acted on elsewhere by itself: where the streamer could act and no account of the person is
 * known, the same name comes back as a suggestion, and the moderator confirms it by sending the act again with it.
 * `lift` takes a ban or a time-out back; `undo` is the lift of everything that was done ("take it back everywhere").
 * The streamer's own account is never acted on. Each driver says what its platform can; YouTube and Discord say why
 * not. Tokens never leave the call; errors are plain words for the moderator.
 *
 * Twitch (Helix, moderator:manage:banned_users): a time-out is 1 s to 14 days; "already banned" and "not banned" count
 * as done. Kick (public API, moderation:ban): a time-out is 1 to 10,080 minutes; a person is found by their channel.
 */
const catalogue = require('../catalogue');

const PLATFORMS = ['twitch', 'kick', 'youtube', 'discord'];
const TIMEOUT_MS = 5000;
const nameOf = (p) => (catalogue.entry(p) || {}).name || { discord: 'Discord' }[p] || p;
const WHY = {
    not_connected: (n) => `${n} is not connected. Connect ${n} in Go live to moderate there.`,
    no_right: (n) => `${n} is connected without the right to moderate. Connect ${n} again and allow moderation.`,
    connect_again: (n) => `${n} took the sign-in back. Connect ${n} again in Go live.`,
    unavailable: (n) => `${n} could not renew the sign-in just now. Try again in a minute.`,
};

function createModerators({ fetchImpl = globalThis.fetch, clientId = '', urls = {} } = {}) {
    const base = { twitch: 'https://api.twitch.tv', kick: 'https://api.kick.com', ...urls };

    // The answer, or a plain error; `ok(status, body)` may accept a refusal that means "already so".
    async function call(place, url, init, ok = () => false) {
        let res;
        try {
            res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (err) {
            throw new Error(`Could not reach ${place} (${err && err.name === 'TimeoutError' ? 'no answer in time' : 'no connection'}).`);
        }
        const body = res.status === 204 ? {} : await res.json().catch(() => ({}));
        if (res.ok || ok(res.status, body)) return body || {};
        if (res.status === 401) throw new Error(`${place} no longer accepts the sign-in. Connect ${place} again in Go live.`);
        if (res.status === 403) throw new Error(`${place} does not let this account moderate that chat.`);
        if (res.status === 429) throw new Error(`${place} says we asked too fast. Try again in a minute.`);
        throw new Error(`${place} answered with an error (${res.status}).`);
    }
    const headers = (a, extra = {}) => ({ Authorization: `Bearer ${a.token}`, Accept: 'application/json', 'Content-Type': 'application/json', ...extra });
    const said = (re) => (status, body) => status === 400 && re.test(String(body && body.message));

    const twitch = {
        maxMinutes: 14 * 24 * 60,
        h: (a) => headers(a, { 'Client-Id': clientId }),
        async find(login, a) {
            const j = await call('Twitch', `${base.twitch}/helix/users?${new URLSearchParams({ login })}`, { headers: twitch.h(a) });
            return Array.isArray(j.data) && j.data[0] ? String(j.data[0].id) : null;
        },
        async ban(id, { minutes, reason }, a) {
            const qs = new URLSearchParams({ broadcaster_id: a.broadcaster_id, moderator_id: a.user_id });
            const data = { user_id: id, reason: reason.slice(0, 500), ...(minutes ? { duration: minutes * 60 } : {}) };
            await call('Twitch', `${base.twitch}/helix/moderation/bans?${qs}`, { method: 'POST', headers: twitch.h(a), body: JSON.stringify({ data }) }, said(/already banned/i));
        },
        async lift(id, a) {
            const qs = new URLSearchParams({ broadcaster_id: a.broadcaster_id, moderator_id: a.user_id, user_id: id });
            await call('Twitch', `${base.twitch}/helix/moderation/bans?${qs}`, { method: 'DELETE', headers: twitch.h(a) }, said(/not banned/i));
        },
    };

    const kick = {
        maxMinutes: 10080,
        async find(login, a) {
            const j = await call('Kick', `${base.kick}/public/v1/channels?${new URLSearchParams({ slug: login })}`, { headers: headers(a) });
            return Array.isArray(j.data) && j.data[0] && j.data[0].broadcaster_user_id != null ? String(j.data[0].broadcaster_user_id) : null;
        },
        async ban(id, { minutes, reason }, a) {
            const body = { broadcaster_user_id: Number(a.broadcaster_id), user_id: Number(id), reason: reason.slice(0, 100), ...(minutes ? { duration: minutes } : {}) };
            await call('Kick', `${base.kick}/public/v1/moderation/bans`, { method: 'POST', headers: headers(a), body: JSON.stringify(body) });
        },
        async lift(id, a) {
            const body = { broadcaster_user_id: Number(a.broadcaster_id), user_id: Number(id) };
            await call('Kick', `${base.kick}/public/v1/moderation/bans`, { method: 'DELETE', headers: headers(a), body: JSON.stringify(body) });
        },
    };

    return {
        twitch,
        kick,
        youtube: { why: 'OpenRestream cannot sign in to YouTube yet, so nothing can be done there.' },
        discord: { why: 'OpenRestream cannot sign in to Discord yet, so nothing can be done there.' },
    };
}

function createModeration({ accounts, moderators = createModerators() }) {
    async function placeOf(owner, platform, { act, minutes, reason, person, names }, suggestions) {
        const name = nameOf(platform);
        const d = moderators[platform];
        const mine = person.filter((p) => p.platform === platform);
        const no = (why, who = null) => ({ platform, name, done: false, login: who, why });
        if (!d || !d.ban) return [no(d ? d.why : `OpenRestream cannot moderate ${name}.`)];
        const got = await accounts.forModeration(owner, platform);
        if (!got.account) return [no(WHY[got.why](name))];
        if (!mine.length) {
            for (const login of names) suggestions.push({ platform, login });
            return [no(names.length ? `No linked ${name} account. The same name is suggested: confirm it to carry this there.` : `No ${name} account of this person is known.`)];
        }
        if (act === 'timeout' && minutes > d.maxMinutes) return [no(`${name} times out for at most ${Math.floor(d.maxMinutes / 1440)} days.`)];
        const a = got.account;
        return Promise.all(mine.map(async (p) => {
            try {
                const id = p.id || await d.find(p.login, a);
                if (!id) return no(`No ${name} account is called ${p.login}.`, p.login);
                if (String(id) === String(a.broadcaster_id)) return no('That is your own account.', p.login || a.login);
                if (act === 'lift') await d.lift(id, a);
                else await d.ban(id, { minutes: act === 'timeout' ? minutes : null, reason }, a);
                return { platform, name, done: true, id, login: p.login || null, why: null };
            } catch (err) {
                return no(err.message, p.login || null);
            }
        }));
    }

    async function act(owner, { act: what, minutes = null, reason = '', person = [] }) {
        const names = [...new Set(person.map((p) => p.login).filter(Boolean))];
        const suggestions = [];
        const job = { act: what, minutes, reason: String(reason || ''), person, names };
        const places = (await Promise.all(PLATFORMS.map((p) => placeOf(owner, p, job, suggestions)))).flat();
        const done = places.filter((p) => p.done);
        suggestions.sort((a, b) => PLATFORMS.indexOf(a.platform) - PLATFORMS.indexOf(b.platform));
        return {
            act: what,
            minutes: what === 'timeout' ? minutes : null,
            places: places.map(({ id, ...p }) => p),
            suggestions,
            undo: what === 'lift' || !done.length ? null : { act: 'lift', person: done.map((p) => ({ platform: p.platform, id: p.id, login: p.login })) },
        };
    }

    return { act, platforms: PLATFORMS };
}

module.exports = { createModeration, createModerators, PLATFORMS };
