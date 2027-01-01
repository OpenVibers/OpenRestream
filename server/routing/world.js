'use strict';
/**
 * The router's world for one stream, read from today's store: the devices that may carry it (our server's restream
 * workers for where: server, the person's own machines for where: own, and the restream worker of ours that took over
 * a place of it while the machine was away), its places in the person's order, and what runs now. Measurements,
 * limits and pins are not stored yet: a device without them is unlimited and unmeasured.
 */
const catalogue = require('../catalogue');
const { OWN_KIND } = require('../store/workers');
const { resolvePreset, customOverrides } = require('../../workers/restream/ffmpeg-args');

const SERVER_NAME = 'OpenVibe\'s server';

/** What a destination sends, in kbit/s: its picture and its sound, as the worker would encode them. */
function kbpsOf(dest) {
    const preset = resolvePreset(dest);
    const o = customOverrides(dest);
    return parseInt(o.videoBitrate || preset.videoBitrate, 10) + parseInt(o.audioBitrate || preset.audioBitrate, 10);
}

/** True when the destination's server is one of its catalogue entry's own servers (a home line may send there). */
function inCatalogue(dest) {
    const entry = catalogue.entryOfDestination(dest);
    if (!entry) return false;
    const host = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
    const mine = host(dest.server_url);
    return Boolean(mine) && entry.servers.some((s) => host(s.url) === mine);
}

async function worldOf({ store, config, clock }, definition) {
    const now = clock.now();
    const own = definition.run_where === 'own';
    const current = {};
    const tookOver = new Set(); // our restream workers that carry a place our server took over from the person's machine
    const session = (await store.sessions.openFor(definition.id))[0];
    if (session) {
        for (const o of await store.outputs.outputsOfSession(session.id)) {
            if (!o.worker || !['pending', 'starting', 'live', 'error'].includes(o.state)) continue;
            current[o.destination_id] = { device: o.worker.id, since: Date.parse(o.updated_at) };
            if (own && o.taken_over) tookOver.add(o.worker.id);
        }
    }
    const workers = own
        ? [...await store.workers.ofOwner(definition.owner_subject), ...(await Promise.all([...tookOver].map((id) => store.workers.get(id)))).filter(Boolean)]
        : (await store.workers.alive()).filter((w) => w.kind === 'restream');
    const devices = workers.map((w) => {
        const mine = w.kind === OWN_KIND;
        return {
            id: w.id,
            name: mine ? (w.host || 'your machine') : SERVER_NAME,
            kind: mine ? 'own' : 'server',
            up: w.state === 'ready' && w.heartbeat_at >= now - config.workers.leaseMs,
            line: 'dc',
            limits: mine ? {} : { places: config.outputs.maxPerStream },
            reach: {},
        };
    });
    const places = (await store.outputs.destinations(definition.id)).filter((d) => d.enabled).map((d, order) => ({
        id: d.id, name: d.name || d.platform, platform: d.platform, kbps: kbpsOf(d), order, catalogue: inCatalogue(d),
    }));
    return { devices, places, pins: {}, current, now };
}

module.exports = { worldOf, kbpsOf, inCatalogue, SERVER_NAME };
