// The config loader and the cso-server command line (init, doctor, start, import).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, validateConfig, parseProperties, serverOptions, syncServerImages } from '../src/config.mjs';
import { runCli, parseArgs, consoleCommand } from '../src/cli.mjs';
import { tmpDir, fakeFetch, client, SERVER } from './helpers.mjs';

const io = (cwd, env = {}, fetch = fakeFetch()) => { const out = [], err = []; return { cwd, env, fetch, out: (s) => out.push(s), err: (s) => err.push(s), stdin: null, signals: false, lines: out, errors: err }; };
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]);

test('config: properties < server.json < environment < flags; validation', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'server.properties'), '# comment\nmax-players=10\nmotd=&aHello\\n&bWorld\nwhite-list=true\nserver-port=7000\nrules=One|Two\n');
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ name: 'From JSON', port: 7100, tags: ['a', 'b'] }));
  const { config, sources } = loadConfig({ dir, env: { MAX_PLAYERS: '12', CSO_SERVER_ID: SERVER, CSO_SERVER_SECRET: 's'.repeat(40), LAN_AUTH: 'cert,guest' }, overrides: { port: '7200' } });
  assert.equal(sources.length, 4);
  assert.equal(config.maxPlayers, 12);
  assert.equal(config.motd, '&aHello\n&bWorld');
  assert.equal(config.whitelist, true);
  assert.equal(config.name, 'From JSON');
  assert.equal(config.port, 7200);
  assert.deepEqual(config.rules, ['One', 'Two']);
  assert.deepEqual(config.lanAuth, ['cert', 'guest']);
  assert.equal(config.dataDir, path.join(dir, 'data'));
  assert.deepEqual(validateConfig(config).errors, []);
  const o = serverOptions(config);
  assert.equal(o.serverId, SERVER); assert.equal(o.whitelist, true); assert.equal(o.perIp, 4);
  assert.deepEqual(parseProperties('a = 1\n!x\nb:2'), { a: '1', b: '2' });
  const bad = loadConfig({ dir: tmpDir(), env: { MAX_PLAYERS: 'lots', FLAVOR: 'weird', ONLINE_MODE: '0' } }).config;
  const errs = validateConfig(bad).errors.join('\n');
  assert.match(errs, /maxPlayers/); assert.match(errs, /flavor/); assert.match(errs, /serverId/); assert.match(errs, /onlineMode/);
  const lan = loadConfig({ dir: tmpDir(), env: { LAN_MODE: '1', ONLINE_MODE: 'false', LAN_AUTH: 'online' } }).config;
  assert.match(validateConfig(lan).errors.join(), /no way to join/);
  fs.writeFileSync(path.join(dir, 'server.json'), '{oops');
  assert.throws(() => loadConfig({ dir }), /server\.json/);
  assert.deepEqual(parseArgs(['start', '--lan', '--port', '9', '--config=x.json']), { pos: ['start'], flags: { lan: true, port: '9', config: 'x.json' } });
});

test('cli: init makes a starter folder; doctor checks it', async () => {
  const root = tmpDir();
  let t = io(root);
  assert.equal(await runCli(['init', 'srv', '--lan', '--name', 'Couch', '--port', '0'], t), 0);
  const dir = path.join(root, 'srv');
  for (const f of ['server.json', 'mods', 'resources', 'data', 'README-HOST.txt']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'));
  assert.equal(cfg.lanMode, true); assert.equal(cfg.name, 'Couch');
  t = io(root);
  await runCli(['init', 'srv'], t);
  assert.ok(t.lines.some((l) => l.startsWith('kept') && l.includes('server.json')), 'an existing server.json is kept');
  // Doctor: a LAN folder with a bad mod and a broken icon.
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ ...cfg, port: 0, httpPort: 0 }));
  fs.writeFileSync(path.join(dir, 'mods', 'hack.dll'), 'MZ');
  fs.writeFileSync(path.join(dir, 'server-icon.png'), 'not a png');
  fs.writeFileSync(path.join(dir, 'server-banner.png'), PNG);
  t = io(dir);
  assert.equal(await runCli(['doctor'], t), 1);
  const text = t.lines.join('\n');
  assert.match(text, /^ok {3}Node/m);
  assert.match(text, /FAIL server-icon\.png - server-icon\.png is not a PNG/);
  assert.match(text, /ok {3}server-banner\.png/);
  assert.match(text, /warn mods\/hack\.dll - left out: forbidden-extension/);
  assert.match(text, /ok {3}account server .* 1 signing key/);
  fs.unlinkSync(path.join(dir, 'server-icon.png'));
  t = io(dir);
  assert.equal(await runCli(['doctor', '--offline'], t), 0, t.lines.join('\n'));
  // A public config without an id or secret fails.
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ port: 0, httpPort: 0 }));
  t = io(dir);
  assert.equal(await runCli(['doctor', '--offline'], t), 1);
  assert.match(t.lines.join('\n'), /FAIL config - serverId/);
});

test('cli: start boots a LAN server from server.json; the console moderates; import needs a folder', async () => {
  const dir = tmpDir();
  await runCli(['init', '.', '--lan', '--name', 'Smoke'], io(dir));
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ ...cfg, host: '127.0.0.1', port: 0, httpPort: 0, lanBroadcast: false, mdns: false, lanAuth: ['guest'], admin: { port: 0 } }));
  fs.writeFileSync(path.join(dir, 'bans.json'), JSON.stringify({ 9: { until: null, reason: 'v1 ban', by: 'console', name: 'Old' } }));
  const t = io(dir);
  assert.equal(await runCli(['start'], t), 0, t.errors.join('\n'));
  const host = t.host;
  try {
    assert.match(t.lines[t.lines.length - 1], /LAN server lan:[0-9a-f]{16} on TCP\/UDP \d+/);
    assert.equal(host.server.moderation.isBanned(9).reason, 'v1 ban', 'a v1 bans.json is brought into data/');
    const c = await client(host.addr.port);
    c.send({ t: 'hello', proto: 2 });
    await c.next();
    c.send({ t: 'join', mode: 'guest', name: 'Gus' });
    const w = await c.next();
    assert.equal(w.t, 'welcome');
    const out = [];
    consoleCommand(host, 'players', { out: (s) => out.push(s) });
    assert.match(out[0], /-1 Gus/);
    consoleCommand(host, 'kick Gus bye', { out: (s) => out.push(s) });
    assert.deepEqual(await c.next(), { t: 'kicked', reason: 'bye' });
    consoleCommand(host, 'audit', { out: (s) => out.push(s) });
    assert.match(out.at(-1), /"action":"kick"/);
  } finally { await host.close(); }
  const imp = io(dir);
  assert.equal(await runCli(['import', 'fivem'], imp), 2, 'import without a folder prints its usage');
  assert.match(imp.errors[0], /usage: cso-server import fivem\|ragemp/);
  assert.equal(await runCli(['bogus'], io(dir)), 2);
});

test('icon and banner upload only when they change', async () => {
  const dir = tmpDir(), dataDir = path.join(dir, 'data');
  const puts = [];
  const fetch = fakeFetch({ '/cso/servers/image/icon': (u, o) => { puts.push(['icon', o]); return { ok: true }; }, '/cso/servers/image/banner': (u, o) => { puts.push(['banner', o]); return { ok: false, status: 413 }; } });
  fs.writeFileSync(path.join(dir, 'server-icon.png'), PNG);
  fs.writeFileSync(path.join(dir, 'server-banner.png'), PNG);
  const sync = () => syncServerImages({ dir, dataDir, serverId: SERVER, secret: 'x'.repeat(40), accountUrl: 'https://acc.test', fetch });
  assert.deepEqual(await sync(), { icon: 'uploaded', banner: 'failed' });
  assert.equal(puts[0][1].method, 'PUT');
  assert.equal(puts[0][1].headers.authorization, `Bearer ${'x'.repeat(40)}`);
  assert.equal(puts[0][1].headers['content-type'], 'image/png');
  assert.deepEqual(await sync(), { icon: 'unchanged', banner: 'failed' }, 'the icon is not sent again; the refused banner is retried');
  fs.writeFileSync(path.join(dir, 'server-icon.png'), Buffer.concat([PNG, Buffer.from([1])]));
  assert.equal((await sync()).icon, 'uploaded');
  fs.writeFileSync(path.join(dir, 'server-icon.png'), Buffer.alloc(300 * 1024));
  assert.equal((await sync()).icon, 'invalid');
});
