// Lua patterns (reference manual section 6.4.1): character classes, sets, the quantifiers * + - ?, anchors,
// captures (including position captures), %b balance, %f frontier and %1-%9 back-references. Subjects and
// patterns are byte strings. A backtracking matcher; recursion is capped so a hostile pattern fails with
// "pattern too complex" instead of overflowing the stack.
import { LuaError } from './runtime.mjs';

const UNFINISHED = -1, POSITION = -2;
const MAX_DEPTH = 200;
const SPECIALS = /[\^$*+?.()[\]%-]/;

const isalpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isdigit = (c) => c >= 48 && c <= 57;
const islower = (c) => c >= 97 && c <= 122;
const isupper = (c) => c >= 65 && c <= 90;
const isspace = (c) => c === 32 || (c >= 9 && c <= 13);
const iscntrl = (c) => c < 32 || c === 127;
const ispunct = (c) => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
const isxdigit = (c) => isdigit(c) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
const isgraph = (c) => c >= 33 && c <= 126;

export const hasSpecials = (p) => SPECIALS.test(p);

function classMatches(c, cl) {
  let r;
  switch (cl | 0x20) {
    case 97: r = isalpha(c); break;              // a
    case 99: r = iscntrl(c); break;              // c
    case 100: r = isdigit(c); break;             // d
    case 103: r = isgraph(c); break;             // g
    case 108: r = islower(c); break;             // l
    case 112: r = ispunct(c); break;             // p
    case 115: r = isspace(c); break;             // s
    case 117: r = isupper(c); break;             // u
    case 119: r = isalpha(c) || isdigit(c); break; // w
    case 120: r = isxdigit(c); break;            // x
    default: return cl === c;
  }
  return isupper(cl) ? !r : r;
}

export class Matcher {
  constructor(src, pat) {
    this.src = src; this.pat = pat; this.level = 0; this.cap = []; this.depth = MAX_DEPTH;
  }
  err(msg) { return new LuaError(msg, 1); }
  reset() { this.level = 0; this.depth = MAX_DEPTH; }

  classEnd(p) {
    const pat = this.pat;
    const c = pat[p++];
    if (c === '%') {
      if (p >= pat.length) throw this.err("malformed pattern (ends with '%')");
      return p + 1;
    }
    if (c === '[') {
      if (pat[p] === '^') p++;
      do {
        if (p >= pat.length) throw this.err("malformed pattern (missing ']')");
        const cc = pat[p++];
        if (cc === '%' && p < pat.length) p++;
      } while (pat[p] !== ']');
      return p + 1;
    }
    return p;
  }
  // p at '[', ec at its closing ']'
  bracket(c, p, ec) {
    const pat = this.pat;
    let sig = true;
    if (pat[p + 1] === '^') { sig = false; p++; }
    while (++p < ec) {
      if (pat[p] === '%') { p++; if (classMatches(c, pat.charCodeAt(p))) return sig; } else if (pat[p + 1] === '-' && p + 2 < ec) {
        if (pat.charCodeAt(p) <= c && c <= pat.charCodeAt(p + 2)) return sig;
        p += 2;
      } else if (pat.charCodeAt(p) === c) return sig;
    }
    return !sig;
  }
  single(s, p, ep) {
    if (s >= this.src.length) return false;
    const c = this.src.charCodeAt(s);
    switch (this.pat[p]) {
      case '.': return true;
      case '%': return classMatches(c, this.pat.charCodeAt(p + 1));
      case '[': return this.bracket(c, p, ep - 1);
      default: return this.pat.charCodeAt(p) === c;
    }
  }

  // -> end index of the match starting at s, or -1
  match(s, p) {
    if (this.depth-- === 0) throw this.err('pattern too complex');
    try {
      const pat = this.pat, src = this.src;
      for (;;) {
        if (p === pat.length) return s;
        const pc = pat[p];
        if (pc === '(') {
          if (pat[p + 1] === ')') return this.startCapture(s, p + 2, POSITION);
          return this.startCapture(s, p + 1, UNFINISHED);
        }
        if (pc === ')') return this.endCapture(s, p + 1);
        if (pc === '$' && p + 1 === pat.length) return s === src.length ? s : -1;
        if (pc === '%') {
          const nx = pat[p + 1];
          if (nx === 'b') { s = this.balance(s, p + 2); if (s === -1) return -1; p += 4; continue; }
          if (nx === 'f') {
            p += 2;
            if (pat[p] !== '[') throw this.err("missing '[' after '%f' in pattern");
            const ep = this.classEnd(p);
            const prev = s === 0 ? 0 : src.charCodeAt(s - 1);
            const cur = s < src.length ? src.charCodeAt(s) : 0;
            if (!this.bracket(prev, p, ep - 1) && this.bracket(cur, p, ep - 1)) { p = ep; continue; }
            return -1;
          }
          if (nx !== undefined && isdigit(nx.charCodeAt(0))) {
            s = this.backref(s, nx.charCodeAt(0));
            if (s === -1) return -1;
            p += 2;
            continue;
          }
        }
        const ep = this.classEnd(p);
        const q = pat[ep];
        if (!this.single(s, p, ep)) {
          if (q === '*' || q === '?' || q === '-') { p = ep + 1; continue; }
          return -1;
        }
        if (q === '?') {
          const r = this.match(s + 1, ep + 1);
          if (r !== -1) return r;
          p = ep + 1;
          continue;
        }
        if (q === '+') return this.maxExpand(s + 1, p, ep);
        if (q === '*') return this.maxExpand(s, p, ep);
        if (q === '-') return this.minExpand(s, p, ep);
        s++; p = ep;
      }
    } finally { this.depth++; }
  }
  maxExpand(s, p, ep) {
    let i = 0;
    while (this.single(s + i, p, ep)) i++;
    while (i >= 0) {
      const r = this.match(s + i, ep + 1);
      if (r !== -1) return r;
      i--;
    }
    return -1;
  }
  minExpand(s, p, ep) {
    for (;;) {
      const r = this.match(s, ep + 1);
      if (r !== -1) return r;
      if (this.single(s, p, ep)) s++;
      else return -1;
    }
  }
  startCapture(s, p, what) {
    if (this.level >= 32) throw this.err('too many captures');
    this.cap[this.level] = { init: s, len: what };
    this.level++;
    const r = this.match(s, p);
    if (r === -1) this.level--;
    return r;
  }
  endCapture(s, p) {
    let l = -1;
    for (let i = this.level - 1; i >= 0; i--) if (this.cap[i].len === UNFINISHED) { l = i; break; }
    if (l < 0) throw this.err('invalid pattern capture');
    this.cap[l].len = s - this.cap[l].init;
    const r = this.match(s, p);
    if (r === -1) this.cap[l].len = UNFINISHED;
    return r;
  }
  balance(s, p) {
    const pat = this.pat, src = this.src;
    if (p + 1 >= pat.length) throw this.err("malformed pattern (missing arguments to '%b')");
    if (s >= src.length || src[s] !== pat[p]) return -1;
    const open = pat[p], close = pat[p + 1];
    let depth = 1;
    for (let i = s + 1; i < src.length; i++) {
      const c = src[i];
      if (c === close) { if (--depth === 0) return i + 1; } else if (c === open) depth++;
    }
    return -1;
  }
  backref(s, d) {
    const l = d - 49;
    if (l < 0 || l >= this.level || this.cap[l].len === UNFINISHED) throw this.err(`invalid capture index %${l + 1}`);
    const { init, len } = this.cap[l];
    if (s + len <= this.src.length && this.src.substr(init, len) === this.src.substr(s, len)) return s + len;
    return -1;
  }
  // The value of capture i of a match [s, e): a string, or a position (integer).
  capture(i, s, e) {
    if (i >= this.level) {
      if (i === 0) return this.src.slice(s, e);
      throw this.err(`invalid capture index %${i + 1}`);
    }
    const c = this.cap[i];
    if (c.len === UNFINISHED) throw this.err('unfinished capture');
    if (c.len === POSITION) return c.init + 1;
    return this.src.substr(c.init, c.len);
  }
  // All captures (or the whole match when there are none).
  captures(s, e, wholeIfNone = true) {
    const n = this.level === 0 && wholeIfNone ? 1 : this.level;
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this.capture(i, s, e);
    return out;
  }
}
