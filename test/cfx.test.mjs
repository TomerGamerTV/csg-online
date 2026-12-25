// FiveM compatibility: the query endpoints (/info.json, /players.json, /dynamic.json, /client), the UDP
// getinfo/getstatus responder, and the FiveM-style JavaScript API with real joined players.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { lanHost, joinGuest, wait, untilEv, until } from './helpers.mjs';
import { buildCfxReply, MAX_REPLY } from '../src/compat/cfx/endpoints.mjs';

const SERVER_JS = `
let lastHello = null;
RegisterNetEvent('shop:buy', (item, qty) => {
  const src = source;
  GlobalState.lastBuy = { src, item, qty, name: GetPlayerName(src) };
  TriggerClientEvent('shop:bought', src, item, qty * 2);
});
AddEventHandler('local:only', (x) => { GlobalState.localOnly = x; });
on('playerJoining', () => { Player(source).state.set('job', 'taxi', true); });
on('playerDropped', (reason) => { GlobalState.dropped = { src: source, reason }; });
const cookie = AddEventHandler('cancel:me', () => CancelEvent());
AddEventHandler('cancel:me', () => { GlobalState.sawCanceled = WasEventCanceled(); });
RegisterCommand('heal', (src, args, raw) => { GlobalState.healed = { src, args, raw }; }, false);
RegisterCommand('secret', (src) => { GlobalState.secret = src; }, true);
SetConvarReplicated('game_mode', 'heist');
exports('ids', (src) => GetPlayerIdentifiers(src));
exports('trigger', (name, ...a) => TriggerEvent(name, ...a));
exports('bucket', (src, b) => { SetPlayerRoutingBucket(src, b); return GetPlayerRoutingBucket(src); });
exports('players', () => GetPlayers());
exports('convar', (k, d) => GetConvar(k, d));
exports('convarInt', (k, d) => GetConvarInt(k, d));
exports('state', () => GlobalState.lastBuy);
exports('endpoint', (src) => GetPlayerEndpoint(src));
exports('resName', () => GetCurrentResourceName() + ':' + GetResourceState('shop') + ':' + GetResourceState('nope'));
exports('ped', (src) => GetEntityCoords(GetPlayerPed(src)));
exports('removeCancel', () => RemoveEventHandler(cookie));
`;

async function fxHost(extra = {}) {
  return lanHost({
    'resources/shop/fxmanifest.lua': "fx_version 'cerulean'\ngame 'gta5'\nauthor 'Test'\nserver_script 'server.js'\nclient_script 'client.js'",
    'resources/shop/server.js': SERVER_JS,
    'resources/shop/client.js': '// client',
  }, { flavor: 'cso+cfx-api', tags: ['racing', 'drift'], language: 'en', description: 'Fast cars', convars: { sv_projectName: 'Drift ^1Kings', db_password: 'hunter2', banner: 'x' }, ...extra });
}

test('FiveM endpoints: /info.json, /players.json, /dynamic.json, /client; always CSO-Server', async () => {
  const host = await fxHost();
  const g = await joinGuest(host.addr.port, 'Ann');
  try {
    const base = host.httpUrl();
    let r = await fetch(`${base}/info.json`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('server'), /^CSO-Server \d/);
    const info = await r.json();
    assert.match(info.server, /^CSO-Server \d+\.\d+\.\d+$/);
    assert.ok(!JSON.stringify(info).includes('FXServer'));
    assert.deepEqual(info.resources, ['shop']);
    assert.equal(info.vars.sv_projectName, 'Drift Kings', 'colour codes stripped');
    assert.equal(info.vars.sv_projectDesc, 'Fast cars');
    assert.equal(info.vars.tags, 'racing,drift');
    assert.equal(info.vars.sv_maxClients, '32');
    assert.equal(info.vars.game_mode, 'heist');
    assert.equal(info.vars.db_password, undefined, 'secret-looking convars are not published');
    r = await fetch(`${base}/players.json`);
    const players = await r.json();
    assert.equal(players.length, 1);
    assert.equal(players[0].name, 'Ann');
    assert.equal(players[0].id, g.id);
    assert.equal(players[0].identifiers[0], `cso:${g.id}`);
    assert.match(players[0].identifiers[1], /^license:[0-9a-f]{40}$/);
    assert.equal(players[0].endpoint, '127.0.0.0', 'addresses are masked');
    const dyn = await (await fetch(`${base}/dynamic.json`)).json();
    assert.deepEqual({ clients: dyn.clients, hostname: dyn.hostname, sv_maxclients: dyn.sv_maxclients }, { clients: 1, hostname: 'Test', sv_maxclients: '32' });
    r = await fetch(`${base}/client`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'method=initConnect&name=x&protocol=12' });
    const ic = await r.json();
    assert.match(ic.error, /Car Stealing Online community server/);
    assert.equal(ic.cso.port, host.addr.port);
    r = await fetch(`${base}/client`, { method: 'POST', body: 'method=getEndpoints' });
    assert.deepEqual(await r.json(), []);
    // The client script is downloadable; the server script is not.
    const man = await (await fetch(`${base}/mods/manifest.json`)).json();
    assert.deepEqual(man.files.map((f) => f.path), ['resources/shop/client.js']);
  } finally { g.c.end(); await host.close(); }
});

test('FiveM endpoints are off for a plain cso server', async () => {
  const host = await lanHost({}, {});
  try { assert.equal((await fetch(`${host.httpUrl()}/info.json`)).status, 404); } finally { await host.close(); }
});

test('UDP getinfo / getstatus: answers, challenge echo, size cap, rate limit', async () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ name: `Player number ${i}` }));
  const info = () => ({ hostname: '^2Green \\evil\\', clients: 200, maxClients: 256, gametype: 'Race', mapname: 'San Andreas', server: 'CSO-Server 1', players: many });
  const gi = buildCfxReply('getinfo xyz123', info).toString('latin1');
  assert.ok(gi.startsWith('\xff\xff\xff\xffinfoResponse\n'));
  assert.match(gi, /\\challenge\\xyz123/);
  assert.match(gi, /\\hostname\\Green evil/, 'codes and backslashes removed');
  const gs = buildCfxReply('getstatus', info);
  assert.ok(gs.length <= MAX_REPLY);
  assert.equal(buildCfxReply('rcon pass status', info), null);

  const host = await fxHost({ compat: { fivemQueryPort: 0 } });
  const sock = dgram.createSocket('udp4');
  try {
    const port = host.cfxQueryAddr.port;
    const replies = [];
    sock.on('message', (m) => replies.push(m.toString('latin1')));
    await new Promise((r) => sock.bind(0, '127.0.0.1', r));
    const send = (t) => sock.send(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from(t)]), port, '127.0.0.1');
    send('getinfo abc');
    await until(() => replies.length);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /infoResponse\n.*\\challenge\\abc.*\\hostname\\Test/);
    for (let i = 0; i < 30; i++) send('getinfo x');
    await wait(150);
    assert.ok(replies.length < 15, `rate limited (${replies.length})`);
  } finally { sock.close(); await host.close(); }
});

test('FiveM JS API: net events with source, client events, commands, identifiers, state bags, buckets, convars', async () => {
  const host = await fxHost();
  const a = await joinGuest(host.addr.port, 'Ann'), b = await joinGuest(host.addr.port, 'Bob');
  const ex = host.resources.exports.shop;
  try {
    // playerJoining set a player state; replicated convars reach joining players.
    assert.equal(host.server.stateBags.player(a.id).get('job'), 'taxi');
    assert.deepEqual((await untilEv(b.c, 'cso:convars')).args, [{ game_mode: 'heist' }]);
    // A client net event reaches RegisterNetEvent with `source`; TriggerClientEvent answers only that player.
    a.c.send({ t: 'ev', name: 'shop:buy', args: ['bread', 2] });
    assert.deepEqual(await untilEv(a.c, 'shop:bought'), { t: 'ev', name: 'shop:bought', args: ['bread', 4] });
    assert.deepEqual(ex.state(), { src: a.id, item: 'bread', qty: 2, name: 'Ann' });
    // A handler added with AddEventHandler only (not RegisterNetEvent) is not reachable from clients.
    a.c.send({ t: 'ev', name: 'local:only', args: ['hack'] });
    await wait(60);
    assert.equal(host.server.globalState.get('localOnly'), undefined);
    ex.trigger('local:only', 'ok');
    assert.equal(host.server.globalState.get('localOnly'), 'ok');
    // CancelEvent / WasEventCanceled, RemoveEventHandler.
    ex.trigger('cancel:me');
    assert.equal(host.server.globalState.get('sawCanceled'), true);
    ex.removeCancel();
    ex.trigger('cancel:me');
    assert.equal(host.server.globalState.get('sawCanceled'), false);
    // RegisterCommand: chat command with (source, args, raw); restricted ones need a role.
    a.c.send({ t: 'chat', text: '/heal 50 now' });
    await until(() => host.server.globalState.get('healed'));
    assert.deepEqual(host.server.globalState.get('healed'), { src: a.id, args: ['50', 'now'], raw: 'heal 50 now' });
    a.c.send({ t: 'chat', text: '/secret' });
    assert.match((await a.c.until('notice')).text, /Only this server's admins/);
    // Also a console command (source 0).
    const out = [];
    host.resources.runConsoleCommand('heal 1', (s) => out.push(s));
    assert.equal(host.server.globalState.get('healed').src, 0);
    // Identifiers: cso + stable per-server license; IP masked.
    const ids = ex.ids(a.id);
    assert.equal(ids[0], `cso:${a.id}`);
    assert.match(ids[1], /^license:[0-9a-f]{40}$/);
    assert.equal(ids.length, 2, 'no ip: identifier unless compat.exposeIp');
    assert.equal(ex.endpoint(a.id), '127.0.0.0');
    assert.deepEqual(ex.players().sort(), [String(a.id), String(b.id)].sort());
    // Convars from server.json and replicated convars.
    assert.equal(ex.convar('game_mode', ''), 'heist');
    assert.equal(ex.convar('sv_maxclients', ''), '32');
    assert.equal(ex.convar('missing', 'def'), 'def');
    assert.equal(ex.convarInt('sv_maxclients', 0), 32);
    // Routing buckets.
    assert.equal(ex.bucket(b.id, 7), 7);
    assert.deepEqual(await b.c.until('bucket'), { t: 'bucket', bucket: 7 });
    assert.equal(host.server.buckets.get(b.id), 7);
    // Player ped coordinates come from pos updates.
    a.c.send({ t: 'pos', x: 10, y: 20, z: 30 });
    await until(() => ex.ped(a.id)?.[0] === 10);
    assert.deepEqual(ex.ped(a.id), [10, 20, 30]);
    assert.equal(ex.resName(), 'shop:started:missing');
    // playerDropped with source.
    b.c.end();
    await until(() => host.server.globalState.get('dropped'));
    assert.equal(host.server.globalState.get('dropped').src, b.id);
  } finally { a.c.end(); b.c.end(); await host.close(); }
});
