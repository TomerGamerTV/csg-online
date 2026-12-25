// Boots a whole community server from a loaded config: the TCP control plane with its UDP status port, the HTTP
// content server, and (LAN servers) the UDP beacon and mDNS advert; (public servers) the heartbeat and the
// icon/banner upload. Then the host tools: server resources and the FiveM / RAGE:MP compatibility
// layers, the web admin panel, RCON, Discord webhooks and the scheduler.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from './core/server.mjs';
import { serverOptions, syncServerImages, loadConfig, validateConfig, adminSettings, rconSettings, gameplaySettings } from './config.mjs';
import { createContentStore } from './content/manifest.mjs';
import { loadOrCreateHostIdentity } from './lan/identity.mjs';
import { createLanBeacon } from './lan/beacon.mjs';
import { createMdnsResponder } from './lan/mdns.mjs';
import { stripMotd } from './core/motd.mjs';
import { discoverResources } from './resources/loader.mjs';
import { createResourceManager } from './resources/runtime.mjs';
import { loadMpConf } from './resources/conf-mp.mjs';
import { isCfxEnabled, registerCfxEndpoints, createCfxQueryResponder } from './compat/cfx/endpoints.mjs';
import { createSseHub } from './admin/sse.mjs';
import { createAdminAuth } from './admin/auth.mjs';
import { createAdminPanel } from './admin/http.mjs';
import { createRconServer } from './admin/rcon.mjs';
import { createWebhookNotifier } from './admin/webhooks.mjs';
import { createScheduler } from './admin/schedule.mjs';
import { runConsole } from './console.mjs';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// opts: {log, fetch, env, beacon: {port, targets, ...}, mdns: {port}, imagesEveryMs, onShutdown(reason)}
export async function startHost(cfg, { log: outLog = () => {}, fetch = globalThis.fetch, env = process.env, beacon: beaconOpts = {}, mdns: mdnsOpts = {}, imagesEveryMs = 600_000, onShutdown = null } = {}) {
  // Everything logged also goes to the admin panel's live console.
  const hub = createSseHub();
  const log = (line, level) => { outLog(line, level); hub.push(line); };
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o750 });   // admin accounts, keys, bans: not for other users
  // A v1 install kept bans.json next to the server; bring it into data/ once.
  const legacyBans = path.join(cfg.dir || process.cwd(), 'bans.json'), dataBans = path.join(cfg.dataDir, 'bans.json');
  if (!cfg.banFile && fs.existsSync(legacyBans) && !fs.existsSync(dataBans)) { fs.copyFileSync(legacyBans, dataBans); log(`moved your bans from ${legacyBans} to ${dataBans}`); }

  const identity = cfg.lanMode ? loadOrCreateHostIdentity(cfg.dataDir) : null;
  const content = createContentStore({ modsDir: cfg.modsDir, serverId: cfg.lanMode ? identity.serverId : cfg.serverId });
  const server = createServer({ ...serverOptions(cfg), identity, content, version: VERSION, fetch, log, holdPlayers: true });   // until server.ready() below
  // The audit log, as events (webhooks listen to it).
  const auditEvents = new EventEmitter();
  const record = server.audit.record;
  server.audit.record = (entry) => { const e = record(entry); auditEvents.emit('record', e); return e; };

  // ---- resources and compatibility layers (their client files must be known before the first mods scan) ----
  if (cfg.dir && (cfg.flavor === 'cso+mp-api' || cfg.compat?.ragemp) && !cfg.mp?.conf) {
    const mpConf = loadMpConf(cfg.dir);
    if (mpConf) {
      cfg.mp = { ...mpConf.mp, ...(cfg.mp || {}), conf: mpConf.raw || {} };
      for (const d of mpConf.diagnostics) log(`conf.json: ${d.message}`);
    }
  }
  const resources = createResourceManager({ server, content, cfg, log, version: VERSION, fetch });
  resources.load(discoverResources({ resourcesDir: cfg.resourcesDir, packagesDir: cfg.packagesDir, clientPackagesDir: cfg.clientPackagesDir, log }));
  if (isCfxEnabled(cfg)) registerCfxEndpoints({ server, core: resources.core('fivem'), resources, cfg, version: VERSION });

  const addr = await server.listen(cfg.port, cfg.host);
  const host = { server, addr, cfg, resources, hub, auditEvents, beacon: null, mdns: null, images: null, timers: [], admin: null, rcon: null, webhooks: null, scheduler: null, cfxQuery: null };

  if (cfg.lanMode) {
    const fields = () => {
      const s = server.statusInfo(), http = server.httpAddress();
      return { sid: identity.fingerprint, name: s.name, motd: s.motd, port: addr.port, httpPort: http?.port || 0, players: s.players, max: s.maxPlayers, build: 0, mode: 'freeroam', flavor: s.flavor, pw: !!cfg.lanPassword, mods: s.modsCount, auth: server.lanAuth[0], plat: 'server' };
    };
    server.lan.fields = fields;
    if (cfg.lanBroadcast !== false) {
      host.beacon = createLanBeacon({ info: fields, log, ...beaconOpts });
      try { await host.beacon.start(); } catch (e) { log(`LAN beacon: ${e.message}`); host.beacon = null; }
    }
    if (cfg.mdns !== false) {
      host.mdns = createMdnsResponder({
        log, ...mdnsOpts,
        info: () => { const f = fields(); return { sid: f.sid, name: f.name, port: f.port, txt: { v: 1, sid: f.sid, name: f.name.slice(0, 40), motd: stripMotd(f.motd).slice(0, 80), players: f.players, max: f.max, proto: 2, build: f.build, mode: f.mode, flavor: f.flavor, pw: f.pw ? 1 : 0, mods: f.mods, auth: f.auth, plat: f.plat } }; },
      });
      if (!(await host.mdns.start())) host.mdns = null;
    }
    server.lan.beacon = host.beacon; server.lan.mdns = host.mdns;
  } else if (cfg.serverId && cfg.secret) {
    const sync = async () => { try { host.images = await syncServerImages({ dir: cfg.dir, dataDir: cfg.dataDir, serverId: cfg.serverId, secret: cfg.secret, accountUrl: cfg.accountUrl, fetch, log }); } catch (e) { log(`server images: ${e.message}`); } };
    sync();   // not waited for: a slow account server must not hold up the resources
    if (imagesEveryMs) { const t = setInterval(sync, imagesEveryMs); t.unref?.(); host.timers.push(t); }
  }

  // FiveM-style UDP getinfo/getstatus, only on an explicitly configured port.
  const qp = cfg.compat?.fivemQueryPort;
  if (isCfxEnabled(cfg) && Number.isInteger(qp)) {
    const core = resources.core('fivem');
    host.cfxQuery = createCfxQueryResponder({ log, getInfo: () => { const s = server.statusInfo(); return { hostname: s.name, clients: s.players, maxClients: s.maxPlayers, gametype: core.getConvar('gametype'), mapname: core.getConvar('mapname'), server: `CSO-Server ${VERSION}`, players: server.playerList(2) }; } });
    try { host.cfxQueryAddr = await host.cfxQuery.listen(qp, cfg.host); } catch (e) { log(`FiveM query port ${qp}: ${e.message}`); host.cfxQuery = null; }
  }

  const started = resources.startAll(Array.isArray(cfg.resources?.ensure) ? cfg.resources.ensure : null);
  if (started.started.length || started.failed.length) log(`resources: ${started.started.length} started${started.failed.length ? `, ${started.failed.length} failed (${started.failed.join(', ')})` : ''}`);

  // ---- Discord webhooks, scheduler ----
  host.webhooks = createWebhookNotifier({ url: cfg.webhooks?.url || '', events: cfg.webhooks?.events, chat: !!cfg.webhooks?.chat, fetch, log, serverName: () => server.statusInfo().name });
  const detachWebhooks = host.webhooks.attach(server, auditEvents);
  host.webhooks.event('start');
  server.ready();
  host.shutdown = async (reason = 'shutdown') => { log(`shutting down (${reason})`); if (onShutdown) return onShutdown(reason); return host.close(); };
  host.scheduler = createScheduler({ say: (t) => server.say(t), onRestart: () => host.shutdown('scheduled restart'), announcements: cfg.announcements || [], restart: cfg.restartSchedule, log });
  host.scheduler.start();

  // ---- RCON ----
  const rc = rconSettings(cfg);
  if (rc.enabled) {
    try {
      host.rcon = createRconServer({ password: rc.password, audit: server.audit, log, exec: async (cmd, ip) => { log(`rcon ${ip}> ${cmd}`); return (await runConsole(host, cmd, { by: `rcon ${ip}` })).join('\n'); } });
      host.rconAddr = await host.rcon.listen(rc.port, rc.host);
      log(`RCON on ${rc.host}:${host.rconAddr.port}`);
    } catch (e) { log(`RCON: ${e.message}`); host.rcon = null; }
  }

  // ---- web admin panel ----
  const ad = adminSettings(cfg);
  if (ad.enabled) {
    const auth = createAdminAuth({ dataDir: cfg.dataDir, log, secure: ad.secureCookie });
    const panel = createAdminPanel({ host, auth, hub, log });
    try {
      const a = await panel.listen(ad.port, ad.host);
      host.admin = { panel, auth, addr: a, url: `http://${a.address.includes(':') ? `[${a.address}]` : a.address}:${a.port}/` };
      log(`admin panel on ${host.admin.url}`);
      // Headless: nobody reads the log in time, and a token in a log file is a way in. The owner account is made on
      // the machine instead (cso-server admin create-owner), then picked up by a reload (SIGHUP) or a restart.
      if (auth.needsSetup()) {
        if (cfg.headless) log('admin panel: no accounts yet. Create the owner on this machine with: cso-server admin create-owner <username>, then reload (SIGHUP) or restart', 'warn');
        else auth.newSetupToken();
      }
    } catch (e) { log(`admin panel on ${ad.host}:${ad.port}: ${e.message} (set admin.port in server.json, or "admin": {"enabled": false})`); await panel.close().catch(() => {}); }
  }

  // Re-reads server.json (and server.properties, environment) and applies what can change while running.
  host.reloadConfig = async () => {
    const configPath = cfg.configFile && fs.existsSync(cfg.configFile) ? cfg.configFile : null;
    const { config: next } = loadConfig({ dir: cfg.dir, configPath, env });
    const { errors } = validateConfig(next);
    if (errors.length) throw new Error(errors.join('; '));
    server.setInfo({ name: next.name, description: next.description, rules: next.rules, tags: next.tags, language: next.language, maxPlayers: next.maxPlayers });
    server.setMotd(next.motd);
    if (typeof next.whitelist === 'boolean') server.moderation.setWhitelist(next.whitelist);
    host.scheduler.update({ announcements: next.announcements || [], restart: next.restartSchedule });
    host.webhooks.setUrl(next.webhooks?.url || '');
    host.webhooks.configure({ chat: !!next.webhooks?.chat, ...(next.webhooks?.events ? { events: next.webhooks.events } : {}) });
    server.setGameplay(gameplaySettings(next));
    host.admin?.auth.reload();   // accounts made with cso-server admin create-owner while running
    const restartNeeded = ['port', 'httpPort', 'host', 'lanMode', 'serverId', 'flavor'].filter((k) => JSON.stringify(next[k]) !== JSON.stringify(cfg[k]));
    for (const k of ['name', 'motd', 'description', 'rules', 'tags', 'language', 'maxPlayers', 'whitelist', 'announcements', 'restartSchedule', 'webhooks', 'gameplay']) cfg[k] = next[k];
    log(`config reloaded${restartNeeded.length ? ` (restart to apply: ${restartNeeded.join(', ')})` : ''}`);
    return { restartNeeded };
  };

  let closing = null;
  host.close = () => (closing ||= (async () => {
    for (const t of host.timers) clearInterval(t);
    // Tell joined players before their connections close (the notice needs a moment to leave the socket).
    if (server.list().length) { server.say('The server is shutting down.'); await new Promise((r) => setTimeout(r, 250)); }
    host.scheduler.stop();
    host.webhooks.event('stop');
    await host.webhooks.flush(1500);
    detachWebhooks(); host.webhooks.close();
    await Promise.all([host.admin?.panel.close(), host.rcon?.close(), host.cfxQuery?.close()]);
    await resources.close();
    await Promise.all([host.beacon?.stop(), host.mdns?.stop()]);
    await server.close();
    hub.close();
  })());
  return host;
}
