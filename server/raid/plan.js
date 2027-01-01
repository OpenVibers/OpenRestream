'use strict';
/**
 * Raid anywhere (design "One system for every outside platform", further 9): at the end, everybody goes to the next
 * streamer together. What each place of the stream does, as a pure function:
 *   openvibe  move     OpenVibe's viewers go along when the countdown ends (Live shows it; each viewer can stop it)
 *   twitch    raid     Twitch's own raid, where the target is on Twitch and the account has channel:manage:raids
 *   <other>   line     one friendly line in its chat, as the streamer's connected account: with the link where the
 *                      platform's writer takes links, else the name only; a `plain` platform (Twitch) names no other
 *                      service and links none
 *             nothing  no writer there, or no connected account for that channel (`why`)
 */
const catalogue = require('../catalogue');

const OPENVIBE_CHANNEL = /^[A-Za-z0-9_.-]{1,40}$/;
const NAME_MAX = 40;

/** The person to go to, checked: { place, channel, name, url } or { error }. */
function targetOf(input, { liveUrl }) {
    const t = input && typeof input === 'object' ? input : {};
    const place = String(t.place || '');
    let channel = String(t.channel || '').trim();
    if (place === 'openvibe') {
        if (!OPENVIBE_CHANNEL.test(channel)) return { error: 'to.channel is an OpenVibe channel name' };
    } else {
        const p = catalogue.entry(place);
        if (!p || !p.channel || !p.can.video) return { error: 'to.place is openvibe or a platform with channels (twitch, kick, youtube)' };
        if (!new RegExp(p.channel.pattern).test(channel)) return { error: `to.channel is a ${p.name} ${p.channel.label}` };
        if (p.channel.normalize === 'lowercase') channel = channel.toLowerCase();
    }
    const p = catalogue.entry(place);
    const url = place === 'openvibe' ? `${liveUrl}/${channel}` : (p.channel.url ? p.channel.url.replace('{channel}', channel) : null);
    // A name carries no dot, so it can never be a link on a platform where links are not allowed.
    const name = [...String(t.name || '').replace(/[^\p{L}\p{N}\p{M} _-]+/gu, '').replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('') || channel;
    return { place, channel, name, url };
}

const placeName = (id) => (id === 'openvibe' ? 'OpenVibe' : (catalogue.entry(id) || {}).name || id);

/** The friendly line for a platform's chat (`place`), in that platform writer's style. */
function lineFor(target, place, writer) {
    if (writer.plain) return `Thanks for watching! Next we go to ${target.name}.`;
    const there = target.place === place ? '' : ` on ${placeName(target.place)}`;
    return writer.links && target.url ? `Thanks for watching! Next we go to ${target.name}${there}: ${target.url}` : `Thanks for watching! Next we go to ${target.name}${there}.`;
}

/**
 * planRaid({ target, destinations, writers, rights }) -> [{ place, destination_id?, does, text?, why? }]
 * destinations: the stream's enabled ones ({ id, platform, channel_ref }); rights: destination id -> { chat, raid }.
 * A Twitch raid also carries its line, said instead when Twitch refuses the raid.
 */
function planRaid({ target, destinations, writers, rights }) {
    const places = [{ place: 'openvibe', does: 'move' }];
    for (const d of destinations) {
        const r = rights[d.id] || {};
        const w = writers[d.platform];
        const base = { place: d.platform, destination_id: d.id };
        const text = w && r.chat && d.channel_ref && catalogue.can(d.platform, 'chat_write') ? [...lineFor(target, d.platform, w)].slice(0, w.max).join('') : null;
        if (d.platform === 'twitch' && target.place === 'twitch' && r.raid && w && w.raid) places.push({ ...base, does: 'raid', ...(text ? { text } : {}) });
        else if (text) places.push({ ...base, does: 'line', text });
        else places.push({ ...base, does: 'nothing', why: !w || !catalogue.can(d.platform, 'chat_write') ? 'no_chat' : 'not_connected' });
    }
    return places;
}

module.exports = { targetOf, lineFor, planRaid };
