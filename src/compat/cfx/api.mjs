// FiveM-style server JavaScript API for resources in FiveM format (our own implementation of the documented
// function names and behaviour; no code from any other project).
//
// One core is shared by every FiveM-format resource, as on FiveM: events triggered with TriggerEvent reach handlers
// in all of them, exports work across them, convars are server-wide. globalsFor(rc) builds one resource's globals.
//
// Mapping to the community server:
//   player server id      the player's account id (sub); guests are negative
//   GetPlayerIdentifiers  ["cso:<sub>", "license:<per-server HMAC>"] (+ "ip:<addr>" only with compat.exposeIp)
//   TriggerClientEvent    an `ev` message to v2 clients (spec/PROTOCOL.md)
//   routing buckets       the server's routing buckets
//   GlobalState, Player(src).state, Entity(id).state   the server's state bags
//   RegisterCommand       a chat command (restricted: admins) and a console command
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { joaatSigned, maskIp, loadIdKey, licenseOf, safeJoin, readBody } from '../util.mjs';

export const PED_BASE = 0x40000000;   // player ped handles: PED_BASE + n, never a world entity id
const TICK_MS = 50;

export function createCfxCore({ server, manager, cfg = {}, version = '', log = () => {}, fetch = globalThis.fetch }) {
  const compat = cfg.compat || {};
  const exposeIp = compat.exposeIp === true;
  const idKey = loadIdKey(cfg.dataDir || null);
  const handlers = new Map();      // event name -> [{cookie, rc, fn}]
  const netSafe = new Map();       // event name -> Set(resource name)
  const cancelStack = [];
  let nextCookie = 1;
  const convars = new Map();       // name -> {value: string, replicated}
  for (const [k, v] of Object.entries(cfg.convars || {})) {
    if (v && typeof v === 'object') convars.set(k, { value: String(v.value ?? ''), replicated: !!v.replicated });
    else convars.set(k, { value: String(v ?? ''), replicated: false });
  }
  const peds = new Map(), pedOwner = new Map();
  let nextPed = 1;
  const offs = [];
  const bucketSettings = new Map();

  // ---- identity ----
  const sub = (src) => { const n = Number(src); return Number.isSafeInteger(n) ? n : null; };
  const player = (src) => (sub(src) == null ? null : server.player(sub(src)));
  function identifiersOf(src) {
    const p = player(src);
    if (!p) return [];
    const ids = [`cso:${p.id}`, `license:${licenseOf(idKey, p.id)}`];
    if (exposeIp && p.ip) ids.push(`ip:${p.ip}`);
    return ids;
  }
  const endpointOf = (src) => { const p = player(src); return p ? (exposeIp ? p.ip : maskIp(p.ip)) : null; };
  function pedOf(src) {
    const s = sub(src);
    if (s == null || !server.player(s)) return 0;
    if (!peds.has(s)) { const h = PED_BASE + nextPed++; peds.set(s, h); pedOwner.set(h, s); }
    return peds.get(s);
  }

  // ---- convars ----
  function derived(k) {
    const s = server.statusInfo(), meta = server.meta || {};
    switch (k) {
      case 'sv_hostname': case 'sv_projectName': return s.name;
      case 'sv_projectDesc': return meta.description || '';
      case 'sv_maxclients': case 'sv_maxClients': return String(s.maxPlayers);
      case 'locale': return meta.language || 'en-US';
      case 'tags': return (meta.tags || []).join(',');
      case 'gametype': return cfg.mp?.gamemode || 'Freeroam';
      case 'mapname': return 'San Andreas';
      case 'version': return `CSO-Server ${version}`;
      case 'onesync': return 'on';
      default: return undefined;
    }
  }
  const getConvar = (k, def = '') => { const c = convars.get(String(k)); if (c) return c.value; const d = derived(String(k)); return d === undefined ? def : d; };
  function setConvar(k, v, replicated = false) {
    const key = String(k), value = String(v ?? '');
    const was = convars.get(key);
    convars.set(key, { value, replicated: replicated || !!was?.replicated });
    if (replicated || was?.replicated) { try { server.emitNet(-1, 'cso:convar', key, value); } catch (e) { log(`convar ${key}: ${e.message}`); } }
  }
  const replicatedConvars = () => Object.fromEntries([...convars].filter(([, c]) => c.replicated).map(([k, c]) => [k, c.value]));
  const allConvars = () => {
    const out = {};
    for (const k of ['sv_hostname', 'sv_projectName', 'sv_projectDesc', 'sv_maxClients', 'locale', 'tags', 'gametype', 'mapname', 'onesync']) out[k] = derived(k);
    for (const [k, c] of convars) out[k] = c.value;
    return out;
  };

  // ---- events ----
  function dispatch(name, args = [], { source = '', fromNet = false } = {}) {
    const list = handlers.get(name);
    const frame = { canceled: false };
    if (!list?.length) return frame;
    cancelStack.push(frame);
    try {
      for (const h of [...list]) {
        if (fromNet && !netSafe.get(name)?.has(h.rc.name)) continue;
        h.rc.invoke(h.fn, args, { source });
      }
    } finally { cancelStack.pop(); }
    return frame;
  }
  function addHandler(rc, name, fn) {
    if (typeof fn !== 'function') throw new TypeError('AddEventHandler: the handler must be a function');
    const cookie = { __cfxCookie: nextCookie++, name: String(name) };
    const h = { cookie, rc, fn };
    if (!handlers.has(cookie.name)) handlers.set(cookie.name, []);
    handlers.get(cookie.name).push(h);
    rc.track(() => removeHandler(cookie));
    return cookie;
  }
  function removeHandler(cookie) {
    const list = handlers.get(cookie?.name);
    if (!list) return false;
    const i = list.findIndex((h) => h.cookie === cookie || h.cookie.__cfxCookie === cookie?.__cfxCookie);
    if (i < 0) return false;
    list.splice(i, 1);
    if (!list.length) handlers.delete(cookie.name);
    return true;
  }
  function markNet(rc, name) {
    const n = String(name);
    if (!netSafe.has(n)) netSafe.set(n, new Set());
    netSafe.get(n).add(rc.name);
    rc.track(() => { netSafe.get(n)?.delete(rc.name); if (!netSafe.get(n)?.size) netSafe.delete(n); });
  }

  // ---- hooks into the server, installed once ----
  const onJoin = (p) => {
    const src = p.id;
    const reasons = [];
    let deferred = null;
    const deferrals = {
      defer() { deferred = deferred || { done: false }; }, update() {}, presentCard() {}, handover() {},
      done(reason) { if (deferred) deferred.done = true; if (reason) server.kick(src, String(reason)); },
    };
    const frame = dispatch('playerConnecting', [p.name, (r) => reasons.push(String(r)), deferrals], { source: src });
    if (frame.canceled) { server.kick(src, reasons.at(-1) || 'Refused by the server.'); return; }
    if (server.player(src)) {
      dispatch('playerJoining', [String(src)], { source: src });
      const rep = replicatedConvars();
      if (Object.keys(rep).length && p.proto >= 2) { try { server.emitNet(src, 'cso:convars', rep); } catch { /* too big */ } }
    }
  };
  const onLeave = (p) => {
    dispatch('playerDropped', ['disconnected'], { source: p.id });
    const h = peds.get(p.id);
    if (h) { peds.delete(p.id); pedOwner.delete(h); server.stateBags.remove(`entity:${h}`); }
  };
  const onChat = (p, text) => dispatch('chatMessage', [p.id, p.name, text], { source: p.id });
  const offNet = server.onNetEvent('*', (p, name, ...args) => { if (netSafe.has(name)) dispatch(name, args, { source: p.id, fromNet: true }); });
  const onCreate = (e) => dispatch('entityCreated', [e.id]);
  const onRemove = (e) => dispatch('entityRemoved', [e.id]);
  server.events.on('playerJoin', onJoin); server.events.on('playerLeave', onLeave); server.events.on('chat', onChat);
  server.world.on('create', onCreate); server.world.on('remove', onRemove);
  offs.push(() => server.events.off('playerJoin', onJoin), () => server.events.off('playerLeave', onLeave), () => server.events.off('chat', onChat), offNet,
    () => server.world.off('create', onCreate), () => server.world.off('remove', onRemove));
  const lifecycle = {
    starting: (n) => dispatch('onResourceStarting', [n]),
    started: (n) => { dispatch('onResourceStart', [n]); dispatch('onServerResourceStart', [n]); },
    stopping: (n) => { dispatch('onResourceStop', [n]); dispatch('onServerResourceStop', [n]); },
  };
  for (const [ev, fn] of Object.entries(lifecycle)) { manager.events.on(ev, fn); offs.push(() => manager.events.off(ev, fn)); }

  // ---- state bag proxies ----
  function bagProxy(bag) {
    return new Proxy({}, {
      get(_, k) {
        if (typeof k === 'symbol') return undefined;
        if (k === 'set') return (key, value, replicated = true) => { bag.set(String(key), value, { replicated: !!replicated }); };
        if (k === 'get') return (key) => bag.get(String(key));
        if (k === '__data') return bag.all();
        return bag.get(k);
      },
      set(_, k, v) { bag.set(String(k), v); return true; },
      deleteProperty(_, k) { bag.delete(String(k)); return true; },
      has: (_, k) => bag.has(String(k)),
      ownKeys: () => bag.keys(),
      getOwnPropertyDescriptor: (_, k) => (bag.has(String(k)) ? { enumerable: true, configurable: true, writable: true, value: bag.get(String(k)) } : undefined),
    });
  }
  const globalState = bagProxy(server.globalState);

  // ---- entities ----
  const entityOf = (h) => server.world.get(Number(h));
  const coordsOf = (h) => {
    const n = Number(h);
    if (pedOwner.has(n)) { const p = server.player(pedOwner.get(n)); const pos = p?.pos; return pos ? [pos.x, pos.y, pos.z] : [0, 0, 0]; }
    const e = entityOf(n); return e ? [e.x, e.y, e.z] : [0, 0, 0];
  };
  const modelName = (m) => (typeof m === 'number' ? String(m >>> 0) : String(m ?? ''));

  // ---- one resource's globals ----
  function globalsFor(rc) {
    const sb = () => rc.sandbox;
    const Wait = (ms = 0) => new Promise((resolve) => sb().setTimeout(resolve, Math.max(0, Number(ms) || 0)));
    const ticks = new Map();
    let nextTick = 1;
    function setTick(fn) {
      if (typeof fn !== 'function') throw new TypeError('setTick: a function is needed');
      const id = nextTick++;
      let busy = false;
      const h = sb().setInterval(() => {
        if (busy) return;
        const r = fn();
        if (r && typeof r.then === 'function') { busy = true; r.then(() => { busy = false; }, (e) => { busy = false; rc.log(`tick error: ${e?.stack || e}`); }); }
      }, TICK_MS);
      ticks.set(id, h);
      return id;
    }
    const clearTick = (id) => { const h = ticks.get(id); if (h) { sb().clearInterval(h); ticks.delete(id); } };

    function TriggerClientEvent(name, target, ...args) {
      try {
        const t = Number(target);
        return server.emitNet(t === -1 ? -1 : t, String(name), ...args);
      } catch (e) { rc.log(`TriggerClientEvent ${name}: ${e.message}`); return 0; }
    }
    function RegisterNetEvent(name, fn) { markNet(rc, name); return typeof fn === 'function' ? addHandler(rc, name, fn) : undefined; }
    const AddEventHandler = (name, fn) => addHandler(rc, name, fn);
    const TriggerEvent = (name, ...args) => { dispatch(String(name), args, { source: '' }); };

    function RegisterCommand(name, handler, restricted = false) {
      const cmd = String(name).toLowerCase();
      rc.track(server.onCommand(cmd, (p, args) => rc.invoke(handler, [p.id, args, `${cmd}${args.length ? ` ${args.join(' ')}` : ''}`], { source: p.id }), { role: restricted ? 'admin' : null }));
      rc.addConsoleCommand(cmd, (args, raw) => handler(0, args, raw));
    }

    const exportsFn = new Proxy(function exports(name, fn) { rc.exportsTable.set(String(name), fn); }, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'prototype') return target[prop];
        return rc.exportsOf(prop);
      },
    });

    function setHttpHandler(fn) {
      rc.setHttpHandler(async (req, res, { url, rest }) => {
        const body = await readBody(req, 1 << 20);
        if (body === null) { res.writeHead(413); return res.end(); }
        let status = 200, headers = {}, started = false;
        const head = () => { if (!started) { started = true; res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers }); } };
        const fReq = {
          method: req.method, path: `/${rest}${url.search}`, headers: { ...req.headers }, address: exposeIp ? String(req.socket.remoteAddress || '') : maskIp(req.socket.remoteAddress), body,
          setDataHandler: (cb) => rc.invoke(cb, [body]), setCancelHandler() {},
        };
        const fRes = {
          writeHead(code, h = {}) { status = Number(code) || 200; headers = { ...headers, ...h }; },
          write(d) { head(); res.write(String(d)); },
          send(d) { head(); res.end(d == null ? '' : typeof d === 'string' || Buffer.isBuffer(d) ? d : String(d)); },
        };
        rc.invoke(fn, [fReq, fRes]);
      });
    }

    const resourceNames = () => manager.names();
    const g = {
      // events
      RegisterNetEvent, RegisterServerEvent: RegisterNetEvent, AddEventHandler, RemoveEventHandler: removeHandler, TriggerEvent, TriggerClientEvent,
      TriggerLatentClientEvent: (name, target, bps, ...args) => TriggerClientEvent(name, target, ...args),
      CancelEvent() { const f = cancelStack.at(-1); if (f) f.canceled = true; },
      WasEventCanceled: () => !!cancelStack.at(-1)?.canceled,
      on: AddEventHandler, onNet: RegisterNetEvent, emit: TriggerEvent, emitNet: TriggerClientEvent, removeEventListener: (name, cookie) => removeHandler(cookie),
      // commands
      RegisterCommand, ExecuteCommand: (line) => { manager.runConsoleCommand(String(line), (s) => rc.log(s)); },
      // players
      GetPlayers: () => server.playerList(2).map((p) => String(p.id)),
      GetNumPlayerIndices: () => server.playerList(2).length,
      GetPlayerFromIndex: (i) => { const p = server.playerList(2)[Number(i)]; return p ? String(p.id) : null; },
      GetPlayerName: (src) => player(src)?.name ?? null,
      GetPlayerIdentifiers: (src) => identifiersOf(src),
      GetNumPlayerIdentifiers: (src) => identifiersOf(src).length,
      GetPlayerIdentifier: (src, i) => identifiersOf(src)[Number(i)] ?? null,
      GetPlayerIdentifierByType: (src, type) => identifiersOf(src).find((id) => id.startsWith(`${type}:`)) ?? null,
      GetPlayerGuid: (src) => (player(src) ? licenseOf(idKey, sub(src)) : null),
      GetPlayerEndpoint: (src) => endpointOf(src),
      GetPlayerPing: (src) => (player(src) ? 0 : -1),
      GetPlayerLastMsg: () => 0,
      DropPlayer: (src, reason = '') => { server.kick(sub(src), String(reason)); },
      IsPlayerAceAllowed: (src) => !!player(src)?.role,   // any server role (mod, admin, owner) counts
      GetPlayerPed: (src) => pedOf(src),
      // convars
      GetConvar: (k, def = '') => getConvar(k, def),
      GetConvarInt: (k, def = 0) => { const v = parseInt(getConvar(k, ''), 10); return Number.isFinite(v) ? v : def; },
      GetConvarBool: (k, def = false) => { const v = String(getConvar(k, '')).toLowerCase(); return v === '' ? def : ['true', '1', 'yes', 'on'].includes(v); },
      SetConvar: (k, v) => setConvar(k, v, false),
      SetConvarReplicated: (k, v) => setConvar(k, v, true),
      SetConvarServerInfo: (k, v) => setConvar(k, v, false),
      // routing buckets
      GetPlayerRoutingBucket: (src) => server.buckets.get(sub(src)),
      SetPlayerRoutingBucket: (src, b) => { server.setBucket(sub(src), Number(b)); },
      GetEntityRoutingBucket: (h) => (pedOwner.has(Number(h)) ? server.buckets.get(pedOwner.get(Number(h))) : entityOf(h)?.bucket ?? 0),
      SetEntityRoutingBucket: (h, b) => { if (pedOwner.has(Number(h))) server.setBucket(pedOwner.get(Number(h)), Number(b)); else server.world.update(Number(h), { bucket: Number(b) }); },
      SetRoutingBucketPopulationEnabled: (b, on) => { bucketSettings.set(Number(b), { ...bucketSettings.get(Number(b)), population: !!on }); },
      SetRoutingBucketEntityLockdownMode: (b, mode) => { bucketSettings.set(Number(b), { ...bucketSettings.get(Number(b)), lockdown: String(mode) }); },
      // state bags
      GlobalState: globalState,
      Player: (src) => ({ state: bagProxy(server.stateBags.player(sub(src))) }),
      Entity: (h) => ({ state: bagProxy(server.stateBags.entity(Number(h))) }),
      // entities
      CreateVehicle(model, x, y, z, heading = 0) { const e = server.world.create({ kind: 'vehicle', model: modelName(model), x, y, z, h: heading }); rc.ownEntity(e.id); return e.id; },
      CreateVehicleServerSetter(model, type, x, y, z, heading = 0) { const e = server.world.create({ kind: 'vehicle', model: modelName(model), x, y, z, h: heading, data: { type: String(type) } }); rc.ownEntity(e.id); return e.id; },
      CreateObject(model, x, y, z) { const e = server.world.create({ kind: 'object', model: modelName(model), x, y, z }); rc.ownEntity(e.id); return e.id; },
      CreateObjectNoOffset(model, x, y, z) { const e = server.world.create({ kind: 'object', model: modelName(model), x, y, z }); rc.ownEntity(e.id); return e.id; },
      CreatePed(type, model, x, y, z, heading = 0) { const e = server.world.create({ kind: 'ped', model: modelName(model), x, y, z, h: heading }); rc.ownEntity(e.id); return e.id; },
      DeleteEntity: (h) => { rc.disownEntity(Number(h)); server.world.remove(Number(h)); },
      DoesEntityExist: (h) => pedOwner.has(Number(h)) || !!entityOf(h),
      GetEntityCoords: (h) => coordsOf(h),
      SetEntityCoords: (h, x, y, z) => { if (pedOwner.has(Number(h))) server.emitNet(pedOwner.get(Number(h)), 'cso:setPosition', { x, y, z }); else server.world.update(Number(h), { x, y, z }); },
      GetEntityHeading: (h) => (pedOwner.has(Number(h)) ? server.player(pedOwner.get(Number(h)))?.pos?.h ?? 0 : entityOf(h)?.h ?? 0),
      SetEntityHeading: (h, heading) => { if (!pedOwner.has(Number(h))) server.world.update(Number(h), { h: heading }); },
      GetEntityModel: (h) => { const m = entityOf(h)?.model ?? ''; return /^\d+$/.test(m) ? Number(m) | 0 : joaatSigned(m); },
      GetEntityType: (h) => (pedOwner.has(Number(h)) ? 1 : ({ ped: 1, vehicle: 2, object: 3 })[entityOf(h)?.kind] ?? 0),
      SetVehicleNumberPlateText: (h, text) => { server.world.update(Number(h), { data: { plate: String(text).slice(0, 8) } }); },
      GetVehicleNumberPlateText: (h) => entityOf(h)?.data?.plate ?? '',
      NetworkGetNetworkIdFromEntity: (h) => Number(h), NetworkGetEntityFromNetworkId: (id) => Number(id),
      NetworkGetEntityOwner: (h) => entityOf(h)?.owner ?? -1,
      GetAllVehicles: () => server.world.all({ kind: 'vehicle' }).map((e) => e.id),
      GetAllObjects: () => server.world.all({ kind: 'object' }).map((e) => e.id),
      GetAllPeds: () => [...server.world.all({ kind: 'ped' }).map((e) => e.id), ...peds.values()],
      GetHashKey: (s) => joaatSigned(s),
      // resources
      GetCurrentResourceName: () => rc.name,
      GetInvokingResource: () => null,
      GetResourceState: (name) => { const s = manager.stateOf(String(name)); return s === 'error' ? 'stopped' : s; },
      GetResourcePath: (name) => manager.get(String(name))?.desc.dir ?? null,
      GetNumResources: () => resourceNames().length,
      GetResourceByFindIndex: (i) => resourceNames()[Number(i)] ?? null,
      GetResourceMetadata(name, key, index = 0) {
        const m = manager.get(String(name))?.desc.manifest;
        if (!m) return null;
        const direct = { fx_version: m.fxVersion, name: m.name, author: m.author, description: m.description, version: m.version, ui_page: m.uiPage };
        if (key in direct) return Number(index) === 0 ? direct[key] ?? null : null;
        const v = m.meta?.[key]?.[Number(index)];
        return v == null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v);
      },
      LoadResourceFile(name, file) {
        const dir = manager.get(String(name))?.desc.dir;
        const p = dir && safeJoin(dir, file);
        try { return p ? fs.readFileSync(p, 'utf8') : null; } catch { return null; }
      },
      SaveResourceFile(name, file, data) {
        if (String(name) !== rc.name) return false;   // only your own folder
        const p = safeJoin(rc.dir, file);
        if (!p) return false;
        try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, String(data ?? '')); return true; } catch { return false; }
      },
      StartResource: (name) => manager.start(String(name)),
      StopResource: (name) => manager.stop(String(name)),
      // exports, timers, misc
      exports: exportsFn,
      setTick, clearTick, Wait,
      Citizen: Object.freeze({ CreateThread: (fn) => { sb().setImmediate(fn); }, CreateThreadNow: (fn) => fn(), Wait, SetTimeout: (ms, fn) => sb().setTimeout(fn, ms), ClearTimeout: (h) => sb().clearTimeout(h), Trace: (s) => rc.log(String(s).replace(/\n$/, '')) }),
      GetGameTimer: () => Math.floor(performance.now()),
      GetGameName: () => 'cso', GetGameBuildNumber: () => 0,
      PerformHttpRequest(url, cb, method = 'GET', data = '', headers = {}) {
        fetch(String(url), { method: String(method || 'GET').toUpperCase(), headers, body: ['GET', 'HEAD'].includes(String(method).toUpperCase()) ? undefined : String(data ?? '') })
          .then(async (r) => { const body = await r.text(); rc.invoke(cb, [r.status, body, Object.fromEntries(r.headers || [])]); })
          .catch((e) => rc.invoke(cb, [0, null, {}, e.message]));
      },
      SetHttpHandler: setHttpHandler,
      PrintStructuredTrace: (s) => rc.log(String(s)),
    };
    return g;
  }

  return {
    globalsFor, dispatch, identifiersOf, endpointOf, getConvar, setConvar, allConvars, replicatedConvars, pedOf, bucketSettings,
    handlersFor: (name) => (handlers.get(name) || []).length,
    close() { for (const off of offs.splice(0)) off(); },
  };
}
