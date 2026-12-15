// Lua 5.4 parser: tokens -> syntax tree, following the complete syntax in section 9 of the reference manual.
//
// Expressions: {k: 'nil'|'true'|'false'|'num'|'str'|'vararg'|'func'|'table'|'bin'|'un'|'name'|'index'|'call'|
// 'method'|'paren', line, ...}. Statements: {k: 'local'|'assign'|'callstat'|'do'|'while'|'repeat'|'if'|'fornum'|
// 'forin'|'function'|'localfunction'|'return'|'break'|'goto'|'label', line, ...}.
import { lex, chunkLabel } from './lexer.mjs';
import { LuaError } from './runtime.mjs';

// [left, right] binding power of binary operators (higher binds tighter); right < left means right-associative.
const BINARY = {
  or: [1, 1], and: [2, 2],
  '<': [3, 3], '>': [3, 3], '<=': [3, 3], '>=': [3, 3], '~=': [3, 3], '==': [3, 3],
  '|': [4, 4], '~': [5, 5], '&': [6, 6], '<<': [7, 7], '>>': [7, 7],
  '..': [9, 8], '+': [10, 10], '-': [10, 10],
  '*': [11, 11], '/': [11, 11], '//': [11, 11], '%': [11, 11],
  '^': [14, 13],
};
const UNARY_PRIORITY = 12;

export function parse(src, chunk = '?') {
  const toks = lex(src, chunk);
  const label = chunkLabel(chunk);
  let p = 0;
  let tok = toks[0];
  const next = () => { const t = tok; p++; tok = toks[p] || toks[toks.length - 1]; return t; };
  const near = (t) => (t.t === '<eof>' ? '<eof>' : t.t === '<string>' ? t.v : t.t === '<number>' ? String(typeof t.v === 'object' ? t.v.n : t.v) : t.v);
  const fail = (msg, t = tok) => { throw new LuaError(`${label}:${t.line}: ${msg} near '${near(t)}'`, 0); };
  const check = (t) => { if (tok.t !== t) fail(`'${t}' expected`); };
  const expect = (t) => { check(t); return next(); };
  const match = (what, who, line) => {
    if (tok.t === what) return next();
    if (line === tok.line) fail(`'${what}' expected`);
    fail(`'${what}' expected (to close '${who}' at line ${line})`);
    return null;
  };
  const accept = (t) => { if (tok.t === t) { next(); return true; } return false; };
  const name = () => { check('<name>'); return next().v; };
  const blockEnds = () => ['else', 'elseif', 'end', 'until', '<eof>'].includes(tok.t);

  // Function state: tracks varargs so '...' outside a vararg function is an error.
  let fs = { vararg: true };

  function block() {
    const body = [];
    while (!blockEnds()) {
      if (tok.t === 'return') { body.push(retstat()); break; }
      const s = statement();
      if (s) body.push(s);
    }
    return body;
  }

  function retstat() {
    const line = next().line;
    let exps = [];
    if (!blockEnds() && tok.t !== ';') exps = explist();
    accept(';');
    if (!blockEnds()) fail("'<eof>' expected");
    return { k: 'return', exps, line };
  }

  function statement() {
    const line = tok.line;
    switch (tok.t) {
      case ';': next(); return null;
      case 'if': return ifstat();
      case 'while': {
        next();
        const cond = expr();
        expect('do');
        const body = block();
        match('end', 'while', line);
        return { k: 'while', cond, body, line };
      }
      case 'do': { next(); const body = block(); match('end', 'do', line); return { k: 'do', body, line }; }
      case 'for': return forstat();
      case 'repeat': {
        next();
        const body = block();
        match('until', 'repeat', line);
        const cond = expr();
        return { k: 'repeat', body, cond, line };
      }
      case 'function': {
        next();
        const path = [name()];
        let method = null;
        while (tok.t === '.') { next(); path.push(name()); }
        if (tok.t === ':') { next(); method = name(); }
        const fn = funcbody(line, !!method, method ? `method '${method}'` : `function '${path.join('.')}'`);
        return { k: 'function', path, method, fn, line };
      }
      case 'local': {
        next();
        if (accept('function')) {
          const n = name();
          return { k: 'localfunction', name: n, fn: funcbody(line, false, `local '${n}'`), line };
        }
        const names = [], attribs = [];
        do {
          names.push(name());
          if (accept('<')) {
            const a = name();
            if (a !== 'const' && a !== 'close') fail(`unknown attribute '${a}'`);
            expect('>');
            attribs.push(a);
          } else attribs.push(null);
        } while (accept(','));
        if (attribs.filter((a) => a === 'close').length > 1) fail('multiple to-be-closed variables in local list');
        const exps = accept('=') ? explist() : [];
        return { k: 'local', names, attribs, exps, line };
      }
      case '::': {
        next();
        const n = name();
        expect('::');
        return { k: 'label', name: n, line };
      }
      case 'return': return retstat();
      case 'break': next(); return { k: 'break', line };
      case 'goto': { next(); return { k: 'goto', name: name(), line }; }
      default: return exprstat();
    }
  }

  function ifstat() {
    const line = tok.line;
    const clauses = [];
    next();
    let cond = expr();
    expect('then');
    clauses.push({ cond, body: block() });
    let orelse = null;
    for (;;) {
      if (tok.t === 'elseif') { next(); cond = expr(); expect('then'); clauses.push({ cond, body: block() }); continue; }
      if (tok.t === 'else') { next(); orelse = block(); }
      break;
    }
    match('end', 'if', line);
    return { k: 'if', clauses, orelse, line };
  }

  function forstat() {
    const line = next().line;
    const n1 = name();
    if (tok.t === '=') {
      next();
      const start = expr();
      expect(',');
      const stop = expr();
      const step = accept(',') ? expr() : null;
      expect('do');
      const body = block();
      match('end', 'for', line);
      return { k: 'fornum', name: n1, start, stop, step, body, line };
    }
    const names = [n1];
    while (accept(',')) names.push(name());
    expect('in');
    const exps = explist();
    expect('do');
    const body = block();
    match('end', 'for', line);
    return { k: 'forin', names, exps, body, line };
  }

  function exprstat() {
    const line = tok.line;
    const e = suffixedexp();
    if (tok.t === '=' || tok.t === ',') {
      const targets = [e];
      while (accept(',')) targets.push(suffixedexp());
      expect('=');
      const exps = explist();
      for (const t of targets) if (t.k !== 'name' && t.k !== 'index') fail('syntax error');
      return { k: 'assign', targets, exps, line };
    }
    if (e.k !== 'call' && e.k !== 'method') fail('syntax error');
    return { k: 'callstat', call: e, line };
  }

  function funcbody(line, isMethod, fname) {
    const params = isMethod ? ['self'] : [];
    let vararg = false;
    expect('(');
    if (tok.t !== ')') {
      do {
        if (tok.t === '...') { next(); vararg = true; break; }
        params.push(name());
      } while (accept(','));
    }
    expect(')');
    const saved = fs;
    fs = { vararg };
    const body = block();
    fs = saved;
    const endLine = tok.line;
    match('end', 'function', line);
    return { k: 'func', params, vararg, body, line, endLine, name: fname };
  }

  function explist() {
    const list = [expr()];
    while (accept(',')) list.push(expr());
    return list;
  }

  function primaryexp() {
    const t = tok;
    if (t.t === '<name>') { next(); return { k: 'name', name: t.v, line: t.line }; }
    if (t.t === '(') {
      next();
      const e = expr();
      match(')', '(', t.line);
      return { k: 'paren', e, line: t.line };
    }
    return fail('unexpected symbol');
  }

  function suffixedexp() {
    let e = primaryexp();
    for (;;) {
      const line = tok.line;
      switch (tok.t) {
        case '.': next(); e = { k: 'index', obj: e, key: { k: 'str', v: name(), line }, line }; break;
        case '[': { next(); const key = expr(); expect(']'); e = { k: 'index', obj: e, key, line }; break; }
        case ':': { next(); const n = name(); e = { k: 'method', obj: e, name: n, args: callargs(), line }; break; }
        case '(': case '<string>': case '{': e = { k: 'call', fn: e, args: callargs(), line }; break;
        default: return e;
      }
    }
  }

  function callargs() {
    const t = tok;
    if (t.t === '<string>') { next(); return [{ k: 'str', v: t.v, line: t.line }]; }
    if (t.t === '{') return [tableconstructor()];
    if (t.t === '(') {
      next();
      const args = tok.t === ')' ? [] : explist();
      match(')', '(', t.line);
      return args;
    }
    return fail('function arguments expected');
  }

  function tableconstructor() {
    const line = tok.line;
    expect('{');
    const items = [];
    while (tok.t !== '}') {
      if (tok.t === '<name>' && toks[p + 1].t === '=') {
        const k = next().v;
        next();
        items.push({ type: 'named', key: k, value: expr() });
      } else if (tok.t === '[') {
        next();
        const key = expr();
        expect(']');
        expect('=');
        items.push({ type: 'keyed', key, value: expr() });
      } else items.push({ type: 'pos', value: expr() });
      if (!accept(',') && !accept(';')) break;
    }
    match('}', '{', line);
    return { k: 'table', items, line };
  }

  function simpleexp() {
    const t = tok;
    switch (t.t) {
      case '<number>': next(); return { k: 'num', v: t.v, line: t.line };
      case '<string>': next(); return { k: 'str', v: t.v, line: t.line };
      case 'nil': next(); return { k: 'nil', line: t.line };
      case 'true': next(); return { k: 'true', line: t.line };
      case 'false': next(); return { k: 'false', line: t.line };
      case '...':
        if (!fs.vararg) fail("cannot use '...' outside a vararg function");
        next();
        return { k: 'vararg', line: t.line };
      case '{': return tableconstructor();
      case 'function': next(); return funcbody(t.line, false, 'anonymous function');
      default: return suffixedexp();
    }
  }

  function expr(limit = 0) {
    let left;
    const t = tok;
    if (t.t === 'not' || t.t === '-' || t.t === '#' || t.t === '~') {
      next();
      left = { k: 'un', op: t.t, e: expr(UNARY_PRIORITY), line: t.line };
    } else left = simpleexp();
    for (;;) {
      const op = tok.t;
      const prio = BINARY[op];
      if (!prio || prio[0] <= limit) break;
      const line = next().line;
      const right = expr(prio[1]);
      left = { k: 'bin', op, a: left, b: right, line };
    }
    return left;
  }

  const body = block();
  if (tok.t !== '<eof>') fail("'<eof>' expected");
  return { k: 'func', params: [], vararg: true, body, line: 0, endLine: tok.line, name: 'main chunk' };
}
