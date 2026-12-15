// Moving values between Lua and JS.
//
// Lua strings are byte strings; JS strings are text. jsToBytes / bytesToJs convert through UTF-8 (ASCII passes
// as it is). fromJS copies plain objects and arrays into tables (arrays start at 1), wraps JS functions so Lua can
// call them, and keeps Lua values as they are. toJS copies tables into arrays (when their keys are 1..n) or
// objects, and wraps Lua functions so JS can call them (through `opts.callLua`, or synchronously).
import { LuaTable, LFn, LF, Userdata, Coroutine, mkint, mkf } from './runtime.mjs';

const ASCII = /^[\x00-\x7f]*$/;
export const jsToBytes = (s) => (ASCII.test(s) ? s : Buffer.from(s, 'utf8').toString('latin1'));
export const bytesToJs = (s) => (ASCII.test(s) ? s : Buffer.from(s, 'latin1').toString('utf8'));

export const LUA_FN = Symbol('lua function');      // on JS wrappers of Lua functions: the Lua function
export const JS_FN = Symbol('js function');        // on Lua wrappers of JS functions: the JS function

// A host object handed to Lua as it is (promises, handles): `ref` is the JS value.
export class JsRef extends Userdata {
  constructor(ref, type = 'userdata') { super(); this.ref = ref; this.luaType = type; }
}

const MAX_DEPTH = 64;

export function fromJS(v, L, opts = {}, depth = 0, seen = null) {
  switch (typeof v) {
    case 'undefined': return undefined;
    case 'boolean': return v;
    case 'number': return Number.isInteger(v) ? (Number.isSafeInteger(v) ? v + 0 : mkf(v)) : v;
    case 'bigint': return mkint(BigInt.asIntN(64, v));
    case 'string': return jsToBytes(v);
    case 'symbol': return undefined;
    case 'function': return v[LUA_FN] || jsFunction(v, L, opts);
    default: break;
  }
  if (v === null) return undefined;
  if (v instanceof LuaTable || v instanceof LFn || v instanceof Userdata || v instanceof Coroutine || v instanceof LF) return v;
  if (typeof v.then === 'function') return new JsRef(v, 'promise');
  if (opts.convert) { const r = opts.convert(v); if (r !== undefined) return r; }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('latin1');
  if (depth >= MAX_DEPTH) return undefined;
  seen ??= new Map();
  if (seen.has(v)) return seen.get(v);
  const t = new LuaTable();
  seen.set(v, t);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) { const x = fromJS(v[i], L, opts, depth + 1, seen); if (x !== undefined) t.set(i + 1, x); }
    return t;
  }
  if (v instanceof Map) {
    for (const [k, x] of v) { const lk = fromJS(k, L, opts, depth + 1, seen), lv = fromJS(x, L, opts, depth + 1, seen); if (lk !== undefined && lv !== undefined) t.set(lk, lv); }
    return t;
  }
  for (const k of Object.keys(v)) {
    const x = fromJS(v[k], L, opts, depth + 1, seen);
    if (x !== undefined) t.set(jsToBytes(k), x);
  }
  return t;
}

const wrappers = new WeakMap();   // JS function -> Lua function, per state
function jsFunction(f, L, opts) {
  let perState = wrappers.get(f);
  if (!perState) { perState = new WeakMap(); wrappers.set(f, perState); }
  let w = perState.get(L);
  if (w) return w;
  w = (A) => {
    const r = f(...A.map((x) => toJS(x, L, opts)));
    return [fromJS(r, L, opts)];
  };
  w[JS_FN] = f;
  perState.set(L, w);
  return w;
}

export function toJS(v, L, opts = {}, depth = 0, seen = null) {
  switch (typeof v) {
    case 'undefined': return opts.nullish ?? undefined;
    case 'boolean': return v;
    case 'number': return v;
    case 'bigint': return Number(v);
    case 'string': return bytesToJs(v);
    case 'function': return v[JS_FN] || luaFunction(v, L, opts);
    default: break;
  }
  if (v === null) return opts.nullish ?? undefined;
  if (v instanceof LF) return v.n;
  if (v instanceof LFn) return luaFunction(v, L, opts);
  if (v instanceof JsRef) return v.ref;
  if (v instanceof Userdata) return v.toJS ? v.toJS() : v;
  if (v instanceof Coroutine) return v;
  if (!(v instanceof LuaTable)) return v;
  if (opts.tableToJS) { const r = opts.tableToJS(v); if (r !== undefined) return r; }
  if (depth >= MAX_DEPTH) return null;
  seen ??= new Set();
  if (seen.has(v)) return null;   // a cycle: cut it
  seen.add(v);
  try {
    const n = v.a.length;
    if (v.h === null || v.h.size === 0) {
      const arr = new Array(n);
      for (let i = 0; i < n; i++) { const x = toJS(v.a[i], L, opts, depth + 1, seen); arr[i] = x === undefined ? null : x; }
      return arr;
    }
    const out = {};
    for (let i = 0; i < n; i++) if (v.a[i] !== undefined) out[String(i + 1)] = toJS(v.a[i], L, opts, depth + 1, seen);
    for (const [k, x] of v.h) {
      let key;
      if (typeof k === 'string') key = bytesToJs(k);
      else if (typeof k === 'number' || typeof k === 'bigint') key = String(k);
      else if (k instanceof LF) key = String(k.n);
      else continue;   // tables, functions, booleans as keys have no JS object form
      out[key] = toJS(x, L, opts, depth + 1, seen);
    }
    return out;
  } finally { seen.delete(v); }
}

const luaWrappers = new WeakMap();   // Lua function -> JS function
function luaFunction(fn, L, opts) {
  let w = luaWrappers.get(fn);
  if (w) return w;
  w = (...args) => {
    const A = args.map((x) => fromJS(x, L, opts));
    const r = opts.callLua ? opts.callLua(fn, A) : L.callSync(fn, A);
    return r === undefined ? undefined : toJS(r[0], L, opts);
  };
  w[LUA_FN] = fn;
  luaWrappers.set(fn, w);
  return w;
}

