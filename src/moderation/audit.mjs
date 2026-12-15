// An append-only log of moderation and admin actions, one JSON object per line (data/audit.jsonl).
// record({action, by, target, reason, ...}) adds `at` (unix s); recent(n) gives the newest last.
import fs from 'node:fs';
import path from 'node:path';

export function createAuditLog({ file = null, keep = 1000, now = () => Math.floor(Date.now() / 1000), log = () => {} } = {}) {
  let ring = [];
  if (file && fs.existsSync(file)) {
    // Only the tail is kept in memory; the file itself is never rewritten.
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-keep);
    for (const l of lines) { try { ring.push(JSON.parse(l)); } catch { /* a torn last line from a crash */ } }
  }
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    record(entry) {
      const e = { at: now(), ...entry };
      ring.push(e);
      if (ring.length > keep * 2) ring = ring.slice(-keep);
      if (file) { try { fs.appendFileSync(file, `${JSON.stringify(e)}\n`); } catch (err) { log(`audit: ${err.message}`); } }
      return e;
    },
    recent: (limit = 50) => ring.slice(-Math.max(0, limit)),
  };
}
