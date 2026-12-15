// Signed tokens from the account server, and the LAN password proof (spec/PROTOCOL.md §1.1).
//
// Every token is "<payload base64url>.<Ed25519 signature base64url>". The signature covers a domain prefix plus the
// payload text, so a token minted for one purpose never verifies for another:
//   cso-join:v1.<payload>   public join ticket   {v:1, kid, iss:"cso", sub, name, aud, nonce, addr?, iat, exp, staff, muted, supporter?, platform, build}
//   cso-lan:v1.<payload>    LAN join ticket      same claims, aud = "lan:<16 hex>"
//   cso-id:v1.<payload>     offline identity     {v:1, kid, iss:"cso", sub, name, devicePub, staff, iat, exp} (14 days)
// The identity cert is shown together with a proof: the device key's Ed25519 signature over
//   cso-lan-proof:v1.<serverId>.<nonce>
import crypto from 'node:crypto';

export const DOMAINS = Object.freeze({ join: 'cso-join:v1.', lan: 'cso-lan:v1.', id: 'cso-id:v1.', proof: 'cso-lan-proof:v1.' });
export const CERT_MAX_SECS = 15 * 86400;   // 14-day certs, with a day of slack for clock skew
const SKEW = 30;

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');   // DER prefix of a raw 32-byte Ed25519 public key
export const publicKeyOf = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(raw)]), format: 'der', type: 'spki' });

function parse(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 4096 || parts[1].length > 256) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? { payload: parts[0], sig: Buffer.from(parts[1], 'base64url'), claims } : null;
  } catch { return null; }
}
const sigOk = (domain, t, key) => {
  try { return !!key && crypto.verify(null, Buffer.from(`${domain}${t.payload}`), key, t.sig); } catch { return false; }
};

// The key id a token names, before it is checked (to pick or fetch the key).
export const kidOf = (token) => { const c = parse(token)?.claims; return typeof c?.kid === 'string' ? c.kid : null; };

function checkIdentity(c) { return c.v === 1 && c.iss === 'cso' && Number.isSafeInteger(c.sub) && typeof c.name === 'string'; }
function checkTime(c, at) { return c.exp > at && !(c.iat > at + SKEW); }

function verifyAudienceToken(domain, token, { key, serverId, nonce, allowedAddrs = null, at = Math.floor(Date.now() / 1000) }) {
  const t = parse(token);
  if (!t) return { error: 'malformed' };
  if (!sigOk(domain, t, key)) return { error: 'signature' };
  const c = t.claims;
  if (!checkIdentity(c)) return { error: 'malformed' };
  if (c.aud !== serverId) return { error: 'audience' };
  if (typeof nonce !== 'string' || c.nonce !== nonce) return { error: 'nonce' };
  if (!checkTime(c, at)) return { error: 'expired' };
  if (c.addr != null && allowedAddrs) {
    const ok = typeof allowedAddrs === 'function' ? allowedAddrs(String(c.addr)) : allowedAddrs.map((a) => String(a).toLowerCase()).includes(String(c.addr).toLowerCase());
    if (!ok) return { error: 'addr-mismatch' };
  }
  return { ok: true, claims: c };
}

// {ok, claims} or {error}. key: a KeyObject (publicKeyOf) for the ticket's kid. at: unix seconds.
// allowedAddrs: when the ticket carries `addr`, it must be one of these (array of "host:port", or a predicate).
export const verifyJoinTicket = (ticket, opts) => verifyAudienceToken(DOMAINS.join, ticket, opts);
export const verifyLanTicket = (ticket, opts) => verifyAudienceToken(DOMAINS.lan, ticket, opts);
// The v1 name: a join ticket without the addr check.
export const verifyTicket = (ticket, { key, serverId, nonce, at }) => verifyJoinTicket(ticket, { key, serverId, nonce, at });

export const lanProofBytes = (serverId, nonce) => Buffer.from(`${DOMAINS.proof}${serverId}.${nonce}`);

// An offline identity cert plus the device's proof for this server and this connection's nonce.
export function verifyIdentityCert(cert, proof, { key, serverId, nonce, at = Math.floor(Date.now() / 1000) }) {
  const t = parse(cert);
  if (!t) return { error: 'malformed' };
  if (!sigOk(DOMAINS.id, t, key)) return { error: 'signature' };
  const c = t.claims;
  if (!checkIdentity(c) || typeof c.devicePub !== 'string') return { error: 'malformed' };
  if (!checkTime(c, at) || !(c.exp - c.iat <= CERT_MAX_SECS)) return { error: 'expired' };
  if (typeof nonce !== 'string' || !nonce) return { error: 'nonce' };
  let device;
  try {
    const raw = Buffer.from(c.devicePub, 'base64');
    if (raw.length !== 32) return { error: 'malformed' };
    device = publicKeyOf(raw);
  } catch { return { error: 'malformed' }; }
  let sig;
  try { sig = Buffer.from(String(proof || ''), 'base64url'); } catch { return { error: 'signature' }; }
  if (sig.length !== 64 || !crypto.verify(null, lanProofBytes(serverId, nonce), device, sig)) return { error: 'signature' };
  return { ok: true, claims: c };
}

// ---- the optional server password: pw = base64url(HMAC-SHA256(PBKDF2-SHA256(password, serverId, 100000, 32), nonce)) ----
export const PBKDF2_ROUNDS = 100_000;
const derived = new Map();   // `${serverId}\0${password}` -> key (the derivation is slow on purpose; do it once)
export function passwordKey(password, serverId) {
  const k = `${serverId}\0${password}`;
  if (!derived.has(k)) {
    if (derived.size > 64) derived.clear();
    derived.set(k, crypto.pbkdf2Sync(String(password), String(serverId), PBKDF2_ROUNDS, 32, 'sha256'));
  }
  return derived.get(k);
}
export const passwordProof = (password, serverId, nonce) => crypto.createHmac('sha256', passwordKey(password, serverId)).update(String(nonce)).digest('base64url');
export function verifyPasswordProof(password, serverId, nonce, proof) {
  if (typeof proof !== 'string' || !proof || proof.length > 128) return false;
  const want = Buffer.from(passwordProof(password, serverId, nonce));
  const got = Buffer.from(proof);
  // Constant time over equal lengths; a different length is a wrong proof without comparing.
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
