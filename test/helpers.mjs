// Shared test helpers: a stand-in account server key, token signing, and an NDJSON TCP client.
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const account = crypto.generateKeyPairSync('ed25519');
export const RAW = account.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
export const KID = 'k1';
export const SERVER = 's0123456789abcdef';
export const nowS = () => Math.floor(Date.now() / 1000);
export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cso-test-'));

// A token in one of the four domains, signed by the stand-in account key (or `key`).
export function signToken(domain, claims, key = account.privateKey) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${crypto.sign(null, Buffer.from(`${domain}${payload}`), key).toString('base64url')}`;
}
export const joinTicket = (claims) => signToken('cso-join:v1.', { v: 1, kid: KID, iss: 'cso', aud: SERVER, iat: nowS(), exp: nowS() + 60, staff: null, muted: false, ...claims });

export function fakeFetch(extra = {}) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url, opts });
    for (const [suffix, fn] of Object.entries(extra)) if (url.endsWith(suffix)) return fn(url, opts);
    if (url.endsWith('/cso/keys')) return { ok: true, status: 200, json: async () => ({ keys: [{ kid: KID, alg: 'Ed25519', key: RAW.toString('base64') }] }) };
    if (url.endsWith('/cso/servers/heartbeat')) return { ok: true, status: 200, json: async () => ({ ok: true, revoked: [] }) };
    throw new Error(`unexpected ${url}`);
  };
  f.calls = calls;
  return f;
}

export function client(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host);
    const queue = [], waiters = [];
    let buf = '', closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); (waiters.shift() || ((x) => queue.push(x)))(m); }
    });
    sock.on('close', () => { closed = true; while (waiters.length) waiters.shift()(null); });
    sock.on('error', reject);
    sock.on('connect', () => resolve({
      sock,
      send: (m) => sock.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`),
      next: () => (queue.length ? Promise.resolve(queue.shift()) : closed ? Promise.resolve(null) : new Promise((r) => waiters.push(r))),
      // The next message of type t (others are skipped).
      async until(t) { for (let m; (m = await this.next());) if (m.t === t) return m; return null; },
      // Everything that arrives within ms.
      async drain(ms = 80) { await new Promise((r) => setTimeout(r, ms)); return queue.splice(0); },
      closed: () => closed,
      end: () => sock.destroy(),
    }));
  });
}
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits for something that will happen, no longer than it takes. Use wait() only to show that nothing happens.
export async function until(fn, ms = 5000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${fn}`); await wait(5); } }

// ---- a whole LAN host (guests allowed) built from a server folder ----
// files: {relative path: text}; cfg: extra server.json keys.
export const freeTcpPort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
export async function lanHost(files = {}, cfg = {}, opts = {}) {
  const dir = tmpDir();
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const start = async (tries) => {
    const httpPort = await freeTcpPort();   // httpPort 0 in a config means "no HTTP server"
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ name: 'Test', lanMode: true, lanAuth: ['guest'], host: '127.0.0.1', port: 0, httpPort, lanBroadcast: false, mdns: false, maxConnectionsPerIp: 50, admin: { enabled: false }, ...cfg }));
    const { config } = loadConfig({ dir, env: {} });
    // Another test may take the free port before we do.
    try { return await startHost(config, { log: (l) => lines.push(l), fetch: fakeFetch(), env: {}, ...opts }); } catch (e) { if (e.code !== 'EADDRINUSE' || cfg.httpPort || !tries) throw e; return start(tries - 1); }
  };
  const { loadConfig } = await import('../src/config.mjs');
  const { startHost } = await import('../src/app.mjs');
  const lines = [];
  const host = await start(5);
  host.lines = lines;
  host.dir = dir;
  host.httpUrl = () => `http://127.0.0.1:${host.server.httpAddress().port}`;
  return host;
}
// A v2 guest joined to a host. -> {c, id, welcome}
export async function joinGuest(port, name = 'Gus') {
  const c = await client(port);
  c.send({ t: 'hello', proto: 2 });
  await c.until('hello');
  c.send({ t: 'join', mode: 'guest', name });
  const welcome = await c.until('welcome');
  return { c, id: welcome.you.id, welcome };
}
// The next `ev` message with this name (others are skipped).
export async function untilEv(c, name) { for (let m; (m = await c.next());) if (m.t === 'ev' && m.name === name) return m; return null; }
