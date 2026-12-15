// Mods manifest scanning, path rules, and the content HTTP server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateModPath, createContentStore, manifestHash } from '../src/content/manifest.mjs';
import { createHttpServer, parseRange } from '../src/content/http.mjs';
import { tmpDir } from './helpers.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('path rules', () => {
  for (const ok of ['vehicles/handling.meta', 'a/b/c.ytd', 'optional/song.ogg', 'ui/index.html']) assert.equal(validateModPath(ok), null, ok);
  const bad = {
    '../etc/passwd.meta': 'traversal', 'a/../b.meta': 'traversal', 'a//b.meta': 'traversal', './a.meta': 'traversal',
    '/abs.meta': 'absolute', '\\win.meta': 'backslash', 'a\\b.meta': 'backslash', 'C:/x.meta': 'drive-letter', 'c:x.meta': 'drive-letter',
    'ctl\u0001.meta': 'control-chars', 'cheat.dll': 'forbidden-extension', 'run.SH': 'forbidden-extension', 'x.dll.meta': 'forbidden-extension',
    'readme.txt': 'extension', 'noext': 'extension', 'cafe\u0301.meta': 'not-nfc', '': 'empty',
  };
  for (const [p, why] of Object.entries(bad)) assert.equal(validateModPath(p), why, p);
});

test('scan: hashes, canonical manifest hash, rejected files, symlinks, case collisions', async () => {
  const root = tmpDir(), mods = path.join(root, 'mods'), outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(mods, 'vehicles'), { recursive: true });
  fs.mkdirSync(path.join(mods, 'optional'), { recursive: true });
  fs.mkdirSync(outside);
  const handling = Buffer.from('<handling/>');
  fs.writeFileSync(path.join(mods, 'vehicles', 'handling.meta'), handling);
  fs.writeFileSync(path.join(mods, 'optional', 'Song.ogg'), Buffer.alloc(1000, 7));
  fs.writeFileSync(path.join(mods, 'optional', 'song.OGG'), Buffer.alloc(10, 1));
  fs.writeFileSync(path.join(mods, 'cheat.dll'), 'MZ');
  fs.writeFileSync(path.join(mods, 'notes.txt'), 'hi');
  fs.writeFileSync(path.join(mods, '.DS_Store'), 'x');
  fs.writeFileSync(path.join(outside, 'secret.meta'), 'secret');
  fs.symlinkSync(path.join(outside, 'secret.meta'), path.join(mods, 'escape.meta'));
  fs.symlinkSync(path.join(mods, 'vehicles', 'handling.meta'), path.join(mods, 'inside.meta'));
  fs.symlinkSync(mods, path.join(mods, 'vehicles', 'loop'));
  const store = createContentStore({ modsDir: mods, serverId: 's0123456789abcdef' });
  const m = await store.scan();
  assert.deepEqual(m.files.map((f) => f.path), ['inside.meta', 'optional/Song.ogg', 'vehicles/handling.meta']);
  const h = m.files.find((f) => f.path === 'vehicles/handling.meta');
  assert.deepEqual(h, { path: 'vehicles/handling.meta', url: '/mods/files/vehicles/handling.meta', size: handling.length, sha256: sha(handling), side: 'client', required: true });
  assert.equal(m.files.find((f) => f.path === 'optional/Song.ogg').required, false);
  assert.equal(m.totalBytes, handling.length * 2 + 1000);
  const want = crypto.createHash('sha256').update(m.files.map((f) => `${f.path}\t${f.size}\t${f.sha256}\n`).join('')).digest('hex');
  assert.equal(m.hash, want);
  assert.equal(manifestHash([]), '');
  const reasons = Object.fromEntries(store.rejected().map((r) => [r.path, r.reason]));
  assert.equal(reasons['cheat.dll'], 'forbidden-extension');
  assert.equal(reasons['notes.txt'], 'extension');
  assert.equal(reasons['escape.meta'], 'symlink-escape');
  assert.match(reasons['optional/song.OGG'], /case-collision/);
  assert.equal(reasons['.DS_Store'], undefined, 'dotfiles are skipped quietly');
  assert.deepEqual(store.stats(), { count: 3, bytes: m.totalBytes, hash: m.hash, hasScripts: false });
  // Rescanning unchanged files gives the same hash.
  assert.equal((await store.scan()).hash, m.hash);
});

test('HTTP: manifest with CORS, file download with Range/ETag, traversal refused, /ping', async () => {
  const mods = path.join(tmpDir(), 'mods');
  fs.mkdirSync(path.join(mods, 'ui'), { recursive: true });
  const body = Buffer.from('0123456789abcdefghij');
  fs.writeFileSync(path.join(mods, 'ui', 'my file.json'), body);
  fs.writeFileSync(path.join(mods, 'run.sh'), 'echo');
  const content = createContentStore({ modsDir: mods, serverId: 's0123456789abcdef' });
  await content.scan();
  const http = createHttpServer({ content, health: () => ({ players: 0 }) });
  const { port } = await http.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const mr = await fetch(`${base}/mods/manifest.json`);
    assert.equal(mr.headers.get('access-control-allow-origin'), '*');
    const m = await mr.json();
    assert.equal(m.files.length, 1);
    assert.equal(m.files[0].url, '/mods/files/ui/my%20file.json');
    const full = await fetch(base + m.files[0].url);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), body);
    assert.equal(full.headers.get('etag'), `"${sha(body)}"`);
    assert.match(full.headers.get('cache-control'), /immutable/);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    const part = await fetch(base + m.files[0].url, { headers: { range: 'bytes=5-9' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 5-9/${body.length}`);
    assert.equal(await part.text(), '56789');
    assert.equal(await (await fetch(base + m.files[0].url, { headers: { range: 'bytes=-3' } })).text(), 'hij');
    assert.equal(await (await fetch(base + m.files[0].url, { headers: { range: 'bytes=15-' } })).text(), 'fghij');
    const bad = await fetch(base + m.files[0].url, { headers: { range: 'bytes=99-' } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${body.length}`);
    assert.equal((await fetch(base + m.files[0].url, { headers: { 'if-none-match': `"${sha(body)}"` } })).status, 304);
    for (const p of ['/mods/files/../package.json', '/mods/files/%2e%2e/%2e%2e/etc/passwd', '/mods/files/run.sh', '/mods/files/ui%5cmy%20file.json', '/mods/files/%E0%A4%A']) {
      assert.ok([400, 404].includes((await fetch(base + p)).status), p);
    }
    // A file changed after the scan is not served under the old hash.
    fs.writeFileSync(path.join(mods, 'ui', 'my file.json'), 'changed!');
    assert.equal((await fetch(base + m.files[0].url)).status, 503);
    const ping = await fetch(`${base}/ping`);
    assert.equal(ping.status, 204);
    assert.equal(ping.headers.get('access-control-allow-origin'), '*');
    assert.equal(ping.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, players: 0 });
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/mods/manifest.json`, { method: 'OPTIONS' })).status, 204);
  } finally { await http.close(); }
  assert.deepEqual(parseRange('bytes=0-', 10), { start: 0, end: 9 });
  assert.equal(parseRange('bytes=0-1,3-4', 10), null, 'multiple ranges: the whole file');
  assert.equal(parseRange('bytes=5-2', 10), 'bad');
});
