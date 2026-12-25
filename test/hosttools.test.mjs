// Source RCON, Discord webhooks and the scheduler.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { encodePacket, decodePackets, createRconServer, rconClient, TYPE } from '../src/admin/rcon.mjs';
import { validateWebhookUrl, createWebhookNotifier, escapeDiscord, maskWebhook } from '../src/admin/webhooks.mjs';
import { createScheduler, validateSchedule } from '../src/admin/schedule.mjs';
import { lanHost, joinGuest, wait, until } from './helpers.mjs';

const HOOK = `https://discord.com/api/webhooks/123456789012345678/${'T'.repeat(68)}`;

test('rcon: packet framing', () => {
  const p = encodePacket(7, TYPE.EXECCOMMAND, 'status');
  assert.equal(p.readInt32LE(0), 10 + 6);
  assert.equal(p.readInt32LE(4), 7);
  assert.equal(p.readInt32LE(8), 2);
  assert.deepEqual([...p.subarray(-2)], [0, 0]);
  const two = Buffer.concat([p, encodePacket(8, TYPE.AUTH, 'pw')]);
  const r = decodePackets(Buffer.concat([two, two.subarray(0, 5)]));
  assert.deepEqual(r.packets, [{ id: 7, type: 2, body: 'status' }, { id: 8, type: 3, body: 'pw' }]);
  assert.equal(r.rest.length, 5);
  const bad = Buffer.alloc(12); bad.writeInt32LE(999999, 0);
  assert.throws(() => decodePackets(bad), /bad packet size/);
  assert.throws(() => createRconServer({ password: 'short', exec: () => '' }), /at least 8/);
});

test('rcon: auth, commands through the console, wrong password, lockout, audit', async () => {
  const host = await lanHost({}, { rcon: { enabled: true, port: 0, password: 'rcon-secret-1' } });
  const g = await joinGuest(host.addr.port, 'Gus');
  try {
    const port = host.rconAddr.port;
    const c = await rconClient(port);
    assert.equal(await c.auth('rcon-secret-1'), true);
    assert.equal(await c.command('players'), `${g.id} Gus`);
    assert.equal(await c.command('say Server restart soon'), '');
    assert.equal((await g.c.until('notice')).text, 'Server restart soon');
    assert.equal(await c.command('kick Gus rcon kick'), 'kicked');
    assert.deepEqual(await g.c.until('kicked'), { t: 'kicked', reason: 'rcon kick' });
    c.close();
    const audit = host.server.audit.recent(20);
    assert.ok(audit.some((e) => e.action === 'rcon' && e.command === 'players' && /^rcon 127\.0\.0\.1/.test(e.by)));
    assert.ok(audit.some((e) => e.action === 'kick' && /^rcon/.test(e.by)), 'the kick is credited to RCON');
    // A wrong password gets id -1 and the connection is closed.
    for (let i = 0; i < 3; i++) {
      const bad = await rconClient(port);
      assert.equal(await bad.auth('nope'), false);
      bad.close();
    }
    assert.ok(host.server.audit.recent(10).some((e) => e.action === 'rcon-refused'));
    // Three wrong passwords lock the address: the next connection is dropped straight away.
    const locked = await new Promise((resolve) => { const s = net.connect(port, '127.0.0.1'); s.on('close', () => resolve(true)); s.on('error', () => resolve(true)); setTimeout(() => resolve(false), 1000); });
    assert.equal(locked, true);
  } finally { g.c.end(); await host.close(); }
});

test('webhooks: only discord.com webhook URLs', () => {
  assert.equal(validateWebhookUrl(HOOK).ok, true);
  assert.equal(validateWebhookUrl(HOOK.replace('discord.com', 'canary.discord.com')).ok, true);
  assert.equal(validateWebhookUrl('').ok, true, 'empty turns it off');
  for (const bad of [
    'http://discord.com/api/webhooks/123456789012345678/abcdefghijabcdefghijabcdefghijab',
    'https://discord.com.evil.example/api/webhooks/123456789012345678/abcdefghijabcdefghijabcdefghijab',
    'https://evil.example/api/webhooks/123456789012345678/abcdefghijabcdefghijabcdefghijab',
    'https://discordapp.com/api/webhooks/123456789012345678/abcdefghijabcdefghijabcdefghijab',
    'https://user:pw@discord.com/api/webhooks/123456789012345678/abcdefghijabcdefghijabcdefghijab',
    'https://discord.com:8443/api/webhooks/123456789012345678/abcdefghijabcdefghijabcdefghijab',
    `${HOOK}?wait=true`, `${HOOK}/slack`, 'https://discord.com/api/webhooks/1/x', 'javascript:alert(1)', 'not a url',
  ]) assert.equal(validateWebhookUrl(bad).ok, false, bad);
  assert.equal(maskWebhook(HOOK), 'https://discord.com/api/webhooks/123456789012345678/••••');
  assert.equal(escapeDiscord('@everyone **hi**'), '@​everyone \\*\\*hi\\*\\*');
});

test('webhooks: no mentions, events from the server and audit log', async () => {
  const sent = [];
  const fetch = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    return { status: 204, ok: true };
  };
  const host = await lanHost({}, { webhooks: { url: HOOK } }, { fetch });
  try {
    await until(() => sent.length);
    assert.equal(sent[0].url, `${HOOK}?wait=false`);
    assert.match(sent[0].body.content, /Server Test is up/);
    for (const s of sent) assert.deepEqual(s.body.allowed_mentions, { parse: [] });
    const g = await joinGuest(host.addr.port, '@everyone');
    const join = await until(() => sent.find((s) => /joined/.test(s.body.content)));
    assert.ok(!join.body.content.includes('@everyone'), 'mentions are broken up');
    assert.deepEqual(join.body.allowed_mentions, { parse: [] });
    host.server.ban(555, { reason: 'aimbot', by: 'console' });
    await until(() => sent.some((s) => /555 was banned by console: aimbot/.test(s.body.content)));
    g.c.end();
  } finally { await host.close(); }
});

test('webhooks: a burst of 2, then one every 150 ms; a 429 is waited out; the queue is capped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pass = async (ms) => { for (let i = 0; i < ms; i += 5) { t.mock.timers.tick(5); await new Promise(setImmediate); } };
  const got = [];
  let answer429 = 0;
  const n = createWebhookNotifier({ url: HOOK, fetch: async (u, o) => { if (answer429-- > 0) return { status: 429, ok: false, json: async () => ({ retry_after: 0.4 }) }; got.push(JSON.parse(o.body).content); return { status: 204, ok: true }; }, burst: 2, everyMs: 150 });
  for (let i = 0; i < 5; i++) n.send(`m${i}`);
  await pass(40);
  assert.deepEqual(got, ['m0', 'm1'], 'a burst of 2, then it waits');
  assert.equal(n.stats().queued, 3);
  await pass(150);
  assert.deepEqual(got, ['m0', 'm1', 'm2']);
  answer429 = 1;   // m3 gets a 429 with retry_after 0.4 s, then goes through
  await pass(150);
  assert.deepEqual(got, ['m0', 'm1', 'm2']);
  await pass(300);
  assert.deepEqual(got, ['m0', 'm1', 'm2'], 'the pause Discord asked for is longer than our own');
  await pass(150);
  assert.deepEqual(got.slice(0, 4), ['m0', 'm1', 'm2', 'm3'], 'a 429 is retried, in order');
  n.close();
  for (let i = 0; i < 120; i++) n.send('x');
  assert.ok(n.stats().queued <= 100 && n.stats().dropped > 0, 'the queue is capped');
  assert.throws(() => n.setUrl('https://evil.example/x'), /webhook/);
});

test('scheduler: announcements every N minutes; restart warnings then the restart', async () => {
  const said = [];
  let restarted = 0;
  const s = createScheduler({ say: (t) => said.push(t), onRestart: () => { restarted++; }, announcements: [{ text: '&aVote for us', everyMinutes: 10 }, { text: 'Rules: /rules', everyMinutes: 15, offsetMinutes: 5 }], restart: { times: ['04:00'], warnMinutes: [10, 1] } });
  const at = (h, m) => new Date(2026, 11, 11, h, m, 0).getTime();
  s.tick(at(3, 40)); s.tick(at(3, 40));
  assert.deepEqual(said, ['&aVote for us'], 'once per minute');
  said.length = 0;
  s.tick(at(3, 50));
  assert.deepEqual(said, ['&aVote for us', 'Rules: /rules', 'The server restarts in 10 minute(s).']);
  said.length = 0;
  s.tick(at(3, 59)); s.tick(at(3, 59));
  assert.deepEqual(said, ['The server restarts in 1 minute(s).']);
  s.tick(at(4, 0)); s.tick(at(4, 0));
  await wait(10);   // twice in the same minute: only one restart
  assert.equal(restarted, 1);
  assert.deepEqual(validateSchedule({ announcements: [{ text: '', everyMinutes: 0 }], restart: { times: ['25:00'] } }).length, 3);
  assert.deepEqual(validateSchedule({ announcements: [{ text: 'ok', everyMinutes: 5 }], restart: { times: ['23:59'], warnMinutes: [5] } }), []);
  s.update({ announcements: [] });
  assert.deepEqual(s.announcements, []);
});

test('scheduler and webhooks through a host; config reload applies live', async () => {
  const host = await lanHost({}, { announcements: [{ text: 'hi', everyMinutes: 1 }] });
  try {
    assert.deepEqual(host.scheduler.announcements, [{ text: 'hi', everyMinutes: 1, offsetMinutes: 0 }]);
    const fs = await import('node:fs');
    const file = host.cfg.configFile;
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...j, name: 'Reloaded', motd: '&bNew', announcements: [], webhooks: { url: HOOK } }));
    const r = await host.reloadConfig();
    assert.deepEqual(r.restartNeeded, []);
    assert.equal(host.server.statusInfo().name, 'Reloaded');
    assert.equal(host.server.statusInfo().motd, '&bNew');
    assert.deepEqual(host.scheduler.announcements, []);
    assert.equal(host.webhooks.url, HOOK);
    fs.writeFileSync(file, JSON.stringify({ ...j, webhooks: { url: 'https://evil.example/hook' } }));
    await assert.rejects(host.reloadConfig(), /webhooks\.url/);
  } finally { await host.close(); }
});
