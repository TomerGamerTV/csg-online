// What a clean stop saves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../src/server.mjs';
import { SERVER, fakeFetch, joinTicket, client, tmpDir, wait } from './helpers.mjs';

test('a clean stop saves the session of players still online, once, next to one who left before', async () => {
  const dir = tmpDir();
  const srv = createServer({ serverId: SERVER, secret: 's'.repeat(43), fetch: fakeFetch(), heartbeatMs: 0, perIp: 50, dataDir: dir });
  const { port } = await srv.listen(0, '127.0.0.1');
  const join = async (sub, name) => {
    const c = await client(port);
    c.send({ t: 'hello', proto: 2 });
    const { nonce } = await c.until('hello');
    c.send({ t: 'join', ticket: joinTicket({ sub, name, nonce }) });
    await c.until('welcome');
    srv.players.get(sub).joinedAt -= 90_000;   // on for a minute and a half
    return c;
  };
  const left = [];
  srv.onPlayerLeave((x) => { left.push(x.id); srv.moderation.setPlayerData(x.id, 'left', true); });
  const a = await join(1, 'Ann'), b = await join(2, 'Bo');
  (await join(3, 'Cy')).end();
  while (srv.players.has(3)) await wait(5);
  await srv.close();
  await wait(50);
  assert.deepEqual([...left].sort(), [1, 2, 3], 'each player leaves once');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'players.json'), 'utf8'));
  for (const sub of [1, 2, 3]) {
    assert.ok(Math.abs(srv.moderation.player(sub).playtimeSecs - 90) <= 2, `${sub} counted once`);
    assert.ok(Math.abs(saved[sub].playtimeSecs - 90) <= 2, `${sub} saved`);
    assert.equal(saved[sub].data.left, true, 'what a leave handler stores is saved too');
  }
  // Nobody is told that the others leave while their own connection closes.
  for (const c of [a, b]) for (let m; (m = await c.next());) assert.ok(m.t !== 'left' || m.player.id === 3, JSON.stringify(m));
});
