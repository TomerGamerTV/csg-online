// Resource manifests (fxmanifest.lua, conf.json, resource.json), discovery, and the script runtime: start, stop,
// restart, exports, require, the hang watchdog, and client files in the mods manifest.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseFxManifest, tokenizeLua, inspectFxResource, globToRegExp, expandGlobs } from '../src/resources/manifest-fx.mjs';
import { parseMpConf } from '../src/resources/conf-mp.mjs';
import { discoverResources } from '../src/resources/loader.mjs';
import { createResourceManager } from '../src/resources/runtime.mjs';
import { createServer } from '../src/core/server.mjs';
import { createContentStore } from '../src/content/manifest.mjs';
import { tmpDir, wait } from './helpers.mjs';

const write = (dir, files) => { for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); } };

test('fxmanifest.lua: the declarative subset, comments, long strings, chained calls; Lua code is reported, not run', () => {
  const m = parseFxManifest(`
-- a comment
--[[ a block
     comment ]]
fx_version 'cerulean'
games { 'gta5', "rdr3" }
author "Someone \\"quoted\\""
description [[Multi
line]]
version '1.2.3'
lua54 'yes'
server_scripts {
  'server/*.js',   -- trailing comment
  "server/main.lua";
}
server_script 'extra.js'
client_script('client/a.lua')
shared_script '@ox_lib/init.lua'
files { 'html/index.html', 'html/**/*.css' }
ui_page 'html/index.html'
dependency 'oxmysql'
dependencies { '/server:5181', 'base' }
server_export 'getThing'
exports { 'clientThing' }
escrow_ignore { 'config.lua' }
data_file 'DLC_ITYP_REQUEST' 'stream/props.ytyp'
my_custom 'value'
if something then print('x') end
this_is_a_map 'yes'
`);
  assert.equal(m.fxVersion, 'cerulean');
  assert.deepEqual(m.games, ['gta5', 'rdr3']);
  assert.equal(m.author, 'Someone "quoted"');
  assert.equal(m.description, 'Multi\nline');
  assert.equal(m.version, '1.2.3');
  assert.equal(m.lua54, true);
  assert.deepEqual(m.serverScripts, ['server/*.js', 'server/main.lua', 'extra.js']);
  assert.deepEqual(m.clientScripts, ['client/a.lua']);
  assert.deepEqual(m.sharedScripts, ['@ox_lib/init.lua']);
  assert.deepEqual(m.files, ['html/index.html', 'html/**/*.css']);
  assert.equal(m.uiPage, 'html/index.html');
  assert.deepEqual(m.dependencies, ['oxmysql', '/server:5181', 'base']);
  assert.deepEqual(m.serverExports, ['getThing']);
  assert.deepEqual(m.exports, ['clientThing']);
  assert.deepEqual(m.escrowIgnore, ['config.lua']);
  assert.deepEqual(m.dataFiles, [{ type: 'DLC_ITYP_REQUEST', files: ['stream/props.ytyp'] }]);
  assert.deepEqual(m.meta.my_custom, ['value']);
  assert.equal(m.isMap, 'yes');
  assert.ok(m.diagnostics.some((d) => d.code === 'non-declarative'), 'the if-statement is reported');
  // Legacy __resource.lua
  const legacy = parseFxManifest("resource_manifest_version '44febabe-d386-4d18-afbe-5e627f4af937'\nserver_script 'a.js'", { legacy: true });
  assert.equal(legacy.legacy, true);
  assert.deepEqual(legacy.serverScripts, ['a.js']);
  // Tokenizer details
  assert.deepEqual(tokenizeLua("x [==[a]]b]==] 'c\\65'").map((t) => t.v), ['x', 'a]]b', 'cA']);
});

test('globs: *, **, ? and exact names; missing and @external patterns', () => {
  assert.ok(globToRegExp('server/*.js').test('server/a.js'));
  assert.ok(!globToRegExp('server/*.js').test('server/sub/a.js'));
  assert.ok(globToRegExp('html/**/*.css').test('html/a/b/c.css'));
  assert.ok(globToRegExp('html/**/*.css').test('html/c.css'));
  assert.ok(globToRegExp('a?.js').test('ab.js'));
  const dir = tmpDir();
  write(dir, { 'server/a.js': '', 'server/b.js': '', 'server/sub/c.js': '', 'x.lua': '' });
  const r = expandGlobs(dir, ['server/**/*.js', 'server/a.js', 'nope/*.js', '@other/file.lua', '../escape.js']);
  assert.deepEqual(r.files, ['server/a.js', 'server/b.js', 'server/sub/c.js']);
  assert.deepEqual(r.missing, ['nope/*.js', '../escape.js']);
  assert.deepEqual(r.external, ['@other/file.lua']);
});

test('inspect a FiveM resource: Lua, NUI, escrow (FXAP header), SQL, stream/', () => {
  const dir = tmpDir();
  write(dir, {
    'fxmanifest.lua': "fx_version 'cerulean'\nserver_scripts { 'server/*.js', 'server/*.lua' }\nclient_script 'client.lua'\nui_page 'web/index.html'\nfiles { 'web/*' }\ndependency 'oxmysql'",
    'server/main.js': 'exports.oxmysql.query("select 1")', 'server/old.lua': 'print(1)', 'client.lua': '', 'web/index.html': '<p>', 'stream/car.yft': 'x',
  });
  fs.writeFileSync(path.join(dir, 'server', 'locked.lua'), Buffer.concat([Buffer.from('FXAP'), Buffer.alloc(16)]));
  const r = inspectFxResource(dir, { name: 'shop' });
  assert.equal(r.kind, 'fivem');
  assert.deepEqual(r.server, ['server/main.js', 'server/locked.lua', 'server/old.lua']);
  assert.deepEqual(r.flags.lua, { server: 2, client: 1, shared: 0 });
  assert.equal(r.flags.nui, 'web/index.html');
  assert.equal(r.flags.escrow, true);
  assert.deepEqual(r.flags.escrowFiles, ['server/locked.lua']);
  assert.deepEqual(r.flags.sqlDrivers, ['oxmysql']);
  assert.equal(r.flags.stream, 1);
  assert.deepEqual(r.dependencies, ['oxmysql']);
  for (const code of ['lua-server', 'lua-client', 'nui', 'escrow', 'sql', 'stream']) assert.ok(r.diagnostics.some((d) => d.code === code), code);
});

test('conf.json: mapped settings; csharp refused; announce ignored', () => {
  const r = parseMpConf(JSON.stringify({ name: 'RP Server', gamemode: 'roleplay', maxplayers: 5000, port: 22005, language: 'de', url: 'https://example.org', 'voice-chat': true, 'stream-distance': 300, announce: true, csharp: 'enabled' }));
  assert.deepEqual(r.settings, { name: 'RP Server', maxPlayers: 1024, port: 22005, language: 'de', links: { website: 'https://example.org' } });
  assert.deepEqual(r.mp, { gamemode: 'roleplay', voiceChat: true, streamDistance: 300 });
  assert.equal(r.refused, true);
  assert.ok(r.diagnostics.some((d) => d.code === 'csharp' && d.level === 'error'));
  assert.ok(r.diagnostics.some((d) => d.code === 'announce'));
  assert.ok(r.diagnostics.some((d) => d.code === 'maxplayers'));
  assert.equal(parseMpConf('{bad').refused, true);
  assert.equal(parseMpConf({ name: 'x', csharp: false }).refused, false);
});

function rig(files) {
  const dir = tmpDir();
  write(dir, files);
  const content = createContentStore({ modsDir: path.join(dir, 'mods') });
  const server = createServer({ lanMode: true, dataDir: path.join(dir, 'data'), content, lanAuth: ['guest'] });
  const lines = [];
  const manager = createResourceManager({ server, content, cfg: { dir, dataDir: path.join(dir, 'data'), resources: { hangTimeoutMs: 200, startTimeoutMs: 500 } }, log: (l) => lines.push(l), version: 't' });
  const discovery = discoverResources({ resourcesDir: path.join(dir, 'resources'), packagesDir: path.join(dir, 'packages'), clientPackagesDir: path.join(dir, 'client_packages') });
  manager.load(discovery);
  return { dir, content, server, manager, lines, discovery, close: async () => { await manager.close(); await server.close(); } };
}

test('runtime: discovery, dependencies, exports across kinds, stop cleans up, restart', async () => {
  const r = rig({
    'resources/[base]/lib/resource.json': JSON.stringify({ main: 'server.js', client: ['client/*.js'], description: 'Shared helpers' }),
    'resources/[base]/lib/server.js': "const h = require('./helper'); cso.export('double', (n) => h.twice(n)); cso.export('name', () => cso.resource.name); globalThis.started = (globalThis.started || 0) + 1;",
    'resources/[base]/lib/helper.js': 'module.exports = { twice: (n) => n * 2 };',
    'resources/[base]/lib/client/ui.js': 'console.log(1)',
    'resources/shop/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.js'\nclient_script 'client.js'\ndependency 'lib'",
    'resources/shop/server.js': "exports('price', (n) => exports.lib.double(n) + 1); const v = CreateVehicle('sportscar', 1, 2, 3, 90); GlobalState.shopVehicle = v;",
    'resources/shop/client.js': '//',
    'resources/broken/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'Server.net.dll'",
    'resources/broken/Server.net.dll': 'MZ',
    'resources/needs/resource.json': JSON.stringify({ dependencies: ['ghost'] }),
    'resources/needs/server.js': '',
    'resources/notes.txt': 'not a resource',
    'packages/game/index.js': "mp.events.add('price', (n) => require('../shared/x').y + n);",
    'packages/shared/x.js': 'module.exports = { y: 100 }',
    'client_packages/index.js': '//',
  });
  try {
    assert.deepEqual(r.discovery.resources.map((d) => [d.name, d.kind]), [['lib', 'cso'], ['broken', 'fivem'], ['needs', 'cso'], ['shop', 'fivem'], ['game', 'ragemp']]);
    const out = r.manager.startAll(null);
    assert.deepEqual(out.started.sort(), ['game', 'lib', 'shop']);
    assert.deepEqual(out.failed.sort(), ['broken', 'needs']);
    const list = Object.fromEntries(r.manager.list().map((x) => [x.name, x]));
    assert.match(list.broken.error, /C# server scripts are not supported/);
    assert.match(list.needs.error, /needs the resource ghost/);
    assert.equal(list.lib.description, 'Shared helpers');
    assert.equal(r.manager.exports.shop.price(20), 41, 'FiveM export calling a native export');
    assert.equal(r.manager.exports.lib.name(), 'lib');
    assert.throws(() => r.manager.exports.lib.nope(), /No such export nope in resource lib/);
    assert.equal(r.server.world.all({ kind: 'vehicle' }).length, 1);
    assert.equal(r.server.globalState.get('shopVehicle'), r.server.world.all()[0].id);
    // Client files are in the mods manifest; server scripts are not.
    await r.content.scan();
    const paths = r.content.manifest().files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['client_packages/index.js', 'resources/lib/client/ui.js', 'resources/shop/client.js']);
    // Stopping lib stops shop (it depends on lib) and removes shop's vehicle.
    assert.equal(r.manager.stop('lib'), true);
    assert.equal(r.manager.stateOf('shop'), 'stopped');
    assert.equal(r.server.world.all().length, 0, 'entities a resource made go with it');
    assert.throws(() => r.manager.exports.lib.double(1), /No such export/);
    assert.equal(r.manager.start('shop'), true, 'starting shop starts lib first');
    assert.equal(r.manager.stateOf('lib'), 'started');
    assert.equal(r.manager.restart('lib'), true);
    assert.equal(r.manager.get('lib').sandbox.started, 1, 'a restart is a fresh context');
  } finally { await r.close(); }
});

test('runtime: require is limited to the resource folder and harmless Node modules', async () => {
  const r = rig({
    'resources/a/resource.json': '{}',
    'resources/a/server.js': `
      const out = {};
      try { require('fs'); } catch (e) { out.fs = e.message; }
      try { require('child_process'); } catch (e) { out.cp = e.message; }
      try { require('../b/server.js'); } catch (e) { out.escape = e.message; }
      out.crypto = typeof require('crypto').createHash;
      out.json = require('./data.json').ok;
      try { process.exit(1); } catch (e) { out.exit = e.message; }
      cso.export('out', () => out);`,
    'resources/a/data.json': '{"ok":true}',
    'resources/b/resource.json': '{}',
    'resources/b/server.js': '',
  });
  try {
    assert.equal(r.manager.start('a'), true, r.lines.join('\n'));
    const out = r.manager.exports.a.out();
    assert.match(out.fs, /not available to resources/);
    assert.match(out.cp, /not available to resources/);
    assert.match(out.escape, /outside the resource folder/);
    assert.equal(out.crypto, 'function');
    assert.equal(out.json, true);
    assert.match(out.exit, /not a function/, 'no process.exit');
  } finally { await r.close(); }
});

test('runtime: a hung handler is cut off, the resource stopped and started again; a hung start fails', async () => {
  const r = rig({
    'resources/loop/resource.json': '{}',
    'resources/loop/server.js': "globalThis.n = (globalThis.n || 0); cso.export('spin', () => { for (;;) {} }); cso.export('ok', () => 'fine');",
    'resources/stuck/resource.json': '{}',
    'resources/stuck/server.js': 'for (;;) {}',
  });
  try {
    assert.equal(r.manager.start('loop'), true);
    assert.throws(() => r.manager.exports.loop.spin(), /ran longer than 200 ms/);
    assert.equal(r.manager.stateOf('loop'), 'error');
    assert.match(r.manager.list().find((x) => x.name === 'loop').error, /hung/);
    await wait(1300);
    assert.equal(r.manager.stateOf('loop'), 'started', 'started again after a second');
    assert.equal(r.manager.exports.loop.ok(), 'fine');
    const t0 = Date.now();
    assert.equal(r.manager.start('stuck'), false);
    assert.ok(Date.now() - t0 < 15_000);
    assert.match(r.manager.list().find((x) => x.name === 'stuck').error, /longer than/);
  } finally { await r.close(); }
});

test('runtime: timers belong to the resource and stop with it', async () => {
  const r = rig({
    'resources/t/resource.json': '{}',
    'resources/t/server.js': "globalThis.ticks = 0; setInterval(() => { globalThis.ticks++; cso.state.global.set('ticks', globalThis.ticks); }, 10);",
  });
  try {
    r.manager.start('t');
    await wait(80);
    r.manager.stop('t');
    const at = r.server.globalState.get('ticks');
    assert.ok(at >= 2, `ticked ${at}`);
    await wait(60);
    assert.equal(r.server.globalState.get('ticks'), at, 'no ticks after stop');
  } finally { await r.close(); }
});
