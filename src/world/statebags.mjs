// State bags: small key/value stores that the server replicates to players.
//   "global"       GlobalState, seen by every player
//   "player:<id>"  one player's state (the player may write their own)
//   "entity:<id>"  one world entity's state (its owner may write it)
// Values must be JSON and at most 4 KiB each. Emits 'change' {bag, key, value, old, replicated, from}.
import { EventEmitter } from 'node:events';

export const VALUE_MAX = 4096, KEY_RE = /^[\w:.\-]{1,64}$/, BAG_RE = /^(global|player:-?\d+|entity:\d+)$/;

export class StateBag {
  #data = new Map();
  constructor(owner, name) { this.owner = owner; this.name = name; }
  get(key) { return this.#data.get(key)?.value; }
  has(key) { return this.#data.has(key); }
  keys() { return [...this.#data.keys()]; }
  // opts.replicated (default true): sent to players. opts.from: who set it (player id, or null for the server).
  set(key, value, { replicated = true, from = null } = {}) {
    if (!KEY_RE.test(String(key))) throw new Error(`bad state key ${key}`);
    if (value !== undefined) {
      const json = JSON.stringify(value);
      if (json === undefined || json.length > VALUE_MAX) throw new Error(`state ${key}: value must be JSON up to ${VALUE_MAX} bytes`);
      value = JSON.parse(json);   // a detached copy
    }
    const old = this.#data.get(key);
    if (value === undefined) this.#data.delete(key); else this.#data.set(key, { value, replicated });
    this.owner.emit('change', { bag: this.name, key, value, old: old?.value, replicated, from });
    return true;
  }
  delete(key, opts) { return this.set(key, undefined, opts); }
  // Plain object of the values (replicatedOnly: what players may see).
  all({ replicatedOnly = false } = {}) {
    const o = {};
    for (const [k, v] of this.#data) if (!replicatedOnly || v.replicated) o[k] = v.value;
    return o;
  }
  getEntry(key) { return this.#data.get(key); }
  get value() { return this.all(); }
}

export class StateBags extends EventEmitter {
  #bags = new Map();
  constructor() { super(); this.setMaxListeners(100); this.global = this.bag('global'); }
  bag(name) {
    if (!BAG_RE.test(name)) throw new Error(`bad state bag ${name}`);
    if (!this.#bags.has(name)) this.#bags.set(name, new StateBag(this, name));
    return this.#bags.get(name);
  }
  player(id) { return this.bag(`player:${id}`); }
  entity(id) { return this.bag(`entity:${id}`); }
  has(name) { return this.#bags.has(name); }
  remove(name) { if (name !== 'global') this.#bags.delete(name); }
  snapshot(name) { return this.#bags.get(name)?.all({ replicatedOnly: true }) || {}; }
  // fn({bag, key, value, old, replicated, from}); filter: a bag name, a prefix ending in ":" or null for all.
  onChange(filter, fn) {
    const h = (c) => { if (!filter || c.bag === filter || (filter.endsWith(':') && c.bag.startsWith(filter))) fn(c); };
    this.on('change', h);
    return () => this.off('change', h);
  }
}
