// cso-server import ragemp <folder> [--out <folder>] [--lan] [--no-copy] [--force]
//
// Reads a RAGE:MP server folder (conf.json, packages/, client_packages/), checks each package, and writes a
// community server folder: server.json (flavor "cso+mp-api"), packages/ and client_packages/ copied over, and
// migration-report.json. Statuses as for FiveM: compatible, partial, needs-port (C#, compiled add-ons, a refused
// conf.json), plus client notes (CEF browsers via mp.browsers are not shown by the game client yet).
import fs from 'node:fs';
import path from 'node:path';
import { loadMpConf } from '../resources/conf-mp.mjs';
import { inspectMpPackage } from '../resources/loader.mjs';
import { listFiles } from '../resources/manifest-fx.mjs';
import { STATUSES, summaryTable } from './fivem.mjs';
import { DEFAULT_ACCOUNT_URL } from '../defaults.mjs';

const readSmall = (abs, max = 1_048_576) => { try { const st = fs.statSync(abs); return st.size <= max ? fs.readFileSync(abs, 'utf8') : ''; } catch { return ''; } };
const scanJs = (dir, re) => listFiles(dir).filter((f) => /\.js$/i.test(f) && re.test(readSmall(path.join(dir, f))));

export function classifyMpPackage(info) {
  const reasons = [];
  if (info.flags.csharp) reasons.push('C# files');
  if (info.flags.native) reasons.push('compiled Node add-ons (.node)');
  if (reasons.length) return { status: 'needs-port', reasons };
  const partial = [];
  const browsers = scanJs(info.dir, /\bmp\.browsers\b/);
  if (browsers.length) partial.push(`mp.browsers (CEF) in ${browsers.slice(0, 3).join(', ')}`);
  const sql = scanJs(info.dir, /require\(\s*['"](mysql2?|pg|sqlite3|better-sqlite3|mongodb|mongoose)['"]\s*\)/);
  if (sql.length) partial.push(`database driver in ${sql.slice(0, 3).join(', ')} (npm packages are loaded from the package's node_modules)`);
  if (info.npmDependencies?.length && !fs.existsSync(path.join(info.dir, 'node_modules'))) partial.push(`npm dependencies not installed: ${info.npmDependencies.slice(0, 5).join(', ')}`);
  if (partial.length) return { status: 'partial', reasons: partial };
  return { status: 'compatible', reasons: ['JavaScript package'] };
}

function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`); }

export function importRagemp(src, { out = null, lan = false, copy = true, force = false, version = '', now = () => new Date() } = {}) {
  const srcAbs = path.resolve(src);
  if (!fs.existsSync(srcAbs)) throw new Error(`${srcAbs}: not found`);
  const conf = loadMpConf(srcAbs);
  const outDir = path.resolve(out || `${srcAbs.replace(/[\\/]+$/, '')}-cso`);
  if (outDir === srcAbs || (outDir.startsWith(srcAbs + path.sep) && copy)) throw new Error('--out must be a folder outside the RAGE:MP server folder');
  if (fs.existsSync(path.join(outDir, 'server.json')) && !force) throw new Error(`${path.join(outDir, 'server.json')} already exists (use --force to replace it)`);
  const pkgDir = path.join(srcAbs, 'packages'), clientDir = path.join(srcAbs, 'client_packages');
  const packages = [];
  if (fs.existsSync(pkgDir)) {
    for (const name of fs.readdirSync(pkgDir).sort()) {
      const dir = path.join(pkgDir, name);
      if (name.startsWith('.') || !fs.statSync(dir).isDirectory()) continue;
      if (!fs.existsSync(path.join(dir, 'index.js'))) {
        const cs = listFiles(dir).some((f) => /\.(cs|dll)$/i.test(f));
        packages.push({ name, path: `packages/${name}`, status: cs ? 'needs-port' : 'partial', reasons: [cs ? 'C# package' : 'no index.js (not loaded)'] });
        continue;
      }
      const info = inspectMpPackage(dir, { name });
      const c = classifyMpPackage(info);
      packages.push({ name, path: `packages/${name}`, status: c.status, reasons: c.reasons, npmDependencies: info.npmDependencies, diagnostics: info.diagnostics });
    }
  }
  const client = { present: fs.existsSync(clientDir), files: 0, browsers: [], csharp: false };
  if (client.present) {
    const files = listFiles(clientDir);
    client.files = files.length;
    client.browsers = scanJs(clientDir, /\bmp\.browsers\b/);
    client.csharp = files.some((f) => /\.(cs|dll)$/i.test(f));
  }
  const diagnostics = conf ? conf.diagnostics : [{ level: 'warn', code: 'no-conf', message: 'no conf.json: defaults used' }];
  const refused = !!conf?.refused;
  const s = conf?.settings || {};
  const serverJson = {
    name: (s.name || 'Imported RAGE:MP server').slice(0, 40), motd: '', description: '', rules: [], tags: [], language: (s.language || 'en').split(/[-_]/)[0].toLowerCase().slice(0, 8),
    ...(s.links ? { links: s.links } : {}),
    port: 7777, httpPort: 7778, maxPlayers: s.maxPlayers || 32,
    flavor: 'cso+mp-api', compat: { ragemp: true },
    ...(lan ? { lanMode: true, lanAuth: ['online', 'cert'], lanPassword: '' } : { lanMode: false, serverId: '', accountUrl: DEFAULT_ACCOUNT_URL }),
    ops: [], whitelist: false,
    mp: { ...(conf?.mp || {}), conf: conf?.raw ? Object.fromEntries(Object.entries(conf.raw).filter(([k]) => !['csharp', 'announce', 'bind'].includes(k))) : {} },
  };
  const report = {
    tool: 'cso-server import ragemp', version, generatedAt: now().toISOString(), source: srcAbs, confJson: conf?.file || null, outDir,
    summary: Object.fromEntries(STATUSES.map((st) => [st, packages.filter((p) => p.status === st).length])),
    conf: { settings: s, mp: conf?.mp || {}, refused, diagnostics },
    packages, clientPackages: client,
    next: [
      ...(refused ? ['conf.json turned on csharp: port the C# gamemode to JavaScript packages.'] : []),
      ...(lan ? [] : ['Add the server on your account page and put its id in server.json ("serverId") and the secret in CSO_SERVER_SECRET (or start it as a LAN server with --lan).']),
      ...(client.browsers.length ? ['mp.browsers (CEF pages) are not shown by the game client yet.'] : []),
      'Run: cso-server doctor, then cso-server start.',
    ],
  };
  fs.mkdirSync(outDir, { recursive: true });
  for (const d of ['mods', 'data', 'resources']) fs.mkdirSync(path.join(outDir, d), { recursive: true });
  if (copy) {
    const filter = (p) => path.basename(p) !== '.git';
    for (const p of packages) if (p.status !== 'escrowed') fs.cpSync(path.join(srcAbs, p.path), path.join(outDir, p.path), { recursive: true, force: true, filter });
    if (client.present) fs.cpSync(clientDir, path.join(outDir, 'client_packages'), { recursive: true, force: true, filter });
  }
  writeJson(path.join(outDir, 'server.json'), serverJson);
  writeJson(path.join(outDir, 'migration-report.json'), report);
  const lines = [
    `RAGE:MP server: ${srcAbs}${conf ? '' : ' (no conf.json)'}`,
    ...diagnostics.map((d) => `${d.level === 'error' ? 'ERROR' : d.level}: ${d.message}`),
    `Packages found: ${packages.length}; client_packages: ${client.present ? `${client.files} file(s)` : 'none'}`, '',
    ...summaryTable(packages), '',
    `Wrote ${path.join(outDir, 'server.json')} and ${path.join(outDir, 'migration-report.json')}${copy ? ', copied packages/ and client_packages/' : ''}.`,
    ...report.next.map((n) => `Next: ${n}`),
  ];
  return { outDir, report, serverJson, lines, refused };
}
