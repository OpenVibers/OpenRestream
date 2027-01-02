'use strict';
/**
 * The stream page's Sources card (OPENRE_SOURCES, off by default; server/sources.js, workers/pull-sessions.js): the
 * addresses this stream can take its picture from when it does not come from OBS. Add one by its address, start and
 * stop it, let it run by itself "when nobody is live", and read what went wrong in plain words. Forms post back to
 * /streams/:id/sources… (server/ui/routes.js), through the same store rules as /api/v1/streams/:id/sources. The
 * address is shown as the store shows it: never a login, a query, or an RTMP stream name (its key).
 *
 *   sourcesCard({ d, list, open, form }) -> html   form(action, inner, opts) is the page's CSRF form
 */
const kit = require('openvibe-shared/kit');
const { esc } = require('./layout');

const KINDS = [
    ['rtsp', 'A camera (RTSP)', 'rtsp://user:password@camera.example.com/stream'],
    ['srt', 'SRT', 'srt://server.example.com:9000?streamid=…&passphrase=…'],
    ['rtmp', 'RTMP', 'rtmp://server.example.com/live/key'],
    ['hls', 'HLS', 'https://server.example.com/live/index.m3u8'],
    ['http_flv', 'HTTP-FLV', 'https://server.example.com/live/stream.flv'],
];
const kindName = (k) => (KINDS.find(([id]) => id === k) || [k, k])[1];

/** Its state in a word: pulling now, started (and trying again after an error), waiting for nobody to be live, off. */
function stateOf(s, open) {
    if (open && open.id === s.session_id && ['starting', 'live'].includes(open.state)) return ['live', 'Pulling now'];
    if (s.started) return s.error ? ['error', 'Trying again soon'] : ['pending', 'Starting'];
    if (s.auto === 'when_nobody_is_live') return ['', open ? 'Waits: you are live' : 'When nobody is live'];
    return ['', 'Off'];
}

function one(s, { d, open, form }) {
    const [cls, word] = stateOf(s, open);
    const at = `/streams/${d.id}/sources/${s.id}`;
    const what = { rtmp: 'Its key is', srt: 'Its passphrase and stream id are' }[s.kind] || 'Its login is';
    const secret = s.has_login ? `<p class="muted">${what} kept sealed and not shown again.</p>` : '';
    const auto = s.auto === 'when_nobody_is_live';
    const go = s.started ? form(`${at}/stop`, '<button type="submit" class="secondary">Stop</button>', { cls: 'inline' })
        : form(`${at}/start`, '<button type="submit">Start</button>', { cls: 'inline' });
    return `<div class="ore-source"><p><strong>${esc(s.name)}</strong> <span class="muted">${esc(kindName(s.kind))}</span> <span class="pill ${cls}">${esc(word)}</span></p>
<p class="mono">${esc(s.url)}</p>${secret}${s.error ? `<p class="ore-source-error" role="status">${esc(s.error)}</p>` : ''}
<div class="ore-source-actions">${go}${form(at, `<label class="ore-option"><input type="checkbox" name="auto" value="when_nobody_is_live"${auto ? ' checked' : ''}><span><strong>When nobody is live</strong><span class="muted">It runs by itself whenever you are not streaming.</span></span></label><button type="submit" class="secondary">Save</button>`, { cls: 'ore-source-auto' })}
${form(`${at}/delete`, '<button type="submit" class="danger">Remove</button>', { cls: 'inline', confirm: 'Remove this source?' })}</div></div>`;
}

function sourcesCard({ d, list, open, form }) {
    const options = KINDS.map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('');
    const examples = KINDS.map(([, name, eg]) => `<li>${esc(name)}: <span class="mono">${esc(eg)}</span></li>`).join('');
    return `<div class="card ore-sources"><h2 class="ovk-titled" id="sources">${kit.icon('video', { cls: 'ovk-heading-icon' })}Sources</h2>
<p class="muted">Your picture can also come from a camera or a server on the internet. You going live from OBS always comes first.</p>
${list.length ? list.map((s) => one(s, { d, open, form })).join('') : '<p class="muted">No source yet.</p>'}
<h3>Add a source</h3>${form(`/streams/${d.id}/sources`, `<div class="row"><div><label for="source-kind">Kind</label><select id="source-kind" name="kind">${options}</select></div>
<div><label for="source-name">Name</label><input type="text" id="source-name" name="name" maxlength="80" placeholder="Camera"></div></div>
<label for="source-url">Address</label><input type="text" id="source-url" name="url" maxlength="2048" required autocomplete="off" spellcheck="false" aria-describedby="source-url-hint">
<div id="source-url-hint" class="muted"><p>Only addresses on the public internet. A login, key or passphrase in the address is kept sealed and never shown again.</p><ul class="ore-source-eg">${examples}</ul></div>
<label class="ore-option"><input type="checkbox" name="auto" value="when_nobody_is_live"><span><strong>When nobody is live</strong><span class="muted">It runs by itself whenever you are not streaming.</span></span></label>
<button type="submit">Add</button>`)}</div>`;
}

module.exports = { sourcesCard, stateOf, KINDS };
