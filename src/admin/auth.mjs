// Web admin panel accounts and sessions.
//
// First run: no accounts exist, so a one-time setup token is made and printed to the server console. Whoever has
// the console can open the panel, enter the token, and create the owner account. Then the token is gone.
//
// data/admin-users.json   {"users": {"<name>": {role, salt, hash, createdAt, createdBy}}}   (scrypt, N=16384)
// data/admin-secret.key   32 random bytes (0600) that sign session cookies
// Sessions live in memory (12 h, sliding); a restart signs everyone out. Every session has its own CSRF token,
// required on every request that changes something.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readJson, writeJsonAtomic } from '../moderation/atomic.mjs';

export const ADMIN_ROLES = Object.freeze({ mod: 1, admin: 2, owner: 3 });
export const COOKIE = 'cso_admin';
export const USERNAME_RE = /^[A-Za-z0-9_.\-]{3,32}$/;
export const MIN_PASSWORD = 10;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(String(password).normalize('NFKC'), salt, 64, SCRYPT);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
}
export function verifyPassword(password, rec) {
  if (!rec?.salt || !rec?.hash) return false;
  const hash = crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(rec.salt, 'base64'), 64, SCRYPT);
  const want = Buffer.from(rec.hash, 'base64');
  return want.length === hash.length && crypto.timingSafeEqual(hash, want);
}
export const hasRole = (role, need) => (ADMIN_ROLES[role] || 0) >= (ADMIN_ROLES[need] || 99);

export function createAdminAuth({ dataDir = null, log = () => {}, now = () => Date.now(), sessionMs = 12 * 3600_000, secure = false } = {}) {
  const usersFile = dataDir ? path.join(dataDir, 'admin-users.json') : null;
  let users = readJson(usersFile, { users: {} }).users || {};
  let secret;
  if (dataDir) {
    const f = path.join(dataDir, 'admin-secret.key');
    try { secret = fs.readFileSync(f); if (secret.length !== 32) throw new Error('bad key'); } catch {
      secret = crypto.randomBytes(32);
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(f, secret, { mode: 0o600 });
    }
  } else secret = crypto.randomBytes(32);
  const sessions = new Map();   // sid -> {user, role, csrf, exp, ip}
  const failures = new Map();   // ip -> {n, until}
  let setupToken = null;
  const save = () => { if (usersFile) writeJsonAtomic(usersFile, { users }); };
  const needsSetup = () => Object.keys(users).length === 0;
  function newSetupToken() {
    if (!needsSetup()) return null;
    setupToken = crypto.randomBytes(18).toString('base64url');
    log(`Admin panel first-run setup token: ${setupToken}  (enter it in the panel to create the owner account)`);
    return setupToken;
  }
  const sign = (sid) => crypto.createHmac('sha256', secret).update(sid).digest('base64url');

  function limited(ip) { const f = failures.get(ip); return f && f.until > now() ? Math.ceil((f.until - now()) / 1000) : 0; }
  function fail(ip) {
    const f = failures.get(ip) || { n: 0, until: 0 };
    f.n++;
    if (f.n >= 5) { f.until = now() + 5 * 60_000; f.n = 0; }
    failures.set(ip, f);
    if (failures.size > 10_000) for (const [k, v] of failures) if (v.until < now()) failures.delete(k);
  }
  function createSession(user, ip) {
    const sid = crypto.randomBytes(24).toString('base64url');
    const s = { sid, user, role: users[user].role, csrf: crypto.randomBytes(24).toString('base64url'), exp: now() + sessionMs, ip };
    sessions.set(sid, s);
    return s;
  }
  const cookieFor = (s) => `${COOKIE}=${s.sid}.${sign(s.sid)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(sessionMs / 1000)}${secure ? '; Secure' : ''}`;
  const clearCookie = () => `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  function checkNew(username, password, role) {
    if (!USERNAME_RE.test(String(username || ''))) return 'Usernames are 3-32 letters, digits, _ . -';
    if (String(password || '').length < MIN_PASSWORD) return `Passwords need at least ${MIN_PASSWORD} characters`;
    if (!Object.hasOwn(ADMIN_ROLES, String(role))) return 'Role must be mod, admin or owner';
    return null;
  }

  return {
    needsSetup, newSetupToken, sessions,
    get setupToken() { return setupToken; },
    // -> {ok, session} | {ok:false, error, status}
    setup({ token, username, password }, ip = '') {
      if (!needsSetup()) return { ok: false, status: 409, error: 'Setup is already done.' };
      if (!setupToken) return { ok: false, status: 409, error: 'Create the owner account on the server with: cso-server admin create-owner <username>' };
      if (limited(ip)) return { ok: false, status: 429, error: 'Too many attempts. Wait a few minutes.' };
      if (!eq(token || '', setupToken)) { fail(ip); return { ok: false, status: 403, error: 'That setup token is not right. It is printed in the server console.' }; }
      const bad = checkNew(username, password, 'owner');
      if (bad) return { ok: false, status: 400, error: bad };
      users[username] = { role: 'owner', ...hashPassword(password), createdAt: Math.floor(now() / 1000), createdBy: 'setup' };
      save();
      setupToken = null;
      log(`admin panel: owner account ${username} created`);
      return { ok: true, session: createSession(username, ip) };
    },
    login({ username, password }, ip = '') {
      const wait = limited(ip);
      if (wait) return { ok: false, status: 429, error: `Too many attempts. Try again in ${wait} s.` };
      const rec = Object.hasOwn(users, String(username)) ? users[String(username)] : null;
      // Hash even for unknown names, so the answer takes as long either way.
      const ok = verifyPassword(String(password ?? ''), rec || { salt: 'AAAAAAAAAAAAAAAAAAAAAA==', hash: Buffer.alloc(64).toString('base64') }) && !!rec;
      if (!ok) { fail(ip); return { ok: false, status: 401, error: 'Wrong username or password.' }; }
      failures.delete(ip);
      return { ok: true, session: createSession(String(username), ip) };
    },
    logout(s) { if (s) sessions.delete(s.sid); },
    // The session for a Cookie header, or null.
    fromCookie(header) {
      const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]+)`).exec(String(header || ''));
      if (!m || !eq(sign(m[1]), m[2])) return null;
      const s = sessions.get(m[1]);
      if (!s) return null;
      if (s.exp < now() || !users[s.user]) { sessions.delete(m[1]); return null; }
      s.role = users[s.user].role;
      s.exp = now() + sessionMs;
      return s;
    },
    checkCsrf: (s, token) => !!s && eq(token || '', s.csrf),
    cookieFor, clearCookie,
    users: () => Object.entries(users).map(([name, u]) => ({ username: name, role: u.role, createdAt: u.createdAt, createdBy: u.createdBy })),
    addUser({ username, password, role }, by) {
      const bad = checkNew(username, password, role);
      if (bad) return { ok: false, error: bad };
      if (Object.hasOwn(users, username)) return { ok: false, error: 'That username is taken.' };
      users[username] = { role, ...hashPassword(password), createdAt: Math.floor(now() / 1000), createdBy: String(by || '') };
      save();
      return { ok: true };
    },
    removeUser(username) {
      if (!Object.hasOwn(users, String(username))) return { ok: false, error: 'No such user.' };
      if (users[username].role === 'owner' && Object.values(users).filter((u) => u.role === 'owner').length === 1) return { ok: false, error: 'The last owner account can\'t be removed.' };
      delete users[username];
      save();
      for (const [sid, s] of sessions) if (s.user === username) sessions.delete(sid);
      return { ok: true };
    },
    setPassword(username, password) {
      if (!Object.hasOwn(users, String(username))) return { ok: false, error: 'No such user.' };
      if (String(password || '').length < MIN_PASSWORD) return { ok: false, error: `Passwords need at least ${MIN_PASSWORD} characters` };
      Object.assign(users[username], hashPassword(password));
      save();
      return { ok: true };
    },
    reload() { users = readJson(usersFile, { users: {} }).users || {}; },
  };
}
