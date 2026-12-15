// The admin panel page: one HTML document with its style and script inline (both carry the CSP nonce). No outside
// scripts, fonts or images. The script builds every element with textContent, never innerHTML, so player names and
// log lines can't inject markup.
import { COLORS, FIVEM } from '../core/motd.mjs';

const STYLE = `
:root{--bg:#0f1114;--panel:#161a1f;--line:#262b33;--text:#e7e9ec;--muted:#98a0aa;--accent:#3fb68b;--accent-ink:#06130e;--danger:#e5484d;--warn:#e2a336;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color-scheme:dark}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;align-items:center;gap:16px;padding:10px 20px;border-bottom:1px solid var(--line)}
header h1{font-size:16px;margin:0;font-weight:600}
header .who{margin-left:auto;color:var(--muted)}
.layout{display:flex;min-height:calc(100vh - 49px)}
nav{width:190px;border-right:1px solid var(--line);padding:12px 8px;flex-shrink:0}
nav button{display:block;width:100%;text-align:left;background:none;border:0;color:var(--muted);padding:8px 12px;border-radius:6px;font:inherit;cursor:pointer}
nav button:hover{color:var(--text)}
nav button[aria-current=page]{background:var(--panel);color:var(--text)}
main{flex:1;padding:20px 28px;min-width:0}
h2{font-size:18px;margin:0 0 16px;font-weight:600}
h3{font-size:14px;margin:24px 0 8px;font-weight:600}
.muted{color:var(--muted)}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:0;border-top:1px solid var(--line);border-left:1px solid var(--line);margin-bottom:24px}
.stats div{padding:12px 14px;border-right:1px solid var(--line);border-bottom:1px solid var(--line)}
.stats b{display:block;font-size:20px;font-weight:600}
.stats span{color:var(--muted);font-size:12px}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:12px}
tr.open td{background:var(--panel)}
input,select,textarea{background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:7px 9px;font:inherit}
input:focus,select:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:-1px}
textarea{width:100%;min-height:80px;resize:vertical}
button.btn{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:7px 12px;font:inherit;cursor:pointer}
button.btn:hover{border-color:var(--muted)}
button.primary{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);font-weight:600}
button.danger{color:var(--danger)}
button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
.field{display:grid;gap:4px;margin-bottom:14px;max-width:640px}
.field label{color:var(--muted);font-size:12px}
.tag{font-size:12px;color:var(--muted);margin-right:6px}
.tag.staff{color:var(--accent)}
.state-error{color:var(--danger)}
.state-started{color:var(--accent)}
.log{background:#0a0c0e;border:1px solid var(--line);border-radius:6px;padding:10px;height:60vh;overflow:auto;font:12px/1.5 var(--mono);white-space:pre-wrap;word-break:break-word}
.log .t{color:var(--muted)}
.notice{padding:8px 12px;border-radius:6px;margin:8px 0;background:var(--panel);border:1px solid var(--line)}
.notice.err{border-color:var(--danger);color:#ffb4b6}
.motd{background:#0a0c0e;border:1px solid var(--line);border-radius:6px;padding:10px;min-height:44px}
.auth{max-width:360px;margin:12vh auto;padding:0 16px}
.auth h1{font-size:20px}
.tabs{display:flex;gap:4px;margin-bottom:12px;flex-wrap:wrap}
.tabs button{background:none;border:1px solid transparent;color:var(--muted);padding:6px 10px;border-radius:6px;font:inherit;cursor:pointer}
.tabs button[aria-selected=true]{border-color:var(--line);color:var(--text);background:var(--panel)}
code,.mono{font-family:var(--mono);font-size:12px}
@media (max-width:720px){.layout{display:block}nav{width:auto;border-right:0;border-bottom:1px solid var(--line);display:flex;overflow-x:auto;padding:6px}nav button{width:auto;white-space:nowrap}main{padding:16px}th:nth-child(n+5),td:nth-child(n+5){display:none}}
`;

const SCRIPT = `
const COLORS = ${JSON.stringify(COLORS)}, FIVEM = ${JSON.stringify(FIVEM)};
const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
let session = null, current = 'overview', timer = null;
async function api(path, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': session?.csrf || '' }, body: JSON.stringify(body) };
  const r = await fetch(path, { credentials: 'same-origin', ...opts });
  let j = {};
  try { j = await r.json(); } catch {}
  if (r.status === 401 && path !== '/api/session' && path !== '/api/login' && path !== '/api/setup') { session = null; boot(); }
  if (!r.ok) throw Object.assign(new Error(j.error || ('Request failed (' + r.status + ')')), { status: r.status, body: j });
  return j;
}
const RANK = { mod: 1, admin: 2, owner: 3 };
const can = (role) => session && RANK[session.role] >= RANK[role];
const fmtBytes = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MiB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B';
const fmtDur = (s) => { s = Math.max(0, Math.floor(s)); const d = Math.floor(s / 86400), hh = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? d + 'd ' + hh + 'h' : hh ? hh + 'h ' + m + 'm' : m + 'm ' + (s % 60) + 's'; };
const fmtTime = (unix) => unix ? new Date(unix * 1000).toLocaleString() : '';
function flash(msg, err) { const n = h('div', { class: 'notice' + (err ? ' err' : ''), role: err ? 'alert' : 'status' }, msg); $('#flash').replaceChildren(n); setTimeout(() => n.remove(), 6000); }
async function act(fn, ok) { try { const r = await fn(); if (ok) flash(ok); return r; } catch (e) { flash(e.message, true); } }

function motdNodes(s) {
  const out = [], plain = () => ({ color: null, b: false, i: false, u: false, st: false });
  let style = plain(), text = '';
  const flush = () => { if (!text) return; const lines = text.split('\\n'); lines.forEach((l, k) => { if (k) out.push(h('br')); const sp = h('span', null, l); if (style.color) sp.style.color = style.color; if (style.b) sp.style.fontWeight = '700'; if (style.i) sp.style.fontStyle = 'italic'; sp.style.textDecoration = [style.u && 'underline', style.st && 'line-through'].filter(Boolean).join(' ') || 'none'; out.push(sp); }); text = ''; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], code = (s[i + 1] || '').toLowerCase();
    if ((ch === '&' || ch === '\\u00a7') && /^[0-9a-flmnor]$/.test(code)) { flush(); if (code === 'r') style = plain(); else if (code === 'l') style.b = true; else if (code === 'o') style.i = true; else if (code === 'n') style.u = true; else if (code === 'm') style.st = true; else style = { ...plain(), color: COLORS[code] }; i++; continue; }
    if (ch === '^' && /^[0-9*]$/.test(code)) { flush(); if (code === '*') style = plain(); else style = { ...style, color: COLORS[FIVEM[code]] }; i++; continue; }
    text += ch;
  }
  flush();
  return out;
}

// ---- sign in / first run ----
function authPage(setup) {
  stopTimer();
  const err = h('div', { role: 'alert' });
  const user = h('input', { id: 'u', autocomplete: 'username', required: true }), pass = h('input', { id: 'p', type: 'password', autocomplete: setup ? 'new-password' : 'current-password', required: true });
  const token = h('input', { id: 't', autocomplete: 'off', required: true });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.replaceChildren();
    try { session = await api(setup ? '/api/setup' : '/api/login', setup ? { token: token.value.trim(), username: user.value.trim(), password: pass.value } : { username: user.value.trim(), password: pass.value }); boot(); }
    catch (x) { err.replaceChildren(h('div', { class: 'notice err' }, x.message)); }
  } },
    setup ? [h('p', { class: 'muted' }, 'Create the owner account. The setup token is printed in the server console when the server starts.'), h('div', { class: 'field' }, h('label', { for: 't' }, 'Setup token'), token)] : null,
    h('div', { class: 'field' }, h('label', { for: 'u' }, 'Username'), user),
    h('div', { class: 'field' }, h('label', { for: 'p' }, 'Password' + (setup ? ' (at least 10 characters)' : '')), pass),
    err, h('button', { class: 'btn primary', type: 'submit' }, setup ? 'Create owner account' : 'Sign in'));
  document.body.replaceChildren(h('div', { class: 'auth' }, h('h1', null, setup ? 'Set up the admin panel' : 'Server admin'), form));
  (setup ? token : user).focus();
}

// ---- the app ----
const PAGES = [['overview', 'Overview', 'mod'], ['console', 'Console', 'admin'], ['players', 'Players', 'mod'], ['moderation', 'Moderation', 'mod'], ['audit', 'Audit log', 'mod'], ['resources', 'Resources', 'mod'], ['mods', 'Mods', 'mod'], ['settings', 'Settings', 'admin'], ['accounts', 'Accounts', 'owner']];
function shell() {
  const nav = h('nav', { 'aria-label': 'Sections' }, PAGES.filter(([, , r]) => can(r)).map(([id, label]) => h('button', { 'data-page': id, onclick: () => show(id) }, label)));
  document.body.replaceChildren(
    h('header', null, h('h1', { id: 'title' }, 'Server admin'), h('span', { class: 'who' }, session.user + ' (' + session.role + ')'), h('button', { class: 'btn', onclick: async () => { await act(() => api('/api/logout', {})); session = null; boot(); } }, 'Sign out')),
    h('div', { class: 'layout' }, nav, h('main', null, h('div', { id: 'flash' }), h('div', { id: 'page' }))));
}
function stopTimer() { clearInterval(timer); timer = null; if (window.__es) { window.__es.close(); window.__es = null; } }
function show(id) {
  stopTimer(); current = id;
  for (const b of document.querySelectorAll('nav button')) { if (b.dataset.page === id) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  const page = $('#page'); page.replaceChildren();
  ({ overview, console: consolePage, players, moderation, audit, resources, mods, settings, accounts })[id](page);
}
function poll(fn, ms = 3000) { fn(); timer = setInterval(() => { if (!document.hidden) fn(); }, ms); }

function overview(page) {
  const stats = h('div', { class: 'stats' }), motd = h('div', { class: 'motd' });
  const text = h('input', { placeholder: 'Message to everyone', maxlength: 300, size: 50 });
  page.append(h('h2', null, 'Overview'), stats, h('h3', null, 'Message of the day'), motd,
    h('h3', null, 'Actions'),
    h('div', { class: 'row' }, text, h('button', { class: 'btn primary', onclick: () => act(() => api('/api/actions', { action: 'broadcast', text: text.value }), 'Sent.').then(() => { text.value = ''; }) }, 'Broadcast')),
    h('div', { class: 'row' },
      can('admin') ? h('button', { class: 'btn', onclick: () => confirm('Restart every running resource?') && act(() => api('/api/actions', { action: 'restart-resources' }), 'Resources restarted.') }, 'Restart resources') : null,
      can('admin') ? h('button', { class: 'btn', onclick: () => act(() => api('/api/actions', { action: 'reload-config' }), 'Settings reloaded from server.json.') }, 'Reload config') : null,
      can('owner') ? h('button', { class: 'btn danger', onclick: () => confirm('Shut the server down? Players are disconnected.') && act(() => api('/api/actions', { action: 'shutdown' }), 'Shutting down.') }, 'Shut down') : null));
  poll(async () => {
    const o = await api('/api/overview').catch(() => null); if (!o) return;
    $('#title').textContent = o.name || 'Server admin';
    const cell = (v, l) => h('div', null, h('b', null, v), h('span', null, l));
    stats.replaceChildren(cell(o.players + ' / ' + o.maxPlayers, 'players'), cell(fmtDur(o.uptimeSecs), 'uptime'), cell(fmtBytes(o.memory.rss), 'memory'), cell(o.cpu + ' %', 'CPU'),
      cell(o.eventsPerSec, 'events per second'), cell(o.resources ? o.resources.started + ' / ' + o.resources.total : '0', 'resources running' + (o.resources?.errors ? ' (' + o.resources.errors + ' failed)' : '')),
      cell(o.mods ? o.mods.count : 0, 'mod files'), cell(o.whitelist ? 'On' : 'Off', 'whitelist'), cell(o.lan ? 'LAN' : 'Public', o.serverId));
    motd.replaceChildren(...(o.motd ? motdNodes(o.motd) : [h('span', { class: 'muted' }, 'No message of the day set.')]));
  });
}

function consolePage(page) {
  const log = h('div', { class: 'log', role: 'log', 'aria-live': 'polite' });
  const input = h('input', { placeholder: 'Command (type help)', autocomplete: 'off' });
  input.style.flex = '1';
  const add = (d) => { const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 30; log.append(h('div', null, h('span', { class: 't' }, new Date(d.at).toLocaleTimeString() + ' '), d.line)); while (log.childNodes.length > 2000) log.firstChild.remove(); if (atEnd) log.scrollTop = log.scrollHeight; };
  page.append(h('h2', null, 'Console'), log, h('form', { class: 'row', onsubmit: async (e) => { e.preventDefault(); const c = input.value.trim(); if (!c) return; input.value = ''; await act(() => api('/api/console', { command: c })); } }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Run')));
  const es = new EventSource('/api/console/stream');
  es.addEventListener('log', (e) => add(JSON.parse(e.data)));
  window.__es = es;
  input.focus();
}

function badges(p) { return [p.staff ? h('span', { class: 'tag staff' }, 'staff: ' + p.staff) : null, p.role ? h('span', { class: 'tag staff' }, p.role) : null, p.supporter ? h('span', { class: 'tag' }, 'supporter') : null, p.guest ? h('span', { class: 'tag' }, 'guest') : null, p.muted ? h('span', { class: 'tag' }, 'muted') : null]; }
function players(page) {
  const q = h('input', { placeholder: 'Search by name or id', type: 'search' });
  const body = h('tbody'), table = h('table', null, h('thead', null, h('tr', null, ['ID', 'Name', '', 'Bucket', 'Session', 'Status', ''].map((t) => h('th', null, t)))), body);
  let openId = null, list = [];
  page.append(h('h2', null, 'Players'), h('div', { class: 'row' }, q), table);
  const actions = (p) => {
    const reason = h('input', { placeholder: 'Reason or message', maxlength: 200, size: 30 }), minutes = h('input', { placeholder: 'Minutes (blank: no end)', type: 'number', min: 1, size: 12 });
    const run = (action, extra = {}) => act(() => api('/api/players/action', { id: p.id, action, reason: reason.value, text: reason.value, minutes: minutes.value || null, ...extra }), 'Done.').then(refresh);
    return h('tr', { class: 'open' }, h('td', { colspan: 7 }, h('div', { class: 'row' }, reason, minutes,
      h('button', { class: 'btn', onclick: () => run('message') }, 'Message'), h('button', { class: 'btn', onclick: () => run('warn') }, 'Warn'),
      h('button', { class: 'btn', onclick: () => run('kick') }, 'Kick'), h('button', { class: 'btn', onclick: () => run(p.muted ? 'unmute' : 'mute') }, p.muted ? 'Unmute' : 'Mute'),
      p.guest ? null : h('button', { class: 'btn danger', onclick: () => confirm('Ban ' + p.name + (minutes.value ? ' for ' + minutes.value + ' minutes' : ' with no end') + '?') && run('ban') }, 'Ban'),
      can('owner') && !p.guest ? (p.role ? h('button', { class: 'btn', onclick: () => run('deop') }, 'Remove role') : h('select', { onchange: (e) => e.target.value && run('op', { role: e.target.value }) }, h('option', { value: '' }, 'Give role'), ['mod', 'admin', 'owner'].map((r) => h('option', { value: r }, r)))) : null)));
  };
  const render = () => {
    const f = q.value.trim().toLowerCase();
    const rows = [];
    for (const p of list.filter((p) => !f || p.name.toLowerCase().includes(f) || String(p.id) === f)) {
      rows.push(h('tr', null, h('td', { class: 'mono' }, p.id), h('td', null, p.name), h('td', null, badges(p)), h('td', null, p.bucket), h('td', null, p.joinedAt ? fmtDur((Date.now() - p.joinedAt) / 1000) : ''), h('td', { class: 'muted' }, p.status),
        h('td', null, h('button', { class: 'btn', onclick: () => { openId = openId === p.id ? null : p.id; render(); } }, openId === p.id ? 'Close' : 'Actions'))));
      if (openId === p.id) rows.push(actions(p));
    }
    if (!rows.length) rows.push(h('tr', null, h('td', { colspan: 7, class: 'muted' }, list.length ? 'No player matches.' : 'Nobody is online.')));
    body.replaceChildren(...rows);
  };
  q.addEventListener('input', render);
  const refresh = async () => { const r = await api('/api/players').catch(() => null); if (!r) return; list = r.players; if (!document.activeElement || !body.contains(document.activeElement)) render(); };
  poll(refresh, 4000);
}

function moderation(page) {
  const tabs = ['Bans', 'Mutes', 'Warnings', 'Whitelist', 'Operators'];
  let tab = 'Bans', data = null;
  const bar = h('div', { class: 'tabs', role: 'tablist' }), q = h('input', { placeholder: 'Search', type: 'search' }), out = h('div');
  page.append(h('h2', null, 'Moderation'), bar, h('div', { class: 'row' }, q), out);
  const mod = (body, ok) => act(() => api('/api/moderation', body), ok).then(load);
  const match = (...v) => { const f = q.value.trim().toLowerCase(); return !f || v.some((x) => String(x ?? '').toLowerCase().includes(f)); };
  const tableOf = (heads, rows) => h('table', null, h('thead', null, h('tr', null, heads.map((t) => h('th', null, t)))), h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: heads.length, class: 'muted' }, 'Nothing here.'))));
  function render() {
    bar.replaceChildren(...tabs.map((t) => h('button', { role: 'tab', 'aria-selected': String(t === tab), onclick: () => { tab = t; render(); } }, t)));
    if (!data) return;
    const until = (u) => u ? fmtTime(u) : 'no end';
    if (tab === 'Bans') out.replaceChildren(tableOf(['ID', 'Name', 'Reason', 'By', 'Until', ''], data.bans.filter((b) => match(b.sub, b.name, b.reason, b.by)).map((b) => h('tr', null, h('td', { class: 'mono' }, b.sub), h('td', null, b.name), h('td', null, b.reason), h('td', { class: 'muted' }, b.by), h('td', null, until(b.until)), h('td', null, h('button', { class: 'btn', onclick: () => mod({ action: 'unban', target: b.sub }, 'Unbanned.') }, 'Unban'))))));
    if (tab === 'Mutes') out.replaceChildren(tableOf(['ID', 'Name', 'Reason', 'By', 'Until', ''], data.mutes.filter((b) => match(b.sub, b.name, b.reason, b.by)).map((b) => h('tr', null, h('td', { class: 'mono' }, b.sub), h('td', null, b.name), h('td', null, b.reason), h('td', { class: 'muted' }, b.by), h('td', null, until(b.until)), h('td', null, h('button', { class: 'btn', onclick: () => mod({ action: 'unmute', target: b.sub }, 'Unmuted.') }, 'Unmute'))))));
    if (tab === 'Warnings') out.replaceChildren(tableOf(['ID', 'Name', 'Warning', 'By', 'When', ''], data.warnings.flatMap((w) => w.warnings.filter((x) => match(w.sub, w.name, x.reason, x.by)).map((x) => h('tr', null, h('td', { class: 'mono' }, w.sub), h('td', null, w.name), h('td', null, x.reason), h('td', { class: 'muted' }, x.by), h('td', null, fmtTime(x.at)), h('td', null, h('button', { class: 'btn', onclick: () => mod({ action: 'clear-warnings', target: w.sub, warningId: x.id }, 'Removed.') }, 'Remove')))))));
    if (tab === 'Whitelist') {
      const add = h('input', { placeholder: 'Account id or name' });
      const wl = data.whitelist;
      out.replaceChildren(h('div', { class: 'row' }, h('span', null, 'Whitelist is ' + (wl.enabled ? 'on' : 'off') + '.'),
        can('admin') ? h('button', { class: 'btn', onclick: () => mod({ action: wl.enabled ? 'whitelist-off' : 'whitelist-on' }, 'Saved.') }, wl.enabled ? 'Turn off' : 'Turn on') : null),
        can('admin') ? h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); mod({ action: 'whitelist-add', target: add.value }, 'Added.'); } }, add, h('button', { class: 'btn', type: 'submit' }, 'Add')) : null,
        tableOf(['Entry', ''], [...wl.ids, ...wl.names].filter((x) => match(x)).map((x) => h('tr', null, h('td', null, String(x)), h('td', null, can('admin') ? h('button', { class: 'btn', onclick: () => mod({ action: 'whitelist-remove', target: String(x) }, 'Removed.') }, 'Remove') : null)))));
    }
    if (tab === 'Operators') {
      const id = h('input', { placeholder: 'Account id', type: 'number', min: 0 }), role = h('select', null, ['mod', 'admin', 'owner'].map((r) => h('option', { value: r }, r)));
      out.replaceChildren(can('owner') ? h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); mod({ action: 'op', target: id.value, role: role.value }, 'Saved.'); } }, id, role, h('button', { class: 'btn', type: 'submit' }, 'Give role')) : null,
        tableOf(['ID', 'Name', 'Role', 'By', ''], data.ops.filter((o) => match(o.sub, o.name, o.role)).map((o) => h('tr', null, h('td', { class: 'mono' }, o.sub), h('td', null, o.name), h('td', null, o.role), h('td', { class: 'muted' }, o.by), h('td', null, can('owner') ? h('button', { class: 'btn', onclick: () => mod({ action: 'deop', target: o.sub }, 'Removed.') }, 'Remove role') : null)))));
    }
  }
  q.addEventListener('input', render);
  const load = async () => { data = await api('/api/moderation').catch(() => data); render(); };
  render(); load();
}

function audit(page) {
  const q = h('input', { placeholder: 'Filter', type: 'search' }), body = h('tbody');
  page.append(h('h2', null, 'Audit log'), h('div', { class: 'row' }, q), h('table', null, h('thead', null, h('tr', null, ['When', 'Action', 'By', 'Target', 'Details'].map((t) => h('th', null, t)))), body));
  let entries = [];
  const render = () => { const f = q.value.trim().toLowerCase(); body.replaceChildren(...entries.filter((e) => !f || JSON.stringify(e).toLowerCase().includes(f)).slice(0, 500).map((e) => { const { at, action, by, target, ...rest } = e; return h('tr', null, h('td', { class: 'muted' }, fmtTime(at)), h('td', null, action), h('td', null, by || ''), h('td', { class: 'mono' }, target ?? ''), h('td', { class: 'muted' }, Object.entries(rest).map(([k, v]) => k + ': ' + (typeof v === 'object' ? JSON.stringify(v) : v)).join(', '))); })); };
  q.addEventListener('input', render);
  poll(async () => { const r = await api('/api/audit?n=500').catch(() => null); if (r) { entries = r.entries; render(); } }, 10000);
}

function resources(page) {
  const body = h('tbody');
  page.append(h('h2', null, 'Resources'), h('table', null, h('thead', null, h('tr', null, ['Name', 'Kind', 'State', 'Notes', ''].map((t) => h('th', null, t)))), body));
  const run = (name, action) => act(() => api('/api/resources', { name, action }), name + ': ' + action + ' done.').then(load);
  const load = async () => {
    const r = await api('/api/resources').catch(() => null); if (!r) return;
    body.replaceChildren(...(r.resources.length ? r.resources.map((x) => h('tr', null, h('td', null, h('div', null, x.name), x.description ? h('div', { class: 'muted' }, x.description) : null), h('td', null, ({ cso: 'native', fivem: 'FiveM', ragemp: 'RAGE:MP' })[x.kind] || x.kind),
      h('td', { class: 'state-' + x.state }, x.state), h('td', { class: 'muted' }, [x.error, ...x.diagnostics.filter((d) => d.level !== 'info').map((d) => d.message)].filter(Boolean).slice(0, 4).map((t) => h('div', null, t))),
      h('td', null, can('admin') ? h('div', { class: 'row' }, x.state === 'started' ? [h('button', { class: 'btn', onclick: () => run(x.name, 'restart') }, 'Restart'), h('button', { class: 'btn', onclick: () => run(x.name, 'stop') }, 'Stop')] : h('button', { class: 'btn', onclick: () => run(x.name, 'start') }, 'Start')) : null)))
      : [h('tr', null, h('td', { colspan: 5, class: 'muted' }, 'No resources. Put them in resources/ (or packages/) and restart the server.'))]));
  };
  poll(load, 5000);
}

function mods(page) {
  const sum = h('p', { class: 'muted' }), body = h('tbody'), rej = h('div');
  page.append(h('h2', null, 'Mods'), sum, h('table', null, h('thead', null, h('tr', null, ['File', 'Size', ''].map((t) => h('th', null, t)))), body), rej);
  api('/api/mods').then((m) => {
    sum.textContent = m.files.length + ' files, ' + fmtBytes(m.totalBytes) + '. Players download these when they join (manifest: /mods/manifest.json).';
    body.replaceChildren(...m.files.map((f) => h('tr', null, h('td', { class: 'mono' }, f.path), h('td', null, fmtBytes(f.size)), h('td', { class: 'muted' }, f.required ? '' : 'optional'))));
    if (m.rejected.length) rej.replaceChildren(h('h3', null, 'Left out'), h('table', null, h('tbody', null, m.rejected.map((x) => h('tr', null, h('td', { class: 'mono' }, x.path), h('td', { class: 'muted' }, x.reason))))));
  }).catch((e) => flash(e.message, true));
}

function settings(page) {
  api('/api/config').then((c) => {
    const f = (label, el, note) => h('div', { class: 'field' }, h('label', null, label), el, note ? h('span', { class: 'muted' }, note) : null);
    const name = h('input', { value: c.name, maxlength: 40 }), motd = h('textarea', { maxlength: 300 }), preview = h('div', { class: 'motd' });
    motd.value = c.motd;
    const upd = () => preview.replaceChildren(...motdNodes(motd.value));
    motd.addEventListener('input', upd); upd();
    const desc = h('textarea', { maxlength: 500 }); desc.value = c.description;
    const rules = h('textarea'); rules.value = c.rules.join('\\n');
    const max = h('input', { type: 'number', min: 1, max: 1024, value: c.maxPlayers });
    const wl = h('input', { type: 'checkbox', checked: c.whitelist, id: 'wl' });
    const gp = h('input', { type: 'checkbox', checked: c.gameplay.enabled, id: 'gp' });
    const gpChar = h('select', null, [['copy', 'A copy of their own character'], ['fresh', 'A new character']].map(([v, t]) => h('option', { value: v, selected: c.gameplay.character === v }, t)));
    const wipe = () => confirm('Delete every sandbox character on this server (saves, stats and money)? Players keep their own characters. This cannot be undone.')
      && act(() => api('/api/gameplay/wipe', { confirm: true }), null).then((r) => r && flash('Deleted ' + r.profiles + ' sandbox characters.'));
    const anns = h('textarea'); anns.value = (c.announcements || []).map((a) => a.everyMinutes + ' | ' + a.text).join('\\n');
    const hook = h('input', { placeholder: c.webhook.set ? c.webhook.masked + ' (leave blank to keep)' : 'https://discord.com/api/webhooks/...', size: 60 });
    const clearHook = h('input', { type: 'checkbox', id: 'ch' }), chat = h('input', { type: 'checkbox', checked: c.webhook.chat, id: 'chat' });
    const save = async (e) => {
      e.preventDefault();
      const body = { name: name.value, motd: motd.value, description: desc.value, rules: rules.value.split('\\n'), maxPlayers: Number(max.value), whitelist: wl.checked, webhookChat: chat.checked,
        ...(c.lanMode ? {} : { gameplayEnabled: gp.checked, gameplayCharacter: gpChar.value }),
        announcements: anns.value.split('\\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf('|'); return { everyMinutes: Number(l.slice(0, i).trim()), text: l.slice(i + 1).trim() }; }) };
      if (hook.value.trim()) body.webhookUrl = hook.value.trim(); else if (clearHook.checked) body.webhookUrl = '';
      await act(() => api('/api/config', body), 'Saved.');
    };
    page.replaceChildren(h('h2', null, 'Settings'), h('form', { onsubmit: save },
      f('Server name', name), f('Message of the day', motd, 'Colour codes: &a green, &c red, &e yellow, &l bold, &r reset (FiveM ^1-^9 work too).'), f('Preview', preview),
      f('Description', desc), f('Rules (one per line)', rules), f('Max players', max), h('div', { class: 'row' }, wl, h('label', { for: 'wl' }, 'Whitelist on')),
      c.lanMode ? null : h('div', { class: 'row' }, gp, h('label', { for: 'gp' }, 'Players play CSG Online on this server')),
      c.lanMode ? null : f('Their character here', gpChar, 'Money, rank and progress made here stay on this server. Their own characters are never changed.'),
      c.lanMode || !can('owner') ? null : h('div', { class: 'row' }, h('button', { class: 'btn danger', type: 'button', onclick: wipe }, 'Delete all sandbox characters')),
      f('Scheduled announcements (one per line: minutes | text)', anns, 'Example: 30 | &aJoin our Discord!'),
      f('Discord webhook URL', hook, 'Only https://discord.com/api/webhooks/... addresses are accepted.'),
      c.webhook.set ? h('div', { class: 'row' }, clearHook, h('label', { for: 'ch' }, 'Remove the webhook')) : null,
      h('div', { class: 'row' }, chat, h('label', { for: 'chat' }, 'Send the chat to Discord too')),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save'), h('span', { class: 'muted' }, c.configFile ? 'Saved to ' + c.configFile : ''))));
  }).catch((e) => flash(e.message, true));
}

function accounts(page) {
  const body = h('tbody'), user = h('input', { placeholder: 'Username', autocomplete: 'off' }), pass = h('input', { placeholder: 'Password (10+ characters)', type: 'password', autocomplete: 'new-password' }), role = h('select', null, ['mod', 'admin', 'owner'].map((r) => h('option', { value: r }, r)));
  const render = (users) => body.replaceChildren(...users.map((u) => h('tr', null, h('td', null, u.username), h('td', null, u.role), h('td', { class: 'muted' }, fmtTime(u.createdAt)), h('td', null, u.username === session.user ? h('span', { class: 'muted' }, 'you') : h('button', { class: 'btn danger', onclick: () => confirm('Remove ' + u.username + '?') && act(() => api('/api/users', { action: 'remove', username: u.username }), 'Removed.').then((r) => r && render(r.users)) }, 'Remove')))));
  page.append(h('h2', null, 'Accounts'), h('p', { class: 'muted' }, 'Mods can moderate players. Admins can also use the console, resources and settings. Owners can also manage accounts and shut the server down.'),
    h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); act(() => api('/api/users', { action: 'add', username: user.value.trim(), password: pass.value, role: role.value }), 'Account added.').then((r) => { if (r) { render(r.users); user.value = pass.value = ''; } }); } }, user, pass, role, h('button', { class: 'btn primary', type: 'submit' }, 'Add account')),
    h('table', null, h('thead', null, h('tr', null, ['Username', 'Role', 'Created', ''].map((t) => h('th', null, t)))), body));
  api('/api/users').then((r) => render(r.users)).catch((e) => flash(e.message, true));
}

async function boot() {
  stopTimer();
  try { session = await api('/api/session'); }
  catch (e) { session = null; return authPage(!!e.body?.setup); }
  shell(); show(PAGES.find(([, , r]) => can(r))[0]);
}
boot();
`;

export function renderPanel({ nonce, title = 'Server admin' }) {
  const n = String(nonce).replace(/[^A-Za-z0-9+/=]/g, '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>${title}</title><style nonce="${n}">${STYLE}</style></head>
<body><noscript>The admin panel needs JavaScript.</noscript><script nonce="${n}">${SCRIPT}</script></body></html>`;
}
