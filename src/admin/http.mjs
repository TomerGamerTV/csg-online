// The web admin panel: one page (src/admin/pages.mjs) and a JSON API, on 127.0.0.1:40120 by default.
//
// Every response carries a strict Content-Security-Policy (scripts and styles only with the page's nonce), no
// caching, no framing. Requests that change something need a session cookie, the session's CSRF token in the
// X-CSRF-Token header, a JSON body, and (when the browser sends one) an Origin matching the panel's own host.
// Roles: mod (players, moderation, broadcast), admin (+ console, resources, settings), owner (+ accounts, shutdown).
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { hasRole } from './auth.mjs';
import { renderPanel } from './pages.mjs';
import { readBody } from '../compat/util.mjs';
import { validateMotd } from '../core/motd.mjs';
import { validateWebhookUrl, maskWebhook } from './webhooks.mjs';
import { validateSchedule } from './schedule.mjs';
import { updateServerJson } from '../config.mjs';
import { runConsole } from '../console.mjs';

const SECURITY = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin' };
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

function json(res, status, obj, headers = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { ...SECURITY, 'content-security-policy': API_CSP, 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(body);
}

// host: the object startHost returns ({server, resources, scheduler, webhooks, close, reloadConfig, cfg}).
// auth: createAdminAuth(); hub: createSseHub().
export function createAdminPanel({ host, auth, hub, log = () => {}, cpuSampleMs = 2000 }) {
  const server = host.server;
  // ---- live numbers for the overview ----
  let cpu = { pct: 0 }, lastCpu = process.cpuUsage(), lastAt = process.hrtime.bigint();
  let evRate = 0, lastEvents = server.stats().events;
  const sampler = setInterval(() => {
    const u = process.cpuUsage(lastCpu), t = process.hrtime.bigint();
    const ms = Number(t - lastAt) / 1e6;
    cpu = { pct: ms ? Math.round(((u.user + u.system) / 1000 / ms) * 1000) / 10 : 0 };
    lastCpu = process.cpuUsage(); lastAt = t;
    const ev = server.stats().events;
    evRate = Math.round(((ev - lastEvents) / (ms / 1000 || 1)) * 10) / 10; lastEvents = ev;
  }, cpuSampleMs);
  sampler.unref?.();

  const playerRow = (p) => {
    const a = server.player(p.id);
    return { id: p.id, name: p.name, status: p.status || '', staff: p.staff?.role || null, supporter: a?.supporter || null, guest: !!p.guest, bucket: a?.bucket ?? 0, role: a?.role || null, proto: a?.proto ?? 1, auth: a?.auth || '', joinedAt: a?.joinedAt || null, ping: null, muted: !!server.moderation.isMuted(p.id) };
  };
  function overview() {
    const s = server.statusInfo(), st = server.stats(), mem = process.memoryUsage();
    return {
      name: s.name, motd: s.motd, serverId: s.serverId, version: s.version, flavor: s.flavor, lan: !!server.lanMode,
      players: s.players, maxPlayers: s.maxPlayers, uptimeSecs: Math.floor((Date.now() - st.startedAt) / 1000),
      memory: { rss: mem.rss, heapUsed: mem.heapUsed }, cpu: cpu.pct, load: os.loadavg()[0], eventsPerSec: evRate, counters: st,
      resources: host.resources ? { total: host.resources.list().length, started: host.resources.started().length, errors: host.resources.list().filter((r) => r.state === 'error').length } : null,
      mods: server.content?.stats() || null, whitelist: server.moderation.whitelist().enabled,
      tcpPort: host.addr?.port ?? null, httpPort: server.httpAddress()?.port ?? null,
    };
  }
  function moderationLists() {
    const m = server.moderation;
    return { bans: m.bans(), mutes: m.mutes(), warnings: m.allWarnings(), whitelist: m.whitelist(), ops: m.ops() };
  }
  function configView() {
    const c = host.cfg, s = server.statusInfo();
    return {
      name: s.name, motd: s.motd, description: server.meta.description, rules: server.info.rules, maxPlayers: s.maxPlayers, tags: server.meta.tags, language: server.meta.language,
      whitelist: server.moderation.whitelist().enabled, gameplay: server.gameplay(), lanMode: !!server.lanMode,
      announcements: host.scheduler?.announcements ?? (c.announcements || []), restartSchedule: host.scheduler?.restart ?? c.restartSchedule ?? null,
      webhook: { set: !!host.webhooks?.url, masked: maskWebhook(host.webhooks?.url), chat: !!c.webhooks?.chat },
      configFile: c.configFile || null,
    };
  }

  // ---- actions ----
  const by = (s) => `${s.user} (panel)`;
  function playerAction(s, b) {
    const id = Number(b.id), act = String(b.action || ''), reason = String(b.reason || '').slice(0, 200);
    const minutes = b.minutes === null || b.minutes === undefined || b.minutes === '' ? null : Math.max(1, Math.floor(Number(b.minutes)));
    if (!Number.isSafeInteger(id)) return { status: 400, body: { error: 'Pick a player.' } };
    const need = { warn: 'mod', kick: 'mod', mute: 'mod', unmute: 'mod', message: 'mod', ban: minutes ? 'mod' : 'admin', unban: 'mod', op: 'owner', deop: 'owner', bucket: 'admin' }[act];
    if (!need) return { status: 400, body: { error: `Unknown action ${act}` } };
    if (!hasRole(s.role, need)) return { status: 403, body: { error: `Only ${need === 'owner' ? 'the owner' : `${need}s and above`} can do that.` } };
    if (act === 'kick') { const ok = server.kick(id, reason || `kicked by ${s.user}`); if (ok) server.audit.record({ action: 'kick', by: by(s), target: id, reason }); return ok ? { body: { ok } } : { status: 404, body: { error: 'That player is not online.' } }; }
    if (act === 'warn') {
      if (id < 0) {   // guests have no record to keep a warning in: tell them, and log it
        const g = server.player(id);
        if (!g) return { status: 404, body: { error: 'That player is not online.' } };
        g.notice(`Warning from the server staff: ${reason || 'no reason given'}`);
        server.audit.record({ action: 'warn', by: by(s), target: id, reason });
        return { body: { ok: true } };
      }
      const w = server.warn(id, { reason, by: by(s) });
      return w ? { body: { ok: true } } : { status: 400, body: { error: 'Not a player id.' } };
    }
    if (act === 'mute') return { body: { ok: server.mute(id, { minutes, reason, by: by(s) }) } };
    if (act === 'unmute') return { body: { ok: server.unmute(id, by(s)) } };
    if (act === 'ban') { if (id < 0) return { status: 400, body: { error: 'Guests can\'t be banned (kick them, or turn guests off).' } }; return { body: { ok: server.ban(id, { minutes, reason, by: by(s) }) } }; }
    if (act === 'unban') return { body: { ok: server.unban(id, by(s)) } };
    if (act === 'message') {
      const p = server.player(id);
      const text = String(b.text || '').slice(0, 500).trim();
      if (!p) return { status: 404, body: { error: 'That player is not online.' } };
      if (!text) return { status: 400, body: { error: 'Write a message.' } };
      p.notice(`[${s.user}] ${text}`);
      server.audit.record({ action: 'message', by: by(s), target: id, text });
      return { body: { ok: true } };
    }
    if (act === 'op') { const role = ['mod', 'admin', 'owner'].includes(b.role) ? b.role : 'mod'; server.moderation.setOp(id, role, { name: server.player(id)?.name || '', by: by(s) }); server.audit.record({ action: 'op', by: by(s), target: id, role }); server.player(id)?.notice(`You are now a ${role} on this server.`); return { body: { ok: true } }; }
    if (act === 'deop') { const had = server.moderation.deop(id); if (had) server.audit.record({ action: 'deop', by: by(s), target: id }); return { body: { ok: had } }; }
    if (act === 'bucket') { try { return { body: { ok: server.setBucket(id, Number(b.bucket)) } }; } catch (e) { return { status: 400, body: { error: e.message } }; } }
    return { status: 400, body: { error: 'Unknown action' } };
  }
  function moderationAction(s, b) {
    const m = server.moderation, act = String(b.action || ''), target = b.target;
    if (act.startsWith('whitelist') && !hasRole(s.role, 'admin')) return { status: 403, body: { error: 'Only admins and above can change the whitelist.' } };
    if (act === 'unban') return { body: { ok: server.unban(Number(target), by(s)) } };
    if (act === 'unmute') return { body: { ok: server.unmute(Number(target), by(s)) } };
    if (act === 'clear-warnings') { const n = m.clearWarnings(Number(target), b.warningId || null); if (n) server.audit.record({ action: 'clear-warnings', by: by(s), target: Number(target), count: n }); return { body: { ok: n > 0, removed: n } }; }
    if (act === 'whitelist-on' || act === 'whitelist-off') { m.setWhitelist(act === 'whitelist-on'); server.audit.record({ action: act, by: by(s) }); return { body: { ok: true } }; }
    if (act === 'whitelist-add') { const t = String(target ?? '').trim(); if (!t) return { status: 400, body: { error: 'Give an account id or a name.' } }; m.whitelistAdd(/^\d+$/.test(t) ? Number(t) : t); server.audit.record({ action: act, by: by(s), target: t }); return { body: { ok: true } }; }
    if (act === 'whitelist-remove') { const t = String(target ?? '').trim(); const ok = m.whitelistRemove(/^\d+$/.test(t) ? Number(t) : t); if (ok) server.audit.record({ action: act, by: by(s), target: t }); return { body: { ok } }; }
    if (act === 'op' || act === 'deop') {
      if (!hasRole(s.role, 'owner')) return { status: 403, body: { error: 'Only the owner can change operators.' } };
      const id = Number(target);
      if (!Number.isSafeInteger(id) || id < 0) return { status: 400, body: { error: 'Give an account id.' } };
      return playerAction(s, { id, action: act, role: b.role });
    }
    return { status: 400, body: { error: `Unknown action ${act}` } };
  }
  function saveConfig(s, b) {
    const patch = {}, live = {};
    if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 40); if (!n) return { status: 400, body: { error: 'The server needs a name.' } }; patch.name = live.name = n; }
    if (b.motd !== undefined) { const v = validateMotd(String(b.motd)); if (!v.ok) return { status: 400, body: { error: v.error } }; patch.motd = String(b.motd); }
    if (b.description !== undefined) patch.description = live.description = String(b.description).slice(0, 500);
    if (b.rules !== undefined) { const r = (Array.isArray(b.rules) ? b.rules : String(b.rules).split('\n')).map((x) => String(x).trim()).filter(Boolean).slice(0, 20); patch.rules = live.rules = r; }
    if (b.maxPlayers !== undefined) { const n = Number(b.maxPlayers); if (!Number.isInteger(n) || n < 1 || n > 1024) return { status: 400, body: { error: 'Max players is 1-1024.' } }; patch.maxPlayers = live.maxPlayers = n; }
    if (b.whitelist !== undefined) patch.whitelist = !!b.whitelist;
    if (b.gameplayEnabled !== undefined || b.gameplayCharacter !== undefined) {
      if (b.gameplayCharacter !== undefined && !['copy', 'fresh'].includes(b.gameplayCharacter)) return { status: 400, body: { error: 'Characters are "copy" or "fresh".' } };
      patch.gameplay = { ...(b.gameplayEnabled !== undefined ? { enabled: !!b.gameplayEnabled } : {}), ...(b.gameplayCharacter !== undefined ? { character: b.gameplayCharacter } : {}) };
    }
    if (b.announcements !== undefined || b.restartSchedule !== undefined) {
      const errs = validateSchedule({ announcements: b.announcements ?? [], restart: b.restartSchedule ?? null });
      if (errs.length) return { status: 400, body: { error: errs.join('; ') } };
      if (b.announcements !== undefined) patch.announcements = b.announcements.map((a) => ({ text: String(a.text), everyMinutes: Number(a.everyMinutes), ...(a.offsetMinutes ? { offsetMinutes: Number(a.offsetMinutes) } : {}) }));
      if (b.restartSchedule !== undefined) patch.restartSchedule = b.restartSchedule;
    }
    if (b.webhookUrl !== undefined) {
      const v = validateWebhookUrl(b.webhookUrl);
      if (!v.ok) return { status: 400, body: { error: `Discord webhook: ${v.error}` } };
      patch.webhooks = { url: v.url };
    }
    if (b.webhookChat !== undefined) patch.webhooks = { ...(patch.webhooks || {}), chat: !!b.webhookChat };
    // Apply live, then keep it in server.json.
    server.setInfo(live);
    if (patch.motd !== undefined) server.setMotd(patch.motd);
    if (patch.whitelist !== undefined) server.moderation.setWhitelist(patch.whitelist);
    if (patch.gameplay) server.setGameplay(patch.gameplay);
    if (patch.announcements !== undefined || patch.restartSchedule !== undefined) host.scheduler?.update({ ...(patch.announcements !== undefined ? { announcements: patch.announcements } : {}), ...(patch.restartSchedule !== undefined ? { restart: patch.restartSchedule } : {}) });
    if (patch.webhooks) { if (patch.webhooks.url !== undefined) host.webhooks?.setUrl(patch.webhooks.url); host.webhooks?.configure({ chat: patch.webhooks.chat }); }
    Object.assign(host.cfg, Object.fromEntries(Object.entries(patch).filter(([k]) => k !== 'webhooks' && k !== 'gameplay')));
    if (patch.gameplay) host.cfg.gameplay = { ...(host.cfg.gameplay || {}), ...patch.gameplay };
    if (patch.webhooks) host.cfg.webhooks = { ...(host.cfg.webhooks || {}), ...patch.webhooks };
    let saved = null;
    if (host.cfg.configFile) {
      try { saved = updateServerJson(host.cfg.configFile, patch); } catch (e) { return { status: 500, body: { error: `Applied, but server.json could not be written: ${e.message}` } }; }
    }
    server.audit.record({ action: 'config', by: by(s), keys: Object.keys(patch).join(',') });
    return { body: { ok: true, saved, config: configView() } };
  }

  // ---- routes: [method, path, minRole | null (public), handler(req, res, s, body)] ----
  const routes = new Map();
  const route = (method, p, role, fn) => routes.set(`${method} ${p}`, { role, fn });
  const sessionBody = (s) => ({ user: s.user, role: s.role, csrf: s.csrf });
  const ipOf = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  route('GET', '/api/session', null, (req, res, s) => (s ? json(res, 200, sessionBody(s)) : json(res, 401, { setup: auth.needsSetup() })));
  route('POST', '/api/setup', null, (req, res, s, b) => {
    const r = auth.setup(b, ipOf(req));
    if (!r.ok) return json(res, r.status, { error: r.error });
    server.audit.record({ action: 'admin-setup', by: `${r.session.user} (panel)` });
    json(res, 200, sessionBody(r.session), { 'set-cookie': auth.cookieFor(r.session) });
  });
  route('POST', '/api/login', null, (req, res, s, b) => {
    const r = auth.login(b, ipOf(req));
    if (!r.ok) return json(res, r.status, { error: r.error });
    server.audit.record({ action: 'admin-login', by: `${r.session.user} (panel)` });
    json(res, 200, sessionBody(r.session), { 'set-cookie': auth.cookieFor(r.session) });
  });
  route('POST', '/api/logout', 'mod', (req, res, s) => { auth.logout(s); json(res, 200, { ok: true }, { 'set-cookie': auth.clearCookie() }); });
  route('GET', '/api/overview', 'mod', (req, res) => json(res, 200, overview()));
  route('GET', '/api/players', 'mod', (req, res) => json(res, 200, { players: server.playerList(2).map(playerRow) }));
  route('POST', '/api/players/action', 'mod', (req, res, s, b) => { const r = playerAction(s, b); json(res, r.status || 200, r.body); });
  route('GET', '/api/moderation', 'mod', (req, res) => json(res, 200, moderationLists()));
  route('POST', '/api/moderation', 'mod', (req, res, s, b) => { const r = moderationAction(s, b); json(res, r.status || 200, r.body); });
  route('GET', '/api/audit', 'mod', (req, res, s, b, url) => json(res, 200, { entries: server.audit.recent(Math.min(1000, Number(url.searchParams.get('n')) || 200)).slice().reverse() }));
  route('GET', '/api/resources', 'mod', (req, res) => json(res, 200, { resources: host.resources ? host.resources.list().map((r) => ({ ...r, dir: undefined })) : [] }));
  route('POST', '/api/resources', 'admin', (req, res, s, b) => {
    const R = host.resources, name = String(b.name || ''), act = String(b.action || '');
    if (!R || !R.has(name)) return json(res, 404, { error: 'No such resource.' });
    if (!['start', 'stop', 'restart'].includes(act)) return json(res, 400, { error: 'start, stop or restart' });
    const ok = act === 'stop' ? R.stop(name) : act === 'start' ? R.start(name) : R.restart(name);
    server.audit.record({ action: `resource-${act}`, by: by(s), target: name });
    json(res, 200, { ok, resource: R.list().find((r) => r.name === name) });
  });
  route('GET', '/api/mods', 'mod', (req, res) => {
    const m = server.content?.manifest() || { files: [], hash: '', totalBytes: 0 };
    json(res, 200, { hash: m.hash, totalBytes: m.totalBytes, files: m.files.map((f) => ({ path: f.path, size: f.size, required: f.required })), rejected: server.content?.rejected() || [] });
  });
  route('GET', '/api/config', 'admin', (req, res) => json(res, 200, configView()));
  route('POST', '/api/config', 'admin', (req, res, s, b) => { const r = saveConfig(s, b); json(res, r.status || 200, r.body); });
  // The owner's wipe of this server's sandbox characters on the account server (spec/PROTOCOL.md §7.3).
  route('POST', '/api/gameplay/wipe', 'owner', async (req, res, s, b) => {
    if (b.confirm !== true) return json(res, 400, { error: 'Confirm the wipe.' });
    const r = await server.wipeSandbox(by(s));
    json(res, r.ok ? 200 : 502, r.ok ? { ok: true, profiles: r.profiles } : { error: `The account server refused the wipe (${r.error || r.status}).` });
  });
  route('GET', '/api/console/stream', 'admin', (req, res) => hub.attach(req, res));
  route('GET', '/api/console/recent', 'admin', (req, res) => json(res, 200, { lines: hub.recent(300) }));
  route('POST', '/api/console', 'admin', async (req, res, s, b) => {
    const command = String(b.command || '').trim().slice(0, 1000);
    if (!command) return json(res, 400, { error: 'Type a command.' });
    server.audit.record({ action: 'console', by: by(s), command: command.slice(0, 200) });
    log(`> ${command} (${s.user})`);
    const out = await runConsole(host, command, { by: by(s), allowStop: hasRole(s.role, 'owner') });
    for (const l of out) log(l);
    json(res, 200, { output: out });
  });
  route('POST', '/api/actions', 'mod', async (req, res, s, b) => {
    const act = String(b.action || '');
    const need = { broadcast: 'mod', 'restart-resources': 'admin', 'reload-config': 'admin', shutdown: 'owner' }[act];
    if (!need) return json(res, 400, { error: 'Unknown action' });
    if (!hasRole(s.role, need)) return json(res, 403, { error: `Only ${need === 'owner' ? 'the owner' : `${need}s and above`} can do that.` });
    server.audit.record({ action: act, by: by(s), ...(act === 'broadcast' ? { text: String(b.text || '').slice(0, 300) } : {}) });
    if (act === 'broadcast') { const t = String(b.text || '').trim().slice(0, 300); if (!t) return json(res, 400, { error: 'Write a message.' }); server.say(t); return json(res, 200, { ok: true }); }
    if (act === 'restart-resources') { const r = host.resources; if (!r) return json(res, 200, { ok: true, restarted: [] }); const names = r.started(); for (const n of names) r.restart(n); return json(res, 200, { ok: true, restarted: names }); }
    if (act === 'reload-config') { try { const r = await host.reloadConfig(); return json(res, 200, { ok: true, ...r }); } catch (e) { return json(res, 400, { error: e.message }); } }
    if (act === 'shutdown') { json(res, 200, { ok: true }); setTimeout(() => host.shutdown?.('panel'), 100); }
  });
  route('GET', '/api/users', 'owner', (req, res) => json(res, 200, { users: auth.users() }));
  route('POST', '/api/users', 'owner', (req, res, s, b) => {
    const act = String(b.action || 'add');
    const r = act === 'remove' ? auth.removeUser(String(b.username || '')) : act === 'password' ? auth.setPassword(String(b.username || ''), b.password) : auth.addUser({ username: String(b.username || ''), password: b.password, role: String(b.role || 'mod') }, s.user);
    if (!r.ok) return json(res, 400, { error: r.error });
    server.audit.record({ action: `admin-user-${act}`, by: by(s), target: String(b.username || '') });
    json(res, 200, { ok: true, users: auth.users() });
  });

  const srv = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://panel'); } catch { return json(res, 400, { error: 'bad-url' }); }
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const nonce = crypto.randomBytes(16).toString('base64');
        const body = Buffer.from(renderPanel({ nonce }));
        res.writeHead(200, {
          ...SECURITY, 'content-type': 'text/html; charset=utf-8', 'content-length': body.length,
          'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        });
        return res.end(body);
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204, SECURITY); return res.end(); }
      const r = routes.get(`${req.method} ${url.pathname}`);
      if (!r) return json(res, 404, { error: 'not-found' });
      const s = auth.fromCookie(req.headers.cookie);
      let body = {};
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && origin !== 'null') { try { if (new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'cross-origin' }); } catch { return json(res, 403, { error: 'cross-origin' }); } } else if (origin === 'null') return json(res, 403, { error: 'cross-origin' });
        if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'cross-origin' });
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'JSON only' });
        const text = await readBody(req, 65_536);
        if (text === null) return json(res, 413, { error: 'too-large' });
        try { body = text ? JSON.parse(text) : {}; } catch { return json(res, 400, { error: 'bad-json' }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad-json' });
      }
      if (r.role) {
        if (!s) return json(res, 401, { error: 'Sign in first.', setup: auth.needsSetup() });
        if (req.method === 'POST' && !auth.checkCsrf(s, req.headers['x-csrf-token'])) return json(res, 403, { error: 'csrf' });
        if (!hasRole(s.role, r.role)) return json(res, 403, { error: `Only ${r.role === 'owner' ? 'the owner' : `${r.role}s and above`} can do that.` });
      }
      await r.fn(req, res, s, body, url);
    } catch (e) {
      log(`admin panel ${req.method} ${url.pathname}: ${e.message}`);
      if (!res.headersSent) json(res, 500, { error: 'server-error' }); else res.destroy();
    }
  });
  srv.on('clientError', (e, sock) => sock.destroy());
  srv.headersTimeout = 10_000; srv.requestTimeout = 0;   // the console stream stays open
  return {
    server: srv,
    listen: (port, bindHost = '127.0.0.1') => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, bindHost, () => { srv.off('error', reject); resolve(srv.address()); }); }),
    close: () => new Promise((r) => { clearInterval(sampler); hub.close(); srv.closeAllConnections?.(); srv.close(() => r()); }),
    address: () => srv.address(),
  };
}
