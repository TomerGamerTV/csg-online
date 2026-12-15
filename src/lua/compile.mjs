// Compiles a Lua syntax tree to the source of a JS function, run by index.mjs with new Function.
//
// Every Lua function becomes a JS generator function taking its arguments as an array and returning its results
// as an array. A call is `yield*` into the callee, so a coroutine.yield deep inside travels up to whoever resumed
// the coroutine. Lua locals become JS `let` variables with unique names (name$N), so closures, upvalues and fresh
// per-iteration loop variables come from JS's own scoping. Nothing from the Lua source reaches the output except
// through those generated names and JSON-quoted string constants.
//
// Generated code sees: L (the state's operations), LFn, B (the instruction budget), K (constants), ENV (_ENV of
// the main chunk). Every function counts down B.n at entry and at every loop iteration (B.tick() checks the clock),
// tracks its current line in `ln`, and turns errors into Lua errors with a position on the way out.
//
// goto: a block that holds labels is compiled as a small state machine (a labelled `for (;;)` around a `switch`
// on a state variable); `goto x` sets the state and `continue`s that loop, from anywhere inside the block. Locals
// declared directly in such a block are declared before the loop, so a backward goto keeps them.
import { parse } from './parser.mjs';
import { chunkLabel } from './lexer.mjs';
import { LuaError, LF } from './runtime.mjs';

const ARITH = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'mod', '^': 'pow', '//': 'idiv', '&': 'band', '|': 'bor', '~': 'bxor', '<<': 'shl', '>>': 'shr', '..': 'concat' };
const CMP = new Set(['==', '~=', '<', '>', '<=', '>=']);
const q = (s) => JSON.stringify(s);

export function compileLua(src, chunk = '?') {
  const tree = parse(src, chunk);
  const where = chunkLabel(chunk);
  const consts = [];
  const K = (v) => { consts.push(v); return `K[${consts.length - 1}]`; };
  let uid = 0;
  const fail = (msg, line) => { throw new LuaError(`${where}:${line}: ${msg}`, 0); };

  // ---- scopes ----
  // A block scope: {vars: Map(name -> {js, attrib}), parent, fs, labels: Map|null, sm: {state, label}|null,
  //                 hoist: [] | null, closeList: js name | null, idx (current statement index), locals: [stmt idx]}
  function newScope(parent, fs) { return { vars: new Map(), parent, fs, labels: null, sm: null, hoist: null, closeList: null, idx: 0, stmts: null }; }
  function resolve(scope, name) {
    for (let s = scope; s; s = s.parent) { const v = s.vars.get(name); if (v) return v; }
    return null;
  }
  function declare(scope, name, attrib = null) {
    const js = `${name}$${++uid}`;
    scope.vars.set(name, { js, attrib, name });
    return js;
  }

  // ---- function state ----
  function newFs(parent, node) { return { parent, temps: 0, vararg: node.vararg, loops: [], node }; }
  const temp = (fs) => `t${fs.temps++}`;
  const BUDGET = 'if (--B.n < 0) B.tick();';

  // ---- expressions ----
  function isMulti(e) { return e.k === 'call' || e.k === 'method' || e.k === 'vararg'; }
  function isBool(e) { return (e.k === 'bin' && CMP.has(e.op)) || (e.k === 'un' && e.op === 'not') || e.k === 'true' || e.k === 'false'; }

  function describe(e, sc) {
    if (e.k === 'name') return resolve(sc, e.name) ? q(`local '${e.name}'`) : q(`global '${e.name}'`);
    if (e.k === 'index' && e.key.k === 'str') return q(`field '${e.key.v}'`);
    if (e.k === 'method') return q(`method '${e.name}'`);
    if (e.k === 'str' || e.k === 'num') return q('constant');
    return 'undefined';
  }

  function numLit(v) {
    if (typeof v === 'bigint') return `${v}n`;
    if (v instanceof LF) return K(v);
    if (typeof v === 'number') {
      if (Number.isInteger(v)) return String(v);
      if (v === Infinity) return 'Infinity';
      if (v === -Infinity) return '-Infinity';
      if (v !== v) return 'NaN';
      return String(v);
    }
    return 'undefined';
  }

  function exp1(e, sc) {
    switch (e.k) {
      case 'nil': return 'undefined';
      case 'true': return 'true';
      case 'false': return 'false';
      case 'num': return numLit(e.v);
      case 'str': return q(e.v);
      case 'vararg': return 'V[0]';
      case 'func': return func(e, sc);
      case 'table': return table(e, sc);
      case 'paren': return exp1(e.e, sc);
      case 'name': {
        const v = resolve(sc, e.name);
        if (v) return v.js;
        return `L.index(${envOf(sc, e.line)}, ${q(e.name)}, ${q(`global '${e.name}'`)})`;
      }
      case 'index': return `L.index(${exp1(e.obj, sc)}, ${exp1(e.key, sc)}, ${describe(e.obj, sc)})`;
      case 'call': case 'method': return `(${callArr(e, sc)})[0]`;
      case 'un': return unary(e, sc);
      case 'bin': return binary(e, sc);
      default: return fail(`cannot compile ${e.k}`, e.line);
    }
  }
  function envOf(sc, line) {
    const v = resolve(sc, '_ENV');
    if (!v) fail('no _ENV', line);
    return v.js;
  }

  function unary(e, sc) {
    const fs = sc.fs;
    if (e.op === 'not') {
      if (isBool(e.e)) return `!(${exp1(e.e, sc)})`;
      const t = temp(fs);
      return `((${t} = ${exp1(e.e, sc)}) === undefined || ${t} === false)`;
    }
    if (e.op === '-') {
      if (e.e.k === 'num') {
        const v = e.e.v;
        if (typeof v === 'number' && Number.isInteger(v)) return v === 0 ? '0' : `(${-v})`;
        if (typeof v === 'number') return `(${numLit(-v)})`;
        if (v instanceof LF) return K(new LF(-v.n));
      }
      return `L.unm(${exp1(e.e, sc)})`;
    }
    if (e.op === '#') return `L.len(${exp1(e.e, sc)})`;
    if (e.op === '~') return `L.bnot(${exp1(e.e, sc)})`;
    return fail(`bad unary ${e.op}`, e.line);
  }

  function binary(e, sc) {
    const fs = sc.fs;
    const op = e.op;
    if (op === 'and' || op === 'or') {
      const a = exp1(e.a, sc), b = exp1(e.b, sc);
      if (isBool(e.a)) return op === 'and' ? `(${a} && ${b})` : `(${a} || ${b})`;
      const t = temp(fs);
      return op === 'and'
        ? `((${t} = ${a}) === undefined || ${t} === false ? ${t} : ${b})`
        : `((${t} = ${a}) === undefined || ${t} === false ? ${b} : ${t})`;
    }
    const a = exp1(e.a, sc), b = exp1(e.b, sc);
    switch (op) {
      case '==': return `L.eq(${a}, ${b})`;
      case '~=': return `!L.eq(${a}, ${b})`;
      case '<': return `L.lt(${a}, ${b})`;
      case '<=': return `L.le(${a}, ${b})`;
      case '>': return `L.gt(${a}, ${b})`;
      case '>=': return `L.ge(${a}, ${b})`;
      default: return `L.${ARITH[op]}(${a}, ${b})`;
    }
  }

  // A JS expression for an array holding all the values of an expression list.
  function explist(list, sc) {
    if (!list.length) return 'E';
    if (list.length === 1 && isMulti(list[0])) return multi(list[0], sc);
    const parts = list.map((e, i) => (i === list.length - 1 && isMulti(e) ? `...${multi(e, sc)}` : exp1(e, sc)));
    return `[${parts.join(', ')}]`;
  }
  function multi(e, sc) { return e.k === 'vararg' ? 'V' : callArr(e, sc); }

  function callArr(e, sc) {
    const fs = sc.fs;
    const f = temp(fs), a = temp(fs);
    const lineSet = e.line !== sc.curLine ? `ln = ${e.line}, ` : '';
    let pre, desc;
    if (e.k === 'method') {
      const o = temp(fs);
      pre = `${o} = ${exp1(e.obj, sc)}, ${f} = L.index(${o}, ${q(e.name)}, ${describe(e.obj, sc)}), ${a} = ${explistWithSelf(o, e.args, sc)}`;
      desc = q(`method '${e.name}'`);
    } else {
      pre = `${f} = ${exp1(e.fn, sc)}, ${a} = ${explist(e.args, sc)}`;
      desc = describe(e.fn, sc);
    }
    return `(${lineSet}${pre}, typeof ${f} === 'function' ? ${f}(${a}) : ${f} instanceof LFn ? (yield* ${f}.f(${a})) : (yield* L.callg(${f}, ${a}, ${desc})))`;
  }
  function explistWithSelf(self, list, sc) {
    if (!list.length) return `[${self}]`;
    const parts = list.map((e, i) => (i === list.length - 1 && isMulti(e) ? `...${multi(e, sc)}` : exp1(e, sc)));
    return `[${self}, ${parts.join(', ')}]`;
  }

  function table(e, sc) {
    if (!e.items.length) return 'L.tbl()';
    const pos = [], kv = [];
    e.items.forEach((it, i) => {
      if (it.type === 'pos') pos.push(i === e.items.length - 1 && isMulti(it.value) ? `...${multi(it.value, sc)}` : exp1(it.value, sc));
      else if (it.type === 'named') kv.push(q(it.key), exp1(it.value, sc));
      else kv.push(exp1(it.key, sc), exp1(it.value, sc));
    });
    return kv.length ? `L.tbl([${pos.join(', ')}], [${kv.join(', ')}])` : `L.tbl([${pos.join(', ')}])`;
  }

  function cond(e, sc) {
    if (isBool(e)) return exp1(e, sc);
    if (e.k === 'name' && resolve(sc, e.name)) { const v = resolve(sc, e.name).js; return `(${v} !== undefined && ${v} !== false)`; }
    const t = temp(sc.fs);
    return `((${t} = ${exp1(e, sc)}) !== undefined && ${t} !== false)`;
  }

  // ---- functions ----
  function func(node, sc) {
    const fs = newFs(sc.fs, node);
    const fsc = newScope(sc, fs);
    const params = node.params.map((p) => declare(fsc, p));
    const body = block(node.body, fsc, { fnBody: true });
    const label = node.line ? `${node.name === 'anonymous function' ? `function <${where}:${node.line}>` : node.name}` : 'main chunk';
    const fi = K({ where, name: label });
    const temps = fs.temps ? `let ${Array.from({ length: fs.temps }, (_, i) => `t${i}`).join(', ')};` : '';
    const pre = [
      params.length ? `let ${params.map((p, i) => `${p} = A[${i}]`).join(', ')};` : '',
      node.vararg ? `const V = A.length > ${params.length} ? A.slice(${params.length}) : E;` : '',
    ].join('');
    return `new LFn(function* (A) { let ln = ${node.line || 1}; ${temps} try { ${pre} ${BUDGET}\n${body}\n} catch ($e) { throw L.err($e, ln, ${fi}); } return E; }, ${q(label)}, ${q(where)})`;
  }

  // ---- statements ----
  // opts: {fnBody, tail: JS appended inside the block's scope (repeat's condition), loopScope}
  function block(stmts, sc, opts = {}) {
    const labels = stmts.filter((s) => s.k === 'label');
    const hasClose = stmts.some((s) => s.k === 'local' && s.attribs.includes('close'));
    if (hasClose) sc.closeList = `CL${++uid}`;
    let out;
    if (labels.length) {
      sc.stmts = stmts;
      sc.labels = new Map();
      const state = `S${++uid}`, lbl = `G${++uid}`;
      sc.sm = { state, label: lbl };
      sc.hoist = [];
      // Pre-register the labels with their case numbers and statement positions.
      let n = 0;
      stmts.forEach((s, i) => {
        if (s.k !== 'label') return;
        for (let p = sc; p && p.fs === sc.fs; p = p.parent) if (p.labels?.has(s.name)) fail(`label '${s.name}' already defined on line ${p.labels.get(s.name).line}`, s.line);
        const atEnd = stmts.slice(i + 1).every((x) => x.k === 'label');
        sc.labels.set(s.name, { n: ++n, at: i, line: s.line, atEnd });
      });
      const parts = ['case 0:'];
      stmts.forEach((s, i) => {
        sc.idx = i;
        if (s.k === 'label') { parts.push(`case ${sc.labels.get(s.name).n}:`); return; }
        parts.push(stmt(s, sc));
      });
      if (opts.tail) parts.push(opts.tail(sc));
      const hoisted = sc.hoist.length ? `let ${sc.hoist.join(', ')};` : '';
      out = `${hoisted} let ${state} = 0; ${lbl}: for (;;) { switch (${state}) { ${parts.join('\n')} } break; }`;
    } else {
      const parts = [];
      stmts.forEach((s, i) => { sc.idx = i; parts.push(stmt(s, sc)); });
      if (opts.tail) parts.push(opts.tail(sc));
      out = parts.join('\n');
    }
    if (hasClose) {
      const ce = `CE${++uid}`;
      out = `const ${sc.closeList} = []; let ${ce}; try { ${out} } catch ($c) { ${ce} = $c; throw $c; } finally { L.closeAll(${sc.closeList}, ${ce}); }`;
    }
    return out;
  }

  function sub(stmts, sc, opts) {   // a nested block with its own scope
    const s = newScope(sc, sc.fs);
    return block(stmts, s, opts);
  }

  function localDecl(sc, name, attrib, valueJs) {
    if (sc.hoist) {
      const js = declare(sc, name, attrib);
      sc.hoist.push(js);
      return `${js} = ${valueJs};`;
    }
    return `let ${declare(sc, name, attrib)} = ${valueJs};`;
  }

  function stmt(s, sc) {
    sc.curLine = s.line;
    const fs = sc.fs;
    const ln = `ln = ${s.line};`;
    switch (s.k) {
      case 'local': {
        const n = s.names.length;
        let code;
        const vals = [];
        if (s.exps.length === n) {
          // one expression per name: evaluate all first, then declare (the new names aren't visible yet)
          const tmps = s.exps.map((e) => exp1(e, sc));
          if (n === 1) vals.push(tmps[0]);
          else { const t = temp(fs); code = `${t} = [${tmps.join(', ')}];`; for (let i = 0; i < n; i++) vals.push(`${t}[${i}]`); }
        } else if (!s.exps.length) {
          for (let i = 0; i < n; i++) vals.push('undefined');
        } else {
          const t = temp(fs);
          code = `${t} = ${explist(s.exps, sc)};`;
          for (let i = 0; i < n; i++) vals.push(`${t}[${i}]`);
        }
        let out = ln + (code || '');
        s.names.forEach((nm, i) => {
          out += localDecl(sc, nm, s.attribs[i], vals[i]);
          if (s.attribs[i] === 'close') {
            const v = resolve(sc, nm).js;
            out += `L.tbc(${sc.closeList}, ${v}, ${q(nm)});`;
          }
        });
        return out;
      }
      case 'localfunction': {
        let js;
        if (sc.hoist) { js = declare(sc, s.name); sc.hoist.push(js); return `${ln}${js} = ${func(s.fn, sc)};`; }
        js = declare(sc, s.name);
        return `${ln}let ${js}; ${js} = ${func(s.fn, sc)};`;
      }
      case 'function': {
        const fn = func(s.fn, sc);
        if (s.path.length === 1 && !s.method) return ln + assignTo({ k: 'name', name: s.path[0], line: s.line }, fn, sc);
        let obj = exp1({ k: 'name', name: s.path[0], line: s.line }, sc);
        const keys = s.method ? [...s.path.slice(1), s.method] : s.path.slice(1);
        for (const k of keys.slice(0, -1)) obj = `L.index(${obj}, ${q(k)})`;
        return `${ln}L.setindex(${obj}, ${q(keys.at(-1))}, ${fn});`;
      }
      case 'assign': {
        if (s.targets.length === 1 && s.exps.length === 1) return ln + assignTo(s.targets[0], exp1(s.exps[0], sc), sc);
        // Evaluate the targets' tables and keys, then the values, then assign.
        let out = ln;
        const tgt = s.targets.map((t) => {
          if (t.k === 'name') { checkConst(t, sc); return { t }; }
          const o = temp(fs), k = temp(fs);
          out += `${o} = ${exp1(t.obj, sc)}; ${k} = ${exp1(t.key, sc)};`;
          return { t, o, k };
        });
        const r = temp(fs);
        if (s.exps.length === s.targets.length && !isMulti(s.exps.at(-1))) {
          out += `${r} = [${s.exps.map((e) => exp1(e, sc)).join(', ')}];`;
        } else out += `${r} = ${explist(s.exps, sc)};`;
        tgt.forEach((x, i) => {
          if (x.o) out += `L.setindex(${x.o}, ${x.k}, ${r}[${i}]);`;
          else out += assignTo(x.t, `${r}[${i}]`, sc);
        });
        return out;
      }
      case 'callstat': return `${ln}${callArr(s.call, sc)};`;
      case 'do': return `${ln}{ ${sub(s.body, sc)} }`;
      case 'while': {
        const lbl = `W${++uid}`;
        fs.loops.push(lbl);
        const c = cond(s.cond, sc);
        const body = sub(s.body, sc);
        fs.loops.pop();
        return `${ln}${lbl}: while (${c}) { ${BUDGET} ${body} ln = ${s.line}; }`;
      }
      case 'repeat': {
        // The condition sees the body's locals, so it is compiled inside the body's scope, after its statements.
        const lbl = `W${++uid}`;
        fs.loops.push(lbl);
        const inner = newScope(sc, fs);
        const stmtsJs = block(s.body, inner, { tail: (isc) => `ln = ${s.cond.line}; if (${condTail(s.cond, isc)}) break ${lbl};` });
        fs.loops.pop();
        return `${ln}${lbl}: for (;;) { ${BUDGET} { ${stmtsJs} } }`;
      }
      case 'if': {
        let out = ln;
        s.clauses.forEach((c, i) => { out += `${i ? ' else ' : ''}if (${cond(c.cond, sc)}) { ${sub(c.body, sc)} }`; });
        if (s.orelse) out += ` else { ${sub(s.orelse, sc)} }`;
        return out;
      }
      case 'fornum': return ln + fornum(s, sc);
      case 'forin': return ln + forin(s, sc);
      case 'return': {
        if (!s.exps.length) return `${ln}return E;`;
        if (s.exps.length === 1 && !isMulti(s.exps[0])) return `${ln}return [${exp1(s.exps[0], sc)}];`;
        return `${ln}return ${explist(s.exps, sc)};`;
      }
      case 'break': {
        if (!fs.loops.length) fail(`break outside a loop at line ${s.line}`, s.line);
        return `break ${fs.loops.at(-1)};`;
      }
      case 'goto': return gotoStmt(s, sc);
      default: return fail(`cannot compile ${s.k}`, s.line);
    }
  }
  function condTail(e, sc) { sc.curLine = e.line; return cond(e, sc); }

  function checkConst(t, sc) {
    const v = resolve(sc, t.name);
    if (v && v.attrib) fail(`attempt to assign to const variable '${t.name}'`, t.line);
  }
  function assignTo(t, valueJs, sc) {
    if (t.k === 'name') {
      const v = resolve(sc, t.name);
      if (v) { checkConst(t, sc); return `${v.js} = ${valueJs};`; }
      return `L.setindex(${envOf(sc, t.line)}, ${q(t.name)}, ${valueJs});`;
    }
    return `L.setindex(${exp1(t.obj, sc)}, ${exp1(t.key, sc)}, ${valueJs}, ${describe(t.obj, sc)});`;
  }

  function gotoStmt(s, sc) {
    for (let p = sc; p && p.fs === sc.fs; p = p.parent) {
      const lab = p.labels?.get(s.name);
      if (!lab) continue;
      // A forward jump may not skip a local declaration of that block, unless the label ends the block.
      if (lab.at > p.idx && !lab.atEnd) {
        const skipped = p.stmts.slice(p.idx + 1, lab.at).find((x) => x.k === 'local' || x.k === 'localfunction');
        if (skipped) fail(`<goto ${s.name}> at line ${s.line} jumps into the scope of local '${skipped.name || skipped.names[0]}'`, s.line);
      }
      return `{ ${p.sm.state} = ${lab.n}; continue ${p.sm.label}; }`;
    }
    return fail(`no visible label '${s.name}' for goto`, s.line);
  }

  function fornum(s, sc) {
    const fs = sc.fs;
    const lbl = `W${++uid}`;
    const inner = newScope(sc, fs);
    const intLit = (e) => e && e.k === 'num' && typeof e.v === 'number' && Number.isInteger(e.v);
    const negLit = (e) => e && e.k === 'un' && e.op === '-' && intLit(e.e);
    const stepV = !s.step ? 1 : intLit(s.step) ? s.step.v : negLit(s.step) ? -s.step.e.v : null;
    if ((intLit(s.start) || negLit(s.start)) && stepV !== null && stepV !== 0) {
      const lim = temp(fs), i = `I${++uid}`;
      const startJs = exp1(s.start, sc);
      const limJs = `L.forlim(${exp1(s.stop, sc)}, ${stepV})`;
      const v = declare(inner, s.name);
      fs.loops.push(lbl);
      const body = block(s.body, newScope(inner, fs));
      fs.loops.pop();
      return `${lim} = ${limJs}; ${lbl}: for (let ${i} = ${startJs}; ${i} ${stepV > 0 ? '<=' : '>='} ${lim}; ${i} += ${stepV}) { let ${v} = ${i}; ${BUDGET} ${body} }`;
    }
    const p = `P${++uid}`, i = `I${++uid}`, n = `N${++uid}`;
    const head = `const ${p} = L.forprep(${exp1(s.start, sc)}, ${exp1(s.stop, sc)}, ${s.step ? exp1(s.step, sc) : '1'}); let ${i} = ${p}[0], ${n} = ${p}[1];`;
    const v = declare(inner, s.name);
    fs.loops.push(lbl);
    const body = block(s.body, newScope(inner, fs));
    fs.loops.pop();
    return `{ ${head} ${lbl}: while (${p}[3] ? (${p}[2] > 0 ? ${i} <= ${n} : ${i} >= ${n}) : ${n}-- > 0) { let ${v} = ${p}[3] ? L.mkf(${i}) : ${i}; ${BUDGET} { ${body} } ${i} = ${p}[3] ? ${i} + ${p}[2] : L.add(${i}, ${p}[2]); } }`;
  }

  function forin(s, sc) {
    const fs = sc.fs;
    const lbl = `W${++uid}`;
    const r = `R${++uid}`, f = `F${++uid}`, st = `S${++uid}`, c = `C${++uid}`, res = temp(fs), a = temp(fs);
    const head = `const ${r} = ${explist(s.exps, sc)}; const ${f} = ${r}[0], ${st} = ${r}[1]; let ${c} = ${r}[2];`;
    const inner = newScope(sc, fs);
    const vars = s.names.map((nm) => declare(inner, nm));
    fs.loops.push(lbl);
    const body = block(s.body, newScope(inner, fs));
    fs.loops.pop();
    const call = `${a} = [${st}, ${c}]; ${res} = typeof ${f} === 'function' ? ${f}(${a}) : ${f} instanceof LFn ? (yield* ${f}.f(${a})) : (yield* L.callg(${f}, ${a}, 'for iterator'));`;
    const decl = `let ${vars.map((v, i) => `${v} = ${res}[${i}]`).join(', ')};`;
    return `{ ${head} ${lbl}: for (;;) { ${BUDGET} ${call} ${decl} if (${vars[0]} === undefined) break; ${c} = ${vars[0]}; ln = ${s.line}; { ${body} } } }`;
  }

  // The root: the main chunk is a vararg function with the _ENV upvalue.
  const rootFs = newFs(null, tree);
  const root = newScope(null, rootFs);
  root.vars.set('_ENV', { js: 'ENV', attrib: null, name: '_ENV' });
  const main = func(tree, root);
  return { js: `"use strict"; const E = L.EMPTY; return ${main};`, consts };
}
