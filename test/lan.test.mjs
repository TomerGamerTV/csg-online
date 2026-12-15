// LAN discovery: the UDP beacon and probe, the mDNS responder, the host identity and the key cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { createLanBeacon, LanBrowser, decodeBeacon, encodeBeacon } from '../src/lan/beacon.mjs';
import { createMdnsResponder, encodeMessage, parseMessage, TYPE, SERVICE } from '../src/lan/mdns.mjs';
import { loadOrCreateHostIdentity, createKeyStore, fingerprintOf } from '../src/lan/identity.mjs';
import { tmpDir, fakeFetch, KID, wait } from './helpers.mjs';

const freePort = () => new Promise((r) => { const s = dgram.createSocket('udp4'); s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const fields = (o = {}) => ({ sid: 'a1b2c3d4e5f60708', name: "Alice's LAN", motd: '&aFree roam', port: 7777, httpPort: 7778, players: 2, max: 16, build: 56, mode: 'freeroam', flavor: 'cso', pw: false, mods: 0, auth: 'online', plat: 'server', ...o });

test('beacon: periodic announcements reach a browser; the join address is the packet source', async () => {
  const listenPort = await freePort(), beaconPort = await freePort();
  const browser = new LanBrowser({ port: listenPort, host: '127.0.0.1', multicast: false, ttlMs: 300 });
  await browser.start();
  const beacon = createLanBeacon({ info: () => fields({ name: 'Lying "host": 6.6.6.6' }), port: beaconPort, host: '127.0.0.1', multicast: false, broadcast: false, targets: [`127.0.0.1:${listenPort}`], intervalMs: 50 });
  try {
    const got = new Promise((r) => browser.once('server', r));
    await beacon.start();
    const s = await got;
    assert.equal(s.sid, 'a1b2c3d4e5f60708');
    assert.equal(s.host, '127.0.0.1');
    assert.equal(s.port, 7777);
    assert.equal(browser.list().length, 1);
    await beacon.stop();
    await wait(400);
    assert.equal(browser.list().length, 0, 'gone after the TTL without beacons');
  } finally { await beacon.stop(); await browser.stop(); }
});

test('probe: CSOLAN1? gets the beacon straight back, at most once a second per peer', async () => {
  const listenPort = await freePort(), beaconPort = await freePort();
  const beacon = createLanBeacon({ info: () => fields(), port: beaconPort, host: '127.0.0.1', multicast: false, broadcast: false, intervalMs: 60_000 });
  await beacon.start();
  const browser = new LanBrowser({ port: listenPort, host: '127.0.0.1', multicast: false });
  await browser.start();
  try {
    let n = 0;
    browser.on('server', () => n++);
    browser.probe([`127.0.0.1:${beaconPort}`]);
    browser.probe([`127.0.0.1:${beaconPort}`]);
    await wait(150);
    assert.equal(n, 1, 'the second probe within a second is not answered');
    assert.equal(browser.list()[0].name, "Alice's LAN");
  } finally { await beacon.stop(); await browser.stop(); }
  assert.equal(decodeBeacon(Buffer.from('CSOLAN1\n{"v":1,"sid":"nothex"}')), null);
  assert.equal(decodeBeacon(Buffer.from('HELLO')), null);
  assert.ok(encodeBeacon(fields({ name: 'x'.repeat(500), motd: 'y'.repeat(500) })).length <= 1200, 'long fields are cut');
});

test('mDNS: answers PTR / SRV / TXT / A for _cso-lan._tcp.local', async () => {
  const port = await freePort();
  const r = createMdnsResponder({ port, addresses: () => ['192.168.1.20'], info: () => ({ sid: 'a1b2c3d4e5f60708', name: 'Couch Server', port: 7777, txt: { v: 1, sid: 'a1b2c3d4e5f60708', players: 2, max: 16, auth: 'online' } }) });
  const addr = await r.start();
  assert.ok(addr, 'bound');
  const q = dgram.createSocket('udp4');
  try {
    await new Promise((res) => q.bind(0, '127.0.0.1', res));
    const reply = new Promise((res) => q.once('message', (m) => res(parseMessage(m))));
    q.send(encodeMessage({ id: 4242, flags: 0, questions: [{ name: SERVICE, type: TYPE.PTR }] }), port, '127.0.0.1');
    const m = await reply;
    assert.equal(m.id, 4242, 'a one-shot query gets its id back');
    const by = (t) => m.answers.filter((a) => a.type === t);
    assert.equal(by(TYPE.PTR)[0].data, `Couch Server (a1b2c3d4e5f60708).${SERVICE}`);
    assert.deepEqual(by(TYPE.SRV)[0].data, { priority: 0, weight: 0, port: 7777, target: 'cso-a1b2c3d4e5f60708.local' });
    assert.deepEqual(by(TYPE.TXT)[0].data, { v: '1', sid: 'a1b2c3d4e5f60708', players: '2', max: '16', auth: 'online' });
    assert.equal(by(TYPE.A)[0].data, '192.168.1.20');
    assert.ok(m.answers.every((a) => a.ttl <= 10), 'short TTLs for one-shot queries');
    // Questions about other services are ignored.
    let other = false;
    q.once('message', () => { other = true; });
    q.send(encodeMessage({ flags: 0, questions: [{ name: '_http._tcp.local', type: TYPE.PTR }] }), port, '127.0.0.1');
    await wait(100);
    assert.equal(other, false);
  } finally { q.close(); await r.stop(); }
  assert.throws(() => parseMessage(Buffer.alloc(5)));
});

test('host identity is stable; the key cache keeps LAN verification working offline', async () => {
  const dir = tmpDir();
  const a = loadOrCreateHostIdentity(dir), b = loadOrCreateHostIdentity(dir);
  assert.equal(a.serverId, b.serverId);
  assert.match(a.serverId, /^lan:[0-9a-f]{16}$/);
  assert.equal(a.fingerprint, fingerprintOf(a.raw));
  assert.equal((fs.statSync(path.join(dir, 'lan-host.pem')).mode & 0o777).toString(8), '600');
  const cacheFile = path.join(dir, 'cso-keys-cache.json');
  const online = createKeyStore({ fetch: fakeFetch(), cacheFile });
  assert.ok(await online.keyFor(KID));
  assert.ok(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).keys.length);
  const offline = createKeyStore({ fetch: async () => { throw new Error('no network'); }, cacheFile });
  assert.ok(await offline.keyFor(KID), 'from the disk cache');
  assert.equal(await offline.keyFor('unknown'), null);
  const tooOld = createKeyStore({ fetch: async () => { throw new Error('no network'); }, cacheFile, nowMs: () => Date.now() + 31 * 86400_000 });
  assert.equal(await tooOld.keyFor(KID), null, 'a cache older than 30 days is not used');
});
