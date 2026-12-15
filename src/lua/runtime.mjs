// Lua 5.4 values and the operations on them, written from the reference manual (sections 2 and 3.4).
//
// How Lua values are held in JS:
//   nil            undefined
//   boolean        true / false
//   integer        a JS number that is an integer (|n| <= 2^53), or a BigInt for the rest of the 64-bit range
//   float          a JS number that is not an integer (1.5, NaN, inf), or an LF box for floats with an integral
//                  value (2.0, -0.0, 1e300): this keeps 2 and 2.0 apart, as Lua does
//   string         a JS string whose char codes are bytes (0-255)
//   table          LuaTable
//   function       LFn (a compiled Lua function, or a library function that may yield) or a plain JS function
//                  (args array) -> results array
//   thread         Coroutine
//   userdata       Userdata (vectors, references to host objects)
//
// Compiled Lua functions are JS generator functions: a call is `yield*`, so coroutine.yield (and the host's Wait)
// travel up through every Lua frame to whoever resumed the coroutine, including through host code that called
// Lua. Errors are LuaError exceptions; every Lua frame adds its position and a traceback line on the way out.
import { performance } from 'node:perf_hooks';

export class LuaError extends Error {
  // level: 1 adds the position of the Lua function that raised it, 2 of its caller, 0 none (error()'s levels)
  constructor(value, level = 1) {
    super(typeof value === 'string' ? value : 'a Lua error object');
    this.value = value;
    this.lvl = level;
    this.luaTrace = [];
  }
}

// Thrown when a call into Lua ran out of time. pcall, error handlers and coroutines never catch it. Its code is the
// one node:vm uses for a script timeout, so the resource runtime's hang watchdog treats both the same way.
export class LuaHang extends Error {
  constructor(ms) { super(`Lua code ran longer than ${ms} ms`); this.code = 'ERR_SCRIPT_EXECUTION_TIMEOUT'; }
}

export class LF { constructor(n) { this.n = n; } }   // a float with an integral value
export class LFn { constructor(f, name = '?', where = '[C]') { this.f = f; this.name = name; this.where = where; } }
export class Userdata { get mt() { return this._mt ?? null; } set mt(v) { this._mt = v; } }
export class Coroutine {
  constructor(fn) { this.fn = fn; this.gen = null; this.status = 'suspended'; this.host = false; }
}
// What a thread yields to ask the host to resume it later: after `ms`, or when `promise` settles.
export class WaitReq { constructor(ms, promise = null) { this.ms = ms; this.promise = promise; } }

export const MAXINT = 2n ** 63n - 1n, MININT = -(2n ** 63n);
const MAXSAFE = BigInt(Number.MAX_SAFE_INTEGER);
export const EMPTY = Object.freeze([]);

// ---- time and instruction budget ----
// Compiled code counts down `budget.n` at every function entry and loop iteration; every 4096 steps the clock is
// checked against `budget.deadline`, which the host sets for each call into Lua (see withDeadline).
export const budget = {
  n: 4096, deadline: Infinity, ms: 0,
  tick() {
    this.n = 4096;
    if (this.deadline !== Infinity && performance.now() > this.deadline) throw new LuaHang(this.ms);
  },
};
export function withDeadline(ms, fn) {
  const prevD = budget.deadline, prevMs = budget.ms;
  const d = performance.now() + ms;
  if (!(ms > 0) || d >= prevD) return fn();   // an outer call's deadline is sooner: keep it
  budget.deadline = d; budget.ms = ms; budget.n = Math.min(budget.n, 4096);
  try { return fn(); } finally { budget.deadline = prevD; budget.ms = prevMs; }
}
export const sched = { current: null };   // the running coroutine, or null

// ---- numbers ----
export const mkint = (b) => (b >= -MAXSAFE && b <= MAXSAFE ? Number(b) : b);
export const mkf = (n) => (Number.isInteger(n) ? new LF(n) : n);
export const isNum = (v) => typeof v === 'number' || v instanceof LF || typeof v === 'bigint';
export const isInt = (v) => (typeof v === 'number' && Number.isInteger(v)) || typeof v === 'bigint';
export const isFloat = (v) => (typeof v === 'number' && !Number.isInteger(v)) || v instanceof LF;
export const tonum = (v) => (typeof v === 'number' ? v : v instanceof LF ? v.n : Number(v));   // numeric -> JS number
const big = (v) => (typeof v === 'bigint' ? v : BigInt(v));
const LUA_SPACE = /^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g;

// Lua's string -> number conversion (lexer literals and tonumber): undefined when it isn't a numeral.
export function str2num(str) {
  const s = String(str).replace(LUA_SPACE, '');
  let m;
  if ((m = /^([-+]?)0[xX]([0-9a-fA-F]+)$/.exec(s))) {
    let b = BigInt.asIntN(64, BigInt(`0x${m[2]}`));
    if (m[1] === '-') b = BigInt.asIntN(64, -b);
    return mkint(b);
  }
  if ((m = /^([-+]?)0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?(?:[pP]([-+]?\d+))?$/.exec(s)) && (m[2] || m[3])) {
    let v = 0;
    for (const d of m[2]) v = v * 16 + parseInt(d, 16);
    let scale = 1;
    for (const d of m[3] || '') { scale /= 16; v += parseInt(d, 16) * scale; }
    v *= 2 ** Number(m[4] || 0);
    return mkf(m[1] === '-' ? -v : v);
  }
  if (/^[-+]?\d+$/.test(s)) {
    const b = BigInt(s);
    if (b >= MININT && b <= MAXINT) return mkint(b);
    return mkf(Number(s));
  }
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return mkf(Number(s));
  return undefined;
}

// The integer a value converts to (lua_tointeger with strings): undefined when it has none.
export function toInteger(v) {
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return v;
    return undefined;
  }
  if (typeof v === 'bigint') return v;
  if (v instanceof LF) {
    const n = v.n;
    if (Number.isSafeInteger(n)) return n === 0 ? 0 : n;
    if (n >= -9223372036854775808 && n < 9223372036854775808) return mkint(BigInt(n));
    return undefined;
  }
  if (typeof v === 'string') { const n = str2num(v); return n === undefined ? undefined : toInteger(n); }
  return undefined;
}

// ---- decimal formatting with C's rounding (exact ties go to the even digit; JS rounds them up) ----
// n = D / 10^scale exactly, for a finite n > 0.
function exactParts(n) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, n);
  const hi = dv.getUint32(0), lo = dv.getUint32(4);
  const ef = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e;
  if (ef === 0) e = -1074; else { m |= 1n << 52n; e = ef - 1075; }
  if (e >= 0) return [m << BigInt(e), 0];
  return [m * 5n ** BigInt(-e), -e];
}
function divEven(num, den) {
  const q = num / den, r2 = (num % den) * 2n;
  return r2 > den || (r2 === den && (q & 1n) === 1n) ? q + 1n : q;
}
// %.<p>e digits of n > 0: [mantissa "d.ddd", decimal exponent]
function expParts(n, p) {
  const t = n.toExponential(p);
  const probe = n.toExponential(Math.min(100, p + 1));
  if (probe[probe.indexOf('e') - 1] !== '5') { const i = t.indexOf('e'); return [t.slice(0, i), Number(t.slice(i + 1))]; }
  const [D, s] = exactParts(n);
  const ds = D.toString();
  let x = ds.length - 1 - s;
  const drop = ds.length - 1 - p;
  let q = drop > 0 ? divEven(D, 10n ** BigInt(drop)) : D * 10n ** BigInt(-drop);
  if (q.toString().length > p + 1) { q /= 10n; x++; }
  const qs = q.toString();
  return [p ? `${qs[0]}.${qs.slice(1)}` : qs, x];
}

// C's %g (used by tostring with precision 14, and by string.format).
export function fmtG(n, p = 14, alt = false, upper = false) {
  if (p === 0) p = 1;
  let out;
  if (n === 0) out = alt ? `0.${'0'.repeat(p - 1)}` : '0';
  else {
    const [mant0, x] = expParts(Math.abs(n), p - 1);
    const e = `${mant0}e${x}`;
    if (x < -4 || x >= p) {
      let mant = mant0;
      if (!alt && mant.includes('.')) mant = mant.replace(/0+$/, '').replace(/\.$/, '');
      out = `${mant}e${x < 0 ? '-' : '+'}${String(Math.abs(x)).padStart(2, '0')}`;
    } else {
      out = fixed(Math.abs(n), p - 1 - x);
      if (!alt && out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
    }
  }
  if (n < 0 || Object.is(n, -0)) out = `-${out}`;
  return upper ? out.toUpperCase() : out;
}
// C's %.<p>e for a non-negative finite number.
export function expo(n, p) {
  if (n === 0) return `${p ? `0.${'0'.repeat(p)}` : '0'}e+00`;
  const [mant, x] = expParts(n, p);
  return `${mant}e${x < 0 ? '-' : '+'}${String(Math.abs(x)).padStart(2, '0')}`;
}
// C's %.<p>f for a non-negative finite number (toFixed switches to exponents past 1e21).
export function fixed(n, p) {
  if (n >= 1e21) {
    const int = BigInt(n).toString();
    return p > 0 ? `${int}.${'0'.repeat(p)}` : int;
  }
  const probe = n.toFixed(Math.min(100, p + 1));
  if (n === 0 || probe.at(-1) !== '5') return n.toFixed(p);
  const [D, s] = exactParts(n);
  const q = p >= s ? D * 10n ** BigInt(p - s) : divEven(D, 10n ** BigInt(s - p));
  const qs = q.toString().padStart(p + 1, '0');
  return p > 0 ? `${qs.slice(0, qs.length - p)}.${qs.slice(qs.length - p)}` : qs;
}
export function fmtFloat(n) {
  if (n !== n) return 'nan';   // JS keeps no sign on NaN; C Lua may print -nan
  if (n === Infinity) return 'inf';
  if (n === -Infinity) return '-inf';
  const s = fmtG(n, 14);
  return /^-?\d+$/.test(s) ? `${s}.0` : s;
}
export function fmtNum(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : fmtFloat(v);
  if (typeof v === 'bigint') return String(v);
  return fmtFloat(v.n);
}

// ---- tables ----
const lfKey = (k) => (k.n === 0 ? 0 : k.n);
export class LuaTable {
  constructor(arr) { this.a = arr || []; this.h = null; this.mt = null; }
  get(k) {
    if (typeof k === 'number') {
      if ((k | 0) === k && k >= 1 && k <= this.a.length) return this.a[k - 1];
      return this.h === null ? undefined : this.h.get(k);
    }
    if (typeof k === 'string') return this.h === null ? undefined : this.h.get(k);
    if (k instanceof LF) return this.get(lfKey(k));
    return this.h === null ? undefined : this.h.get(k);
  }
  // The key must not be nil or NaN (callers check).
  set(k, v) {
    if (typeof k === 'number') {
      if ((k | 0) === k && k >= 1) {
        const a = this.a, n = a.length;
        if (k <= n) { a[k - 1] = v; if (v === undefined && k === n) this.trim(); return; }
        if (k === n + 1) {
          if (v === undefined) { if (this.h !== null) this.h.delete(k); return; }
          a.push(v);
          if (this.h !== null && this.h.size) { if (this.h.has(k)) this.h.delete(k); this.migrate(); }
          return;
        }
      }
    } else if (k instanceof LF) { this.set(lfKey(k), v); return; }
    if (v === undefined) { if (this.h !== null) this.h.delete(k); } else (this.h ??= new Map()).set(k, v);
  }
  trim() { const a = this.a; let n = a.length; while (n > 0 && a[n - 1] === undefined) n--; a.length = n; }
  migrate() {
    const a = this.a, h = this.h;
    for (let k = a.length + 1; h.has(k); k++) { a.push(h.get(k)); h.delete(k); }
  }
  length() { return this.a.length; }
  // next(k) -> [key, value] or null when done.
  next(k) {
    const a = this.a;
    let i = 0;
    if (k !== undefined) {
      if (k instanceof LF) k = lfKey(k);
      if (typeof k === 'number' && (k | 0) === k && k >= 1 && k <= a.length) i = k;
      else return this.nextHash(k);
    }
    for (; i < a.length; i++) if (a[i] !== undefined) return [i + 1, a[i]];
    if (this.h === null) return null;
    this._it = this.h.entries();
    return this.stepHash();
  }
  stepHash() {
    const r = this._it.next();
    if (r.done) { this._it = null; this._ik = undefined; return null; }
    this._ik = r.value[0];
    return r.value;
  }
  nextHash(k) {
    if (this.h === null) return undefined;
    if (!this._it || this._ik !== k) {
      if (!this.h.has(k) && !(this._ik === k)) return undefined;   // not a key here
      this._it = this.h.entries();
      for (;;) { const r = this._it.next(); if (r.done) return null; if (r.value[0] === k) break; }
    }
    return this.stepHash();
  }
}

// ---- ids for tostring ----
const ids = new WeakMap();
let nextId = 0x5a3c10;
export function addrOf(o) {
  let id = ids.get(o);
  if (!id) { id = (nextId += 0x40); ids.set(o, id); }
  return `0x${id.toString(16).padStart(14, '0')}`;
}

export const isCallable = (f) => typeof f === 'function' || f instanceof LFn;
export const truthy = (v) => v !== undefined && v !== false;

// ---- per-state operations (methods so compiled code can call L.index(...) etc.) ----
const ARITH_EVENTS = { add: '__add', sub: '__sub', mul: '__mul', div: '__div', mod: '__mod', pow: '__pow', idiv: '__idiv', band: '__band', bor: '__bor', bxor: '__bxor', shl: '__shl', shr: '__shr', unm: '__unm', bnot: '__bnot' };
const BITWISE = new Set(['band', 'bor', 'bxor', 'shl', 'shr', 'bnot']);

export class LuaOps {
  constructor() { this.strmt = null; }

  rterr(msg) { return new LuaError(msg, 1); }

  type(v) {
    if (v === undefined || v === null) return 'nil';
    switch (typeof v) {
      case 'boolean': return 'boolean';
      case 'number': case 'bigint': return 'number';
      case 'string': return 'string';
      case 'function': return 'function';
      default:
        if (v instanceof LuaTable) return 'table';
        if (v instanceof LF) return 'number';
        if (v instanceof LFn) return 'function';
        if (v instanceof Coroutine) return 'thread';
        if (v instanceof Userdata) return v.luaType || 'userdata';
        return 'userdata';
    }
  }
  // The type name for error messages: __name from the metatable when it is a string.
  typeName(v) {
    const mt = this.getmt(v);
    const n = mt && mt.get('__name');
    return typeof n === 'string' ? n : this.type(v);
  }

  getmt(v) {
    if (v instanceof LuaTable) return v.mt;
    if (typeof v === 'string') return this.strmt;
    if (v instanceof Userdata) return v.mt;
    return null;
  }
  metaget(v, ev) { const mt = this.getmt(v); return mt === null ? undefined : mt.get(ev); }

  // ---- calls ----
  *callg(f, args, desc) {
    if (typeof f === 'function') return f(args);
    if (f instanceof LFn) return yield* f.f(args);
    const h = this.metaget(f, '__call');
    if (h === undefined) throw this.rterr(`attempt to call a ${this.typeName(f)} value${desc ? ` (${desc})` : ''}`);
    return yield* this.callg(h, [f, ...args]);
  }
  // Calls a function from host or library code that can't yield: a yield inside is an error.
  callSync(f, args) {
    if (typeof f === 'function') return f(args);
    const g = this.callg(f, args);
    const r = g.next();
    if (!r.done) throw this.rterr('attempt to yield across a C-call boundary');
    return r.value;
  }
  call1(f, args) { return this.callSync(f, args)[0]; }

  // ---- indexing ----
  index(o, k, desc) {
    if (o instanceof LuaTable) {
      const v = o.get(k);
      if (v !== undefined || o.mt === null) return v;
    }
    return this.indexMeta(o, k, desc);
  }
  indexMeta(o, k, desc) {
    for (let loop = 0; loop < 2000; loop++) {
      let h;
      if (o instanceof LuaTable) {
        const v = o.get(k);
        if (v !== undefined) return v;
        h = o.mt === null ? undefined : o.mt.get('__index');
        if (h === undefined) return undefined;
      } else {
        h = this.metaget(o, '__index');
        if (h === undefined) throw this.rterr(`attempt to index a ${this.typeName(o)} value${desc ? ` (${desc})` : this.keyDesc(k)}`);
      }
      if (typeof h === 'function' || h instanceof LFn) return this.callSync(h, [o, k])[0];
      o = h;
    }
    throw this.rterr("'__index' chain too long; possible loop");
  }
  keyDesc(k) { return typeof k === 'string' ? ` (field '${k}')` : ''; }
  checkKey(k) {
    if (k === undefined) throw this.rterr('index is nil');
    if (typeof k === 'number' && k !== k) throw this.rterr('index is NaN');
  }
  setindex(o, k, v, desc) {
    if (o instanceof LuaTable && o.mt === null) {
      if (k === undefined || (typeof k === 'number' && k !== k)) this.checkKey(k);
      o.set(k, v);
      return;
    }
    for (let loop = 0; loop < 2000; loop++) {
      let h;
      if (o instanceof LuaTable) {
        if (o.get(k) !== undefined) { o.set(k, v); return; }
        h = o.mt === null ? undefined : o.mt.get('__newindex');
        if (h === undefined) { this.checkKey(k); o.set(k, v); return; }
      } else {
        h = this.metaget(o, '__newindex');
        if (h === undefined) throw this.rterr(`attempt to index a ${this.typeName(o)} value${desc ? ` (${desc})` : this.keyDesc(k)}`);
      }
      if (typeof h === 'function' || h instanceof LFn) { this.callSync(h, [o, k, v]); return; }
      o = h;
    }
    throw this.rterr("'__newindex' chain too long; possible loop");
  }
  rawset(t, k, v) { this.checkKey(k); t.set(k, v); }

  // ---- arithmetic ----
  add(a, b) {
    if (typeof a === 'number' && typeof b === 'number') {
      const r = a + b;
      if (Number.isInteger(r)) {
        if (Number.isInteger(a) && Number.isInteger(b)) return Number.isSafeInteger(r) ? r : mkint(BigInt.asIntN(64, BigInt(a) + BigInt(b)));
        return new LF(r);
      }
      return r;
    }
    return this.arith('add', a, b);
  }
  sub(a, b) {
    if (typeof a === 'number' && typeof b === 'number') {
      const r = a - b;
      if (Number.isInteger(r)) {
        if (Number.isInteger(a) && Number.isInteger(b)) return Number.isSafeInteger(r) ? r : mkint(BigInt.asIntN(64, BigInt(a) - BigInt(b)));
        return new LF(r);
      }
      return r;
    }
    return this.arith('sub', a, b);
  }
  mul(a, b) {
    if (typeof a === 'number' && typeof b === 'number') {
      const r = a * b;
      if (Number.isInteger(r)) {
        if (Number.isInteger(a) && Number.isInteger(b)) return Number.isSafeInteger(r) ? r + 0 : mkint(BigInt.asIntN(64, BigInt(a) * BigInt(b)));
        return new LF(r);
      }
      return r;
    }
    return this.arith('mul', a, b);
  }
  div(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return mkf(a / b);
    return this.arith('div', a, b);
  }
  mod(a, b) {
    if (typeof a === 'number' && typeof b === 'number' && Number.isInteger(a) && Number.isInteger(b) && b !== 0) {
      const r = a % b;
      return (r !== 0 && (r < 0) !== (b < 0) ? r + b : r) + 0;
    }
    return this.arith('mod', a, b);
  }
  idiv(a, b) {
    if (typeof a === 'number' && typeof b === 'number' && Number.isInteger(a) && Number.isInteger(b) && b !== 0 && Math.abs(a) < 2147483648 && Math.abs(b) < 2147483648) return Math.floor(a / b) + 0;
    return this.arith('idiv', a, b);
  }
  pow(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return mkf(a ** b);
    return this.arith('pow', a, b);
  }
  unm(a) {
    if (typeof a === 'number') return Number.isInteger(a) ? 0 - a : -a;
    return this.arith('unm', a, a);
  }
  band(a, b) { return this.arith('band', a, b); }
  bor(a, b) { return this.arith('bor', a, b); }
  bxor(a, b) { return this.arith('bxor', a, b); }
  shl(a, b) { return this.arith('shl', a, b); }
  shr(a, b) { return this.arith('shr', a, b); }
  bnot(a) { return this.arith('bnot', a, a); }

  arith(op, a, b) {
    const x = typeof a === 'string' ? str2num(a) : a, y = typeof b === 'string' ? str2num(b) : b;
    if (isNum(x) && isNum(y)) {
      if (BITWISE.has(op)) {
        const i = toInteger(x), j = toInteger(y);
        if (i === undefined || j === undefined) {
          if (typeof a === 'string' || typeof b === 'string') throw this.rterr(`attempt to perform bitwise operation on a string value`);
          throw this.rterr('number has no integer representation');
        }
        return bitop(op, i, j);
      }
      if (isInt(x) && isInt(y)) return intop(this, op, x, y);
      const p = tonum(x), q = tonum(y);
      switch (op) {
        case 'add': return mkf(p + q);
        case 'sub': return mkf(p - q);
        case 'mul': return mkf(p * q);
        case 'div': return mkf(p / q);
        case 'pow': return mkf(p ** q);
        case 'unm': return mkf(-p);
        case 'idiv': return mkf(Math.floor(p / q));
        case 'mod': {
          if (q === Infinity) return mkf(p >= 0 ? p : p === -Infinity ? NaN : Infinity);   // fmod(a, inf) = a, then sign fix
          if (q === -Infinity) return mkf(p <= 0 ? p : p === Infinity ? NaN : -Infinity);
          let r = p % q;
          if (r !== 0 && (r < 0) !== (q < 0)) r += q;
          return mkf(r);
        }
        default: break;
      }
    }
    const ev = ARITH_EVENTS[op];
    let h = this.metaget(a, ev);
    if (h === undefined && op !== 'unm' && op !== 'bnot') h = this.metaget(b, ev);
    if (h !== undefined) return this.callSync(h, [a, b])[0];
    const culprit = isNum(x) ? b : a;
    if (BITWISE.has(op)) {
      if ((isNum(x) || typeof a === 'string') && (isNum(y) || typeof b === 'string')) throw this.rterr('attempt to perform bitwise operation on a string value');
      throw this.rterr(`attempt to perform bitwise operation on a ${this.typeName(culprit)} value`);
    }
    throw this.rterr(`attempt to perform arithmetic on a ${this.typeName(culprit)} value`);
  }

  // ---- comparison ----
  eq(a, b) {
    if (a === b) return true;
    const ta = typeof a;
    if (ta === 'number' && typeof b === 'number') return false;
    if (a instanceof LF || b instanceof LF || ta === 'bigint' || typeof b === 'bigint') {
      if (!isNum(a) || !isNum(b)) return false;
      const x = a instanceof LF ? a.n : a, y = b instanceof LF ? b.n : b;
      return x == y; // eslint-disable-line eqeqeq -- exact BigInt/number comparison
    }
    if ((a instanceof LuaTable && b instanceof LuaTable) || (a instanceof Userdata && b instanceof Userdata)) {
      if (a.equals && b.equals) return a.equals(b);
      let h = this.metaget(a, '__eq');
      if (h === undefined) h = this.metaget(b, '__eq');
      if (h === undefined) return false;
      return truthy(this.callSync(h, [a, b])[0]);
    }
    return false;
  }
  lt(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a < b;
    if (typeof a === 'string' && typeof b === 'string') return a < b;
    if (isNum(a) && isNum(b)) return (a instanceof LF ? a.n : a) < (b instanceof LF ? b.n : b);
    return this.cmpMeta('__lt', a, b);
  }
  le(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a <= b;
    if (typeof a === 'string' && typeof b === 'string') return a <= b;
    if (isNum(a) && isNum(b)) return (a instanceof LF ? a.n : a) <= (b instanceof LF ? b.n : b);
    return this.cmpMeta('__le', a, b);
  }
  cmpMeta(ev, a, b) {
    let h = this.metaget(a, ev);
    if (h === undefined) h = this.metaget(b, ev);
    if (h !== undefined) return truthy(this.callSync(h, [a, b])[0]);
    const t1 = this.typeName(a), t2 = this.typeName(b);
    throw this.rterr(t1 === t2 ? `attempt to compare two ${t1} values` : `attempt to compare ${t1} with ${t2}`);
  }

  // ---- length, concatenation ----
  len(v) {
    if (typeof v === 'string') return v.length;
    if (v instanceof LuaTable) {
      if (v.mt !== null) { const h = v.mt.get('__len'); if (h !== undefined) return this.callSync(h, [v])[0]; }
      return v.length();
    }
    const h = this.metaget(v, '__len');
    if (h !== undefined) return this.callSync(h, [v])[0];
    throw this.rterr(`attempt to get length of a ${this.typeName(v)} value`);
  }
  concat(a, b) {
    const ta = typeof a, tb = typeof b;
    if (ta === 'string' && tb === 'string') return a + b;
    if ((ta === 'string' || isNum(a)) && (tb === 'string' || isNum(b))) return (ta === 'string' ? a : fmtNum(a)) + (tb === 'string' ? b : fmtNum(b));
    let h = this.metaget(a, '__concat');
    if (h === undefined) h = this.metaget(b, '__concat');
    if (h !== undefined) return this.callSync(h, [a, b])[0];
    const culprit = ta === 'string' || isNum(a) ? b : a;
    throw this.rterr(`attempt to concatenate a ${this.typeName(culprit)} value`);
  }

  // ---- tostring ----
  tostr(v) {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'bigint' || v instanceof LF) return fmtNum(v);
    if (v === undefined || v === null) return 'nil';
    if (v === true) return 'true';
    if (v === false) return 'false';
    const mt = this.getmt(v);
    if (mt !== null) {
      const h = mt.get('__tostring');
      if (h !== undefined) {
        const s = this.callSync(h, [v])[0];
        if (typeof s !== 'string') { if (isNum(s)) return fmtNum(s); throw this.rterr("'__tostring' must return a string"); }
        return s;
      }
      const n = mt.get('__name');
      if (typeof n === 'string') return `${n}: ${addrOf(v)}`;
    }
    if (v instanceof Userdata && v.toLuaString) return v.toLuaString();
    const t = this.type(v);
    if (typeof v === 'function' || v instanceof LFn) return `${t}: ${typeof v === 'function' || v.where === '[C]' ? 'builtin: ' : ''}${addrOf(v)}`;
    return `${t}: ${addrOf(v)}`;
  }

  // ---- numeric for ----
  forprep(a, b, c) {
    if (!isNum(a)) throw this.rterr("'for' initial value must be a number");
    if (!isNum(b)) throw this.rterr("'for' limit must be a number");
    if (!isNum(c)) throw this.rterr("'for' step must be a number");
    if (isInt(a) && isInt(c) && (typeof a === 'bigint' || typeof b === 'bigint' || typeof c === 'bigint')) {
      const i = big(a), s = big(c);
      if (s === 0n) throw this.rterr("'for' step is zero");
      let lim;
      if (isInt(b)) lim = big(b);
      else {
        const f = tonum(b);
        if (f !== f) return [a, 0, c, false];
        const r = s > 0n ? Math.floor(f) : Math.ceil(f);
        lim = r >= 9223372036854775807 ? MAXINT : r <= -9223372036854775808 ? MININT : BigInt(r);
      }
      if (s > 0n ? i > lim : i < lim) return [a, 0, c, false];
      return [a, (s > 0n ? (lim - i) / s : (i - lim) / -s) + 1n, c, false];
    }
    if (isInt(a) && isInt(c)) {
      const i = tonum(a), s = tonum(c);
      if (s === 0) throw this.rterr("'for' step is zero");
      let lim = tonum(b);
      if (!isInt(b)) {
        if (lim !== lim) return [i, 0, s, false];
        lim = s > 0 ? Math.floor(lim) : Math.ceil(lim);
      }
      if (s > 0 ? i > lim : i < lim) return [i, 0, s, false];
      const count = s > 0 ? Math.floor((lim - i) / s) : Math.floor((i - lim) / -s);
      return [i, count + 1, s, false];
    }
    const s = tonum(c);
    if (s === 0) throw this.rterr("'for' step is zero");
    return [tonum(a), tonum(b), s, true];
  }
  // The limit of `for i = <int literal>, stop[, <int literal>]` as a JS number to compare with.
  forlim(b, step) {
    if (typeof b === 'number') return Number.isInteger(b) ? b : b !== b ? (step > 0 ? -Infinity : Infinity) : step > 0 ? Math.floor(b) : Math.ceil(b);
    if (b instanceof LF || typeof b === 'bigint') return tonum(b);
    throw this.rterr("'for' limit must be a number");
  }

  // ---- errors: every compiled function's catch calls this ----
  err(e, ln, fi) {
    if (e instanceof LuaError) {
      if (e.lvl === 1) { if (typeof e.value === 'string') { e.value = `${fi.where}:${ln}: ${e.value}`; e.message = e.value; } e.lvl = 0; } else if (e.lvl > 1) e.lvl--;
      if (e.luaTrace.length < 24) e.luaTrace.push(`${fi.where}:${ln}: in ${fi.name}`);
      return e;
    }
    if (e instanceof LuaHang) return e;
    if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return e;
    // Near the stack limit even a regular expression can overflow, so plain string checks only.
    const m = typeof e?.message === 'string' ? e.message : String(e);
    let msg;
    if (m.includes('call stack size')) msg = 'stack overflow';
    else if (e instanceof RangeError && (m.includes('string length') || m.includes('array length') || m.includes('allocation'))) msg = 'not enough memory';
    else msg = m;
    const le = new LuaError(`${fi.where}:${ln}: ${msg}`, 0);
    le.cause = e;
    le.luaTrace.push(`${fi.where}:${ln}: in ${fi.name}`);
    return le;
  }
}

function intop(L, op, x, y) {
  if (typeof x === 'number' && typeof y === 'number') {
    switch (op) {
      case 'add': return L.add(x, y);
      case 'sub': return L.sub(x, y);
      case 'mul': return L.mul(x, y);
      case 'unm': return 0 - x;
      case 'div': return mkf(x / y);
      case 'pow': return mkf(x ** y);
      default: break;
    }
  }
  switch (op) {
    case 'div': return mkf(tonum(x) / tonum(y));
    case 'pow': return mkf(tonum(x) ** tonum(y));
    case 'unm': return mkint(BigInt.asIntN(64, -big(x)));
    default: break;
  }
  const p = big(x), q = big(y);
  switch (op) {
    case 'add': return mkint(BigInt.asIntN(64, p + q));
    case 'sub': return mkint(BigInt.asIntN(64, p - q));
    case 'mul': return mkint(BigInt.asIntN(64, p * q));
    case 'mod': {
      if (q === 0n) throw L.rterr("attempt to perform 'n%%0'");
      let r = p % q;
      if (r !== 0n && (r < 0n) !== (q < 0n)) r += q;
      return mkint(r);
    }
    case 'idiv': {
      if (q === 0n) throw L.rterr("attempt to perform 'n//0'");
      let r = p / q;
      if ((p % q !== 0n) && ((p < 0n) !== (q < 0n))) r -= 1n;
      return mkint(BigInt.asIntN(64, r));
    }
    default: throw L.rterr(`bad arithmetic ${op}`);
  }
}

function bitop(op, x, y) {
  if (typeof x === 'number' && typeof y === 'number' && x >= -2147483648 && x <= 2147483647 && y >= -2147483648 && y <= 2147483647) {
    if (op === 'band') return x & y;
    if (op === 'bor') return x | y;
    if (op === 'bxor') return x ^ y;
    if (op === 'bnot') return ~x;
  }
  const p = BigInt.asUintN(64, big(x)), q = big(y);
  let r;
  switch (op) {
    case 'band': r = p & BigInt.asUintN(64, q); break;
    case 'bor': r = p | BigInt.asUintN(64, q); break;
    case 'bxor': r = p ^ BigInt.asUintN(64, q); break;
    case 'bnot': r = ~p; break;
    case 'shl': r = q <= -64n || q >= 64n ? 0n : q >= 0n ? p << q : p >> -q; break;
    case 'shr': r = q <= -64n || q >= 64n ? 0n : q >= 0n ? p >> q : p << -q; break;
    default: r = 0n;
  }
  return mkint(BigInt.asIntN(64, r));
}
