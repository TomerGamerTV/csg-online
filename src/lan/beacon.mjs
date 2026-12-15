// LAN discovery over UDP (spec/PROTOCOL.md §3.1, channel 2).
//
// A host sends "CSOLAN1\n<json>" every 1.5 s to the multicast group 239.255.77.77:7778 and to the subnet broadcast
// address, and answers a "CSOLAN1?" probe with its beacon straight to the asker (at most once a second per peer).
// A browser keeps what it hears, keyed by sid, for 5 s; the address to join is always the packet's source address,
// never anything inside the JSON.
import dgram from 'node:dgram';
import os from 'node:os';
import { EventEmitter } from 'node:events';

export const GROUP = '239.255.77.77', LAN_PORT = 7778, PREFIX = 'CSOLAN1\n', PROBE = 'CSOLAN1?', INTERVAL_MS = 1500, TTL_MS = 5000, MAX_BEACON = 1200;

const s = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);
// The beacon object a host sends, from its current state (all fields bounded so it stays under 1200 bytes).
export function beaconOf(i) {
  return {
    v: 1, sid: s(i.sid, 16), name: s(i.name, 40), motd: s(i.motd, 80), port: i.port | 0, httpPort: i.httpPort | 0,
    players: i.players | 0, max: i.max | 0, proto: 2, build: i.build | 0, mode: s(i.mode || 'freeroam', 24), flavor: s(i.flavor || 'cso', 16),
    pw: !!i.pw, mods: i.mods | 0, auth: s(i.auth || 'online', 16), plat: s(i.plat || 'server', 12),
  };
}
export function encodeBeacon(obj) {
  const b = Buffer.from(PREFIX + JSON.stringify(beaconOf(obj)));
  if (b.length > MAX_BEACON) throw new Error('beacon over 1200 bytes');
  return b;
}
export function decodeBeacon(buf) {
  if (buf.length > MAX_BEACON) return null;
  const t = buf.toString('utf8');
  if (!t.startsWith(PREFIX)) return null;
  try {
    const j = JSON.parse(t.slice(PREFIX.length));
    if (!j || j.v !== 1 || typeof j.sid !== 'string' || !/^[0-9a-f]{16}$/.test(j.sid)) return null;
    return beaconOf(j);
  } catch { return null; }
}
// IPv4 broadcast addresses of this machine's interfaces (plus the limited broadcast address).
export function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) {
    if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
    const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
    out.add(ip.map((o, k) => (o | (~mask[k] & 255)) >>> 0).join('.'));
  }
  return [...out];
}

function openSocket(port, host, log) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.once('error', reject);
    sock.bind(port, host, () => {
      sock.off('error', reject);
      sock.on('error', (e) => log(`lan: ${e.message}`));
      try { sock.setBroadcast(true); } catch { /* not allowed here */ }
      try { sock.setMulticastTTL(1); sock.setMulticastLoopback(true); } catch { /* no multicast */ }
      resolve(sock);
    });
  });
}
const joinGroup = (sock, group, log) => { try { sock.addMembership(group); return true; } catch (e) { log(`lan: no multicast (${e.message}); broadcast only`); return false; } };
const splitTarget = (t) => { const i = t.lastIndexOf(':'); return [t.slice(0, i), Number(t.slice(i + 1))]; };

// info(): the host's current beacon fields. targets: extra "ip:port" unicast destinations (tests, static peers).
export function createLanBeacon({ info, port = LAN_PORT, group = GROUP, intervalMs = INTERVAL_MS, broadcast = true, multicast = true, targets = [], host = '0.0.0.0', log = () => {}, nowMs = () => Date.now() }) {
  let sock = null, timer = null;
  const lastAnswer = new Map();
  const send = (buf, p, h) => { try { sock?.send(buf, p, h); } catch (e) { log(`lan send ${h}: ${e.message}`); } };
  function announce() {
    let buf;
    try { buf = encodeBeacon(info()); } catch (e) { log(`lan beacon: ${e.message}`); return; }
    if (multicast) send(buf, port, group);
    if (broadcast) for (const b of broadcastAddresses()) send(buf, port, b);
    for (const t of targets) { const [h, p] = splitTarget(t); send(buf, p, h); }
  }
  function onMessage(msg, rinfo) {
    if (msg.length !== PROBE.length || msg.toString('latin1') !== PROBE) return;
    const key = `${rinfo.address}:${rinfo.port}`, t = nowMs();
    if (t - (lastAnswer.get(key) || 0) < 1000) return;
    if (lastAnswer.size > 4096) lastAnswer.clear();
    lastAnswer.set(key, t);
    try { send(encodeBeacon(info()), rinfo.port, rinfo.address); } catch (e) { log(`lan probe answer: ${e.message}`); }
  }
  return {
    async start() {
      sock = await openSocket(port, host, log);
      if (multicast) joinGroup(sock, group, log);
      sock.on('message', onMessage);
      announce();
      timer = setInterval(announce, intervalMs); timer.unref?.();
      return sock.address();
    },
    announce,
    stop() { clearInterval(timer); return new Promise((r) => { if (!sock) return r(); const s2 = sock; sock = null; try { s2.close(() => r()); } catch { r(); } }); },
  };
}

// Listens for beacons and probes for them. Emits 'server' {sid, host, ...beacon} for each one heard.
export class LanBrowser extends EventEmitter {
  constructor({ port = LAN_PORT, group = GROUP, ttlMs = TTL_MS, multicast = true, host = '0.0.0.0', log = () => {}, nowMs = () => Date.now() } = {}) {
    super();
    Object.assign(this, { port, group, ttlMs, multicast, host, log, nowMs });
    this.entries = new Map();
  }
  async start() {
    const onMessage = (msg, rinfo) => {
      const b = decodeBeacon(msg);
      if (!b) return;
      const e = { ...b, host: rinfo.address, seenAt: this.nowMs() };   // the source address, never one from the JSON
      this.entries.set(b.sid, e);
      this.emit('server', e);
    };
    this.sock = await openSocket(this.port, this.host, this.log);
    if (this.multicast) joinGroup(this.sock, this.group, this.log);
    this.sock.on('message', onMessage);
    // Probes go out from their own port, so the answers can't land on a host's socket that shares the LAN port
    // (a game on the same machine as a LAN server).
    this.probeSock = await openSocket(0, this.host, this.log);
    this.probeSock.on('message', onMessage);
    return this.sock.address();
  }
  // targets: "ip:port" list; default the multicast group and the broadcast addresses on the LAN port.
  probe(targets = null) {
    const buf = Buffer.from(PROBE, 'latin1');
    const list = targets || [`${this.group}:${LAN_PORT}`, ...broadcastAddresses().map((b) => `${b}:${LAN_PORT}`)];
    for (const t of list) { const [h, p] = splitTarget(t); try { this.probeSock.send(buf, p, h); } catch (e) { this.log(`lan probe ${t}: ${e.message}`); } }
  }
  list() {
    const t = this.nowMs();
    for (const [sid, e] of this.entries) if (t - e.seenAt > this.ttlMs) this.entries.delete(sid);
    return [...this.entries.values()];
  }
  async stop() {
    for (const k of ['sock', 'probeSock']) {
      const s2 = this[k]; this[k] = null;
      if (s2) await new Promise((r) => { try { s2.close(() => r()); } catch { r(); } });
    }
  }
}
