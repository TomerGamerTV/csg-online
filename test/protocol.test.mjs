// Protocol v1 + v2 over TCP (spec/PROTOCOL.md §1, §2): public and LAN joins, status probes, gameplay messages,
// resource hooks and moderation commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from '../src/core/server.mjs';
import { pingStatus } from '../src/core/status.mjs';
import { passwordProof, lanProofBytes } from '../src/core/ticket.mjs';
import { SERVER, KID, nowS, signToken, joinTicket, fakeFetch, client, tmpDir, wait, until } from './helpers.mjs';

const pub = (o = {}) => createServer({ serverId: SERVER, secret: 'p'.repeat(43), fetch: fakeFetch(), heartbeatMs: 0, perIp: 50, ...o });
async function join(port, claims = {}, { proto = 2, extra = {}, ticket } = {}) {
  const c = await client(port);
  c.send({ t: 'hello', ...(proto === 2 ? { proto: 2, caps: ['mods', 'events', 'bags', 'world'] } : {}) });
  const hello = await c.next();
  c.send({ t: 'join', ticket: ticket ? ticket(hello) : joinTicket({ nonce: hello.nonce, ...claims }), ...(typeof extra === 'function' ? extra(hello) : extra) });
  return { c, hello, reply: await c.next() };
}

test('v2 public join: hello and welcome fields; v1 and v2 clients each get their own shapes', async () => {
  const srv = pub({ name: 'Paleto', motd: '&aHi\nthere', tags: 'RolePlay,mods', language: 'en', publicAddrs: ['play.example.com:7777'] });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 1, name: 'Ann', supporter: 'star' });
    assert.deepEqual(Object.keys(a.hello).sort(), ['auth', 'caps', 'exp', 'flavor', 'modsHash', 'motd', 'name', 'nonce', 'proto', 'pwRequired', 'serverId', 't'].sort());
    assert.deepEqual(a.hello.auth, ['online']);
    assert.equal(a.hello.pwRequired, false);
    assert.equal(a.hello.motd, '&aHi\nthere');
    assert.equal(a.reply.t, 'welcome');
    assert.equal(a.reply.proto, 2);
    assert.deepEqual(a.reply.you, { id: 1, name: 'Ann', staff: null, supporter: 'star', guest: false, status: '' });
    assert.equal(a.reply.server.modsUrl, '/mods/manifest.json');
    assert.deepEqual(a.reply.server.tags, ['roleplay', 'mods']);
    assert.equal(a.reply.bucket, 0);
    assert.deepEqual(a.reply.globalState, {});
    const v1 = await join(port, { sub: 2, name: 'Old' }, { proto: 1 });
    assert.deepEqual(Object.keys(v1.hello).sort(), ['exp', 'name', 'nonce', 'serverId', 't']);
    assert.deepEqual(v1.reply.you, { id: 2, name: 'Old', staff: null, status: '' });
    assert.equal(v1.reply.proto, undefined);
    assert.deepEqual((await a.c.next()).player, { id: 2, name: 'Old', staff: null, supporter: null, guest: false, status: '' });
    await join(port, { sub: 3, name: 'New' });
    assert.deepEqual((await v1.c.next()).player, { id: 3, name: 'New', staff: null, status: '' }, 'v1 hears the v1 shape');
    // addr binding: tickets naming another address are refused; the configured public address and our own socket work.
    assert.equal((await join(port, { sub: 4, name: 'X', addr: '6.6.6.6:7777' })).reply.error, 'addr-mismatch');
    assert.equal((await join(port, { sub: 4, name: 'X', addr: 'play.example.com:7777' })).reply.t, 'welcome');
    assert.equal((await join(port, { sub: 5, name: 'Y', addr: `127.0.0.1:${port}` })).reply.t, 'welcome');
  } finally { await srv.close(); }
});

test('status: the TCP {"t":"status"} probe, the UDP ping, and the v2 heartbeat metadata', async () => {
  const fetch = fakeFetch();
  const srv = createServer({ serverId: SERVER, secret: 'h'.repeat(43), fetch, heartbeatMs: 0, perIp: 50, name: 'Paleto', motd: '&6Gold', udpStatus: true, password: 'pw', maxPlayers: 8, flavor: 'cso+cfx-api', tags: ['race'] });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    await join(port, { sub: 1, name: 'Ann' }, { extra: (h) => ({ pw: passwordProof('pw', SERVER, h.nonce) }) });
    const c = await client(port);
    c.send({ t: 'status' });
    assert.deepEqual(await c.next(), { t: 'status', proto: 2, serverId: SERVER, name: 'Paleto', motd: '&6Gold', players: 1, maxPlayers: 8, flavor: 'cso+cfx-api', locked: 1, modsCount: 0, modsHash: '', version: '0.4.0' });
    assert.equal(await c.next(), null, 'closed after the one line');
    const u = await pingStatus('127.0.0.1', port);
    assert.ok(u && u.rtt >= 0);
    assert.equal(u.players, 1); assert.equal(u.maxPlayers, 8); assert.equal(u.password, true); assert.equal(u.flavor, 'cso+cfx-api'); assert.equal(u.name, 'Paleto');
    await srv.heartbeat();
    const body = JSON.parse(fetch.calls.find((x) => x.url.endsWith('/heartbeat')).opts.body);
    assert.deepEqual(body, { players: 1, playerIds: [1], maxPlayers: 8, version: '0.4.0', proto: 2, motd: '&6Gold', description: '', flavor: 'cso+cfx-api', tags: ['race'], language: '', modsCount: 0, modsBytes: 0, locked: 1 });
  } finally { await srv.close(); }
});

test('server password and whitelist', async () => {
  const dataDir = tmpDir();
  const srv = pub({ password: 'letmein', whitelist: true, dataDir, ops: [1] });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const pw = (h) => ({ pw: passwordProof('letmein', SERVER, h.nonce) });
    assert.equal((await join(port, { sub: 1, name: 'Ann' })).hello.pwRequired, true);
    assert.equal((await join(port, { sub: 1, name: 'Ann' })).reply.error, 'password');
    assert.equal((await join(port, { sub: 1, name: 'Ann' }, { extra: { pw: passwordProof('wrong', SERVER, 'x') } })).reply.error, 'password');
    assert.equal((await join(port, { sub: 1, name: 'Ann' }, { extra: pw })).reply.error, 'not-whitelisted', 'even an op must be on the list');
    srv.moderation.whitelistAdd(1);
    const op = await join(port, { sub: 1, name: 'Ann' }, { extra: pw });
    assert.equal(op.reply.t, 'welcome');
    op.c.send({ t: 'chat', text: '/whitelist add Bo' });
    assert.equal((await op.c.next()).text, 'Added Bo.');
    assert.equal((await join(port, { sub: 2, name: 'Bo' }, { extra: pw })).reply.t, 'welcome', 'whitelisted by name before joining');
    op.c.send({ t: 'chat', text: '/whitelist off' });
    await op.c.until('notice');
    assert.equal((await join(port, { sub: 3, name: 'Cy' }, { extra: pw })).reply.t, 'welcome');
    assert.deepEqual(srv.audit.recent().map((e) => e.action), ['whitelist-add', 'whitelist-off']);
  } finally { await srv.close(); }
});

test('LAN: online LAN ticket, offline identity cert (with cached keys), guest, password, refused tiers', async () => {
  const dataDir = tmpDir();
  const fetch = fakeFetch();
  const make = (o = {}) => createServer({ lanMode: true, dataDir, fetch, perIp: 50, lanAuth: ['online', 'cert', 'guest'], ...o });
  let srv = make();
  const LAN = srv.serverId;
  assert.match(LAN, /^lan:[0-9a-f]{16}$/);
  let { port } = await srv.listen(0, '127.0.0.1');
  const device = crypto.generateKeyPairSync('ed25519');
  const devicePub = device.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const cert = signToken('cso-id:v1.', { v: 1, kid: KID, iss: 'cso', sub: 77, name: 'Certy', devicePub, staff: null, iat: nowS(), exp: nowS() + 14 * 86400 });
  const certJoin = (h) => ({ mode: 'cert', cert, proof: crypto.sign(null, lanProofBytes(LAN, h.nonce), device.privateKey).toString('base64url') });
  const lanTicket = (sub, name) => (h) => signToken('cso-lan:v1.', { v: 1, kid: KID, iss: 'cso', sub, name, aud: LAN, nonce: h.nonce, iat: nowS(), exp: nowS() + 60 });
  try {
    const on = await join(port, {}, { ticket: lanTicket(5, 'Online'), extra: { mode: 'online' } });
    assert.deepEqual(on.hello.auth, ['online', 'cert', 'guest']);
    assert.ok(on.hello.caps.includes('lan'));
    assert.equal(on.reply.t, 'welcome');
    assert.equal(on.reply.server.id, LAN);
    assert.equal((await join(port, {}, { ticket: (h) => signToken('cso-join:v1.', { v: 1, kid: KID, iss: 'cso', sub: 6, name: 'J', aud: LAN, nonce: h.nonce, iat: nowS(), exp: nowS() + 60 }) })).reply.error, 'signature', 'a public join ticket is not a LAN ticket');
    const ce = await join(port, {}, { ticket: () => undefined, extra: certJoin });
    assert.equal(ce.reply.t, 'welcome');
    assert.equal(ce.reply.you.id, 77);
    const g = await join(port, {}, { ticket: () => undefined, extra: { mode: 'guest', name: 'Couch <b>Guy</b>' } });
    assert.equal(g.reply.t, 'welcome');
    assert.ok(g.reply.you.id < 0);
    assert.equal(g.reply.you.guest, true);
    assert.equal(g.reply.you.name, 'Couch bGuyb');
    assert.equal(g.reply.op, false);
    assert.ok(!fetch.calls.some((x) => x.url.endsWith('/heartbeat')), 'LAN servers never heartbeat');
    await srv.close();

    // Offline: the account server can't be reached, the cached keys (data/cso-keys-cache.json) still check the cert.
    srv = make({ fetch: async () => { throw new Error('offline'); }, lanAuth: ['cert'], password: 'pw' });
    assert.equal(srv.serverId, LAN, 'the same host key, the same LAN id');
    ({ port } = await srv.listen(0, '127.0.0.1'));
    const withPw = (h) => ({ ...certJoin(h), pw: passwordProof('pw', LAN, h.nonce) });
    assert.equal((await join(port, {}, { ticket: () => undefined, extra: withPw })).reply.t, 'welcome');
    assert.equal((await join(port, {}, { ticket: () => undefined, extra: certJoin })).reply.error, 'password');
    assert.equal((await join(port, {}, { ticket: () => undefined, extra: { mode: 'guest', name: 'G' } })).reply.error, 'auth-mode-refused');
    assert.equal((await join(port, {}, { ticket: lanTicket(5, 'Online'), extra: { mode: 'online' } })).reply.error, 'auth-mode-refused');
  } finally { await srv.close(); }
});

test('v2 world: net events, state bags, entities, colshapes, buckets, plugin commands and HTTP routes', async () => {
  const srv = pub({ httpPort: 0, evBurst: 3, evPerSec: 0.001 });
  const joins = [], netSeen = [], shapes = [];
  srv.onPlayerJoin((p) => joins.push(p.name));
  srv.onNetEvent('shop:buy', (p, item, qty) => { netSeen.push([p.id, item, qty]); p.emit('shop:bought', item); });
  srv.events.on('colshapeEnter', (s, p) => shapes.push(['in', s.id, p.id]));
  srv.events.on('colshapeExit', (s, p) => shapes.push(['out', s.id, p.id]));
  srv.onCommand('money', (p, args, reply) => reply(`${p.name} has ${args[0] || 0}`));
  srv.onCommand('secret', () => {}, { role: 'admin' });
  srv.registerHttpRoute('GET', '/info.json', (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"hello":1}'); });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const blip = srv.world.create({ kind: 'blip', model: 'garage', x: 5000, y: 5000, data: { label: 'Garage' } });
    srv.globalState.set('weather', 'rain');
    const a = await join(port, { sub: 1, name: 'Ann' });
    assert.deepEqual(a.reply.globalState, { weather: 'rain' });
    assert.deepEqual((await a.c.next()).ent, { id: blip.id, kind: 'blip', model: 'garage', x: 5000, y: 5000, z: 0, h: 0, bucket: 0, data: { label: 'Garage' } }, 'blips are global');
    const b = await join(port, { sub: 2, name: 'Bo' });
    await b.c.until('ent+');
    assert.equal((await a.c.next()).t, 'joined');
    assert.deepEqual(joins, ['Ann', 'Bo']);

    // Net events: handlers get the player and the args; oversized and too fast are refused.
    a.c.send({ t: 'ev', name: 'shop:buy', args: ['sportscar', 1] });
    assert.deepEqual(await a.c.next(), { t: 'ev', name: 'shop:bought', args: ['sportscar'] });
    assert.deepEqual(netSeen, [[1, 'sportscar', 1]]);
    a.c.send({ t: 'ev', name: 'shop:buy', args: ['x'.repeat(9000)] });
    assert.equal((await a.c.next()).error, 'too-large');
    a.c.send({ t: 'ev', name: 'bad name!', args: [] });
    assert.equal((await a.c.next()).error, 'bad-event');
    a.c.send({ t: 'ev', name: 'shop:buy', args: ['sportscar', 1] });
    assert.equal((await a.c.next()).error, 'slow-down', 'a burst of 3, then the limit');
    assert.equal(srv.emitNet(-1, 'race:start', 3), 2);
    assert.deepEqual(await b.c.next(), { t: 'ev', name: 'race:start', args: [3] });
    await a.c.next();

    // State bags: a player writes their own; not someone else's; server state reaches everyone.
    a.c.send({ t: 'bag', target: 'player:1', key: 'job', val: 'taxi' });
    assert.deepEqual(await b.c.next(), { t: 'bag', target: 'player:1', key: 'job', val: 'taxi' });
    assert.equal(srv.player(1).state.get('job'), 'taxi');
    a.c.send({ t: 'bag', target: 'player:2', key: 'job', val: 'cop' });
    assert.equal((await a.c.next()).error, 'bag-denied');
    srv.globalState.set('time', 12);
    assert.deepEqual(await a.c.next(), { t: 'bag', target: 'global', key: 'time', val: 12 });
    await b.c.next();

    // Entities by interest: a car near Ann; Bo is far away and doesn't get it until he moves there.
    a.c.send({ t: 'pos', x: 100, y: 100, z: 10 });
    b.c.send({ t: 'pos', x: 4000, y: 4000, z: 10 });
    await wait(50);
    const car = srv.world.create({ kind: 'vehicle', model: 'sportscar', x: 120, y: 120, z: 10, owner: 1 });
    assert.equal((await a.c.next()).ent.id, car.id);
    srv.world.update(car.id, { x: 130 });
    assert.deepEqual(await a.c.next(), { t: 'ent~', id: car.id, patch: { x: 130 } });
    a.c.send({ t: 'bag', target: `entity:${car.id}`, key: 'fuel', val: 50 });
    b.c.send({ t: 'pos', x: 140, y: 140, z: 10 });
    const bc = await b.c.until('ent+');
    assert.equal(bc.ent.id, car.id);
    assert.deepEqual(bc.ent.state, { fuel: 50 }, 'entity state comes with the entity');
    b.c.send({ t: 'pos', x: 4000, y: 4000, z: 10 });
    assert.deepEqual(await b.c.next(), { t: 'ent-', id: car.id });

    // Colshapes: enter and exit from pos updates; never sent to players.
    const zone = srv.world.create({ kind: 'colshape', x: 0, y: 0, z: 0, radius: 20 });
    a.c.send({ t: 'pos', x: 5, y: 5, z: 0 });
    a.c.send({ t: 'pos', x: 50, y: 50, z: 0 });
    await until(() => shapes.length >= 2);
    assert.deepEqual(shapes, [['in', zone.id, 1], ['out', zone.id, 1]]);
    assert.ok(!(await a.c.drain()).some((m) => m.t === 'ent+' && m.ent.kind === 'colshape'));

    // Buckets: the server moves Ann; she loses bucket-0 entities. Clients can't pick their own bucket.
    srv.setBucket(1, 7);
    const msgs = await a.c.drain();
    assert.deepEqual(msgs.find((m) => m.t === 'bucket'), { t: 'bucket', bucket: 7 });
    assert.deepEqual(msgs.filter((m) => m.t === 'ent-').map((m) => m.id).sort(), [blip.id, car.id].sort());
    assert.equal(srv.player(1).bucket, 7);
    a.c.send({ t: 'bucket', bucket: 0 });
    assert.equal((await a.c.next()).error, 'bucket-denied');
    assert.equal(srv.emitNet({ bucket: 7 }, 'only:seven'), 1);
    assert.equal((await a.c.next()).name, 'only:seven');

    // Commands from resources, with roles.
    a.c.send({ t: 'chat', text: '/money 500' });
    assert.equal((await a.c.next()).text, 'Ann has 500');
    a.c.send({ t: 'chat', text: '/secret' });
    assert.match((await a.c.next()).text, /admins/);

    // HTTP: plugin route, /ping, /health.
    const h = srv.httpAddress();
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${h.port}/info.json`)).json(), { hello: 1 });
    const ping = await fetch(`http://127.0.0.1:${h.port}/ping`);
    assert.equal(ping.status, 204);
    assert.equal(ping.headers.get('access-control-allow-origin'), '*');
    assert.equal(ping.headers.get('cache-control'), 'no-store');
    const health = await (await fetch(`http://127.0.0.1:${h.port}/health`)).json();
    assert.equal(health.players, 2); assert.equal(health.proto, 2);

    // Leaving: the hook fires and the player's bag is gone.
    const leaves = [];
    srv.onPlayerLeave((p) => leaves.push(p.id));
    b.c.end();
    assert.equal((await a.c.until('left')).player.id, 2);
    assert.deepEqual(leaves, [2]);
    assert.equal(srv.stateBags.has('player:2'), false);
  } finally { await srv.close(); }
});

test('moderation commands: mute, warn, op roles, kick; staff trust off', async () => {
  const dataDir = tmpDir();
  const srv = pub({ dataDir, ops: [1], trustStaff: false });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const owner = await join(port, { sub: 1, name: 'Own' });
    assert.equal(owner.reply.role, 'owner');
    const bo = await join(port, { sub: 2, name: 'Bo' });
    const staff = await join(port, { sub: 3, name: 'Staff', staff: { role: 'admin' } });
    assert.equal(staff.reply.op, false, 'account staff have no power here when trustStaff is off');
    await owner.c.drain();
    await bo.c.drain();
    owner.c.send({ t: 'chat', text: '/mute Bo 10 caps' });
    assert.match((await bo.c.next()).text, /muted on this server for 10 minutes: caps/);
    assert.equal((await owner.c.next()).text, 'Muted Bo for 10 minutes.');
    bo.c.send({ t: 'chat', text: 'HELLO' });
    assert.equal((await bo.c.next()).text, 'You are muted on this server.');
    owner.c.send({ t: 'chat', text: '/unmute bo' });
    await bo.c.next();
    await owner.c.next();
    owner.c.send({ t: 'chat', text: '/warn Bo spawn killing' });
    assert.equal((await bo.c.next()).text, 'Warning from the server staff: spawn killing');
    await owner.c.next();
    assert.equal(srv.moderation.warnings(2)[0].reason, 'spawn killing');
    bo.c.send({ t: 'chat', text: '/kick Staff' });
    assert.match((await bo.c.next()).text, /operators/);
    owner.c.send({ t: 'chat', text: '/op Bo mod' });
    assert.equal((await bo.c.next()).text, 'You are now a mod on this server.');
    await owner.c.next();
    bo.c.send({ t: 'chat', text: '/op Staff admin' });
    assert.match((await bo.c.next()).text, /owners/, 'a mod cannot make ops');
    bo.c.send({ t: 'chat', text: '/kick Staff go away' });
    assert.deepEqual(await staff.c.until('kicked'), { t: 'kicked', reason: 'go away' });
    assert.equal((await bo.c.until('notice')).text, 'Kicked Staff.');
    bo.c.send({ t: 'chat', text: '/help' });
    assert.match((await bo.c.next()).text, /\/ban/);
    assert.deepEqual(srv.audit.recent().map((e) => e.action), ['mute', 'unmute', 'warn', 'op', 'kick']);
    assert.equal(srv.moderation.roleOf(2), 'mod');
    srv.moderation.flush();
  } finally { await srv.close(); }
});

test('names every JavaScript object has are no commands and no roles', async () => {
  const dataDir = tmpDir();
  const srv = pub({ dataDir, ops: [1] });
  const { port } = await srv.listen(0, '127.0.0.1');
  const owner = await join(port, { sub: 1, name: 'Own' }), bo = await join(port, { sub: 2, name: 'Bo' });
  try {
    await owner.c.drain();
    await bo.c.drain();
    for (const cmd of ['constructor', '__proto__']) {   // these once passed as commands, and banned
      bo.c.send({ t: 'chat', text: `/${cmd} Own` });
      assert.match((await bo.c.next()).text, /^Commands: /, cmd);
    }
    assert.deepEqual(srv.moderation.bans(), []);
    assert.equal(srv.moderation.setOp(2, 'constructor'), false);
    owner.c.send({ t: 'chat', text: '/op Bo constructor' });
    assert.equal((await owner.c.next()).text, 'Bo is now mod.');
  } finally { owner.c.end(); bo.c.end(); await srv.close(); }
});
