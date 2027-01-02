'use strict';
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const shell = require('openvibe-shared/shell');
const seo = require('openvibe-shared/seo');
const social = require('openvibe-shared/social');
const { TWIN_PATH_RE } = require('../agent-pages');
const { linkHeaderTags } = require('openvibe-shared/agent-layer');
/**
 * Page shell for openre.stream: server-rendered HTML that works without JavaScript, with the shared
 * OpenVibe Frame (theme loader, navbar and footer from openvibe.network, footer SSR from the
 * pinned openvibe-shared release) the way OpenVibe.Community renders it.
 *
 * The <head>'s SEO tags (title, description, canonical, robots, og:*, twitter:* and JSON-LD) come
 * from openvibe-shared/seo, so every OpenVibe site emits the same, consistently clipped fields. The
 * public, indexable pages share the site's card (openvibe-shared/social) and may carry JSON-LD; the
 * signed-in owner pages (/streams, /sessions, …) stay noindex and get neither an image nor JSON-LD.
 *
 * The head starts with Shared's first paint (shell.firstPaint(): theme-season.css, the display styles, theme-first.js),
 * so the first frame already has today's season or the person's own theme. Before (12-30, slow phone) every page
 * painted the fallback rgb(13,19,29) with no accent and changed to the season's colours 0.6 s later.
 */
const NETWORK_URL = 'https://openvibe.network';
const SITE = 'OpenRe.Stream';

function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const CSS = `
/* The reader's theme (theme-loader), with the old dark palette as the fallback: a fixed dark page around Shared's themed
   sections drew white text on white cards on light themes (2026-11-01). */
:root{--ore-bg:var(--bg-primary,#0d131d);--ore-panel:var(--bg-secondary,#141c2b);--ore-line:var(--border,#233049);--ore-text:var(--text-primary,#e6ecf5);--ore-muted:var(--text-secondary,#93a2bd);--ore-accent:var(--accent,#3b82f6);--ore-ok:var(--success-text,#22c55e);--ore-warn:var(--warning-text,#f59e0b);--ore-bad:var(--danger-text,#ef4444);--ore-field:var(--bg-input,#0a0f18)}
body{margin:0;background:var(--ore-bg);color:var(--ore-text);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main.ore{max-width:1040px;margin:0 auto;padding:16px 16px 0}
main.ore .sc-hero,main.ore .sc-sec,main.ore .sc-cta{padding-left:0;padding-right:0}
.ore h1{font-size:1.6rem;margin:.2em 0 .4em}.ore h2{font-size:1.15rem;margin:1.6em 0 .6em}.ore h3{font-size:1rem;margin:1em 0 .4em}
.ore a{color:color-mix(in srgb,var(--accent,#3b82f6) 60%,var(--text-primary,#e6ecf5))}.ore p.muted,.ore .muted{color:var(--ore-muted)}
.ore .card{background:var(--ore-panel);border:1px solid var(--ore-line);border-radius:10px;padding:14px 16px;margin:12px 0}
.ore-stats{margin:0;display:grid;gap:10px}.ore-stats div{border:1px solid var(--ore-line);border-radius:12px;padding:12px 16px;background:var(--bg-card,#131c2e)}
.ore-stats dt{font-size:1.25rem;font-weight:700}.ore-stats dd{margin:2px 0 0;color:var(--ore-muted);font-size:.92rem}
/* The hero (11-07): the signal flow, one stream in, every platform out, a switch each. */
.ore-hero{display:grid;grid-template-columns:minmax(0,1fr);gap:28px;align-items:center;padding:8px 0 8px}
@media (min-width:900px){.ore-hero{grid-template-columns:minmax(0,1fr) minmax(0,1.05fr);gap:40px;padding:8px 0 16px}}
.ore-eyebrow{margin:0 0 10px;font-size:.78rem;font-weight:800;letter-spacing:.09em;text-transform:uppercase;color:color-mix(in srgb,var(--accent,#3b82f6) 70%,var(--ore-text))}
.ore-hero-copy{min-width:0}.ore-hero h1{margin:0;font-size:clamp(2.1rem,6vw,3.6rem);line-height:1.02;letter-spacing:-.045em;text-wrap:balance}
.ore-accent{background:linear-gradient(100deg,#9146FF,#FF0033 45%,#53FC18 90%);-webkit-background-clip:text;background-clip:text;color:transparent}
.ore-lede{margin:16px 0 0;max-width:52ch;font-size:1.06rem;line-height:1.6;color:var(--ore-muted)}
.ore-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px}
.ore-btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 20px;border-radius:14px;border:1px solid var(--ore-line);color:var(--ore-text)!important;font-weight:750;text-decoration:none;transition:transform .15s,border-color .15s}
.ore-btn:hover{border-color:color-mix(in srgb,var(--accent,#3b82f6) 55%,var(--ore-line));transform:translateY(-1px)}
.ore-btn-primary{background:var(--accent-strong,#2563eb);border-color:transparent;color:var(--on-accent-strong,#fff)!important;box-shadow:0 12px 30px -14px var(--accent,#3b82f6)}
.ore-note{margin:14px 0 0;font-size:.86rem;color:var(--ore-muted)}
.ore-flow{position:relative;display:grid;grid-template-columns:minmax(0,104px) 22px minmax(0,118px) minmax(230px,1fr);align-items:center;gap:0;padding:22px;border:1px solid var(--ore-line);border-radius:24px;background:radial-gradient(120% 120% at 0% 50%,color-mix(in srgb,var(--accent,#3b82f6) 14%,transparent),transparent 60%),var(--ore-panel);counter-reset:ore-on}
.ore-src,.ore-hub{display:grid;justify-items:center;gap:3px;text-align:center;padding:12px 8px;border-radius:18px;background:var(--ore-bg);border:1px solid var(--ore-line);min-width:0}
.ore-src b,.ore-hub b{font-size:.84rem;letter-spacing:-.01em}.ore-src small,.ore-hub small{font-size:.75rem;color:var(--ore-muted);max-width:12ch}
.ore-src-dot{position:relative;width:12px;height:12px;border-radius:50%;background:#ef4444}
.ore-src-dot::after{content:"";position:absolute;inset:0;border-radius:50%;background:rgba(239,68,68,.6);pointer-events:none;animation:ore-rec 1.6s ease-out infinite}
@keyframes ore-rec{0%{transform:scale(1);opacity:1}70%,100%{transform:scale(2.65);opacity:0}}
.ore-trunk{position:relative;overflow:hidden;height:3px;border-radius:2px}
.ore-trunk::before{content:"";position:absolute;top:0;bottom:0;left:-44px;right:0;background:repeating-linear-gradient(90deg,var(--accent,#3b82f6) 0 10px,transparent 10px 22px);animation:ore-flow-44 1.22s linear infinite}
@keyframes ore-flow-44{to{transform:translateX(44px)}}
.ore-hub{position:relative;border-color:color-mix(in srgb,var(--accent,#3b82f6) 45%,var(--ore-line))}
.ore-hub-ring{width:30px;height:30px;border-radius:50%;border:3px solid var(--accent,#3b82f6);box-shadow:0 0 18px color-mix(in srgb,var(--accent,#3b82f6) 60%,transparent)}
/* The count is text, kept by the script (which marks the diagram data-count). Without script the server's starting
   words (.ore-v) leave layout and the accessibility tree, and the CSS counter draws and voices the number and its
   plural from the switches; ore-places reads the count as a word: 1 is "place", anything else "places". */
@counter-style ore-places-many{system:cyclic;symbols:"places";speak-as:words}
@counter-style ore-places{system:fixed 0;symbols:"places" "place";fallback:ore-places-many;speak-as:words}
.ore-flow:not([data-count]) .ore-v{display:none}
.ore-flow:not([data-count]) .ore-n::before{content:counter(ore-on)}
.ore-flow:not([data-count]) .ore-places::before{content:counter(ore-on,ore-places)}
.ore-total{margin:0;font-size:.78rem;font-weight:700;color:var(--ore-muted);text-align:center;max-width:14ch}
@media (min-width:641px){.ore-src{grid-column:1;grid-row:1/3}.ore-trunk{grid-column:2;grid-row:1/3}.ore-hub{grid-column:3;grid-row:1;align-self:end}.ore-total{grid-column:3;grid-row:2;align-self:start;justify-self:center;margin-top:8px}.ore-dests{grid-column:4;grid-row:1/3;padding-left:6px}}
.ore-n{color:var(--ore-text);font-weight:900}
.ore-dests{list-style:none;margin:0;padding:0 0 0 0;display:grid;gap:6px}
/* The fan (owner, 12-16: "coherent connecting shapes"): one line leaves OpenRe.Stream and a rail runs from the first platform
   row to the last, where each row's wire starts, so every platform is visibly joined to the hub. Wide: the hub's right side
   to a rail at the list's left edge. Phone: the hub's left side, round the corner and down the rows' left edge. The rail is
   placed by anchors (the hub and the first and last rows); a browser without them draws no fan, as before. It never moves,
   so it reads the same with reduced motion; it is the accent while any switch is on and as faint as an off wire when none are. */
.ore-flow{--ore-fan:color-mix(in srgb,var(--accent,#3b82f6) 80%,var(--ore-text))}
.ore-flow:not(:has(.ore-dest-in:checked)){--ore-fan:color-mix(in srgb,var(--ore-text) 14%,transparent)}
.ore-fan{display:none}
@supports (anchor-name:--ore-a){
.ore-hub{anchor-name:--ore-hub}.ore-dest:first-child{anchor-name:--ore-first}.ore-dest:last-child{anchor-name:--ore-last}
.ore-fan{display:block;position:absolute;pointer-events:none;box-sizing:border-box;top:anchor(--ore-first center);bottom:anchor(--ore-last center);left:anchor(--ore-hub right);right:anchor(--ore-first left);margin:-1.5px 0;border-right:3px solid var(--ore-fan)}
@media (min-width:641px){.ore-dests{padding-left:16px}.ore-hub::after{content:"";position:absolute;left:100%;top:50%;width:17px;height:3px;margin-top:-1.5px;background:var(--ore-fan);pointer-events:none}}
@media (max-width:640px){.ore-fan{top:anchor(--ore-hub center);left:anchor(--ore-first left);right:anchor(--ore-hub left);border-right:0;border-left:3px solid var(--ore-fan);border-top:3px solid var(--ore-fan);border-top-left-radius:14px}}
}
.ore .ore-dest label{margin:0;color:inherit;font-size:inherit;position:relative;display:grid;grid-template-columns:26px 26px minmax(0,1fr) auto;align-items:center;gap:10px;min-height:42px;padding:0 10px 0 0;border-radius:12px;cursor:pointer}
.ore-dest-in{position:absolute;opacity:0;pointer-events:none}
.ore-dest:has(.ore-dest-in:checked){counter-increment:ore-on}
.ore-wire{position:relative;overflow:hidden;height:3px;border-radius:2px;background:color-mix(in srgb,var(--ore-text) 14%,transparent)}
.ore-dest:has(.ore-dest-in:checked) .ore-wire::before{content:"";position:absolute;top:0;bottom:0;left:-36px;right:0;background:repeating-linear-gradient(90deg,var(--ore-mark) 0 8px,transparent 8px 18px);animation:ore-flow .9s linear infinite;animation-delay:calc(var(--i) * -.13s)}
.ore-dest:has(.ore-dest-in:checked) .ore-wire{background:none}
@keyframes ore-flow{to{transform:translateX(36px)}}
/* A mark is its brand colour mixed with the theme's text colour, by the share platforms.js gives it (--k dark, --kl light), so it reads at 3:1 on every theme,
   hovered or not. Switched off it takes the muted text colour (a grey at half opacity fell to 2:1 on Paper), and the thumb is the text colour on the
   faint track when off and the panel colour on the mark-coloured track when on (a white thumb was 1.2 to 2.9:1 on the lighter tracks).
   The moving dashes on a switched-on row's wire are the same mixed colour (Kick's raw green was 1.3:1 on Bright). */
.ore-dest,.ore-logos li{--ore-mark:color-mix(in srgb,var(--c) var(--k,100%),var(--ore-text))}
:root[data-theme-mode="light"] .ore-dest,:root[data-theme-mode="light"] .ore-logos li{--ore-mark:color-mix(in srgb,var(--c) var(--kl,100%),var(--ore-text))}
.ore-dest-mark{display:grid;place-items:center;width:26px;height:26px;color:var(--ore-mark)}
.ore-dest-mark svg{width:24px;height:24px}
.ore-dest-ov{font-size:.75rem;font-weight:900;color:var(--accent,#3b82f6)}
.ore-dest-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:700;font-size:.95rem;color:var(--ore-muted);transition:color .2s}
.ore-dest:has(.ore-dest-in:checked) .ore-dest-name{color:var(--ore-text)}
.ore-dest:not(:has(.ore-dest-in:checked)) .ore-dest-mark{color:var(--ore-muted)}
.ore-switch{position:relative;width:38px;height:22px;border-radius:999px;background:color-mix(in srgb,var(--ore-text) 18%,transparent);transition:background-color .2s}
.ore-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--ore-text);transition:transform .2s cubic-bezier(.2,1.4,.4,1)}
.ore-dest:has(.ore-dest-in:checked) .ore-switch{background:var(--ore-mark)}
.ore-dest-own:has(.ore-dest-in:checked) .ore-switch{background:var(--accent,#3b82f6)}
.ore-dest:has(.ore-dest-in:checked) .ore-switch::after{transform:translateX(16px);background:var(--ore-panel)}
.ore .ore-dest:has(.ore-dest-in:focus-visible) label{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
.ore .ore-dest label:hover{background:color-mix(in srgb,var(--ore-text) 5%,transparent)}
/* A phone: top to bottom (stream, then OpenRestream, then the switches), the wires short and to the left. */
@media (max-width:640px){.ore-flow{grid-template-columns:1fr;justify-items:stretch;padding:16px;gap:0}.ore-src,.ore-hub{justify-self:center;grid-auto-flow:row}.ore-total{order:3;grid-column:1;grid-row:auto;justify-self:center;margin:10px 0 0}.ore-dests{order:4}.ore .ore-flow .ore-dest label{grid-template-columns:18px 26px minmax(0,1fr) auto;min-height:46px}.ore-trunk{justify-self:center;width:3px;height:22px}.ore-trunk::before{left:0;right:0;top:-32px;bottom:0;background:repeating-linear-gradient(180deg,var(--accent,#3b82f6) 0 8px,transparent 8px 16px);animation:ore-flow-v 1s linear infinite}.ore-dests{margin-top:12px}.ore-dest label{grid-template-columns:18px 26px minmax(0,1fr) auto;min-height:46px}}
@keyframes ore-flow-v{to{transform:translateY(32px)}}
.ore-logos{display:none;list-style:none;margin:14px 0 0;padding:0;gap:14px;align-items:center}.ore-logos li{display:grid;place-items:center;width:28px;height:28px;color:var(--ore-mark)}.ore-logos svg{width:26px;height:26px}.ore-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@media (max-width:640px){.ore-logos{display:flex}.ore-logos li:nth-child(3){width:44px}.ore-logos li:nth-child(3) svg{width:44px}}
/* The front page's picture of the Sessions page: the phone drawing at a phone's width, framed like the cards. */
.ore-shot figure{margin:0}.ore-shot picture{display:block}
.ore-shot img{display:block;box-sizing:border-box;width:100%;height:auto;border:1px solid var(--ore-line);border-radius:16px;background:var(--ore-panel)}
.ore-shot figcaption{margin:10px 0 0;font-size:.92rem;color:var(--ore-muted)}
@media (max-width:640px){.ore-shot picture{max-width:300px;margin:0 auto}.ore-shot figcaption{text-align:center}}
.ore-stats-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr));margin:18px 0 6px}
@media (prefers-reduced-motion:reduce){.ore-src-dot::after,.ore-trunk::before,.ore-dest .ore-wire::before{animation:none!important}}
.ore-tier-grid{margin:14px 0 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:1px;border:1px solid var(--ore-line);border-radius:14px;overflow:hidden;background:var(--ore-line)}
.ore-tier-grid div{padding:12px 16px;background:var(--bg-card,#131c2e)}.ore-tier-grid dt{font-size:.75rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--ore-muted)}
.ore-tier-grid dd{margin:4px 0 0;font-size:.95rem;line-height:1.45}
.ore-faq details{border-bottom:1px solid var(--ore-line);padding:.75rem 0}.ore-faq details:first-of-type{border-top:1px solid var(--ore-line)}
.ore-faq summary{cursor:pointer;font-weight:600;list-style-position:inside}.ore-faq summary:hover{color:color-mix(in srgb,var(--accent,#3b82f6) 60%,var(--text-primary,#e6ecf5))}main.ore .ore-faq details p{margin:.5rem 0 0;color:var(--ore-text, var(--text-primary, #e6ecf5));max-width:46rem}
.ore table{width:100%;border-collapse:collapse;font-size:.92rem}.ore th,.ore td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--ore-line);vertical-align:top}
.ore code,.ore .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.88rem;word-break:break-all}
.ore .secret{display:block;background:var(--ore-field);border:1px dashed var(--ore-warn);padding:10px;border-radius:8px;user-select:all}
.ore form.inline{display:inline}.ore label{display:block;margin:.4em 0 .15em;color:var(--ore-muted);font-size:.88rem}
.ore input[type=text],.ore input[type=password],.ore input[type=number],.ore select,.ore textarea{width:100%;box-sizing:border-box;background:var(--ore-field);color:var(--ore-text);border:1px solid var(--ore-line);border-radius:6px;padding:7px 9px}
.ore .row{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.ore input[type=color]{display:block;width:100%;min-height:44px;box-sizing:border-box;padding:3px;background:var(--ore-field);border:1px solid var(--ore-line);border-radius:6px;cursor:pointer}
.ore .ore-hold-card{margin:.7em 0 .3em;padding:22px 12px;border:1px solid var(--ore-line);border-radius:8px;text-align:center;font-weight:600;font-size:1.1rem}
:where(.ore) button{background:var(--accent-strong,#3472d8);color:var(--on-accent-strong,#fff);border:0;border-radius:6px;padding:7px 12px;cursor:pointer;font-weight:600;margin:6px 6px 0 0}
:where(.ore) button.secondary{background:var(--bg-tertiary,#334155);color:var(--ore-text)}:where(.ore) button.danger{background:#dc2626;color:#fff}
.ore .pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:.8rem;font-weight:600;background:var(--bg-tertiary,#334155)}
.ore .pill.live,.ore .pill.ok{background:#22c55e;color:#04110a}.ore .pill.starting,.ore .pill.ending,.ore .pill.pending,.ore .pill.error,.ore .pill.draining{background:#f59e0b;color:#1a1000}
.ore .pill.failed,.ore .pill.lost{background:#b91c1c;color:#fff}
.ore .ore-chat-one{border-top:1px solid var(--ore-line);padding-top:10px;margin-top:10px}.ore .ore-chat-one p{overflow-wrap:anywhere}.ore .ore-chat button{min-height:44px}
.ore .ore-source{border-top:1px solid var(--ore-line);padding-top:10px;margin-top:10px}.ore .ore-source p{overflow-wrap:anywhere}.ore .ore-source-error{border-left:3px solid var(--ore-warn);padding-left:8px}
.ore .ore-source-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.ore .ore-source-auto{display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1 1 260px}.ore .ore-source-auto .ore-option{flex:1 1 200px}
.ore .ore-sources .ore-option{margin:.6em 0}.ore .ore-source-auto .ore-option{margin:0}.ore .ore-source-eg{margin:.3em 0 .6em;padding-left:1.2em}.ore .ore-source-eg li{overflow-wrap:anywhere}
.ore .flash{border-left:4px solid var(--ore-accent);padding:8px 12px;background:var(--ore-panel);margin:12px 0}.ore .flash.bad{border-color:var(--ore-bad)}
.ore .ore-choice{border:0;padding:0;margin:.4em 0 .7em}.ore .ore-choice legend{color:var(--ore-muted);font-size:.88rem;padding:0;margin-bottom:.35em}
.ore .ore-options{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr))}
.ore .ore-option{display:flex;gap:10px;align-items:flex-start;margin:0;padding:10px 12px;border:1px solid var(--ore-line);border-radius:8px;background:var(--ore-field);color:var(--ore-text);font-size:.95rem;cursor:pointer}
.ore .ore-option:has(input:checked){border-color:var(--ore-accent);box-shadow:inset 0 0 0 1px var(--ore-accent)}.ore .ore-option:has(input:focus-visible){outline:2px solid var(--ore-accent);outline-offset:2px}
.ore .ore-option input{margin:.3em 0 0;accent-color:var(--ore-accent);flex:none}.ore .ore-option strong{display:block}.ore .ore-option .muted{display:block;font-size:.86rem;margin-top:2px}
.ore .ore-tiles{grid-template-columns:repeat(auto-fit,minmax(min(100%,140px),1fr))}.ore .ore-tiles .ore-option{align-items:center;min-height:44px}.ore .ore-tiles .ore-option input{margin:0}.ore .ore-tiles .ore-platform{background:none;padding:0;white-space:normal}
.ore .ore-picker input[type=search]{width:100%;min-height:44px;box-sizing:border-box}.ore .ore-option[hidden]{display:none}
.ore .ore-group{border:1px solid var(--ore-line);border-radius:8px;margin:8px 0;padding:0 10px}.ore .ore-group>summary{min-height:44px;display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:600}
.ore .ore-group>summary:focus-visible{outline:2px solid var(--ore-accent);outline-offset:2px}.ore .ore-group .ore-options{padding-bottom:10px}
.ore :is(.ore-option,.ore-place-list,.ore-place-mark) .ore-platform{--ore-mark:color-mix(in srgb,var(--c,var(--ore-accent)) var(--k,60%),var(--ore-text))}:root[data-theme-mode="light"] .ore :is(.ore-option,.ore-place-list,.ore-place-mark) .ore-platform{--ore-mark:color-mix(in srgb,var(--c,var(--ore-accent)) var(--kl,60%),var(--ore-text))}
.ore :is(.ore-option,.ore-place-list,.ore-place-mark) .ore-platform svg{color:var(--ore-mark)}
.ore .ore-place-list{list-style:none;margin:8px 0 16px;padding:0;display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(min(100%,190px),1fr))}.ore .ore-place-list li[hidden],.ore #ore-where [data-group][hidden]{display:none}
.ore .ore-place-list a{display:flex;align-items:center;min-height:44px;box-sizing:border-box;padding:6px 10px;border:1px solid var(--ore-line);border-radius:8px;background:var(--ore-panel);color:var(--ore-text);text-decoration:none}
.ore .ore-place-list a:hover,.ore .ore-place-list a:focus-visible{border-color:var(--ore-accent);outline:2px solid var(--ore-accent);outline-offset:1px}.ore :is(.ore-place-list,.ore-place-mark) .ore-platform{background:none;padding:0;white-space:normal;font-size:1rem}
.ore .ovk-find input{min-height:44px}.ore .ore-place-mark .ore-platform svg{width:32px;height:32px}.ore .ore-steps{padding-left:1.4em;max-width:46rem}.ore .ore-steps li{margin:.5em 0}
.ore .ore-facts{display:grid;gap:0;margin:0;max-width:46rem}.ore .ore-facts>div{display:grid;grid-template-columns:minmax(0,12rem) minmax(0,1fr);gap:12px;padding:8px 0;border-bottom:1px solid var(--ore-line)}.ore .ore-facts dt{color:var(--ore-muted)}.ore .ore-facts dd{margin:0;overflow-wrap:anywhere}
@media(pointer:coarse){.ore .ore-facts a,.ore .ore-steps a{display:inline-flex;align-items:center;min-height:44px}}
@media(max-width:600px){.ore .ore-facts>div{grid-template-columns:1fr;gap:2px}}.ore-letter text{fill:var(--ore-mark,currentColor);font-family:system-ui,sans-serif}.ore #dest-near select{min-height:44px}
.ore .nf-links{list-style:none;margin:22px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:10px}
.ore .nf-links a{display:inline-block;padding:9px 16px;border-radius:999px;border:1px solid var(--ore-line);background:var(--ore-panel);color:var(--ore-text);text-decoration:none;font-weight:600}
.ore .nf-links a:hover,.ore .nf-links a:focus-visible{border-color:var(--ore-accent);outline:0}
.ore form:has(input[name=record_to][value=videos]:checked) .ore-live-only{display:none}
.ore .ore-crop-frame{position:relative;aspect-ratio:16/9;max-width:360px;margin:6px 0 0;border:1px solid var(--ore-line);border-radius:8px;background:var(--ore-field);overflow:hidden}
.ore .ore-crop-frame span{--w:31.64%;position:absolute;top:0;bottom:0;width:var(--w);left:calc((100% - var(--w)) * var(--x,50) / 100);box-sizing:border-box;border:2px solid var(--ore-accent);border-radius:6px;background:color-mix(in srgb,var(--ore-accent) 20%,transparent)}
.ore .ore-shape:has(input[value=square]:checked) .ore-crop-frame span{--w:56.25%}.ore .ore-shape:has(input[value=as_is]:checked) .ore-crop{display:none}
.ore .ore-shape:has(input[value=as_is]:checked) .ore-fit,.ore .ore-shape:has(input[value=blurred_sides]:checked) .ore-crop{display:none}.ore .ore-shape-hint{margin:6px 0}
.ore .ore-crop input[type=range]{display:block;width:100%;max-width:360px;min-height:44px;margin:0;accent-color:var(--ore-accent)}
.ore .ore-frame-label{margin:8px 0 4px;font-weight:600}.ore .ore-frame-pair{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start;max-width:100%}
.ore .ore-frame-still{position:relative;flex:1 1 200px;max-width:360px;min-width:0;min-height:44px;border:1px solid var(--ore-line);border-radius:8px;background:var(--ore-field);overflow:hidden;touch-action:none;user-select:none;cursor:grab}
.ore .ore-frame-still:not(:has(img)){aspect-ratio:16/9;display:grid;place-items:center;padding:0 12px;text-align:center}.ore .ore-frame-still img{display:block;width:100%;height:auto;pointer-events:none}
.ore .ore-frame-box{position:absolute;left:calc((1 - var(--fw,.3164)) * var(--x,50) * 1%);top:calc((1 - var(--fh,1)) * var(--y,50) * 1%);width:calc(var(--fw,.3164) * 100%);height:calc(var(--fh,1) * 100%);box-sizing:border-box;border:2px solid var(--ore-accent);border-radius:6px;background:color-mix(in srgb,var(--ore-accent) 18%,transparent)}
.ore .ore-frame-box:focus-visible{outline:3px solid var(--ore-text);outline-offset:2px}
.ore .ore-frame-result{flex:0 0 auto;width:96px;aspect-ratio:9/16;border:1px solid var(--ore-line);border-radius:8px;background:var(--ore-field);overflow:hidden}.ore .ore-shape:has(input[value=square]:checked) .ore-frame-result{width:140px;aspect-ratio:1}
.ore .ore-frame-result img{display:block;width:100%;height:100%;object-fit:cover;object-position:calc(var(--x,50) * 1%) calc(var(--y,50) * 1%)}
.ore .ore-shape:has(input[value=as_is]:checked) .ore-shape-cost{display:none}.ore .ore-shape-cost{margin:8px 0 0}
.ore .ovk-page-head h1{margin:0}.ore .ovk-page-lede{margin-left:56px}.ore .ovk-page-head a,.ore .ovk-btn,.ore .ovk-icon-btn{color:inherit;text-decoration:none}
.ore .ovk-btn--primary{color:var(--on-accent-strong,#fff)}
.ore-session-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:16px}
.ore-session-card{padding:20px;background:var(--ore-panel);border:1px solid var(--ore-line);border-radius:20px;min-width:0}
.ore-session-card h2{margin:14px 0 4px;font-size:1.2rem}.ore-session-card h2 a{color:var(--ore-text);text-decoration:none}
.ore-session-top{display:flex;justify-content:space-between;align-items:center}
.ore-session-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:12px;margin:18px 0}
.ore-session-metrics dt{font-size:.8rem;color:var(--ore-muted)}.ore-session-metrics dd{margin:4px 0 0;font-weight:650;overflow-wrap:anywhere}
.ore-session-destinations{display:flex;gap:8px;overflow:auto;position:relative;padding-bottom:8px}
.ore-platform{display:inline-flex;align-items:center;gap:7px;white-space:nowrap;border-radius:999px;background:var(--bg-secondary);padding:6px 10px;font-size:.85rem}
.ore-platform svg{width:20px;height:20px;flex:none}
#ov-footer .ovf-col a { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
:root[data-theme-mode="light"] .ore-platform svg path[fill="#fff"],
:root[data-theme-mode="light"] .ore-platform svg path[fill="#ffffff"],
:root[data-theme-mode="light"] .ore-platform svg path[fill="white"],
:root[data-theme-mode="light"] .ore-platform svg text[fill="currentColor"] { fill: #111 !important; }
.ore-session-actions{display:flex;justify-content:flex-end;margin-top:12px}
.ore-scope{display:flex;width:fit-content;gap:4px;padding:4px;border-radius:999px;background:var(--bg-secondary);border:1px solid var(--ore-line);margin-bottom:20px}
.ore-scope a{display:flex;align-items:center;justify-content:center;min-height:44px;min-width:90px;border-radius:999px;color:var(--ore-muted);text-decoration:none}
.ore-scope a[aria-current]{background:color-mix(in srgb,var(--ore-accent) 22%,var(--ore-panel));color:var(--ore-text);font-weight:700;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ore-accent) 45%,transparent)}
.ore-scope a:not([aria-current]):hover{color:var(--ore-text)}
.ore-how{text-align:center}.ore-how a{display:inline-flex;align-items:center;min-height:44px}
.ore :where(button,input,select){min-height:44px}.ore input[type=checkbox],.ore input[type=radio]{min-height:auto}
.ore table{display:block;overflow-x:auto;position:relative}.ore .ovk-sheet{color:var(--ore-text)}
@media(min-width:1000px){main.ore{padding-top:20px}}
@media(max-width:760px){main.ore{padding-top:16px}.ore-session-card{padding:16px}.ore .ovk-heading-icon{flex-shrink:0}}

/* Touch targets on phones (fleet audit, 2026-10-29): touch pointers only. */
@media (pointer: coarse) {
  .ore-faq summary { min-height: 44px; }
}

`;

const DESCRIPTION = 'OpenRe.Stream: go live once from OBS and restream to Twitch, YouTube, Kick and any RTMP or SRT server at once, with OpenVibe Live on by default.';

/**
 * A public page's JSON-LD with the site named by this site: a page that names no WebSite gets OpenRe.Stream's. Left to
 * openvibe-shared/seo, a page with none was given one named from the network directory ("OpenVibe.Restream"), a name
 * no page here shows, beside the front page's "OpenRe.Stream" for the same #site (the browser check's jsonld, /updates).
 */
function withSite(jsonLd, config) {
    const ld = [].concat(jsonLd || []).filter(Boolean);
    const nodes = ld.flatMap((x) => (Array.isArray(x['@graph']) ? x['@graph'] : [x]));
    if (nodes.some((x) => [].concat(x['@type'] || []).includes('WebSite'))) return ld;
    return [seo.jsonLd.website({ name: SITE, url: `${config.baseUrl}/`, description: DESCRIPTION }), ...ld];
}

function renderPage({ title, body, user, canonicalPath = '/', robots = 'noindex,nofollow', config, description = DESCRIPTION, styles = [], jsonLd = null, image = null, imageAlt = '', imageSize = null }) {
    // A title that already names the site is not suffixed again ("What shipped on OpenRestream · OpenRestream").
    const pageTitle = title ? (title.includes(SITE) ? title : `${title} · ${SITE}`) : `${SITE} — go live once, stream everywhere`;
    const canonical = config.baseUrl + canonicalPath;
    // Indexable (public) pages are the only ones a crawler shares: they carry the site's card (or the page's own
    // picture, which the front page has) and, where the route supplies one, JSON-LD. The signed-in owner pages stay
    // noindex with neither.
    const indexable = /^\s*index/i.test(String(robots));
    const seoHead = seo.headTags({
        title: pageTitle,
        description,
        canonical,
        siteName: SITE,
        robots,
        image: indexable ? (image || social.url('openre')) : null,
        imageAlt: indexable && image ? imageAlt : '',
        jsonLd: indexable ? withSite(jsonLd, config) : null,
    }) + (indexable && image ? [
        // What the shared head leaves out for a page's own picture: its size (a first share draws it without waiting
        // for the file) and its words for X, which does not read og:image:alt.
        imageSize ? `<meta property="og:image:width" content="${esc(imageSize.width)}">\n<meta property="og:image:height" content="${esc(imageSize.height)}">` : '',
        imageAlt ? `<meta name="twitter:image:alt" content="${esc(imageAlt)}">` : '',
    ].filter(Boolean).map((tag) => `\n${tag}`).join('') : '');
    // A public page names its Markdown twin (openvibe-shared/agent-layer); a signed-in owner page has none.
    const twinHead = TWIN_PATH_RE.test(canonicalPath.split('?')[0]) ? linkHeaderTags(canonical, '/llms.txt').head : '';
    const nav = {
        service: 'openre',
        apiBase: NETWORK_URL,
        // The two places, with icons (the owner, 2026-10-28: navbars that say what matters at a glance).
        links: [
            { label: 'Home', href: '/', icon: 'fa-house' },
            { label: 'Streams', href: '/streams', icon: 'fa-tower-broadcast' },
            { label: 'Sessions', href: '/sessions', icon: 'fa-clock-rotate-left' },
            // Its word in the phone app bar (12-13, Codex's note #724: "Destinati…" at 390 px); the name stays Destinations.
            { label: 'Destinations', short: 'Destinations', href: '/destinations', icon: 'fa-satellite-dish' },
            { label: 'Go live', href: '/go-live', icon: 'fa-circle-play' },
            { label: 'You', href: '/settings', icon: 'fa-user' },
        ],
        appBar: [
            { label: 'Home', href: '/', icon: 'fa-house' },
            { label: 'Streams', href: '/streams', icon: 'fa-tower-broadcast' },
            { label: 'Go live', href: '/go-live', icon: 'fa-circle-play' },
            { label: 'Destinations', short: 'Destinations', href: '/destinations', icon: 'fa-satellite-dish' },
            { label: 'You', href: '/settings', icon: 'fa-user' },
        ],
        sessionUrl: '/auth/me',
        silentLogin: '/auth/login?silent=1&next={url}',
        loginUrl: `/auth/login?next=${encodeURIComponent(canonicalPath)}`,
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,   // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    const foot = { service: 'openre', variant: 'compact', mount: '#ov-footer', brandName: SITE, legalBase: config.liveUrl, updates: '/updates',
        links: [{ heading: SITE, items: [{ name: 'Streams', url: '/streams' }, { name: 'Everywhere you can stream', url: '/platforms' }, { name: 'Source code', url: 'https://github.com/OpenVibers/OpenRestream' }] }] };
    let footerSsr = '';
    try { footerSsr = require('openvibe-shared/footer').ssr({ service: 'openre', variant: 'compact', brandName: SITE, updates: '/updates' }); } catch { footerSsr = '<footer id="ov-footer"></footer>'; }
    let icon = '';
    try { icon = require('openvibe-shared/app-icon').headTags({ site: 'network' }); } catch { icon = ''; }
    // A crawlable icon (search engines cannot use the data: favicon) and the installable app's manifest: the shared set.
    try {
        icon += `\n<link rel="apple-touch-icon" href="${require('openvibe-shared/app-icons').url('openre', 192)}">\n<link rel="manifest" href="${ovServe.manifestUrl('openre')}">`;
    } catch { /* the inline favicon is enough to render */ }
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${shell.firstPaint()}
${seoHead}
${twinHead}
${icon}
<script src="${ovServe.url('theme-loader.js')}" defer></script>
<style>${CSS}</style>
<!-- The shared showcase stylesheet on every page, not only the home: inner pages use its buttons (sc-btn), and without it a sign-in button drew as a bare link (phone sweep, 2026-11-01). It is scoped to its own sc- classes. -->
${[...new Set(['showcase.css', 'kit.css', 'kit-data.css', ...styles])].map((name) => `<link rel="stylesheet" href="${esc(ovServe.url(name))}">`).join('\n')}
<script src="${ovServe.url('navbar.js')}" defer></script>
<script src="${ovServe.url('kit-web.js')}" defer></script>
<script src="${ovServe.url('footer.js')}" defer></script>
</head>
<body>
${frame.serverNav({ name: SITE, service: 'openre', home: '/', links: nav.links })}
<main id="main" class="ore">
${body}
</main>
${footerSsr}
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer: foot }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeNavbar) OpenVibeNavbar.init(window.__OV_PAGE.navbar); } catch (e) { /* the Frame is optional */ }
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* */ }
});
</script>
</body>
</html>`;
}

module.exports = { renderPage, esc };
