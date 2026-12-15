// FiveM-style server Lua for resources in FiveM format: runs `server_script`s ending in .lua with the Lua runtime
// in src/lua/, and gives them the same API as the JavaScript layer (api.mjs). Every function there is reused:
// Lua arguments are converted to JS values, the JS function is called, and its result converted back. Only what
// is Lua-specific is written here: threads (Citizen.CreateThread / Wait / SetTimeout / Await), `source`, exports
// in Lua's call style, json, vectors, promise, GlobalState / Player(id).state / Entity(id).state as Lua objects.
//
// Every call into Lua (top-level code, event handlers, commands, exports, timers, thread resumes) is a "step"
// with a time limit: hangMs (startMs while the resource starts). A step that runs too long throws an error with
// node:vm's timeout code, which the resource runtime's hang watchdog handles like a hung JS call: the resource is
// stopped and started again. That includes loops inside threads, after a Wait.
//
// One Lua state per resource; all of its Lua files share its globals, as on FiveM.
import fs from 'node:fs';
import path from 'node:path';
import {
  LuaState, LuaTable, LFn, LuaError, LuaHang, WaitReq, EMPTY, withDeadline, describeLuaError, truthy, errValue,
} from '../../lua/index.mjs';
import { toJS, fromJS, bytesToJs, jsToBytes, JsRef } from '../../lua/interop.mjs';
import { LVec, installVectors } from '../../lua/vector.mjs';

const isHang = (e) => e instanceof LuaHang || e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
// JS-only names of the JS layer that have no meaning in Lua.
const JS_ONLY = new Set(['on', 'onNet', 'emit', 'emitNet', 'removeEventListener', 'setTick', 'clearTick']);
// Names this file implements itself.
const OWN = new Set(['exports', 'Citizen', 'Wait', 'GlobalState', 'Player', 'Entity', 'GetEntityCoords']);

// An export call between two Lua resources passes Lua values as they are.
export class LuaArgs { constructor(values) { this.values = values; } }
export class LuaRets { constructor(values) { this.values = values; } }
const LUA_EXPORT = Symbol('lua export');

// rc: the resource context (runtime.mjs rcOf). globals: the JS layer's globals for this resource.
export function createLuaHost(rc, globals, { hangMs = 3000, startMs = 10_000 } = {}) {
  const L = new LuaState({ print: (line) => rc.log(bytesToJs(line)) });
  const G = L.G;
  let alive = true, starting = true;
  rc.track(() => { alive = false; });
  const opts = {
    // A Lua function called from JS (event handler, command, callback): its errors are logged, as on FiveM.
    callLua: (fn, A) => spawn(fn, A, currentSource()),
    tableToJS: (t) => bagOf.get(t),   // a state bag handed back to JS is the bag itself
  };
  const toJs = (v) => toJS(v, L, opts);
  const toLua = (v) => fromJS(v, L, opts);
  const currentSource = () => rc.sandbox?.source;
  const sb = () => { if (!alive || !rc.sandbox) throw new LuaError('the resource has stopped'); return rc.sandbox; };

  // ---- threads ----
  // Runs fn as a new thread now; -> its results if it finished in this step, else undefined (it waits).
  function spawn(fn, args, source, { rethrow = false } = {}) {
    const co = L.thread(fn, args);
    co.source = source;
    return resume(co, EMPTY, rethrow);
  }
  function resume(co, input, rethrow = false) {
    if (!alive) return undefined;
    const prevSource = G.get('source');
    G.set('source', toLua(co.source));
    let r;
    try {
      r = withDeadline(starting ? startMs : hangMs, () => L.step(co, input));
    } catch (e) {
      if (isHang(e) || rethrow) throw e;
      rc.log(`SCRIPT ERROR: ${describeLuaError(e)}`);
      return undefined;
    } finally { G.set('source', prevSource); }
    if (r.done) return r.value;
    const w = r.wait;
    if (w.promise) {
      w.promise.then((value) => later(0, co, { ok: true, value }), (error) => later(0, co, { ok: false, error }));
    } else later(w.ms, co, EMPTY);
    return undefined;
  }
  function later(ms, co, input) {
    if (!alive || !rc.sandbox) return;
    rc.sandbox.setTimeout(() => resume(co, input), Math.max(0, Number(ms) || 0));
  }

  // ---- the JS layer, wrapped ----
  for (const [name, f] of Object.entries(globals)) {
    if (JS_ONLY.has(name) || OWN.has(name) || typeof f !== 'function') continue;
    G.set(name, Object.defineProperty((A) => [toLua(f(...A.map(toJs)))], 'name', { value: name }));
  }
  G.set('IsDuplicityVersion', () => [true]);
  G.set('GetEntityCoords', (A) => { const c = globals.GetEntityCoords(toJs(A[0])) || [0, 0, 0]; return [new LVec(c.map(Number))]; });
  installVectors(G);

  // ---- Wait, threads, timers ----
  const Wait = function* (A) { yield new WaitReq(Math.max(0, Number(toJs(A[0])) || 0)); return EMPTY; };
  const lfn = (name, g) => new LFn(g, name);
  const WaitFn = lfn('Wait', Wait);
  const Await = lfn('Await', function* (A) {
    const p = promiseOf(A[0]);
    if (!p) return [A[0]];
    const r = yield new WaitReq(0, p.promise);
    if (!r || !r.ok) throw new LuaError(r?.error instanceof Error ? jsToBytes(r.error.message) : p.lua ? r?.error : toLua(r?.error), 1);
    return [p.lua ? r.value : toLua(r.value)];
  });
  const CreateThread = (A) => { const fn = A[0], src = currentSource(); sb().setImmediate(() => spawn(fn, EMPTY, src)); return EMPTY; };
  const SetTimeout = (A) => { const ms = Number(toJs(A[0])) || 0, fn = A[1], src = currentSource(); return [new JsRef(sb().setTimeout(() => spawn(fn, EMPTY, src), ms), 'timer')]; };
  const ClearTimeout = (A) => { if (A[0] instanceof JsRef && rc.sandbox) rc.sandbox.clearTimeout(A[0].ref); return EMPTY; };
  const citizen = new LuaTable();
  citizen.set('CreateThread', CreateThread);
  citizen.set('CreateThreadNow', (A) => { spawn(A[0], EMPTY, currentSource()); return EMPTY; });
  citizen.set('Wait', WaitFn);
  citizen.set('Await', Await);
  citizen.set('SetTimeout', SetTimeout);
  citizen.set('ClearTimeout', ClearTimeout);
  citizen.set('Trace', (A) => { rc.log(bytesToJs(L.tostr(A[0])).replace(/\n$/, '')); return EMPTY; });
  G.set('Citizen', citizen);
  G.set('Wait', WaitFn);
  G.set('CreateThread', CreateThread);
  G.set('SetTimeout', SetTimeout);
  G.set('ClearTimeout', ClearTimeout);

  // ---- promise (promise.new(), p:resolve(v), p:reject(e), Citizen.Await(p)) ----
  const promises = new WeakMap();   // Lua promise table -> {promise, resolve, reject}
  const promiseMethods = new LuaTable();
  const PROMISE_MT = new LuaTable();
  PROMISE_MT.set('__index', promiseMethods);
  PROMISE_MT.set('__name', 'promise');
  const self = (A) => { const d = promises.get(A[0]); if (!d) throw new LuaError("calling a promise method on something else (use ':')"); return d; };
  promiseMethods.set('resolve', (A) => { self(A).resolve(A[1]); return EMPTY; });
  promiseMethods.set('reject', (A) => { self(A).reject(A[1]); return EMPTY; });
  promiseMethods.set('next', (A) => {
    const d = self(A);
    d.promise.then((v) => { if (A[1] !== undefined) spawn(A[1], [v], undefined); }, (e) => { if (A[2] !== undefined) spawn(A[2], [e], undefined); });
    return EMPTY;
  });
  const promiseLib = new LuaTable();
  promiseLib.set('new', () => {
    const t = new LuaTable();
    t.mt = PROMISE_MT;
    const d = {};
    d.promise = new Promise((res, rej) => { d.resolve = res; d.reject = rej; });
    d.promise.catch(() => {});
    promises.set(t, d);
    return [t];
  });
  G.set('promise', promiseLib);
  function promiseOf(v) {
    const d = promises.get(v);
    if (d) return { promise: d.promise, lua: true };
    if (v instanceof JsRef && v.luaType === 'promise') return { promise: v.ref, lua: false };
    return null;
  }

  // ---- exports ----
  const exportsTable = new LuaTable();
  const EXPORTS_MT = new LuaTable();
  const perResource = new Map();
  EXPORTS_MT.set('__call', (A) => {
    const name = toJs(A[1]), fn = A[2];
    if (typeof name !== 'string' || fn === undefined) throw new LuaError("exports: use exports('name', function ... end)");
    rc.exportsTable.set(name, makeExport(fn));
    return EMPTY;
  });
  EXPORTS_MT.set('__index', (A) => {
    const res = toJs(A[1]);
    if (typeof res !== 'string') return [undefined];
    if (!perResource.has(res)) perResource.set(res, resourceExports(res));
    return [perResource.get(res)];
  });
  exportsTable.mt = EXPORTS_MT;
  G.set('exports', exportsTable);
  function resourceExports(res) {
    const t = new LuaTable();
    const mt = new LuaTable();
    mt.set('__index', (A) => {
      const fnName = toJs(A[1]);
      if (typeof fnName !== 'string') return [undefined];
      return [(B) => callExport(res, fnName, B[0] === t ? B.slice(1) : B)];   // exports.res:fn() and exports.res.fn()
    });
    t.mt = mt;
    return t;
  }
  function callExport(res, fnName, args) {
    const target = rc.manager.get(res);
    const f = target?.exportsTable?.get(fnName);
    const call = rc.exportsOf(res)[fnName];
    if (f && f[LUA_EXPORT]) {
      const r = call(new LuaArgs(args));
      return r instanceof LuaRets ? r.values : [toLua(r)];
    }
    return [toLua(call(...args.map(toJs)))];
  }
  function makeExport(fn) {
    const w = (...args) => {
      if (args.length === 1 && args[0] instanceof LuaArgs) return new LuaRets(spawn(fn, args[0].values, undefined, { rethrow: true }) || []);
      const r = spawn(fn, args.map(toLua), undefined, { rethrow: true });
      return r ? toJs(r[0]) : undefined;
    };
    w[LUA_EXPORT] = true;
    return w;
  }

  // ---- state bags ----
  const bagOf = new WeakMap();
  function bag(js) {
    const t = new LuaTable();
    const mt = new LuaTable();
    const unself = (A) => (A[0] === t ? A.slice(1) : A);
    const set = (A) => { const a = unself(A); js.set(toJs(a[0]), toJs(a[1]), a[2] === undefined ? true : truthy(a[2])); return EMPTY; };
    const get = (A) => [toLua(js.get(toJs(unself(A)[0])))];
    mt.set('__index', (A) => {
      const k = A[1];
      if (k === 'set') return [set];
      if (k === 'get') return [get];
      return [toLua(js[toJs(k)])];
    });
    mt.set('__newindex', (A) => { js[toJs(A[1])] = toJs(A[2]); return EMPTY; });
    t.mt = mt;
    bagOf.set(t, js);
    return t;
  }
  G.set('GlobalState', bag(globals.GlobalState));
  const holder = (js) => { const t = new LuaTable(); t.set('state', bag(js.state)); return t; };
  G.set('Player', (A) => [holder(globals.Player(toJs(A[0])))]);
  G.set('Entity', (A) => [holder(globals.Entity(toJs(A[0])))]);

  // ---- json ----
  const json = new LuaTable();
  json.set('encode', (A) => {
    const v = toJS(A[0], L, { ...opts, nullish: null });
    return [jsToBytes(JSON.stringify(v === undefined ? null : v, (k, x) => (typeof x === 'function' ? undefined : x)) ?? 'null')];
  });
  json.set('decode', (A) => {
    if (A[0] === undefined) return [undefined];
    if (typeof A[0] !== 'string') throw new LuaError(`bad argument #1 to 'decode' (string expected, got ${L.type(A[0])})`);
    let v;
    try { v = JSON.parse(bytesToJs(A[0])); } catch (e) { throw new LuaError(`json.decode: ${jsToBytes(e.message)}`); }
    return [toLua(v)];
  });
  G.set('json', json);

  // ---- files ----
  function runFile(abs) {
    const rel = path.relative(rc.dir, abs).split(path.sep).join('/');
    let src = fs.readFileSync(abs).toString('latin1');
    if (src.startsWith('\xef\xbb\xbf')) src = src.slice(3);
    const main = L.load(src, `@${rc.name}/${rel}`);
    try { spawn(main, EMPTY, undefined, { rethrow: true }); } catch (e) {
      if (isHang(e)) throw e;
      const err = new Error(describeLuaError(e));
      err.stack = err.message;
      throw err;
    }
  }
  return {
    L,
    runFile,
    started() { starting = false; },
    call: (fn, args) => spawn(fn, args, undefined, { rethrow: true }),
    errValue,
  };
}
