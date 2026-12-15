// Source RCON (the remote console protocol many server tools speak), off by default.
//
// Packet: int32 LE size (of what follows) | int32 LE id | int32 LE type | body (ASCII/UTF-8) | 0x00 | 0x00
//   type 3  SERVERDATA_AUTH            client -> server, body = password
//   type 2  SERVERDATA_AUTH_RESPONSE   server -> client, id = the request id, or -1 when the password is wrong
//   type 2  SERVERDATA_EXECCOMMAND     client -> server, body = a console command
//   type 0  SERVERDATA_RESPONSE_VALUE  server -> client, the command output (split into 4096-byte bodies)
// An auth request is answered with an empty RESPONSE_VALUE then the AUTH_RESPONSE, as clients expect.
//
// Limits: password at least 8 characters; 3 wrong passwords from an address lock it out for 5 minutes; a wrong
// password closes the connection; 4 connections per address, 16 in all; packets over 4 KiB close the connection;
// 10 commands per second per connection. Every command is written to the audit log.
import net from 'node:net';
import crypto from 'node:crypto';

export const TYPE = Object.freeze({ AUTH: 3, AUTH_RESPONSE: 2, EXECCOMMAND: 2, RESPONSE_VALUE: 0 });
const MAX_PACKET = 4096 + 10, CHUNK = 4096;

export function encodePacket(id, type, body = '') {
  const b = Buffer.from(String(body), 'utf8');
  const buf = Buffer.alloc(14 + b.length);
  buf.writeInt32LE(10 + b.length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  b.copy(buf, 12);
  return buf;   // the last two bytes are already 0
}
// -> {packets: [{id, type, body}], rest: Buffer} or throws on a bad size.
export function decodePackets(buf) {
  const packets = [];
  let off = 0;
  while (buf.length - off >= 4) {
    const size = buf.readInt32LE(off);
    if (size < 10 || size > MAX_PACKET) throw new Error('bad packet size');
    if (buf.length - off - 4 < size) break;
    const id = buf.readInt32LE(off + 4), type = buf.readInt32LE(off + 8);
    const body = buf.subarray(off + 12, off + 4 + size - 2).toString('utf8').replace(/\0+$/, '');
    packets.push({ id, type, body });
    off += 4 + size;
  }
  return { packets, rest: buf.subarray(off) };
}

// exec(command, ip) -> string | Promise<string>; audit: the audit log.
export function createRconServer({ password, exec, audit = null, log = () => {}, perIp = 4, maxConns = 16, lockMs = 300_000, now = () => Date.now() }) {
  if (!password || String(password).length < 8) throw new Error('rcon.password must be at least 8 characters');
  const key = crypto.createHash('sha256').update(String(password)).digest();
  const goodPassword = (p) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(p)).digest(), key);
  const fails = new Map(), conns = new Map();
  let total = 0;
  const server = net.createServer((sock) => {
    const ip = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
    const locked = fails.get(ip);
    if (total >= maxConns || (conns.get(ip) || 0) >= perIp || (locked && locked.until > now())) { sock.destroy(); return; }
    total++; conns.set(ip, (conns.get(ip) || 0) + 1);
    let buf = Buffer.alloc(0), authed = false, tokens = 10, last = now(), queue = Promise.resolve();
    sock.setTimeout(authed ? 0 : 30_000, () => sock.destroy());
    sock.on('close', () => { total--; const n = (conns.get(ip) || 1) - 1; if (n) conns.set(ip, n); else conns.delete(ip); });
    sock.on('error', () => {});
    const reply = (id, type, body) => { if (!sock.destroyed) sock.write(encodePacket(id, type, body)); };
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > MAX_PACKET * 4) { sock.destroy(); return; }
      let r;
      try { r = decodePackets(buf); } catch { sock.destroy(); return; }
      buf = r.rest;
      for (const p of r.packets) {
        if (!authed) {
          if (p.type !== TYPE.AUTH) { sock.destroy(); return; }
          if (goodPassword(p.body)) {
            authed = true; fails.delete(ip); sock.setTimeout(0);
            reply(p.id, TYPE.RESPONSE_VALUE, ''); reply(p.id, TYPE.AUTH_RESPONSE, '');
            audit?.record({ action: 'rcon-login', by: `rcon ${ip}` });
          } else {
            const f = fails.get(ip) || { n: 0, until: 0 };
            if (++f.n >= 3) { f.until = now() + lockMs; f.n = 0; log(`rcon: ${ip} locked out for ${lockMs / 60000} min after wrong passwords`); }
            fails.set(ip, f);
            audit?.record({ action: 'rcon-refused', by: `rcon ${ip}` });
            reply(p.id, TYPE.RESPONSE_VALUE, ''); reply(-1, TYPE.AUTH_RESPONSE, '');
            sock.end();
            return;
          }
          continue;
        }
        if (p.type !== TYPE.EXECCOMMAND) { reply(p.id, TYPE.RESPONSE_VALUE, ''); continue; }   // keep-alive / end markers
        const t = now(); tokens = Math.min(10, tokens + (t - last) / 100); last = t;
        if (tokens < 1) { reply(p.id, TYPE.RESPONSE_VALUE, 'Slow down.'); continue; }
        tokens -= 1;
        const cmd = p.body.trim().slice(0, 1000);
        audit?.record({ action: 'rcon', by: `rcon ${ip}`, command: cmd.slice(0, 200) });
        queue = queue.then(async () => {
          let out;
          try { out = String((await exec(cmd, ip)) ?? ''); } catch (e) { out = `error: ${e.message}`; }
          if (!out.length) reply(p.id, TYPE.RESPONSE_VALUE, '');
          const b = Buffer.from(out, 'utf8');
          for (let i = 0; i < b.length; i += CHUNK) reply(p.id, TYPE.RESPONSE_VALUE, b.subarray(i, i + CHUNK).toString('utf8'));
        });
      }
    });
  });
  return {
    server,
    listen: (port, host = '127.0.0.1') => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(server.address()); }); }),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

// A tiny client (for tests and scripts): -> {auth(password) -> bool, command(text) -> string, close()}
export function rconClient(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host);
    let buf = Buffer.alloc(0), id = 1;
    const waiting = [], inbox = [];   // packets nobody is waiting for yet are kept in order
    let closed = false;
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const r = decodePackets(buf); buf = r.rest;
      for (const p of r.packets) { const w = waiting.shift(); if (w) w(p); else inbox.push(p); }
    });
    sock.on('close', () => { closed = true; while (waiting.length) waiting.shift()(null); });
    const next = () => (inbox.length ? Promise.resolve(inbox.shift()) : closed ? Promise.resolve(null) : new Promise((r) => waiting.push(r)));
    sock.on('error', reject);
    sock.on('connect', () => resolve({
      sock,
      async auth(pw) { const my = id++; sock.write(encodePacket(my, TYPE.AUTH, pw)); await next(); const a = await next(); return !!a && a.id === my; },
      async command(text) { const my = id++; sock.write(encodePacket(my, TYPE.EXECCOMMAND, text)); const p = await next(); return p?.body ?? null; },
      close: () => sock.destroy(),
    }));
  });
}
