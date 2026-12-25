// Players who arrive while the server is still starting.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createServer } from '../src/core/server.mjs';
import { createContentStore } from '../src/content/manifest.mjs';
import { loadConfig } from '../src/config.mjs';
import { startHost } from '../src/app.mjs';
import { client, fakeFetch, freeTcpPort, joinTicket, tmpDir, wait, SERVER } from './helpers.mjs';

const SECRET = 's'.repeat(43);
const later = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await wait(5); } }
async function join(port, sub, proto = 2) {
  const c = await client(port);
  c.send(proto === 2 ? { t: 'hello', proto: 2 } : { t: 'hello' });
  const hello = await c.next();
  if (!hello) return { c, hello };
  c.send({ t: 'join', ticket: joinTicket({ sub, name: `P${sub}`, nonce: hello.nonce }) });
  return { c, hello, welcome: await c.next() };
}

test('while the mods are read: the port answers status, players wait, and then get the real mods', async () => {
  const dir = tmpDir(), scan = later(), lines = [];
  fs.writeFileSync(path.join(dir, 'a.meta'), '<a/>');
  const store = createContentStore({ modsDir: dir });
  const content = { ...store, scan: async () => { await scan.p; return store.scan(); } };
  const s = createServer({ serverId: SERVER, secret: SECRET, fetch: fakeFetch(), heartbeatMs: 0, content, perIp: 50, helloTimeoutMs: 300, scanNoticeMs: 20, gameplay: { enabled: false }, log: (l) => lines.push(l) });
  const port = await freeTcpPort(), listening = s.listen(port, '127.0.0.1');
  try {
    await until(() => s.tcp.listening);
    const ping = await client(port); ping.send({ t: 'status' });
    assert.equal((await ping.next()).serverId ?? SERVER, SERVER);
    // One who never sees it ready is let go after the handshake timeout, like any handshake that takes too long.
    assert.equal((await join(port, 1)).hello, null);
    const v2 = join(port, 2), v1 = join(port, 3, 1), gone = await client(port);
    gone.send({ t: 'hello', proto: 2 }); await wait(50); gone.end();
    assert.equal(s.players.size, 0);
    assert.ok(lines.some((l) => /mods: still reading the files after \d+ s/.test(l)));
    scan.go(); await listening;
    const a = await v2, b = await v1;
    assert.ok(store.stats().hash); assert.equal(a.hello.modsHash, store.stats().hash);
    assert.equal(a.welcome.t, 'welcome'); assert.equal(b.welcome.t, 'welcome');
    const n = lines.length; await wait(60); assert.equal(lines.filter((l) => /still reading/.test(l)).length, lines.slice(0, n).filter((l) => /still reading/.test(l)).length);
    assert.equal(s.players.size, 2);
    a.c.end(); b.c.end();
  } finally { scan.go(); await s.close(); }
});

test('a scan that fails still lets players in', async () => {
  const content = { ...createContentStore(), scan: async () => { throw new Error('disk'); } };
  const s = createServer({ serverId: SERVER, secret: SECRET, fetch: fakeFetch(), heartbeatMs: 0, content, gameplay: { enabled: false } });
  const { port } = await s.listen(0, '127.0.0.1');
  try { const a = await join(port, 1); assert.equal(a.welcome.t, 'welcome'); a.c.end(); } finally { await s.close(); }
});

// A blank PNG.
function png(w, h) {
  const chunk = (type, d) => { const b = Buffer.concat([Buffer.from(type), d]), n = Buffer.alloc(4), c = Buffer.alloc(4); n.writeUInt32BE(d.length); c.writeUInt32BE(zlib.crc32(b)); return Buffer.concat([n, b, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc((w * 3 + 1) * h))), chunk('IEND', Buffer.alloc(0))]);
}

test('an icon upload that never answers holds up nothing, and resources see the very first player', async () => {
  const dir = tmpDir(), upload = later();
  fs.writeFileSync(path.join(dir, 'server-icon.png'), png(64, 64));
  fs.mkdirSync(path.join(dir, 'resources/greeter'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'resources/greeter/resource.json'), '{"main":"s.js"}');
  fs.writeFileSync(path.join(dir, 'resources/greeter/s.js'), "cso.onPlayerJoin((p) => cso.emitNet(p.id, 'inv:load', { money: 5 }));");
  const port = await freeTcpPort();
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ name: 'T', serverId: SERVER, secret: SECRET, host: '127.0.0.1', port, httpPort: 0, maxConnectionsPerIp: 50, udpStatus: false, admin: { enabled: false }, gameplay: { enabled: false } }));
  const { config } = loadConfig({ dir, env: {} });
  const fetch = fakeFetch({ '/cso/servers/image/icon': async () => { await upload.p; return { ok: true, status: 200 }; } });
  const starting = startHost(config, { fetch, env: {} });
  let first = null;   // a client that tries from the first moment on
  for (let i = 0; i < 200 && !first; i++) first = await join(port, 9).catch(() => wait(5));
  const host = await Promise.race([starting, wait(3000)]);
  try {
    assert.ok(host, 'started without the upload');
    assert.equal(first.welcome.t, 'welcome');
    assert.equal((await first.c.until('ev')).name, 'inv:load');
    assert.equal(host.images, null);
    upload.go();
    await until(() => host.images);
    assert.equal(host.images.icon, 'uploaded');
    first.c.end();
  } finally { upload.go(); await (await starting).close(); }
});
