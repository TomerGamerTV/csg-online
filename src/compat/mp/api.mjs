// RAGE:MP-style `mp` namespace for packages in packages/<name>/ (our own implementation of the documented names and
// behaviour; no code from any other project).
//
// One core is shared by all packages, as on RAGE:MP: mp.events handlers from every package see the same events.
// globalsFor(rc) gives one package its `mp` (entities it creates are removed when it stops).
//
// Mapping to the community server:
//   player.id            the account id (guests negative); player.socialClub is "cso:<id>"
//   player.dimension     the routing bucket
//   setVariable/getVariable   the player's (or entity's) state bag
//   health/armour/alpha  state bag keys mp:health, mp:armour, mp:alpha
//   player.call          an `ev` message to the player (v2 clients)
//   mp.vehicles/objects/blips/markers/colshapes   world entities; colshape enter/exit come from `pos` updates
//   mp.world.time / weather   GlobalState "time" and "weather"
import { World } from '../../world/entities.mjs';
import { joaat, maskIp } from '../util.mjs';

export class Vector3 {
  constructor(x = 0, y = 0, z = 0) {
    if (x && typeof x === 'object') { ({ x = 0, y = 0, z = 0 } = Array.isArray(x) ? { x: x[0], y: x[1], z: x[2] } : x); }
    this.x = Number(x) || 0; this.y = Number(y) || 0; this.z = Number(z) || 0;
  }
  static of(v) { return v instanceof Vector3 ? v : new Vector3(v); }
  add(v) { v = typeof v === 'number' ? new Vector3(v, v, v) : Vector3.of(v); return new Vector3(this.x + v.x, this.y + v.y, this.z + v.z); }
  subtract(v) { v = typeof v === 'number' ? new Vector3(v, v, v) : Vector3.of(v); return new Vector3(this.x - v.x, this.y - v.y, this.z - v.z); }
  multiply(v) { v = typeof v === 'number' ? new Vector3(v, v, v) : Vector3.of(v); return new Vector3(this.x * v.x, this.y * v.y, this.z * v.z); }
  divide(v) { v = typeof v === 'number' ? new Vector3(v, v, v) : Vector3.of(v); return new Vector3(this.x / v.x, this.y / v.y, this.z / v.z); }
  dot(v) { v = Vector3.of(v); return this.x * v.x + this.y * v.y + this.z * v.z; }
  cross(v) { v = Vector3.of(v); return new Vector3(this.y * v.z - this.z * v.y, this.z * v.x - this.x * v.z, this.x * v.y - this.y * v.x); }
  length() { return Math.hypot(this.x, this.y, this.z); }
  unit() { const l = this.length() || 1; return new Vector3(this.x / l, this.y / l, this.z / l); }
  normalize() { return this.unit(); }
  clone() { return new Vector3(this.x, this.y, this.z); }
  equals(v) { v = Vector3.of(v); return this.x === v.x && this.y === v.y && this.z === v.z; }
  toArray() { return [this.x, this.y, this.z]; }
  toString() { return `Vector3(${this.x}, ${this.y}, ${this.z})`; }
}
const dist2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;

// Client events that a player can't fake: only the server raises these.
export const RESERVED_EVENTS = Object.freeze(['playerJoin', 'playerReady', 'playerQuit', 'playerChat', 'playerCommand', 'playerDeath', 'playerSpawn',
  'playerEnterColshape', 'playerExitColshape', 'playerEnterVehicle', 'playerExitVehicle', 'playerDimensionChange', 'packagesLoaded', 'entityCreated',
  'entityDestroyed', 'vehicleDeath', 'serverShutdown', 'incomingConnection']);
const RESERVED = new Set(RESERVED_EVENTS);
const KIND_OF = { vehicle: 'vehicle', object: 'object', blip: 'blip', marker: 'marker', colshape: 'colshape', ped: 'ped' };

export function createMpCore({ server, manager, cfg = {}, log = () => {} }) {
  const exposeIp = cfg.compat?.exposeIp === true;
  const handlers = new Map();    // name -> [{rc, fn}]
  const playerCache = new Map(), entityCache = new Map();
  const offs = [];
  const confRaw = cfg.mp?.conf && typeof cfg.mp.conf === 'object' ? cfg.mp.conf : {};
  const config = () => Object.freeze({ ...confRaw, name: server.statusInfo().name, maxplayers: server.statusInfo().maxPlayers, gamemode: cfg.mp?.gamemode ?? confRaw.gamemode ?? 'freeroam', language: cfg.language || confRaw.language || 'en', 'stream-distance': cfg.mp?.streamDistance ?? confRaw['stream-distance'] ?? 500 });

  function call(name, args = []) {
    let n = 0;
    for (const h of [...(handlers.get(name) || [])]) { h.rc.invoke(h.fn, args); n++; }
    return n;
  }

  // ---- players ----
  class MpPlayer {
    #id; #last = null;
    constructor(id, handle = null) { this.#id = id; this.#last = handle; }
    get id() { return this.#id; }
    get type() { return 'player'; }
    get remoteId() { return this.#id; }
    // The live handle, or the last one seen (so a playerQuit handler can still read the name).
    get #api() { const a = server.player(this.#id); if (a) this.#last = a; return a || this.#last; }
    get #bag() { return server.stateBags.player(this.#id); }
    get exists() { return !!this.#api?.connected; }
    get name() { return this.#api?.name ?? ''; }
    set name(v) { log(`mp: player.name can't be changed (it is the account name): ${String(v).slice(0, 40)}`); }
    get socialClub() { return `cso:${this.#id}`; }
    get rgscId() { return `cso:${this.#id}`; }
    get ip() { const ip = this.#api?.ip || ''; return exposeIp ? ip : maskIp(ip); }
    get ping() { return 0; }
    get isGuest() { return !!this.#api?.guest; }
    get role() { return this.#api?.role ?? null; }
    get dimension() { return server.buckets.get(this.#id); }
    set dimension(d) { server.setBucket(this.#id, Number(d)); }
    get position() { const p = this.#api?.pos; return p ? new Vector3(p.x, p.y, p.z) : new Vector3(); }
    set position(v) { v = Vector3.of(v); this.call('cso:setPosition', [{ x: v.x, y: v.y, z: v.z }]); }
    get heading() { return this.#api?.pos?.h ?? 0; }
    set heading(h) { this.call('cso:setHeading', [Number(h) || 0]); }
    get vehicle() { const v = this.#api?.pos?.veh; return v ? wrapEntity(v) : null; }
    get health() { return this.#bag.get('mp:health') ?? 100; }
    set health(v) { this.#bag.set('mp:health', Number(v) || 0); }
    get armour() { return this.#bag.get('mp:armour') ?? 0; }
    set armour(v) { this.#bag.set('mp:armour', Number(v) || 0); }
    get alpha() { return this.#bag.get('mp:alpha') ?? 255; }
    set alpha(v) { this.#bag.set('mp:alpha', Math.max(0, Math.min(255, Number(v) || 0))); }
    outputChatBox(msg) { this.#api?.notice(String(msg)); }
    notify(msg) { const a = this.#api; if (!a) return; if (a.proto >= 2) this.call('cso:notify', [String(msg)]); else a.notice(String(msg)); }
    call(event, args = []) { try { return server.emitNet(this.#id, String(event), ...(Array.isArray(args) ? args : [args])); } catch (e) { log(`mp: player.call ${event}: ${e.message}`); return 0; } }
    callProc() { throw new Error('callProc is not supported: use call and an answering event'); }
    kick(reason = '') { server.kick(this.#id, String(reason)); }
    kickSilent(reason = '') { server.kick(this.#id, String(reason)); }
    ban(reason = '') { server.ban(this.#id, { reason: String(reason), by: 'package' }); }
    spawn(pos, heading = 0) { const v = Vector3.of(pos); this.call('cso:spawn', [{ x: v.x, y: v.y, z: v.z, h: Number(heading) || 0 }]); }
    setVariable(k, v) { if (k && typeof k === 'object') { for (const [a, b] of Object.entries(k)) this.#bag.set(a, b); return; } this.#bag.set(String(k), v); }
    setVariables(obj) { this.setVariable(obj); }
    getVariable(k) { return this.#bag.get(String(k)); }
    hasVariable(k) { return this.#bag.has(String(k)); }
    dist(v) { return Math.sqrt(dist2(this.position, Vector3.of(v))); }
    distSquared(v) { return dist2(this.position, Vector3.of(v)); }
  }
  const wrapPlayer = (id, handle = null) => {
    if (id == null) return null;
    if (!playerCache.has(id)) playerCache.set(id, new MpPlayer(id, handle || server.player(id)));
    return playerCache.get(id);
  };
  const playerIds = () => server.playerList(2).map((p) => p.id);
  const inDim = (id, dim) => dim == null || server.buckets.get(id) === Number(dim);
  // RAGE:MP style optional dimension: (pos, range, [dim], last)
  const optDim = (args) => (args.length >= 2 && (typeof args[0] === 'number' || args[0] == null) ? [args[0], args[1]] : [null, args[0]]);
  const players = {
    get length() { return playerIds().length; },
    at: (id) => (server.player(Number(id)) ? wrapPlayer(Number(id)) : null),
    exists: (p) => !!server.player(typeof p === 'object' && p ? Number(p.id) : Number(p)),
    toArray: () => playerIds().map(wrapPlayer),
    forEach(fn) { for (const p of players.toArray()) fn(p, p.id); },
    forEachInRange(pos, range, ...rest) {
      const [dim, fn] = optDim(rest), c = Vector3.of(pos), r2 = Number(range) ** 2;
      for (const p of players.toArray()) if (inDim(p.id, dim) && server.player(p.id)?.pos && dist2(p.position, c) <= r2) fn(p, p.id);
    },
    forEachInDimension(dim, fn) { for (const p of players.toArray()) if (inDim(p.id, dim)) fn(p, p.id); },
    getClosest(pos, limit = 1) {
      const c = Vector3.of(pos);
      const list = players.toArray().filter((p) => server.player(p.id)?.pos).sort((a, b) => dist2(a.position, c) - dist2(b.position, c)).slice(0, limit);
      return limit === 1 ? list[0] ?? null : list;
    },
    broadcast(msg) { server.say(String(msg)); },
    broadcastInRange(pos, range, ...rest) { const [dim, msg] = optDim(rest); players.forEachInRange(pos, range, dim, (p) => p.outputChatBox(msg)); },
    broadcastInDimension(dim, msg) { players.forEachInDimension(dim, (p) => p.outputChatBox(msg)); },
    call(a, b, c) {
      if (Array.isArray(a)) { for (const p of a) wrapPlayer(typeof p === 'object' ? p.id : Number(p))?.call(b, c || []); return; }
      try { server.emitNet(-1, String(a), ...(Array.isArray(b) ? b : b === undefined ? [] : [b])); } catch (e) { log(`mp: players.call ${a}: ${e.message}`); }
    },
    callInRange(pos, range, ...rest) { const [dim, ev] = rest.length >= 3 ? [rest[0], rest[1]] : [null, rest[0]]; const args = rest.length >= 3 ? rest[2] : rest[1]; players.forEachInRange(pos, range, dim, (p) => p.call(ev, args || [])); },
    callInDimension(dim, ev, args = []) { players.forEachInDimension(dim, (p) => p.call(ev, args)); },
  };

  // ---- entities ----
  class MpEntity {
    #id;
    constructor(id) { this.#id = id; }
    get id() { return this.#id; }
    get remoteId() { return this.#id; }
    get #e() { return server.world.get(this.#id); }
    get type() { return this.#e?.kind ?? 'entity'; }
    get exists() { return !!this.#e; }
    get model() { const m = this.#e?.model ?? ''; return /^\d+$/.test(m) ? Number(m) : joaat(m); }
    set model(v) { server.world.update(this.#id, { model: String(v) }); }
    get position() { const e = this.#e; return e ? new Vector3(e.x, e.y, e.z) : new Vector3(); }
    set position(v) { v = Vector3.of(v); server.world.update(this.#id, { x: v.x, y: v.y, z: v.z }); }
    get heading() { return this.#e?.h ?? 0; }
    set heading(h) { server.world.update(this.#id, { h: Number(h) || 0 }); }
    get rotation() { const r = this.#e?.data?.rotation; return r ? new Vector3(r) : new Vector3(0, 0, this.heading); }
    set rotation(v) { v = Vector3.of(v); server.world.update(this.#id, { h: v.z, data: { rotation: { x: v.x, y: v.y, z: v.z } } }); }
    get dimension() { return this.#e?.bucket ?? 0; }
    set dimension(d) { server.world.update(this.#id, { bucket: Number(d) }); }
    get data() { return { ...(this.#e?.data || {}) }; }
    setData(k, v) { server.world.update(this.#id, { data: { [k]: v } }); }
    setVariable(k, v) { const bag = server.stateBags.entity(this.#id); if (k && typeof k === 'object') { for (const [a, b] of Object.entries(k)) bag.set(a, b); return; } bag.set(String(k), v); }
    setVariables(obj) { this.setVariable(obj); }
    getVariable(k) { return server.stateBags.entity(this.#id).get(String(k)); }
    hasVariable(k) { return server.stateBags.entity(this.#id).has(String(k)); }
    dist(v) { return Math.sqrt(dist2(this.position, Vector3.of(v))); }
    distSquared(v) { return dist2(this.position, Vector3.of(v)); }
    destroy() { const owner = entityOwner.get(this.#id); owner?.disownEntity(this.#id); server.world.remove(this.#id); }
    // colshapes
    isPointWithin(v) { const e = this.#e; return !!e && e.kind === 'colshape' && World.contains(e, Vector3.of(v)); }
    get shapeType() { return this.#e?.shape ?? null; }
  }
  // Data-backed properties per kind (stored in the entity's data, sent to players with it).
  const DATA_PROPS = {
    vehicle: { numberPlate: 'plate', locked: 'locked', engine: 'engine', alpha: 'alpha', livery: 'livery', dead: 'dead', bodyHealth: 'bodyHealth', engineHealth: 'engineHealth' },
    object: { alpha: 'alpha' },
    blip: { name: 'name', color: 'color', scale: 'scale', alpha: 'alpha', shortRange: 'shortRange', drawDistance: 'drawDistance', sprite: 'sprite' },
    marker: { visible: 'visible', scale: 'scale', color: 'color', direction: 'direction', markerType: 'type' },
  };
  const propKinds = {};
  for (const [kind, props] of Object.entries(DATA_PROPS)) for (const [prop, key] of Object.entries(props)) (propKinds[prop] ||= {})[kind] = key;
  for (const [prop, kinds] of Object.entries(propKinds)) {
    Object.defineProperty(MpEntity.prototype, prop, {
      get() { const key = kinds[this.type]; return key ? server.world.get(this.id)?.data?.[key] : undefined; },
      set(v) { const key = kinds[this.type]; if (key) server.world.update(this.id, { data: { [key]: v } }); },
      configurable: true,
    });
  }
  MpEntity.prototype.setColor = function setColor(...c) { server.world.update(this.id, { data: { color: c } }); };
  MpEntity.prototype.getColor = function getColor() { return server.world.get(this.id)?.data?.color ?? null; };
  MpEntity.prototype.repair = function repair() { server.world.update(this.id, { data: { bodyHealth: 1000, engineHealth: 1000, dead: false } }); };
  MpEntity.prototype.explode = function explode() { server.world.update(this.id, { data: { dead: true, engineHealth: -4000 } }); };

  const entityOwner = new Map();   // entity id -> rc
  const wrapEntity = (id) => {
    if (!server.world.get(id)) return null;
    if (!entityCache.has(id)) entityCache.set(id, new MpEntity(id));
    return entityCache.get(id);
  };

  function makePool(kind, rcOrNull, create) {
    const all = () => server.world.all({ kind }).map((e) => wrapEntity(e.id));
    return {
      new: (...args) => {
        const spec = create(...args);
        const e = server.world.create({ ...spec, kind });
        if (rcOrNull) { rcOrNull.ownEntity(e.id); entityOwner.set(e.id, rcOrNull); }
        return wrapEntity(e.id);
      },
      get length() { return server.world.all({ kind }).length; },
      at: (id) => (server.world.get(Number(id))?.kind === kind ? wrapEntity(Number(id)) : null),
      exists: (x) => server.world.get(typeof x === 'object' && x ? Number(x.id) : Number(x))?.kind === kind,
      toArray: all,
      forEach(fn) { for (const e of all()) fn(e, e.id); },
      forEachInRange(pos, range, ...rest) { const [dim, fn] = optDim(rest), c = Vector3.of(pos), r2 = Number(range) ** 2; for (const e of all()) if ((dim == null || e.dimension === Number(dim)) && dist2(e.position, c) <= r2) fn(e, e.id); },
      forEachInDimension(dim, fn) { for (const e of all()) if (e.dimension === Number(dim)) fn(e, e.id); },
      getClosest(pos, limit = 1) { const c = Vector3.of(pos); const l = all().sort((a, b) => dist2(a.position, c) - dist2(b.position, c)).slice(0, limit); return limit === 1 ? l[0] ?? null : l; },
    };
  }
  const xyz = (p) => { const v = Vector3.of(p); return { x: v.x, y: v.y, z: v.z }; };
  const modelOf = (m) => (typeof m === 'number' ? String(m >>> 0) : String(m ?? ''));
  const HUGE = 1e6;
  const poolsFor = (rc) => ({
    vehicles: makePool('vehicle', rc, (model, pos, o = {}) => ({ model: modelOf(model), ...xyz(pos), h: Number(o.heading) || 0, bucket: Number(o.dimension) || 0, data: { plate: String(o.numberPlate ?? '').slice(0, 8), color: o.color ?? null, locked: !!o.locked, engine: o.engine !== false, alpha: o.alpha ?? 255 } })),
    objects: makePool('object', rc, (model, pos, o = {}) => ({ model: modelOf(model), ...xyz(pos), h: Number(o.rotation?.z) || 0, bucket: Number(o.dimension) || 0, data: { alpha: o.alpha ?? 255, ...(o.rotation ? { rotation: xyz(o.rotation) } : {}) } })),
    peds: makePool('ped', rc, (model, pos, o = {}) => ({ model: modelOf(model), ...xyz(pos), h: Number(o.heading ?? o) || 0, bucket: Number(o.dimension) || 0 })),
    blips: makePool('blip', rc, (sprite, pos, o = {}) => ({ model: String(sprite), ...xyz(pos), h: Number(o.rotation) || 0, bucket: Number(o.dimension) || 0, data: { sprite: Number(sprite) || 0, name: String(o.name ?? ''), color: o.color ?? 0, scale: o.scale ?? 1, alpha: o.alpha ?? 255, shortRange: !!o.shortRange, drawDistance: o.drawDistance ?? 0 } })),
    markers: makePool('marker', rc, (type, pos, scale = 1, o = {}) => ({ model: String(type), ...xyz(pos), bucket: Number(o.dimension) || 0, data: { type: Number(type) || 0, scale: Number(scale) || 1, color: o.color ?? [255, 255, 255, 255], visible: o.visible !== false, ...(o.direction ? { direction: xyz(o.direction) } : {}), ...(o.rotation ? { rotation: xyz(o.rotation) } : {}) } })),
    colshapes: (() => {
      const pool = makePool('colshape', rc, (spec) => spec);
      return Object.assign(pool, {
        newSphere: (x, y, z, r, dim = 0) => pool.new({ shape: 'sphere', x, y, z, radius: r, bucket: Number(dim) || 0 }),
        newCircle: (x, y, r, dim = 0) => pool.new({ shape: 'cylinder', x, y, z: -HUGE, radius: r, height: 2 * HUGE, bucket: Number(dim) || 0 }),
        newTube: (x, y, z, r, h, dim = 0) => pool.new({ shape: 'cylinder', x, y, z, radius: r, height: h, bucket: Number(dim) || 0 }),
        newCuboid: (x, y, z, w, d, h, dim = 0) => pool.new({ shape: 'box', x, y, z, width: w, depth: d, height: h, bucket: Number(dim) || 0 }),
        newRectangle: (x, y, w, d, dim = 0) => pool.new({ shape: 'box', x, y, z: 0, width: w, depth: d, height: 2 * HUGE, bucket: Number(dim) || 0 }),
      });
    })(),
  });

  // ---- world ----
  const gs = server.globalState;
  const timeObj = {
    get hour() { return gs.get('time')?.hour ?? 12; }, set hour(v) { timeObj.set(v, timeObj.minute, timeObj.second); },
    get minute() { return gs.get('time')?.minute ?? 0; }, set minute(v) { timeObj.set(timeObj.hour, v, timeObj.second); },
    get second() { return gs.get('time')?.second ?? 0; }, set second(v) { timeObj.set(timeObj.hour, timeObj.minute, v); },
    set(h, m = 0, s = 0) { gs.set('time', { hour: ((Number(h) % 24) + 24) % 24 | 0, minute: Math.max(0, Math.min(59, Number(m) | 0)), second: Math.max(0, Math.min(59, Number(s) | 0)) }); },
  };
  const world = {
    get time() { return timeObj; },
    get weather() { return gs.get('weather') ?? 'CLEAR'; },
    set weather(w) { gs.set('weather', String(w).toUpperCase().slice(0, 32)); },
    setWeatherTransition(w, secs = 0) { gs.set('weather', String(w).toUpperCase().slice(0, 32)); gs.set('weatherTransition', Number(secs) || 0); },
    requestIpl(name) { const l = new Set(gs.get('ipls') || []); l.add(String(name)); gs.set('ipls', [...l]); },
    removeIpl(name) { const l = new Set(gs.get('ipls') || []); l.delete(String(name)); gs.set('ipls', [...l]); },
  };

  // ---- hooks into the server ----
  const on = (em, ev, fn) => { em.on(ev, fn); offs.push(() => em.off(ev, fn)); };
  on(server.events, 'playerJoin', (p) => { const w = wrapPlayer(p.id); call('playerJoin', [w]); call('playerReady', [w]); });
  on(server.events, 'playerLeave', (p) => { call('playerQuit', [wrapPlayer(p.id, p), 'disconnect', '']); playerCache.delete(p.id); });
  on(server.events, 'chat', (p, text) => call('playerChat', [wrapPlayer(p.id), text]));
  on(server.events, 'colshapeEnter', (shape, p) => { if (p) call('playerEnterColshape', [wrapPlayer(p.id), wrapEntity(shape.id) || new MpEntity(shape.id)]); });
  on(server.events, 'colshapeExit', (shape, p) => { if (p) call('playerExitColshape', [wrapPlayer(p.id), wrapEntity(shape.id) || new MpEntity(shape.id)]); });
  on(server.buckets, 'bucket', ({ id, from, to }) => { if (server.player(id)) call('playerDimensionChange', [wrapPlayer(id), from, to]); });
  on(server.world, 'remove', (e) => { const w = entityCache.get(e.id); if (w) call('entityDestroyed', [w]); entityCache.delete(e.id); entityOwner.delete(e.id); });
  offs.push(server.onNetEvent('*', (p, name, ...args) => { if (!RESERVED.has(name) && handlers.has(name)) call(name, [wrapPlayer(p.id), ...args]); }));

  function globalsFor(rc) {
    const add = (name, fn) => {
      if (name && typeof name === 'object') { for (const [k, f] of Object.entries(name)) add(k, f); return; }
      if (typeof fn !== 'function') throw new TypeError('mp.events.add: the handler must be a function');
      const h = { rc, fn }, key = String(name);
      if (!handlers.has(key)) handlers.set(key, []);
      handlers.get(key).push(h);
      rc.track(() => { const l = handlers.get(key); const i = l ? l.indexOf(h) : -1; if (i >= 0) l.splice(i, 1); if (l && !l.length) handlers.delete(key); });
    };
    const events = Object.freeze({
      add, addRemote: add,
      remove(name, fn) {
        const l = handlers.get(String(name));
        if (!l) return;
        for (let i = l.length - 1; i >= 0; i--) if (l[i].rc === rc && (fn === undefined || l[i].fn === fn)) l.splice(i, 1);
        if (!l.length) handlers.delete(String(name));
      },
      call: (name, ...args) => { call(String(name), args); },
      getAllOf: (name) => (handlers.get(String(name)) || []).map((h) => h.fn),
      addCommand(name, fn) {
        if (name && typeof name === 'object') { for (const [k, f] of Object.entries(name)) events.addCommand(k, f); return; }
        const cmd = String(name).toLowerCase();
        rc.track(server.onCommand(cmd, (p, args) => rc.invoke(fn, [wrapPlayer(p.id), args.join(' '), ...args])));
      },
    });
    const mp = Object.freeze({
      events, players, world, Vector3, joaat,
      ...poolsFor(rc),
      get config() { return config(); },
    });
    return { mp };
  }

  return {
    globalsFor, call, wrapPlayer, wrapEntity, Vector3,
    allStarted() { call('packagesLoaded', []); },
    close() { for (const off of offs.splice(0)) off(); },
  };
}
