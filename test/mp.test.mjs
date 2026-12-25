// RAGE:MP compatibility: the `mp` namespace with real joined players: events, players pool, vehicles, colshapes
// entered and left from `pos` updates, dimensions, variables, world time/weather, conf.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lanHost, joinGuest, wait, untilEv, until } from './helpers.mjs';
import { Vector3 } from '../src/compat/mp/api.mjs';

const INDEX = `
const log = [];
globalThis.log = log;
mp.events.add('playerJoin', (player) => { log.push('join:' + player.name); player.setVariable('level', 3); });
mp.events.add({
  playerQuit: (player, exitType) => log.push('quit:' + player.name + ':' + exitType),
  playerChat: (player, text) => log.push('chat:' + text),
  packagesLoaded: () => log.push('loaded'),
  playerEnterColshape: (player, shape) => { log.push('enter:' + shape.id); player.outputChatBox('Welcome to the garage'); },
  playerExitColshape: (player, shape) => log.push('exit:' + shape.id),
  playerDimensionChange: (player, from, to) => log.push('dim:' + from + '>' + to),
});
mp.events.add('garage:spawn', (player, model) => {
  const v = mp.vehicles.new(model, new mp.Vector3(100, 200, 30), { heading: 90, numberPlate: 'CSO 1', dimension: player.dimension });
  player.call('garage:spawned', [v.id, v.numberPlate]);
});
mp.events.add('playerJoin', () => {});   // a second handler for the same event is fine
mp.events.addCommand('tp', (player, fullText, x, y) => { log.push('tp:' + fullText + ':' + x + ':' + y); });
const zone = mp.colshapes.newSphere(0, 0, 0, 10);
const box = mp.colshapes.newCuboid(1000, 1000, 0, 10, 10, 10);
mp.world.time.set(21, 30, 0);
mp.world.weather = 'rain';
module.exports = { zone, box };
globalThis.api = {
  players: () => mp.players.toArray().map((p) => [p.id, p.name, p.socialClub, p.dimension]),
  count: () => mp.players.length,
  inRange: (x, y, z, r) => { const out = []; mp.players.forEachInRange(new mp.Vector3(x, y, z), r, (p) => out.push(p.name)); return out; },
  inDim: (d) => { const out = []; mp.players.forEachInDimension(d, (p) => out.push(p.name)); return out; },
  setDim: (id, d) => { mp.players.at(id).dimension = d; },
  vars: (id) => [mp.players.at(id).getVariable('level'), mp.players.at(id).hasVariable('nope')],
  health: (id, v) => { const p = mp.players.at(id); p.health = v; return p.health; },
  vehicles: () => mp.vehicles.toArray().map((v) => [v.id, v.numberPlate, v.position.toArray(), v.dimension]),
  config: () => [mp.config.name, mp.config.maxplayers, mp.config.gamemode],
  callAll: () => mp.players.call('hello', ['all']),
  world: () => [mp.world.time.hour, mp.world.time.minute, mp.world.weather],
  zone: () => zone.id,
  broadcast: (t) => mp.players.broadcast(t),
  kick: (id) => mp.players.at(id).kick('bye'),
  joaat: () => mp.joaat('sportscar'),
};
`;

async function mpHost() {
  return lanHost({
    'packages/garage/index.js': INDEX,
    'client_packages/index.js': '// client',
    'conf.json': JSON.stringify({ name: 'MP Test', gamemode: 'freeroam-mp', maxplayers: 50, csharp: false, announce: true }),
  }, { flavor: 'cso+mp-api', name: 'MP Test', maxPlayers: 50 });
}
// Values from a resource's context have that context's prototypes; compare them as plain JSON.
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const api = (host) => new Proxy(host.resources.get('garage').sandbox.api, { get: (t, k) => (...a) => plain(t[k](...a)) });
const logOf = (host) => plain(host.resources.get('garage').sandbox.log);

test('Vector3 helpers', () => {
  const v = new Vector3(1, 2, 3);
  assert.deepEqual(v.add(new Vector3(1, 1, 1)).toArray(), [2, 3, 4]);
  assert.deepEqual(v.subtract(1).toArray(), [0, 1, 2]);
  assert.equal(new Vector3(3, 4, 0).length(), 5);
  assert.deepEqual(new Vector3({ x: 1, y: 0, z: 0 }).cross(new Vector3(0, 1, 0)).toArray(), [0, 0, 1]);
  assert.equal(new Vector3([1, 2, 3]).dot(v), 14);
});

test('mp.*: events, players, variables, vehicles, colshapes from pos, dimensions, world, conf.json', async () => {
  const host = await mpHost();
  const a = await joinGuest(host.addr.port, 'Ann');
  const b = await joinGuest(host.addr.port, 'Bob');
  try {
    assert.equal(host.resources.stateOf('garage'), 'started', host.lines.join('\n'));
    assert.ok(host.lines.some((l) => /announce is ignored/.test(l)), 'conf.json read; announce ignored');
    assert.deepEqual(api(host).config(), ['MP Test', 50, 'freeroam-mp']);
    assert.equal(api(host).joaat(), 0x879c07c6);
    assert.deepEqual(logOf(host).slice(0, 3), ['loaded', 'join:Ann', 'join:Bob']);
    assert.equal(api(host).count(), 2);
    assert.deepEqual(api(host).players().map((p) => p[2]), [`cso:${a.id}`, `cso:${b.id}`]);
    // setVariable -> state bags (replicated to the other player).
    assert.deepEqual(api(host).vars(a.id), [3, false]);
    assert.equal(host.server.stateBags.player(a.id).get('level'), 3);
    assert.equal(api(host).health(a.id, 55), 55);
    assert.equal(host.server.stateBags.player(a.id).get('mp:health'), 55);
    // A client event with the player first; player.call answers.
    a.c.send({ t: 'ev', name: 'garage:spawn', args: ['sportscar'] });
    const spawned = await untilEv(a.c, 'garage:spawned');
    const [vehId, plate] = spawned.args;
    assert.equal(plate, 'CSO 1');
    assert.deepEqual(api(host).vehicles(), [[vehId, 'CSO 1', [100, 200, 30], 0]]);
    assert.equal(host.server.world.get(vehId).kind, 'vehicle');
    // Reserved server events can't be faked by a client.
    a.c.send({ t: 'ev', name: 'playerJoin', args: [] });
    await wait(50);
    assert.equal(logOf(host).filter((l) => l.startsWith('join:')).length, 2);
    // Colshapes: enter and exit from pos updates; a cuboid too.
    a.c.send({ t: 'pos', x: 1, y: 1, z: 1 });
    assert.match((await a.c.until('notice')).text, /Welcome to the garage/);
    a.c.send({ t: 'pos', x: 50, y: 50, z: 1 });
    a.c.send({ t: 'pos', x: 1002, y: 998, z: 1 });
    const zone = api(host).zone();
    await until(() => logOf(host).includes(`enter:${zone + 1}`));
    assert.deepEqual(logOf(host).filter((l) => /^(enter|exit):/.test(l)), [`enter:${zone}`, `exit:${zone}`, `enter:${zone + 1}`]);
    assert.deepEqual(api(host).inRange(1000, 1000, 0, 10), ['Ann']);
    // Dimensions are routing buckets.
    api(host).setDim(b.id, 4);
    assert.deepEqual(await b.c.until('bucket'), { t: 'bucket', bucket: 4 });
    assert.deepEqual(api(host).inDim(4), ['Bob']);
    assert.ok(logOf(host).includes('dim:0>4'));
    // Commands and chat.
    a.c.send({ t: 'chat', text: '/tp 10 20' });
    a.c.send({ t: 'chat', text: 'hi all' });
    await until(() => logOf(host).includes('chat:hi all'));
    assert.ok(logOf(host).includes('tp:10 20:10:20'));
    // World time and weather in GlobalState.
    assert.deepEqual(api(host).world(), [21, 30, 'RAIN']);
    assert.deepEqual(host.server.globalState.get('time'), { hour: 21, minute: 30, second: 0 });
    // players.call reaches everyone; kick; quit event.
    api(host).callAll();
    assert.deepEqual((await untilEv(b.c, 'hello')).args, ['all']);
    api(host).kick(b.id);
    await until(() => logOf(host).includes('quit:Bob:disconnect'));
    // Stopping the package removes its vehicle and colshapes.
    host.resources.stop('garage');
    assert.equal(host.server.world.all().length, 0);
  } finally { a.c.end(); b.c.end(); await host.close(); }
});

test('client_packages are served as mods', async () => {
  const host = await mpHost();
  try {
    const man = await (await fetch(`${host.httpUrl()}/mods/manifest.json`)).json();
    assert.deepEqual(man.files.map((f) => f.path), ['client_packages/index.js']);
  } finally { await host.close(); }
});
