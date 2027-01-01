'use strict';
/**
 * The stream key comes by itself (OPENRE_ACCOUNT_KEYS, off by default, needs OPENRE_ACCOUNTS): at go-live a Twitch,
 * Kick or YouTube destination with no key the person typed gets the key of the owner's connected account (the `video`
 * right, server/accounts/providers.js), sealed like a typed one (server/store/outputs.js keyFromAccount). So Live's
 * platform-oauth.js can retire.
 *
 *   Twitch   GET helix/streams/key?broadcaster_id=<the account>          channel:read:stream_key
 *   Kick     GET public/v1/channels, the account's own channel's stream.key   channel:read streamkey:read
 *   YouTube  liveStreams.list mine=true (youtube.readonly). With youtube.force-ssl (the chat right) it also makes the
 *            stream when there is none, and a broadcast bound to it that starts and stops by itself, unless one is
 *            already active or upcoming on that stream; its privacy is the stream's playback visibility.
 *
 * createKeyFiller runs in the coordinator: each tick starts what is due and waits for none of it, so the other
 * destinations of the stream go out at once and this one joins when its key is there. What the connection does not
 * allow is a plain sentence on the destination (key_note); a key missing this go-live is tried again after RETRY_MS.
 * A key is never in a log, an error, an event or an answer.
 */
const { PROVIDERS } = require('./providers');

const TIMEOUT_MS = 10000;
const RETRY_MS = 5 * 60_000;
const YT = 'https://www.googleapis.com/youtube/v3';
const plain = (message, more = {}) => Object.assign(new Error(message), { plain: true, ...more });
const paste = 'or paste the key here';

/** What forStreamKey's `why` means, as the destination says it. */
const WHY = {
    not_connected: (n) => `No stream key yet: connect ${n} in Go live, ${paste}.`,
    no_right: (n) => `Your ${n} connection may not read the stream key. Connect ${n} again in Go live and allow it, ${paste}.`,
    connect_again: (n) => `${n} took the sign-in back. Connect ${n} again in Go live, ${paste}.`,
    other_channel: (n) => `The ${n} account you connected is not this destination's channel. Paste this channel's key here, or connect that account.`,
    unavailable: (n) => `${n} did not renew the sign-in just now. We try again in a few minutes.`,
};

function createStreamKeys({ config, fetchImpl = globalThis.fetch, clock = { now: () => Date.now() } }) {
    async function call(platform, url, { method = 'GET', headers = {}, body } = {}) {
        const name = PROVIDERS[platform].name;
        let res;
        try {
            res = await fetchImpl(url, { method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), body: body ? JSON.stringify(body) : undefined,
                headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } });
        } catch (err) {
            throw plain(`${name} did not answer (${err && err.name === 'TimeoutError' ? 'no answer in time' : 'no connection'}). We try again in a few minutes.`);
        }
        const json = await res.json().catch(() => ({}));
        if (res.status === 401) throw plain(`${name} no longer accepts the sign-in. Connect ${name} again in Go live, ${paste}.`, { signInGone: true });
        if (!res.ok) {
            const e = json && json.error;
            const reasons = e && Array.isArray(e.errors) ? e.errors.map((x) => String((x && x.reason) || '')) : [];
            if (reasons.includes('liveStreamingNotEnabled')) throw plain('YouTube has not turned on live streaming for this channel yet. Turn it on in YouTube Studio (it can take a day), then go live again.');
            if (reasons.some((r) => /quota/i.test(r))) throw plain(`YouTube's daily limit for OpenVibe is used up until midnight Pacific. To go live there now, ${paste.slice(3)}.`);
            throw plain(`${name} answered with an error (${res.status}). We try again in a few minutes.`);
        }
        return json || {};
    }

    async function twitch(a) {
        const j = await call('twitch', `https://api.twitch.tv/helix/streams/key?broadcaster_id=${encodeURIComponent(a.account_id)}`,
            { headers: { Authorization: `Bearer ${a.token}`, 'Client-Id': config.accounts.twitch.clientId } });
        const k = Array.isArray(j.data) && j.data[0] && j.data[0].stream_key;
        return { key: k ? String(k) : null };
    }

    async function kick(a) {
        const j = await call('kick', 'https://api.kick.com/public/v1/channels', { headers: { Authorization: `Bearer ${a.token}` } });
        // Only the connected account's own channel.
        const c = Array.isArray(j.data) ? j.data.find((x) => x && String(x.broadcaster_user_id) === String(a.account_id)) : null;
        return { key: c && c.stream && c.stream.key ? String(c.stream.key) : null };
    }

    async function youtube(a, { title, privacy }) {
        const H = { Authorization: `Bearer ${a.token}` };
        const has = (s) => s && s.cdn && s.cdn.ingestionType === 'rtmp' && s.cdn.ingestionInfo && s.cdn.ingestionInfo.streamName;
        let s = ((await call('youtube', `${YT}/liveStreams?part=id,cdn&mine=true&maxResults=50`, { headers: H })).items || []).find(has);
        if (!s && !a.can_manage) throw plain('Your YouTube channel has no stream key yet, and your connection may only read. Make one in YouTube Studio, or connect YouTube again in Go live and allow managing it.');
        if (!s) s = await call('youtube', `${YT}/liveStreams?part=id,snippet,cdn`, { method: 'POST', headers: H,
            body: { snippet: { title: 'OpenRe.Stream' }, cdn: { frameRate: 'variable', ingestionType: 'rtmp', resolution: 'variable' } } });
        if (!has(s)) throw plain('YouTube gave no stream key. We try again in a few minutes.');
        const key = String(s.cdn.ingestionInfo.streamName);
        if (!a.can_manage) return { key, note: 'Your YouTube connection may not start a broadcast: YouTube goes live only if YouTube Studio starts it by itself. Connect YouTube again in Go live and allow managing it.' };
        try {
            await broadcast(H, s.id, title, privacy);
            return { key, note: null };
        } catch (err) {
            // The key still goes out: YouTube Studio may start a broadcast by itself.
            return { key, note: `The key is there, but YouTube did not start a broadcast${err && err.signInGone ? ' (it no longer accepts the sign-in)' : ''}. If it does not start by itself, start it in YouTube Studio.` };
        }
    }

    async function broadcast(H, streamId, title, privacy) {
        for (const status of ['active', 'upcoming']) {
            const j = await call('youtube', `${YT}/liveBroadcasts?part=id,contentDetails&broadcastStatus=${status}&broadcastType=all&maxResults=50`, { headers: H });
            if ((j.items || []).some((b) => b && b.contentDetails && b.contentDetails.boundStreamId === streamId)) return;
        }
        const b = await call('youtube', `${YT}/liveBroadcasts?part=id,snippet,status,contentDetails`, { method: 'POST', headers: H, body: {
            snippet: { title: String(title || 'Live').replace(/[<>]/g, '').slice(0, 100) || 'Live', scheduledStartTime: new Date(clock.now()).toISOString() },
            status: { privacyStatus: ['public', 'unlisted', 'private'].includes(privacy) ? privacy : 'private', selfDeclaredMadeForKids: false },
            contentDetails: { enableAutoStart: true, enableAutoStop: true } } });
        if (!b.id) throw plain('YouTube made no broadcast');
        await call('youtube', `${YT}/liveBroadcasts/bind?id=${encodeURIComponent(b.id)}&part=id&streamId=${encodeURIComponent(streamId)}`, { method: 'POST', headers: H });
    }

    const BY = { twitch, kick, youtube };
    /** { key, note } from the account forStreamKey handed out; a plain error (signInGone on a 401) when there is none. */
    async function fetchKey(platform, account, opts = {}) {
        const got = await BY[platform](account, opts);
        if (!got.key) throw plain(`${PROVIDERS[platform].name} gave no stream key. We try again in a few minutes.`);
        return got;
    }
    return { fetchKey };
}

function createKeyFiller({ store, config, fetchImpl, clock, keys = createStreamKeys({ config, fetchImpl, clock }), log = console, max = 4 }) {
    const running = new Map();

    async function fill(t) {
        const name = PROVIDERS[t.platform].name;
        const a = await store.accounts.forStreamKey(t);
        let got;
        if (a.why) got = { key: null, note: WHY[a.why](name) };
        else {
            try {
                got = await keys.fetchKey(t.platform, a.account, { title: t.title, privacy: t.privacy });
            } catch (err) {
                if (err && err.signInGone) await store.accounts.refused(a.account);
                // Only our own sentences: a platform's answer or a thrown error could carry a token or the key.
                if (!(err && err.plain)) log.warn(`[keys] ${t.platform} key for ${t.destination_id} failed (${(err && err.name) || 'error'})`);
                got = { key: null, note: err && err.plain ? err.message : `${name} did not give the stream key just now. We try again in a few minutes.` };
            }
        }
        // An account connected again while this one answered: the key is still of an account that fit the destination
        // when asked (its own channel, where it names one); the next go-live asks again.
        await store.outputs.keyFromAccount(t, got);
    }

    return {
        /** Start what is due (store.outputs.keyTargets), at most `max` at once and one a destination; waits for none. */
        sync(targets) {
            for (const t of targets) {
                if (running.size >= max) break;
                if (running.has(t.destination_id) || !PROVIDERS[t.platform]) continue;
                running.set(t.destination_id, fill(t).catch((err) => log.error(`[keys] ${t.destination_id}: ${(err && err.name) || 'error'}`))
                    .finally(() => running.delete(t.destination_id)));
            }
        },
        flush: async () => { await Promise.all([...running.values()]); },
        busy: () => running.size,
    };
}

module.exports = { createStreamKeys, createKeyFiller, WHY, RETRY_MS };
