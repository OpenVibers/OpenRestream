#!/usr/bin/env node
'use strict';
/**
 * Bring the Twitch, Kick and YouTube accounts people already connected on Live (Live's platform_connections: tokens in plain
 * text there) into OpenRestream's connected_accounts, sealed, so nobody signs in again. Read-only on Live.
 *
 *   node scripts/accounts-from-live.js                                              # dry run: counts only
 *   node scripts/accounts-from-live.js --live-db env:/etc/openvibe/live.env --apply # bring them over
 *
 * Prints numbers only: never a token, a name or an id. An account connected on OpenRestream already is never
 * overwritten; a Live user without a canonical subject yet is left for a later run (safe to re-run). Live asked for
 * the stream key only, so these accounts restream but cannot write chat until the person connects for chat once
 * (the sign-in keeps the stream-key right: server/accounts/providers.js). Live's YouTube connections hold the whole
 * `youtube` right, so they read and write chat at once; a YouTube row whose id is not a channel id (UC…) is left.
 * The Twitch, Kick and Google apps must be Live's own (config.accounts), or the brought tokens cannot renew.
 */
const fs = require('fs');
const path = require('path');
const { liveDbUrl, openLiveDb } = require('./lib/live-db');
const { purposesOf } = require('../server/accounts/providers');

const USAGE = 'usage: accounts-from-live.js [--live-db env:/etc/openvibe/live.env|postgres://...] [--apply]';
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const YT_CHANNEL_RE = /^UC[A-Za-z0-9_-]{22}$/;
const LIVE_ROWS = `SELECT pc.platform, pc.platform_user_id, pc.platform_username, pc.access_token, pc.refresh_token, pc.token_expires_at,
        pc.scope, la.subject_id
    FROM platform_connections pc
    LEFT JOIN linked_accounts la ON la.user_id = pc.user_id AND la.service = 'network' AND la.subject_id IS NOT NULL
    ORDER BY pc.id`;

/** The counts of one run: what was (or would be) brought and why the rest was not. */
async function bringFromLive({ liveDb, accounts, apply }) {
    const n = { seen: 0, brought: 0, already_here: 0, no_subject: 0, no_token: 0, can_chat: 0, can_read: 0, can_video: 0 };
    for (const r of await liveDb.prepare(LIVE_ROWS).all()) {
        n.seen++;
        if (!['twitch', 'kick', 'youtube'].includes(r.platform)) continue;
        if (!SUBJECT_RE.test(String(r.subject_id || ''))) { n.no_subject++; continue; }
        const youtube = r.platform === 'youtube';
        if (!r.access_token || !r.platform_user_id || (youtube && !YT_CHANNEL_RE.test(String(r.platform_user_id)))) { n.no_token++; continue; }
        if (await accounts.get(r.subject_id, r.platform)) { n.already_here++; continue; }
        // Live keeps a YouTube channel's title as its name, not its @handle: no login.
        const fields = { account_id: r.platform_user_id, login: youtube ? null : r.platform_username, name: r.platform_username, access_token: r.access_token,
            refresh_token: r.refresh_token, expires_at: r.token_expires_at, scope: r.scope };
        if (apply && !(await accounts.bring(r.subject_id, r.platform, fields))) { n.already_here++; continue; }
        n.brought++;
        const can = purposesOf(r.platform, r.scope);
        if (can.includes('chat')) n.can_chat++;
        if (can.includes('read')) n.can_read++;
        if (can.includes('video')) n.can_video++;
    }
    return n;
}

function arg(name) {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : null;
}

async function main() {
    if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(USAGE); return; }
    require('dotenv').config({ path: process.env.OPENRE_ENV_FILE || path.join(process.cwd(), '.env') });
    const config = require('../server/config').load();
    const apply = process.argv.includes('--apply');
    if (apply && !config.secretsKey) { console.error('OPENRE_SECRETS_KEY is required to seal the tokens'); process.exit(2); }
    const liveDb = openLiveDb(liveDbUrl(arg('live-db') || 'env:/etc/openvibe/live.env', (file) => fs.readFileSync(file, 'utf8')), 'openre-accounts-from-live');
    let rt;
    try {
        rt = await require('../server/store').openRuntime({ config, log: { log() {}, warn: console.warn, error: console.error } });
        const counts = await liveDb.tx(async () => {
            await liveDb.exec('SET TRANSACTION READ ONLY');
            return bringFromLive({ liveDb, accounts: rt.store.accounts, apply });
        });
        console.log(`[accounts-from-live] ${apply ? 'applied' : 'dry run (add --apply to bring them)'}: ${JSON.stringify(counts)}`);
    } finally {
        await liveDb.close();
        if (rt) await rt.db.close();
    }
}

if (require.main === module) main().catch((err) => { console.error(`[accounts-from-live] ${err.message}`); process.exit(1); });

module.exports = { bringFromLive, LIVE_ROWS };
