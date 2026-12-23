// World entities, colshapes, entity sync, state bags, routing buckets and the interest grid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { World, createEntitySync } from '../src/world/entities.mjs';
import { StateBags } from '../src/world/statebags.mjs';
import { Buckets } from '../src/world/buckets.mjs';
import { InterestGrid, cellOf, nearCells, nearPoints, neighbours } from '../src/world/interest.mjs';

test('interest grid: 500 m cells, 3x3 neighbourhood', () => {
  assert.equal(cellOf(0, 0), '0,0'); assert.equal(cellOf(-1, 499), '-1,0'); assert.equal(cellOf(1000, -501), '2,-2');
  assert.equal(neighbours('0,0').length, 9);
  const g = new InterestGrid();
  assert.deepEqual(g.update('a', 10, 10), { from: null, to: '0,0', moved: true });
  assert.equal(g.update('a', 20, 20).moved, false);
  g.update('b', 900, 900);
  g.update('c', 1600, 0);
  assert.deepEqual([...g.near(10, 10)].sort(), ['a', 'b']);
  assert.equal(g.interested('a', 'b'), true);
  assert.equal(g.interested('a', 'c'), false);
  g.remove('b');
  assert.deepEqual([...g.near(10, 10)], ['a']);
});

test('routing buckets', () => {
  const b = new Buckets(), seen = [];
  b.on('bucket', (e) => seen.push(e));
  assert.equal(b.get(1), 0);
  b.set(1, 5); b.set(1, 5); b.set(2, 5);
  assert.deepEqual(seen, [{ id: 1, from: 0, to: 5 }, { id: 2, from: 0, to: 5 }]);
  assert.deepEqual(b.in(5, [1, 2, 3]), [1, 2]);
  assert.equal(b.same(1, 2), true); assert.equal(b.same(1, 3), false);
  assert.throws(() => b.set(1, -1)); assert.throws(() => b.set(1, 1.5));
  b.set(1, 0);
  assert.equal(b.get(1), 0);
});

test('state bags: global, player, entity; JSON-only values; change listeners', () => {
  const s = new StateBags(), changes = [];
  const off = s.onChange('player:', (c) => changes.push(`${c.bag}.${c.key}=${JSON.stringify(c.value)}`));
  s.global.set('weather', 'rain');
  s.player(1).set('job', 'taxi', { from: 1 });
  s.player(1).set('secret', 42, { replicated: false });
  s.entity(9).set('fuel', 30);
  assert.deepEqual(s.snapshot('player:1'), { job: 'taxi' }, 'unreplicated keys stay on the server');
  assert.deepEqual(s.player(1).all(), { job: 'taxi', secret: 42 });
  assert.equal(s.player(1).get('secret'), 42);
  s.player(1).delete('job');
  assert.deepEqual(changes, ['player:1.job="taxi"', 'player:1.secret=42', 'player:1.job=undefined']);
  off();
  assert.throws(() => s.global.set('big', 'x'.repeat(5000)), /4096/);
  assert.throws(() => s.global.set('fn', () => 1), /JSON/);
  assert.throws(() => s.global.set('bad key!', 1), /key/);
  assert.throws(() => s.bag('nope'), /bag/);
  const obj = { a: 1 };
  s.global.set('obj', obj); obj.a = 2;
  assert.deepEqual(s.global.get('obj'), { a: 1 }, 'values are copied');
  s.remove('global');
  assert.equal(s.has('global'), true, 'the global bag stays');
});

test('entities: create/update/remove, colshape enter/exit, sync by bucket and distance', () => {
  const w = new World(), sent = [], events = [];
  const viewers = new Map([[1, { pos: { x: 0, y: 0 }, bucket: 0 }], [2, { pos: { x: 5000, y: 5000 }, bucket: 0 }], [3, { pos: { x: 0, y: 0 }, bucket: 4 }]]);
  const sync = createEntitySync(w, { viewerOf: (p) => viewers.get(p), send: (p, m) => sent.push([p, m.t, m.id ?? m.ent?.id]), players: () => [...viewers.keys()] });
  w.on('colshape:enter', (e) => events.push(['in', e.shape.id, e.player]));
  w.on('colshape:exit', (e) => events.push(['out', e.shape.id, e.player]));
  assert.throws(() => w.create({ kind: 'spaceship' }), /kind/);
  assert.throws(() => w.create({ kind: 'object', data: 'x'.repeat(5000) }), /data/);
  const car = w.create({ kind: 'vehicle', model: 'sportscar', x: 50, y: 50 });
  const blip = w.create({ kind: 'blip', x: 9000, y: 9000 });
  const zone = w.create({ kind: 'colshape', x: 0, y: 0, z: 0, radius: 10 });
  const tall = w.create({ kind: 'colshape', shape: 'cylinder', x: 100, y: 0, z: 0, radius: 5, height: 50 });
  assert.deepEqual(sent, [[1, 'ent+', car.id], [1, 'ent+', blip.id], [2, 'ent+', blip.id]], 'player 3 is in another bucket; colshapes are never sent');
  sent.length = 0;
  w.update(car.id, { x: 60, data: { color: 'red' } });
  assert.deepEqual(sent, [[1, 'ent~', car.id]]);
  sent.length = 0;
  w.update(car.id, { x: 4900, y: 4900 });   // drives to player 2
  assert.deepEqual(sent, [[1, 'ent-', car.id], [2, 'ent+', car.id]]);
  sent.length = 0;
  viewers.set(1, { pos: { x: 4800, y: 4800 }, bucket: 0 });
  sync.refresh(1);
  assert.deepEqual(sent, [[1, 'ent+', car.id]]);
  assert.deepEqual(sync.seenBy(1).sort(), [car.id, blip.id].sort());
  sent.length = 0;
  w.remove(car.id);
  assert.deepEqual(sent.sort(), [[1, 'ent-', car.id], [2, 'ent-', car.id]]);
  // Colshapes.
  w.playerMoved(1, { x: 3, y: 4, z: 0 }, 0);
  w.playerMoved(1, { x: 3, y: 4, z: 1 }, 0);
  w.playerMoved(3, { x: 0, y: 0, z: 0 }, 4);   // another bucket: not inside
  w.playerMoved(2, { x: 100, y: 2, z: 40 }, 0);
  w.playerMoved(2, { x: 100, y: 2, z: 60 }, 0);
  assert.deepEqual(w.playersIn(zone.id), [1]);
  w.playerGone(1);
  w.playerMoved(1, { x: 0, y: 0, z: 0 }, 0);
  w.remove(zone.id);
  assert.deepEqual(events, [['in', zone.id, 1], ['in', tall.id, 2], ['out', tall.id, 2], ['out', zone.id, 1], ['in', zone.id, 1], ['out', zone.id, 1]]);
  assert.deepEqual(World.wire(blip), { id: blip.id, kind: 'blip', model: '', x: 9000, y: 9000, z: 0, h: 0, bucket: 0, data: {} });
  sync.stop();
});

test('nearPoints is nearCells of the two cells; sees() matches seenBy()', () => {
  const at = [-1500, -1000.5, -1000, -500, -0.001, -0, 0, 499.999, 500, 999, 1000, 1500, 1e12, 1e300];
  for (const ax of at) for (const bx of at) for (const [ay, by] of [[0, 0], [0, 999], [0, 1000], [-1, -501], [-1, -1001]])
    assert.equal(nearPoints(ax, ay, bx, by), nearCells(cellOf(ax, ay), cellOf(bx, by)), `${ax},${ay} ${bx},${by}`);
  const w = new World(), sync = createEntitySync(w, { viewerOf: () => ({ pos: { x: 0, y: 0 }, bucket: 0 }), send() {}, players: () => [1] });
  const near = w.create({ kind: 'object', x: 10 }), far = w.create({ kind: 'object', x: 5000 });
  assert.deepEqual([sync.sees(1, near.id), sync.sees(1, far.id), sync.sees(2, near.id)], [true, false, false]);
  assert.deepEqual(sync.seenBy(1), [near.id]);
});
