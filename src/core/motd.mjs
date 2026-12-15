// MOTD colour and style codes (spec/PROTOCOL.md §4): Minecraft-style `&x` / `§x` and FiveM-style `^n`.
// parseMotd gives plain segments for a renderer to turn into text nodes; nothing here ever produces HTML.
//
// A `&`/`§` colour code also clears bold/italic/underline/strike (as players expect from those codes); a FiveM `^n`
// colour only changes the colour. `&r`, `§r` and `^*` reset everything. Unknown sequences stay as literal text.

export const COLORS = Object.freeze({
  0: '#18181b', 1: '#1d4ed8', 2: '#15803d', 3: '#0e7490', 4: '#b91c1c', 5: '#7e22ce', 6: '#d97706', 7: '#cbd5e1',
  8: '#64748b', 9: '#60a5fa', a: '#4ade80', b: '#22d3ee', c: '#f87171', d: '#e879f9', e: '#facc15', f: '#ffffff',
});
// FiveM ^n -> the matching `&` code.
export const FIVEM = Object.freeze({ 0: 'f', 1: '4', 2: '2', 3: '6', 4: '1', 5: '3', 6: '5', 7: '7', 8: 'c', 9: '8' });
const STYLES = { l: 'bold', o: 'italic', n: 'underline', m: 'strike' };
export const CODE_RE = /[&§][0-9a-flmnor]|\^[0-9*]/gi;
export const MOTD_MAX = 300;
export const MOTD_MAX_LINES = 2;

const plainStyle = () => ({ color: null, bold: false, italic: false, underline: false, strike: false });
const sameStyle = (a, b) => a.color === b.color && a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.strike === b.strike;

export function parseMotd(input) {
  const s = String(input ?? '');
  const out = [];
  let style = plainStyle(), text = '';
  const flush = () => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && sameStyle(last, style)) last.text += text;
    else out.push({ text, ...style });
    text = '';
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], code = (s[i + 1] || '').toLowerCase();
    if ((ch === '&' || ch === '§') && /^[0-9a-flmnor]$/.test(code)) {
      flush();
      if (code === 'r') style = plainStyle();
      else if (STYLES[code]) style = { ...style, [STYLES[code]]: true };
      else style = { ...plainStyle(), color: COLORS[code] };
      i++;
      continue;
    }
    if (ch === '^' && /^[0-9*]$/.test(code)) {
      flush();
      style = code === '*' ? plainStyle() : { ...style, color: COLORS[FIVEM[code]] };
      i++;
      continue;
    }
    text += ch;
  }
  flush();
  return out;
}

export const stripMotd = (input) => String(input ?? '').replace(CODE_RE, '');

// {ok:true, plain} or {ok:false, error}: what a host may set as the MOTD.
export function validateMotd(input, { max = MOTD_MAX, maxLines = MOTD_MAX_LINES } = {}) {
  if (typeof input !== 'string') return { ok: false, error: 'MOTD must be text' };
  if (input.length > max) return { ok: false, error: `MOTD is longer than ${max} characters` };
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(input)) return { ok: false, error: 'MOTD has control characters (only line breaks are allowed)' };
  if (input.split('\n').length > maxLines) return { ok: false, error: `MOTD has more than ${maxLines} lines` };
  return { ok: true, plain: stripMotd(input) };
}
