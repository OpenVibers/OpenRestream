'use strict';
/**
 * The streamer's page /streams/:id/audience (OPENRE_AUDIENCE): who came from where.
 *   1. one picture of a stream (the newest, or ?session=): a band per place on one scale, drawn here as SVG, a gap where
 *      a minute has no number; under it one line per place in plain words, and the same numbers as a table;
 *   2. "When people come": the last 30 days as a week by hour in the time zone (?tz=, checked; the browser's own is
 *      asked for once by a line of script, UTC without it), with the busiest hours as a table;
 *   3. "What brought most": titles and categories from 5 streams on, else how many are missing.
 * At most one tip, only when the numbers carry it. Theme tokens only; every link is a 44 px target; nothing scrolls sideways.
 */
const kit = require('openvibe-shared/kit');
const { esc } = require('./layout');

const WHY = {
    no_credentials: 'we cannot ask it yet',
    unavailable: 'it did not answer',
    no_channel: 'no OpenVibe channel is linked',
    no_sample: 'no minute was counted',
    counted_by_openvibe_chat: 'OpenVibe.Chat counts it',
};
const DAY_NAMES = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
const BAND_H = 32;

const n = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US'));
const plural = (v, one, many) => `${n(v)} ${v === 1 ? one : many}`;
const hour = (h) => `${String(h).padStart(2, '0')}:00`;
const clock = (tz) => {
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return (t) => f.format(new Date(t));
};
const day = (tz) => {
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return (t) => f.format(new Date(t));
};
// Each band its own share of the accent with the text colour: theme tokens only, and the name beside it says which.
const tone = (i) => `color-mix(in srgb,var(--ore-accent) ${[100, 62, 80, 45, 90, 55][i % 6]}%,var(--ore-text))`;

/** A place's viewers as a step area: a minute is one unit wide, a gap (null) draws nothing. */
function area(viewers, top) {
    let d = '';
    for (let i = 0; i < viewers.length;) {
        if (viewers[i] == null) { i++; continue; }
        d += `M${i},${BAND_H}`;
        let j = i;
        for (; j < viewers.length && viewers[j] != null; j++) {
            const y = (BAND_H - (viewers[j] / top) * (BAND_H - 2)).toFixed(2);
            d += `L${j},${y}L${j + 1},${y}`;
        }
        d += `L${j},${BAND_H}Z`;
        i = j;
    }
    return d;
}

function placeLine(p) {
    const gone = Object.fromEntries(p.not_given.map((x) => [x.what, WHY[x.why] || 'it did not say']));
    const seen = p.average == null ? `${p.name} does not say how many watch: ${gone.viewers || 'it did not say'}.`
        : `${p.name}: ${n(p.average)} watching on average, ${n(p.peak)} at most, about ${plural(p.minutes_watched.value, 'minute', 'minutes')} watched.`;
    const chat = !p.chat ? (gone.chat ? ` Its chat: ${gone.chat}.` : '')
        : ` ${plural(p.chat.lines, 'chat line', 'chat lines')} from ${plural(p.chat.people, 'person', 'people')}, ${n(p.chat.wrote_before)} of them wrote before${p.chat.paid ? `, ${plural(p.chat.paid, 'paid line', 'paid lines')}` : ''}.`;
    const part = p.not_given.find((x) => x.what === 'viewers_in_part');
    const some = part ? ` For ${plural(part.minutes, 'minute', 'minutes')} only some of its places said how many watch, so it had more than that.` : '';
    return seen + some + chat;
}

/** The picture of one stream, its lines and the same numbers as a table. */
function streamPicture(one, tz) {
    if (!one || !one.places.length) return kit.empty({ icon: 'chart', text: 'Nothing was counted for this stream. Each minute you are live is counted here.' });
    const start = Date.parse(one.start);
    const top = Math.max(1, ...one.places.flatMap((p) => p.viewers.filter((v) => v != null)));
    const at = clock(tz);
    const end = start + one.minutes * 60_000;
    const bands = one.places.map((p, i) => `<div class="ore-au-band"><span class="ore-au-name">${esc(p.name)}</span><span class="ore-au-plot">`
        + `<svg viewBox="0 0 ${one.minutes} ${BAND_H}" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="${area(p.viewers, top)}" style="fill:${tone(i)}"/></svg>`
        + `${p.average == null ? '<span class="ore-au-none">no number</span>' : ''}</span></div>`).join('');
    const step = Math.max(1, Math.ceil(one.minutes / 24));
    const rows = [];
    for (let b = 0; b < one.minutes; b += step) {
        const row = { t: at(start + b * 60_000) };
        one.places.forEach((p, i) => {
            const vs = p.viewers.slice(b, b + step).filter((v) => v != null);
            row[`p${i}`] = vs.length ? n(Math.round(vs.reduce((a, v) => a + v, 0) / vs.length)) : '—';
        });
        rows.push(row);
    }
    return `<figure class="ore-au-pic" aria-labelledby="au-pic-cap"><div class="ore-au-bands">${bands}</div>`
        + `<div class="ore-au-band" aria-hidden="true"><span></span><span class="ore-au-axis"><span>${esc(at(start))}</span><span>${esc(at(end))}</span></span></div>`
        + `<figcaption id="au-pic-cap" class="muted">Viewers each minute from ${esc(at(start))} to ${esc(at(end))}, every place on one scale (the highest is ${n(top)}). A blank is a minute without a number.</figcaption></figure>`
        + `<ul class="ore-au-lines">${one.places.map((p) => `<li>${esc(placeLine(p))}</li>`).join('')}</ul>`
        + `<details class="ore-au-more"><summary>The picture as a table</summary>${kit.table({ caption: step === 1 ? 'Viewers each minute' : `Viewers on average, every ${step} minutes`,
            columns: [{ key: 't', label: 'From', primary: true }, ...one.places.map((p, i) => ({ key: `p${i}`, label: p.name }))], rows })}</details>`;
}

/** "When people come": the week by hour, the busiest hours as a table, and one tip when it stands out. */
function week(days) {
    const cells = days.week.hours;
    const all = cells.flatMap((row, wd) => row.map((c, h) => (c ? { ...c, wd, h } : null))).filter(Boolean);
    if (!all.length) return kit.empty({ icon: 'clock', text: 'No stream was counted in the last 30 days yet.' });
    const top = Math.max(1, ...all.map((c) => c.average));
    const grid = cells.map((row, wd) => `<span class="ore-au-wd">${esc(days.week.weekdays[wd])}</span>${row.map((c) => `<span class="ore-au-cell${c ? ` is-on" style="--p:${Math.round(15 + (c.average / top) * 85)}%` : ''}"></span>`).join('')}`).join('');
    const minutes = all.reduce((a, c) => a + c.minutes, 0);
    const overall = Math.round(all.reduce((a, c) => a + c.average * c.minutes, 0) / minutes);
    const busiest = [...all].sort((a, b) => b.average - a.average || b.minutes - a.minutes).slice(0, 8);
    const best = busiest[0];
    // A tip only when an hour seen in two streams or more had half again as many viewers as the rest.
    const tip = best.streams >= 2 && overall >= 1 && best.average >= 1.5 * overall
        ? `<p class="ore-au-tip"><strong>Tip:</strong> People come most on ${DAY_NAMES[best.wd]} from ${hour(best.h)}: ${n(best.average)} watching on average, against ${n(overall)} at other times.</p>` : '';
    return `<div class="ore-au-week" aria-hidden="true"><span></span>${[0, 6, 12, 18].map((h) => `<span class="ore-au-h">${hour(h)}</span>`).join('')}${grid}</div>${tip}`
        + kit.table({ caption: 'The busiest hours', columns: [{ key: 'when', label: 'When', primary: true }, { key: 'avg', label: 'Watching on average' }, { key: 'streams', label: 'Streams' }],
            rows: busiest.map((c) => ({ when: `${DAY_NAMES[c.wd]} ${hour(c.h)} to ${hour((c.h + 1) % 24)}`, avg: n(c.average), streams: n(c.streams) })) });
}

function brought(days) {
    const b = days.brought;
    if (!b.given) return `<p>To compare titles and categories, 5 streams need to be counted here. ${b.missing === 1 ? 'One more to go.' : `${b.missing} more to go.`}</p>`;
    const table = (caption, list, key, none) => kit.table({ caption,
        columns: [{ key: 'name', label: caption.replace('By ', '').replace(/^./, (c) => c.toUpperCase()), primary: true }, { key: 'streams', label: 'Streams' }, { key: 'avg', label: 'Watching on average' }, { key: 'watched', label: 'Minutes watched (about)' }],
        rows: list.map((x) => ({ name: x[key] ?? none, streams: n(x.streams), avg: n(x.average), watched: n(x.minutes_watched && x.minutes_watched.value) })) });
    return table('By title', b.titles, 'title', 'No title kept') + table('By category', b.categories, 'category', 'No category set');
}

const STYLE = `<style>
.ore-au-pic{margin:0 0 12px}.ore-au-bands{display:grid;gap:6px}
.ore-au-band{display:grid;grid-template-columns:minmax(0,7rem) minmax(0,1fr);align-items:center;gap:8px}
.ore-au-name{font-weight:600;overflow-wrap:anywhere}.ore-au-plot{position:relative;min-width:0}
.ore-au-plot svg{width:100%;height:${BAND_H}px;display:block;border-bottom:1px solid var(--ore-line)}
.ore-au-none{position:absolute;inset:0;display:flex;align-items:center;padding-left:8px;color:var(--ore-muted);font-size:.85rem}
.ore-au-axis{display:flex;justify-content:space-between;color:var(--ore-muted);font-size:.85rem}
.ore-au-lines{padding-left:1.1rem;line-height:1.5}.ore-au-lines li{margin:4px 0}
.ore-au-more summary,.ore-au-streams a{display:flex;align-items:center;min-height:44px;cursor:pointer}
.ore-au-week{display:grid;grid-template-columns:2.4rem repeat(24,minmax(0,1fr));gap:2px;margin:8px 0 12px;font-size:.8rem;color:var(--ore-muted)}
.ore-au-h{grid-column:span 6}.ore-au-wd{align-self:center}
.ore-au-cell{height:20px;border-radius:3px;border:1px solid var(--ore-line)}.ore-au-cell.is-on{background:color-mix(in srgb,var(--ore-accent) var(--p),transparent)}
.ore-au-tip{border-left:3px solid var(--ore-accent);padding:4px 10px}
.ore-au-streams{list-style:none;padding:0;margin:0}.ore-au-streams a[aria-current]{font-weight:700}
</style>`;
// Asks for the browser's own time zone once (without script the page is in UTC and says so).
const TZ_SCRIPT = "(function(){try{var z=Intl.DateTimeFormat().resolvedOptions().timeZone;if(z&&z!=='UTC'){var u=new URL(location.href);u.searchParams.set('tz',z);location.replace(u.href);}}catch(e){}})();";

function audiencePage({ d, one, days, tz, askedTz }) {
    const when = day(tz);
    const link = (s) => `/streams/${encodeURIComponent(d.id)}/audience?session=${encodeURIComponent(s.session_id)}&tz=${encodeURIComponent(tz)}`;
    const others = days.sessions.length > 1 ? `<div class="card"><h2>Other streams of the last 30 days</h2><ul class="ore-au-streams">${days.sessions.slice(0, 15).map((s) => `<li><a href="${esc(link(s))}"${one && s.session_id === one.session_id ? ' aria-current="page"' : ''}>${esc(when(Date.parse(s.live_at)))}${s.title ? ` · ${esc(s.title)}` : ''} · ${esc(n(s.average))} on average</a></li>`).join('')}</ul></div>` : '';
    return `${STYLE}${kit.pageHead({ title: 'Who came from where', icon: 'chart', back: { href: `/streams/${d.id}`, label: d.title }, lede: `Where your viewers and chat came from. Times in ${tz}.` })}
<div class="card"><h2>${one && one.live_at ? `Your stream of ${esc(when(Date.parse(one.live_at)))}` : 'Your last stream'}</h2>${streamPicture(one, tz)}</div>
<div class="card"><h2>When people come</h2><p class="muted">The last ${n(days.days)} days, all places together.</p>${week(days)}</div>
<div class="card"><h2>What brought most</h2>${brought(days)}</div>${others}${askedTz === undefined ? `<script>${TZ_SCRIPT}</script>` : ''}`;
}

module.exports = { audiencePage, placeLine, area };
