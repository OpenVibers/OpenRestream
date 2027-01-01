'use strict';
/**
 * Connected accounts (migrations/0012): one a person and platform, tokens sealed in the destination-key box.
 *
 *   connect(owner, platform, tokens, who)   after the platform's sign-in: a new generation, state connected
 *   list(owner)                             what the Go live panel shows; never a token
 *   remove(owner, platform)                 forgets it here (and, best effort, at the platform)
 *   token(owner, platform)                  a working access token, renewed a minute before it ends, or null
 *   forDestination(target, purpose)         what server/chat/writers.js writes (or server/raid raids) as, for a
 *                                           destination of the owner's own channel with that right (chat by default),
 *                                           or null; with the moderate right it may delete our copies too
 *   chatNeed(target)                        why forDestination(target) gives no chat account: not_connected |
 *                                           no_right | connect_again | other_channel, or null when it would
 *   forReading(target)                      server/chat/youtube.js token(target): the owner's YouTube access token
 *                                           when the destination is their own channel and the account may read,
 *                                           else null (the driver reads the public page)
 *   refused(account)                        a writer got 401 with an account forDestination handed out: that sign-in
 *                                           says "connect again" at once, not at its next renewal
 *   forModeration(owner, platform)          server/chat/moderation.js: { account } to ban in the owner's own
 *                                           channel, or { why: not_connected | no_right | connect_again | unavailable }
 *   forChannel(owner, platform)             server/channel/info.js: { account } to set the owner's own channel's
 *                                           title, category and tags, or { why: not_connected | no_right |
 *                                           connect_again | unavailable }
 *   forStreamKey(target)                    server/accounts/stream-keys.js at go-live: { account } with the video right,
 *                                           of the destination's own channel (or any, when it names none), or { why:
 *                                           not_connected | no_right | connect_again | other_channel | unavailable };
 *                                           a 401 with it goes to refused(account) too
 *   keyReady(owner, target)                 the same check without a token or a renewal (store.outputs.canSend)
 *   bring(owner, platform, fields)        scripts/accounts-from-live.js: never over an account connected here
 *
 * Renewing: one at a time an account in this process; the new tokens are written only while the generation is the
 * one read, so a person who connected again meanwhile keeps their new sign-in. When the platform refuses the renewal
 * the account says, in plain words, to connect again; a platform that did not answer is tried at the next need.
 */
const { PROVIDERS, purposesOf, scopeList } = require('./providers');

const EARLY_MS = 60_000;
const fold = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** The destination is the account's own channel: YouTube's room is the channel id, the others' the login. */
const ownChannel = (r, target) => (r.platform === 'youtube' ? r.account_id === String(target.room || '')
    : fold(r.login) !== '' && fold(r.login) === fold(target.room));

function createAccounts({ db, box, clock = { now: () => Date.now() }, providers, definitions, log = console }) {
    const now = () => clock.now();
    const q = {
        get: db.prepare('SELECT * FROM connected_accounts WHERE owner_subject = ? AND platform = ?'),
        list: db.prepare('SELECT * FROM connected_accounts WHERE owner_subject = ? ORDER BY platform'),
        upsert: db.prepare(`INSERT INTO connected_accounts (owner_subject, platform, account_id, login, name, scopes, access_enc, refresh_enc,
                expires_at, state, error, source, generation, created_at, updated_at)
            VALUES (@owner, @platform, @account_id, @login, @name, @scopes, @access, @refresh, @expires, 'connected', NULL, @source, 1, @now, @now)
            ON CONFLICT (owner_subject, platform) DO UPDATE SET account_id = @account_id, login = @login, name = @name, scopes = @scopes,
                access_enc = @access, refresh_enc = @refresh, expires_at = @expires, state = 'connected', error = NULL, source = @source,
                generation = connected_accounts.generation + 1, updated_at = @now`),
        bring: db.prepare(`INSERT INTO connected_accounts (owner_subject, platform, account_id, login, name, scopes, access_enc, refresh_enc,
                expires_at, state, source, created_at, updated_at)
            VALUES (@owner, @platform, @account_id, @login, @name, @scopes, @access, @refresh, @expires, 'connected', 'live', @now, @now)
            ON CONFLICT (owner_subject, platform) DO NOTHING`),
        renewed: db.prepare(`UPDATE connected_accounts SET access_enc = @access, refresh_enc = COALESCE(@refresh, refresh_enc), expires_at = @expires,
                scopes = CASE WHEN @scopes = '' THEN scopes ELSE @scopes END, updated_at = @now
            WHERE owner_subject = @owner AND platform = @platform AND generation = @generation`),
        takenBack: db.prepare(`UPDATE connected_accounts SET state = 'connect_again', error = @error, updated_at = @now
            WHERE owner_subject = @owner AND platform = @platform AND generation = @generation`),
        remove: db.prepare('DELETE FROM connected_accounts WHERE owner_subject = ? AND platform = ? RETURNING platform, access_enc'),
    };
    const renewing = new Map();
    // Which sign-in an account handed to a writer came from, so a 401 marks that one and never a newer connect.
    const handedOut = new WeakMap();
    const takenBack = (r, error) => q.takenBack.run({ owner: r.owner_subject, platform: r.platform, generation: Number(r.generation), now: now(), error });

    const view = (r) => ({
        platform: r.platform,
        state: r.state,
        login: r.login,
        name: r.name || r.login,
        can: purposesOf(r.platform, r.scopes),
        message: r.state === 'connect_again' ? (r.error || `${PROVIDERS[r.platform].name} took the sign-in back. Connect ${PROVIDERS[r.platform].name} again.`) : null,
        connected_at: new Date(Number(r.updated_at)).toISOString(),
    });
    const sealed = (t) => ({ access: box.seal(t.access), refresh: t.refresh ? box.seal(t.refresh) : null, expires: t.expiresIn ? now() + t.expiresIn : null });

    async function connect(owner, platform, tokens, who) {
        await q.upsert.run({ owner, platform, ...who, scopes: tokens.scopes.join(' '), ...sealed(tokens), source: 'openre', now: now() });
        return view(await q.get.get(owner, platform));
    }

    async function renew(r) {
        const gen = Number(r.generation);
        const where = { owner: r.owner_subject, platform: r.platform, generation: gen, now: now() };
        try {
            const t = await providers.renew(r.platform, box.open(r.refresh_enc));
            // Connected again meanwhile (maybe another account): neither written nor handed out; the next need reads the new one.
            const res = await q.renewed.run({ ...where, ...sealed(t), scopes: t.scopes.join(' ') });
            return res.changes > 0 ? t.access : null;
        } catch (err) {
            if (err && err.takenBack) {
                const name = PROVIDERS[r.platform].name;
                await takenBack(r, `${name} took the sign-in back. Connect ${name} again in Go live.`);
            } else log.warn(`[accounts] ${r.platform} renewal for ${r.owner_subject} waits: ${err && err.message}`);
            return null;
        }
    }

    async function token(owner, platform) {
        const r = await q.get.get(owner, platform);
        if (!r || r.state !== 'connected' || !r.access_enc) return null;
        if (!r.expires_at || Number(r.expires_at) - now() > EARLY_MS) return { token: box.open(r.access_enc), row: r };
        if (!r.refresh_enc) return null;
        const key = `${owner}:${platform}:${r.generation}`;
        if (!renewing.has(key)) renewing.set(key, renew(r).finally(() => renewing.delete(key)));
        const access = await renewing.get(key);
        return access ? { token: access, row: r } : null;
    }

    /** The owner's token for their own channel with `purpose`: { token, row } or null. */
    async function ownToken(target, purpose) {
        if (!target || !PROVIDERS[target.platform]) return null;
        const d = await definitions.row(target.stream_id);
        if (!d) return null;
        // Only the owner's own channel: their account is its broadcaster, and nobody else's chat is used as them.
        const fits = (r) => r && purposesOf(r.platform, r.scopes).includes(purpose) && ownChannel(r, target);
        if (!fits(await q.get.get(d.owner_subject, target.platform))) return null;
        // Checked again on the row the token came from: a connect in between may have been another account.
        const t = await token(d.owner_subject, target.platform);
        return t && fits(t.row) ? t : null;
    }

    async function forDestination(target, purpose = 'chat') {
        const t = await ownToken(target, purpose);
        if (!t) return null;
        const account = { token: t.token, user_id: t.row.account_id, login: t.row.login, broadcaster_id: t.row.account_id, moderator: true,
            can_delete: purposesOf(t.row.platform, t.row.scopes).includes('moderate') };
        handedOut.set(account, t.row);
        return account;
    }

    async function chatNeed(target) {
        const d = target && PROVIDERS[target.platform] ? await definitions.row(target.stream_id) : null;
        const r = d ? await q.get.get(d.owner_subject, target.platform) : null;
        if (!r) return 'not_connected';
        if (r.state !== 'connected') return 'connect_again';
        if (!purposesOf(r.platform, r.scopes).includes('chat')) return 'no_right';
        return ownChannel(r, target) ? null : 'other_channel';
    }

    async function forReading(target) {
        const t = target && target.platform === 'youtube' ? await ownToken(target, 'read') : null;
        return t ? t.token : null;
    }

    async function refused(account) {
        const r = account && handedOut.get(account);
        if (!r) return false;
        // Renewed since it was handed out: the new token is tried at the next line and nothing is marked. (A renewal
        // between this read and the write below keeps its generation and is marked; the person connects again.)
        const still = await q.get.get(r.owner_subject, r.platform);
        if (!still || Number(still.generation) !== Number(r.generation) || !still.access_enc || box.open(still.access_enc) !== account.token) return false;
        const name = PROVIDERS[r.platform].name;
        return (await takenBack(r, `${name} no longer accepts the sign-in. Connect ${name} again in Go live.`)).changes > 0;
    }

    async function forModeration(owner, platform) {
        const may = (r) => r && r.state === 'connected' && purposesOf(r.platform, r.scopes).includes('moderate');
        const r = PROVIDERS[platform] ? await q.get.get(owner, platform) : null;
        if (!r) return { why: 'not_connected' };
        if (r.state !== 'connected') return { why: 'connect_again' };
        if (!may(r)) return { why: 'no_right' };
        const t = await token(owner, platform);
        // Checked again on the row the token came from: a connect in between may have asked for less.
        if (t && may(t.row)) return { account: { token: t.token, user_id: t.row.account_id, broadcaster_id: t.row.account_id, login: t.row.login } };
        const later = await q.get.get(owner, platform);
        return { why: !later || later.state !== 'connected' ? 'connect_again' : may(later) ? 'unavailable' : 'no_right' };
    }

    async function forChannel(owner, platform) {
        const may = (r) => r && r.state === 'connected' && purposesOf(r.platform, r.scopes).includes('channel');
        const r = PROVIDERS[platform] ? await q.get.get(owner, platform) : null;
        if (!r) return { why: 'not_connected' };
        if (r.state !== 'connected') return { why: 'connect_again' };
        if (!may(r)) return { why: 'no_right' };
        const t = await token(owner, platform);
        // Checked again on the row the token came from: a connect in between may have asked for less.
        if (t && may(t.row)) return { account: { token: t.token, broadcaster_id: t.row.account_id, login: t.row.login } };
        const later = await q.get.get(owner, platform);
        return { why: !later || later.state !== 'connected' ? 'connect_again' : may(later) ? 'unavailable' : 'no_right' };
    }

    /** The account is the destination's own channel, or the destination names none (the key is then the account's). */
    const keyFits = (r, target) => !target.room || ownChannel(r, target);
    const mayKey = (r) => r && r.state === 'connected' && purposesOf(r.platform, r.scopes).includes('video');

    async function forStreamKey(target) {
        const d = target && PROVIDERS[target.platform] ? await definitions.row(target.stream_id) : null;
        const r = d ? await q.get.get(d.owner_subject, target.platform) : null;
        if (!r) return { why: 'not_connected' };
        if (r.state !== 'connected') return { why: 'connect_again' };
        if (!mayKey(r)) return { why: 'no_right' };
        if (!keyFits(r, target)) return { why: 'other_channel' };
        const t = await token(d.owner_subject, target.platform);
        // Checked again on the row the token came from: a connect in between may have been another account.
        if (t && mayKey(t.row) && keyFits(t.row, target)) {
            // YouTube's force-ssl (the chat right) also makes streams and broadcasts; readonly only reads the key.
            const account = { token: t.token, account_id: t.row.account_id, login: t.row.login,
                can_manage: t.row.platform === 'youtube' && purposesOf(t.row.platform, t.row.scopes).includes('chat') };
            handedOut.set(account, t.row);
            return { account };
        }
        const later = await q.get.get(d.owner_subject, target.platform);
        return { why: !later || later.state !== 'connected' ? 'connect_again' : !mayKey(later) ? 'no_right' : !keyFits(later, target) ? 'other_channel' : 'unavailable' };
    }

    /** Whether forStreamKey could give this destination a key now, without renewing anything (store.outputs.canSend). */
    async function keyReady(owner, target) {
        const r = PROVIDERS[target.platform] ? await q.get.get(owner, target.platform) : null;
        return Boolean(mayKey(r) && keyFits(r, target));
    }

    async function remove(owner, platform) {
        // The row deleted is the one revoked, even when a connect came just before.
        const r = await q.remove.get(owner, platform);
        if (!r) return false;
        if (r.access_enc && providers.configured(platform)) await providers.revoke(platform, box.open(r.access_enc)).catch(() => {});
        return true;
    }

    async function bring(owner, platform, f) {
        const t = { access: f.access_token, refresh: f.refresh_token || null, expiresIn: null };
        const s = sealed(t);
        const res = await q.bring.run({ owner, platform, account_id: String(f.account_id), login: f.login ? String(f.login).toLowerCase() : null, name: f.name || null,
            scopes: scopeList(f.scope).join(' '), access: s.access, refresh: s.refresh, expires: f.expires_at ? Number(f.expires_at) : null, now: now() });
        return res.changes > 0;
    }

    return {
        connect, token, forDestination, chatNeed, forReading, refused, forModeration, forChannel, forStreamKey, keyReady, remove, bring,
        list: async (owner) => (await q.list.all(owner)).map(view),
        get: async (owner, platform) => { const r = await q.get.get(owner, platform); return r ? view(r) : null; },
    };
}

module.exports = { createAccounts };
