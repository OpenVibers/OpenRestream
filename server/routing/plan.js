'use strict';
/**
 * The router (the owner, 2027-01-01, "The router"): for every place, which device carries it, what it takes, its
 * spare, and why. A pure function of the world: the same world gives the same plan, so a "what if" is the same call
 * with other limits. Steady first: a place moves only at the start, when its device is gone, when it broke there, when
 * its device is over a limit, or for a pin; never straight back to the device it left within MOVE_WAIT_MS.
 *
 *   plan({ devices, places, pins, current, now }) → { at, places: [{ id, device, source, spare, reason, after_ms }], devices, relays }
 *
 * device  { id, name, kind: server|official|own, up, line: home|dc, metered, upload_kbps, in_use_kbps, encoders, makes: [version],
 *           limits: { kbps, share, places, day_gb_left, month_gb_left }, reach: { <platform>: { rtt_ms, failures, last_failure_at } } }
 * place   { id, name, platform, kbps, order, catalogue (its address is a catalogue server), version (default 'as-is') }
 * pins    { <place>: { device, otherwise: wait|server } }
 * current { <place>: { device, since, left, failures, spare } }   the plan that runs now (left: the device it moved from)
 */

const MOVE_WAIT_MS = 10 * 60_000;      // after a move, never back to the device it left within this (no ping-pong)
const BROKEN_FAILURES = 3;             // failures in a row on its device before a place moves away
const FAILURE_WINDOW_MS = 15 * 60_000; // failures to a platform's server older than this no longer count
const MOVE_STAGGER_MS = 2_000;         // one short reconnect for each move, never all at once
const UNKNOWN_RTT_MS = 80;             // a platform this device has not talked to yet
const FAILURE_COST_MS = 100;           // a recent failure to that platform weighs like 100 ms more
const METERED_COST_MS = 1_000;         // a metered line last
const SERVER_COST_MS = 300;            // our server after the person's own and official machines
const RELAY_COST_MS = 50;              // taking a version another device makes, over our server
const AS_IS = 'as-is';
const MOVE_CODES = Object.freeze(['start', 'device_gone', 'broken', 'over_limit', 'home_line', 'cannot_make', 'pin', 'pin_gone']);
const REFUSAL_RANK = Object.freeze({ over_limit: 4, home_line: 3, cannot_make: 2, device_gone: 1 });

/** What a device may send now, in kbit/s, and the limit that sets it (upload, line_in_use, limit, day_gb, month_gb). */
function capacity(d, now) {
    const l = d.limits || {};
    const bounds = [];
    if (Number.isFinite(d.upload_kbps)) bounds.push([(d.in_use_kbps > 0 ? 'line_in_use' : 'upload'), d.upload_kbps * (l.share ?? 1) - (d.in_use_kbps || 0)]);
    if (Number.isFinite(l.kbps)) bounds.push(['limit', l.kbps]);
    const day = new Date(now);
    const dayLeftS = Math.max(60, (Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1) - now) / 1000);
    if (Number.isFinite(l.day_gb_left)) bounds.push(['day_gb', (l.day_gb_left * 8e6) / dayLeftS]);
    if (Number.isFinite(l.month_gb_left)) {
        // Saving: the month's GB spread over the days that are left (today included).
        const daysLeft = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate() - day.getUTCDate() + 1;
        bounds.push(['month_gb', (l.month_gb_left / daysLeft) * 8e6 / 86400]);
    }
    const [bound, kbps] = bounds.reduce((a, b) => (b[1] < a[1] ? b : a), [null, Infinity]);
    return { kbps: Math.max(0, Math.floor(kbps)), bound, places: Number.isFinite(l.places) ? l.places : Infinity };
}

function plan({ devices = [], places = [], pins = {}, current = {}, now = Date.now() } = {}) {
    const byId = new Map(devices.map((d) => [d.id, d]));
    const cap = new Map(devices.map((d) => [d.id, capacity(d, now)]));
    const used = new Map(devices.map((d) => [d.id, { kbps: 0, places: 0, makes: new Set() }]));
    const relays = new Map(); // version → { version, from, kbps }: made once, sent once to our server, taken by others
    const up = (id) => Boolean(byId.get(id) && byId.get(id).up);
    const order = [...places].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.id).localeCompare(String(b.id)));
    const result = new Map();

    const rttOf = (d, platform) => {
        const r = (d.reach || {})[platform] || {};
        const recent = r.last_failure_at && now - r.last_failure_at < FAILURE_WINDOW_MS ? (r.failures || 0) : 0;
        return { rtt: Number.isFinite(r.rtt_ms) ? r.rtt_ms : null, recent };
    };
    /** How d would carry p now: { source, make?, relayFrom? } or { no: why, …numbers }. */
    function fit(d, p) {
        if (!d.up) return { no: 'device_gone' };
        if (d.line === 'home' && !p.catalogue) return { no: 'home_line' };
        const u = used.get(d.id);
        const c = cap.get(d.id);
        if (u.places + 1 > c.places) return { no: 'over_limit', bound: 'places', cap: c.places, need: u.places + 1 };
        if (u.kbps + p.kbps > c.kbps) return { no: 'over_limit', bound: c.bound, cap: c.kbps, need: u.kbps + p.kbps };
        const v = p.version || AS_IS;
        if (v === AS_IS || u.makes.has(v)) return { source: { take: 'feed', ...(v === AS_IS ? {} : { make: v }) } };
        if ((d.makes || []).includes(v) && u.makes.size < (d.encoders ?? 1)) return { source: { take: 'feed', make: v }, make: v };
        const relay = relays.get(v);
        if (relay && relay.from !== d.id) return { source: { take: 'version', version: v, from: relay.from }, relayed: true };
        // Another device already makes it and has room to send it once more, to our server: cheaper than making it twice.
        for (const m of devices) {
            if (m.id === d.id || !used.get(m.id).makes.has(v)) continue;
            if (used.get(m.id).kbps + p.kbps <= cap.get(m.id).kbps) return { source: { take: 'version', version: v, from: m.id }, relayed: true, relayFrom: m.id };
        }
        // Or a device that can make it (its graphics card) makes it only for the others, and sends it once.
        for (const m of devices) {
            const mu = used.get(m.id);
            if (m.id === d.id || !m.up || !(m.makes || []).includes(v) || mu.makes.size >= (m.encoders ?? 1)) continue;
            if (mu.kbps + p.kbps <= cap.get(m.id).kbps) return { source: { take: 'version', version: v, from: m.id }, relayed: true, relayFrom: m.id };
        }
        return { no: 'cannot_make', version: v };
    }
    function take(d, p, f) {
        const u = used.get(d.id);
        u.kbps += p.kbps;
        u.places += 1;
        if (f.make) u.makes.add(f.make);
        if (f.relayFrom) {
            used.get(f.relayFrom).kbps += p.kbps;
            used.get(f.relayFrom).makes.add(f.source.version);
            relays.set(f.source.version, { version: f.source.version, from: f.relayFrom, kbps: p.kbps });
        }
    }
    const cost = (d, p, f) => {
        const { rtt, recent } = rttOf(d, p.platform);
        return (rtt ?? UNKNOWN_RTT_MS) + recent * FAILURE_COST_MS + (d.metered ? METERED_COST_MS : 0)
            + (d.kind === 'server' ? SERVER_COST_MS : 0) + (f.relayed ? RELAY_COST_MS : 0);
    };
    /** The devices this place may go to: a pin wins (or, with its device gone, our server or nothing, as chosen). */
    function allowed(p) {
        const pin = pins[p.id];
        if (!pin || !pin.device) return { ids: devices.map((d) => d.id) };
        if (up(pin.device)) return { ids: [pin.device], pin: true };
        return pin.otherwise === 'server' ? { ids: devices.filter((d) => d.kind === 'server').map((d) => d.id), pinGone: true } : { ids: [], pinGone: true };
    }
    const reasonOf = (d, p, code, extra = {}) => {
        const { rtt } = rttOf(d, p.platform);
        return { code, ...(rtt == null ? {} : { rtt_ms: rtt }), ...extra };
    };

    // 1. Steady: every place whose device still may and can carry it stays there, in the person's order.
    for (const p of order) {
        const cur = current[p.id];
        const a = allowed(p);
        if (!cur || !cur.device || !a.ids.includes(cur.device) || (cur.failures || 0) >= BROKEN_FAILURES) continue;
        const f = fit(byId.get(cur.device), p);
        if (!f.source) continue;
        take(byId.get(cur.device), p, f);
        result.set(p.id, { id: p.id, device: cur.device, source: f.source, reason: reasonOf(byId.get(cur.device), p, 'steady', a.pin ? { pinned: true } : {}) });
    }

    // 2. The rest, in the person's order: each to the device that reaches its platform best and has room.
    let moves = 0;
    for (const p of order) {
        if (result.has(p.id)) continue;
        const cur = current[p.id];
        const a = allowed(p);
        let why;
        if (!cur || !cur.device) why = a.pin ? { code: 'pin' } : a.pinGone ? { code: 'pin_gone', pinned: pins[p.id].device } : { code: 'start' };
        else if (!up(cur.device)) why = a.pinGone ? { code: 'pin_gone', from: cur.device, pinned: pins[p.id].device } : { code: 'device_gone', from: cur.device };
        else if ((cur.failures || 0) >= BROKEN_FAILURES) why = { code: 'broken', from: cur.device, failures: cur.failures };
        else if (a.pin) why = { code: 'pin', from: cur.device };
        else if (a.pinGone) why = { code: 'pin_gone', from: cur.device, pinned: pins[p.id].device };
        else {
            const f = fit(byId.get(cur.device), p);
            if (f.source) { // it fits now that the device making its version has been placed: it stays
                take(byId.get(cur.device), p, f);
                result.set(p.id, { id: p.id, device: cur.device, source: f.source, reason: reasonOf(byId.get(cur.device), p, 'steady') });
                continue;
            }
            why = f.no === 'over_limit' ? { code: 'over_limit', from: cur.device, bound: f.bound, cap: f.cap, need: f.need } : { code: f.no, from: cur.device };
        }
        // No ping-pong: not straight back to the device it left, unless the device it is on is gone (or a pin says so).
        const back = cur && cur.left && now - (cur.since || 0) < MOVE_WAIT_MS && up(cur.device) && !a.pin ? cur.left : null;
        let best = null;
        let refused = why.code === 'over_limit' ? { no: 'over_limit', bound: why.bound } : null;
        for (const id of a.ids) {
            const d = byId.get(id);
            if (!d || id === back || (cur && id === cur.device && why.code !== 'pin' && why.code !== 'start')) continue;
            const f = fit(d, p);
            if (!f.source) { if (!refused || REFUSAL_RANK[f.no] > REFUSAL_RANK[refused.no]) refused = f; continue; }
            const c = cost(d, p, f);
            const free = cap.get(id).kbps - used.get(id).kbps;
            const n = used.get(id).places;
            if (!best || c < best.c || (c === best.c && (free > best.free || (free === best.free && (n < best.n || (n === best.n && id < best.d.id)))))) best = { d, f, c, free, n };
        }
        if (!best) {
            const waits = a.pinGone && !a.ids.length ? 'pin' : refused ? refused.no : back ? 'after_move' : 'no_device';
            const limit = refused && refused.no === 'over_limit' ? { limit: refused.bound } : {};
            result.set(p.id, { id: p.id, device: null, source: null, reason: { ...why, waits, need_kbps: p.kbps, ...limit } });
            continue;
        }
        take(best.d, p, best.f);
        const moved = cur && cur.device && cur.device !== best.d.id;
        result.set(p.id, { id: p.id, device: best.d.id, source: best.f.source, reason: reasonOf(best.d, p, why.code, why), ...(moved ? { after_ms: moves++ * MOVE_STAGGER_MS } : {}) });
    }

    // 3. A spare that is ready: the most important carried place gets a second device that holds the feed, sends nothing.
    const first = order.find((p) => result.get(p.id).device);
    if (first) {
        const r = result.get(first.id);
        const keep = current[first.id] && current[first.id].spare;
        const ok = (d) => d.id !== r.device && d.up && !(d.line === 'home' && !first.catalogue)
            && used.get(d.id).kbps + first.kbps <= cap.get(d.id).kbps && used.get(d.id).places + 1 <= cap.get(d.id).places;
        const spare = (keep && byId.get(keep) && ok(byId.get(keep)) ? byId.get(keep)
            : devices.filter(ok).sort((x, y) => cost(x, first, {}) - cost(y, first, {}) || (x.id < y.id ? -1 : 1))[0]) || null;
        if (spare) r.spare = spare.id;
    }

    return {
        at: now,
        places: order.map((p) => ({ spare: null, ...result.get(p.id) })),
        devices: devices.map((d) => ({ id: d.id, kbps: used.get(d.id).kbps, places: used.get(d.id).places, cap_kbps: Number.isFinite(cap.get(d.id).kbps) ? cap.get(d.id).kbps : null, bound: cap.get(d.id).bound })),
        relays: [...relays.values()],
    };
}

const LIMIT_WORDS = Object.freeze({ limit: 'its limit is', upload: 'its upload is', line_in_use: 'with the line in use it has', day_gb: 'today\'s data leaves', month_gb: 'the month\'s data leaves' });

/** The reason in one sentence a person understands ("Kick goes through Dallas: 9 ms away."). */
function say(entry, { devices = [], places = [] } = {}) {
    const name = (id) => ((devices.find((d) => d.id === id) || {}).name || 'a device that is gone');
    const place = (places.find((p) => p.id === entry.id) || {}).name || 'This place';
    const r = entry.reason || {};
    const mbit = (kbps) => `${(kbps / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} Mbit/s`;
    const because = {
        start: '', steady: r.pinned ? 'you pinned it there' : '', pin: 'you pinned it there', pin_gone: `${name(r.pinned)}, where you pinned it, is not there`,
        device_gone: `${name(r.from)} is gone`, broken: `it failed ${r.failures} times on ${name(r.from)}`,
        over_limit: r.bound === 'places' ? `${name(r.from)} carries at most ${r.cap} place${r.cap === 1 ? '' : 's'}`
            : `${name(r.from)} would need ${mbit(r.need)}; ${LIMIT_WORDS[r.bound] || 'it has'} ${mbit(r.cap)}`,
    }[r.code] || '';
    if (!entry.device) {
        const waits = {
            home_line: 'its address was typed in, and a home line sends only to the servers in our catalogue',
            over_limit: r.limit === 'places' ? 'every device carries as many places as it may' : `no device has room for ${mbit(r.need_kbps)} more`, cannot_make: 'no device can make its version',
            after_move: 'it moved a moment ago and does not go straight back', pin: 'you chose to wait for the device you pinned it to',
        }[r.waits] || 'no device can carry it now';
        if (r.code === 'over_limit' && r.waits === 'over_limit') return `${place} waits: ${because}.`;
        return `${place} waits: ${waits}${because ? ` (${because})` : ''}.`;
    }
    const verb = r.code === 'steady' ? 'stays on' : 'goes through';
    const how = r.rtt_ms != null ? `: ${r.rtt_ms} ms away` : '';
    return `${place} ${verb} ${name(entry.device)}${how}${because ? `; ${because}` : ''}.`;
}

module.exports = { plan, say, capacity, MOVE_WAIT_MS, BROKEN_FAILURES, FAILURE_WINDOW_MS, MOVE_STAGGER_MS, MOVE_CODES, AS_IS };
