// cso-server import fivem | ragemp: server.cfg / conf.json parsing, per-resource status (compatible, partial,
// needs-port, escrowed), what is written and copied, secrets left out, and that the result starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseServerCfg, tokenizeCfgLine, importFivem } from '../src/import/fivem.mjs';
import { importRagemp } from '../src/import/ragemp.mjs';
import { runCli } from '../src/cli.mjs';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { tmpDir } from './helpers.mjs';

const write = (dir, files) => { for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); } };
const io = (cwd) => { const out = [], err = []; return { cwd, env: {}, out: (s) => out.push(s), err: (s) => err.push(s), stdin: null, signals: false, lines: out, errors: err }; };

test('server.cfg: commands, quotes, comments, exec, convars, secrets', () => {
  assert.deepEqual(tokenizeCfgLine('sets tags "drift, racing" # comment'), ['sets', 'tags', 'drift, racing']);
  assert.deepEqual(tokenizeCfgLine('  // whole line'), []);
  const cfg = parseServerCfg(`
endpoint_add_tcp "0.0.0.0:30120"
endpoint_add_udp "0.0.0.0:30120"
sv_hostname "^2Drift ^7Kings | 24/7"
sets sv_projectName "Drift Kings"
sets sv_projectDesc "Tandem all day"
sets tags "drift, racing"
sets locale "de-DE"
sv_maxclients 64
sv_licenseKey "cfxk_secret"
set steam_webApiKey "nope"
set mysql_connection_string "mysql://root:pw@localhost/db"
set game_mode "drift"
setr ui_color "green"
ensure mapmanager
ensure drift
start garage
stop garage
add_ace group.admin command allow
add_principal identifier.license:abc group.admin
exec extra.cfg
exec missing.cfg
sv_master1 ""
onesync on
`, { readExec: (f) => (f === 'extra.cfg' ? 'ensure extra\nset nested yes' : null) });
  assert.equal(cfg.hostname, '^2Drift ^7Kings | 24/7');
  assert.equal(cfg.projectName, 'Drift Kings');
  assert.equal(cfg.projectDesc, 'Tandem all day');
  assert.deepEqual(cfg.tags, ['drift', 'racing']);
  assert.equal(cfg.locale, 'de-DE');
  assert.equal(cfg.maxClients, 64);
  assert.deepEqual(cfg.ensure, ['mapmanager', 'drift', 'extra']);
  assert.deepEqual(cfg.convars, { game_mode: 'drift', ui_color: 'green', nested: 'yes' });
  assert.deepEqual(cfg.replicated, ['ui_color']);
  assert.deepEqual(cfg.secretsLeftOut.sort(), ['mysql_connection_string', 'steam_webApiKey', 'sv_licensekey'].sort());
  assert.deepEqual(cfg.aces, [{ principal: 'group.admin', object: 'command', mode: 'allow' }]);
  assert.equal(cfg.principals.length, 1);
  assert.deepEqual(cfg.ports, [30120, 30120]);
  assert.ok(cfg.notes.some((n) => /missing\.cfg: file not found/.test(n)));
  assert.ok(cfg.notes.some((n) => /sv_master1/.test(n)));
});

function fivemFixture() {
  const src = path.join(tmpDir(), 'fxserver');
  write(src, {
    'server.cfg': 'sv_hostname "^1Imported"\nsv_maxclients 48\nsets tags "rp"\nsv_licenseKey "cfxk_x"\nsetr theme dark\nensure jsonly\nensure luaonly\nensure mixed\nensure locked\nensure ghost\n',
    'resources/[core]/jsonly/fxmanifest.lua': "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'server.js'\nclient_script 'client.js'",
    'resources/[core]/jsonly/server.js': "exports('ping', () => 'pong');",
    'resources/[core]/jsonly/client.js': '//',
    'resources/luaonly/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.lua'\nclient_script 'client.lua'",
    'resources/luaonly/server.lua': "exports('hello', function(n) return 'lua ' .. n end)", 'resources/luaonly/client.lua': '',
    'resources/mixed/__resource.lua': "resource_manifest_version '44febabe-d386-4d18-afbe-5e627f4af937'\nserver_script 'server.js'\nclient_script 'client.lua'\nui_page 'html/ui.html'\nfiles { 'html/ui.html' }\ndependency 'oxmysql'",
    'resources/mixed/server.js': 'MySQL.Async.fetchAll("select 1")', 'resources/mixed/client.lua': '', 'resources/mixed/html/ui.html': '<p>',
    'resources/mixed/stream/car.yft': 'model',
    'resources/locked/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.lua'\nescrow_ignore { 'config.lua' }",
    'resources/locked/.fxap': 'x',
  });
  fs.writeFileSync(path.join(src, 'resources/locked/server.lua'), Buffer.concat([Buffer.from('FXAP'), Buffer.alloc(32, 7)]));
  return src;
}

test('import fivem: statuses, server.json, report, copies (no escrow, no stream/), and it starts', async () => {
  const src = fivemFixture();
  const out = path.join(path.dirname(src), 'converted');
  const r = importFivem(src, { out, lan: true, version: 't' });
  const st = Object.fromEntries(r.report.resources.map((x) => [x.name, x.status]));
  assert.deepEqual(st, { jsonly: 'compatible', luaonly: 'partial', mixed: 'partial', locked: 'escrowed' });
  assert.deepEqual(r.report.summary, { compatible: 1, partial: 2, 'needs-port': 0, escrowed: 1 });
  assert.deepEqual(r.report.resources.find((x) => x.name === 'luaonly').reasons, ['1 Lua client script(s)'], 'Lua server code is not a reason any more');
  const mixed = r.report.resources.find((x) => x.name === 'mixed');
  assert.ok(mixed.reasons.some((t) => /Lua client/.test(t)) && mixed.reasons.some((t) => /NUI page/.test(t)) && mixed.reasons.some((t) => /SQL: oxmysql/.test(t)) && mixed.reasons.some((t) => /stream/.test(t)), mixed.reasons.join('; '));
  assert.equal(mixed.legacy, true);
  assert.deepEqual(r.report.server.missingEnsured, ['ghost']);
  assert.ok(r.report.server.secretsLeftOut.includes('sv_licensekey'));
  const sj = JSON.parse(fs.readFileSync(path.join(out, 'server.json'), 'utf8'));
  assert.equal(sj.flavor, 'cso+cfx-api');
  assert.deepEqual(sj.compat, { fivem: true });
  assert.equal(sj.name, 'Imported');
  assert.equal(sj.motd, '^1Imported');
  assert.equal(sj.maxPlayers, 48);
  assert.deepEqual(sj.tags, ['rp']);
  assert.deepEqual(sj.resources.ensure, ['jsonly', 'luaonly', 'mixed'], 'only runnable resources are ensured');
  assert.deepEqual(sj.convars, { theme: { value: 'dark', replicated: true } });
  assert.ok(!JSON.stringify(sj).includes('cfxk_'), 'the license key is never copied');
  assert.ok(fs.existsSync(path.join(out, 'migration-report.json')));
  assert.ok(fs.existsSync(path.join(out, 'resources/[core]/jsonly/server.js')));
  assert.ok(fs.existsSync(path.join(out, 'resources/luaonly/server.lua')));
  assert.ok(!fs.existsSync(path.join(out, 'resources/locked')), 'escrowed resources are not copied');
  assert.ok(!fs.existsSync(path.join(out, 'resources/mixed/stream')), 'stream/ is not copied');
  assert.ok(r.lines.some((l) => /^jsonly\s+compatible/.test(l)));
  assert.ok(r.lines.some((l) => /1 compatible, 2 partial, 0 needs-port, 1 escrowed/.test(l)));
  // Refuses to overwrite without --force.
  assert.throws(() => importFivem(src, { out }), /already exists/);
  // The written folder is a valid config, and its resources run.
  const { config } = loadConfig({ dir: out, env: {} });
  assert.deepEqual(validateConfig(config).errors, []);
  const { startHost } = await import('../src/app.mjs');
  const host = await startHost({ ...config, host: '127.0.0.1', port: 0, httpPort: 0, lanBroadcast: false, mdns: false, admin: { enabled: false } }, { env: {} });
  try {
    assert.equal(host.resources.stateOf('jsonly'), 'started');
    assert.equal(host.resources.exports.jsonly.ping(), 'pong');
    assert.equal(host.resources.stateOf('luaonly'), 'started', 'Lua server scripts run');
    assert.equal(host.resources.exports.luaonly.hello('x'), 'lua x');
  } finally { await host.close(); }
});

test('import ragemp: conf.json, packages, client_packages, C# and CEF detection', () => {
  const src = path.join(tmpDir(), 'ragemp-server');
  write(src, {
    'conf.json': JSON.stringify({ name: 'RAGE RP', gamemode: 'roleplay', maxplayers: 200, language: 'en', 'stream-distance': 400, announce: true, csharp: 'enabled' }),
    'packages/core/index.js': "require('./db'); mp.events.add('playerJoin', () => {});",
    'packages/core/db.js': "const mysql = require('mysql2');",
    'packages/core/package.json': JSON.stringify({ dependencies: { mysql2: '^3' } }),
    'packages/plain/index.js': "mp.events.add('x', () => {});",
    'packages/dotnet/Main.cs': 'class X {}',
    'client_packages/index.js': "const b = mp.browsers.new('package://ui/index.html');",
    'client_packages/ui/index.html': '<p>',
    'dotnet/runtime/x.dll': 'MZ',
  });
  const out = path.join(path.dirname(src), 'mp-out');
  const r = importRagemp(src, { out, version: 't' });
  assert.equal(r.refused, true, 'csharp: enabled is reported');
  const st = Object.fromEntries(r.report.packages.map((p) => [p.name, p.status]));
  assert.deepEqual(st, { core: 'partial', dotnet: 'needs-port', plain: 'compatible' });
  assert.deepEqual(r.report.clientPackages.browsers, ['index.js']);
  const sj = JSON.parse(fs.readFileSync(path.join(out, 'server.json'), 'utf8'));
  assert.equal(sj.flavor, 'cso+mp-api');
  assert.equal(sj.name, 'RAGE RP');
  assert.equal(sj.maxPlayers, 200);
  assert.equal(sj.mp.gamemode, 'roleplay');
  assert.equal(sj.mp.streamDistance, 400);
  assert.equal(sj.mp.conf.csharp, undefined);
  assert.equal(sj.mp.conf.announce, undefined);
  assert.equal(sj.lanMode, false);
  assert.ok(fs.existsSync(path.join(out, 'packages/core/index.js')));
  assert.ok(fs.existsSync(path.join(out, 'client_packages/ui/index.html')));
  assert.ok(r.lines.some((l) => /csharp/i.test(l)));
  assert.ok(r.report.next.some((n) => /mp\.browsers/.test(n)));
});

test('cli: import fivem and ragemp', async () => {
  const src = fivemFixture();
  const t = io(path.dirname(src));
  assert.equal(await runCli(['import', 'fivem', 'fxserver', '--out', 'cli-out', '--lan', '--no-copy'], t), 0, t.errors.join('\n'));
  assert.ok(t.lines.some((l) => /RESOURCE\s+STATUS/.test(l)));
  assert.ok(fs.existsSync(path.join(path.dirname(src), 'cli-out', 'server.json')));
  assert.ok(!fs.existsSync(path.join(path.dirname(src), 'cli-out', 'resources', 'luaonly')), '--no-copy');
  const t2 = io(path.dirname(src));
  assert.equal(await runCli(['import', 'fivem', 'fxserver', '--out', 'cli-out'], t2), 1, 'refuses to overwrite');
  assert.match(t2.errors[0], /already exists/);
  const t3 = io(path.dirname(src));
  assert.equal(await runCli(['import', 'fivem', 'fxserver', '--out', 'cli-out', '--force', '--json', '--no-copy'], t3), 0);
  assert.equal(JSON.parse(t3.lines.join('\n')).summary.compatible, 1);
  const t4 = io(path.dirname(src));
  assert.equal(await runCli(['import', 'ragemp', 'does-not-exist'], t4), 1);
  assert.match(t4.errors[0], /not found/);
});
