'use strict';
// The router's plan (server/routing/plan.js): which device carries each place and why, steady first, limits held,
// pins winning, no ping-pong. Table cases, then 2,000 random worlds run for a few ticks each.
const assert = require('assert');
const { plan, say, capacity, MOVE_WAIT_MS, BROKEN_FAILURES, MOVE_STAGGER_MS, MOVE_CODES } = require('../server/routing/plan');
const { suite } = require('./helpers');

const t = suite('routing-plan');
const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);
const dev = (id, o = {}) => ({ id, name: id, kind: 'own', up: true, line: 'dc', upload_kbps: 20_000, encoders: 1, makes: [], limits: {}, reach: {}, ...o });
const place = (id, platform, kbps, order, o = {}) => ({ id, name: id, platform, kbps, order, catalogue: true, ...o });
const at = (p, id) => p.places.find((x) => x.id === id);
const carried = (p) => Object.fromEntries(p.places.map((x) => [x.id, x.device]));

t('one device carries every place, from the start, and says so', () => {
    const d = dev('pc', { name: 'your PC', reach: { twitch: { rtt_ms: 9 } } });
    const places = [place('tw', 'twitch', 2600, 0, { name: 'Twitch' }), place('ki', 'kick', 2600, 1), place('yt', 'youtube', 4200, 2)];
    const p = plan({ devices: [d], places, now: NOW });
    assert.deepStrictEqual(carried(p), { tw: 'pc', ki: 'pc', yt: 'pc' });
    assert.ok(p.places.every((x) => x.reason.code === 'start' && x.source.take === 'feed'));
    assert.strictEqual(at(p, 'tw').spare, null, 'no second device, no spare');
    assert.strictEqual(say(at(p, 'tw'), { devices: [d], places }), 'Twitch goes through your PC: 9 ms away.');
    assert.deepStrictEqual(p.devices[0], { id: 'pc', kbps: 9400, places: 3, cap_kbps: 20000, bound: 'upload' });
});

t('three unequal devices share the work: each platform from the one that reaches it best, with room', () => {
    const devices = [
        dev('pc', { upload_kbps: 6000, reach: { twitch: { rtt_ms: 9 }, kick: { rtt_ms: 40 } } }),
        dev('vps', { upload_kbps: 50_000, reach: { twitch: { rtt_ms: 30 }, kick: { rtt_ms: 8 }, youtube: { rtt_ms: 12 } } }),
        dev('ov', { kind: 'server', upload_kbps: 1_000_000, limits: { places: 10 }, reach: { youtube: { rtt_ms: 2 } } }),
    ];
    const places = [place('tw', 'twitch', 2600, 0), place('ki', 'kick', 2600, 1), place('yt', 'youtube', 4200, 2), place('tw2', 'twitch', 4000, 3)];
    const p = plan({ devices, places, now: NOW });
    assert.deepStrictEqual(carried(p), { tw: 'pc', ki: 'vps', yt: 'vps', tw2: 'vps' }, 'our server (cost 300) loses to 12 ms; the PC has no room for the second Twitch');
    assert.strictEqual(at(p, 'tw').spare, 'vps', 'the most important place has a ready spare');
    assert.strictEqual(at(p, 'ki').spare, null);
});

t('a limit dragged down: the last place in the person\'s order moves, the first ones stay', () => {
    const devices = [dev('pc', { limits: { kbps: 10_000 } }), dev('vps', { reach: { kick: { rtt_ms: 50 } } })];
    const places = [place('a', 'twitch', 3000, 0), place('b', 'youtube', 3000, 1), place('c', 'kick', 3000, 2, { name: 'Kick' })];
    const current = { a: { device: 'pc', since: 0 }, b: { device: 'pc', since: 0 }, c: { device: 'pc', since: 0 } };
    assert.deepStrictEqual(carried(plan({ devices, places, current, now: NOW })), { a: 'pc', b: 'pc', c: 'pc' });
    devices[0].limits.kbps = 7000;
    const p = plan({ devices, places, current, now: NOW });
    assert.deepStrictEqual(carried(p), { a: 'pc', b: 'pc', c: 'vps' });
    assert.deepStrictEqual(at(p, 'c').reason, { code: 'over_limit', rtt_ms: 50, from: 'pc', bound: 'limit', cap: 7000, need: 9000 });
    assert.strictEqual(at(p, 'a').reason.code, 'steady');
    assert.strictEqual(say(at(p, 'c'), { devices, places }), 'Kick goes through vps: 50 ms away; pc would need 9 Mbit/s; its limit is 7 Mbit/s.');
    // Dragged back up: nothing moves back in the middle of a stream.
    devices[0].limits.kbps = 20_000;
    const again = plan({ devices, places, current: { ...current, c: { device: 'vps', since: NOW, left: 'pc' } }, now: NOW + 1000 });
    assert.strictEqual(at(again, 'c').device, 'vps');
    assert.strictEqual(at(again, 'c').reason.code, 'steady');
});

t('a device gone: its places move, one short reconnect after the other', () => {
    const devices = [dev('pc', { up: false }), dev('vps'), dev('ov', { kind: 'server' })];
    const places = [place('a', 'twitch', 2000, 0), place('b', 'kick', 2000, 1), place('c', 'youtube', 2000, 2)];
    const current = { a: { device: 'pc' }, b: { device: 'pc' }, c: { device: 'vps' } };
    const p = plan({ devices, places, current, now: NOW });
    assert.deepStrictEqual(carried(p), { a: 'vps', b: 'vps', c: 'vps' });
    assert.deepStrictEqual([at(p, 'a').after_ms, at(p, 'b').after_ms, at(p, 'c').after_ms], [0, MOVE_STAGGER_MS, undefined]);
    assert.strictEqual(at(p, 'a').reason.code, 'device_gone');
    assert.match(say(at(p, 'a'), { devices, places }), /pc is gone\.$/);
});

t('a home line never sends to an address somebody typed in', () => {
    const home = dev('home', { line: 'home', reach: { custom: { rtt_ms: 1 } } });
    const places = [place('x', 'custom', 2000, 0, { catalogue: false, name: 'My server' }), place('tw', 'twitch', 2000, 1)];
    const alone = plan({ devices: [home], places, now: NOW });
    assert.deepStrictEqual(carried(alone), { x: null, tw: 'home' });
    assert.strictEqual(at(alone, 'x').reason.waits, 'home_line');
    assert.strictEqual(say(at(alone, 'x'), { devices: [home], places }), 'My server waits: its address was typed in, and a home line sends only to the servers in our catalogue.');
    const withServer = plan({ devices: [home, dev('ov', { kind: 'server' })], places, now: NOW });
    assert.deepStrictEqual(carried(withServer), { x: 'ov', tw: 'home' });
});

t('a metered line comes last, and is still used when nothing else has room', () => {
    const devices = [dev('phone', { metered: true, reach: { twitch: { rtt_ms: 5 } } }), dev('pc', { upload_kbps: 3000, reach: { twitch: { rtt_ms: 60 } } })];
    const places = [place('a', 'twitch', 2500, 0), place('b', 'twitch', 2500, 1)];
    assert.deepStrictEqual(carried(plan({ devices, places, now: NOW })), { a: 'pc', b: 'phone' });
});

t('a pin wins; with its device gone the place waits or goes to our server, as the person chose', () => {
    const devices = [dev('pc', { reach: { twitch: { rtt_ms: 5 } } }), dev('vps', { reach: { twitch: { rtt_ms: 90 } } }), dev('ov', { kind: 'server' })];
    const places = [place('a', 'twitch', 2000, 0, { name: 'Twitch' })];
    const pinned = plan({ devices, places, pins: { a: { device: 'vps' } }, current: { a: { device: 'pc' } }, now: NOW });
    assert.strictEqual(at(pinned, 'a').device, 'vps');
    assert.strictEqual(at(pinned, 'a').reason.code, 'pin');
    const gone = [{ ...devices[0] }, { ...devices[1], up: false }, devices[2]];
    const waits = plan({ devices: gone, places, pins: { a: { device: 'vps', otherwise: 'wait' } }, current: { a: { device: 'vps' } }, now: NOW });
    assert.strictEqual(at(waits, 'a').device, null);
    assert.deepStrictEqual([at(waits, 'a').reason.code, at(waits, 'a').reason.waits], ['pin_gone', 'pin']);
    assert.strictEqual(say(at(waits, 'a'), { devices: gone, places }), 'Twitch waits: you chose to wait for the device you pinned it to (vps, where you pinned it, is not there).');
    const server = plan({ devices: gone, places, pins: { a: { device: 'vps', otherwise: 'server' } }, current: { a: { device: 'vps' } }, now: NOW });
    assert.strictEqual(at(server, 'a').device, 'ov', 'our server, not the nearer PC: the person chose the server');
    assert.strictEqual(at(server, 'a').reason.code, 'pin_gone');
});

t('a version made once on the device with the graphics card, and taken by the one with the upload', () => {
    const devices = [dev('gpu', { upload_kbps: 6500, makes: ['upright'], limits: { places: 1 } }), dev('vps', { upload_kbps: 50_000 })];
    const places = [place('tt', 'tiktok', 3000, 0, { version: 'upright' }), place('yt', 'youtube', 3000, 1, { version: 'upright' })];
    const p = plan({ devices, places, now: NOW });
    assert.deepStrictEqual(carried(p), { tt: 'gpu', yt: 'vps' });
    assert.deepStrictEqual(at(p, 'yt').source, { take: 'version', version: 'upright', from: 'gpu' });
    assert.deepStrictEqual(p.relays, [{ version: 'upright', from: 'gpu', kbps: 3000 }], 'sent once to our server, counted');
    assert.deepStrictEqual(p.devices.map((d) => d.kbps), [6000, 3000]);
    devices[0].upload_kbps = 5000;
    const full = plan({ devices, places, now: NOW });
    assert.deepStrictEqual([at(full, 'yt').device, at(full, 'yt').reason.waits], [null, 'over_limit'], 'no room to send it once more: it waits');
});

t('forty places over four devices: every one carried once, no limit broken', () => {
    const devices = [dev('a', { upload_kbps: 30_000 }), dev('b', { upload_kbps: 20_000, limits: { places: 8 } }), dev('c', { line: 'home', upload_kbps: 15_000 }), dev('ov', { kind: 'server', limits: { places: 10 } })];
    const places = Array.from({ length: 40 }, (_, i) => place(`p${i}`, ['twitch', 'kick', 'youtube', 'custom'][i % 4], 2000, i, { catalogue: i % 4 !== 3 }));
    const p = plan({ devices, places, now: NOW });
    check(p, { devices, places });
    const counts = p.devices.map((d) => d.places);
    assert.deepStrictEqual(counts, [15, 8, 7, 10]);
    assert.ok(p.places.every((x) => x.device));
});

t('month GB are spread over the days that are left', () => {
    const c = capacity({ upload_kbps: 100_000, limits: { month_gb_left: 31 } }, NOW);
    assert.deepStrictEqual([c.bound, c.kbps], ['month_gb', Math.floor(8e6 / 86400)]);
});

// ── 2,000 random worlds ─────────────────────────────────────────────────────

function rng(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let x = a; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
}

/** The invariants: no place twice, no limit broken, no move without a true reason. */
function check(p, { devices, places, pins = {}, current = {} }) {
    const ids = p.places.map((x) => x.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'no place twice');
    assert.deepStrictEqual([...ids].sort(), places.map((x) => x.id).sort(), 'every place has an answer');
    for (const d of devices) {
        const mine = p.places.filter((x) => x.device === d.id).map((x) => places.find((y) => y.id === x.id));
        const c = capacity(d, p.at);
        const kbps = mine.reduce((s, x) => s + x.kbps, 0) + p.relays.filter((r) => r.from === d.id).reduce((s, r) => s + r.kbps, 0);
        assert.ok(kbps <= c.kbps, `${d.id} sends ${kbps} of ${c.kbps}`);
        assert.ok(mine.length <= c.places, `${d.id} carries ${mine.length} of ${c.places}`);
        if (mine.length) assert.ok(d.up, 'only a device that is there');
        if (d.line === 'home') assert.ok(mine.every((x) => x.catalogue), 'a home line only to catalogue servers');
    }
    for (const x of p.places) {
        const pl = places.find((y) => y.id === x.id);
        const cur = current[x.id] || {};
        const d = devices.find((y) => y.id === cur.device);
        if (x.spare) assert.ok(x.spare !== x.device && devices.find((y) => y.id === x.spare).up);
        if (x.device && pl.version && pl.version !== 'as-is') {
            assert.ok(x.source.make === pl.version || (x.source.take === 'version' && x.source.from !== x.device));
        }
        if (pins[x.id] && x.device && devices.find((y) => y.id === pins[x.id].device).up) assert.strictEqual(x.device, pins[x.id].device, 'a pin wins');
        if (!cur.device || !x.device) continue;
        if (x.device === cur.device) { assert.strictEqual(x.reason.code, 'steady'); continue; }
        assert.ok(MOVE_CODES.includes(x.reason.code), `a move has a reason: ${x.reason.code}`);
        if (x.reason.code === 'device_gone') assert.ok(!d.up);
        if (x.reason.code === 'broken') assert.ok(cur.failures >= BROKEN_FAILURES);
        if (x.reason.code === 'over_limit') assert.ok(x.reason.need > x.reason.cap);
        if (['start'].includes(x.reason.code)) assert.fail('a place that runs does not start again');
    }
}

t('2,000 random worlds, a few ticks each: no place twice, no limit broken, no move without a reason, no ping-pong', () => {
    const platforms = ['twitch', 'kick', 'youtube', 'tiktok', 'custom'];
    for (let seed = 1; seed <= 2000; seed++) {
        const r = rng(seed);
        const pick = (a) => a[Math.floor(r() * a.length)];
        const devices = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, i) => dev(`d${i}`, {
            kind: i === 0 && r() < 0.5 ? 'server' : pick(['own', 'official']), up: r() < 0.9, line: r() < 0.3 ? 'home' : 'dc', metered: r() < 0.15,
            upload_kbps: 2000 + Math.floor(r() * 30_000), in_use_kbps: r() < 0.2 ? Math.floor(r() * 3000) : 0, encoders: Math.floor(r() * 3), makes: r() < 0.4 ? ['upright'] : [],
            limits: { ...(r() < 0.4 ? { kbps: 1000 + Math.floor(r() * 20_000) } : {}), ...(r() < 0.3 ? { places: 1 + Math.floor(r() * 6) } : {}), ...(r() < 0.1 ? { day_gb_left: r() * 20 } : {}) },
            reach: Object.fromEntries(platforms.filter(() => r() < 0.6).map((pf) => [pf, { rtt_ms: Math.floor(r() * 120), failures: Math.floor(r() * 3), last_failure_at: NOW - Math.floor(r() * 3e6) }])),
        }));
        const places = Array.from({ length: Math.floor(r() * 16) }, (_, i) => place(`p${i}`, pick(platforms), 800 + Math.floor(r() * 6000), i, { catalogue: r() < 0.8, version: r() < 0.2 ? 'upright' : 'as-is' }));
        const pins = Object.fromEntries(places.filter(() => r() < 0.1).map((x) => [x.id, { device: pick(devices).id, otherwise: pick(['wait', 'server']) }]));
        let current = {};
        const left = {}; // place → { device, at }: the device it last moved away from, straight to another
        let now = NOW;
        for (let tick = 0; tick < 5; tick++) {
            const p = plan({ devices, places, pins, current, now });
            try { check(p, { devices, places, pins, current }); } catch (err) { err.message = `seed ${seed} tick ${tick}: ${err.message}`; throw err; }
            const next = {};
            for (const x of p.places) {
                const cur = current[x.id] || {};
                if (cur.device && x.device && x.device !== cur.device) {
                    const back = left[x.id] && left[x.id].device === x.device && now - left[x.id].at < MOVE_WAIT_MS;
                    const stillThere = devices.find((y) => y.id === cur.device).up;
                    assert.ok(!back || !stillThere || x.reason.code === 'pin', `seed ${seed} tick ${tick}: ${x.id} ping-pongs back to ${x.device} (${x.reason.code})`);
                    left[x.id] = { device: cur.device, at: now };
                } else if (!x.device) delete left[x.id];
                const moved = x.device !== cur.device;
                next[x.id] = { device: x.device, since: moved ? now : cur.since, left: moved ? cur.device : cur.left, spare: x.spare,
                    failures: x.device && !moved && r() < 0.1 ? BROKEN_FAILURES : 0 };
            }
            current = next;
            // The world changes a little: a device comes or goes, a limit is dragged, the line gets busy, time passes.
            const d = pick(devices);
            const change = r();
            if (change < 0.3) d.up = !d.up;
            else if (change < 0.6) d.limits = { ...d.limits, kbps: 500 + Math.floor(r() * 20_000) };
            else if (change < 0.8) d.in_use_kbps = Math.floor(r() * 4000);
            now += Math.floor(r() * 12 * 60_000);
        }
    }
});

t.run();
