// Lua 5.4 lexer, written from the reference manual (section 3.1, "Lexical Conventions").
//
// Source text is handled as a byte string: every JS char code is one byte (0-255), so a UTF-8 file read with the
// 'latin1' encoding keeps its exact bytes, as Lua strings do. Tokens are {t, v, line}: `t` is the keyword or symbol
// itself ('end', '==', ...), or '<name>', '<string>', '<number>', '<eof>'.
import { LuaError, str2num } from './runtime.mjs';

const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);
const SYMBOLS3 = new Set(['...']);
const SYMBOLS2 = new Set(['==', '~=', '<=', '>=', '//', '::', '<<', '>>', '..']);
const SYMBOLS1 = new Set(['+', '-', '*', '/', '%', '^', '#', '&', '~', '|', '<', '>', '=', '(', ')', '{', '}', '[', ']', ';', ':', ',', '.']);
const isDigit = (c) => c >= 48 && c <= 57;
const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isHex = (c) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);

// The display name of a chunk in messages: "@file" -> "file", "=name" -> "name", source text -> [string "..."].
export function chunkLabel(chunk) {
  const c = String(chunk ?? '?');
  if (c[0] === '@' || c[0] === '=') return c.slice(1);
  const first = c.split('\n')[0];
  return `[string "${first.length > 40 || c.includes('\n') ? `${first.slice(0, 37)}...` : first}"]`;
}

export function lex(src, chunk = '?') {
  const s = String(src);
  const label = chunkLabel(chunk);
  const out = [];
  let i = 0, line = 1;
  if (s.startsWith('#')) { while (i < s.length && s[i] !== '\n') i++; }   // a first line starting with # is skipped
  const fail = (msg, near) => { throw new LuaError(`${label}:${line}: ${msg}${near === undefined ? '' : ` near '${near}'`}`, 0); };
  const newline = () => {   // at \n or \r: skip one line break (\n, \r, \n\r or \r\n)
    const c = s[i]; i++;
    if ((s[i] === '\n' || s[i] === '\r') && s[i] !== c) i++;
    line++;
  };
  // At '[': the level of a long bracket ([[, [=[, ...) or -1.
  const longLevel = () => {
    let j = i + 1, lvl = 0;
    while (s[j] === '=') { j++; lvl++; }
    return s[j] === '[' ? lvl : -1;
  };
  const readLong = (lvl, what) => {
    const startLine = line;
    i += lvl + 2;
    if (s[i] === '\r' || s[i] === '\n') newline();
    let buf = '';
    let from = i;
    for (;;) {
      if (i >= s.length) { line = startLine; fail(`unfinished long ${what}`, '<eof>'); }
      const c = s[i];
      if (c === ']') {
        let j = i + 1, l = 0;
        while (s[j] === '=') { j++; l++; }
        if (l === lvl && s[j] === ']') { buf += s.slice(from, i); i = j + 1; return buf; }
        i++;
      } else if (c === '\n' || c === '\r') { buf += `${s.slice(from, i)}\n`; newline(); from = i; } else i++;
    }
  };
  const readString = (q) => {
    i++;
    let buf = '';
    for (;;) {
      if (i >= s.length) fail('unfinished string', '<eof>');
      const c = s[i];
      if (c === q) { i++; return buf; }
      if (c === '\n' || c === '\r') fail('unfinished string', q + buf);
      if (c !== '\\') { buf += c; i++; continue; }
      const e = s[i + 1];
      i += 2;
      switch (e) {
        case 'a': buf += '\x07'; break;
        case 'b': buf += '\b'; break;
        case 'f': buf += '\f'; break;
        case 'n': buf += '\n'; break;
        case 'r': buf += '\r'; break;
        case 't': buf += '\t'; break;
        case 'v': buf += '\v'; break;
        case '\\': buf += '\\'; break;
        case '"': buf += '"'; break;
        case "'": buf += "'"; break;
        case '\n': case '\r': i--; newline(); buf += '\n'; break;
        case 'x': {
          const h = s.slice(i, i + 2);
          if (!/^[0-9a-fA-F]{2}$/.test(h)) fail('hexadecimal digit expected', `\\x${h}`);
          buf += String.fromCharCode(parseInt(h, 16)); i += 2; break;
        }
        case 'z': while (i < s.length && isSpace(s.charCodeAt(i))) { if (s[i] === '\n' || s[i] === '\r') newline(); else i++; } break;
        case 'u': {
          if (s[i] !== '{') fail("missing '{' in \\u{xxxx}", '\\u');
          let j = i + 1, v = 0;
          if (!isHex(s.charCodeAt(j))) fail('hexadecimal digit expected', '\\u{');
          while (isHex(s.charCodeAt(j))) { v = v * 16 + parseInt(s[j], 16); if (v > 0x7fffffff) fail('UTF-8 value too large', '\\u'); j++; }
          if (s[j] !== '}') fail("missing '}' in \\u{xxxx}", '\\u');
          buf += utf8Encode(v); i = j + 1; break;
        }
        default: {
          if (e !== undefined && isDigit(e.charCodeAt(0))) {
            let j = i - 1, v = 0, n = 0;
            while (n < 3 && isDigit(s.charCodeAt(j))) { v = v * 10 + (s.charCodeAt(j) - 48); j++; n++; }
            if (v > 255) fail('decimal escape too large', `\\${v}`);
            buf += String.fromCharCode(v); i = j; break;
          }
          fail('invalid escape sequence', `\\${e ?? ''}`);
        }
      }
    }
  };
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13) { newline(); continue; }
    if (isSpace(c)) { i++; continue; }
    if (c === 45 && s[i + 1] === '-') {   // comment
      i += 2;
      if (s[i] === '[') { const lvl = longLevel(); if (lvl >= 0) { readLong(lvl, 'comment'); continue; } }
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
      continue;
    }
    if (isAlpha(c)) {
      let j = i + 1;
      while (j < s.length && (isAlpha(s.charCodeAt(j)) || isDigit(s.charCodeAt(j)))) j++;
      const w = s.slice(i, j);
      out.push(KEYWORDS.has(w) ? { t: w, v: w, line } : { t: '<name>', v: w, line });
      i = j;
      continue;
    }
    if (isDigit(c) || (c === 46 && isDigit(s.charCodeAt(i + 1)))) {
      let j = i;
      let exp = 'Ee';
      if (s[j] === '0' && (s[j + 1] === 'x' || s[j + 1] === 'X')) { j += 2; exp = 'Pp'; }
      for (;;) {
        const ch = s[j];
        if (ch !== undefined && exp.includes(ch)) { j++; if (s[j] === '+' || s[j] === '-') j++; continue; }
        const cc = s.charCodeAt(j);
        if (isHex(cc) || ch === '.') { j++; continue; }
        break;
      }
      while (j < s.length && (isAlpha(s.charCodeAt(j)) || isDigit(s.charCodeAt(j)))) j++;   // "3abc" is malformed
      const text = s.slice(i, j);
      const v = str2num(text);
      if (v === undefined) fail('malformed number', text);
      out.push({ t: '<number>', v, line });
      i = j;
      continue;
    }
    if (c === 34 || c === 39) { const ln = line; const v = readString(s[i]); out.push({ t: '<string>', v, line: ln }); continue; }
    if (c === 91) {
      const lvl = longLevel();
      if (lvl >= 0) { const ln = line; const v = readLong(lvl, 'string'); out.push({ t: '<string>', v, line: ln }); continue; }
    }
    const three = s.slice(i, i + 3), two = s.slice(i, i + 2);
    if (SYMBOLS3.has(three)) { out.push({ t: three, v: three, line }); i += 3; continue; }
    if (SYMBOLS2.has(two)) { out.push({ t: two, v: two, line }); i += 2; continue; }
    if (SYMBOLS1.has(s[i])) { out.push({ t: s[i], v: s[i], line }); i++; continue; }
    fail('unexpected symbol', s[i]);
  }
  out.push({ t: '<eof>', v: '<eof>', line });
  return out;
}

// A code point (up to 2^31) as UTF-8 bytes, the way Lua's \u{...} and utf8.char write it (up to 6 bytes).
export function utf8Encode(cp) {
  if (cp < 0x80) return String.fromCharCode(cp);
  if (cp < 0x800) return String.fromCharCode(0xc0 | (cp >> 6), 0x80 | (cp & 63));
  if (cp < 0x10000) return String.fromCharCode(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  if (cp < 0x200000) return String.fromCharCode(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  if (cp < 0x4000000) return String.fromCharCode(0xf8 | (cp >> 24), 0x80 | ((cp >> 18) & 63), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  return String.fromCharCode(0xfc | (cp >>> 30), 0x80 | ((cp >> 24) & 63), 0x80 | ((cp >> 18) & 63), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
}
