// Reads FiveM-style resource manifests (fxmanifest.lua, and the older __resource.lua) without running any Lua.
//
// A manifest is a list of declarative calls: `fx_version 'cerulean'`, `server_scripts { 'a.js', 'b/*.js' }`,
// `data_file 'TYPE' 'path'`. This module tokenizes that subset of Lua (strings, long strings, comments, tables,
// call chains) and turns it into a plain object. Anything else (if, function, local ...) is skipped and reported in
// the diagnostics, never executed.
//
// inspectFxResource(dir) also expands the file globs against the folder and flags what the community server can't
// run (or runs differently): Lua client scripts, NUI pages (ui_page), escrow-encrypted files ("FXAP" header or a .fxap file), C# assemblies, SQL
// driver dependencies and stream/ folders.
import fs from 'node:fs';
import path from 'node:path';

export const MANIFEST_FILES = Object.freeze(['fxmanifest.lua', '__resource.lua']);
export const FXAP_MAGIC = Buffer.from([0x46, 0x58, 0x41, 0x50]);   // "FXAP"
export const SQL_DRIVERS = Object.freeze(['oxmysql', 'mysql-async', 'ghmattimysql', 'mysql2', 'ox_lib-sql']);
const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'for', 'function', 'goto', 'if', 'in', 'local', 'not', 'or', 'repeat', 'return', 'then', 'until', 'while']);

// ---- tokenizer ----
// -> [{t: 'name'|'str'|'num'|'bool'|'nil'|'punct'|'other', v, line}]
export function tokenizeLua(src) {
  const s = String(src).replace(/^﻿/, '').replace(/^#![^\n]*/, '');
  const out = [];
  let i = 0, line = 1;
  const longBracket = (at) => {   // at points at '[': returns {level, start} or null
    const m = /^\[(=*)\[/.exec(s.slice(at, at + 64));
    return m ? { level: m[1].length, len: m[0].length } : null;
  };
  const readLong = (at, level, openLen) => {
    const close = `]${'='.repeat(level)}]`;
    const end = s.indexOf(close, at + openLen);
    const stop = end < 0 ? s.length : end;
    let body = s.slice(at + openLen, stop);
    if (body.startsWith('\r\n')) body = body.slice(2); else if (body.startsWith('\n')) body = body.slice(1);
    line += (s.slice(at, stop).match(/\n/g) || []).length;
    return { body, next: end < 0 ? s.length : end + close.length };
  };
  while (i < s.length) {
    const c = s[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && s[i + 1] === '-') {
      const lb = s[i + 2] === '[' ? longBracket(i + 2) : null;
      if (lb) { i = readLong(i + 2, lb.level, lb.len).next; continue; }
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1, v = '';
      while (j < s.length && s[j] !== c) {
        if (s[j] === '\n') break;   // unfinished string: stop at the line end
        if (s[j] === '\\') {
          const e = s[j + 1];
          const map = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', '"': '"', "'": "'", '\n': '\n' };
          if (e in map) { v += map[e]; j += 2; continue; }
          if (e === 'x') { v += String.fromCharCode(parseInt(s.slice(j + 2, j + 4), 16) || 0); j += 4; continue; }
          if (e === 'z') { j += 2; while (/\s/.test(s[j] || '')) j++; continue; }
          const d = /^\d{1,3}/.exec(s.slice(j + 1));
          if (d) { v += String.fromCharCode(Number(d[0]) & 0xff); j += 1 + d[0].length; continue; }
          v += e || ''; j += 2; continue;
        }
        v += s[j++];
      }
      out.push({ t: 'str', v, line });
      i = j + 1;
      continue;
    }
    if (c === '[') {
      const lb = longBracket(i);
      if (lb) { const r = readLong(i, lb.level, lb.len); out.push({ t: 'str', v: r.body, line }); i = r.next; continue; }
    }
    const num = /^(0[xX][0-9a-fA-F]+|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(s.slice(i, i + 64));
    if (num) { out.push({ t: 'num', v: Number(num[0]), line }); i += num[0].length; continue; }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i, i + 256));
    if (name) {
      const w = name[0];
      if (w === 'true' || w === 'false') out.push({ t: 'bool', v: w === 'true', line });
      else if (w === 'nil') out.push({ t: 'nil', v: null, line });
      else out.push({ t: KEYWORDS.has(w) ? 'kw' : 'name', v: w, line });
      i += w.length;
      continue;
    }
    if ('{}(),;=.[]'.includes(c)) { out.push({ t: 'punct', v: c, line }); i++; continue; }
    out.push({ t: 'other', v: c, line }); i++;
  }
  return out;
}

// ---- parser for the declarative subset ----
// -> {entries: [{key, args: [[...values], ...], line}], assigns: {name: value}, diagnostics: [...]}
export function parseLuaDeclarations(src) {
  const toks = tokenizeLua(src);
  const entries = [], assigns = {}, diagnostics = [];
  let i = 0;
  const peek = () => toks[i];
  const isP = (tok, v) => tok && tok.t === 'punct' && tok.v === v;
  function value() {
    const tok = toks[i];
    if (!tok) throw new Error('unexpected end');
    if (tok.t === 'str' || tok.t === 'num' || tok.t === 'bool' || tok.t === 'nil') { i++; return tok.v; }
    if (isP(tok, '{')) return table();
    if (tok.t === 'name') {   // a bare name used as a value (e.g. a variable): kept as its name
      i++;
      while (isP(peek(), '.') && toks[i + 1]?.t === 'name') i += 2;
      return { ref: tok.v };
    }
    throw new Error(`unexpected ${tok.v} on line ${tok.line}`);
  }
  function table() {
    i++;   // {
    const arr = [], map = {};
    let keyed = false;
    while (i < toks.length && !isP(peek(), '}')) {
      if (isP(peek(), ',') || isP(peek(), ';')) { i++; continue; }
      if (peek().t === 'name' && isP(toks[i + 1], '=')) { const k = peek().v; i += 2; map[k] = value(); keyed = true; continue; }
      if (isP(peek(), '[') && toks[i + 1] && isP(toks[i + 2], ']') && isP(toks[i + 3], '=')) { const k = String(toks[i + 1].v); i += 4; map[k] = value(); keyed = true; continue; }
      arr.push(value());
    }
    if (!isP(peek(), '}')) throw new Error('unclosed table');
    i++;
    return keyed ? Object.assign(map, arr.length ? { _: arr } : {}) : arr;
  }
  function callArgs() {
    const tok = peek();
    if (!tok) return null;
    if (tok.t === 'str') { i++; return [tok.v]; }
    if (isP(tok, '{')) return [table()];
    if (isP(tok, '(')) {
      i++;
      const args = [];
      while (i < toks.length && !isP(peek(), ')')) { if (isP(peek(), ',')) { i++; continue; } args.push(value()); }
      if (!isP(peek(), ')')) throw new Error('unclosed (');
      i++;
      return args;
    }
    return null;
  }
  while (i < toks.length) {
    const tok = toks[i];
    if (isP(tok, ';')) { i++; continue; }
    try {
      if (tok.t === 'name') {
        i++;
        if (isP(peek(), '=')) { i++; assigns[tok.v] = value(); continue; }
        const args = [];
        for (let a; (a = callArgs());) args.push(a);
        if (!args.length) { diagnostics.push({ level: 'warn', code: 'bare-name', message: `line ${tok.line}: "${tok.v}" is not a declaration; skipped` }); continue; }
        entries.push({ key: tok.v, args, line: tok.line });
        continue;
      }
      if (tok.t === 'kw') {
        diagnostics.push({ level: 'warn', code: 'non-declarative', message: `line ${tok.line}: Lua code ("${tok.v}") in the manifest is not run` });
        // Skip to the next line that starts with a name (a best-effort resync).
        const ln = tok.line;
        i++;
        while (i < toks.length && !(toks[i].line > ln && toks[i].t === 'name' && (i === 0 || toks[i - 1].line < toks[i].line))) i++;
        continue;
      }
      diagnostics.push({ level: 'warn', code: 'syntax', message: `line ${tok.line}: unexpected "${tok.v}"` });
      i++;
    } catch (e) {
      diagnostics.push({ level: 'warn', code: 'syntax', message: e.message });
      i++;
    }
  }
  return { entries, assigns, diagnostics };
}

const flat = (v) => (Array.isArray(v) ? v.flatMap(flat) : v && typeof v === 'object' && !('ref' in v) ? [...(v._ || []).flatMap(flat), ...Object.values(v).filter((x) => x !== v._).flatMap(flat)] : v == null || typeof v === 'object' ? [] : [String(v)]);
const LISTS = {
  server_script: 'serverScripts', server_scripts: 'serverScripts', client_script: 'clientScripts', client_scripts: 'clientScripts',
  shared_script: 'sharedScripts', shared_scripts: 'sharedScripts', file: 'files', files: 'files', dependency: 'dependencies', dependencies: 'dependencies',
  server_export: 'serverExports', server_exports: 'serverExports', export: 'exports', exports: 'exports', escrow_ignore: 'escrowIgnore',
  game: 'games', games: 'games', provide: 'provides',
};
const SINGLE = { fx_version: 'fxVersion', name: 'name', author: 'author', description: 'description', version: 'version', ui_page: 'uiPage', lua54: 'lua54', resource_manifest_version: 'resourceManifestVersion', node_version: 'nodeVersion', loadscreen: 'loadscreen', this_is_a_map: 'isMap', server_only: 'serverOnly' };

// -> the manifest as an object, with `diagnostics`.
export function parseFxManifest(src, { legacy = false } = {}) {
  const { entries, assigns, diagnostics } = parseLuaDeclarations(src);
  const m = { fxVersion: null, games: [], name: null, author: null, description: null, version: null, serverScripts: [], clientScripts: [], sharedScripts: [], files: [], dependencies: [], serverExports: [], exports: [], escrowIgnore: [], provides: [], uiPage: null, lua54: false, dataFiles: [], meta: {}, legacy: !!legacy, diagnostics };
  for (const e of entries) {
    const first = e.args[0] || [];
    if (LISTS[e.key]) { m[LISTS[e.key]].push(...first.flatMap(flat)); continue; }
    if (SINGLE[e.key]) {
      const v = first[0];
      m[SINGLE[e.key]] = e.key === 'lua54' ? v === 'yes' || v === true : v == null ? 'yes' : typeof v === 'object' ? flat(v).join(' ') : String(v);
      continue;
    }
    if (e.key === 'data_file') { m.dataFiles.push({ type: String(first[0] ?? ''), files: (e.args[1] || []).flatMap(flat) }); continue; }
    // Anything else is metadata: key 'value' [extra].
    const val = e.args.length === 1 && first.length === 1 ? first[0] : e.args.map((a) => (a.length === 1 ? a[0] : a));
    (m.meta[e.key] ||= []).push(val);
  }
  for (const [k, v] of Object.entries(assigns)) m.meta[k] = [v];
  m.game = m.games[0] || null;
  if (m.resourceManifestVersion) m.legacy = true;
  if (!m.legacy && !m.fxVersion) diagnostics.push({ level: 'warn', code: 'no-fx-version', message: 'fxmanifest.lua has no fx_version' });
  return m;
}

// ---- globs ----
export function globToRegExp(glob) {
  let re = '', i = 0;
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 3; } else { re += '.*'; i += 2; } continue; }
      re += '[^/]*'; i++; continue;
    }
    if (c === '?') { re += '[^/]'; i++; continue; }
    re += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c; i++;
  }
  return new RegExp(`^${re}$`, 'i');
}
const hasGlob = (p) => /[*?]/.test(p);

// Every file under dir (relative, "/"-separated), skipping .git and node_modules, at most `max`.
export function listFiles(dir, { max = 20_000, skip = ['.git', 'node_modules'] } = {}) {
  const out = [];
  const walk = (abs, rel, depth) => {
    if (depth > 24 || out.length >= max) return;
    let names;
    try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const d of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (skip.includes(d.name)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name, a = path.join(abs, d.name);
      let isDir = d.isDirectory(), isFile = d.isFile();
      if (d.isSymbolicLink()) { try { const st = fs.statSync(a); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; } }
      if (isDir) walk(a, r, depth + 1); else if (isFile) out.push(r);
      if (out.length >= max) return;
    }
  };
  walk(dir, '', 0);
  return out;
}

// patterns -> {files: [rel], missing: [pattern], external: ['@res/path']}, in pattern order, no duplicates.
export function expandGlobs(dir, patterns, all = null) {
  const files = [], missing = [], external = [], seen = new Set();
  const list = all || listFiles(dir);
  for (const raw of patterns) {
    const p = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
    if (p.startsWith('@')) { external.push(p); continue; }
    if (p.split('/').includes('..') || p.startsWith('/')) { missing.push(p); continue; }
    const hits = hasGlob(p) ? list.filter((f) => globToRegExp(p).test(f)) : list.filter((f) => f.toLowerCase() === p.toLowerCase());
    if (!hits.length) { missing.push(p); continue; }
    for (const f of hits) if (!seen.has(f)) { seen.add(f); files.push(f); }
  }
  return { files, missing, external };
}

export function isEscrowed(abs) {
  try {
    const fd = fs.openSync(abs, 'r');
    try { const b = Buffer.alloc(4); const n = fs.readSync(fd, b, 0, 4, 0); return n === 4 && b.equals(FXAP_MAGIC); } finally { fs.closeSync(fd); }
  } catch { return false; }
}

const readSmall = (abs, max = 1_048_576) => { try { const st = fs.statSync(abs); return st.size <= max ? fs.readFileSync(abs, 'utf8') : ''; } catch { return ''; } };
export const SQL_RE = /@(oxmysql|mysql-async|ghmattimysql)\/|exports\s*(?:\.|\[\s*['"])(oxmysql|mysql-async|ghmattimysql)|\bMySQL\.(?:Async|Sync|query|insert|update|scalar|single|prepare)\b/;

// The manifest file of a resource folder, or null.
export function findFxManifest(dir) {
  for (const f of MANIFEST_FILES) { const p = path.join(dir, f); if (fs.existsSync(p)) return p; }
  return null;
}

// A full look at a FiveM-format resource folder.
export function inspectFxResource(dir, { name = path.basename(dir) } = {}) {
  const manifestFile = findFxManifest(dir);
  if (!manifestFile) throw new Error(`${dir}: no fxmanifest.lua or __resource.lua`);
  const manifest = parseFxManifest(fs.readFileSync(manifestFile, 'utf8'), { legacy: path.basename(manifestFile) === '__resource.lua' });
  const diagnostics = [...manifest.diagnostics];
  const all = listFiles(dir);
  const exp = (list) => expandGlobs(dir, list, all);
  const server = exp(manifest.serverScripts), client = exp(manifest.clientScripts), shared = exp(manifest.sharedScripts);
  const extra = exp([...manifest.files, ...(manifest.uiPage ? [manifest.uiPage] : [])]);
  for (const [what, r] of [['server_script', server], ['client_script', client], ['shared_script', shared], ['file', extra]]) {
    for (const p of r.missing) diagnostics.push({ level: 'warn', code: 'missing-file', message: `${what} ${p}: no matching file` });
  }
  const external = [...server.external, ...client.external, ...shared.external, ...extra.external];
  const isLua = (f) => /\.lua$/i.test(f);
  const isCs = (f) => /\.(dll|cs)$/i.test(f);
  const lua = { server: server.files.filter(isLua).length, client: client.files.filter(isLua).length, shared: shared.files.filter(isLua).length };
  const csharp = [...server.files, ...client.files, ...shared.files].some(isCs);
  const escrowFiles = all.filter((f) => /\.fxap$/i.test(f) || (/\.(lua|js|ytd|ydr|yft|ymap|ytyp)$/i.test(f) && isEscrowed(path.join(dir, f))));
  const escrow = escrowFiles.length > 0;
  const deps = manifest.dependencies.map((d) => String(d).split('/')[0]).filter(Boolean);
  const sqlDrivers = new Set(deps.filter((d) => SQL_DRIVERS.includes(d.toLowerCase())));
  for (const p of external) { const m = /^@([^/]+)\//.exec(p); if (m && SQL_DRIVERS.includes(m[1].toLowerCase())) sqlDrivers.add(m[1]); }
  for (const f of [...server.files, ...shared.files]) {
    if (!/\.(js|lua)$/i.test(f) || escrowFiles.includes(f)) continue;
    const m = SQL_RE.exec(readSmall(path.join(dir, f)));
    if (m) sqlDrivers.add(m[1] || m[2] || 'MySQL');
  }
  const stream = all.filter((f) => f.toLowerCase().startsWith('stream/')).length;
  const flags = { lua, nui: manifest.uiPage || null, escrow, escrowFiles, csharp, sqlDrivers: [...sqlDrivers], stream, externalRefs: external, legacy: manifest.legacy };
  if (lua.server || lua.shared) diagnostics.push({ level: 'info', code: 'lua-server', message: `${lua.server + lua.shared} Lua server/shared script(s): run with the built-in Lua 5.4 runtime` });
  if (lua.client) diagnostics.push({ level: 'warn', code: 'lua-client', message: `${lua.client} Lua client script(s): game clients run JavaScript only` });
  if (manifest.uiPage) diagnostics.push({ level: 'warn', code: 'nui', message: `ui_page ${manifest.uiPage}: NUI pages are not shown by the game client yet` });
  if (escrow) diagnostics.push({ level: 'error', code: 'escrow', message: `${escrowFiles.length} escrow-encrypted file(s): only the author can provide a version that runs elsewhere` });
  if (csharp) diagnostics.push({ level: 'error', code: 'csharp', message: 'C# scripts are not supported' });
  if (sqlDrivers.size) diagnostics.push({ level: 'warn', code: 'sql', message: `uses ${[...sqlDrivers].join(', ')}: no SQL driver is built in; use the per-player data store or bring your own` });
  if (stream) diagnostics.push({ level: 'warn', code: 'stream', message: `${stream} file(s) in stream/: put the ones you have the rights to in mods/` });
  return {
    name, dir, kind: 'fivem', manifestFile, manifest,
    server: server.files, client: client.files, shared: shared.files, files: extra.files,
    dependencies: deps.filter((d) => !d.startsWith('/') && d !== ''), flags, diagnostics,
  };
}
