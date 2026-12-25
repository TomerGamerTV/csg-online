// Mod downloads that break off, that can't be read, and several on one connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createContentStore } from '../src/content/manifest.mjs';
import { createHttpServer } from '../src/content/http.mjs';
import { tmpDir, wait } from './helpers.mjs';

async function host(files) {
  const dir = tmpDir();
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const content = createContentStore({ modsDir: dir });
  await content.scan();
  const h = createHttpServer({ content });
  const { port } = await h.listen(0, '127.0.0.1');
  // This process's open files in dir (the client doesn't open any).
  const open = () => fs.readdirSync('/proc/self/fd').filter((f) => { try { return fs.readlinkSync(`/proc/self/fd/${f}`).startsWith(dir); } catch { return false; } }).length;
  const allClosed = async () => { for (let i = 0; i < 100 && open(); i++) await wait(20); return open(); };
  return { h, dir, port, open, allClosed };
}

test('a download that breaks off closes its file, a Range request too', { skip: process.platform !== 'linux' }, async () => {
  const { h, port, open, allClosed } = await host({ 'big.ytd': Buffer.alloc(30e6) });
  try {
    let most = 0;
    for (const headers of [{}, {}, { range: 'bytes=1000-' }, { range: 'bytes=5-29000000' }]) {
      await new Promise((r) => { const q = http.get({ port, path: '/mods/files/big.ytd', agent: false, headers }, (m) => m.once('data', () => { most = Math.max(most, open()); q.destroy(); r(); })); q.on('error', () => {}); });
    }
    assert.ok(most > 0, 'the check sees open files');
    // Gone before the first byte.
    await new Promise((r) => { const q = http.get({ port, path: '/mods/files/big.ytd', agent: false }); q.on('error', () => {}); q.on('finish', () => { q.destroy(); r(); }); });
    assert.equal(await allClosed(), 0);
  } finally { await h.close(); }
});

test('whole files and ranges one after another on one connection arrive intact', async () => {
  const a = crypto.randomBytes(3e6), b = crypto.randomBytes(70_000);
  const { h, port } = await host({ 'a.ytd': a, 'b.yft': b, 'empty.meta': '' });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 }), ports = new Set();
  const get = (file, range, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ port, method, path: `/mods/files/${file}`, agent, headers: range ? { range } : {} }, (m) => { ports.add(m.socket.localPort); const d = []; m.on('data', (x) => d.push(x)); m.on('end', () => resolve({ status: m.statusCode, body: Buffer.concat(d) })); m.on('error', reject); }).on('error', reject).end();
  });
  try {
    for (let i = 0; i < 3; i++) {
      assert.ok((await get('a.ytd')).body.equals(a));
      const r = await get('a.ytd', 'bytes=1000000-2999999');
      assert.equal(r.status, 206); assert.ok(r.body.equals(a.subarray(1e6)));
      assert.equal((await get('b.yft', null, 'HEAD')).body.length, 0);
      assert.ok((await get('b.yft', 'bytes=-10')).body.equals(b.subarray(-10)));
      assert.equal((await get('empty.meta')).status, 200);
      assert.ok((await get('b.yft')).body.equals(b));
    }
    assert.equal(ports.size, 1, 'one connection for all of them');
  } finally { agent.destroy(); await h.close(); }
});

test('a file that can\'t be read drops that download and the server goes on', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const { h, dir, port } = await host({ 'locked.ytd': Buffer.alloc(1e6), 'fine.ytd': Buffer.alloc(10, 1) });
  const url = (f) => `http://127.0.0.1:${port}/mods/files/${f}`;
  try {
    fs.chmodSync(path.join(dir, 'locked.ytd'), 0);
    await assert.rejects(fetch(url('locked.ytd')).then((r) => r.arrayBuffer()));
    assert.equal((await (await fetch(url('fine.ytd'))).arrayBuffer()).byteLength, 10);
  } finally { await h.close(); }
});
