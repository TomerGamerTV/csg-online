// The moderation store (data/*.json) and the audit log.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createModerationStore } from '../src/moderation/store.mjs';
import { createAuditLog } from '../src/moderation/audit.mjs';
import { tmpDir } from './helpers.mjs';

test('bans, timed bans, mutes, warnings, whitelist, ops and players persist across a reload', () => {
  const dir = tmpDir();
  let t = 1_000_000;
  const now = () => t;
  let s = createModerationStore({ dir, now, playersSaveMs: 10 });
  s.ban(1, { reason: 'cheating', by: 'Own (9)', name: 'Ann' });
  s.ban(2, { minutes: 10, reason: 'spam' });
  s.mute(3, { minutes: 1 });
  s.mute(4, {});
  const w = s.warn(5, { reason: 'rude', by: 'console' });
  s.warn(5, { reason: 'again' });
  s.setWhitelist(true); s.whitelistAdd(6); s.whitelistAdd('Bo');
  s.setOp(7, 'admin', { name: 'Ad' });
  assert.equal(s.setOp(8, 'god'), false, 'unknown roles are refused');
  s.touchPlayer(10, { name: 'Pat' });
  s.setPlayerData(10, 'cash', 500);
  s.addPlaytime(10, 90);
  s.touchPlayer(-3, { name: 'Guest' });
  s.flush();
  // Atomic writes leave no temp files behind.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['bans.json', 'mutes.json', 'ops.json', 'players.json', 'warnings.json', 'whitelist.json']);

  s = createModerationStore({ dir, now });
  assert.equal(s.isBanned(1).reason, 'cheating');
  assert.equal(s.isBanned(1).until, null);
  assert.equal(s.isBanned(2).until, t + 600);
  assert.ok(s.isMuted(3) && s.isMuted(4));
  assert.deepEqual(s.warnings(5).map((x) => x.reason), ['rude', 'again']);
  assert.equal(s.warnings(5)[0].id, w.id);
  assert.equal(s.isWhitelisted(6), true);
  assert.equal(s.isWhitelisted(99, 'bo'), true, 'names are case-insensitive');
  assert.equal(s.isWhitelisted(99, 'Cy'), false);
  assert.equal(s.roleOf(7), 'admin');
  const p = s.player(10);
  assert.equal(p.name, 'Pat'); assert.equal(p.playtimeSecs, 90); assert.deepEqual(p.data, { cash: 500 }); assert.equal(p.joins, 1);
  assert.equal(s.player(-3), null, 'guests are not kept');
  assert.throws(() => s.setPlayerData(10, 'big', 'x'.repeat(70_000)), /over/);

  // Time passes: timed entries lapse; permanent ones stay.
  t += 601;
  assert.equal(s.isBanned(2), null);
  assert.equal(s.isMuted(3), null);
  assert.ok(s.isMuted(4));
  assert.deepEqual(s.bans().map((b) => b.sub), [1]);
  assert.equal(s.unban(1), true); assert.equal(s.unban(1), false);
  assert.equal(s.clearWarnings(5, w.id), 1);
  assert.equal(s.clearWarnings(5), 1);
  assert.equal(s.whitelistRemove('BO'), true);
  assert.equal(s.deop(7), true);
  s.setWhitelist(false);
  assert.equal(s.isWhitelisted(12345), true, 'whitelist off: everyone');
});

test('fail closed: a broken ban (or whitelist) file stops the store; a broken players file is moved aside', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'bans.json'), '{broken');
  assert.throws(() => createModerationStore({ dir }), /bans\.json/);
  fs.writeFileSync(path.join(dir, 'bans.json'), '{}');
  fs.writeFileSync(path.join(dir, 'whitelist.json'), '[nope');
  assert.throws(() => createModerationStore({ dir }), /whitelist\.json/);
  fs.unlinkSync(path.join(dir, 'whitelist.json'));
  fs.writeFileSync(path.join(dir, 'players.json'), 'garbage');
  const logs = [];
  const s = createModerationStore({ dir, log: (l) => logs.push(l) });
  assert.deepEqual(s.players(), []);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('players.json.broken-')));
  assert.match(logs[0], /moved/);
});

test('the v1 ban file (BAN_FILE) is read and written in its v1 shape', () => {
  const dir = tmpDir(), banFile = path.join(dir, 'bans.json');
  fs.writeFileSync(banFile, JSON.stringify({ 2: { until: null, reason: 'old ban', by: 'console', name: 'Bo' } }));
  const s = createModerationStore({ banFile });
  assert.equal(s.isBanned(2).reason, 'old ban');
  s.ban(3, { reason: 'new' });
  const j = JSON.parse(fs.readFileSync(banFile, 'utf8'));
  assert.deepEqual(Object.keys(j), ['2', '3']);
  assert.equal(j['3'].until, null);
});

test('audit log: append-only JSONL, recent() survives a restart, a torn line is skipped', () => {
  const dir = tmpDir(), file = path.join(dir, 'audit.jsonl');
  let a = createAuditLog({ file, now: () => 5 });
  a.record({ action: 'ban', by: 'console', target: 1 });
  a.record({ action: 'kick', by: 'Own (1)', target: 2 });
  fs.appendFileSync(file, '{"torn');
  a = createAuditLog({ file });
  assert.deepEqual(a.recent(), [{ at: 5, action: 'ban', by: 'console', target: 1 }, { at: 5, action: 'kick', by: 'Own (1)', target: 2 }]);
  assert.equal(a.recent(1)[0].action, 'kick');
  const mem = createAuditLog();
  mem.record({ action: 'x' });
  assert.equal(mem.recent().length, 1);
});

// ---- players.json: saves in the background ----
// Looks on every turn of the event loop, so a write (which takes several) can't be missed.
const until = async (ok, what) => { for (const end = Date.now() + 10_000; Date.now() < end;) { if (ok()) return; await new Promise((r) => setImmediate(r)); } throw new Error(`timed out: ${what}`); };
const readPlayers = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'players.json'), 'utf8'));
// 3,000 known players, 1 KB each: a file written in many parts. In the indented form older versions wrote.
function bigDir() {
  const dir = tmpDir(), all = {};
  for (let i = 1; i <= 3000; i++) all[i] = { name: `Zoë ${i}`, firstSeen: 1, lastSeen: 1, playtimeSecs: 0, joins: 1, data: { bag: { cash: 100 }, pad: 'x'.repeat(1000) } };
  fs.writeFileSync(path.join(dir, 'players.json'), JSON.stringify(all, null, 1));
  return { dir, all };
}

test('players.json: a save turns only the changed players into text, and other work runs while it is written', async (t) => {
  const { dir, all } = bigDir();
  const s = createModerationStore({ dir, now: () => 1, playersSaveMs: 1 });
  let made = 0; const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (v, ...a) => { if (v?.firstSeen) made++; return stringify(v, ...a); });
  s.setPlayerData(7, 'pad', undefined);
  await until(() => fs.readdirSync(dir).length === 2, 'the write to start');
  let turns = 0;
  while (fs.readdirSync(dir).length === 2) { turns++; await new Promise((r) => setImmediate(r)); }
  assert.ok(turns > 3, `the server got ${turns} turns while the file was written`);
  assert.equal(made, 1, 'only the changed player was turned into text');
  delete all[7].data.pad;
  assert.deepEqual(readPlayers(dir), all);
  const next = createModerationStore({ dir });
  assert.equal(next.playerData(7, 'pad'), undefined, 'a removed field stays removed');
  assert.equal(next.players().length, 3000);
});

test('players.json: changes during a write are not mixed into it, and come with the next save', async () => {
  const { dir } = bigDir();
  const s = createModerationStore({ dir, playersSaveMs: 1 });
  s.setPlayerData(1, 'n', 1);
  await until(() => fs.readdirSync(dir).length === 2, 'the write to start');
  // Player 3000 gives player 1 everything, in place, while the file is half written.
  const a = s.playerData(1, 'bag'), b = s.playerData(3000, 'bag');
  a.cash += b.cash; b.cash = 0;
  s.setPlayerData(1, 'bag', a); s.setPlayerData(3000, 'bag', b);
  const sums = new Set();
  await until(() => { const p = readPlayers(dir); sums.add(p[1].data.bag.cash + p[3000].data.bag.cash); return p[3000].data.bag.cash === 0; }, 'the second save');
  assert.deepEqual([...sums], [200]);
});

test('players.json: a shutdown in the middle of a write saves the newest state, and the old write never lands', async () => {
  const { dir } = bigDir();
  const s = createModerationStore({ dir, playersSaveMs: 1 });
  s.setPlayerData(1, 'cash', 1);
  await until(() => fs.readdirSync(dir).length === 2, 'the write to start');
  s.setPlayerData(1, 'cash', 2);
  s.flush();
  const saved = fs.readFileSync(path.join(dir, 'players.json'), 'utf8');
  assert.equal(JSON.parse(saved)[1].data.cash, 2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(path.join(dir, 'players.json'), 'utf8'), saved);
  assert.deepEqual(fs.readdirSync(dir), ['players.json'], 'nothing left behind');
});

test('players.json: a save that fails is logged once and tried again, with every change', async () => {
  const dir = tmpDir(), json = path.join(dir, 'players.json'), logs = [];
  const s = createModerationStore({ dir, playersSaveMs: 1, log: (l) => logs.push(l) });
  fs.mkdirSync(path.join(json, 'in the way'), { recursive: true });   // the new file can't replace this
  s.touchPlayer(1, { name: 'Ann' });
  await until(() => logs.length, 'the failure');
  s.touchPlayer(2, { name: 'Bob' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(logs.length, 1); assert.match(logs[0], /could not be saved/);
  await until(() => fs.readdirSync(dir).length === 1, 'the partial file to be removed between two tries');
  fs.rmSync(json, { recursive: true });
  await until(() => logs.length === 2, 'the retry');
  assert.match(logs[1], /saved again/);
  await until(() => readPlayers(dir)[2], 'Bob');
  assert.equal(readPlayers(dir)[1].name, 'Ann');
});

test('players.json: data edited without setPlayerData() is saved too', async () => {
  const { dir } = bigDir();
  const s = createModerationStore({ dir, playersSaveMs: 1 }), json = path.join(dir, 'players.json');
  // Read and edited: saved without anyone else changing.
  const bag = s.playerData(2000, 'bag');
  bag.cash = 1;
  await until(() => readPlayers(dir)[2000].data.bag.cash === 1, 'the edit after a read');
  // Reading alone writes nothing.
  const { ino } = fs.statSync(json);
  s.playerData(1); s.playerData(2, 'bag');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fs.statSync(json).ino, ino);
  // An object kept from earlier: saved with the next save by anyone.
  bag.cash = 2;
  s.touchPlayer(5, { name: 'Cy' });
  await until(() => readPlayers(dir)[5].name === 'Cy', 'the next save');
  assert.equal(readPlayers(dir)[2000].data.bag.cash, 2);
  // A resource that has read every player: compared in parts, and still found.
  const all = Array.from({ length: 3000 }, (_, i) => s.playerData(i + 1, 'bag'));
  all[0].cash = 3; all[2999].cash = 4;
  await until(() => { const p = readPlayers(dir); return p[1].data.bag.cash === 3 && p[3000].data.bag.cash === 4; }, 'edits among all players');
});

test('a resource edits player data without cso.setData(), and the server is killed: the edit is there after a restart', async () => {
  const helpers = new URL('./helpers.mjs', import.meta.url).href;
  // The real save time (2 s). The resource keeps the object and edits it once.
  const resource = "const bag = cso.data(7, 'bag'); setTimeout(() => { bag.cash = 555; }, 100);";
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { lanHost } = await import(${JSON.stringify(helpers)});
    const host = await lanHost({ 'data/players.json': '{"7":{"name":"Pat","data":{"bag":{"cash":1}}}}', 'resources/eco/resource.json': '{"main":"server.js"}', 'resources/eco/server.js': ${JSON.stringify(resource)} });
    console.log(host.dir); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const dir = path.join(String(await new Promise((r) => child.stdout.once('data', r))).trim(), 'data');
    await new Promise((r) => setTimeout(r, 3500));   // 2 s after the read, with room for a busy machine
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL'); await gone;
    assert.deepEqual(createModerationStore({ dir }).playerData(7), { bag: { cash: 555 } });
  } finally { child.kill('SIGKILL'); }
});

test('players.json: on a slow disk the next save starts right after the one before, with the changes made meanwhile', async (t) => {
  const dir = tmpDir(), json = path.join(dir, 'players.json'), real = fs.promises.writeFile;
  let running = 0; const starts = [], ends = [];
  t.mock.method(fs.promises, 'writeFile', async (...a) => { assert.equal(++running, 1, 'one write at a time'); starts.push(Date.now()); await new Promise((r) => setTimeout(r, 400)); await real(...a); ends.push(Date.now()); running--; });
  const s = createModerationStore({ dir, playersSaveMs: 200 });
  s.touchPlayer(1, { name: 'Ann' });
  await until(() => starts.length === 1, 'the first write');
  s.setPlayerData(1, 'n', 1);
  await until(() => starts.length === 2, 'the second write');
  assert.ok(starts[1] - ends[0] < 150, `waited ${starts[1] - ends[0]} ms after the first`);
  await until(() => ends.length === 2 && JSON.parse(fs.readFileSync(json, 'utf8'))[1].data.n === 1, 'the change');
});
