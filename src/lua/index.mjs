// A Lua 5.4 state: globals, the standard library, load(), and the entry points a host uses.
//
//   const L = new LuaState({ print: (line) => ... });
//   const main = L.load(source, '@name.lua');     // compile (throws LuaError on a syntax error)
//   L.call(main, [])                              // run to completion; a yield inside is an error
//   const co = L.thread(fn, args); L.step(co)     // run as a host thread: {done, value} or {done: false, wait}
//
// Lua code is compiled to JS generator functions (compile.mjs) and run in this process; it can reach nothing but
// what the state's globals give it. Time: wrap calls in withDeadline(ms, ...) so a runaway loop throws LuaHang.
import { compileLua } from './compile.mjs';
import { installStdlib } from './stdlib.mjs';
import {
  LuaOps, LuaTable, LFn, LuaError, Coroutine, WaitReq, EMPTY, budget, sched, mkf, truthy,
} from './runtime.mjs';
import { bytesToJs } from './interop.mjs';

export * from './runtime.mjs';
export { errValue } from './stdlib.mjs';
export { toJS, fromJS, bytesToJs, jsToBytes } from './interop.mjs';
export { compileLua } from './compile.mjs';

export class LuaState extends LuaOps {
  constructor({ print } = {}) {
    super();
    this.G = new LuaTable();
    this.print = print || ((line) => process.stdout.write(`${bytesToJs(line)}\n`));
    this.errTrace = null;
    installStdlib(this);
  }

  // Compiles a chunk -> its main function. chunkname: "@file" for files, "=name" for a plain name.
  load(src, chunkname = '=(load)', env = this.G) {
    const { js, consts } = compileLua(String(src), chunkname);
    // eslint-disable-next-line no-new-func -- the compiler's output; see compile.mjs for what it may contain
    const factory = new Function('L', 'LFn', 'B', 'K', 'ENV', js);
    return factory(this, LFn, budget, consts, env);
  }

  // A table from a constructor: positional values, then [key, value, ...] pairs (positional ones win).
  tbl(arr, kv) {
    const t = new LuaTable(arr);
    if (arr && arr.length && arr[arr.length - 1] === undefined) t.trim();
    if (kv) {
      const n = t.a.length;
      for (let i = 0; i < kv.length; i += 2) {
        const k = kv[i], v = kv[i + 1];
        if (v === undefined) { this.checkKey(k); continue; }
        if (typeof k === 'number' && Number.isInteger(k) && k >= 1 && k <= n) continue;
        this.checkKey(k);
        t.set(k, v);
      }
    }
    return t;
  }
  gt(a, b) { return this.lt(b, a); }
  ge(a, b) { return this.le(b, a); }

  // To-be-closed variables.
  tbc(list, v, name) {
    if (v === undefined || v === false) return;
    if (this.metaget(v, '__close') === undefined) throw this.rterr(`variable '${name}' got a non-closable value`);
    list.push(v);
  }
  closeAll(list, err) {
    if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return;
    let e = err;
    for (let i = list.length - 1; i >= 0; i--) {
      const v = list[i];
      try { this.callSync(this.metaget(v, '__close'), [v, e === undefined ? undefined : e instanceof LuaError ? e.value : String(e?.message ?? e)]); } catch (x) { e = x; if (x?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw x; }
    }
    if (e !== err) throw e;
  }

  // ---- host entry points ----
  call(fn, args = EMPTY) { return this.callSync(fn, args); }
  global(name) { return this.G.get(name); }
  setGlobal(name, v) { this.G.set(name, v); }

  // A host thread: a coroutine the host drives, so Wait-style yields reach the host.
  thread(fn, args = EMPTY) {
    const co = new Coroutine(fn);
    co.host = true;
    co.args = args;
    return co;
  }
  // Runs a host thread until it ends or waits. -> {done: true, value: results} | {done: false, wait: WaitReq}
  // Errors (LuaError, LuaHang) are thrown; the thread is then dead.
  step(co, input = EMPTY) {
    const prev = sched.current;
    sched.current = co;
    co.status = 'running';
    try {
      const r = co.gen ? co.gen.next(input) : (co.gen = this.callg(co.fn, co.args), co.gen.next());
      if (r.done) { co.status = 'dead'; return { done: true, value: r.value }; }
      co.status = 'suspended';
      return { done: false, wait: r.value instanceof WaitReq ? r.value : new WaitReq(0) };
    } catch (e) {
      co.status = 'dead';
      throw e;
    } finally { sched.current = prev; }
  }
}
LuaState.prototype.EMPTY = EMPTY;
LuaState.prototype.mkf = mkf;
LuaState.prototype.truthy = truthy;

// A readable error report: the message and the Lua frames it passed through.
export function describeLuaError(e) {
  if (e instanceof LuaError) {
    const msg = typeof e.value === 'string' ? e.value : `(error object is a ${e.value === undefined ? 'nil' : typeof e.value === 'object' ? 'table' : typeof e.value} value)`;
    const trace = e.luaTrace.length ? `\nstack traceback:\n${e.luaTrace.map((l) => `\t${l}`).join('\n')}` : '';
    return bytesToJs(msg) + bytesToJs(trace);
  }
  return String(e?.stack || e);
}
