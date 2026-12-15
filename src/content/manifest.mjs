// The mods / content pack manifest (spec/PROTOCOL.md §5): every file under mods/ (plus any extra roots, such as a
// resource's client files) that passes the path and extension rules, with its size and SHA-256.
//
// Manifest hash: SHA-256 (hex) over the files sorted by path, one line each: "<path>\t<size>\t<sha256>\n".
// Empty when there are no files. Paths are NFC, "/"-separated, relative to their root (plus the root's prefix).
// A file under optional/ is listed with required:false. Rejected files are reported, never served.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ALLOWED_EXT = Object.freeze(['.meta', '.xml', '.json', '.ytd', '.ydr', '.yft', '.ybn', '.ymap', '.ytyp', '.ymt',
  '.ycd', '.awc', '.oac', '.dat', '.gxt2', '.rpf', '.js', '.css', '.html', '.png', '.webp', '.jpg', '.ogg', '.wav']);
export const FORBIDDEN_EXT = Object.freeze(['.exe', '.dll', '.so', '.dylib', '.asi', '.bat', '.cmd', '.sh', '.ps1', '.vbs', '.jar', '.apk', '.ipa', '.wasm']);
const MAX_FILES = 20_000, MAX_DEPTH = 32, MAX_PATH = 260;

// null when a manifest path is acceptable, otherwise the reason.
export function validateModPath(rel) {
  if (typeof rel !== 'string' || !rel) return 'empty';
  if (rel.length > MAX_PATH) return 'too-long';
  if (/[\u0000-\u001f\u007f]/.test(rel)) return 'control-chars';
  if (rel.includes('\\')) return 'backslash';
  if (rel.startsWith('/')) return 'absolute';
  if (/^[a-zA-Z]:/.test(rel)) return 'drive-letter';
  const segs = rel.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return 'traversal';
  if (rel !== rel.normalize('NFC')) return 'not-nfc';
  const ext = path.posix.extname(rel).toLowerCase();
  // Forbidden is checked on every dotted part, so "cheat.dll.meta" style double extensions are caught too.
  const base = segs[segs.length - 1].toLowerCase();
  if (FORBIDDEN_EXT.some((f) => base.endsWith(f) || base.includes(`${f}.`))) return 'forbidden-extension';
  if (!ALLOWED_EXT.includes(ext)) return 'extension';
  return null;
}

export function manifestHash(files) {
  if (!files.length) return '';
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\t${f.size}\t${f.sha256}\n`);
  return h.digest('hex');
}

const hashFile = (abs) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(abs).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
});

// roots: [{dir, prefix: '', include: Set of root-relative paths | null (everything)}]. Returns {files: [{path, abs, size, sha256, side, required}], rejected: [{path, reason}]}.
export async function scanRoots(roots, { cache = new Map() } = {}) {
  const files = [], rejected = [], lower = new Map();
  for (const { dir, prefix = '', include = null } of roots) {
    if (!dir || !fs.existsSync(dir)) continue;
    const realRoot = fs.realpathSync(dir);
    const visited = new Set();
    async function walk(absDir, relDir, depth) {
      if (depth > MAX_DEPTH) { rejected.push({ path: relDir, reason: 'too-deep' }); return; }
      const real = fs.realpathSync(absDir);
      if (visited.has(real)) return;   // a symlink loop
      visited.add(real);
      const names = fs.readdirSync(absDir).sort();
      for (const name of names) {
        const abs = path.join(absDir, name);
        const rel = `${prefix}${relDir ? `${relDir}/` : ''}${name.normalize('NFC')}`;
        let st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) {
          let target;
          try { target = fs.realpathSync(abs); } catch { rejected.push({ path: rel, reason: 'broken-symlink' }); continue; }
          if (target !== realRoot && !target.startsWith(realRoot + path.sep)) { rejected.push({ path: rel, reason: 'symlink-escape' }); continue; }
          st = fs.statSync(target);
        }
        if (st.isDirectory()) { await walk(abs, rel.slice(prefix.length), depth + 1); continue; }
        if (!st.isFile()) { rejected.push({ path: rel, reason: 'not-a-file' }); continue; }
        if (name.startsWith('.')) continue;   // dotfiles (.DS_Store, .gitkeep) are skipped quietly
        if (include && !include.has(rel.slice(prefix.length))) continue;   // a root limited to some files (a resource's client files)
        const why = validateModPath(rel);
        if (why) { rejected.push({ path: rel, reason: why }); continue; }
        const key = rel.toLowerCase();
        if (lower.has(key)) { rejected.push({ path: rel, reason: `case-collision with ${lower.get(key)}` }); continue; }
        if (files.length >= MAX_FILES) { rejected.push({ path: rel, reason: 'too-many-files' }); continue; }
        lower.set(key, rel);
        const ck = `${abs}\0${st.size}\0${st.mtimeMs}`;
        const sha256 = cache.get(ck) || await hashFile(abs);
        cache.set(ck, sha256);
        files.push({ path: rel, abs, size: st.size, mtimeMs: st.mtimeMs, sha256, side: 'client', required: !rel.startsWith('optional/') });
      }
    }
    await walk(dir, '', 0);
  }
  return { files, rejected };
}

// The content a server offers. extraRoots: more [{dir, prefix}] (resources' client files).
export function createContentStore({ modsDir = null, serverId = '', extraRoots = [], urlBase = '/mods/files/' } = {}) {
  const cache = new Map();
  let byPath = new Map(), manifest = { v: 1, serverId, hash: '', totalBytes: 0, files: [] }, rejected = [];
  const roots = () => [{ dir: modsDir, prefix: '' }, ...extraRoots];
  return {
    async scan() {
      const r = await scanRoots(roots(), { cache });
      byPath = new Map(r.files.map((f) => [f.path, f]));
      rejected = r.rejected;
      const files = [...r.files].sort((a, b) => (a.path < b.path ? -1 : 1))
        .map((f) => ({ path: f.path, url: `${urlBase}${f.path.split('/').map(encodeURIComponent).join('/')}`, size: f.size, sha256: f.sha256, side: f.side, required: f.required }));
      manifest = { v: 1, serverId, hash: manifestHash(files), totalBytes: files.reduce((n, f) => n + f.size, 0), files };
      return manifest;
    },
    // include: only these root-relative paths (a resource's client files, never its server scripts).
    addRoot(dir, prefix = '', include = null) { const r = { dir, prefix, include: include ? new Set(include) : null }; extraRoots.push(r); return () => { const i = extraRoots.indexOf(r); if (i >= 0) extraRoots.splice(i, 1); }; },
    setServerId(id) { serverId = id; manifest = { ...manifest, serverId: id }; },
    manifest: () => manifest,
    rejected: () => rejected,
    lookup: (rel) => byPath.get(String(rel).normalize('NFC')) || null,
    stats: () => ({ count: manifest.files.length, bytes: manifest.totalBytes, hash: manifest.hash, hasScripts: manifest.files.some((f) => f.path.toLowerCase().endsWith('.js')) }),
  };
}
