// Small helpers shared by the compatibility layers.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Jenkins one-at-a-time hash of the lower-cased name, as an unsigned 32-bit number (model and event name hashes).
export function joaat(str) {
  let h = 0;
  for (const b of Buffer.from(String(str).toLowerCase(), 'utf8')) {
    h = (h + b) >>> 0;
    h = (h + (h << 10)) >>> 0;
    h = (h ^ (h >>> 6)) >>> 0;
  }
  h = (h + (h << 3)) >>> 0;
  h = (h ^ (h >>> 11)) >>> 0;
  h = (h + (h << 15)) >>> 0;
  return h;
}
export const joaatSigned = (s) => joaat(s) | 0;

// An address with its host part hidden: IPv4 a.b.c.0, IPv6 the first three groups.
export function maskIp(ip) {
  const a = String(ip || '').replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) return a.replace(/\.\d+$/, '.0');
  if (a.includes(':')) return `${a.split(':').slice(0, 3).join(':')}::`;
  return '';
}

// A per-server random key (data/compat-id.key, 0600) for stable, non-reversible player identifiers.
export function loadIdKey(dataDir) {
  if (!dataDir) return crypto.randomBytes(32);
  const file = path.join(dataDir, 'compat-id.key');
  try { const b = fs.readFileSync(file); if (b.length === 32) return b; } catch { /* first run */ }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}
export const licenseOf = (key, sub) => crypto.createHmac('sha256', key).update(`license:${sub}`).digest('hex').slice(0, 40);

// Read a small text request body (limit in bytes) -> string, or null when it's too big.
export async function readBody(req, limit = 65536) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) return null; chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

// A resource-relative path that stays inside dir, or null.
export function safeJoin(dir, rel) {
  const p = path.resolve(dir, String(rel || '').replace(/\\/g, '/'));
  return p === dir || p.startsWith(dir + path.sep) ? p : null;
}
