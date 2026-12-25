// This server's own moderation and player records, kept as JSON files in the data folder:
//   bans.json       {"<sub>": {until: unix s | null (no end), reason, by, name, createdAt}}  (same shape as the v1 ban file)
//   mutes.json      {"<sub>": {until, reason, by, name, createdAt}}
//   warnings.json   {"<sub>": [{id, reason, by, at}]}
//   whitelist.json  {enabled, ids: [sub], names: [lowercase name]}
//   ops.json        {"<sub>": {role: "owner"|"admin"|"mod", name, by, at}}
//   players.json    {"<sub>": {name, firstSeen, lastSeen, playtimeSecs, joins, data: {}}}   (for resources: economy etc.)
//
// players.json holds every player ever seen, one per line. A save turns only the players who changed into text, keeps the
// text of the others, and writes the file in the background; the file on disk is always one whole save. playerData() hands
// out live objects, which a resource can edit without setPlayerData(): those players are compared again at every save.
//
// Moderation files fail closed: one that can't be read stops the server rather than letting banned players in or
// dropping the whitelist. A broken players.json is moved aside (players.json.broken-<time>) and started fresh.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { constants } from 'node:buffer';
import { readJson, writeJsonAtomic, writePartsAtomic, writeTextAtomic } from './atomic.mjs';

export const ROLES = Object.freeze({ mod: 1, admin: 2, owner: 3 });
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const subOf = (s) => { const n = Number(s); return Number.isSafeInteger(n) ? n : null; };
const DATA_MAX = 64 * 1024;   // per player custom data, as JSON
const PART = 256 * 1024;      // players.json is written in parts of about this many characters

// dir: the data folder (null: memory only). banFile: the v1 BAN_FILE (used for bans when given).
export function createModerationStore({ dir = null, banFile = null, now = () => Math.floor(Date.now() / 1000), log = () => {}, playersSaveMs = 2000 } = {}) {
  const file = (name) => (name === 'bans.json' && banFile ? banFile : dir ? path.join(dir, name) : null);
  const load = (name, fallback) => readJson(file(name), fallback);
  const save = (name, value) => { const f = file(name); if (f) writeJsonAtomic(f, value); };

  const timedOut = (r) => r && r.until != null && r.until <= now();
  const toMap = (obj) => new Map(Object.entries(obj || {}).map(([k, v]) => [Number(k), v]).filter(([k]) => Number.isSafeInteger(k)));
  const bans = toMap(load('bans.json', {}));
  const mutes = toMap(load('mutes.json', {}));
  const warnings = toMap(load('warnings.json', {}));
  const wl = load('whitelist.json', { enabled: false, ids: [], names: [] });
  const whitelist = { enabled: !!wl.enabled, ids: new Set((wl.ids || []).map(Number).filter(Number.isSafeInteger)), names: new Set((wl.names || []).map((n) => String(n).toLowerCase())) };
  const ops = toMap(load('ops.json', {}));
  let players;
  try { players = toMap(load('players.json', {})); } catch (e) {
    const f = file('players.json');
    const aside = `${f}.broken-${Date.now()}`;
    fs.renameSync(f, aside);
    log(`players.json could not be read (${e.message}); moved to ${aside} and started fresh`);
    players = new Map();
  }
  for (const m of [bans, mutes]) for (const r of m.values()) if (r.until === undefined) r.until = null;

  const obj = (m) => Object.fromEntries(m);
  const saveBans = () => save('bans.json', obj(bans));
  const saveMutes = () => save('mutes.json', obj(mutes));
  const saveWarnings = () => save('warnings.json', obj(warnings));
  const saveWhitelist = () => save('whitelist.json', { enabled: whitelist.enabled, ids: [...whitelist.ids], names: [...whitelist.names] });
  const saveOps = () => save('ops.json', obj(ops));
  // ---- players.json ----
  const playersFile = file('players.json');
  const lines = new Map();              // sub -> their line in the file
  const changed = new Set();            // players whose line is out of date
  const lent = new Set();               // players whose data objects a resource has read, and may still hold
  const lentNow = new Set();            // those read since the last save
  const unsavable = new Set();
  let playersTimer = null, job = null, again = false, unsaved = false, saved = false, failing = false;
  const updateLine = (sub) => {
    try { lines.set(sub, `"${sub}":${JSON.stringify(players.get(sub))}`); unsavable.delete(sub); } catch (e) {
      if (!unsavable.has(sub)) log(`players.json: player ${sub} keeps their last saved record (${e.message})`);
      unsavable.add(sub);
    }
  };
  const updateLines = (subs) => { for (const sub of subs) updateLine(sub); changed.clear(); };
  // Finds edits made without setPlayerData(). In parts too: a resource may have read every player.
  const checkLent = async (subs, mine) => {
    let n = 0;
    for (const sub of subs) {
      if (changed.has(sub)) continue;
      const before = lines.get(sub); updateLine(sub);
      const line = lines.get(sub) ?? '';
      if (line === before) lines.set(sub, before); else unsaved = true;
      if ((n += line.length) >= PART) { n = 0; await new Promise((r) => setImmediate(r)); if (job !== mine) return; }
    }
  };
  function* playersText(all) {
    // Too long to be read back as one string: keep the last good file.
    if (all.reduce((n, l) => n + l.length + 2, 4) > constants.MAX_STRING_LENGTH) throw new Error('too large');
    let part = '{\n';
    for (let i = 0; i < all.length; i++) {
      part += i ? `,\n${all[i]}` : all[i];
      if (part.length >= PART) { yield part; part = ''; }
    }
    yield `${part}\n}\n`;
  }
  const savePlayersNow = async () => {
    const mine = job = { write: null };
    saved = true;
    await checkLent([...lent].filter((sub) => !lentNow.has(sub)), mine);
    // Those read just now come last, in the same turn as the save itself, so a trade between two of them stays whole.
    const recent = [...lentNow];
    for (const sub of recent) lent.add(sub);
    lentNow.clear();
    await checkLent(recent, mine);
    if (job !== mine) return;           // flush() took over
    if (changed.size) unsaved = true;
    updateLines(changed);
    if (unsaved) {
      let error = null;
      mine.write = writePartsAtomic(playersFile, playersText([...lines.values()]));
      try { await mine.write.done; } catch (e) { error = e; }
      if (job !== mine) return;
      if (error && !failing) log(`players.json could not be saved (${error.message}); trying again until it works`);
      if (!error && failing) log('players.json is saved again');
      failing = unsaved = !!error;
    }
    job = null;
    if (failing) savePlayersSoon(); else if (again) savePlayersNow();
    again = false;
  };
  // The time runs from the change, also during a save, so that waits don't add up on a slow disk.
  const savePlayersSoon = () => {
    if (playersTimer) return;
    playersTimer = setTimeout(() => { playersTimer = null; if (job) again = true; else savePlayersNow(); }, playersSaveMs);
    playersTimer.unref?.();
  };
  const savePlayer = (sub) => { if (playersFile) { changed.add(sub); savePlayersSoon(); } };
  const lend = (sub, value) => {
    if (playersFile && value !== null && typeof value === 'object') { lentNow.add(sub); savePlayersSoon(); }
    return value;
  };
  if (playersFile) updateLines(players.keys());

  const record = (m, sub, { minutes = null, until = null, reason = '', by = 'console', name = '' } = {}) => {
    const end = until != null ? Number(until) : minutes ? now() + Math.round(Number(minutes) * 60) : null;
    const r = { until: end, reason: clean(reason, 200), by: clean(by, 80), name: clean(name || m.get(sub)?.name || players.get(sub)?.name, 40), createdAt: now() };
    m.set(sub, r);
    return r;
  };
  const active = (m, sub) => { const r = m.get(sub); return r && !timedOut(r) ? r : null; };
  const list = (m) => [...m].filter(([, r]) => !timedOut(r)).map(([sub, r]) => ({ sub, ...r }));

  return {
    // ---- bans ----
    ban(sub, opts) { sub = subOf(sub); if (sub == null) return null; const r = record(bans, sub, opts); saveBans(); return r; },
    unban(sub) { const had = bans.delete(subOf(sub)); if (had) saveBans(); return had; },
    isBanned: (sub) => active(bans, subOf(sub)),
    bans: () => list(bans),
    // ---- mutes ----
    mute(sub, opts) { sub = subOf(sub); if (sub == null) return null; const r = record(mutes, sub, opts); saveMutes(); return r; },
    unmute(sub) { const had = mutes.delete(subOf(sub)); if (had) saveMutes(); return had; },
    isMuted: (sub) => active(mutes, subOf(sub)),
    mutes: () => list(mutes),
    // ---- warnings ----
    warn(sub, { reason = '', by = 'console' } = {}) {
      sub = subOf(sub); if (sub == null) return null;
      const w = { id: crypto.randomBytes(4).toString('hex'), reason: clean(reason, 200), by: clean(by, 80), at: now() };
      const all = warnings.get(sub) || [];
      all.push(w); warnings.set(sub, all.slice(-100));
      saveWarnings();
      return w;
    },
    warnings: (sub) => [...(warnings.get(subOf(sub)) || [])],
    allWarnings: () => [...warnings].map(([sub, list]) => ({ sub, name: players.get(sub)?.name || '', warnings: [...list] })),
    clearWarnings(sub, id = null) {
      sub = subOf(sub);
      const all = warnings.get(sub) || [];
      const left = id ? all.filter((w) => w.id !== id) : [];
      if (left.length === all.length) return 0;
      if (left.length) warnings.set(sub, left); else warnings.delete(sub);
      saveWarnings();
      return all.length - left.length;
    },
    // ---- whitelist ----
    whitelist: () => ({ enabled: whitelist.enabled, ids: [...whitelist.ids], names: [...whitelist.names] }),
    setWhitelist(enabled) { whitelist.enabled = !!enabled; saveWhitelist(); },
    // who: a player id, or a name (for players who haven't joined yet).
    whitelistAdd(who) { const s = subOf(who); if (s != null) whitelist.ids.add(s); else whitelist.names.add(clean(who, 40).toLowerCase()); saveWhitelist(); },
    whitelistRemove(who) { const s = subOf(who); const had = s != null ? whitelist.ids.delete(s) : whitelist.names.delete(clean(who, 40).toLowerCase()); if (had) saveWhitelist(); return had; },
    isWhitelisted: (sub, name = '') => !whitelist.enabled || whitelist.ids.has(subOf(sub)) || whitelist.names.has(String(name).toLowerCase()),
    // ---- operators ----
    setOp(sub, role = 'mod', { name = '', by = 'console' } = {}) {
      sub = subOf(sub); if (sub == null || !Object.hasOwn(ROLES, String(role))) return false;
      ops.set(sub, { role, name: clean(name, 40), by: clean(by, 80), at: now() }); saveOps(); return true;
    },
    deop(sub) { const had = ops.delete(subOf(sub)); if (had) saveOps(); return had; },
    roleOf: (sub) => ops.get(subOf(sub))?.role || null,
    ops: () => [...ops].map(([sub, r]) => ({ sub, ...r })),
    // ---- players ----
    touchPlayer(sub, { name = '' } = {}) {
      sub = subOf(sub); if (sub == null || sub < 0) return null;   // guests (negative ids) aren't kept
      const p = players.get(sub) || { name: '', firstSeen: now(), lastSeen: now(), playtimeSecs: 0, joins: 0, data: {} };
      p.name = clean(name, 40) || p.name; p.lastSeen = now(); p.joins = (p.joins || 0) + 1;
      players.set(sub, p); savePlayer(sub);
      return p;
    },
    addPlaytime(sub, secs) {
      sub = subOf(sub); const p = players.get(sub); if (!p) return;
      p.playtimeSecs = (p.playtimeSecs || 0) + Math.max(0, Math.round(secs)); p.lastSeen = now(); savePlayer(sub);
    },
    player: (sub) => { const p = players.get(subOf(sub)); return p ? { sub: subOf(sub), ...p, data: { ...p.data } } : null; },
    players: () => [...players].map(([sub, p]) => ({ sub, ...p })),
    playerData(sub, key) {
      sub = subOf(sub); const d = players.get(sub)?.data || {};
      if (key !== undefined) return lend(sub, d[key]);
      for (const v of Object.values(d)) lend(sub, v);
      return { ...d };
    },
    setPlayerData(sub, key, value) {
      sub = subOf(sub); const p = players.get(sub); if (!p) return false;
      const next = { ...p.data };
      if (value === undefined) delete next[key]; else next[String(key)] = value;
      if (JSON.stringify(next).length > DATA_MAX) throw new Error(`player data over ${DATA_MAX} bytes`);
      p.data = next; savePlayer(sub); lend(sub, value);
      return true;
    },
    // At shutdown: everything, at once, and ahead of a save still being written.
    flush() {
      if (!playersTimer && !job && !saved) return;
      clearTimeout(playersTimer); playersTimer = null;
      job?.write?.cancel(); job = null; again = false;
      updateLines(players.keys());
      writeTextAtomic(playersFile, [...playersText([...lines.values()])].join(''));
      saved = unsaved = failing = false;
    },
  };
}
