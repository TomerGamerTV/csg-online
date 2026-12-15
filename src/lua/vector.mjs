// vector2 / vector3 / vector4 values, as FiveM's Lua offers them: type() is "vector3" etc., components x y z w
// (and swizzles such as v.xy), arithmetic with vectors and numbers, #v is the length, == compares components,
// tostring gives "vector3(1.0, 2.0, 3.0)". To JS they become arrays [x, y, z].
import { Userdata, LuaTable, LuaError, mkf, isNum, tonum, fmtFloat } from './runtime.mjs';

const NAMES = 'xyzw';

export class LVec extends Userdata {
  constructor(c) { super(); this.c = c; }
  get luaType() { return `vector${this.c.length}`; }
  get mt() { return VEC_MT; }
  equals(o) { return o instanceof LVec && o.c.length === this.c.length && o.c.every((v, i) => v === this.c[i]); }
  toJS() { return this.c.slice(); }
  toLuaString() { return `${this.luaType}(${this.c.map((v) => fmtFloat(v)).join(', ')})`; }
}

const comp = (v, i) => mkf(v.c[i]);
const err = (m) => new LuaError(m);
function operands(a, b, op) {
  if (a instanceof LVec && b instanceof LVec) {
    const n = Math.min(a.c.length, b.c.length);
    return Array.from({ length: n }, (_, i) => op(a.c[i], b.c[i]));
  }
  if (a instanceof LVec && isNum(b)) return a.c.map((x) => op(x, tonum(b)));
  if (isNum(a) && b instanceof LVec) return b.c.map((x) => op(tonum(a), x));
  throw err('attempt to perform arithmetic on a vector and a non-number');
}
const bin = (op) => (A) => [new LVec(operands(A[0], A[1], op))];

export const VEC_MT = new LuaTable();
VEC_MT.set('__name', 'vector');
VEC_MT.set('__index', (A) => {
  const v = A[0], k = A[1];
  if (typeof k === 'number') return [k >= 1 && k <= v.c.length ? comp(v, k - 1) : undefined];
  if (typeof k !== 'string') return [undefined];
  if (k.length === 1) { const i = NAMES.indexOf(k); return [i >= 0 && i < v.c.length ? comp(v, i) : undefined]; }
  if (/^[xyzw]{2,4}$/.test(k)) {
    const idx = [...k].map((ch) => NAMES.indexOf(ch));
    if (idx.some((i) => i >= v.c.length)) return [undefined];
    return [new LVec(idx.map((i) => v.c[i]))];
  }
  return [undefined];
});
VEC_MT.set('__newindex', (A) => {
  const v = A[0], k = A[1];
  const i = typeof k === 'number' ? k - 1 : typeof k === 'string' && k.length === 1 ? NAMES.indexOf(k) : -1;
  if (i < 0 || i >= v.c.length) throw err(`invalid vector field '${k}'`);
  if (!isNum(A[2])) throw err('vector components are numbers');
  v.c[i] = tonum(A[2]);
  return [];
});
VEC_MT.set('__add', bin((x, y) => x + y));
VEC_MT.set('__sub', bin((x, y) => x - y));
VEC_MT.set('__mul', bin((x, y) => x * y));
VEC_MT.set('__div', bin((x, y) => x / y));
VEC_MT.set('__unm', (A) => [new LVec(A[0].c.map((x) => -x))]);
VEC_MT.set('__len', (A) => [mkf(Math.hypot(...A[0].c))]);
VEC_MT.set('__tostring', (A) => [A[0].toLuaString()]);

// The constructors as Lua globals.
export function installVectors(G) {
  const make = (n, name) => (A) => {
    const c = [];
    for (const a of A) {
      if (a instanceof LVec) c.push(...a.c);
      else if (isNum(a)) c.push(tonum(a));
      else if (a === undefined) break;
      else throw err(`bad argument to '${name}' (number expected, got ${typeof a === 'string' ? 'string' : 'other'})`);
    }
    if (n === 0) {
      if (c.length < 1 || c.length > 4) throw err(`bad argument to 'vec' (1 to 4 numbers expected)`);
      return [c.length === 1 ? mkf(c[0]) : new LVec(c)];
    }
    if (c.length === 1) return [new LVec(Array(n).fill(c[0]))];
    if (c.length < n) throw err(`bad argument to '${name}' (${n} numbers expected)`);
    return [new LVec(c.slice(0, n))];
  };
  G.set('vector2', make(2, 'vector2'));
  G.set('vector3', make(3, 'vector3'));
  G.set('vector4', make(4, 'vector4'));
  G.set('vec2', make(2, 'vec2'));
  G.set('vec3', make(3, 'vec3'));
  G.set('vec4', make(4, 'vec4'));
  G.set('vec', make(0, 'vec'));
}
