// What the server sends leaves in one write per player and turn of the event loop, in order, and none of it is lost when
// the connection is closed in that same turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.mjs';
import { SERVER, fakeFetch, joinTicket, client, wait } from './helpers.mjs';

async function start() {
  const srv = createServer({ serverId: SERVER, secret: 's'.repeat(43), fetch: fakeFetch(), heartbeatMs: 0, perIp: 50 });
  const { port } = await srv.listen(0, '127.0.0.1');
  const join = async (sub, name) => {
    const c = await client(port);
    c.send({ t: 'hello', proto: 2 });
    const { nonce } = await c.until('hello');
    c.send({ t: 'join', ticket: joinTicket({ sub, name, nonce }) });
    await c.until('welcome');
    return { c, conn: srv.players.get(sub).conn };
  };
  return { srv, join };
}
// Counts the writes a socket hands to the system.
function countWrites(conn) {
  const n = { writes: 0 };
  for (const k of ['_write', '_writev']) { const f = conn[k]; conn[k] = function (...a) { n.writes++; return f.apply(this, a); }; }
  return n;
}
const rest = async (c) => { const all = []; for (let m; (m = await c.next());) all.push(m); return all; };

test('everything one player is sent in one turn is one write, in order, and does not wait for an ACK', async () => {
  const { srv, join } = await start();
  try {
    assert.equal(srv.tcp.noDelay, true, 'TCP_NODELAY is on for every player');
    const a = await join(1, 'Ann'), b = await join(2, 'Bo');
    await a.c.until('joined');
    const na = countWrites(a.conn), nb = countWrites(b.conn);
    srv.say('one'); srv.emitNet(1, 'two', 2); srv.say('three'); srv.emitNet(-1, 'four', 'é中🚗');
    assert.deepEqual([na.writes, nb.writes], [0, 0], 'held until the turn is over');
    const ev = (name, ...args) => ({ t: 'ev', name, args }), notice = (text) => ({ t: 'notice', text });
    assert.deepEqual([await a.c.next(), await a.c.next(), await a.c.next(), await a.c.next()], [notice('one'), ev('two', 2), notice('three'), ev('four', 'é中🚗')]);
    assert.deepEqual([await b.c.next(), await b.c.next(), await b.c.next()], [notice('one'), notice('three'), ev('four', 'é中🚗')]);
    assert.deepEqual([na.writes, nb.writes], [1, 1]);
    // The next turn is a write of its own.
    srv.say('five');
    assert.deepEqual(await a.c.next(), notice('five'));
    assert.equal(na.writes, 2);
    a.c.end(); b.c.end();
  } finally { await srv.close(); }
});

test('the last messages arrive when the connection closes in the same turn: kick, cut-off, shutdown', async () => {
  const { srv, join } = await start();
  try {
    const kicked = await join(1, 'Ann');
    srv.say('before the kick'); srv.kick(1, 'bye'); srv.say('after the kick');
    assert.deepEqual(await rest(kicked.c), [{ t: 'notice', text: 'before the kick' }, { t: 'kicked', reason: 'bye' }]);

    // Lines answered before one that gets the connection cut off, all in one packet.
    const cut = await join(2, 'Bo');
    cut.c.sock.write(`{"t":"ping"}\n{"t":"bucket"}\n${'x'.repeat(17_000)}\n`);
    assert.deepEqual(await rest(cut.c), [{ t: 'pong' }, { t: 'error', error: 'bucket-denied' }]);

    // A player who left in the meantime gets nothing and breaks nothing.
    const gone = await join(3, 'Cy');
    srv.say('held'); gone.conn.destroy(); srv.say('too late');
    await wait(20);
    assert.equal(srv.players.has(3), false);

    const last = await join(4, 'Di');
    srv.say('closing');
    const closed = srv.close();
    assert.deepEqual(await rest(last.c), [{ t: 'notice', text: 'closing' }]);
    await closed;
  } finally { await srv.close().catch(() => {}); }
});

test('a long turn or a player who stopped reading holds back at most one full buffer', async () => {
  const { srv, join } = await start();
  try {
    const a = await join(1, 'Ann'), slow = await join(2, 'Slow');
    await a.c.until('joined');
    slow.c.sock.pause();
    const pad = 'x'.repeat(8000), count = 400, before = a.conn.bytesWritten;
    let most = 0;
    for (let i = 0; i < count; i++) {
      srv.emitNet(-1, 'n', i, pad);
      for (const { conn } of [a, slow]) if (conn.writableCorked) most = Math.max(most, conn.writableLength);
    }
    assert.ok(most > 0 && most <= slow.conn.writableHighWaterMark, `held ${most}`);
    assert.ok(a.conn.bytesWritten > before, 'the first part went out during the turn');
    slow.c.sock.resume();
    for (const { c } of [a, slow]) for (let i = 0; i < count; i++) assert.equal((await c.until('ev')).args[0], i);
    a.c.end(); slow.c.end();
  } finally { await srv.close(); }
});
