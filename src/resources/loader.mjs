// Finds the server resources in a server folder:
//
//   resources/<name>/resource.json                    a native resource (kind "cso")
//   resources/<name>/fxmanifest.lua | __resource.lua  a FiveM-format resource (kind "fivem"); [category] folders are
//                                                     searched too, like FiveM does
//   packages/<name>/index.js                          a RAGE:MP-format package (kind "ragemp")
//   client_packages/                                  RAGE:MP client files, served to players as they are
//
// Every resource's client files (client scripts, `files`, the NUI page) become a content root, so players download
// them through /mods/manifest.json. Server scripts are never served.
import fs from 'node:fs';
import path from 'node:path';
import { inspectFxResource, findFxManifest, expandGlobs, listFiles } from './manifest-fx.mjs';

export const NAME_RE = /^[A-Za-z0-9_.\-]{1,64}$/;
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// A native resource folder with resource.json:
//   {"name"?, "main"?: "server.js", "server"?: [globs], "client"?: [globs], "files"?: [globs], "dependencies"?: [], "config"?: {}}
export function inspectNativeResource(dir, { name = path.basename(dir) } = {}) {
  const diagnostics = [];
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(dir, 'resource.json'), 'utf8')); } catch (e) { throw new Error(`${path.join(dir, 'resource.json')}: ${e.message}`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${path.join(dir, 'resource.json')}: must be a JSON object`);
  const all = listFiles(dir);
  const arr = (v) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
  const serverPatterns = j.server !== undefined ? arr(j.server) : [j.main || 'server.js'];
  const server = expandGlobs(dir, serverPatterns, all), client = expandGlobs(dir, arr(j.client), all), files = expandGlobs(dir, arr(j.files), all);
  for (const p of [...server.missing, ...client.missing, ...files.missing]) diagnostics.push({ level: 'warn', code: 'missing-file', message: `${p}: no matching file` });
  return {
    name: j.name && NAME_RE.test(j.name) ? j.name : name, dir, kind: 'cso', manifest: j, config: j.config && typeof j.config === 'object' ? j.config : {},
    server: server.files.filter((f) => /\.c?js$/i.test(f)), client: client.files, shared: [], files: files.files,
    dependencies: arr(j.dependencies), flags: {}, diagnostics, description: String(j.description || ''), version: String(j.version || ''),
  };
}

// A RAGE:MP-format package folder: index.js is its entry.
export function inspectMpPackage(dir, { name = path.basename(dir) } = {}) {
  const diagnostics = [];
  const all = listFiles(dir);
  const flags = { csharp: all.some((f) => /\.(dll|cs)$/i.test(f)), native: all.some((f) => /\.node$/i.test(f)) };
  if (flags.csharp) diagnostics.push({ level: 'error', code: 'csharp', message: 'C# files are not supported' });
  if (flags.native) diagnostics.push({ level: 'error', code: 'native-addon', message: 'compiled Node add-ons (.node) are not loaded' });
  let deps = [];
  try { const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); deps = Object.keys(pj.dependencies || {}); } catch { /* no package.json */ }
  return { name, dir, kind: 'ragemp', server: ['index.js'], client: [], shared: [], files: [], dependencies: [], npmDependencies: deps, flags, diagnostics };
}

// Whether a resource can be run, and why not.
export function runnableOf(desc) {
  const f = desc.flags || {};
  if (desc.kind === 'fivem') {
    if (f.escrow) return { ok: false, reason: 'escrow-encrypted: ask its author for an unencrypted version' };
    const runs = [...desc.server, ...desc.shared].filter((s) => /\.(c?js|lua)$/i.test(s));   // JavaScript and Lua run
    const other = [...desc.server, ...desc.shared].filter((s) => !/\.(c?js|lua)$/i.test(s));
    if (!runs.length && other.length) return { ok: false, reason: f.csharp ? 'C# server scripts are not supported' : `can't run these server scripts: ${other.slice(0, 3).join(', ')}` };
    return { ok: true };
  }
  if (desc.kind === 'ragemp' && (f.csharp || f.native) && !fs.existsSync(path.join(desc.dir, 'index.js'))) return { ok: false, reason: 'no index.js' };
  return { ok: true };
}

// -> {resources: [desc], clientPackages: dir | null, diagnostics: [...]}
export function discoverResources({ resourcesDir = null, packagesDir = null, clientPackagesDir = null, log = () => {} } = {}) {
  const resources = [], diagnostics = [], names = new Map();
  const add = (desc) => {
    const key = desc.name.toLowerCase();
    if (names.has(key)) { diagnostics.push({ level: 'warn', code: 'duplicate', message: `${desc.dir}: another resource is already called ${desc.name} (${names.get(key)}); skipped` }); return; }
    if (!NAME_RE.test(desc.name)) { diagnostics.push({ level: 'warn', code: 'bad-name', message: `${desc.dir}: resource names use letters, digits, _ . - (up to 64)` }); return; }
    names.set(key, desc.dir);
    desc.runnable = runnableOf(desc);
    resources.push(desc);
  };
  const scan = (dir, depth) => {
    if (!isDir(dir) || depth > 4) return;
    for (const entry of fs.readdirSync(dir).sort()) {
      if (entry.startsWith('.')) continue;
      const sub = path.join(dir, entry);
      if (!isDir(sub)) continue;
      if (/^\[.*\]$/.test(entry)) { scan(sub, depth + 1); continue; }   // a category folder
      try {
        if (fs.existsSync(path.join(sub, 'resource.json'))) add(inspectNativeResource(sub));
        else if (findFxManifest(sub)) add(inspectFxResource(sub));
        else diagnostics.push({ level: 'info', code: 'not-a-resource', message: `${sub}: no resource.json or fxmanifest.lua; skipped` });
      } catch (e) { diagnostics.push({ level: 'error', code: 'bad-manifest', message: e.message }); log(`resources: ${e.message}`); }
    }
  };
  if (resourcesDir) scan(resourcesDir, 0);
  if (packagesDir && isDir(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir).sort()) {
      const sub = path.join(packagesDir, entry);
      if (entry.startsWith('.') || !isDir(sub)) continue;
      if (!fs.existsSync(path.join(sub, 'index.js'))) { diagnostics.push({ level: 'info', code: 'no-index', message: `${sub}: no index.js; skipped` }); continue; }
      add(inspectMpPackage(sub));
    }
  }
  return { resources, clientPackages: clientPackagesDir && isDir(clientPackagesDir) ? clientPackagesDir : null, diagnostics };
}

// The client files of a resource, relative to its folder (what players download).
export const clientFilesOf = (desc) => [...new Set([...(desc.client || []), ...(desc.shared || []), ...(desc.files || [])])];
