// The account server's signing keys when several players join at once and nothing is cached yet (a first start).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/core/server.mjs';
import { createKeyStore } from '../src/lan/identity.mjs';
import { client, fakeFetch, joinTicket, signToken, nowS, wait, KID, SERVER } from './helpers.mjs';

// A key download that takes ms. n(): how many were started.
function slowKeys(ms, plain = fakeFetch()) {
  let n = 0;
  return { fetch: async (url, opts) => { if (url.endsWith('/cso/keys')) { n++; await wait(ms); } return plain(url, opts); }, n: () => n };
}

test('a first start: everyone who joins while the keys are on their way gets in, with one download', async () => {
  const keys = slowKeys(60);
  const srv = createServer({ serverId: SERVER, secret: 'k'.repeat(43), fetch: keys.fetch, heartbeatMs: 0, perIp: 50, gameplay: { enabled: false } });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const join = async (sub, kid) => {
      const c = await client(port);
      c.send({ t: 'hello', proto: 2 });
      const { nonce } = await c.until('hello');
      const claims = { v: 1, kid, iss: 'cso', aud: SERVER, iat: nowS(), exp: nowS() + 60, staff: null, muted: false, sub, name: `P${sub}`, nonce };
      c.send({ t: 'join', ticket: kid === KID ? joinTicket({ sub, name: `P${sub}`, nonce }) : signToken('cso-join:v1.', claims) });
      const m = await c.next();
      return { c, got: m.t === 'error' ? m.error : m.t };
    };
    // Made-up key ids among them, the first one included.
    const all = await Promise.all(Array.from({ length: 32 }, (_, i) => join(100 + i, i % 4 ? KID : `made-up-${i}`)));
    assert.deepEqual(all.map((x) => x.got), Array.from({ length: 32 }, (_, i) => (i % 4 ? 'welcome' : 'signature')));
    assert.equal(keys.n(), 1);
    for (const x of all) x.c.end();
  } finally { await srv.close(); }
});

test('made-up key ids: one download per 30 s at most, and players with a known key never wait for it', async () => {
  let t = 1e12;
  const keys = slowKeys(50), ks = createKeyStore({ fetch: keys.fetch, nowMs: () => t });
  assert.ok(await ks.keyFor(KID));
  t += 31_000;
  const forged = Promise.all(Array.from({ length: 200 }, (_, i) => ks.keyFor(`x${i}`)));
  const first = await Promise.race([forged.then(() => 'forged'), ks.keyFor(KID).then((k) => k && 'player')]);
  assert.equal(first, 'player');
  assert.ok((await forged).every((k) => k === null));
  for (let i = 0; i < 200; i++) assert.equal(await ks.keyFor(`y${i}`), null);
  assert.equal(keys.n(), 2);
});

test('a key download that hangs is given up, and the next join asks again', async () => {
  let n = 0;
  const plain = fakeFetch();
  const fetch = (url, opts) => (++n > 1 ? plain(url, opts) : new Promise((_, reject) => { const hold = setTimeout(() => {}, 5000); opts.signal.addEventListener('abort', () => { clearTimeout(hold); reject(opts.signal.reason); }); }));
  const ks = createKeyStore({ fetch, retryMs: 60 });
  assert.deepEqual(await Promise.all([ks.keyFor(KID), ks.keyFor(KID)]), [null, null]);
  await wait(70);
  assert.ok(await ks.keyFor(KID));
  assert.equal(n, 2);
});
