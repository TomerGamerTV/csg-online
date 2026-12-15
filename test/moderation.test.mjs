// The moderation store (data/*.json) and the audit log.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
