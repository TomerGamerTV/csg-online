// Status ping (spec/PROTOCOL.md §2): the 64-byte UDP probe, the TCP {"t":"status"} line, and signal bars.
//
// UDP request  (64 B): "CSOQ" | ver(1) | nonce(8) | zeros
// UDP response (64 B): "CSOR" | ver(1) | nonce(8) | proto(1) | players(u16) | max(u16) | flags(1) | flavor(1) | time(u32) | name(40, zero padded)
// The response is never larger than the request, so the port can't be used to amplify traffic.
import dgram from 'node:dgram';

export const PACKET_BYTES = 64;
export const REQ_MAGIC = Buffer.from('CSOQ'), RES_MAGIC = Buffer.from('CSOR');
export const STATUS_VERSION = 1, SERVER_PROTO = 2;
export const FLAGS = Object.freeze({ password: 1, whitelist: 2, hasMods: 4, lan: 8 });
export const FLAVORS = Object.freeze(['cso', 'cso+cfx-api', 'cso+mp-api']);
export const flavorCode = (f) => Math.max(0, FLAVORS.indexOf(String(f || 'cso')));
export const flagsOf = ({ password, whitelist, hasMods, lan } = {}) => (password ? 1 : 0) | (whitelist ? 2 : 0) | (hasMods ? 4 : 0) | (lan ? 8 : 0);

export function encodeStatusRequest(nonce) {
  const n = Buffer.from(nonce);
  if (n.length !== 8) throw new Error('nonce must be 8 bytes');
  const b = Buffer.alloc(PACKET_BYTES);
  REQ_MAGIC.copy(b, 0); b[4] = STATUS_VERSION; n.copy(b, 5);
  return b;
}
export function decodeStatusRequest(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== PACKET_BYTES || !buf.subarray(0, 4).equals(REQ_MAGIC)) return null;
  return { version: buf[4], nonce: Buffer.from(buf.subarray(5, 13)) };
}
// UTF-8 name cut to at most `max` bytes without splitting a character.
function nameBytes(name, max = 40) {
  const b = Buffer.from(String(name || ''), 'utf8');
  if (b.length <= max) return b;
  let end = max;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return b.subarray(0, end);
}
export function encodeStatusResponse({ nonce, proto = SERVER_PROTO, players = 0, maxPlayers = 0, flags = 0, flavor = 0, time = Math.floor(Date.now() / 1000), name = '' }) {
  const b = Buffer.alloc(PACKET_BYTES);
  RES_MAGIC.copy(b, 0); b[4] = STATUS_VERSION; Buffer.from(nonce).copy(b, 5, 0, 8);
  b[13] = proto & 0xff;
  b.writeUInt16BE(Math.min(Math.max(players | 0, 0), 0xffff), 14);
  b.writeUInt16BE(Math.min(Math.max(maxPlayers | 0, 0), 0xffff), 16);
  b[18] = flags & 0xff;
  b[19] = typeof flavor === 'number' ? flavor & 0xff : flavorCode(flavor);
  b.writeUInt32BE(Math.max(0, Math.floor(time)) >>> 0, 20);
  nameBytes(name).copy(b, 24);
  return b;
}
export function decodeStatusResponse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== PACKET_BYTES || !buf.subarray(0, 4).equals(RES_MAGIC)) return null;
  const flags = buf[18], end = buf.indexOf(0, 24);
  return {
    version: buf[4], nonce: Buffer.from(buf.subarray(5, 13)), proto: buf[13],
    players: buf.readUInt16BE(14), maxPlayers: buf.readUInt16BE(16), flags,
    password: !!(flags & 1), whitelist: !!(flags & 2), hasMods: !!(flags & 4), lan: !!(flags & 8),
    flavorCode: buf[19], flavor: FLAVORS[buf[19]] || 'cso', serverTime: buf.readUInt32BE(20),
    name: buf.subarray(24, end < 0 ? 64 : end).toString('utf8'),
  };
}

// Signal bars for a round-trip time (§2.3). null, negative or not a number: unreachable (0).
export function barsForPing(ms) {
  if (ms == null || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 0;
  if (ms <= 50) return 5;
  if (ms <= 100) return 4;
  if (ms <= 160) return 3;
  if (ms <= 250) return 2;
  return 1;
}
export const LEVELS = Object.freeze(['Offline', 'Bad', 'Poor', 'Fair', 'Good', 'Excellent']);

// The one line a {"t":"status"} probe gets over TCP (§2.2).
export function buildStatusJson(s) {
  return {
    t: 'status', proto: SERVER_PROTO, serverId: s.serverId, name: s.name || '', motd: s.motd || '',
    players: s.players | 0, maxPlayers: s.maxPlayers | 0, flavor: s.flavor || 'cso', locked: s.locked | 0,
    modsCount: s.modsCount | 0, modsHash: s.modsHash || '', version: String(s.version || ''),
  };
}

// The UDP responder. getInfo() -> {players, maxPlayers, flags, flavor, name}. Per-address token bucket (default
// 10/s, burst 20); anything that isn't exactly a 64-byte request is dropped without an answer.
export function createStatusResponder({ getInfo, ratePerSec = 10, burst = 20, now = () => Date.now(), log = () => {} }) {
  const buckets = new Map();
  let socket = null;
  function allow(ip) {
    const t = now();
    let b = buckets.get(ip);
    if (!b) {
      if (buckets.size > 10_000) for (const [k, v] of buckets) if (t - v.t > 10_000) buckets.delete(k);
      b = { n: burst, t }; buckets.set(ip, b);
    }
    b.n = Math.min(burst, b.n + ((t - b.t) / 1000) * ratePerSec); b.t = t;
    if (b.n < 1) return false;
    b.n -= 1;
    return true;
  }
  function onMessage(msg, rinfo) {
    const req = decodeStatusRequest(msg);
    if (!req || !allow(rinfo.address)) return;
    const i = getInfo();
    socket.send(encodeStatusResponse({ nonce: req.nonce, players: i.players, maxPlayers: i.maxPlayers, flags: i.flags, flavor: i.flavor, name: i.name, time: Math.floor(now() / 1000) }), rinfo.port, rinfo.address);
  }
  return {
    allow,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        const type = host && host.includes(':') ? 'udp6' : 'udp4';
        socket = dgram.createSocket({ type });
        socket.on('message', onMessage);
        socket.once('error', reject);
        socket.bind(port, host, () => { socket.off('error', reject); socket.on('error', (e) => log(`udp status: ${e.message}`)); resolve(socket.address()); });
      });
    },
    close() { return new Promise((r) => { if (!socket) return r(); try { socket.close(() => r()); } catch { r(); } socket = null; }); },
  };
}

// A client-side probe (for tools and tests): {rtt, ...decoded} or null on timeout.
export function pingStatus(host, port, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const s = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
    const nonce = Buffer.from(Array.from({ length: 8 }, () => Math.floor(Math.random() * 256)));
    const t0 = process.hrtime.bigint();
    const done = (v) => { clearTimeout(timer); try { s.close(); } catch { /* closed */ } resolve(v); };
    const timer = setTimeout(() => done(null), timeoutMs);
    s.on('error', () => done(null));
    s.on('message', (m) => {
      const r = decodeStatusResponse(m);
      if (r && r.nonce.equals(nonce)) done({ rtt: Number(process.hrtime.bigint() - t0) / 1e6, ...r });
    });
    s.send(encodeStatusRequest(nonce), port, host);
  });
}
