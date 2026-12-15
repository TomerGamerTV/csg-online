// A minimal mDNS / DNS-SD responder (RFC 6762 / 6763) advertising this LAN server as _cso-lan._tcp.local, so iOS and
// other Bonjour/NSD browsers find it without multicast entitlements. Our own small DNS encoder/decoder, no
// dependencies. Answers PTR / SRV / TXT / A questions; announces twice on start and says goodbye (TTL 0) on stop.
// Port 5353 is often held by the system's own responder: binding is best-effort with reuseAddr, and failure only
// logs (UDP beacons still work).
import dgram from 'node:dgram';
import os from 'node:os';

export const MDNS_GROUP = '224.0.0.251', MDNS_PORT = 5353, SERVICE = '_cso-lan._tcp.local', META = '_services._dns-sd._udp.local';
export const TYPE = Object.freeze({ A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33, ANY: 255 });
const CLASS_IN = 1, FLUSH = 0x8000;

// ---- encoding ----
export function encodeName(name) {
  const parts = String(name).replace(/\.$/, '').split('.').filter(Boolean), bufs = [];
  for (const p of parts) { const b = Buffer.from(p, 'utf8').subarray(0, 63); bufs.push(Buffer.from([b.length]), b); }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}
function rr(name, type, cls, ttl, rdata) {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0); head.writeUInt16BE(cls, 2); head.writeUInt32BE(ttl, 4); head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeName(name), head, rdata]);
}
const rdata = {
  ptr: (target) => encodeName(target),
  srv: (port, target) => { const b = Buffer.alloc(6); b.writeUInt16BE(0, 0); b.writeUInt16BE(0, 2); b.writeUInt16BE(port, 4); return Buffer.concat([b, encodeName(target)]); },
  txt: (obj) => Buffer.concat(Object.entries(obj).map(([k, v]) => { const s = Buffer.from(`${k}=${v}`, 'utf8').subarray(0, 255); return Buffer.concat([Buffer.from([s.length]), s]); })),
  a: (ip) => Buffer.from(ip.split('.').map(Number)),
};
export function encodeMessage({ id = 0, flags = 0x8400, questions = [], answers = [], additionals = [] }) {
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0); h.writeUInt16BE(flags, 2); h.writeUInt16BE(questions.length, 4); h.writeUInt16BE(answers.length, 6); h.writeUInt16BE(0, 8); h.writeUInt16BE(additionals.length, 10);
  const q = questions.map((x) => { const t = Buffer.alloc(4); t.writeUInt16BE(x.type, 0); t.writeUInt16BE(x.class ?? CLASS_IN, 2); return Buffer.concat([encodeName(x.name), t]); });
  return Buffer.concat([h, ...q, ...answers, ...additionals]);
}

// ---- decoding ----
function readName(buf, off) {
  const labels = [];
  let jumped = false, next = off, guard = 0;
  for (;;) {
    if (off >= buf.length || ++guard > 128) throw new Error('bad name');
    const len = buf[off];
    if (len === 0) { if (!jumped) next = off + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (off + 1 >= buf.length) throw new Error('bad pointer');
      if (!jumped) next = off + 2;
      off = ((len & 0x3f) << 8) | buf[off + 1]; jumped = true; continue;
    }
    if (off + 1 + len > buf.length) throw new Error('bad label');
    labels.push(buf.toString('utf8', off + 1, off + 1 + len)); off += 1 + len;
  }
  return [labels.join('.'), next];
}
export function parseMessage(buf) {
  if (buf.length < 12) throw new Error('short');
  const m = { id: buf.readUInt16BE(0), flags: buf.readUInt16BE(2), questions: [], answers: [] };
  const qd = buf.readUInt16BE(4), counts = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) {
    const [name, o] = readName(buf, off);
    if (o + 4 > buf.length) throw new Error('short question');
    m.questions.push({ name, type: buf.readUInt16BE(o), class: buf.readUInt16BE(o + 2) });
    off = o + 4;
  }
  for (let i = 0; i < counts; i++) {
    const [name, o] = readName(buf, off);
    if (o + 10 > buf.length) throw new Error('short record');
    const type = buf.readUInt16BE(o), cls = buf.readUInt16BE(o + 2), ttl = buf.readUInt32BE(o + 4), len = buf.readUInt16BE(o + 8), d = o + 10;
    if (d + len > buf.length) throw new Error('short rdata');
    let data = buf.subarray(d, d + len);
    if (type === TYPE.PTR) data = readName(buf, d)[0];
    else if (type === TYPE.SRV) data = { priority: buf.readUInt16BE(d), weight: buf.readUInt16BE(d + 2), port: buf.readUInt16BE(d + 4), target: readName(buf, d + 6)[0] };
    else if (type === TYPE.A) data = [...buf.subarray(d, d + 4)].join('.');
    else if (type === TYPE.TXT) { const o2 = {}; for (let p = d; p < d + len;) { const l = buf[p]; const s = buf.toString('utf8', p + 1, p + 1 + l); const eq = s.indexOf('='); if (eq > 0) o2[s.slice(0, eq)] = s.slice(eq + 1); p += 1 + l; } data = o2; }
    m.answers.push({ name, type, class: cls, ttl, data });
    off = d + len;
  }
  return m;
}

export function localIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out.length ? out : ['127.0.0.1'];
}
const label = (s) => String(s).replace(/[.\u0000-\u001f]/g, ' ').trim();

// info(): {sid, name, port, txt: {...}}. The instance is "<name> (<sid>)", the host "cso-<sid>.local".
export function createMdnsResponder({ info, port = MDNS_PORT, group = MDNS_GROUP, addresses = localIPv4, log = () => {} }) {
  let sock = null;
  const names = () => {
    const i = info();
    const instance = `${label(i.name || 'CSO LAN').slice(0, 40)} (${i.sid})`;
    return { i, instance, full: `${instance}.${SERVICE}`, host: `cso-${i.sid}.local` };
  };
  function records(ttl, want) {
    const { i, full, host } = names(), cls = CLASS_IN, flush = CLASS_IN | FLUSH;
    const ptr = rr(SERVICE, TYPE.PTR, cls, ttl, rdata.ptr(full));
    const srv = rr(full, TYPE.SRV, flush, ttl, rdata.srv(i.port, host));
    const txt = rr(full, TYPE.TXT, flush, ttl, rdata.txt(i.txt || {}));
    const as = addresses().map((ip) => rr(host, TYPE.A, flush, Math.min(ttl, 120), rdata.a(ip)));
    const meta = rr(META, TYPE.PTR, cls, ttl, rdata.ptr(SERVICE));
    if (want === 'all') return { answers: [ptr, srv, txt, ...as], additionals: [] };
    const answers = [], additionals = [];
    for (const q of want) {
      const n = q.name.toLowerCase(), any = q.type === TYPE.ANY;
      if (n === SERVICE.toLowerCase() && (any || q.type === TYPE.PTR)) { answers.push(ptr); additionals.push(srv, txt, ...as); }
      else if (n === full.toLowerCase()) {
        if (any || q.type === TYPE.SRV) answers.push(srv);
        if (any || q.type === TYPE.TXT) answers.push(txt);
        additionals.push(...as);
      } else if (n === host.toLowerCase() && (any || q.type === TYPE.A)) answers.push(...as);
      else if (n === META.toLowerCase() && (any || q.type === TYPE.PTR)) answers.push(meta);
    }
    const seen = new Set(answers.map((b) => b.toString('hex')));
    return { answers, additionals: additionals.filter((b) => { const k = b.toString('hex'); if (seen.has(k)) return false; seen.add(k); return true; }) };
  }
  function onMessage(msg, rinfo) {
    let m;
    try { m = parseMessage(msg); } catch { return; }
    if (m.flags & 0x8000 || !m.questions.length) return;   // a response, or nothing asked
    const legacy = rinfo.port !== MDNS_PORT;   // a one-shot resolver: answer it directly, echoing the id (RFC 6762 §6.7)
    const { answers, additionals } = records(legacy ? 10 : 4500, m.questions);
    if (!answers.length) return;
    const unicast = legacy || m.questions.some((q) => q.class & FLUSH);
    const out = encodeMessage({ id: legacy ? m.id : 0, questions: legacy ? m.questions : [], answers, additionals });
    if (unicast) sock.send(out, rinfo.port, rinfo.address); else sock.send(out, port, group);
  }
  const announce = (ttl = 4500) => { try { const { answers } = records(ttl, 'all'); sock?.send(encodeMessage({ answers }), port, group); } catch (e) { log(`mdns announce: ${e.message}`); } };
  let again = null;
  return {
    records,
    async start() {
      try {
        sock = await new Promise((resolve, reject) => {
          const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          s.once('error', reject);
          s.bind(port, () => { s.off('error', reject); resolve(s); });
        });
      } catch (e) { log(`mdns: can't use UDP ${port} (${e.message}); LAN beacons still work`); sock = null; return null; }
      sock.on('error', (e) => log(`mdns: ${e.message}`));
      sock.on('message', onMessage);
      try { sock.addMembership(group); sock.setMulticastTTL(255); sock.setMulticastLoopback(true); } catch (e) { log(`mdns: no multicast (${e.message})`); }
      announce();
      again = setTimeout(announce, 1000); again.unref?.();
      return sock.address();
    },
    announce,
    async stop() {
      clearTimeout(again);
      if (!sock) return;
      announce(0);   // goodbye
      const s = sock; sock = null;
      await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => { try { s.close(() => r()); } catch { r(); } });
    },
  };
}
