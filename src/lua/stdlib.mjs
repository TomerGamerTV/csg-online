// The Lua 5.4 standard library, written from the reference manual (section 6): basic functions, coroutine,
// string (with patterns and format), table, math, utf8, and os.time/clock/date/difftime. There is no io, no debug
// (except debug.traceback for xpcall handlers), no require/dofile/loadfile, and load() takes text chunks only.
import {
  LuaError, LuaHang, LuaTable, LFn, Coroutine, WaitReq, EMPTY, MAXINT, MININT, sched,
  mkf, mkint, isNum, isInt, tonum, toInteger, str2num, fmtG, fixed, expo, fmtNum, truthy, isCallable,
} from './runtime.mjs';
import { Matcher, hasSpecials } from './pattern.mjs';
import { utf8Encode } from './lexer.mjs';

const isHang = (e) => e instanceof LuaHang || e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
export const errValue = (e) => (e instanceof LuaError ? e.value : String(e?.message ?? e));

export function installStdlib(L) {
  const G = L.G;
  const T = (o) => { const t = new LuaTable(); for (const [k, v] of Object.entries(o)) t.set(k, v); return t; };
  const fn = (name, f) => { Object.defineProperty(f, 'name', { value: name }); return f; };
  const gen = (name, g) => new LFn(g, name);

  // ---- argument checks ----
  const bad = (i, fname, msg) => new LuaError(`bad argument #${i} to '${fname}' (${msg})`);
  const tname = (v) => (v === undefined ? 'no value' : L.typeName(v));
  const expected = (i, fname, what, v) => bad(i, fname, `${what} expected, got ${v === undefined ? 'no value' : L.typeName(v)}`);
  const checkAny = (A, i, f) => { if (A.length < i) throw bad(i, f, 'value expected'); return A[i - 1]; };
  const checkTable = (A, i, f) => { const v = A[i - 1]; if (!(v instanceof LuaTable)) throw expected(i, f, 'table', v); return v; };
  const checkInt = (A, i, f) => {
    const v = A[i - 1];
    const n = toInteger(v);
    if (n === undefined) {
      if (isNum(v) || (typeof v === 'string' && str2num(v) !== undefined)) throw bad(i, f, 'number has no integer representation');
      throw expected(i, f, 'number', v);
    }
    return typeof n === 'bigint' ? n : n;
  };
  const optInt = (A, i, f, d) => (A[i - 1] === undefined ? d : checkInt(A, i, f));
  const checkNum = (A, i, f) => {
    const v = A[i - 1];
    if (isNum(v)) return v;
    if (typeof v === 'string') { const n = str2num(v); if (n !== undefined) return n; }
    throw expected(i, f, 'number', v);
  };
  const checkStr = (A, i, f) => {
    const v = A[i - 1];
    if (typeof v === 'string') return v;
    if (isNum(v)) return fmtNum(v);
    throw expected(i, f, 'string', v);
  };
  const optStr = (A, i, f, d) => (A[i - 1] === undefined ? d : checkStr(A, i, f));
  const smallInt = (n) => (typeof n === 'bigint' ? (n > 0n ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER) : n);
  const checkFunc = (A, i, f) => { const v = A[i - 1]; if (!isCallable(v) && L.metaget(v, '__call') === undefined) throw expected(i, f, 'function', v); return v; };

  // ---- basic ----
  G.set('_G', G);
  G.set('_VERSION', 'Lua 5.4');
  G.set('print', fn('print', (A) => { L.print(A.map((v) => L.tostr(v)).join('\t')); return EMPTY; }));
  G.set('type', fn('type', (A) => { checkAny(A, 1, 'type'); return [L.type(A[0])]; }));
  G.set('tostring', fn('tostring', (A) => { checkAny(A, 1, 'tostring'); return [L.tostr(A[0])]; }));
  G.set('tonumber', fn('tonumber', (A) => {
    if (A[1] === undefined) {
      const v = checkAny(A, 1, 'tonumber');
      if (isNum(v)) return [v];
      if (typeof v === 'string') return [str2num(v)];
      return [undefined];
    }
    const base = checkInt(A, 2, 'tonumber');
    const v = A[0];
    if (typeof v !== 'string') throw expected(1, 'tonumber', 'string', v);
    if (base < 2 || base > 36) throw bad(2, 'tonumber', 'base out of range');
    const s = v.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '').toLowerCase();
    const m = /^(-?)([0-9a-z]+)$/.exec(s);
    if (!m) return [undefined];
    let n = 0n;
    for (const ch of m[2]) {
      const d = parseInt(ch, 36);
      if (d >= base) return [undefined];
      n = n * BigInt(base) + BigInt(d);
    }
    return [mkint(BigInt.asIntN(64, m[1] ? -n : n))];
  }));
  G.set('ipairs', fn('ipairs', (A) => { checkAny(A, 1, 'ipairs'); return [ipairsIter, A[0], 0]; }));
  const ipairsIter = fn('ipairs_iter', (A) => {
    const t = A[0], i = A[1] + 1;
    const v = t instanceof LuaTable && t.mt === null ? t.get(i) : L.index(t, i);
    return v === undefined ? [undefined] : [i, v];
  });
  const next = fn('next', (A) => {
    const t = checkTable(A, 1, 'next');
    const r = t.next(A[1]);
    if (r === undefined) throw new LuaError("invalid key to 'next'");
    return r === null ? [undefined] : r;
  });
  G.set('next', next);
  G.set('pairs', gen('pairs', function* (A) {
    const t = checkAny(A, 1, 'pairs');
    const h = L.metaget(t, '__pairs');
    if (h !== undefined) { const r = yield* L.callg(h, [t]); return [r[0], r[1], r[2]]; }
    if (!(t instanceof LuaTable)) throw expected(1, 'pairs', 'table', t);
    return [next, t, undefined];
  }));
  G.set('rawequal', fn('rawequal', (A) => { checkAny(A, 2, 'rawequal'); const [a, b] = A; return [a === b || (isNum(a) && isNum(b) && L.eq(a, b))]; }));
  G.set('rawget', fn('rawget', (A) => [checkTable(A, 1, 'rawget').get(A[1])]));
  G.set('rawset', fn('rawset', (A) => { const t = checkTable(A, 1, 'rawset'); L.rawset(t, A[1], A[2]); return [t]; }));
  G.set('rawlen', fn('rawlen', (A) => {
    const v = A[0];
    if (v instanceof LuaTable) return [v.length()];
    if (typeof v === 'string') return [v.length];
    throw bad(1, 'rawlen', 'table or string expected');
  }));
  G.set('setmetatable', fn('setmetatable', (A) => {
    const t = checkTable(A, 1, 'setmetatable');
    const mt = A[1];
    if (mt !== undefined && !(mt instanceof LuaTable)) throw expected(2, 'setmetatable', 'nil or table', mt);
    if (t.mt && t.mt.get('__metatable') !== undefined) throw new LuaError('cannot change a protected metatable');
    t.mt = mt ?? null;
    return [t];
  }));
  G.set('getmetatable', fn('getmetatable', (A) => {
    const mt = L.getmt(checkAny(A, 1, 'getmetatable'));
    if (!mt) return [undefined];
    const p = mt.get('__metatable');
    return [p !== undefined ? p : mt];
  }));
  G.set('assert', fn('assert', (A) => {
    if (truthy(A[0])) return A;
    if (A.length === 0) throw bad(1, 'assert', 'value expected');
    if (A.length >= 2) throw new LuaError(A[1], 0);
    throw new LuaError('assertion failed!');
  }));
  G.set('error', fn('error', (A) => {
    const lvl = A[1] === undefined ? 1 : smallInt(checkInt(A, 2, 'error'));
    throw new LuaError(A[0], typeof A[0] === 'string' ? lvl : 0);
  }));
  G.set('pcall', gen('pcall', function* (A) {
    checkAny(A, 1, 'pcall');
    try { return [true, ...(yield* L.callg(A[0], A.slice(1)))]; } catch (e) {
      if (isHang(e)) throw e;
      return [false, errValue(e)];
    }
  }));
  G.set('xpcall', gen('xpcall', function* (A) {
    checkAny(A, 2, 'xpcall');
    const h = A[1];
    try { return [true, ...(yield* L.callg(A[0], A.slice(2)))]; } catch (e) {
      if (isHang(e)) throw e;
      const prev = L.errTrace;
      L.errTrace = e instanceof LuaError ? e.luaTrace : [];
      try { return [false, ...(yield* L.callg(h, [errValue(e)]))]; } catch (e2) {
        if (isHang(e2)) throw e2;
        return [false, errValue(e2)];
      } finally { L.errTrace = prev; }
    }
  }));
  G.set('select', fn('select', (A) => {
    const n = A[0];
    if (n === '#') return [A.length - 1];
    let i = smallInt(checkInt(A, 1, 'select'));
    if (i < 0) i = A.length - 1 + i + 1;
    else if (i === 0) throw bad(1, 'select', 'index out of range');
    if (i < 1) throw bad(1, 'select', 'index out of range');
    return A.slice(i);
  }));
  G.set('load', fn('load', (A) => {
    let chunk = A[0];
    if (isCallable(chunk)) {
      let s = '';
      for (;;) {
        const piece = L.callSync(chunk, EMPTY)[0];
        if (piece === undefined || piece === '') break;
        if (typeof piece !== 'string') return [undefined, 'reader function must return a string'];
        s += piece;
      }
      chunk = s;
    } else if (typeof chunk !== 'string') throw expected(1, 'load', 'string', chunk);
    const name = A[1] === undefined ? chunk : checkStr(A, 2, 'load');
    const mode = optStr(A, 3, 'load', 'bt');
    if (chunk.startsWith('\x1bLua')) return [undefined, 'attempt to load a binary chunk (binary chunks are not supported)'];
    if (!mode.includes('t')) return [undefined, `attempt to load a text chunk (mode is '${mode}')`];
    try { return [L.load(chunk, name, A.length >= 4 ? A[3] : G)]; } catch (e) {
      if (e instanceof LuaError) return [undefined, e.value];
      throw e;
    }
  }));
  G.set('collectgarbage', fn('collectgarbage', (A) => {
    const opt = optStr(A, 1, 'collectgarbage', 'collect');
    if (opt === 'count') { const kb = process.memoryUsage().heapUsed / 1024; return [mkf(kb), 0]; }
    if (opt === 'isrunning') return [true];
    if (['collect', 'step', 'incremental', 'generational', 'stop', 'restart', 'setpause', 'setstepmul'].includes(opt)) return [0];
    throw bad(1, 'collectgarbage', `invalid option '${opt}'`);
  }));

  // ---- coroutine ----
  function* resume(co, args) {
    if (co.status === 'dead') return [false, 'cannot resume dead coroutine'];
    if (co.status !== 'suspended' || co === sched.current) return [false, 'cannot resume non-suspended coroutine'];
    const prev = sched.current;
    if (prev) prev.status = 'normal';
    sched.current = co;
    co.status = 'running';
    try {
      let r;
      if (!co.gen) { co.gen = L.callg(co.fn, args); r = co.gen.next(); } else r = co.gen.next(args);
      for (;;) {
        if (r.done) { co.status = 'dead'; return [true, ...r.value]; }
        if (r.value instanceof WaitReq) {   // the host's Wait from inside a coroutine: pass it up, then carry on
          sched.current = prev;
          if (prev) prev.status = 'running';
          const back = yield r.value;
          if (prev) prev.status = 'normal';
          sched.current = co;
          r = co.gen.next(back);
          continue;
        }
        co.status = 'suspended';
        return [true, ...r.value];
      }
    } catch (e) {
      if (isHang(e)) throw e;
      co.status = 'dead';
      co.error = e;
      return [false, errValue(e)];
    } finally {
      sched.current = prev;
      if (prev) prev.status = 'running';
    }
  }
  L.resume = resume;
  const checkCo = (A, i, f) => { const v = A[i - 1]; if (!(v instanceof Coroutine)) throw expected(i, f, 'coroutine', v); return v; };
  const mainCo = new Coroutine(null);
  mainCo.status = 'running';
  G.set('coroutine', T({
    create: fn('create', (A) => [new Coroutine(checkFunc(A, 1, 'create'))]),
    resume: gen('resume', function* (A) { return yield* resume(checkCo(A, 1, 'resume'), A.slice(1)); }),
    yield: gen('yield', function* (A) {
      if (!sched.current) throw new LuaError('attempt to yield from outside a coroutine');
      return yield A.slice();
    }),
    status: fn('status', (A) => { const co = checkCo(A, 1, 'status'); return [co === sched.current ? 'running' : co.status]; }),
    running: fn('running', () => (sched.current ? [sched.current, false] : [mainCo, true])),
    isyieldable: fn('isyieldable', () => [!!sched.current]),
    wrap: fn('wrap', (A) => {
      const co = new Coroutine(checkFunc(A, 1, 'wrap'));
      return [gen('wrap', function* (B) {
        const r = yield* resume(co, B);
        if (!r[0]) {
          const ev = r[1];
          if (co.error instanceof LuaError && typeof ev === 'string') { const e = new LuaError(ev, 1); e.luaTrace = co.error.luaTrace.slice(); throw e; }
          throw new LuaError(ev, 0);
        }
        return r.slice(1);
      })];
    }),
    close: fn('close', (A) => {
      const co = checkCo(A, 1, 'close');
      if (co.status === 'suspended' || co.status === 'dead') {
        const wasErr = co.error;
        if (co.gen && co.status === 'suspended') { try { co.gen.return(EMPTY); } catch (e) { co.status = 'dead'; return [false, errValue(e)]; } }
        co.status = 'dead';
        return wasErr ? [false, errValue(wasErr)] : [true];
      }
      throw new LuaError(`cannot close a ${co === sched.current ? 'running' : co.status} coroutine`);
    }),
  }));

  // ---- string ----
  const posI = (i, len) => (i > 0 ? i : i === 0 ? 1 : i < -len ? 1 : len + i + 1);
  const posE = (j, len) => (j > len ? len : j >= 0 ? j : j < -len ? 0 : len + j + 1);
  const MAXSTR = 0x7ffffff0;
  const string = T({
    len: fn('len', (A) => [checkStr(A, 1, 'len').length]),
    sub: fn('sub', (A) => {
      const s = checkStr(A, 1, 'sub'), l = s.length;
      const i = posI(smallInt(optInt(A, 2, 'sub', 1)), l), j = posE(smallInt(optInt(A, 3, 'sub', -1)), l);
      return [i <= j ? s.slice(i - 1, j) : ''];
    }),
    upper: fn('upper', (A) => [checkStr(A, 1, 'upper').replace(/[a-z]+/g, (m) => m.toUpperCase())]),
    lower: fn('lower', (A) => [checkStr(A, 1, 'lower').replace(/[A-Z]+/g, (m) => m.toLowerCase())]),
    rep: fn('rep', (A) => {
      const s = checkStr(A, 1, 'rep'), n = smallInt(checkInt(A, 2, 'rep')), sep = optStr(A, 3, 'rep', '');
      if (n <= 0) return [''];
      if ((s.length + sep.length) * n > MAXSTR) throw new LuaError('resulting string too large');
      return [sep ? Array(n).fill(s).join(sep) : s.repeat(n)];
    }),
    reverse: fn('reverse', (A) => [checkStr(A, 1, 'reverse').split('').reverse().join('')]),
    byte: fn('byte', (A) => {
      const s = checkStr(A, 1, 'byte'), l = s.length;
      const i = posI(smallInt(optInt(A, 2, 'byte', 1)), l);
      const j = posE(smallInt(optInt(A, 3, 'byte', i)), l);
      const out = [];
      for (let k = i; k <= j; k++) out.push(s.charCodeAt(k - 1));
      return out;
    }),
    char: fn('char', (A) => {
      let out = '';
      for (let i = 1; i <= A.length; i++) {
        const c = checkInt(A, i, 'char');
        if (typeof c !== 'number' || c < 0 || c > 255) throw bad(i, 'char', 'value out of range');
        out += String.fromCharCode(c);
      }
      return [out];
    }),
    format: fn('format', (A) => [format(A)]),
    find: fn('find', (A) => find(A, true)),
    match: fn('match', (A) => find(A, false)),
    gmatch: fn('gmatch', (A) => {
      const s = checkStr(A, 1, 'gmatch'), p = checkStr(A, 2, 'gmatch');
      let pos = posI(smallInt(optInt(A, 3, 'gmatch', 1)), s.length) - 1;
      if (pos > s.length) pos = s.length + 1;
      let last = -1;
      const m = new Matcher(s, p);
      return [fn('gmatch_iter', () => {
        for (; pos <= s.length; pos++) {
          m.reset();
          const e = m.match(pos, 0);
          if (e !== -1 && e !== last) {
            const start = pos;
            pos = last = e;
            return m.captures(start, e);
          }
        }
        return [undefined];
      })];
    }),
    gsub: fn('gsub', (A) => {
      const src = checkStr(A, 1, 'gsub');
      let p = checkStr(A, 2, 'gsub');
      const repl = A[2];
      const tr = L.type(repl);
      if (!['number', 'string', 'table', 'function'].includes(tr)) throw expected(3, 'gsub', 'string/function/table', repl);
      const maxN = A[3] === undefined ? Infinity : smallInt(checkInt(A, 4, 'gsub'));
      const anchor = p[0] === '^';
      if (anchor) p = p.slice(1);
      const m = new Matcher(src, p);
      let s = 0, n = 0, last = -1;
      const out = [];
      const replStr = tr === 'number' ? fmtNum(repl) : repl;
      while (n < maxN) {
        m.reset();
        const e = m.match(s, 0);
        if (e !== -1 && e !== last) {
          n++;
          out.push(replace(m, s, e, replStr, tr));
          s = last = e;
        } else if (s < src.length) out.push(src[s++]);
        else break;
        if (anchor) break;
      }
      if (s < src.length) out.push(src.slice(s));
      return [out.join(''), n];
    }),
  });
  function replace(m, s, e, repl, tr) {
    const whole = m.src.slice(s, e);
    let v;
    if (tr === 'string' || tr === 'number') {
      let out = '';
      for (let i = 0; i < repl.length; i++) {
        const c = repl[i];
        if (c !== '%') { out += c; continue; }
        const d = repl[++i];
        if (d === '%') out += '%';
        else if (d >= '0' && d <= '9') {
          const cv = d === '0' ? whole : m.capture(d.charCodeAt(0) - 49, s, e);
          out += typeof cv === 'number' ? String(cv) : cv;
        } else throw new LuaError("invalid use of '%' in replacement string");
      }
      return out;
    }
    const first = m.captures(s, e)[0];
    if (tr === 'table') v = L.index(repl, first);
    else v = L.callSync(repl, m.captures(s, e))[0];
    if (v === undefined || v === false) return whole;
    if (typeof v === 'string') return v;
    if (isNum(v)) return fmtNum(v);
    throw new LuaError(`invalid replacement value (a ${L.typeName(v)})`);
  }
  function find(A, isFind) {
    const fname = isFind ? 'find' : 'match';
    const s = checkStr(A, 1, fname), p = checkStr(A, 2, fname);
    const init = posI(smallInt(optInt(A, 3, fname, 1)), s.length);
    if (init > s.length + 1) return [undefined];
    if (isFind && (truthy(A[3]) || !hasSpecials(p))) {
      const i = s.indexOf(p, init - 1);
      return i < 0 ? [undefined] : [i + 1, i + p.length];
    }
    const anchor = p[0] === '^';
    const m = new Matcher(s, anchor ? p.slice(1) : p);
    let start = init - 1;
    do {
      m.reset();
      const e = m.match(start, 0);
      if (e !== -1) return isFind ? [start + 1, e, ...m.captures(start, e, false)] : m.captures(start, e);
    } while (start++ < s.length && !anchor);
    return [undefined];
  }
  function format(A) {
    const f = checkStr(A, 1, 'format');
    let argi = 1, out = '';
    const re = /%([-+ #0]*)(\d*)(?:\.(\d*))?([a-zA-Z%])?/y;
    for (let i = 0; i < f.length;) {
      const c = f[i];
      if (c !== '%') { const j = f.indexOf('%', i); const end = j < 0 ? f.length : j; out += f.slice(i, end); i = end; continue; }
      re.lastIndex = i;
      const m = re.exec(f);
      const [all, flags, width, prec, conv] = m;
      i += all.length;
      if (conv === '%') { if (all !== '%%') throw new LuaError(`invalid conversion '${all}' to 'format'`); out += '%'; continue; }
      if (!conv || width.length > 2 || (prec && prec.length > 2)) throw new LuaError(`invalid conversion '${all}' to 'format'`);
      argi++;
      const w = Number(width || 0), p = prec === undefined ? undefined : Number(prec || 0);
      const left = flags.includes('-'), zero = flags.includes('0') && !left, plus = flags.includes('+'), space = flags.includes(' '), alt = flags.includes('#');
      const padNum = (body, neg, prefix = '') => {
        const sign = neg ? '-' : plus ? '+' : space ? ' ' : '';
        let s = sign + prefix + body;
        if (s.length < w) {
          if (left) s = s.padEnd(w);
          else if (zero && p === undefined) s = sign + prefix + body.padStart(w - sign.length - prefix.length, '0');
          else if (zero && 'eEfFgGaA'.includes(conv)) s = sign + prefix + body.padStart(w - sign.length - prefix.length, '0');
          else s = s.padStart(w);
        }
        return s;
      };
      switch (conv) {
        case 'd': case 'i': {
          let n = checkInt(A, argi, 'format');
          const neg = n < 0;
          let digits = (neg ? (typeof n === 'bigint' ? -n : -n) : n).toString();
          if (p !== undefined) digits = p === 0 && n === 0 ? '' : digits.padStart(p, '0');
          out += padNum(digits, neg);
          n = 0;
          break;
        }
        case 'u': throw new LuaError(`invalid conversion '${all}' to 'format'`);
        case 'c': out += padStr(String.fromCharCode(Number(checkInt(A, argi, 'format')) & 255), w, left); break;
        case 'x': case 'X': case 'o': {
          const n = BigInt.asUintN(64, BigInt(checkInt(A, argi, 'format')));
          let digits = n.toString(conv === 'o' ? 8 : 16);
          if (conv === 'X') digits = digits.toUpperCase();
          if (p !== undefined) digits = p === 0 && n === 0n ? '' : digits.padStart(p, '0');
          const prefix = alt && n !== 0n ? (conv === 'o' ? (digits.startsWith('0') ? '' : '0') : conv === 'x' ? '0x' : '0X') : '';
          out += padNum(digits, false, prefix).replace(/^[+ ]/, '');
          break;
        }
        case 'e': case 'E': case 'f': case 'F': case 'g': case 'G': case 'a': case 'A': {
          const x = tonum(checkNum(A, argi, 'format'));
          const neg = x < 0 || Object.is(x, -0);
          const ax = Math.abs(x);
          let body;
          if (!Number.isFinite(x)) body = x !== x ? 'nan' : 'inf';
          else if (conv === 'f' || conv === 'F') body = fixed(ax, p ?? 6);
          else if (conv === 'e' || conv === 'E') body = expo(ax, p ?? 6);
          else if (conv === 'a' || conv === 'A') body = hexFloat(ax, p);
          else body = fmtG(ax, p ?? 6, alt);
          if (alt && (conv === 'f' || conv === 'F' || conv === 'e' || conv === 'E') && !body.includes('.') && Number.isFinite(x)) body = body.replace(/^(\d+)/, '$1.');
          if ('EFGA'.includes(conv)) body = body.toUpperCase();
          if (!Number.isFinite(x)) { out += padStr((neg ? '-' : plus ? '+' : space ? ' ' : '') + body, w, left); break; }
          out += padNum(body, neg);
          break;
        }
        case 's': {
          let s = L.tostr(checkAny(A, argi, 'format'));
          if (p !== undefined) s = s.slice(0, p);
          out += padStr(s, w, left);
          break;
        }
        case 'q': {
          if (width || prec !== undefined || flags) throw new LuaError("specifier '%q' cannot have modifiers");
          out += quote(checkAny(A, argi, 'format'));
          break;
        }
        default: throw new LuaError(`invalid conversion '${all}' to 'format'`);
      }
    }
    return out;
  }
  const padStr = (s, w, left) => (s.length >= w ? s : left ? s.padEnd(w) : s.padStart(w));
  function quote(v) {
    if (typeof v === 'string') {
      let out = '"';
      for (let i = 0; i < v.length; i++) {
        const c = v.charCodeAt(i);
        if (c === 34) out += '\\"';
        else if (c === 92) out += '\\\\';
        else if (c === 10) out += '\\\n';
        else if (c === 13) out += '\\r';
        else if (c === 0) out += isDigitAt(v, i + 1) ? '\\000' : '\\0';
        else if (c < 32 || c === 127) out += isDigitAt(v, i + 1) ? `\\${String(c).padStart(3, '0')}` : `\\${c}`;
        else out += v[i];
      }
      return `${out}"`;
    }
    if (isInt(v)) return v === MININT || (typeof v === 'bigint' && v === MININT) ? '0x8000000000000000' : String(v);
    if (isNum(v)) {
      const x = tonum(v);
      if (x === Infinity) return '1e9999';
      if (x === -Infinity) return '-1e9999';
      if (x !== x) return '(0/0)';
      if (Number.isInteger(x)) return `${x < 0 || Object.is(x, -0) ? '-' : ''}${hexFloat(Math.abs(x))}`;
      return `${x < 0 ? '-' : ''}${hexFloat(Math.abs(x))}`;
    }
    if (v === undefined || v === true || v === false) return L.tostr(v);
    throw new LuaError("bad argument to 'format' (value has no literal form)");
  }
  const isDigitAt = (s, i) => i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57;
  L.strmt = T({ __index: string });
  G.set('string', string);

  // ---- table ----
  const lenOf = (t) => L.len(t);
  const geti = (t, i) => (t instanceof LuaTable && t.mt === null ? t.get(i) : L.index(t, i));
  const seti = (t, i, v) => (t instanceof LuaTable && t.mt === null ? L.rawset(t, i, v) : L.setindex(t, i, v));
  const checkTab = (A, i, f) => {
    const v = A[i - 1];
    if (v instanceof LuaTable) return v;
    const mt = L.getmt(v);
    if (mt && (mt.get('__index') !== undefined || mt.get('__newindex') !== undefined || mt.get('__len') !== undefined)) return v;
    throw expected(i, f, 'table', v);
  };
  G.set('table', T({
    insert: fn('insert', (A) => {
      const t = checkTab(A, 1, 'insert');
      const n = smallInt(toInteger(lenOf(t)) ?? 0);
      if (A.length === 2) { seti(t, n + 1, A[1]); return EMPTY; }
      if (A.length !== 3) throw new LuaError("wrong number of arguments to 'insert'");
      const pos = smallInt(checkInt(A, 2, 'insert'));
      if (pos < 1 || pos > n + 1) throw bad(2, 'insert', 'position out of bounds');
      const v = A[2];
      if (t instanceof LuaTable && t.mt === null && t.a.length === n && v !== undefined) { t.a.splice(pos - 1, 0, v); if (t.h?.size) t.migrate(); return EMPTY; }
      for (let i = n; i >= pos; i--) seti(t, i + 1, geti(t, i));
      seti(t, pos, v);
      return EMPTY;
    }),
    remove: fn('remove', (A) => {
      const t = checkTab(A, 1, 'remove');
      const n = smallInt(toInteger(lenOf(t)) ?? 0);
      let pos = A.length >= 2 ? smallInt(checkInt(A, 2, 'remove')) : n;
      if (A.length >= 2 && pos !== n && (pos < 1 || pos > n + 1)) throw bad(2, 'remove', 'position out of bounds');
      if (n === 0 && A.length < 2) return [geti(t, pos)];
      if (t instanceof LuaTable && t.mt === null && t.a.length === n && pos >= 1 && pos <= n) {
        const v = t.a.splice(pos - 1, 1)[0];
        t.trim();
        return [v];
      }
      const v = geti(t, pos);
      for (; pos < n; pos++) seti(t, pos, geti(t, pos + 1));
      if (pos <= n || A.length < 2) seti(t, pos, undefined);
      return [v];
    }),
    concat: fn('concat', (A) => {
      const t = checkTab(A, 1, 'concat');
      const sep = optStr(A, 2, 'concat', '');
      const i = smallInt(optInt(A, 3, 'concat', 1)), j = A[3] === undefined ? smallInt(toInteger(lenOf(t)) ?? 0) : smallInt(checkInt(A, 4, 'concat'));
      const parts = [];
      for (let k = i; k <= j; k++) {
        const v = geti(t, k);
        if (typeof v === 'string') parts.push(v);
        else if (isNum(v)) parts.push(fmtNum(v));
        else throw new LuaError(`invalid value (at index ${k}) in table for 'concat'`);
      }
      return [parts.join(sep)];
    }),
    unpack: fn('unpack', (A) => {
      const t = A[0];
      const i = smallInt(optInt(A, 2, 'unpack', 1)), j = A[2] === undefined ? smallInt(toInteger(lenOf(t)) ?? 0) : smallInt(checkInt(A, 3, 'unpack'));
      if (i > j) return EMPTY;
      if (j - i >= 1e6) throw new LuaError('too many results to unpack');
      if (t instanceof LuaTable && t.mt === null && i === 1 && j === t.a.length) return t.a.slice();
      const out = new Array(j - i + 1);
      for (let k = i; k <= j; k++) out[k - i] = geti(t, k);
      return out;
    }),
    pack: fn('pack', (A) => { const t = L.tbl(A.slice()); t.set('n', A.length); return [t]; }),
    sort: fn('sort', (A) => {
      const t = checkTab(A, 1, 'sort');
      const n = smallInt(toInteger(lenOf(t)) ?? 0);
      const cmp = A[1];
      if (cmp !== undefined && !isCallable(cmp)) throw expected(2, 'sort', 'function', cmp);
      const arr = new Array(n);
      for (let k = 1; k <= n; k++) arr[k - 1] = geti(t, k);
      const less = cmp === undefined ? (a, b) => L.lt(a, b) : (a, b) => truthy(L.callSync(cmp, [a, b])[0]);
      arr.sort((a, b) => (less(a, b) ? -1 : less(b, a) ? 1 : 0));
      for (let k = 1; k <= n; k++) seti(t, k, arr[k - 1]);
      return EMPTY;
    }),
    move: fn('move', (A) => {
      const a1 = checkTab(A, 1, 'move');
      const f = smallInt(checkInt(A, 2, 'move')), e = smallInt(checkInt(A, 3, 'move')), t = smallInt(checkInt(A, 4, 'move'));
      const a2 = A[4] === undefined ? a1 : checkTab(A, 5, 'move');
      if (e >= f) {
        if (t > e || t <= f || a1 !== a2) for (let i = 0; i <= e - f; i++) seti(a2, t + i, geti(a1, f + i));
        else for (let i = e - f; i >= 0; i--) seti(a2, t + i, geti(a1, f + i));
      }
      return [a2];
    }),
  }));

  // ---- math ----
  let seed = [0x9e3779b9 | 0, 0x243f6a88 | 0, 0xb7e15162 | 0, 0x7f4a7c15 | 0];
  const rnd = () => {   // xoshiro128**: a 32-bit generator, two calls per 53-bit float
    const s = seed;
    const r = Math.imul(rotl(Math.imul(s[1], 5), 7), 9) >>> 0;
    const t = s[1] << 9;
    s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t; s[3] = rotl(s[3], 11);
    return r;
  };
  const rotl = (x, k) => (x << k) | (x >>> (32 - k));
  const rand01 = () => ((rnd() >>> 5) * 67108864 + (rnd() >>> 6)) / 9007199254740992;
  const reseed = (a, b) => {
    seed = [a | 0, (a / 4294967296) | 0, b | 0, 0xff];
    for (let i = 0; i < 16; i++) rnd();
  };
  reseed(Date.now(), process.pid);
  const flt = (A, i, f) => tonum(checkNum(A, i, f));
  const toIntOrFloat = (x) => (Number.isSafeInteger(x) ? x + 0 : x >= -9223372036854775808 && x < 9223372036854775808 && Number.isInteger(x) ? mkint(BigInt(x)) : mkf(x));
  G.set('math', T({
    pi: Math.PI, huge: Infinity, maxinteger: MAXINT, mininteger: MININT,
    abs: fn('abs', (A) => { const v = checkNum(A, 1, 'abs'); if (isInt(v)) return [typeof v === 'bigint' ? mkint(BigInt.asIntN(64, v < 0n ? -v : v)) : Math.abs(v)]; return [mkf(Math.abs(tonum(v)))]; }),
    ceil: fn('ceil', (A) => { const v = checkNum(A, 1, 'ceil'); return [isInt(v) ? v : toIntOrFloat(Math.ceil(tonum(v)))]; }),
    floor: fn('floor', (A) => { const v = checkNum(A, 1, 'floor'); return [isInt(v) ? v : toIntOrFloat(Math.floor(tonum(v)))]; }),
    sqrt: fn('sqrt', (A) => [mkf(Math.sqrt(flt(A, 1, 'sqrt')))]),
    exp: fn('exp', (A) => [mkf(Math.exp(flt(A, 1, 'exp')))]),
    log: fn('log', (A) => {
      const x = flt(A, 1, 'log');
      if (A[1] === undefined) return [mkf(Math.log(x))];
      const b = flt(A, 2, 'log');
      return [mkf(b === 2 ? Math.log2(x) : b === 10 ? Math.log10(x) : Math.log(x) / Math.log(b))];
    }),
    sin: fn('sin', (A) => [mkf(Math.sin(flt(A, 1, 'sin')))]),
    cos: fn('cos', (A) => [mkf(Math.cos(flt(A, 1, 'cos')))]),
    tan: fn('tan', (A) => [mkf(Math.tan(flt(A, 1, 'tan')))]),
    asin: fn('asin', (A) => [mkf(Math.asin(flt(A, 1, 'asin')))]),
    acos: fn('acos', (A) => [mkf(Math.acos(flt(A, 1, 'acos')))]),
    atan: fn('atan', (A) => [mkf(Math.atan2(flt(A, 1, 'atan'), A[1] === undefined ? 1 : flt(A, 2, 'atan')))]),
    fmod: fn('fmod', (A) => {
      const a = checkNum(A, 1, 'fmod'), b = checkNum(A, 2, 'fmod');
      if (isInt(a) && isInt(b)) {
        if (b === 0 || b === 0n) throw bad(2, 'fmod', 'zero');
        if (typeof a === 'number' && typeof b === 'number') return [(a % b) + 0];
        return [mkint(BigInt(a) % BigInt(b))];
      }
      return [mkf(tonum(a) % tonum(b))];
    }),
    modf: fn('modf', (A) => {
      const x = flt(A, 1, 'modf');
      const ip = x >= 0 ? Math.floor(x) : Math.ceil(x);
      const fp = Number.isFinite(x) ? x - ip : 0;
      return [mkf(ip), mkf(fp)];
    }),
    tointeger: fn('tointeger', (A) => { const v = A[0]; return [isNum(v) ? toInteger(v) : undefined]; }),
    type: fn('type', (A) => { const v = checkAny(A, 1, 'type'); return [isInt(v) ? 'integer' : isNum(v) ? 'float' : undefined]; }),
    ult: fn('ult', (A) => [BigInt.asUintN(64, BigInt(checkInt(A, 1, 'ult'))) < BigInt.asUintN(64, BigInt(checkInt(A, 2, 'ult')))]),
    max: fn('max', (A) => { let m = checkNum(A, 1, 'max'); for (let i = 2; i <= A.length; i++) { const v = checkNum(A, i, 'max'); if (L.lt(m, v)) m = v; } return [m]; }),
    min: fn('min', (A) => { let m = checkNum(A, 1, 'min'); for (let i = 2; i <= A.length; i++) { const v = checkNum(A, i, 'min'); if (L.lt(v, m)) m = v; } return [m]; }),
    random: fn('random', (A) => {
      if (A.length === 0) return [mkf(rand01())];
      let lo = 1, hi;
      if (A.length === 1) hi = smallInt(checkInt(A, 1, 'random'));
      else { lo = smallInt(checkInt(A, 1, 'random')); hi = smallInt(checkInt(A, 2, 'random')); }
      if (A.length === 1 && hi === 0) return [mkint(BigInt.asIntN(64, (BigInt(rnd()) << 32n) | BigInt(rnd())))];
      if (lo > hi) throw bad(A.length === 1 ? 1 : 2, 'random', 'interval is empty');
      return [lo + Math.floor(rand01() * (hi - lo + 1))];
    }),
    randomseed: fn('randomseed', (A) => {
      const a = A.length ? tonum(checkNum(A, 1, 'randomseed')) : Date.now();
      const b = A.length > 1 ? tonum(checkNum(A, 2, 'randomseed')) : 0;
      reseed(a, b);
      return [mkint(BigInt(Math.trunc(a))), mkint(BigInt(Math.trunc(b)))];
    }),
  }));

  // ---- utf8 ----
  const decode = (s, i, strict) => {   // -> [codepoint, length] or null
    const c = s.charCodeAt(i);
    if (c < 0x80) return [c, 1];
    if (c < 0xc0) return null;
    const n = c >= 0xfc ? 6 : c >= 0xf8 ? 5 : c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : 2;
    let cp = c & (0x7f >> n);
    for (let k = 1; k < n; k++) {
      const cc = s.charCodeAt(i + k);
      if (!(cc >= 0x80 && cc < 0xc0)) return null;
      cp = cp * 64 + (cc & 0x3f);
    }
    const min = [0, 0, 0x80, 0x800, 0x10000, 0x200000, 0x4000000][n];
    if (cp < min) return null;   // overlong
    if (strict && (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))) return null;
    return [cp, n];
  };
  G.set('utf8', T({
    charpattern: '[\x00-\x7F\xC2-\xFD][\x80-\xBF]*',
    char: fn('char', (A) => {
      let out = '';
      for (let i = 1; i <= A.length; i++) {
        const c = checkInt(A, i, 'char');
        if (typeof c !== 'number' || c < 0 || c > 0x7fffffff) throw bad(i, 'char', 'value out of range');
        out += utf8Encode(c);
      }
      return [out];
    }),
    codepoint: fn('codepoint', (A) => {
      const s = checkStr(A, 1, 'codepoint');
      const i = posI(smallInt(optInt(A, 2, 'codepoint', 1)), s.length), j = posE(smallInt(optInt(A, 3, 'codepoint', i)), s.length);
      const lax = truthy(A[3]);
      if (i < 1) throw bad(2, 'codepoint', 'out of bounds');
      if (j > s.length) throw bad(3, 'codepoint', 'out of bounds');
      const out = [];
      for (let k = i - 1; k < j;) {
        const d = decode(s, k, !lax);
        if (!d) throw new LuaError('invalid UTF-8 code');
        out.push(d[0]); k += d[1];
      }
      return out;
    }),
    len: fn('len', (A) => {
      const s = checkStr(A, 1, 'len');
      let i = posI(smallInt(optInt(A, 2, 'len', 1)), s.length);
      const j = posE(smallInt(optInt(A, 3, 'len', -1)), s.length);
      const lax = truthy(A[3]);
      let n = 0;
      for (i -= 1; i < j;) {
        const d = decode(s, i, !lax);
        if (!d) return [undefined, i + 1];
        i += d[1]; n++;
      }
      return [n];
    }),
    offset: fn('offset', (A) => {
      const s = checkStr(A, 1, 'offset');
      const n = smallInt(checkInt(A, 2, 'offset'));
      const cont = (k) => { const c = s.charCodeAt(k); return c >= 0x80 && c < 0xc0; };
      let i = A[2] === undefined ? (n >= 0 ? 1 : s.length + 1) : posI(smallInt(checkInt(A, 3, 'offset')), s.length);
      if (i < 1 || i > s.length + 1) throw bad(3, 'offset', 'position out of bounds');
      let p = i - 1;
      if (n === 0) { while (p > 0 && cont(p)) p--; return [p + 1]; }
      if (cont(p)) throw new LuaError('initial position is a continuation byte');
      let k = n;
      if (k < 0) {
        while (k < 0 && p > 0) { do { p--; } while (p > 0 && cont(p)); k++; }
      } else {
        k--;
        while (k > 0 && p < s.length) { do { p++; } while (cont(p)); k--; }
      }
      return k === 0 ? [p + 1] : [undefined];
    }),
    codes: fn('codes', (A) => {
      const s = checkStr(A, 1, 'codes');
      const lax = truthy(A[1]);
      return [fn('codes_iter', (B) => {
        let i = B[1];
        if (i > 0) { const d = decode(s, i - 1, !lax); i += d ? d[1] : 1; } else i = 1;
        if (i > s.length) return [undefined];
        const d = decode(s, i - 1, !lax);
        if (!d) throw new LuaError('invalid UTF-8 code');
        return [i, d[0]];
      }), s, 0];
    }),
  }));

  // ---- os (time only) ----
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const p2 = (n) => String(n).padStart(2, '0');
  G.set('os', T({
    time: fn('time', (A) => {
      const t = A[0];
      if (t === undefined) return [Math.floor(Date.now() / 1000)];
      if (!(t instanceof LuaTable)) throw expected(1, 'time', 'table', t);
      const field = (k, d) => {
        const v = t.get(k);
        if (v === undefined) { if (d === undefined) throw new LuaError(`field '${k}' missing in date table`); return d; }
        const n = toInteger(v);
        if (n === undefined) throw new LuaError(`field '${k}' is not an integer`);
        return Number(n);
      };
      const d = new Date(field('year'), field('month') - 1, field('day'), field('hour', 12), field('min', 0), field('sec', 0));
      return [Math.floor(d.getTime() / 1000)];
    }),
    clock: fn('clock', () => { const u = process.cpuUsage(); return [mkf((u.user + u.system) / 1e6)]; }),
    difftime: fn('difftime', (A) => [mkf(tonum(checkNum(A, 1, 'difftime')) - (A[1] === undefined ? 0 : tonum(checkNum(A, 2, 'difftime'))))]),
    date: fn('date', (A) => {
      let f = optStr(A, 1, 'date', '%c');
      const secs = A[1] === undefined ? Date.now() / 1000 : tonum(checkNum(A, 2, 'date'));
      const d = new Date(Math.floor(secs) * 1000);
      let utc = false;
      if (f[0] === '!') { utc = true; f = f.slice(1); }
      const g = utc
        ? { Y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), H: d.getUTCHours(), M: d.getUTCMinutes(), S: d.getUTCSeconds(), w: d.getUTCDay() }
        : { Y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), H: d.getHours(), M: d.getMinutes(), S: d.getSeconds(), w: d.getDay() };
      const start = utc ? Date.UTC(g.Y, 0, 1) : new Date(g.Y, 0, 1).getTime();
      const cur = utc ? Date.UTC(g.Y, g.m - 1, g.d) : new Date(g.Y, g.m - 1, g.d).getTime();
      const yday = Math.round((cur - start) / 86400000) + 1;
      if (f.startsWith('*t')) {
        return [T({ year: g.Y, month: g.m, day: g.d, hour: g.H, min: g.M, sec: g.S, wday: g.w + 1, yday, isdst: false })];
      }
      const conv = (c) => {
        switch (c) {
          case 'a': return DAYS[g.w].slice(0, 3);
          case 'A': return DAYS[g.w];
          case 'b': case 'h': return MONTHS[g.m - 1].slice(0, 3);
          case 'B': return MONTHS[g.m - 1];
          case 'c': return `${DAYS[g.w].slice(0, 3)} ${MONTHS[g.m - 1].slice(0, 3)} ${String(g.d).padStart(2)} ${p2(g.H)}:${p2(g.M)}:${p2(g.S)} ${g.Y}`;
          case 'd': return p2(g.d);
          case 'e': return String(g.d).padStart(2);
          case 'D': return `${p2(g.m)}/${p2(g.d)}/${p2(g.Y % 100)}`;
          case 'F': return `${g.Y}-${p2(g.m)}-${p2(g.d)}`;
          case 'H': return p2(g.H);
          case 'I': return p2(g.H % 12 || 12);
          case 'j': return String(yday).padStart(3, '0');
          case 'm': return p2(g.m);
          case 'M': return p2(g.M);
          case 'n': return '\n';
          case 'p': return g.H < 12 ? 'AM' : 'PM';
          case 'r': return `${p2(g.H % 12 || 12)}:${p2(g.M)}:${p2(g.S)} ${g.H < 12 ? 'AM' : 'PM'}`;
          case 'R': return `${p2(g.H)}:${p2(g.M)}`;
          case 'S': return p2(g.S);
          case 's': return String(Math.floor(secs));
          case 't': return '\t';
          case 'T': case 'X': return `${p2(g.H)}:${p2(g.M)}:${p2(g.S)}`;
          case 'u': return String(g.w || 7);
          case 'w': return String(g.w);
          case 'x': return `${p2(g.m)}/${p2(g.d)}/${p2(g.Y % 100)}`;
          case 'y': return p2(g.Y % 100);
          case 'Y': return String(g.Y);
          case 'z': { if (utc) return '+0000'; const o = -d.getTimezoneOffset(); return `${o < 0 ? '-' : '+'}${p2(Math.floor(Math.abs(o) / 60))}${p2(Math.abs(o) % 60)}`; }
          case 'Z': return utc ? 'UTC' : '';
          case '%': return '%';
          default: throw bad(1, 'date', `invalid conversion specifier '%${c}'`);
        }
      };
      return [f.replace(/%(.)/gs, (_, c) => conv(c))];
    }),
  }));

  // debug.traceback only: for xpcall(f, debug.traceback). It shows the Lua frames the error passed through.
  G.set('debug', T({
    traceback: fn('traceback', (A) => {
      const msg = A[0];
      if (msg !== undefined && typeof msg !== 'string' && !isNum(msg)) return [msg];
      const lines = (L.errTrace || []).map((l) => `\n\t${l}`).join('');
      return [`${msg === undefined ? '' : `${L.tostr(msg)}\n`}stack traceback:${lines || '\n\t[C]: in ?'}`];
    }),
  }));
}

// %a: a hexadecimal float, from the bits of the double.
export function hexFloat(x, prec) {
  if (x === 0) return prec ? `0x0.${'0'.repeat(prec)}p+0` : '0x0p+0';
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, x);
  const hi = dv.getUint32(0), lo = dv.getUint32(4);
  let e = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let lead = '1';
  if (e === 0) { lead = '0'; e = -1022; } else e -= 1023;
  let digits = mant.toString(16).padStart(13, '0');
  if (prec === undefined) digits = digits.replace(/0+$/, '');
  else if (prec < 13) {
    const shift = BigInt((13 - prec) * 4);
    const rounded = (mant + (1n << (shift - 1n))) >> shift;
    if (rounded >> BigInt(prec * 4) && prec >= 0) { lead = String(Number(lead) + 1); mant = 0n; digits = '0'.repeat(prec); } else digits = rounded.toString(16).padStart(prec, '0');
    if (prec === 0) digits = '';
  } else digits = digits.padEnd(prec, '0');
  return `0x${lead}${digits ? `.${digits}` : ''}p${e < 0 ? '-' : '+'}${Math.abs(e)}`;
}

