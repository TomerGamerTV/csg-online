// The hang watchdog on Lua resources: a runaway loop in an export, and one in a thread after a Wait, are cut off, and the
// resource is stopped and started again with a fresh state; a loop at the top of a file fails the start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lanHost, until } from './helpers.mjs';

test('FiveM Lua: a runaway export or thread is cut off and the resource starts again', async () => {
  const host = await lanHost({
    'resources/loop/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.lua'",
    'resources/loop/server.lua': `
      local calls = 0
      exports('count', function() calls = calls + 1 return calls end)
      exports('spin', function() while true do end end)
      exports('spinLater', function()
        Citizen.CreateThread(function() Wait(10) local n = 0 while true do n = n + 1 end end)
        return 'started'
      end)
    `,
    'resources/stuck/fxmanifest.lua': "fx_version 'cerulean'\nserver_script 'server.lua'",
    'resources/stuck/server.lua': 'local n = 0\nwhile true do n = n + 1 end',
  }, { flavor: 'cso+cfx-api', resources: { hangTimeoutMs: 300, startTimeoutMs: 600 } });
  const { loop } = host.resources.exports;
  const state = () => host.resources.stateOf('loop');
  const hangs = () => host.lines.filter((l) => /loop: a call ran longer than 300 ms/.test(l)).length;
  try {
    assert.equal(state(), 'started', host.lines.join('\n'));
    assert.equal(host.resources.stateOf('stuck'), 'error');
    assert.match(host.resources.list().find((r) => r.name === 'stuck').error, /longer than 600 ms while starting/);
    assert.equal(loop.count(), 1);
    assert.equal(loop.count(), 2);

    assert.throws(() => loop.spin(), /ran longer than 300 ms/);
    assert.equal(state(), 'error');
    await until(() => state() === 'started');
    assert.equal(loop.count(), 1, 'a fresh Lua state');

    assert.equal(loop.spinLater(), 'started');
    await until(() => state() === 'error');
    assert.equal(hangs(), 2, host.lines.join('\n'));
    await until(() => state() === 'started');
  } finally { await host.close(); }
});
