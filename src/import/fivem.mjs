// cso-server import fivem <folder> [--out <folder>] [--lan] [--no-copy] [--force]
//
// Reads a FiveM server folder (server.cfg and resources/), checks every resource, and writes a community server
// folder: server.json (flavor "cso+cfx-api"), the resources that can be used, and migration-report.json.
// Each resource gets one status:
//   compatible  JavaScript and/or Lua server code only; should run as it is
//   partial     runs, but some parts need work (Lua client scripts, a NUI page, an SQL driver, stream/ assets ...)
//   needs-port  its server code is C#: it has to be rewritten in JavaScript or Lua
//   escrowed    encrypted by the FiveM asset escrow: only its author can provide a version that runs elsewhere
// Secrets in server.cfg (license keys, API keys, database passwords) are never copied.
import fs from 'node:fs';
import path from 'node:path';
import { findFxManifest, inspectFxResource } from '../resources/manifest-fx.mjs';
import { stripMotd } from '../core/motd.mjs';
import { DEFAULT_ACCOUNT_URL } from '../defaults.mjs';

export const STATUSES = Object.freeze(['compatible', 'partial', 'needs-port', 'escrowed']);
const SECRET_RE = /(licen[cs]e_?key|secret|password|passwd|token|api_?key|webapikey|connection_?string|webhook|_key$)/i;

// One line of server.cfg -> tokens (double or single quotes group; # and // start a comment outside quotes).
export function tokenizeCfgLine(line) {
  const out = [];
  let i = 0;
  const s = String(line);
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#' || (c === '/' && s[i + 1] === '/')) break;
    if (c === '"' || c === "'") {
      const end = s.indexOf(c, i + 1);
      out.push(s.slice(i + 1, end < 0 ? s.length : end));
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    let j = i;
    while (j < s.length && !/\s/.test(s[j])) j++;
    out.push(s.slice(i, j));
    i = j;
  }
  return out;
}

// text: server.cfg; readExec(file) -> text of an exec'd file or null.
export function parseServerCfg(text, { readExec = () => null, depth = 0 } = {}) {
  const r = { hostname: '', projectName: '', projectDesc: '', maxClients: null, tags: [], locale: '', convars: {}, replicated: [], sets: {}, ensure: [], stopped: [], aces: [], principals: [], icon: null, ports: [], secretsLeftOut: [], notes: [], other: [] };
  const merge = (o) => {
    for (const k of ['hostname', 'projectName', 'projectDesc', 'locale', 'icon']) if (o[k]) r[k] = o[k];
    if (o.maxClients != null) r.maxClients = o.maxClients;
    if (o.tags.length) r.tags = o.tags;
    Object.assign(r.convars, o.convars); Object.assign(r.sets, o.sets);
    for (const k of ['replicated', 'aces', 'principals', 'ports', 'secretsLeftOut', 'notes', 'other']) r[k].push(...o[k]);
    for (const e of o.ensure) if (!r.ensure.includes(e)) r.ensure.push(e);
    for (const s of o.stopped) { r.ensure = r.ensure.filter((x) => x !== s); r.stopped.push(s); }
  };
  for (const raw of String(text).split(/\r?\n/)) {
    const t = tokenizeCfgLine(raw);
    if (!t.length) continue;
    const [cmd, ...a] = t;
    const c = cmd.toLowerCase();
    if (c === 'exec' && a[0]) {
      if (depth >= 5) { r.notes.push(`exec ${a[0]}: too deeply nested, skipped`); continue; }
      const sub = readExec(a[0]);
      if (sub == null) { r.notes.push(`exec ${a[0]}: file not found`); continue; }
      merge(parseServerCfg(sub, { readExec, depth: depth + 1 }));
      continue;
    }
    if (c === 'ensure' || c === 'start' || c === 'restart') { for (const n of a) if (!r.ensure.includes(n)) r.ensure.push(n); continue; }
    if (c === 'stop') { for (const n of a) { r.ensure = r.ensure.filter((x) => x !== n); r.stopped.push(n); } continue; }
    if (c === 'sv_hostname') { r.hostname = a.join(' '); continue; }
    if (c === 'sv_projectname') { r.projectName = a.join(' '); continue; }
    if (c === 'sv_projectdesc') { r.projectDesc = a.join(' '); continue; }
    if (c === 'sv_maxclients') { const n = parseInt(a[0], 10); if (Number.isFinite(n)) r.maxClients = n; continue; }
    if (c === 'load_server_icon') { r.icon = a[0] || null; continue; }
    if (c === 'endpoint_add_tcp' || c === 'endpoint_add_udp') { const m = /:(\d+)$/.exec(a[0] || ''); if (m) r.ports.push(Number(m[1])); continue; }
    if (c === 'add_ace') { r.aces.push({ principal: a[0], object: a[1], mode: a[2] || 'allow' }); continue; }
    if (c === 'add_principal') { r.principals.push({ child: a[0], parent: a[1] }); continue; }
    if (c === 'sv_licensekey' || c === 'sv_tebexsecret' || c === 'steam_webapikey') { r.secretsLeftOut.push(c); continue; }
    if (c === 'sv_master1' || c === 'sv_master2' || c === 'sv_master3') { r.notes.push(`${c}: ignored (this server never announces to outside master lists)`); continue; }
    if (c === 'sets' || c === 'set' || c === 'setr' || c === 'seta') {
      const [k, ...rest] = a;
      if (!k) continue;
      const v = rest.join(' ');
      if (c === 'sets' && k.toLowerCase() === 'tags') { r.tags = v.split(',').map((x) => x.trim()).filter(Boolean); continue; }
      if (c === 'sets' && k.toLowerCase() === 'locale') { r.locale = v; continue; }
      if (SECRET_RE.test(k) || /^mysql_connection_string$/i.test(k)) { r.secretsLeftOut.push(k); continue; }
      if (k.toLowerCase() === 'sv_hostname') { r.hostname = v; continue; }
      if (k.toLowerCase() === 'sv_projectname') { r.projectName = v; continue; }
      if (k.toLowerCase() === 'sv_projectdesc') { r.projectDesc = v; continue; }
      if (c === 'sets') { r.sets[k] = v; continue; }
      r.convars[k] = v;
      if (c === 'setr') r.replicated.push(k);
      continue;
    }
    if (c === 'onesync' || c === 'sv_enforcegamebuild' || c === 'sv_scripthookallowed' || c === 'sv_endpointprivacy' || c === 'sv_lan') { r.notes.push(`${c} ${a.join(' ')}: not used here`); continue; }
    r.other.push(raw.trim());
  }
  return r;
}

export function findServerCfg(src) {
  if (/\.cfg$/i.test(src) && fs.existsSync(src) && fs.statSync(src).isFile()) return path.resolve(src);
  for (const rel of ['server.cfg', 'server-data/server.cfg', 'txData/server.cfg']) {
    const p = path.join(src, rel);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Every FiveM-format resource under dir (category folders included). -> [{rel, dir}]
export function findFxResources(dir) {
  const out = [];
  const walk = (abs, rel, depth) => {
    if (depth > 5) return;
    let names;
    try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const d of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue;
      const a = path.join(abs, d.name), r = rel ? `${rel}/${d.name}` : d.name;
      if (findFxManifest(a)) out.push({ rel: r, dir: a, name: d.name });
      else if (/^\[.*\]$/.test(d.name) || depth === 0) walk(a, r, depth + 1);
    }
  };
  walk(dir, '', 0);
  return out;
}

// One resource's status and the reasons for it.
export function classifyFx(info) {
  const f = info.flags, reasons = [];
  const jsServer = [...info.server, ...info.shared].filter((s) => /\.c?js$/i.test(s)).length;
  const luaServer = f.lua.server + f.lua.shared;
  if (f.escrow) return { status: 'escrowed', reasons: [`${f.escrowFiles.length} encrypted file(s) (${f.escrowFiles.slice(0, 3).join(', ')}${f.escrowFiles.length > 3 ? ', ...' : ''})`] };
  if (f.csharp) reasons.push('C# scripts');
  if (reasons.length && !jsServer && !luaServer) return { status: 'needs-port', reasons };
  const partial = [...reasons];
  if (f.lua.client) partial.push(`${f.lua.client} Lua client script(s)`);
  if (f.nui) partial.push(`NUI page ${f.nui}`);
  if (f.sqlDrivers.length) partial.push(`SQL: ${f.sqlDrivers.join(', ')}`);
  if (f.stream) partial.push(`${f.stream} stream/ file(s) (not copied)`);
  if (f.externalRefs.length) partial.push(`uses files from other resources: ${f.externalRefs.slice(0, 3).join(', ')}`);
  const missing = info.diagnostics.filter((d) => d.code === 'missing-file').length;
  if (missing) partial.push(`${missing} listed file(s) missing`);
  if (partial.length) return { status: 'partial', reasons: partial };
  const kinds = [jsServer ? `${jsServer} JavaScript` : '', luaServer ? `${luaServer} Lua` : ''].filter(Boolean);
  return { status: 'compatible', reasons: [kinds.length ? `${kinds.join(' + ')} server script(s)` : 'no server code'] };
}

const pad = (s, n) => (String(s).length >= n ? `${String(s).slice(0, n - 1)}…` : String(s).padEnd(n));
export function summaryTable(resources) {
  const lines = [`${pad('RESOURCE', 28)} ${pad('STATUS', 12)} NOTES`];
  for (const r of resources) lines.push(`${pad(r.name, 28)} ${pad(r.status, 12)} ${r.reasons.join('; ')}${r.ensured ? '' : r.ensured === false ? ' (not ensured)' : ''}`);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, resources.filter((r) => r.status === s).length]));
  lines.push('', STATUSES.map((s) => `${counts[s]} ${s}`).join(', '));
  return lines;
}

const copyResource = (from, to) => fs.cpSync(from, to, {
  recursive: true, force: true, dereference: false,
  filter: (src) => { const b = path.basename(src); return b !== '.git' && !(b.toLowerCase() === 'stream' && fs.statSync(src).isDirectory() && path.dirname(src) === from) && !/\.fxap$/i.test(b); },
});

function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`); }

// -> {outDir, report, lines}
export function importFivem(src, { out = null, lan = false, copy = true, force = false, version = '', now = () => new Date() } = {}) {
  const srcAbs = path.resolve(src);
  if (!fs.existsSync(srcAbs)) throw new Error(`${srcAbs}: not found`);
  const cfgFile = findServerCfg(srcAbs);
  const base = cfgFile ? path.dirname(cfgFile) : srcAbs;
  const cfg = cfgFile ? parseServerCfg(fs.readFileSync(cfgFile, 'utf8'), { readExec: (f) => { const p = path.resolve(base, f); return p.startsWith(base) && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; } }) : parseServerCfg('');
  const resDir = [path.join(base, 'resources'), path.join(srcAbs, 'resources')].find((d) => fs.existsSync(d)) || null;
  const outDir = path.resolve(out || `${srcAbs.replace(/[\\/]+$/, '')}-cso`);
  if (outDir === srcAbs || outDir.startsWith(srcAbs + path.sep) && copy) throw new Error('--out must be a folder outside the FiveM server folder');
  if (fs.existsSync(path.join(outDir, 'server.json')) && !force) throw new Error(`${path.join(outDir, 'server.json')} already exists (use --force to replace it)`);

  const found = resDir ? findFxResources(resDir) : [];
  const resources = [];
  for (const r of found) {
    let info;
    try { info = inspectFxResource(r.dir, { name: r.name }); } catch (e) { resources.push({ name: r.name, path: r.rel, status: 'needs-port', reasons: [e.message], ensured: cfg.ensure.includes(r.name) }); continue; }
    const c = classifyFx(info);
    resources.push({
      name: r.name, path: r.rel, status: c.status, reasons: c.reasons, ensured: cfg.ensure.includes(r.name),
      fxVersion: info.manifest.fxVersion, legacy: info.manifest.legacy, scripts: { server: info.server, client: info.client, shared: info.shared }, files: info.files.length,
      flags: { lua: info.flags.lua, nui: info.flags.nui, escrow: info.flags.escrow, csharp: info.flags.csharp, sqlDrivers: info.flags.sqlDrivers, stream: info.flags.stream },
      dependencies: info.dependencies, diagnostics: info.diagnostics,
    });
  }
  const byName = new Map(resources.map((r) => [r.name, r]));
  const missingEnsured = cfg.ensure.filter((n) => !byName.has(n));
  const runnable = (r) => r.status === 'compatible' || r.status === 'partial';
  const ensure = cfg.ensure.filter((n) => byName.has(n) && runnable(byName.get(n)));

  const convars = {};
  for (const [k, v] of Object.entries(cfg.convars)) convars[k] = cfg.replicated.includes(k) ? { value: v, replicated: true } : v;
  const hostname = cfg.hostname || cfg.projectName || 'Imported FiveM server';
  const serverJson = {
    name: stripMotd(cfg.projectName || hostname).trim().slice(0, 40), motd: hostname.slice(0, 300), description: stripMotd(cfg.projectDesc).slice(0, 500),
    rules: [], tags: cfg.tags.map((t) => t.toLowerCase().slice(0, 24)).slice(0, 10), language: (cfg.locale || 'en').split(/[-_]/)[0].toLowerCase().slice(0, 8),
    port: 7777, httpPort: 7778, maxPlayers: Math.min(Math.max(cfg.maxClients || 32, 1), 1024),
    flavor: 'cso+cfx-api', compat: { fivem: true },
    ...(lan ? { lanMode: true, lanAuth: ['online', 'cert'], lanPassword: '' } : { lanMode: false, serverId: '', accountUrl: DEFAULT_ACCOUNT_URL }),
    ops: [], whitelist: false, convars, resources: { ensure },
  };
  const report = {
    tool: 'cso-server import fivem', version, generatedAt: now().toISOString(), source: srcAbs, serverCfg: cfgFile, outDir,
    summary: Object.fromEntries(STATUSES.map((s) => [s, resources.filter((r) => r.status === s).length])),
    server: { hostname, maxClients: cfg.maxClients, tags: cfg.tags, locale: cfg.locale, ensure: cfg.ensure, missingEnsured, convars: Object.keys(cfg.convars), replicated: cfg.replicated, secretsLeftOut: cfg.secretsLeftOut, ports: cfg.ports, icon: cfg.icon },
    admins: { aces: cfg.aces, principals: cfg.principals, note: 'FiveM identifiers (license, steam, discord) are not Car Stealing Online accounts. Give your staff roles with: cso-server op <account id> mod|admin|owner (console), or in the web admin panel.' },
    resources,
    notes: [...cfg.notes, ...(cfg.other.length ? [`${cfg.other.length} other server.cfg line(s) not used: ${cfg.other.slice(0, 5).join(' | ')}`] : [])],
    next: [
      ...(lan ? [] : ['Add the server on your account page and put its id in server.json ("serverId") and the secret in CSO_SERVER_SECRET (or start it as a LAN server with --lan).']),
      'Run: cso-server doctor, then cso-server start.',
      ...(resources.some((r) => r.status === 'needs-port') ? ['Port the needs-port (C#) resources to JavaScript or Lua (the FiveM-style functions are available to both).'] : []),
      ...(resources.some((r) => r.flags?.stream) ? ['stream/ folders were not copied: put the assets you have the rights to in mods/.'] : []),
    ],
  };

  fs.mkdirSync(outDir, { recursive: true });
  for (const d of ['mods', 'data', 'resources']) fs.mkdirSync(path.join(outDir, d), { recursive: true });
  if (copy) {
    for (const r of resources) {
      if (r.status === 'escrowed') continue;
      copyResource(path.join(resDir, r.path), path.join(outDir, 'resources', r.path));
    }
    if (cfg.icon) { const ic = path.resolve(base, cfg.icon); if (ic.startsWith(base) && fs.existsSync(ic)) fs.copyFileSync(ic, path.join(outDir, 'server-icon.png')); }
  }
  writeJson(path.join(outDir, 'server.json'), serverJson);
  writeJson(path.join(outDir, 'migration-report.json'), report);
  const lines = [
    `FiveM server: ${cfgFile || srcAbs}`, `Resources found: ${resources.length}${missingEnsured.length ? ` (ensured but not found: ${missingEnsured.join(', ')})` : ''}`, '',
    ...summaryTable(resources), '',
    ...(cfg.secretsLeftOut.length ? [`Left out (secrets): ${[...new Set(cfg.secretsLeftOut)].join(', ')}`] : []),
    `Wrote ${path.join(outDir, 'server.json')} and ${path.join(outDir, 'migration-report.json')}${copy ? `, copied ${resources.filter((r) => r.status !== 'escrowed').length} resource(s)` : ''}.`,
    ...report.next.map((n) => `Next: ${n}`),
  ];
  return { outDir, report, serverJson, lines };
}
