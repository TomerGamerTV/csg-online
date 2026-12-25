// The community server's control plane (spec/PROTOCOL.md §1): newline-delimited JSON over TCP.
//
//   client -> {"t":"status"}                       one status line (§2.2), then the server closes
//   client -> {"t":"hello"[,"proto":2,"caps"]}     server -> {"t":"hello","serverId","nonce","exp","name"[, v2 fields]}
//   client -> {"t":"join", ...}                    server -> {"t":"welcome", ...} or {"t":"error","error","message"?} and close
//     public:  {"ticket"}                                  (cso-join:v1 ticket from the account server)
//     LAN:     {"mode":"online","ticket"}                  (cso-lan:v1 ticket)
//              {"mode":"cert","cert","proof"}              (offline identity cert + device proof)
//              {"mode":"guest","name"}                     (when the host allows guests)
//              any of them with "pw" when the server has a password
//   joined, v1: chat, status, who, ping              v2 adds: pos, ev, bag, bucket (request), session
//   server -> chat, presence, players, pong, notice, joined, left, kicked, error; v2 adds ev, bag, ent+, ent~, ent-, bucket, session
//
// Gameplay handoff (spec/PROTOCOL.md §7.1, public servers with gameplay.enabled): after the welcome the server admits the
// player on the account server (POST /cso/servers/admit) and sends {"t":"session","scope":"c:<serverId>","economy":
// "sandbox","character","maxPlayers"}; the app then plays CSG Online in that scope, with a sandbox character. Leave, kick
// and ban release the admission; every heartbeat lists the joined players (playerIds), which renews theirs. LAN mode
// sends no session message: a Node LAN server has no game ticket, so it can't own a lan:<sid> scope (§7.2 is the host
// app's job).
//
// v1 clients (a hello without proto:2) get exactly the v1 messages and shapes. Everything a server resource needs is
// on the returned object: player join/leave hooks, net events, commands, HTTP routes, the world, state bags, routing
// buckets, moderation and the audit log.
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DEFAULT_ACCOUNT_URL } from '../defaults.mjs';
import { kidOf, verifyJoinTicket, verifyLanTicket, verifyIdentityCert, verifyPasswordProof, passwordKey } from './ticket.mjs';
import { buildStatusJson, createStatusResponder, flagsOf } from './status.mjs';
import { createModerationStore, ROLES } from '../moderation/store.mjs';
import { createAuditLog } from '../moderation/audit.mjs';
import { World, createEntitySync } from '../world/entities.mjs';
import { StateBags } from '../world/statebags.mjs';
import { Buckets, validBucket } from '../world/buckets.mjs';
import { InterestGrid } from '../world/interest.mjs';
import { createHttpServer, createRouter } from '../content/http.mjs';
import { createKeyStore, loadOrCreateHostIdentity } from '../lan/identity.mjs';

export const PROTO = 2;
export const SERVER_CAPS = Object.freeze(['mods', 'events', 'bags', 'world']);
export const AUTH_TIERS = Object.freeze(['online', 'cert', 'guest']);
const HELLO_SECS = 60;
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const cleanMotd = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 300);
const EV_NAME = /^[\w:.\-/]{1,64}$/;
const finite = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e7;
// How long until an admission is asked for again: about 1 s, 2 s, 4 s ... 30 s, each half to one and a half times that, so
// that players and servers don't all come back together. Never before a Retry-After (seconds or a date; at most 10 min).
export function admitRetryMs(tries, retryAfter = null, random = Math.random) {
  const step = Math.min(30_000, 1000 * 2 ** Math.min(tries, 5));
  const secs = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) : (Date.parse(retryAfter) - Date.now()) / 1000) : 0;
  return Math.max(0, Math.min(600, secs || 0)) * 1000 + step * (0.5 + random());
}
const listOf = (v, sep = ',') => (Array.isArray(v) ? v : String(v ?? '').split(sep)).map((x) => String(x).trim()).filter(Boolean);

// A token bucket: take() is false when empty.
function bucket(burst, perSec) {
  let n = burst, t = Date.now();
  return { take() { const at = Date.now(); n = Math.min(burst, n + ((at - t) / 1000) * perSec); t = at; if (n < 1) return false; n -= 1; return true; } };
}

export function createServer(opts = {}) {
  let { maxPlayers = 32 } = opts;
  const {
    accountUrl = DEFAULT_ACCOUNT_URL, secret = null, lanMode = false, password = null,
    perIp = 4, halfOpenCap = 256, helloTimeoutMs = 10_000, idleMs = 120_000, heartbeatMs = 30_000, heartbeatMeta = true, holdPlayers = false, scanNoticeMs = 10_000,
    version = '0.3.0', name = '', motd = '', description = '', rules = [], tags = [], language = '', ops = [], trustStaff = true,
    dataDir = null, banFile = null, whitelist, flavor = 'cso', publicAddrs = [], chatBurst = 5, chatPerSec = 0.5,
    evBurst = 20, evPerSec = 20, evMaxBytes = 8192, posPerSec = 20, maxLine = 16_384, preAuthMaxLine = 4096,
    httpPort = null, httpHost = null, udpStatus = false, content = null, keysCacheFile = dataDir ? path.join(dataDir, 'cso-keys-cache.json') : null,
    fetch = globalThis.fetch, now = () => Math.floor(Date.now() / 1000), log = () => {},
  } = opts;
  // Gameplay handoff (§7.1): {enabled (true), character ('copy' | 'fresh')}. Public servers only.
  const gameplay = { enabled: opts.gameplay?.enabled !== false, character: opts.gameplay?.character === 'fresh' ? 'fresh' : 'copy' };
  let { serverId } = opts;
  let identity = opts.identity || null;
  if (lanMode) {
    if (!/^lan:[0-9a-f]{16}$/.test(String(serverId || ''))) {
      identity ||= loadOrCreateHostIdentity(dataDir);
      serverId = identity.serverId;
    }
  } else {
    if (!/^s[0-9a-f]{16}$/.test(String(serverId || ''))) throw new Error('CSO_SERVER_ID is the id from your account page (s + 16 hex)');
    if (!secret || String(secret).length < 32) throw new Error('CSO_SERVER_SECRET is the secret shown when you added the server');
  }
  const base = String(accountUrl).replace(/\/+$/, '');
  const lanAuth = lanMode ? listOf(opts.lanAuth ?? AUTH_TIERS).filter((t) => AUTH_TIERS.includes(t)) : ['online'];
  if (!lanAuth.length) throw new Error('lanAuth must allow at least one of online, cert, guest');
  if (password) passwordKey(password, serverId);   // derive once now, not on the first join
  const info = { id: serverId, name: clean(name, 40), motd: cleanMotd(motd), rules: listOf(rules, '|').map((r) => clean(r, 200)).filter(Boolean).slice(0, 20) };
  const meta = { description: clean(description, 500), tags: listOf(tags).map((t) => clean(t, 24).toLowerCase()).slice(0, 10), language: clean(language, 8), flavor: clean(flavor, 16) || 'cso' };
  const opIds = new Set(listOf(ops).map(Number).filter(Number.isSafeInteger));

  const moderation = opts.moderation || createModerationStore({ dir: dataDir, banFile, now, log });
  if (typeof whitelist === 'boolean' && moderation.whitelist().enabled !== whitelist) moderation.setWhitelist(whitelist);
  const audit = opts.audit || createAuditLog({ file: dataDir ? path.join(dataDir, 'audit.jsonl') : null, now, log });
  const keyStore = opts.keyStore || createKeyStore({ accountUrl: base, fetch, cacheFile: keysCacheFile, log });
  const events = new EventEmitter();
  events.setMaxListeners(200);
  const world = new World(), stateBags = new StateBags(), buckets = new Buckets(), interest = new InterestGrid();
  const router = createRouter();
  const startedAt = Date.now();
  const counters = { events: 0, chat: 0, pos: 0, joins: 0 };

  const players = new Map();        // sub -> {conn, claims, proto, status, chat, overs, ...}
  const perAddress = new Map();     // ip -> open connections
  const banned = new Map();         // sub -> until (unix s, Infinity = no end), from heartbeat revocations
  let halfOpen = 0, nextGuest = -1;
  // Until the mods are known (and, with startHost, the resources run) the port is open and answers `status`, but a `hello`
  // waits: a player let in earlier would be told there are no mods, and no resource would see them join.
  let isReady = false, setReady;
  const whenReady = new Promise((r) => { setReady = () => { isReady = true; r(); }; });
  // Which client builds may join, as the account server says in every heartbeat answer: per platform {min, block}.
  let clientRules = {};
  function versionProblem(c) {
    if (!Object.keys(clientRules).length) return null;
    const build = Number.isSafeInteger(c.build) ? c.build : 0, rule = clientRules[c.platform];
    const latest = String(rule?.latest || '') || 'the newest version';
    if (!build) return { error: 'client-unproven', message: `This version can't join: the game check couldn't confirm it. Update to ${latest}.` };
    if (rule && (build < (Number(rule.min) || 0) || (Array.isArray(rule.block) && rule.block.includes(build)))) return { error: 'client-version', message: `This version (build ${build}) can't join. Update to ${latest}.` };
    return null;
  }
  const isBanned = (sub) => {
    const until = banned.get(sub);
    if (until !== undefined && until > now()) return 'banned';
    return moderation.isBanned(sub) ? 'banned-here' : null;
  };

  // ---- roles: OPS from the config are owners; ops.json; our account staff (unless trustStaff is off) ----
  function roleOf(c) {
    if (!c || c.guest) return null;
    let best = opIds.has(c.sub) ? 'owner' : moderation.roleOf(c.sub);
    const staff = trustStaff ? ({ admin: 'admin', moderator: 'mod' })[c.staff?.role] : null;
    if (staff && (!best || ROLES[staff] > ROLES[best])) best = staff;
    return best;
  }
  const hasRole = (c, need) => !need || (ROLES[roleOf(c)] || 0) >= ROLES[need];

  // ---- sending ----
  const lineOf = (obj) => `${JSON.stringify(obj)}\n`;
  // What one player is sent in one turn of the event loop leaves in one write, right after that turn. The sockets have
  // TCP_NODELAY on, so nothing waits for the player's next ACK. write() is false once 64K characters wait: those
  // go out at once, so a long turn or a player who stopped reading holds back no more than before.
  const held = new Set();   // corked connections
  let flushSoon = false;
  const flush = (conn) => { if (held.delete(conn)) conn.uncork(); };
  const flushHeld = () => { flushSoon = false; for (const conn of held) flush(conn); };
  const sendLine = (conn, line) => {
    if (conn.destroyed || !conn.writable) return;
    if (!held.has(conn)) {
      held.add(conn); conn.cork();
      if (!flushSoon) { flushSoon = true; setImmediate(flushHeld); }
    }
    if (!conn.write(line)) flush(conn);
  };
  const send = (conn, obj) => { if (!conn.destroyed && conn.writable) sendLine(conn, lineOf(obj)); };
  // destroy() throws away what is held (end() sends it).
  const drop = (conn) => { flush(conn); conn.destroy(); };
  const publicOf = (p, proto = 1) => (proto >= 2
    ? { id: p.claims.sub, name: p.claims.name, staff: p.claims.staff || null, supporter: p.claims.supporter || null, guest: !!p.claims.guest, status: p.status || '' }
    : { id: p.claims.sub, name: p.claims.name, staff: p.claims.staff || null, status: p.status || '' });
  const list = (proto = 1) => [...players.values()].map((p) => publicOf(p, proto));
  // make(proto) -> message, so each client gets the shapes it understands. Encoded once per protocol, not per player.
  const broadcast = (make, except) => {
    const lines = new Map();
    for (const p of players.values()) {
      if (p.conn === except) continue;
      if (!lines.has(p.proto)) lines.set(p.proto, lineOf(typeof make === 'function' ? make(p.proto) : make));
      sendLine(p.conn, lines.get(p.proto));
    }
  };
  const v2 = () => [...players.values()].filter((p) => p.proto >= 2);
  const sendTo = (sub, obj) => { const p = players.get(sub); if (p) send(p.conn, obj); };

  // ---- the world: entities seen per player, state bag replication ----
  const viewerOf = (sub) => { const p = players.get(sub); return p && p.proto >= 2 ? { pos: p.pos, bucket: buckets.get(sub) } : null; };
  let lastMsg = null, lastLine = '';   // the sync hands the same object to every player who gets a change
  const entitySync = createEntitySync(world, {
    viewerOf, players: () => v2().map((p) => p.claims.sub),
    send(sub, msg) {
      const p = players.get(sub);
      if (!p) return;
      if (msg !== lastMsg) {
        lastMsg = msg;
        const state = msg.t === 'ent+' && stateBags.has(`entity:${msg.ent.id}`);
        lastLine = lineOf(state ? { ...msg, ent: { ...msg.ent, state: stateBags.snapshot(`entity:${msg.ent.id}`) } } : msg);
      }
      sendLine(p.conn, lastLine);
    },
  });
  world.on('colshape:enter', (e) => events.emit('colshapeEnter', e.shape, apiOf(e.player), e));
  world.on('colshape:exit', (e) => events.emit('colshapeExit', e.shape, apiOf(e.player), e));
  world.on('remove', (e) => stateBags.remove(`entity:${e.id}`));
  stateBags.on('change', (c) => {
    if (!c.replicated) return;
    const line = lineOf({ t: 'bag', target: c.bag, key: c.key, val: c.value === undefined ? null : c.value });
    const ent = c.bag.startsWith('entity:') ? Number(c.bag.slice(7)) : null;
    for (const p of v2()) {
      if (p.claims.sub === c.from) continue;   // the writer already has it
      if (ent != null && !entitySync.sees(p.claims.sub, ent)) continue;
      sendLine(p.conn, line);
    }
  });
  buckets.on('bucket', ({ id, to }) => {
    const p = players.get(id);
    if (!p) return;
    if (p.proto >= 2) send(p.conn, { t: 'bucket', bucket: to });
    world.playerMoved(id, p.pos, to);
    entitySync.refresh(id);
    events.emit('bucketChange', apiOf(id), to);
  });

  // A stable handle on a joined player for resources.
  function apiOf(sub) {
    const p = players.get(sub);
    if (!p) return null;
    if (p.api) return p.api;
    p.api = {
      id: sub, get name() { return p.claims.name; }, get staff() { return p.claims.staff || null; }, guest: !!p.claims.guest, proto: p.proto, auth: p.auth, ip: p.ip,
      get pos() { return p.pos; }, joinedAt: p.joinedAt, get supporter() { return p.claims.supporter || null; }, get bucket() { return buckets.get(sub); }, get role() { return roleOf(p.claims); }, get connected() { return players.get(sub) === p; },
      state: stateBags.player(sub), claims: p.claims,
      send: (msg) => send(p.conn, msg), notice: (text) => send(p.conn, { t: 'notice', text: clean(text, 500) }),
      emit: (evName, ...args) => emitNet(sub, evName, ...args), kick: (reason) => kick(sub, reason), setBucket: (b) => setBucket(sub, b),
      data: (key) => moderation.playerData(sub, key), setData: (key, val) => moderation.setPlayerData(sub, key, val),
    };
    return p.api;
  }

  // ---- gameplay handoff: admissions on the account server (§7.1) ----
  const gameplayOn = () => !lanMode && gameplay.enabled;
  async function accountPost(pathname, body) {
    const r = await fetch(`${base}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
    let j = {};
    try { j = await r.json(); } catch { /* not JSON */ }
    return { ...j, ok: r.ok, status: r.status, retryAfter: r.headers?.get?.('retry-after') };
  }
  async function release(sub, reason) {
    try {
      const r = await accountPost('/cso/servers/release', { player: sub, ...(reason ? { reason } : {}) });
      if (!r.ok) log(`gameplay release ${sub}: ${r.status} ${r.error || ''}`);
      return r;
    } catch (e) { log(`gameplay release ${sub}: ${e.message}`); return null; }
  }
  // After the welcome: admit, then tell the app where to play. A player who left meanwhile is released again.
  // The account server takes 60 of these at once and then 10 a second per server, so when many join together, or while
  // it can't be reached, some get no answer that counts: those are asked for again until the player is in or gone.
  async function admitGameplay(p, tries = 0) {
    const sub = p.claims.sub, who = `gameplay admit ${p.claims.name} (${sub})`;
    const here = () => players.get(sub) === p && !p.conn.writableEnded;   // a kicked player is still listed until the socket closes
    let r;
    try { r = await accountPost('/cso/servers/admit', { player: sub, character: gameplay.character }); }
    catch (e) { r = { ok: false, status: 0, error: e.message }; }
    if (!r.ok || !r.scope) {
      const again = !r.ok && (r.status === 0 || r.status === 429 || r.status >= 500) && here() && gameplayOn();
      if (!tries || !again) log(`${who}: ${r.status || 'no answer'} ${r.error || ''}${again ? ' (trying again)' : ''}`);
      if (again) setTimeout(() => { if (here() && gameplayOn()) admitGameplay(p, tries + 1); }, admitRetryMs(tries, r.retryAfter)).unref?.();
      return null;
    }
    if (players.get(sub) !== p) { if (!players.has(sub)) release(sub, p.releaseReason); return null; }
    p.scope = r.scope;
    if (tries) log(`${who}: admitted at try ${tries + 1}`);
    try {
      send(p.conn, { t: 'session', scope: r.scope, economy: 'sandbox', character: gameplay.character, maxPlayers });
      events.emit('gameplayAdmit', apiOf(sub), r.scope);
    } catch (e) { log(`${who}: ${e.message}`); }
    return r;
  }
  // The owner's wipe: every sandbox profile of this server (saves, stats, money) on the account server.
  async function wipeSandbox(by = 'console') {
    if (lanMode) return { ok: false, error: 'lan-mode' };
    const r = await accountPost('/cso/servers/wipe', {});
    if (r.ok) audit.record({ action: 'gameplay-wipe', by: String(by), profiles: r.profiles });
    log(`gameplay wipe by ${by}: ${r.ok ? `${r.profiles} profiles deleted` : `${r.status} ${r.error || ''}`}`);
    return r;
  }

  // ---- moderation ----
  function kick(sub, reason) {
    const p = players.get(sub);
    if (!p) return false;
    send(p.conn, { t: 'kicked', reason: String(reason || '') });
    p.conn.end();
    return true;
  }
  function ban(sub, { minutes = null, reason = '', by = 'console' } = {}) {
    sub = Number(sub);
    if (!Number.isSafeInteger(sub) || sub < 0) return false;
    // The admission ends as a ban (the app is told "banned" until an unban here lets a new admit through).
    const online = players.get(sub);
    if (online) online.releaseReason = 'ban'; else if (gameplayOn() && sub > 0) release(sub, 'ban');
    moderation.ban(sub, { minutes, reason, by, name: players.get(sub)?.claims.name });
    audit.record({ action: 'ban', by: String(by), target: sub, minutes: minutes || null, reason: clean(reason, 200) });
    kick(sub, reason || 'banned from this server');
    log(`ban ${sub}${minutes ? ` for ${minutes} min` : ''} by ${by}: ${reason}`);
    return true;
  }
  function unban(sub, by = 'console') { const had = moderation.unban(sub); if (had) audit.record({ action: 'unban', by: String(by), target: Number(sub) }); return had; }
  function mute(sub, { minutes = null, reason = '', by = 'console' } = {}) {
    sub = Number(sub);
    if (!Number.isSafeInteger(sub) || sub < 0) return false;
    moderation.mute(sub, { minutes, reason, by, name: players.get(sub)?.claims.name });
    audit.record({ action: 'mute', by: String(by), target: sub, minutes: minutes || null, reason: clean(reason, 200) });
    sendTo(sub, { t: 'notice', text: `You are muted on this server${minutes ? ` for ${minutes} minutes` : ''}${reason ? `: ${clean(reason, 200)}` : '.'}` });
    return true;
  }
  function unmute(sub, by = 'console') { const had = moderation.unmute(sub); if (had) { audit.record({ action: 'unmute', by: String(by), target: Number(sub) }); sendTo(Number(sub), { t: 'notice', text: 'You can chat again.' }); } return had; }
  function warn(sub, { reason = '', by = 'console' } = {}) {
    sub = Number(sub);
    if (!Number.isSafeInteger(sub) || sub < 0) return null;
    const w = moderation.warn(sub, { reason, by });
    audit.record({ action: 'warn', by: String(by), target: sub, reason: w.reason });
    sendTo(sub, { t: 'notice', text: `Warning from the server staff: ${w.reason || 'no reason given'}` });
    return w;
  }
  function setBucket(sub, b) {
    if (!validBucket(b)) throw new Error(`bad bucket ${b}`);
    if (!players.has(sub)) return false;
    buckets.set(sub, b);
    return true;
  }
  const find = (who) => (/^-?\d+$/.test(who) ? Number(who) : [...players.values()].find((p) => p.claims.name.toLowerCase() === String(who).toLowerCase())?.claims.sub);

  // ---- net events and commands from resources ----
  const netHandlers = new Map();   // name -> Set(fn)
  function onNetEvent(evName, fn) {
    if (!netHandlers.has(evName)) netHandlers.set(evName, new Set());
    netHandlers.get(evName).add(fn);
    return () => netHandlers.get(evName)?.delete(fn);
  }
  // target: a player id, -1 for everyone, an array of ids, or {bucket}. Only v2 clients get events.
  function emitNet(target, evName, ...args) {
    if (!EV_NAME.test(String(evName))) throw new Error(`bad event name ${evName}`);
    const json = JSON.stringify({ t: 'ev', name: evName, args }), line = `${json}\n`;
    if (json.length > evMaxBytes) throw new Error(`event ${evName} over ${evMaxBytes} bytes`);
    const ids = target === -1 ? [...players.keys()] : Array.isArray(target) ? target : typeof target === 'object' && target ? buckets.in(target.bucket ?? 0, players.keys()) : [target];
    let n = 0;
    for (const id of ids) { const p = players.get(id); if (p && p.proto >= 2) { sendLine(p.conn, line); n++; } }
    return n;
  }
  const commands = new Map();   // name -> {fn, role, help}
  function onCommand(cmdName, fn, { role = null, help = '' } = {}) {
    if (role && !Object.hasOwn(ROLES, role)) throw new Error(`role must be one of ${Object.keys(ROLES).join(', ')}`);
    commands.set(String(cmdName).toLowerCase(), { fn, role, help });
    return () => commands.delete(String(cmdName).toLowerCase());
  }

  const BUILTIN = {
    who: { role: null, help: '/who' }, rules: { role: null, help: '/rules' }, status: { role: null, help: '/status' },
    kick: { role: 'mod', help: '/kick <name|id> [reason]' }, ban: { role: 'mod', help: '/ban <name|id> [minutes] [reason]' }, unban: { role: 'mod', help: '/unban <id>' },
    mute: { role: 'mod', help: '/mute <name|id> [minutes] [reason]' }, unmute: { role: 'mod', help: '/unmute <name|id>' }, warn: { role: 'mod', help: '/warn <name|id> <reason>' },
    whitelist: { role: 'admin', help: '/whitelist on|off|add|remove|list [name|id]' }, say: { role: 'admin', help: '/say <text>' },
    op: { role: 'owner', help: '/op <name|id> [mod|admin|owner]' }, deop: { role: 'owner', help: '/deop <name|id>' },
  };
  const roleWord = { mod: 'operators', admin: 'admins', owner: 'owners' };
  function helpFor(c) {
    const all = [...Object.entries(BUILTIN), ...[...commands].map(([k, v]) => [k, { role: v.role, help: v.help || `/${k}` }])];
    const basic = all.filter(([, v]) => !v.role).map(([, v]) => v.help), more = all.filter(([, v]) => v.role && hasRole(c, v.role)).map(([, v]) => v.help);
    return `Commands: ${basic.join(', ')}${more.length ? `, ${more.join(', ')}` : ''}`;
  }

  function command(me, text) {
    const args = text.slice(1).split(/\s+/).filter((x, i) => x || i === 0);
    const cmd = String(args.shift() || '').toLowerCase();
    const who = args[0] || '', rest = args.slice(1);
    const reply = (t) => sendTo(me.sub, { t: 'notice', text: String(t) });
    const by = `${me.name} (${me.sub})`;
    const plugin = commands.get(cmd);
    if (plugin) {
      if (!hasRole(me, plugin.role)) return reply(`Only this server's ${roleWord[plugin.role]} can do that.`);
      events.emit('command', apiOf(me.sub), cmd, args);
      return Promise.resolve().then(() => plugin.fn(apiOf(me.sub), args, reply)).catch((e) => { log(`command /${cmd}: ${e.message}`); reply('That command failed.'); });
    }
    if (cmd === 'who') return reply(list().map((p) => `${p.name}${p.status ? ` (${p.status})` : ''}`).join(', ') || 'nobody');
    if (cmd === 'rules') return reply(info.rules.length ? info.rules.map((r, i) => `${i + 1}. ${r}`).join('\n') : 'No rules set.');
    if (cmd === 'status') return reply(`${players.size}/${maxPlayers} players, bucket ${buckets.get(me.sub)}, up ${Math.floor((Date.now() - startedAt) / 60000)} min.`);
    const b = Object.hasOwn(BUILTIN, cmd) ? BUILTIN[cmd] : null;   // /constructor and the like are no commands
    if (!b) return reply(helpFor(me));
    if (!hasRole(me, b.role)) return reply(`Only this server's ${roleWord[b.role]} can do that.`);
    events.emit('command', apiOf(me.sub), cmd, args);
    if (cmd === 'say') { const t = clean(args.join(' '), 300); if (t) { broadcast({ t: 'notice', text: t }); audit.record({ action: 'say', by, text: t }); } return; }
    if (cmd === 'whitelist') {
      const sub = who === 'add' || who === 'remove' ? rest[0] : null;
      if (who === 'on' || who === 'off') { moderation.setWhitelist(who === 'on'); audit.record({ action: `whitelist-${who}`, by }); return reply(`Whitelist ${who}.`); }
      if (who === 'list') { const w = moderation.whitelist(); return reply(`Whitelist ${w.enabled ? 'on' : 'off'}: ${[...w.ids, ...w.names].join(', ') || 'empty'}`); }
      if ((who === 'add' || who === 'remove') && sub) {
        const target = find(sub) ?? sub;
        if (who === 'add') moderation.whitelistAdd(target); else if (!moderation.whitelistRemove(target)) return reply(`${sub} isn't on the whitelist.`);
        audit.record({ action: `whitelist-${who}`, by, target });
        return reply(`${who === 'add' ? 'Added' : 'Removed'} ${sub}.`);
      }
      return reply(BUILTIN.whitelist.help);
    }
    const sub = find(who);
    if (!Number.isSafeInteger(sub)) return reply(`No player ${who || '(none given)'}.`);
    if (cmd === 'kick') {
      const ok = kick(sub, rest.join(' ') || `kicked by ${me.name}`);
      if (ok) audit.record({ action: 'kick', by, target: sub, reason: rest.join(' ') });
      return reply(ok ? `Kicked ${who}.` : `${who} isn't here.`);
    }
    if (cmd === 'unban') return reply(unban(sub, by) ? `Unbanned ${who}.` : `${who} wasn't banned here.`);
    if (cmd === 'unmute') return reply(unmute(sub, by) ? `Unmuted ${who}.` : `${who} wasn't muted here.`);
    if (cmd === 'deop') { const had = moderation.deop(sub); if (had) audit.record({ action: 'deop', by, target: sub }); return reply(had ? `${who} is no longer an operator.` : `${who} wasn't an operator.`); }
    if (cmd === 'op') {
      const role = Object.hasOwn(ROLES, rest[0] || '') ? rest[0] : 'mod';
      moderation.setOp(sub, role, { name: players.get(sub)?.claims.name || '', by });
      audit.record({ action: 'op', by, target: sub, role });
      sendTo(sub, { t: 'notice', text: `You are now a ${role} on this server.` });
      return reply(`${who} is now ${role}.`);
    }
    if (cmd === 'warn') { if (!rest.length) return reply(b.help); warn(sub, { reason: rest.join(' '), by }); return reply(`Warned ${who}.`); }
    const minutes = /^\d+$/.test(rest[0] || '') ? Number(rest.shift()) : null;
    if (cmd === 'mute') { mute(sub, { minutes, reason: rest.join(' '), by }); return reply(`Muted ${who}${minutes ? ` for ${minutes} minutes` : ''}.`); }
    ban(sub, { minutes, reason: rest.join(' '), by });
    return reply(`Banned ${who}${minutes ? ` for ${minutes} minutes` : ''}.`);
  }

  // ---- status ----
  const locked = () => (password ? 1 : 0) | (moderation.whitelist().enabled ? 2 : 0);
  const mods = () => content?.stats() || { count: 0, bytes: 0, hash: '' };
  function statusInfo() {
    const m = mods();
    return { serverId, name: info.name, motd: info.motd, players: players.size, maxPlayers, flavor: meta.flavor, locked: locked(), modsCount: m.count, modsHash: m.hash, version };
  }
  const udp = udpStatus ? createStatusResponder({ getInfo: () => ({ players: players.size, maxPlayers, name: info.name, flavor: meta.flavor, flags: flagsOf({ password: !!password, whitelist: moderation.whitelist().enabled, hasMods: mods().count > 0, lan: lanMode }) }), log }) : null;
  const http = httpPort != null ? createHttpServer({ content, router, log, health: () => ({ serverId, name: info.name, players: players.size, maxPlayers, proto: PROTO, version, lan: !!lanMode, uptimeSecs: Math.floor((Date.now() - startedAt) / 1000), modsHash: mods().hash }) }) : null;

  // ---- connections ----
  function allowedAddr(conn) {
    const local = String(conn.localAddress || '').replace(/^::ffff:/, ''), port = conn.localPort;
    const mine = new Set([...listOf(publicAddrs).map((a) => a.toLowerCase()), `${local}:${port}`, `[${local}]:${port}`]);
    return (addr) => {
      const a = addr.toLowerCase();
      if (mine.has(a)) return true;
      // Without configured public addresses (e.g. behind NAT) only the port can be checked.
      return !listOf(publicAddrs).length && Number(a.slice(a.lastIndexOf(':') + 1)) === port;
    };
  }

  const tcp = net.createServer({ allowHalfOpen: false, noDelay: true }, (conn) => {
    const ip = String(conn.remoteAddress || '').replace(/^::ffff:/, '');
    // No state for a stranger beyond a counter: per-address and global caps before anything is read.
    if ((perAddress.get(ip) || 0) >= perIp || halfOpen >= halfOpenCap) { conn.destroy(); return; }
    perAddress.set(ip, (perAddress.get(ip) || 0) + 1);
    halfOpen++;
    let state = 'new', nonce = null, nonceExp = 0, me = null, buf = '', proto = 1;
    let timer = setTimeout(() => conn.destroy(), helloTimeoutMs);
    const fail = (error, message) => { send(conn, { t: 'error', error, ...(message ? { message } : {}) }); conn.end(); };
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      buf += chunk;
      const limit = state === 'in' ? maxLine : preAuthMaxLine;
      if (buf.length > limit * 4) { drop(conn); return; }
      if (state === 'in') timer.refresh();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (line.length > (state === 'in' ? maxLine : preAuthMaxLine)) { drop(conn); return; }
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { fail('bad-json'); return; }
        if (!m || typeof m !== 'object' || Array.isArray(m)) { fail('bad-json'); return; }
        handle(m).catch((e) => { log(`conn ${ip}: ${e.message}`); drop(conn); });
      }
    });
    conn.on('error', () => {});
    conn.on('close', () => {
      clearTimeout(timer);
      if (state !== 'in') halfOpen--;
      const n = (perAddress.get(ip) || 1) - 1;
      if (n) perAddress.set(ip, n); else perAddress.delete(ip);
      const p = me && players.get(me.sub);
      if (p?.conn === conn) left(p);
    });

    async function authenticate(m, used) {
      const mode = m.mode || (m.cert ? 'cert' : 'online');
      if (!lanAuth.includes(mode)) return { error: 'auth-mode-refused' };
      if (password && !verifyPasswordProof(password, serverId, used, m.pw)) return { error: 'password' };
      if (mode === 'guest') {
        const guestName = clean(m.name, 24).replace(/[^\p{L}\p{N} _.\-]/gu, '') || 'Guest';
        return { ok: true, claims: { sub: nextGuest--, name: guestName, staff: null, muted: false, guest: true }, mode };
      }
      if (mode === 'cert') {
        const key = await keyStore.keyFor(kidOf(m.cert));
        return { ...verifyIdentityCert(m.cert, m.proof, { key, serverId, nonce: used, at: now() }), mode };
      }
      const key = await keyStore.keyFor(kidOf(m.ticket));
      const verify = lanMode ? verifyLanTicket : verifyJoinTicket;
      return { ...verify(m.ticket, { key, serverId, nonce: used, at: now(), allowedAddrs: allowedAddr(conn) }), mode };
    }

    let busy = false;
    async function handle(m) {
      if (state === 'new' && m.t === 'status') { send(conn, buildStatusJson(statusInfo())); conn.end(); state = 'done'; return; }
      if (state === 'new' && m.t === 'hello') {
        if (!isReady) {
          state = 'waiting';   // still under the handshake timeout, so nobody is held for long
          await whenReady;
          if (conn.destroyed) return;
          timer.refresh();
        }
        proto = m.proto >= 2 ? PROTO : 1;
        nonce = crypto.randomBytes(32).toString('base64url'); nonceExp = now() + HELLO_SECS; state = 'hello';
        const hello = { t: 'hello', serverId, nonce, exp: nonceExp, name: info.name };
        if (proto >= 2) Object.assign(hello, { proto: PROTO, motd: info.motd, flavor: meta.flavor, auth: lanAuth, pwRequired: !!password, caps: lanMode ? [...SERVER_CAPS, 'lan'] : [...SERVER_CAPS], modsHash: mods().hash });
        send(conn, hello);
        return;
      }
      if (state === 'hello' && m.t === 'join' && !busy) {
        busy = true;
        const used = nonce; nonce = null;   // single use, whatever the outcome
        if (now() > nonceExp) return fail('expired');
        const v = await authenticate(m, used);
        if (!v.ok) return fail(v.error);
        const c = v.claims;
        if (!c.guest) {
          const b = isBanned(c.sub);
          if (b) return fail(b);
        }
        if (!moderation.isWhitelisted(c.guest ? null : c.sub, c.guest ? '' : c.name)) return fail('not-whitelisted');
        if (v.mode === 'online') { const vp = versionProblem(c); if (vp) return fail(vp.error, vp.message); }
        const old = players.get(c.sub);
        if (!old && players.size >= maxPlayers) return fail('full');
        if (conn.destroyed) return;
        if (old) kick(c.sub, 'signed in somewhere else');   // one connection per player
        clearTimeout(timer);
        timer = setTimeout(() => { send(conn, { t: 'kicked', reason: 'idle' }); conn.end(); }, idleMs);
        state = 'in'; halfOpen--; me = c;
        const p = { conn, claims: c, proto, ip, auth: v.mode, status: '', chat: { n: chatBurst, t: Date.now() }, overs: 0, ev: bucket(evBurst, evPerSec), evOvers: 0, posRate: bucket(posPerSec * 2, posPerSec), pos: null, joinedAt: Date.now() };
        if (old) { cleanupWorld(c.sub); players.delete(c.sub); }
        players.set(c.sub, p);
        moderation.touchPlayer(c.sub, { name: c.name });
        const role = roleOf(c);
        if (proto >= 2) {
          const m2 = mods();
          send(conn, {
            t: 'welcome', proto: PROTO, you: publicOf(p, 2), players: list(2),
            server: { ...info, flavor: meta.flavor, description: meta.description, tags: meta.tags, language: meta.language, modsUrl: '/mods/manifest.json', modsHash: m2.hash, httpPort: http ? (http.server.address()?.port ?? httpPort) : null,
              // false: this server never sends a session message (LAN mode, or gameplay.enabled false), so apps say it
              // has chat only instead of waiting for a game (§1.1, §7).
              gameplay: gameplayOn() },
            op: !!role, role, bucket: buckets.get(c.sub), globalState: stateBags.snapshot('global'),
          });
          for (const q of players.values()) {
            if (q === p) continue;
            const snap = stateBags.snapshot(`player:${q.claims.sub}`);
            for (const [k, val] of Object.entries(snap)) send(conn, { t: 'bag', target: `player:${q.claims.sub}`, key: k, val });
          }
          entitySync.refresh(c.sub);
        } else send(conn, { t: 'welcome', you: publicOf(p), players: list(), server: info, op: !!role });
        broadcast((pr) => ({ t: 'joined', player: publicOf(p, pr) }), conn);
        log(`joined: ${c.name} (${c.sub}${c.guest ? ', guest' : ''}, ${v.mode}) from ${ip}`);
        counters.joins++;
        events.emit('playerJoin', apiOf(c.sub));
        // v1 clients can't play CSG Online from here, so they aren't admitted.
        if (gameplayOn() && proto >= 2 && !c.guest && c.sub > 0) admitGameplay(p);
        return;
      }
      if (state === 'in') return inSession(m);
      if (state === 'done') return;
      fail('unexpected');
    }

    function inSession(m) {
      const p = players.get(me.sub);
      if (!p || p.conn !== conn) return;
      if (m.t === 'ping') return send(conn, { t: 'pong' });
      if (m.t === 'who') return send(conn, { t: 'players', players: list(p.proto) });
      if (m.t === 'status') {
        p.status = clean(m.text, 60);
        return broadcast((pr) => ({ t: 'presence', player: publicOf(p, pr) }));
      }
      if (m.t === 'chat') {
        const text = clean(m.text, 200);
        if (!text) return;
        // Chat flood: a small bucket per player; a player who keeps going past it is kicked.
        const at = Date.now();
        p.chat.n = Math.min(chatBurst, p.chat.n + ((at - p.chat.t) / 1000) * chatPerSec); p.chat.t = at;
        if (p.chat.n < 1) { if (++p.overs >= 10) kick(me.sub, 'flooding the chat'); else send(conn, { t: 'error', error: 'slow-down' }); return; }
        p.chat.n -= 1;
        counters.chat++;
        if (text.startsWith('/')) return command(me, text);
        if (me.muted) return;
        if (moderation.isMuted(me.sub)) return send(conn, { t: 'notice', text: 'You are muted on this server.' });
        events.emit('chat', apiOf(me.sub), text);
        broadcast((pr) => ({ t: 'chat', from: publicOf(p, pr), text }));
        return;
      }
      if (p.proto < 2) return;   // unknown messages from a v1 player are ignored
      if (m.t === 'pos') {
        if (!p.posRate.take()) return;
        if (![m.x, m.y, m.z].every(finite)) return send(conn, { t: 'error', error: 'bad-pos' });
        const pos = { x: m.x, y: m.y, z: m.z, h: finite(m.h) ? m.h : 0, vx: finite(m.vx) ? m.vx : 0, vy: finite(m.vy) ? m.vy : 0, vz: finite(m.vz) ? m.vz : 0, veh: Number.isSafeInteger(m.veh) ? m.veh : 0 };
        p.pos = pos;
        counters.pos++;
        const moved = interest.update(me.sub, pos.x, pos.y).moved;
        world.playerMoved(me.sub, pos, buckets.get(me.sub));
        if (moved) entitySync.refresh(me.sub);
        events.emit('pos', apiOf(me.sub), pos);
        return;
      }
      if (m.t === 'ev') {
        if (!p.ev.take()) { if (++p.evOvers >= 200) kick(me.sub, 'flooding events'); else send(conn, { t: 'error', error: 'slow-down' }); return; }
        const args = m.args === undefined ? [] : m.args;
        if (!EV_NAME.test(String(m.name)) || !Array.isArray(args)) return send(conn, { t: 'error', error: 'bad-event' });
        if (JSON.stringify(args).length > evMaxBytes) return send(conn, { t: 'error', error: 'too-large' });
        const api = apiOf(me.sub);
        counters.events++;
        events.emit('netEvent', api, m.name, args);
        for (const key of [m.name, '*']) for (const fn of netHandlers.get(key) || []) {
          try { const r = key === '*' ? fn(api, m.name, ...args) : fn(api, ...args); if (r?.catch) r.catch((e) => log(`event ${m.name}: ${e.message}`)); }
          catch (e) { log(`event ${m.name}: ${e.message}`); }
        }
        return;
      }
      if (m.t === 'bag') {
        const target = String(m.target || '');
        const ent = /^entity:(\d+)$/.exec(target);
        const mine = target === `player:${me.sub}` || (ent && world.get(Number(ent[1]))?.owner === me.sub);
        if (!mine) return send(conn, { t: 'error', error: 'bag-denied' });
        try { stateBags.bag(target).set(String(m.key), m.val === null ? undefined : m.val, { from: me.sub }); }
        catch { return send(conn, { t: 'error', error: 'bag-invalid' }); }
        return;
      }
      if (m.t === 'bucket') {
        // Buckets are the server's to set; a resource may honour the request.
        if (events.listenerCount('bucketRequest')) events.emit('bucketRequest', apiOf(me.sub), m.bucket);
        else send(conn, { t: 'error', error: 'bucket-denied' });
        return;
      }
      if (m.t === 'session') {
        events.emit('session', apiOf(me.sub), { mode: clean(m.mode, 8), hostAddr: clean(m.hostAddr, 64), sessionId: clean(m.sessionId, 64) });
        return;
      }
      // Unknown messages from a joined player are ignored (newer clients).
    }
  });

  function cleanupWorld(sub) {
    interest.remove(sub);
    world.playerGone(sub);
    entitySync.drop(sub);
    buckets.remove(sub);
    stateBags.remove(`player:${sub}`);
  }
  function left(p) {
    const sub = p.claims.sub;
    const api = apiOf(sub);
    cleanupWorld(sub);   // while the player is still listed, so colshape exits name them
    players.delete(sub);
    if (p.scope || p.releaseReason) release(sub, p.releaseReason);   // a ban counts even while the admission is still being asked for
    moderation.addPlaytime(sub, (Date.now() - p.joinedAt) / 1000);
    broadcast((pr) => ({ t: 'left', player: publicOf(p, pr) }));
    events.emit('playerLeave', api);
  }

  // ---- heartbeat (public servers): listing, player count, and the revocations since the last one ----
  function heartbeatBody() {
    const body = { players: players.size, maxPlayers, version };
    // The joined players' ids renew their gameplay admissions on the account server (§7.1).
    if (gameplayOn()) body.playerIds = [...players.keys()].filter((id) => id > 0);
    if (!heartbeatMeta) return body;
    const m = mods();
    return { ...body, proto: PROTO, motd: info.motd, description: meta.description, flavor: meta.flavor, tags: meta.tags, language: meta.language, modsCount: m.count, modsBytes: m.bytes, locked: locked() };
  }
  async function heartbeat() {
    if (lanMode) return null;
    try {
      const r = await fetch(`${base}/cso/servers/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: JSON.stringify(heartbeatBody()) });
      const j = await r.json();
      if (!r.ok) { log(`heartbeat: ${r.status} ${j.error || ''} ${j.message || ''}`); return j; }
      if (j.clients && typeof j.clients === 'object') clientRules = j.clients;
      for (const x of j.revoked || []) {
        if (x.action === 'unban') { banned.delete(x.sub); continue; }
        if (x.action === 'ban') banned.set(x.sub, x.minutes ? now() + x.minutes * 60 : Infinity);
        kick(x.sub, x.reason || x.action);
      }
      events.emit('heartbeat', j);
      return j;
    } catch (e) { log(`heartbeat: ${e.message}`); return null; }
  }

  let hbTimer = null, udpAddr = null, httpAddr = null;
  return {
    // v1 API
    tcp, players, heartbeat, kick, ban, unban, info, clientRules: () => clientRules,
    list: () => list(1),
    bans: () => moderation.bans(),
    say(text) { const t = clean(text, 300); if (t) broadcast({ t: 'notice', text: t }); },
    // v2
    get serverId() { return serverId; }, lanMode: !!lanMode, lanAuth, identity, meta, keyStore,
    events, world, stateBags, globalState: stateBags.global, buckets, interest, moderation, audit, content, router, lan: { identity },
    mute, unmute, warn, setBucket, emitNet, onNetEvent, onCommand, statusInfo, roleOf: (sub) => roleOf(players.get(sub)?.claims || { sub }),
    player: apiOf, playerList: (proto = 2) => list(proto),
    onPlayerJoin: (fn) => { events.on('playerJoin', fn); return () => events.off('playerJoin', fn); },
    onPlayerLeave: (fn) => { events.on('playerLeave', fn); return () => events.off('playerLeave', fn); },
    registerHttpRoute: (method, p, handler) => router.add(method, p, handler),
    sendSession(target, s) { const msg = { t: 'session', mode: s.mode, hostAddr: s.hostAddr, sessionId: s.sessionId, token: s.token }; for (const id of Array.isArray(target) ? target : [target]) { const p = players.get(id); if (p?.proto >= 2) send(p.conn, msg); } },
    setMotd(text) { info.motd = cleanMotd(text); },
    // Live changes from the admin panel / a config reload (the MOTD has setMotd).
    setInfo({ name: n, description: d, rules: r, tags: t, language: l, maxPlayers: mp } = {}) {
      if (n !== undefined) info.name = clean(n, 40);
      if (d !== undefined) meta.description = clean(d, 500);
      if (r !== undefined) info.rules = listOf(r, '|').map((x) => clean(x, 200)).filter(Boolean).slice(0, 20);
      if (t !== undefined) meta.tags = listOf(t).map((x) => clean(x, 24).toLowerCase()).slice(0, 10);
      if (l !== undefined) meta.language = clean(l, 8);
      if (mp !== undefined && Number.isInteger(Number(mp)) && Number(mp) >= 1 && Number(mp) <= 1024) maxPlayers = Number(mp);
    },
    stats: () => ({ ...counters, startedAt, players: players.size, maxPlayers }),
    // Gameplay handoff (§7.1): the settings, live changes from the admin panel, and the owner's sandbox wipe.
    gameplay: () => ({ ...gameplay, active: gameplayOn() }),
    setGameplay({ enabled, character } = {}) {
      if (typeof enabled === 'boolean') gameplay.enabled = enabled;
      if (character === 'copy' || character === 'fresh') gameplay.character = character;
      return { ...gameplay, active: gameplayOn() };
    },
    wipeSandbox,
    ready: () => setReady(),   // holdPlayers: players keep waiting after the mods are read, until this is called
    httpAddress: () => httpAddr, udpAddress: () => udpAddr,
    async listen(port, host) {
      const addr = await new Promise((resolve, reject) => { tcp.once('error', reject); tcp.listen(port, host, () => { tcp.off('error', reject); resolve(tcp.address()); }); });
      if (content) {
        const t0 = Date.now();
        const slow = setInterval(() => log(`mods: still reading the files after ${Math.round((Date.now() - t0) / 1000)} s; players can join when that is done`), scanNoticeMs);
        try { await content.scan(); } catch (e) { log(`mods: ${e.message}`); } finally { clearInterval(slow); }
      }
      if (!holdPlayers) setReady();
      if (udp) { try { udpAddr = await udp.listen(addr.port, host); } catch (e) { log(`udp status on ${addr.port}: ${e.message}`); } }
      if (http) {
        // Without its HTTP port the server doesn't start: let go of the game port too, or the process would stay up half started.
        try { httpAddr = await http.listen(httpPort, httpHost ?? host); } catch (e) { await Promise.all([new Promise((r) => tcp.close(() => r())), udpAddr && udp.close()]); throw e; }
      }
      if (heartbeatMs && !lanMode) { heartbeat(); hbTimer = setInterval(heartbeat, heartbeatMs); hbTimer.unref?.(); }
      return addr;
    },
    async close() {
      clearInterval(hbTimer);
      for (const p of players.values()) drop(p.conn);
      // Before the save: their connections report the end only after it. A failing leave handler must not stop the save.
      for (const p of [...players.values()]) try { left(p); } catch (e) { log(`leave ${p.claims.sub}: ${e.message}`); }
      entitySync.stop();
      moderation.flush();
      await Promise.all([new Promise((r) => tcp.close(() => r())), udp?.close(), http?.close()]);
    },
  };
}
