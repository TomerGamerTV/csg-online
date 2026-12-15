// Runs server resources: each one in its own node:vm context, with start / stop / restart and exports between them.
//
// Every call into a resource (its top-level code, event handlers, timers, commands, exports) goes through one
// guarded entry that runs with a time limit. A call that runs longer than `hangMs` (default 3 s) is cut off, the
// resource is stopped and reported, and it is started again (at most 3 times in 10 minutes).
//
// What a resource sees depends on its kind:
//   cso     the `cso` object (native API)
//   fivem   the FiveM-style globals (src/compat/cfx/api.mjs); its .lua scripts run in a Lua state with the same
//           API (src/compat/cfx/lua.mjs, src/lua/), whose time limit reports hangs the same way
//   ragemp  the `mp` namespace (src/compat/mp/api.mjs)
// All of them get console, timers, fetch, Buffer, URL, TextEncoder/Decoder, and `require` for their own files, JSON,
// packages in their node_modules, and a short list of harmless Node modules.
//
// node:vm keeps resources apart from each other and from the server's own variables; it is not a security boundary.
// Only run resources you trust, as with any server plugin.
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, isBuiltin } from 'node:module';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { clientFilesOf } from './loader.mjs';
import { createCfxCore } from '../compat/cfx/api.mjs';
import { createMpCore } from '../compat/mp/api.mjs';
import { createLuaHost } from '../compat/cfx/lua.mjs';

const hostRequire = createRequire(import.meta.url);
export const DEFAULT_BUILTINS = Object.freeze(['assert', 'buffer', 'crypto', 'events', 'path', 'querystring', 'string_decoder', 'url', 'util']);
export const STATES = Object.freeze(['stopped', 'starting', 'started', 'stopping', 'error']);
// Dependencies FiveM servers list that have no meaning here (they come with FXServer); they are skipped with a note.
const PLATFORM_DEPS = new Set(['yarn', 'webpack', 'sessionmanager', 'mapmanager', 'spawnmanager', 'hardcap', 'baseevents', 'rconlog', 'chat', 'basic-gamemode', 'fivem-map-skater', 'fivem-map-hipster', 'monitor', 'runcode', 'scoreboard', 'chat-theme-gtao']);
const CALL = new vm.Script('(function (c) { return c.f.apply(c.t, c.a); })(globalThis.__csoCall__)', { filename: 'cso:call' });
const isTimeout = (e) => e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
const within = (root, p) => p === root || p.startsWith(root + path.sep);

// server: the createServer() object. opts: {hangMs, startMs, restartOnHang, builtins, cfg (the server config), version}
export function createResourceManager({ server, content = null, cfg = {}, log = () => {}, version = '', hangMs, startMs, restartOnHang, builtins, fetch = globalThis.fetch } = {}) {
  const rcfg = cfg.resources || {};
  hangMs ??= Number(rcfg.hangTimeoutMs) || 3000;
  startMs ??= Number(rcfg.startTimeoutMs) || 10_000;
  restartOnHang ??= rcfg.restartOnHang !== false;
  const allowed = new Set((builtins ?? rcfg.nodeBuiltins ?? DEFAULT_BUILTINS).map((b) => String(b).replace(/^node:/, '')));
  const events = new EventEmitter();
  events.setMaxListeners(100);
  const res = new Map();                 // name -> R
  const consoleCommands = new Map();     // name -> {fn(args, raw, out), resource, help}
  const httpHandlers = new Map();        // resource name -> fn
  const httpRoutes = new Set();
  const contentOff = new Map();
  let clientPackagesOff = null;
  const manager = { events, consoleCommands, hangMs };
  const cores = {};
  const core = (kind) => {
    if (kind === 'fivem') return (cores.fivem ||= createCfxCore({ server, manager, cfg, version, log, fetch }));
    if (kind === 'ragemp') return (cores.ragemp ||= createMpCore({ server, manager, cfg, log }));
    return null;
  };

  // ---- the guarded entry into resource code ----
  function invoke(R, fn, args = [], { thisArg, source, rethrow = false } = {}) {
    if (typeof fn !== 'function') return undefined;
    if (!R.ctx || R.state === 'stopped' || R.state === 'error') { if (rethrow) throw new Error(`resource ${R.desc.name} is not running`); return undefined; }
    const sb = R.sandbox, prev = sb.source;
    if (source !== undefined) sb.source = source;
    sb.__csoCall__ = { f: fn, t: thisArg, a: Array.from(args) };
    let r;
    try { r = CALL.runInContext(R.ctx, { timeout: R.state === 'starting' ? startMs : hangMs }); }
    catch (e) {
      if (isTimeout(e)) { if (R.state === 'starting') throw e; hung(R); if (rethrow) throw new Error(`resource ${R.desc.name} stopped: a call ran longer than ${hangMs} ms`); return undefined; }
      if (rethrow) throw e;
      R.log(`error: ${e?.stack || e}`);
      return undefined;
    } finally {
      if (R.sandbox) { if (source !== undefined) sb.source = prev; sb.__csoCall__ = null; }
    }
    if (!rethrow && r && typeof r.then === 'function') r.then(null, (e) => R.log(`error: ${e?.stack || e}`));
    return r;
  }

  function hung(R) {
    const at = Date.now();
    R.hangs = R.hangs.filter((t) => at - t < 600_000);
    R.hangs.push(at);
    log(`resource ${R.desc.name}: a call ran longer than ${hangMs} ms; stopped`);
    teardown(R);
    R.state = 'error'; R.error = `hung: a call ran longer than ${hangMs} ms`;
    events.emit('failed', R.desc.name, R.error);
    if (restartOnHang && R.hangs.length < 3) {
      const t = setTimeout(() => { if (R.state === 'error') { log(`resource ${R.desc.name}: starting again`); start(R.desc.name); } }, 1000);
      t.unref?.();
    }
  }

  // ---- require inside a resource ----
  function resolveFile(R, fromDir, spec) {
    const roots = R.requireRoots;
    const tryFile = (base) => {
      for (const c of [base, `${base}.js`, `${base}.cjs`, `${base}.json`, path.join(base, 'index.js'), path.join(base, 'index.json')]) {
        let st; try { st = fs.statSync(c); } catch { continue; }
        if (st.isFile()) return c;
        if (st.isDirectory()) {
          try { const pj = JSON.parse(fs.readFileSync(path.join(c, 'package.json'), 'utf8')); if (pj.main) { const m = tryFile(path.resolve(c, pj.main)); if (m) return m; } } catch { /* no package.json */ }
        }
      }
      return null;
    };
    let file = null;
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || path.isAbsolute(spec)) file = tryFile(path.resolve(fromDir, spec));
    else {
      for (let d = fromDir; ; d = path.dirname(d)) {
        file = tryFile(path.join(d, 'node_modules', spec));
        if (file || !roots.some((r) => within(r, path.dirname(d))) || d === path.dirname(d)) break;
      }
      if (!file && R.extraModules) file = tryFile(path.join(R.extraModules, spec));
    }
    if (!file) throw new Error(`Cannot find module '${spec}' from ${path.relative(R.desc.dir, fromDir) || '.'}`);
    const real = fs.realpathSync(file);
    if (![...roots, ...(R.extraModules ? [R.extraModules] : [])].some((r) => within(fs.existsSync(r) ? fs.realpathSync(r) : r, real))) throw new Error(`require('${spec}'): outside the resource folder`);
    if (/\.node$/i.test(real)) throw new Error(`require('${spec}'): compiled add-ons are not loaded`);
    if (/\.mjs$/i.test(real)) throw new Error(`require('${spec}'): ES modules (.mjs) are not supported; use CommonJS`);
    return real;
  }
  function makeRequire(R, fromDir) {
    const req = (spec) => {
      spec = String(spec);
      const bare = spec.replace(/^node:/, '');
      if (isBuiltin(spec) || isBuiltin(bare)) {
        if (!allowed.has(bare.split('/')[0])) throw new Error(`require('${spec}') is not available to resources (allowed: ${[...allowed].join(', ')})`);
        return hostRequire(bare);
      }
      return loadModule(R, resolveFile(R, fromDir, spec)).exports;
    };
    req.resolve = (spec) => resolveFile(R, fromDir, String(spec));
    req.cache = {};
    return req;
  }
  function loadModule(R, file) {
    if (R.modules.has(file)) return R.modules.get(file);
    const mod = { exports: {}, id: file, filename: file, loaded: false };
    R.modules.set(file, mod);
    const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/^#![^\n]*/, '');
    if (/\.json$/i.test(file)) { mod.exports = JSON.parse(text); mod.loaded = true; return mod; }
    const wrapper = new vm.Script(`(function (exports, require, module, __filename, __dirname) {${text}\n})`, { filename: file });
    const fn = wrapper.runInContext(R.ctx, { timeout: startMs });
    try { invoke(R, fn, [mod.exports, makeRequire(R, path.dirname(file)), mod, file, path.dirname(file)], { thisArg: mod.exports, rethrow: true }); }
    catch (e) { R.modules.delete(file); throw e; }
    mod.loaded = true;
    return mod;
  }

  // ---- the sandbox ----
  function makeSandbox(R) {
    const timer = (kind, fn, ms, args) => {
      if (typeof fn !== 'function') throw new TypeError('the callback must be a function');
      let h;
      const run = () => { if (kind !== 'interval') R.timers.delete(h); invoke(R, fn, args); };
      h = kind === 'interval' ? setInterval(run, Math.max(1, Number(ms) || 0)) : kind === 'immediate' ? setImmediate(run) : setTimeout(run, Math.max(0, Number(ms) || 0));
      R.timers.set(h, kind);
      return h;
    };
    const clear = (h) => { if (!h) return; const k = R.timers.get(h); R.timers.delete(h); if (k === 'immediate') clearImmediate(h); else { clearTimeout(h); clearInterval(h); } };
    const out = (lvl) => (...a) => log(`[${R.desc.name}]${lvl ? ` ${lvl}:` : ''} ${a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ')}`);
    const sb = {
      console: { log: out(''), info: out(''), debug: out(''), warn: out('warn'), error: out('error'), trace: out('trace') },
      setTimeout: (fn, ms, ...a) => timer('timeout', fn, ms, a), setInterval: (fn, ms, ...a) => timer('interval', fn, ms, a), setImmediate: (fn, ...a) => timer('immediate', fn, 0, a),
      clearTimeout: clear, clearInterval: clear, clearImmediate: clear,
      queueMicrotask, structuredClone, TextEncoder, TextDecoder, URL, URLSearchParams, Buffer, AbortController, AbortSignal, atob, btoa,
      fetch: (...a) => fetch(...a), performance: { now: () => performance.now(), timeOrigin: performance.timeOrigin },
      process: Object.freeze({ env: Object.freeze({}), platform: process.platform, version: process.version, versions: process.versions, arch: process.arch, hrtime: process.hrtime, uptime: () => process.uptime(), memoryUsage: () => process.memoryUsage(), cwd: () => R.desc.dir, nextTick: (fn, ...a) => queueMicrotask(() => invoke(R, fn, a)), on() {}, once() {}, off() {} }),
      require: null, source: undefined, __csoCall__: null,
    };
    return sb;
  }

  // What every API layer gets for one resource.
  function rcOf(R) {
    return {
      name: R.desc.name, dir: R.desc.dir, kind: R.desc.kind, desc: R.desc, server, manager, log: R.log,
      invoke: (fn, args, opts) => invoke(R, fn, args, opts),
      guard: (fn, opts = {}) => (typeof fn === 'function' ? (...args) => invoke(R, fn, args, opts) : fn),
      track: (off) => { if (typeof off === 'function') R.disposers.push(off); return off; },
      ownEntity: (id) => R.entities.add(id),
      disownEntity: (id) => R.entities.delete(id),
      exportsTable: R.exportsTable,
      get sandbox() { return R.sandbox; },
      addConsoleCommand(cmd, fn, help = '') {
        const key = String(cmd).toLowerCase();
        consoleCommands.set(key, { fn: (args, raw, outFn) => invoke(R, fn, [args, raw, outFn]), resource: R.desc.name, help });
        R.disposers.push(() => { if (consoleCommands.get(key)?.resource === R.desc.name) consoleCommands.delete(key); });
      },
      setHttpHandler: (fn) => setHttpHandler(R, fn),
      exportsOf: (name) => exportsOf(name),
    };
  }

  // exports[resource][fn](...args) from anywhere.
  function exportsOf(name) {
    const R = res.get(String(name));
    return new Proxy({}, {
      get(_, fnName) {
        if (typeof fnName === 'symbol' || fnName === 'then') return undefined;
        return (...args) => {
          if (!R || R.state !== 'started') throw new Error(`No such export ${String(fnName)} in resource ${name}`);
          const fn = R.exportsTable.get(String(fnName));
          if (typeof fn !== 'function') throw new Error(`No such export ${String(fnName)} in resource ${name}`);
          return invoke(R, fn, args, { rethrow: true });
        };
      },
      has: (_, fnName) => !!R?.exportsTable.has(String(fnName)),
      ownKeys: () => (R ? [...R.exportsTable.keys()] : []),
      getOwnPropertyDescriptor: (_, k) => (R?.exportsTable.has(String(k)) ? { enumerable: true, configurable: true, value: undefined } : undefined),
    });
  }
  const exportsRoot = new Proxy({}, { get: (_, name) => (typeof name === 'symbol' ? undefined : exportsOf(name)) });

  // Per-resource HTTP handlers at /<resource>/... (FiveM SetHttpHandler; cso.http).
  function setHttpHandler(R, fn) {
    const name = R.desc.name;
    if (['mods', 'ping', 'health', 'info.json', 'players.json', 'dynamic.json', 'client'].includes(name.toLowerCase())) throw new Error(`a resource called ${name} can't take HTTP requests (the name is used by the server)`);
    httpHandlers.set(name, { R, fn });
    R.disposers.push(() => { if (httpHandlers.get(name)?.R === R) httpHandlers.delete(name); });
    if (!httpRoutes.has(name)) {
      httpRoutes.add(name);
      for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
        server.registerHttpRoute(m, `/${name}/*`, async (req, res, ctx) => {
          const h = httpHandlers.get(name);
          if (!h || h.R.state !== 'started') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not-found"}'); }
          return h.fn(req, res, ctx);
        });
      }
    }
  }

  // ---- lifecycle ----
  function teardown(R) {
    for (const off of R.disposers.splice(0).reverse()) { try { off(); } catch (e) { log(`resource ${R.desc.name}: cleanup: ${e.message}`); } }
    for (const [h, k] of R.timers) { if (k === 'immediate') clearImmediate(h); else { clearTimeout(h); clearInterval(h); } }
    R.timers.clear();
    for (const id of R.entities) { try { server.world.remove(id); } catch { /* already gone */ } }
    R.entities.clear();
    R.exportsTable.clear();
    R.modules.clear();
    events.emit('teardown', R.desc.name);
    R.ctx = null; R.sandbox = null; R.lua = null;
  }

  function add(desc) {
    if (res.has(desc.name)) return res.get(desc.name);
    const R = { desc, state: 'stopped', error: null, ctx: null, sandbox: null, disposers: [], timers: new Map(), entities: new Set(), exportsTable: new Map(), modules: new Map(), hangs: [], startedAt: null, requireRoots: [desc.dir], extraModules: null };
    R.log = (m) => log(`[${desc.name}] ${m}`);
    if (desc.kind === 'ragemp') R.requireRoots = [path.dirname(desc.dir)];   // packages may require each other
    if (cfg.dir) R.extraModules = path.join(cfg.dir, 'node_modules');
    res.set(desc.name, R);
    // Client files go to players through the mods manifest.
    const client = clientFilesOf(desc);
    if (content && client.length) contentOff.set(desc.name, content.addRoot(desc.dir, `resources/${desc.name}/`, client));
    return R;
  }

  // discovery: the result of discoverResources().
  function load(discovery) {
    for (const d of discovery.resources) add(d);
    if (content && discovery.clientPackages && !clientPackagesOff) clientPackagesOff = content.addRoot(discovery.clientPackages, 'client_packages/');
    for (const d of discovery.diagnostics || []) if (d.level !== 'info') log(`resources: ${d.message}`);
    return list();
  }

  function start(name, stack = []) {
    const R = res.get(name);
    if (!R) throw new Error(`no resource called ${name}`);
    if (R.state === 'started' || R.state === 'starting') return true;
    if (stack.includes(name)) { R.state = 'error'; R.error = `dependency loop: ${[...stack, name].join(' -> ')}`; return false; }
    if (!R.desc.runnable?.ok) { R.state = 'error'; R.error = R.desc.runnable?.reason || 'cannot run'; log(`resource ${name}: ${R.error}`); return false; }
    for (const dep of R.desc.dependencies || []) {
      if (res.has(dep)) { if (!start(dep, [...stack, name])) { R.state = 'error'; R.error = `dependency ${dep} did not start`; return false; } continue; }
      if (PLATFORM_DEPS.has(dep.toLowerCase())) continue;
      R.state = 'error'; R.error = `needs the resource ${dep}, which isn't here`;
      log(`resource ${name}: ${R.error}`);
      return false;
    }
    R.state = 'starting'; R.error = null;
    events.emit('starting', name);
    try {
      R.sandbox = makeSandbox(R);
      R.ctx = vm.createContext(R.sandbox, { name: `resource:${name}`, codeGeneration: { strings: true, wasm: false } });
      vm.runInContext('globalThis.global = globalThis; globalThis.self = globalThis;', R.ctx);
      R.sandbox.require = makeRequire(R, R.desc.dir);
      const rc = rcOf(R);
      const k = R.desc.kind;
      const globals = k === 'fivem' ? core('fivem').globalsFor(rc) : k === 'ragemp' ? core('ragemp').globalsFor(rc) : nativeGlobals(rc);
      Object.assign(R.sandbox, globals);
      if (k === 'fivem') {
        // Shared scripts, then server scripts, in manifest order: .js in the resource's vm context, .lua in its
        // Lua state (made on the first Lua file).
        for (const f of [...R.desc.shared, ...R.desc.server]) {
          const file = path.join(R.desc.dir, f);
          if (/\.lua$/i.test(f)) {
            R.lua ||= createLuaHost(rc, globals, { hangMs, startMs });
            R.lua.runFile(file);
          } else if (/\.c?js$/i.test(f)) {
            new vm.Script(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''), { filename: file }).runInContext(R.ctx, { timeout: startMs });
          }
        }
        R.lua?.started();
      } else {
        for (const f of R.desc.server) loadModule(R, path.join(R.desc.dir, f));
      }
    } catch (e) {
      const msg = isTimeout(e) ? `its code ran longer than ${startMs} ms while starting` : e?.message || String(e);
      teardown(R);
      R.state = 'error'; R.error = msg;
      log(`resource ${name} failed to start: ${isTimeout(e) ? msg : e?.stack || msg}`);
      events.emit('failed', name, msg);
      return false;
    }
    if (R.state !== 'starting') return false;   // it hung in a callback while starting
    R.state = 'started'; R.startedAt = Date.now();
    log(`resource ${name} started (${R.desc.kind})`);
    events.emit('started', name);
    return true;
  }

  function stop(name) {
    const R = res.get(name);
    if (!R) throw new Error(`no resource called ${name}`);
    if (R.state !== 'started') { if (R.state === 'error') { R.state = 'stopped'; R.error = null; } return false; }
    for (const other of res.values()) if (other.state === 'started' && (other.desc.dependencies || []).includes(name)) stop(other.desc.name);
    R.state = 'stopping';
    events.emit('stopping', name);
    teardown(R);
    R.state = 'stopped'; R.startedAt = null;
    log(`resource ${name} stopped`);
    events.emit('stopped', name);
    return true;
  }

  function restart(name) { stop(name); return start(name); }

  function list() {
    return [...res.values()].map((R) => ({
      name: R.desc.name, kind: R.desc.kind, state: R.state, error: R.error, dir: R.desc.dir, description: R.desc.description || R.desc.manifest?.description || '',
      version: R.desc.version || R.desc.manifest?.version || '', author: R.desc.manifest?.author || '', scripts: R.desc.server, clientFiles: clientFilesOf(R.desc).length,
      dependencies: R.desc.dependencies || [], flags: R.desc.flags || {}, diagnostics: R.desc.diagnostics || [], runnable: R.desc.runnable || { ok: true }, startedAt: R.startedAt,
    }));
  }

  // ensure: names to start in order (others stay stopped); null starts every runnable resource.
  function startAll(ensure = null) {
    const names = ensure ? ensure.filter((n) => { if (!res.has(n)) { log(`resources: ensure ${n}: no such resource`); return false; } return true; }) : [...res.keys()];
    const out = { started: [], failed: [] };
    for (const n of names) (start(n) ? out.started : out.failed).push(n);
    for (const c of Object.values(cores)) c.allStarted?.();
    return out;
  }
  function stopAll() { for (const n of [...res.keys()].reverse()) { try { stop(n); } catch { /* keep going */ } } }

  // A native resource's `cso` object.
  function nativeGlobals(rc) {
    const on = (event, fn) => { const g = rc.guard(fn); server.events.on(event, g); rc.track(() => server.events.off(event, g)); };
    const world = {
      create(spec) { const e = server.world.create(spec); rc.ownEntity(e.id); return e; },
      update: (id, patch) => server.world.update(id, patch), get: (id) => server.world.get(id), all: (f) => server.world.all(f),
      remove(id) { rc.disownEntity(id); return server.world.remove(id); },
    };
    const cso = Object.freeze({
      resource: Object.freeze({ name: rc.name, dir: rc.dir, config: rc.desc.config || {} }), version,
      on, onPlayerJoin: (fn) => on('playerJoin', fn), onPlayerLeave: (fn) => on('playerLeave', fn),
      onNet(name, fn) { rc.track(server.onNetEvent(name, rc.guard(fn))); },
      emitNet: (target, name, ...args) => server.emitNet(target, name, ...args),
      command(name, fn, opts = {}) { rc.track(server.onCommand(name, rc.guard(fn), opts)); },
      consoleCommand: (name, fn, help) => rc.addConsoleCommand(name, fn, help),
      http: (fn) => rc.setHttpHandler(rc.guard(fn, { rethrow: true })),
      players: () => server.playerList(2), player: (id) => server.player(Number(id)),
      world, state: Object.freeze({ global: server.globalState, player: (id) => server.stateBags.player(id), entity: (id) => server.stateBags.entity(id) }),
      setBucket: (id, b) => server.setBucket(Number(id), b), say: (text) => server.say(text), kick: (id, reason) => server.kick(Number(id), reason),
      data: (id, key) => server.moderation.playerData(id, key), setData: (id, key, val) => server.moderation.setPlayerData(id, key, val),
      export(name, fn) { rc.exportsTable.set(String(name), fn); },
      exports: exportsRoot,
      log: (...a) => rc.log(a.join(' ')),
    });
    return { cso, exports: {} };
  }

  async function close() {
    stopAll();
    for (const off of contentOff.values()) off();
    clientPackagesOff?.();
    for (const c of Object.values(cores)) c.close?.();
  }

  Object.assign(manager, {
    load, add, start, stop, restart, list, startAll, stopAll, close, exportsOf, exports: exportsRoot,
    has: (n) => res.has(n), get: (n) => res.get(n) || null,
    stateOf: (n) => res.get(n)?.state ?? 'missing',
    names: () => [...res.keys()],
    started: () => [...res.values()].filter((R) => R.state === 'started').map((R) => R.desc.name),
    core,
    // Runs a console command a resource registered; -> true when one did.
    runConsoleCommand(line, out = () => {}) {
      const [cmd, ...args] = String(line).trim().split(/\s+/);
      const c = consoleCommands.get(String(cmd || '').toLowerCase());
      if (!c) return false;
      c.fn(args, String(line).trim(), out);
      return true;
    },
  });
  return manager;
}
