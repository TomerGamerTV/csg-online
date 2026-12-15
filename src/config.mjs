// Server configuration: defaults < server.properties < server.json < environment < command line.
//
// server.json is the main file (camelCase keys, see DEFAULTS). server.properties is the familiar key=value format
// (`max-players=32`, `motd=...`, `white-list=true`); both may exist, server.json wins. Paths in the config are
// relative to the server folder. initServerDir() writes a starter folder; syncServerImages() uploads
// server-icon.png / server-banner.png to the account server when they change.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateMotd } from './core/motd.mjs';
import { FLAVORS } from './core/status.mjs';
import { readJson, writeJsonAtomic } from './moderation/atomic.mjs';
import { validateWebhookUrl } from './admin/webhooks.mjs';
import { validateSchedule } from './admin/schedule.mjs';
import { LOG_FORMATS, LOG_DEFAULT_MAX_BYTES, LOG_DEFAULT_KEEP } from './log.mjs';
import { DEFAULT_ACCOUNT_URL } from './defaults.mjs';

export const DEFAULTS = Object.freeze({
  serverId: '', secret: '', accountUrl: DEFAULT_ACCOUNT_URL,
  host: '0.0.0.0', port: 7777, httpPort: 7778, adminPort: 0, publicAddrs: [],
  maxPlayers: 32, maxConnectionsPerIp: 4,
  name: '', motd: '', description: '', rules: [], tags: [], language: '', links: {},
  ops: [], trustStaff: true, whitelist: null, flavor: 'cso',
  lanMode: false, lanBroadcast: true, mdns: true, lanPassword: '', lanAuth: ['online', 'cert'], onlineMode: true,
  udpStatus: true, dataDir: 'data', modsDir: 'mods', resourcesDir: 'resources', banFile: '',
  // Resources, compatibility layers, host tools.
  packagesDir: 'packages', clientPackagesDir: 'client_packages',
  resources: {},        // {ensure: [names] | null (all), hangTimeoutMs, startTimeoutMs, restartOnHang, nodeBuiltins: [...]}
  compat: {},           // {fivem, ragemp, exposeIp, fivemQueryPort}
  convars: {},          // FiveM-style convars: {"name": "value" | {"value", "replicated"}}
  mp: {},               // RAGE:MP conf.json values ({gamemode, streamDistance, conf: {...}})
  admin: {},            // web admin panel: {enabled (true), host ("127.0.0.1"), port (40120)}
  rcon: {},             // Source RCON: {enabled (false), host ("127.0.0.1"), port (25575), password}
  webhooks: {},         // Discord: {url, events: [...], chat: false}
  announcements: [],    // [{text, everyMinutes, offsetMinutes}]
  restartSchedule: null,   // {times: ["04:00"], warnMinutes: [15, 5, 1]}
  gameplay: {},         // CSG Online in this server's sandbox (spec/PROTOCOL.md §7.1): {enabled (true), character ("copy" | "fresh")}
  // Running with nobody watching (VPS, Docker, systemd): no console, admin panel off unless admin.enabled is true,
  // SIGHUP reloads the config. Logs: "text" or "json" lines on stdout, and optionally a size-rotated file.
  headless: false, logFormat: 'text', logFile: '', logMaxBytes: LOG_DEFAULT_MAX_BYTES, logKeep: LOG_DEFAULT_KEEP,
});
export const ADMIN_DEFAULT_PORT = 40120, RCON_DEFAULT_PORT = 25575;
const NUMBERS = ['port', 'httpPort', 'adminPort', 'maxPlayers', 'maxConnectionsPerIp', 'logMaxBytes', 'logKeep'];
const BOOLS = ['trustStaff', 'whitelist', 'lanMode', 'lanBroadcast', 'mdns', 'onlineMode', 'udpStatus', 'headless'];
const LISTS = { rules: '|', tags: ',', ops: ',', lanAuth: ',', publicAddrs: ',' };
const OBJECTS = ['resources', 'compat', 'convars', 'mp', 'admin', 'rcon', 'webhooks', 'gameplay'];

export const ENV_MAP = Object.freeze({
  CSO_SERVER_ID: 'serverId', CSO_SERVER_SECRET: 'secret', CSO_ACCOUNT_URL: 'accountUrl', PORT: 'port', HTTP_PORT: 'httpPort',
  ADMIN_PORT: 'adminPort', HOST: 'host', PUBLIC_ADDRS: 'publicAddrs', MAX_PLAYERS: 'maxPlayers', MAX_CONNECTIONS_PER_IP: 'maxConnectionsPerIp',
  SERVER_NAME: 'name', MOTD: 'motd', DESCRIPTION: 'description', RULES: 'rules', TAGS: 'tags', LANGUAGE: 'language', OPS: 'ops',
  TRUST_STAFF: 'trustStaff', LAN_MODE: 'lanMode', LAN_BROADCAST: 'lanBroadcast', LAN_MDNS: 'mdns', LAN_PASSWORD: 'lanPassword', LAN_AUTH: 'lanAuth',
  ONLINE_MODE: 'onlineMode', WHITELIST: 'whitelist', FLAVOR: 'flavor', DATA_DIR: 'dataDir', MODS_DIR: 'modsDir', RESOURCES_DIR: 'resourcesDir',
  BAN_FILE: 'banFile', UDP_STATUS: 'udpStatus', PACKAGES_DIR: 'packagesDir', CLIENT_PACKAGES_DIR: 'clientPackagesDir',
  HEADLESS: 'headless', LOG_FORMAT: 'logFormat', LOG_FILE: 'logFile', LOG_MAX_BYTES: 'logMaxBytes', LOG_KEEP: 'logKeep',
});
// Environment variables for nested settings: [variable, section, key, type].
export const ENV_NESTED = Object.freeze([
  ['ADMIN_HOST', 'admin', 'host', 'string'], ['ADMIN_ENABLED', 'admin', 'enabled', 'bool'],
  ['RCON_ENABLED', 'rcon', 'enabled', 'bool'], ['RCON_HOST', 'rcon', 'host', 'string'], ['RCON_PORT', 'rcon', 'port', 'number'], ['RCON_PASSWORD', 'rcon', 'password', 'string'],
  ['DISCORD_WEBHOOK_URL', 'webhooks', 'url', 'string'], ['COMPAT_FIVEM', 'compat', 'fivem', 'bool'], ['COMPAT_RAGEMP', 'compat', 'ragemp', 'bool'],
  ['GAMEPLAY_ENABLED', 'gameplay', 'enabled', 'bool'], ['GAMEPLAY_CHARACTER', 'gameplay', 'character', 'string'],
]);
// server.properties keys for nested settings: key -> [section, key, type].
export const PROPERTIES_NESTED = Object.freeze({
  'gameplay-enabled': ['gameplay', 'enabled', 'bool'], 'gameplay-character': ['gameplay', 'character', 'string'],
});
export const PROPERTIES_MAP = Object.freeze({
  'server-id': 'serverId', 'server-secret': 'secret', 'account-url': 'accountUrl', 'server-ip': 'host', 'server-port': 'port', 'http-port': 'httpPort',
  'admin-port': 'adminPort', 'public-addrs': 'publicAddrs', 'max-players': 'maxPlayers', 'max-connections-per-ip': 'maxConnectionsPerIp',
  'server-name': 'name', motd: 'motd', description: 'description', rules: 'rules', tags: 'tags', language: 'language', ops: 'ops',
  'trust-staff': 'trustStaff', 'lan-mode': 'lanMode', 'lan-broadcast': 'lanBroadcast', 'lan-mdns': 'mdns', 'lan-password': 'lanPassword', 'lan-auth': 'lanAuth',
  'online-mode': 'onlineMode', 'white-list': 'whitelist', whitelist: 'whitelist', flavor: 'flavor', 'data-dir': 'dataDir', 'mods-dir': 'modsDir',
  'resources-dir': 'resourcesDir', 'udp-status': 'udpStatus', 'packages-dir': 'packagesDir', 'client-packages-dir': 'clientPackagesDir',
  headless: 'headless', 'log-format': 'logFormat', 'log-file': 'logFile', 'log-max-bytes': 'logMaxBytes', 'log-keep': 'logKeep',
});

// key=value lines; '#' and '!' start comments; '\n' in a value is a line break.
export function parseProperties(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const i = line.search(/[=:]/);
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/\\n/g, '\n');
  }
  return out;
}

function coerce(key, v) {
  if (v === undefined || v === null) return v;
  if (NUMBERS.includes(key)) { const n = Number(v); return Number.isFinite(n) ? n : NaN; }
  if (BOOLS.includes(key)) { if (typeof v === 'boolean') return v; const s = String(v).toLowerCase().trim(); return ['1', 'true', 'yes', 'on'].includes(s) ? true : ['0', 'false', 'no', 'off'].includes(s) ? false : null; }
  if (OBJECTS.includes(key)) return v && typeof v === 'object' && !Array.isArray(v) ? structuredClone(v) : {};
  if (key === 'announcements') return Array.isArray(v) ? structuredClone(v) : [];
  if (key === 'restartSchedule') return v && typeof v === 'object' ? structuredClone(v) : null;
  if (LISTS[key]) return (Array.isArray(v) ? v : String(v).split(LISTS[key])).map((x) => (typeof x === 'string' ? x.trim() : x)).filter((x) => x !== '');
  return v;
}

// -> {config, sources, dir}. Throws when server.json is not valid JSON (a typo must not silently mean defaults).
export function loadConfig({ dir = process.cwd(), configPath = null, env = process.env, overrides = {} } = {}) {
  const base = path.resolve(configPath ? path.dirname(path.resolve(dir, configPath)) : dir);
  const jsonFile = configPath ? path.resolve(dir, configPath) : path.join(base, 'server.json');
  const propsFile = path.join(base, 'server.properties');
  const sources = [];
  const cfg = structuredClone({ ...DEFAULTS });
  const apply = (obj, mapKey = (k) => k) => { for (const [k, v] of Object.entries(obj)) { const key = mapKey(k); if (key && key in DEFAULTS && v !== undefined) cfg[key] = coerce(key, v); } };
  if (fs.existsSync(propsFile)) {
    const props = parseProperties(fs.readFileSync(propsFile, 'utf8'));
    apply(props, (k) => PROPERTIES_MAP[k]);
    for (const [k, [section, key, type]] of Object.entries(PROPERTIES_NESTED)) if (props[k] !== undefined && props[k] !== '') cfg[section][key] = type === 'bool' ? coerce('lanMode', props[k]) : String(props[k]);
    sources.push(propsFile);
  }
  if (fs.existsSync(jsonFile)) {
    let j;
    try { j = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); } catch (e) { throw new Error(`${jsonFile}: ${e.message}`); }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${jsonFile}: must be a JSON object`);
    apply(j);
    sources.push(jsonFile);
  } else if (configPath) throw new Error(`${jsonFile}: not found`);
  const fromEnv = {};
  for (const [k, key] of Object.entries(ENV_MAP)) if (env[k] !== undefined && env[k] !== '') fromEnv[key] = env[k];
  const nested = ENV_NESTED.filter(([k]) => env[k] !== undefined && env[k] !== '');
  for (const [k, section, key, type] of nested) cfg[section][key] = type === 'bool' ? coerce('lanMode', env[k]) : type === 'number' ? Number(env[k]) : String(env[k]);
  if (Object.keys(fromEnv).length || nested.length) { apply(fromEnv); sources.push('environment'); }
  if (Object.keys(overrides).length) { apply(overrides); sources.push('command line'); }
  for (const k of ['dataDir', 'modsDir', 'resourcesDir', 'packagesDir', 'clientPackagesDir']) cfg[k] = path.resolve(base, cfg[k]);
  if (cfg.banFile) cfg.banFile = path.resolve(base, cfg.banFile);
  if (cfg.logFile) cfg.logFile = path.resolve(base, String(cfg.logFile));
  cfg.dir = base;
  cfg.configFile = jsonFile;
  return { config: cfg, sources, dir: base };
}

// The auth tiers a LAN server offers: the configured ones, without "online" when onlineMode is off.
export const effectiveLanAuth = (cfg) => (cfg.lanAuth || []).filter((t) => ['online', 'cert', 'guest'].includes(t) && (t !== 'online' || cfg.onlineMode !== false));

export function validateConfig(cfg) {
  const errors = [], warnings = [];
  for (const k of ['port', 'httpPort', 'adminPort']) if (!Number.isInteger(cfg[k]) || cfg[k] < 0 || cfg[k] > 65535) errors.push(`${k} must be a port number (0-65535)`);
  if (cfg.port && cfg.httpPort && cfg.port === cfg.httpPort) errors.push('port and httpPort must differ (both are TCP)');
  if (!Number.isInteger(cfg.maxPlayers) || cfg.maxPlayers < 1 || cfg.maxPlayers > 1024) errors.push('maxPlayers must be 1-1024');
  if (!Number.isInteger(cfg.maxConnectionsPerIp) || cfg.maxConnectionsPerIp < 1) errors.push('maxConnectionsPerIp must be at least 1');
  for (const k of BOOLS) if (cfg[k] === null && k !== 'whitelist') errors.push(`${k} must be true or false`);
  if (!FLAVORS.includes(cfg.flavor)) errors.push(`flavor must be one of ${FLAVORS.join(', ')}`);
  const motd = validateMotd(String(cfg.motd ?? ''));
  if (!motd.ok) errors.push(motd.error);
  if (String(cfg.name).length > 40) warnings.push('name is cut to 40 characters');
  if (cfg.rules.length > 20) warnings.push('only the first 20 rules are used');
  if (cfg.lanMode) {
    const tiers = effectiveLanAuth(cfg);
    if (!tiers.length) errors.push('lanAuth allows no way to join (online, cert, guest; "online" needs onlineMode)');
    for (const t of cfg.lanAuth) if (!['online', 'cert', 'guest'].includes(t)) errors.push(`lanAuth: unknown tier ${t}`);
    if (tiers.includes('guest') && !cfg.lanPassword) warnings.push('guests can join without a password: anyone on your network can get in');
  } else {
    if (cfg.onlineMode === false) errors.push('onlineMode false is only for LAN servers (set lanMode true)');
    if (!/^s[0-9a-f]{16}$/.test(String(cfg.serverId || ''))) errors.push('serverId: the id from your account page (s + 16 hex), or set lanMode true for a LAN server');
    if (!cfg.secret || String(cfg.secret).length < 32) errors.push('secret: the server secret shown when you added the server (keep it out of shared files; CSO_SERVER_SECRET works)');
  }
  if (!/^https?:\/\//.test(String(cfg.accountUrl))) errors.push('accountUrl must start with https://');
  // ---- resources, compatibility layers, host tools ----
  const admin = adminSettings(cfg), rcon = rconSettings(cfg);
  if (admin.enabled) {
    if (!Number.isInteger(admin.port) || admin.port < 0 || admin.port > 65535) errors.push('admin.port must be a port number');
    if (!isLoopback(admin.host)) warnings.push(`the admin panel listens on ${admin.host}: anyone who can reach that address sees the sign-in page. Keep it on 127.0.0.1 and use an SSH tunnel or a reverse proxy with HTTPS.`);
    if (admin.port && [cfg.port, cfg.httpPort].includes(admin.port)) errors.push('admin.port must differ from port and httpPort');
  }
  if (rcon.enabled) {
    if (String(rcon.password || '').length < 8) errors.push('rcon.password: at least 8 characters (RCON_PASSWORD works)');
    if (!Number.isInteger(rcon.port) || rcon.port < 1 || rcon.port > 65535) errors.push('rcon.port must be a port number');
    if (!isLoopback(rcon.host)) warnings.push(`RCON listens on ${rcon.host}: RCON sends its password unencrypted; prefer 127.0.0.1 and an SSH tunnel`);
  }
  const wh = validateWebhookUrl(cfg.webhooks?.url || '');
  if (!wh.ok) errors.push(`webhooks.url: ${wh.error}`);
  errors.push(...validateSchedule({ announcements: cfg.announcements, restart: cfg.restartSchedule }));
  if (cfg.compat?.exposeIp === true) warnings.push('compat.exposeIp shows player IP addresses to resources and in /players.json');
  const qp = cfg.compat?.fivemQueryPort;
  if (qp !== undefined && qp !== null && (!Number.isInteger(qp) || qp < 0 || qp > 65535)) errors.push('compat.fivemQueryPort must be a port number');
  if (cfg.resources?.ensure != null && !Array.isArray(cfg.resources.ensure)) errors.push('resources.ensure must be a list of resource names');
  const gp = cfg.gameplay || {};
  if (gp.enabled !== undefined && typeof gp.enabled !== 'boolean') errors.push('gameplay.enabled must be true or false');
  if (gp.character !== undefined && !['copy', 'fresh'].includes(gp.character)) errors.push('gameplay.character must be "copy" (start from the player\'s own character) or "fresh" (a new character)');
  if (!LOG_FORMATS.includes(cfg.logFormat)) errors.push(`logFormat must be ${LOG_FORMATS.join(' or ')}`);
  if (!Number.isInteger(cfg.logMaxBytes) || cfg.logMaxBytes < 4096) errors.push('logMaxBytes must be a whole number of bytes, at least 4096');
  if (!Number.isInteger(cfg.logKeep) || cfg.logKeep < 0 || cfg.logKeep > 50) errors.push('logKeep must be 0-50 (old log files kept)');
  return { errors, warnings };
}

// Warnings that matter when nobody watches the server (cso-server doctor and a headless start print them).
// -> [{level: 'warn', what, detail}]
export function headlessWarnings(cfg, { env = process.env, adminAccounts = null } = {}) {
  const out = [];
  const warn = (what, detail) => out.push({ level: 'warn', what, detail });
  // An exposed panel or RCON, and RCON without a password, are already validateConfig warnings and errors.
  if (cfg.headless && adminSettings(cfg).enabled && adminAccounts === 0) warn('admin panel has no accounts', 'create the owner with: cso-server admin create-owner <username> (the setup token is not printed in headless mode)');
  const rcon = rconSettings(cfg);
  if (rcon.enabled && rcon.password && rcon.password.length < 16) warn('RCON password is short', 'use at least 16 random characters: RCON passwords can be guessed by anyone who reaches the port');
  if (cfg.headless && (env.CONSOLE === '1')) warn('console', 'CONSOLE=1 is ignored in headless mode (use RCON or the admin panel)');
  if (cfg.headless && process.platform !== 'win32') {
    try { if (fs.statSync(cfg.dataDir).mode & 0o007) warn(`data folder ${cfg.dataDir}`, 'every user on this machine can read it (admin accounts, bans, keys): chmod o-rwx it'); } catch {}
  }
  if (!cfg.lanMode && cfg.secret && !env.CSO_SERVER_SECRET) warn('server secret in a config file', 'move it to the CSO_SERVER_SECRET environment variable (systemd EnvironmentFile, Docker env_file) and keep the file out of backups you share');
  if (cfg.headless && cfg.restartSchedule) warn('scheduled restarts', 'the server exits with code 75 at a restart time: make sure the service manager restarts it (systemd: RestartForceExitStatus=75; Docker: restart: unless-stopped)');
  if (cfg.logFile) {
    try { fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true }); fs.accessSync(path.dirname(cfg.logFile), fs.constants.W_OK); } catch (e) { out.push({ level: 'FAIL', what: `log file ${cfg.logFile}`, detail: e.message }); }
  }
  return out;
}

export const isLoopback = (h) => ['127.0.0.1', '::1', 'localhost'].includes(String(h || '').toLowerCase()) || /^127\./.test(String(h || ''));
// The admin panel's effective settings: on by default (off by default when headless), on 127.0.0.1:40120 (ADMIN_PORT / adminPort also set the port).
export function adminSettings(cfg) {
  const a = cfg.admin || {};
  const port = a.port !== undefined ? Number(a.port) : cfg.adminPort ? Number(cfg.adminPort) : ADMIN_DEFAULT_PORT;
  // Headless servers keep it off unless admin.enabled (or ADMIN_ENABLED) is explicitly true.
  const enabled = cfg.headless ? a.enabled === true : a.enabled !== false;
  return { enabled, host: String(a.host || '127.0.0.1'), port, secureCookie: a.secureCookie === true };
}
// CSG Online in this server's sandbox (spec/PROTOCOL.md §7.1): on by default, characters copied from the player's own.
export function gameplaySettings(cfg) {
  const g = cfg.gameplay || {};
  return { enabled: g.enabled !== false, character: g.character === 'fresh' ? 'fresh' : 'copy' };
}
export function rconSettings(cfg) {
  const r = cfg.rcon || {};
  return { enabled: r.enabled === true, host: String(r.host || '127.0.0.1'), port: r.port !== undefined ? Number(r.port) : RCON_DEFAULT_PORT, password: String(r.password || '') };
}

// Writes some top-level keys into server.json (keeping everything else). -> the file written.
export function updateServerJson(file, patch) {
  let j = {};
  if (fs.existsSync(file)) { j = JSON.parse(fs.readFileSync(file, 'utf8')); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${file}: must be a JSON object`); }
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && j[k] && typeof j[k] === 'object' && !Array.isArray(j[k])) j[k] = { ...j[k], ...v };
    else j[k] = v;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(j, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

// The createServer options for a loaded config.
export function serverOptions(cfg) {
  return {
    serverId: cfg.serverId || undefined, secret: cfg.secret || null, accountUrl: cfg.accountUrl, lanMode: !!cfg.lanMode, lanAuth: effectiveLanAuth(cfg),
    password: cfg.lanPassword || null, maxPlayers: cfg.maxPlayers, perIp: cfg.maxConnectionsPerIp, name: cfg.name, motd: cfg.motd,
    description: cfg.description, rules: cfg.rules, tags: cfg.tags, language: cfg.language, ops: cfg.ops, trustStaff: cfg.trustStaff !== false,
    whitelist: typeof cfg.whitelist === 'boolean' ? cfg.whitelist : undefined, flavor: cfg.flavor, publicAddrs: cfg.publicAddrs,
    dataDir: cfg.dataDir, banFile: cfg.banFile || null, httpPort: cfg.httpPort || null, udpStatus: cfg.udpStatus !== false,
    gameplay: gameplaySettings(cfg),
  };
}

const STARTER_README = `Car Stealing Online community server
=====================================

server.json         your settings (name, MOTD, rules, ports, LAN or public)
server-icon.png     optional, 256x256 PNG, shown in the server browser (public servers)
server-banner.png   optional, PNG up to 2 MB, shown for promoted servers
mods/               files players download when they join (models, textures, meta files...)
resources/          server resources (scripts that run on the server)
data/               bans, mutes, warnings, whitelist, operators, player records, audit log, admin accounts. Back it up.
packages/           (optional) RAGE:MP-style server packages; client_packages/ their client files

The web admin panel runs on http://127.0.0.1:40120 (only this machine). On the first start the console prints a
one-time setup token: open the panel, enter it, and create your owner account.

Public server: add it at ${DEFAULT_ACCOUNT_URL}/account (Your community servers), then put the id in
server.json ("serverId") and the secret in the CSO_SERVER_SECRET environment variable.
LAN server: set "lanMode": true. Players on your network find it in the LAN list.

Gameplay: on a public server, players play CSG Online in this server's own sandbox: a copy of their character
("gameplay": {"character": "copy"}) or a new one ("fresh"). Their official character and money are never touched.
"gameplay": {"enabled": false} turns it off; "wipe-sandbox confirm" in the console deletes every sandbox character.

On a VPS, in Docker or under systemd: cso-server start --headless (no console, the admin panel off unless
"admin": {"enabled": true}, owner account made with: cso-server admin create-owner <name>).

Commands:
  cso-server start      run the server (type "help" in its console)
  cso-server status     is it up? (exit 0 when it answers)
  cso-server doctor     check the setup before you go live
  cso-server import fivem <folder>    bring over a FiveM server (server.cfg, resources)
  cso-server import ragemp <folder>   bring over a RAGE:MP server (conf.json, packages)
`;

// Creates a starter server folder. Existing files are kept unless force. -> {created, kept}.
export function initServerDir(dir, { lan = false, name = '', port = 7777, httpPort = null, force = false } = {}) {
  const created = [], kept = [];
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['mods', 'resources', 'data']) {
    const p = path.join(dir, d);
    if (fs.existsSync(p)) kept.push(p); else { fs.mkdirSync(p, { recursive: true, mode: d === 'data' ? 0o750 : 0o777 }); created.push(p); }
  }
  const starter = {
    name: name || (lan ? 'My LAN server' : 'My server'), motd: lan ? '&aLAN freeroam' : '&aWelcome!', description: '',
    rules: ['Be respectful'], tags: [], language: 'en',
    port, httpPort: httpPort ?? port + 1, maxPlayers: lan ? 16 : 32,
    lanMode: !!lan, lanAuth: ['online', 'cert'], lanPassword: '',
    ...(lan ? {} : { serverId: '', accountUrl: DEFAULTS.accountUrl, gameplay: { enabled: true, character: 'copy' } }),
    ops: [], whitelist: false, flavor: 'cso',
  };
  const files = { 'server.json': `${JSON.stringify(starter, null, 2)}\n`, 'README-HOST.txt': STARTER_README };
  for (const [f, body] of Object.entries(files)) {
    const p = path.join(dir, f);
    if (fs.existsSync(p) && !force) { kept.push(p); continue; }
    fs.writeFileSync(p, body);
    created.push(p);
  }
  return { created, kept };
}

// ---- server icon and banner ----
export const IMAGES = Object.freeze({ icon: { file: 'server-icon.png', max: 256 * 1024 }, banner: { file: 'server-banner.png', max: 2 * 1024 * 1024 } });
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
// -> {ok, bytes, sha256} or {ok:false, error}; null when the file isn't there.
export function checkImage(dir, kind) {
  const spec = IMAGES[kind], file = path.join(dir, spec.file);
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  if (bytes.length > spec.max) return { ok: false, file, error: `${spec.file} is over ${spec.max / 1024} KiB` };
  if (!bytes.subarray(0, 8).equals(PNG)) return { ok: false, file, error: `${spec.file} is not a PNG` };
  return { ok: true, file, bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
// Uploads each image whose SHA-256 differs from the last upload (remembered in data/images.json).
// -> {icon, banner}: 'uploaded' | 'unchanged' | 'missing' | 'invalid' | 'failed'.
export async function syncServerImages({ dir, dataDir, serverId, secret, accountUrl = DEFAULTS.accountUrl, fetch = globalThis.fetch, log = () => {} }) {
  const out = {};
  if (!serverId || !secret) return { icon: 'missing', banner: 'missing' };
  const stateFile = path.join(dataDir, 'images.json');
  let state = {};
  try { state = readJson(stateFile, {}); } catch { state = {}; }
  for (const kind of Object.keys(IMAGES)) {
    const img = checkImage(dir, kind);
    if (!img) { out[kind] = 'missing'; continue; }
    if (!img.ok) { out[kind] = 'invalid'; log(img.error); continue; }
    if (state[kind] === img.sha256) { out[kind] = 'unchanged'; continue; }
    try {
      const r = await fetch(`${String(accountUrl).replace(/\/+$/, '')}/cso/servers/image/${kind}`, { method: 'PUT', headers: { authorization: `Bearer ${secret}`, 'content-type': 'image/png' }, body: img.bytes });
      if (!r.ok) { out[kind] = 'failed'; log(`${IMAGES[kind].file}: upload refused (${r.status})`); continue; }
      state[kind] = img.sha256;
      out[kind] = 'uploaded';
    } catch (e) { out[kind] = 'failed'; log(`${IMAGES[kind].file}: ${e.message}`); }
  }
  try { writeJsonAtomic(stateFile, state); } catch (e) { log(`images.json: ${e.message}`); }
  return out;
}
