// FiveM-style query endpoints on the server's HTTP port, so existing server-list tools and status bots can read a
// community server. Turned on by flavor "cso+cfx-api" or compat.fivem.
//
//   GET  /info.json      server name, convars ("vars"), resources, icon
//   GET  /players.json   online players
//   GET  /dynamic.json   player count and basics
//   POST /client         getEndpoints / initConnect: tells a FiveM client this server is joined from the
//                        Car Stealing Online server browser (join tickets), with the address to use
//
// The server always calls itself "CSO-Server <version>". Nothing here contacts any outside master list.
//
// createCfxQueryResponder: optional UDP "getinfo" / "getstatus" answers (out-of-band packets starting with four
// 0xff bytes), rate-limited per address and never more than 1200 bytes.
import fs from 'node:fs';
import path from 'node:path';
import dgram from 'node:dgram';
import { sendJson } from '../../content/http.mjs';
import { readBody, maskIp } from '../util.mjs';

export const SERVER_TAG = (version) => `CSO-Server ${version}`;
export const isCfxEnabled = (cfg) => cfg.flavor === 'cso+cfx-api' || cfg.compat?.fivem === true;
const stripCodes = (s) => String(s ?? '').replace(/[&^][0-9a-fk-or]/gi, '');

// core: the cfx core (createCfxCore) for convars and identifiers; resources: the resource manager (or null).
export function registerCfxEndpoints({ server, core, resources = null, cfg = {}, version = '' }) {
  const tag = SERVER_TAG(version);
  const exposeIp = cfg.compat?.exposeIp === true;
  const headers = { server: tag, 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
  let icon = null, iconMtime = 0;
  const iconOf = () => {
    const f = path.join(cfg.dir || '.', 'server-icon.png');
    try {
      const st = fs.statSync(f);
      if (st.mtimeMs !== iconMtime) { iconMtime = st.mtimeMs; const b = fs.readFileSync(f); icon = b.length <= 256 * 1024 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? b.toString('base64') : null; }
    } catch { icon = null; iconMtime = 0; }
    return icon;
  };
  const vars = () => {
    const v = core.allConvars();
    const out = {};
    for (const [k, val] of Object.entries(v)) if (val !== undefined && !/(key|secret|password|token|webhook)/i.test(k)) out[k] = String(val);
    out.sv_projectName = stripCodes(out.sv_projectName);
    out.sv_hostname = stripCodes(out.sv_hostname);
    out.sv_maxClients = String(server.statusInfo().maxPlayers);
    return out;
  };
  const started = () => (resources ? resources.started() : []);
  const playersJson = () => server.playerList(2).map((p) => {
    const api = server.player(p.id);
    return { endpoint: exposeIp ? api?.ip || '' : maskIp(api?.ip), id: p.id, identifiers: core.identifiersOf(p.id), name: p.name, ping: 0 };
  });

  server.registerHttpRoute('GET', '/info.json', (req, res) => {
    const i = iconOf();
    sendJson(res, 200, { enhancedHostSupport: true, ...(i ? { icon: i } : {}), requestSteamTicket: 'off', resources: started(), server: tag, vars: vars(), version: 0 }, headers);
  });
  server.registerHttpRoute('GET', '/players.json', (req, res) => sendJson(res, 200, playersJson(), headers));
  server.registerHttpRoute('GET', '/dynamic.json', (req, res) => {
    const s = server.statusInfo();
    sendJson(res, 200, { clients: s.players, gametype: core.getConvar('gametype'), hostname: stripCodes(s.name), iv: '0', mapname: core.getConvar('mapname'), sv_maxclients: String(s.maxPlayers) }, headers);
  });
  server.registerHttpRoute('POST', '/client', async (req, res) => {
    const body = await readBody(req, 16_384);
    if (body === null) return sendJson(res, 413, { error: 'too-large' }, headers);
    const form = new URLSearchParams(body);
    const method = form.get('method') || '';
    const s = server.statusInfo();
    const join = { serverId: s.serverId, name: stripCodes(s.name), protocol: 'cso', port: server.tcp.address()?.port ?? null, httpPort: server.httpAddress()?.port ?? null, join: 'Open the Car Stealing Online server browser and join from there (join tickets).' };
    if (method === 'getEndpoints') {
      const addrs = (cfg.publicAddrs || []).map(String).filter(Boolean);
      return sendJson(res, 200, addrs, headers);
    }
    if (method === 'initConnect') {
      return sendJson(res, 200, { error: `${join.name || 'This server'} is a Car Stealing Online community server. ${join.join}`, cso: join }, headers);
    }
    return sendJson(res, 400, { error: `unknown method ${method.slice(0, 40)}`, cso: join }, headers);
  });
  return { vars, playersJson };
}

// ---- UDP getinfo / getstatus ----
export const OOB = Buffer.from([0xff, 0xff, 0xff, 0xff]);
export const MAX_REPLY = 1200;
const field = (v) => String(v ?? '').replace(/[\\\n\r\0"]/g, '').slice(0, 120);

// One info string: \key\value\key\value...
export function infoString(obj) {
  let s = '';
  for (const [k, v] of Object.entries(obj)) s += `\\${field(k)}\\${field(v)}`;
  return s;
}

// getInfo() -> {hostname, clients, maxClients, gametype, mapname, players: [{name}]}
export function buildCfxReply(text, getInfo) {
  const m = /^(getinfo|getstatus)(?:\s+(\S{0,64}))?\s*$/.exec(text);
  if (!m) return null;
  const i = getInfo();
  const challenge = field(m[2] || '').replace(/[^\w.\-:]/g, '');
  const base = { challenge, hostname: stripCodes(i.hostname), clients: i.clients, sv_maxclients: i.maxClients, gametype: i.gametype, mapname: i.mapname, iv: '0', protocol: 4, server: i.server };
  let reply;
  if (m[1] === 'getinfo') reply = Buffer.from(`${OOB.toString('latin1')}infoResponse\n${infoString(base)}`, 'latin1');
  else {
    let s = `${OOB.toString('latin1')}statusResponse\n${infoString(base)}\n`;
    for (const p of i.players || []) {
      const line = `0 0 "${field(p.name)}"\n`;
      if (Buffer.byteLength(s + line, 'utf8') > MAX_REPLY) break;
      s += line;
    }
    reply = Buffer.from(s, 'utf8');
  }
  return reply.length > MAX_REPLY ? reply.subarray(0, MAX_REPLY) : reply;
}

export function createCfxQueryResponder({ getInfo, ratePerSec = 4, burst = 8, now = () => Date.now(), log = () => {} }) {
  const buckets = new Map();
  let socket = null;
  function allow(ip) {
    const t = now();
    let b = buckets.get(ip);
    if (!b) { if (buckets.size > 10_000) for (const [k, v] of buckets) if (t - v.t > 10_000) buckets.delete(k); b = { n: burst, t }; buckets.set(ip, b); }
    b.n = Math.min(burst, b.n + ((t - b.t) / 1000) * ratePerSec); b.t = t;
    if (b.n < 1) return false;
    b.n -= 1;
    return true;
  }
  function onMessage(msg, rinfo) {
    if (msg.length < 11 || msg.length > 128 || !msg.subarray(0, 4).equals(OOB)) return;
    if (!allow(rinfo.address)) return;
    const reply = buildCfxReply(msg.subarray(4).toString('latin1').replace(/\0+$/, ''), getInfo);
    if (reply) socket.send(reply, rinfo.port, rinfo.address);
  }
  return {
    allow,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        socket = dgram.createSocket(host && host.includes(':') ? 'udp6' : 'udp4');
        socket.on('message', onMessage);
        socket.once('error', reject);
        socket.bind(port, host, () => { socket.off('error', reject); socket.on('error', (e) => log(`fivem query: ${e.message}`)); resolve(socket.address()); });
      });
    },
    close() { return new Promise((r) => { if (!socket) return r(); try { socket.close(() => r()); } catch { r(); } socket = null; }); },
  };
}
