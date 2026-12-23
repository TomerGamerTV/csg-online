// World entities the server declares (vehicles, objects, blips, markers, peds, colshapes) and their sync to players.
//
// Players see an entity when it is in their routing bucket and either `global` (blips are, by default) or within
// the 3x3 interest block around their last `pos`. Colshapes are never sent: they are server-side trigger zones,
// (sphere, cylinder from its base z, or box centred on its point) checked against every `pos` update, and emit 'colshape:enter' / 'colshape:exit' {shape, player}.
// Sync messages: {"t":"ent+","ent":{...}}, {"t":"ent~","id","patch"}, {"t":"ent-","id"}.
import { EventEmitter } from 'node:events';
import { cellOf, nearPoints } from './interest.mjs';
import { validBucket } from './buckets.mjs';

export const KINDS = Object.freeze(['vehicle', 'object', 'blip', 'marker', 'ped', 'colshape']);
const DATA_MAX = 4096;
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
function cleanData(d) {
  if (d === undefined) return {};
  const j = JSON.stringify(d);
  if (j === undefined || j.length > DATA_MAX || typeof d !== 'object' || Array.isArray(d) || d === null) throw new Error(`entity data must be an object of JSON up to ${DATA_MAX} bytes`);
  return JSON.parse(j);
}

export class World extends EventEmitter {
  #next = 1;
  constructor() { super(); this.setMaxListeners(100); this.entities = new Map(); this.inside = new Map(); /* colshape id -> Set(player) */ }

  create(spec = {}) {
    const kind = String(spec.kind || '');
    if (!KINDS.includes(kind)) throw new Error(`entity kind must be one of ${KINDS.join(', ')}`);
    const bucket = spec.bucket ?? 0;
    if (!validBucket(bucket)) throw new Error('bad bucket');
    const e = {
      id: this.#next++, kind, model: String(spec.model ?? '').slice(0, 64),
      x: num(spec.x), y: num(spec.y), z: num(spec.z), h: num(spec.h), bucket,
      data: cleanData(spec.data), owner: Number.isSafeInteger(spec.owner) ? spec.owner : null,
      global: spec.global ?? kind === 'blip',
    };
    if (kind === 'colshape') {
      e.shape = ['cylinder', 'box'].includes(spec.shape) ? spec.shape : 'sphere';
      e.radius = Math.max(0, num(spec.radius, 5));
      e.height = Math.max(0, num(spec.height, 10));
      if (e.shape === 'box') { e.width = Math.max(0, num(spec.width, 10)); e.depth = Math.max(0, num(spec.depth, 10)); }
      this.inside.set(e.id, new Set());
    }
    this.entities.set(e.id, e);
    this.emit('create', e);
    return e;
  }
  get(id) { return this.entities.get(id) || null; }
  all(filter = {}) { return [...this.entities.values()].filter((e) => (filter.kind == null || e.kind === filter.kind) && (filter.bucket == null || e.bucket === filter.bucket)); }
  update(id, patch = {}) {
    const e = this.entities.get(id);
    if (!e) return null;
    const applied = {}, before = cellOf(e.x, e.y);
    for (const k of ['x', 'y', 'z', 'h', 'radius', 'height', 'width', 'depth']) if (k in patch) applied[k] = e[k] = num(patch[k], e[k]);
    if ('model' in patch) applied.model = e.model = String(patch.model ?? '').slice(0, 64);
    if ('data' in patch) applied.data = e.data = cleanData({ ...e.data, ...patch.data });
    if ('global' in patch) applied.global = e.global = !!patch.global;
    if ('bucket' in patch) { if (!validBucket(patch.bucket)) throw new Error('bad bucket'); applied.bucket = e.bucket = patch.bucket; }
    if ('owner' in patch) e.owner = Number.isSafeInteger(patch.owner) ? patch.owner : null;
    this.emit('update', { ent: e, patch: applied, movedCell: before !== cellOf(e.x, e.y) });
    return e;
  }
  remove(id) {
    const e = this.entities.get(id);
    if (!e) return false;
    this.entities.delete(id);
    if (e.kind === 'colshape') {
      for (const p of this.inside.get(id)) this.emit('colshape:exit', { shape: e, player: p });
      this.inside.delete(id);
    }
    this.emit('remove', e);
    return true;
  }
  // What a player is sent for an entity.
  static wire(e) { return { id: e.id, kind: e.kind, model: e.model, x: e.x, y: e.y, z: e.z, h: e.h, bucket: e.bucket, data: e.data }; }

  // viewer: {pos: {x, y} | null, bucket}.
  static canSee(viewer, e) {
    if (e.kind === 'colshape' || e.bucket !== (viewer.bucket ?? 0)) return false;
    if (e.global) return true;
    return !!viewer.pos && nearPoints(viewer.pos.x, viewer.pos.y, e.x, e.y);
  }
  visibleFor(viewer) { const out = []; for (const e of this.entities.values()) if (World.canSee(viewer, e)) out.push(e.id); return out; }

  static contains(s, pos) {
    const dx = pos.x - s.x, dy = pos.y - s.y, dz = num(pos.z) - s.z;
    if (s.shape === 'box') return Math.abs(dx) <= s.width / 2 && Math.abs(dy) <= s.depth / 2 && Math.abs(dz) <= s.height / 2;   // centred on x, y, z
    if (s.shape === 'cylinder') return dx * dx + dy * dy <= s.radius * s.radius && dz >= 0 && dz <= s.height;
    return dx * dx + dy * dy + dz * dz <= s.radius * s.radius;
  }
  // A player's new position (or bucket): enter/exit events for the colshapes that changed.
  playerMoved(player, pos, bucket = 0) {
    for (const [id, set] of this.inside) {
      const s = this.entities.get(id);
      const now = !!pos && s.bucket === bucket && World.contains(s, pos), was = set.has(player);
      if (now && !was) { set.add(player); this.emit('colshape:enter', { shape: s, player }); }
      else if (!now && was) { set.delete(player); this.emit('colshape:exit', { shape: s, player }); }
    }
  }
  playerGone(player) { this.playerMoved(player, null); }
  playersIn(shapeId) { return [...(this.inside.get(shapeId) || [])]; }
}

// Keeps each player's set of seen entities and sends ent+/ent~/ent- as they change.
// viewerOf(player) -> {pos, bucket} | null (not joined); send(player, msg); players() -> ids of v2 players.
export function createEntitySync(world, { viewerOf, send, players }) {
  const seen = new Map();
  const set = (p) => { if (!seen.has(p)) seen.set(p, new Set()); return seen.get(p); };
  function refresh(p) {
    const v = viewerOf(p);
    if (!v) return;
    const s = set(p), want = new Set(world.visibleFor(v));
    for (const id of s) if (!want.has(id)) { s.delete(id); send(p, { t: 'ent-', id }); }
    for (const id of want) if (!s.has(id)) { s.add(id); send(p, { t: 'ent+', ent: World.wire(world.get(id)) }); }
  }
  // Everyone who gets the same change gets the same message object, so the sender can encode it once.
  const onCreate = (e) => {
    const plus = { t: 'ent+', ent: World.wire(e) };
    for (const p of players()) { const v = viewerOf(p); if (v && World.canSee(v, e)) { set(p).add(e.id); send(p, plus); } }
  };
  const onUpdate = ({ ent, patch }) => {
    const changed = Object.keys(patch).length > 0, patched = { t: 'ent~', id: ent.id, patch }, plus = { t: 'ent+', ent: World.wire(ent) };
    for (const p of players()) {
      const v = viewerOf(p); if (!v) continue;
      const s = set(p), had = s.has(ent.id), can = World.canSee(v, ent);
      if (had && can) { if (changed) send(p, patched); }
      else if (had) { s.delete(ent.id); send(p, { t: 'ent-', id: ent.id }); }
      else if (can) { s.add(ent.id); send(p, plus); }
    }
  };
  const onRemove = (e) => { for (const [p, s] of seen) if (s.delete(e.id)) send(p, { t: 'ent-', id: e.id }); };
  world.on('create', onCreate); world.on('update', onUpdate); world.on('remove', onRemove);
  return {
    refresh,
    drop: (p) => seen.delete(p),
    seenBy: (p) => [...(seen.get(p) || [])],
    sees: (p, id) => !!seen.get(p)?.has(id),
    stop() { world.off('create', onCreate); world.off('update', onUpdate); world.off('remove', onRemove); },
  };
}
