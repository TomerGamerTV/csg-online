// FiveM-format resources written in Lua: a multi-file resource (shared config, two server files) with net events,
// `source`, threads with Wait, commands, state bags, json, vectors, exports between Lua and JavaScript resources
// (both ways) and between two Lua resources, and the hang watchdog stopping runaway Lua loops at top level, in a
// handler, and inside a thread after a Wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lanHost, joinGuest, wait, untilEv } from './helpers.mjs';

const FILES = {
  // A JavaScript resource the Lua one depends on.
  'resources/[eco]/bank/fxmanifest.lua': "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'server.js'",
  'resources/[eco]/bank/server.js': `
    const balances = {};
    exports('balance', (src) => balances[src] ?? 1000);
    exports('charge', (src, n) => { balances[src] = (balances[src] ?? 1000) - n; return balances[src]; });
    exports('garageCount', () => exports.garage.count());
    exports('nearestFromJs', (x, y, z) => exports.garage.nearest(x, y, z));
  `,
  // A Lua library resource.
  'resources/lualib/fxmanifest.lua': "fx_version 'cerulean'\ngame 'gta5'\nlua54 'yes'\nserver_script 'lib.lua'",
  'resources/lualib/lib.lua': `
    exports('pair', function(a) return a, a * 2, { k = 'v', list = { 1, 2, 3 } } end)
    exports('greet', function(name) return ('hello %s'):format(name) end)
  `,
  // The resource under test.
  'resources/garage/fxmanifest.lua': `
    fx_version 'cerulean'
    game 'gta5'
    lua54 'yes'
    shared_script 'config.lua'
    server_scripts { 'server/utils.lua', 'server/main.lua' }
    client_script 'client.lua'
    dependencies { 'bank', 'lualib' }
  `,
  'resources/garage/config.lua': `
    Config = {}
    Config.Price = 400
    Config.Spots = { vector3(1.0, 2.0, 3.0), vector3(10.0, 0.0, 0.0) }
  `,
  'resources/garage/server/utils.lua': `
    Utils = {}
    function Utils.dist(a, b) return #(a - b) end
    function Utils.fmt(n) return string.format('$%d', n) end
  `,
  'resources/garage/server/main.lua': `
    local garages = {}
    local ticks = 0

    RegisterNetEvent('garage:store')
    AddEventHandler('garage:store', function(plate, props)
      local src = source
      local balance = exports.bank:balance(src)
      if balance < Config.Price then
        TriggerClientEvent('garage:denied', src, 'need ' .. Utils.fmt(Config.Price))
        return
      end
      exports['bank']:charge(src, Config.Price)
      garages[plate] = { owner = src, props = props }
      Player(src).state:set('lastPlate', plate, true)
      TriggerClientEvent('garage:stored', src, plate, json.encode(props), GetPlayerName(src))
    end)

    RegisterNetEvent('garage:wait', function(ms)
      local src = source
      Wait(ms)
      TriggerClientEvent('garage:waited', src, ms, source == src)
    end)

    RegisterNetEvent('garage:boom', function() local missing = nil; missing.field = 1 end)

    Citizen.CreateThread(function()
      while true do
        Wait(20)
        ticks = ticks + 1
        GlobalState.garageTicks = ticks
      end
    end)

    RegisterCommand('garages', function(source, args, raw)
      local n = 0
      for _ in pairs(garages) do n = n + 1 end
      GlobalState.garageCmd = { src = source, args = args, count = n, raw = raw }
    end, false)

    exports('count', function() local n = 0 for _ in pairs(garages) do n = n + 1 end return n end)
    exports('nearest', function(x, y, z)
      local best, bd = nil, math.huge
      for i, spot in ipairs(Config.Spots) do
        local d = Utils.dist(vector3(x, y, z), spot)
        if d < bd then best, bd = i, d end
      end
      return best, bd
    end)
    exports('fromLua', function()
      local a, b, c = exports.lualib:pair(21)
      return { a = a, b = b, k = c.k, n = #c.list, greet = exports.lualib:greet('Ann') }
    end)
    exports('misc', function()
      local v = vector3(1, 2, 3) + vector3(1, 1, 1) * 2
      local p = promise.new()
      SetTimeout(5, function() p:resolve('later') end)
      return {
        vec = tostring(v), typ = type(v), x = v.x, len = #vector2(3, 4),
        json = json.encode({ list = { 1, 2 }, empty = {}, nested = { ok = true } }),
        decoded = json.decode('{"a":[1,2,{"b":null}],"c":1.5}').a[2],
        conv = GetConvar('garage_mode', 'none'),
        dup = IsDuplicityVersion(), res = GetCurrentResourceName(),
        ids = #GetPlayerIdentifiers(GetPlayers()[1] or -1),
        gs = GlobalState.garageStarted,
      }
    end)
    exports('awaitTest', function()
      CreateThread(function()
        local p = promise.new()
        SetTimeout(10, function() p:resolve(42) end)
        GlobalState.awaited = Citizen.Await(p)
      end)
    end)
    exports('spin', function() while true do end end)
    exports('spinLater', function()
      Citizen.CreateThread(function() Wait(10) local n = 0 while true do n = n + 1 end end)
      return 'started'
    end)

    AddEventHandler('onResourceStart', function(name)
      if name == GetCurrentResourceName() then GlobalState.garageStarted = true end
    end)
    print('garage loaded', #Config.Spots)
  `,
  'resources/garage/client.lua': '-- client side',
  'resources/stuck/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.lua'",
  'resources/stuck/server.lua': 'local n = 0\nwhile true do n = n + 1 end',
  'resources/syntax/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.lua'",
  'resources/syntax/server.lua': 'local x = = 1',
};

test('FiveM Lua: a multi-file resource with events, threads, commands, state, json, vectors and exports', async () => {
  const host = await lanHost(FILES, { flavor: 'cso+cfx-api', convars: { garage_mode: 'valet' }, resources: { hangTimeoutMs: 300, startTimeoutMs: 600 } });
  const ex = host.resources.exports;
  const a = await joinGuest(host.addr.port, 'Ann');
  try {
    const state = (n) => host.resources.stateOf(n);
    assert.equal(state('bank'), 'started');
    assert.equal(state('lualib'), 'started');
    assert.equal(state('garage'), 'started', host.lines.join('\n'));
    assert.ok(host.lines.some((l) => /\[garage\] garage loaded\t2/.test(l)), 'print goes to the log');
    assert.equal(host.server.globalState.get('garageStarted'), true, 'onResourceStart');
    // Bad Lua: a syntax error fails the start with file and line; a top-level loop is cut off.
    assert.equal(state('syntax'), 'error');
    assert.match(host.resources.list().find((r) => r.name === 'syntax').error, /syntax\/server\.lua:1: unexpected symbol near '='/);
    assert.equal(state('stuck'), 'error');
    assert.match(host.resources.list().find((r) => r.name === 'stuck').error, /longer than 600 ms while starting/);

    // Net events with source, JS exports called from Lua (colon and bracket forms), state bags, json.
    a.c.send({ t: 'ev', name: 'garage:store', args: ['ABC123', { color: 'red' }] });
    assert.deepEqual((await untilEv(a.c, 'garage:stored')).args, ['ABC123', '{"color":"red"}', 'Ann']);
    assert.equal(host.server.stateBags.player(a.id).get('lastPlate'), 'ABC123');
    a.c.send({ t: 'ev', name: 'garage:store', args: ['XYZ', { color: 'blue' }] });
    await untilEv(a.c, 'garage:stored');
    a.c.send({ t: 'ev', name: 'garage:store', args: ['NOPE', {}] });
    assert.deepEqual((await untilEv(a.c, 'garage:denied')).args, ['need $400']);
    assert.equal(ex.bank.balance(a.id), 200);

    // A handler that Waits keeps its own `source`.
    a.c.send({ t: 'ev', name: 'garage:wait', args: [30] });
    assert.deepEqual((await untilEv(a.c, 'garage:waited')).args, [30, true]);

    // Errors in handlers are logged with file and line; the resource keeps running.
    a.c.send({ t: 'ev', name: 'garage:boom', args: [] });
    await wait(50);
    assert.ok(host.lines.some((l) => /SCRIPT ERROR: garage\/server\/main\.lua:\d+: attempt to index a nil value \(local 'missing'\)/.test(l)), host.lines.join('\n'));
    assert.equal(state('garage'), 'started');

    // A thread with Wait ticks.
    const t0 = host.server.globalState.get('garageTicks') || 0;
    await wait(150);
    assert.ok(host.server.globalState.get('garageTicks') >= t0 + 3, 'the thread keeps running');

    // RegisterCommand: chat (with source) and console (source 0).
    a.c.send({ t: 'chat', text: '/garages a b' });
    await wait(60);
    assert.deepEqual(host.server.globalState.get('garageCmd'), { src: a.id, args: ['a', 'b'], count: 2, raw: 'garages a b' });
    host.resources.runConsoleCommand('garages');
    assert.equal(host.server.globalState.get('garageCmd').src, 0);

    // Exports: JS -> Lua, JS -> Lua -> (vectors), Lua -> Lua with several results and tables.
    assert.equal(ex.garage.count(), 2);
    assert.equal(ex.bank.garageCount(), 2);
    assert.equal(ex.garage.nearest(9, 0, 0), 2);
    assert.equal(ex.bank.nearestFromJs(1, 2, 3), 1);
    assert.deepEqual(ex.garage.fromLua(), { a: 21, b: 42, k: 'v', n: 3, greet: 'hello Ann' });
    const misc = ex.garage.misc();
    assert.equal(misc.vec, 'vector3(3.0, 4.0, 5.0)');
    assert.equal(misc.typ, 'vector3');
    assert.equal(misc.x, 3);
    assert.equal(misc.len, 5);
    assert.deepEqual(JSON.parse(misc.json), { list: [1, 2], empty: [], nested: { ok: true } });
    assert.equal(misc.decoded, 2);
    assert.equal(misc.conv, 'valet');
    assert.equal(misc.dup, true);
    assert.equal(misc.res, 'garage');
    assert.equal(misc.ids, 2);
    assert.equal(misc.gs, true);
    ex.garage.awaitTest();
    await wait(80);
    assert.equal(host.server.globalState.get('awaited'), 42, 'Citizen.Await on a promise');

    // The watchdog: a runaway export is cut off, the resource stopped and started again.
    const before = host.lines.length;
    assert.throws(() => ex.garage.spin(), /ran longer than 300 ms/);
    assert.equal(state('garage'), 'error');
    await wait(1300);
    assert.equal(state('garage'), 'started', 'started again');
    assert.equal(ex.garage.count(), 0, 'a fresh Lua state');
    // A loop inside a thread, after a Wait (so not inside any JS call the vm timeout could see).
    assert.equal(ex.garage.spinLater(), 'started');
    await wait(700);
    assert.ok(host.lines.slice(before).filter((l) => /garage: a call ran longer than 300 ms/.test(l)).length >= 2, host.lines.slice(before).join('\n'));
    await wait(1000);
    assert.equal(state('garage'), 'started', 'started again after the thread hang too');

    // Stopping the resource stops its threads.
    host.resources.stop('garage');
    const at = host.server.globalState.get('garageTicks');
    await wait(100);
    assert.equal(host.server.globalState.get('garageTicks'), at, 'no ticks after stop');
  } finally { a.c.end(); await host.close(); }
});
