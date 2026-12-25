// A LAN host's identity and the account server's signing keys.
//
// Host identity: an Ed25519 key pair kept in data/lan-host.pem (created on first start, mode 0600). Its fingerprint
// (first 16 hex of the SHA-256 of the raw public key) gives the LAN server id "lan:<16 hex>", stable across restarts.
//
// Key store: GET /cso/keys from the account server, kept an hour in memory and refetched (at most every 30 s) for an
// unknown kid. With a cache file the last good answer is also kept on disk for 30 days, so a LAN server with no
// internet can still check identity certs and LAN tickets signed by a key it has seen.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { publicKeyOf } from '../core/ticket.mjs';
import { writeJsonAtomic } from '../moderation/atomic.mjs';
import { DEFAULT_ACCOUNT_URL } from '../defaults.mjs';

export const KEYS_CACHE_MS = 30 * 86400_000;

export function fingerprintOf(rawPub) { return crypto.createHash('sha256').update(rawPub).digest('hex').slice(0, 16); }

export function loadOrCreateHostIdentity(dataDir) {
  const file = dataDir ? path.join(dataDir, 'lan-host.pem') : null;
  let privateKey;
  if (file && fs.existsSync(file)) privateKey = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
  else {
    privateKey = crypto.generateKeyPairSync('ed25519').privateKey;
    if (file) {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    }
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error(`${file}: not an Ed25519 key`);
  const publicKey = crypto.createPublicKey(privateKey);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const fingerprint = fingerprintOf(raw);
  return { privateKey, publicKey, raw, fingerprint, serverId: `lan:${fingerprint}`, file, sign: (bytes) => crypto.sign(null, Buffer.from(bytes), privateKey) };
}

export function createKeyStore({ accountUrl = DEFAULT_ACCOUNT_URL, fetch = globalThis.fetch, cacheFile = null, log = () => {}, nowMs = () => Date.now(), freshMs = 3600_000, retryMs = 30_000 } = {}) {
  const base = String(accountUrl).replace(/\/+$/, '');
  let keys = new Map(), keysAt = 0, tried = -Infinity;
  const ingest = (list) => {
    const next = new Map();
    for (const k of list || []) {
      if (k?.alg !== 'Ed25519' || typeof k.kid !== 'string' || typeof k.key !== 'string') continue;
      try { next.set(k.kid, publicKeyOf(Buffer.from(k.key, 'base64'))); } catch { /* a bad key is skipped */ }
    }
    return next;
  };
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (nowMs() - Number(c.fetchedAt) < KEYS_CACHE_MS) { keys = ingest(c.keys); keysAt = 0; /* usable, but refresh when online */ }
    } catch (e) { log(`keys cache ${cacheFile}: ${e.message}`); }
  }
  // One download at a time: players who join while the keys are on their way wait for that same answer. It is given up
  // when the next one would be due, so a connection that hangs can't hold everyone longer than that.
  let fetching = null;
  const refresh = () => (fetching ||= load().finally(() => { fetching = null; }));
  async function load() {
    tried = nowMs();
    try {
      const r = await fetch(`${base}/cso/keys`, { signal: AbortSignal.timeout(retryMs) });
      const j = await r.json();
      const next = ingest(j.keys);
      if (next.size) {
        keys = next; keysAt = nowMs();
        if (cacheFile) { try { writeJsonAtomic(cacheFile, { fetchedAt: keysAt, accountUrl: base, keys: j.keys }); } catch (e) { log(`keys cache: ${e.message}`); } }
      }
      return next.size;
    } catch (e) { log(`keys: ${e.message}`); return 0; }
  }
  return {
    async keyFor(kid) {
      const stale = nowMs() - keysAt > freshMs;
      if ((stale || !keys.has(kid)) && nowMs() - tried > retryMs) await refresh();
      else if (fetching && !keys.has(kid)) await fetching;
      return keys.get(kid) || null;
    },
    refresh,
    kids: () => [...keys.keys()],
  };
}
