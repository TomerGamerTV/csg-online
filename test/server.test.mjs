import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.mjs';

// A stand-in account server: its own Ed25519 key, /cso/keys and the heartbeat.
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const KID = 'k1';
const SERVER = 's0123456789abcdef';
const nowS = () => Math.floor(Date.now() / 1000);
function sign(claims) {
  const payload = Buffer.from(JSON.stringify({ v: 1, kid: KID, iss: 'cso', aud: SERVER, iat: nowS(), exp: nowS() + 60, staff: null, muted: false, ...claims })).toString('base64url');
  return `${payload}.${crypto.sign(null, Buffer.from(`cso-join:v1.${payload}`), privateKey).toString('base64url')}`;
}
let revoked = [], clients;   // clients: the client version rules the heartbeat answer carries (once set)
const beats = [];
const fetch = async (url, opts = {}) => {
  if (url.endsWith('/cso/keys')) return { ok: true, json: async () => ({ keys: [{ kid: KID, alg: 'Ed25519', key: raw.toString('base64') }] }) };
  if (url.endsWith('/cso/servers/heartbeat')) {
    beats.push({ auth: opts.headers.authorization, body: JSON.parse(opts.body) });
    const r = revoked; revoked = [];
    return { ok: true, json: async () => ({ ok: true, revoked: r, ...(clients ? { clients } : {}) }) };
  }
  throw new Error(`unexpected ${url}`);
};

// A client: lines in, a queue of parsed replies out.
function client(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const queue = [], waiters = [];
    let buf = '', closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); (waiters.shift() || ((x) => queue.push(x)))(m); }
    });
    sock.on('close', () => { closed = true; while (waiters.length) waiters.shift()(null); });
    sock.on('error', () => {});
    sock.on('connect', () => resolve({
      send: (m) => sock.write(`${JSON.stringify(m)}\n`),
      next: () => (queue.length ? Promise.resolve(queue.shift()) : closed ? Promise.resolve(null) : new Promise((r) => waiters.push(r))),
      closed: () => closed,
      end: () => sock.destroy(),
    }));
    sock.on('error', reject);
  });
}
async function join(port, claims, mutate = (t) => t) {
  const c = await client(port);
  c.send({ t: 'hello' });
  const hello = await c.next();
  c.send({ t: 'join', ticket: mutate(sign({ nonce: hello.nonce, ...claims }), hello) });
  return { c, hello, reply: await c.next() };
}

test('tickets: only a valid, fresh ticket for this server and this connection\'s nonce gets in', async () => {
  const srv = createServer({ serverId: SERVER, secret: 'x'.repeat(43), accountUrl: 'https://acc.test', fetch, heartbeatMs: 0, maxPlayers: 2, perIp: 50 });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 1, name: 'Ann' });
    assert.equal(a.hello.serverId, SERVER);
    assert.equal(a.reply.t, 'welcome');
    assert.deepEqual(a.reply.you, { id: 1, name: 'Ann', staff: null, status: '' });
    // Wrong server, wrong nonce, expired, forged name, unsigned: refused and closed.
    assert.equal((await join(port, { sub: 2, name: 'Bo', aud: 'sffffffffffffffff' })).reply.error, 'audience');
    assert.equal((await join(port, { sub: 2, name: 'Bo', nonce: 'another-connections-nonce' })).reply.error, 'nonce');
    assert.equal((await join(port, { sub: 2, name: 'Bo', exp: nowS() - 1 })).reply.error, 'expired');
    const forged = (t) => { const [, sig] = t.split('.'); return `${Buffer.from(JSON.stringify({ v: 1, kid: KID, iss: 'cso', sub: 2, name: 'Admin', aud: SERVER })).toString('base64url')}.${sig}`; };
    assert.equal((await join(port, { sub: 2, name: 'Bo' }, forged)).reply.error, 'signature');
    assert.equal((await join(port, { sub: 2, name: 'Bo' }, () => 'junk')).reply.error, 'malformed');
    // The nonce is single use: a second join on the same connection is not accepted.
    const b = await join(port, { sub: 2, name: 'Bo' });
    assert.equal(b.reply.t, 'welcome');
    assert.equal((await a.c.next()).t, 'joined');
    // Full at 2; the same player again replaces their old connection.
    assert.equal((await join(port, { sub: 3, name: 'Cy' })).reply.error, 'full');
    const a2 = await join(port, { sub: 1, name: 'Ann' });
    assert.equal(a2.reply.t, 'welcome');
    assert.equal((await a.c.next()).t, 'kicked');
    assert.equal((await b.c.next()).t, 'joined');
    // Chat reaches the others; a muted player's doesn't.
    a2.c.send({ t: 'chat', text: 'hi\u0007 all' });
    assert.deepEqual(await b.c.next(), { t: 'chat', from: { id: 1, name: 'Ann', staff: null, status: '' }, text: 'hi  all' });
    for (const x of [a2, b]) x.c.end();
  } finally { await srv.close(); }
});

test('heartbeat: bearer secret, player count; bans and kicks from the account server drop the player, unban lets them back', async () => {
  const srv = createServer({ serverId: SERVER, secret: 'y'.repeat(43), accountUrl: 'https://acc.test/', fetch, heartbeatMs: 0, perIp: 50 });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 7, name: 'Dee' });
    await srv.heartbeat();
    assert.deepEqual(beats.at(-1), { auth: `Bearer ${'y'.repeat(43)}`, body: { players: 1, playerIds: [7], maxPlayers: 32, version: '0.2.0' } });
    revoked = [{ id: 9, action: 'ban', sub: 7, reason: 'cheating', minutes: null }];
    await srv.heartbeat();
    assert.deepEqual(await a.c.next(), { t: 'kicked', reason: 'cheating' });
    assert.equal((await join(port, { sub: 7, name: 'Dee' })).reply.error, 'banned');
    revoked = [{ id: 10, action: 'unban', sub: 7, reason: '' }];
    await srv.heartbeat();
    const d = await join(port, { sub: 7, name: 'Dee' });
    assert.equal(d.reply.t, 'welcome');
    // A muted player's chat goes nowhere: the next thing Dee hears is the kick that follows it.
    const m = await join(port, { sub: 8, name: 'Mo', muted: true });
    assert.equal((await d.c.next()).t, 'joined');
    m.c.send({ t: 'chat', text: 'spam' });
    await new Promise((r) => setTimeout(r, 100));
    srv.kick(7, 'bye');
    assert.deepEqual(await d.c.next(), { t: 'kicked', reason: 'bye' });
  } finally { await srv.close(); }
});

test('client versions: the account server rules from the heartbeat refuse old, blocked and unproven builds', async () => {
  const srv = createServer({ serverId: SERVER, secret: 'v'.repeat(43), accountUrl: 'https://acc.test', fetch, heartbeatMs: 0, perIp: 50 });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    // No rules yet (or an account server from before them): any ticket.
    assert.equal((await join(port, { sub: 20, name: 'Old' })).reply.t, 'welcome');
    clients = { windows: { min: 60, block: [61], latest: '1.8.0' } };
    await srv.heartbeat();
    assert.deepEqual(srv.clientRules(), clients);
    const refused = (await join(port, { sub: 21, name: 'Win', platform: 'windows', build: 59 })).reply;
    assert.deepEqual(refused, { t: 'error', error: 'client-version', message: "This version (build 59) can't join. Update to 1.8.0." });
    assert.equal((await join(port, { sub: 21, name: 'Win', platform: 'windows', build: 61 })).reply.error, 'client-version', 'blocked');
    assert.equal((await join(port, { sub: 21, name: 'Win', platform: 'windows' })).reply.error, 'client-unproven', 'nothing proven');
    assert.equal((await join(port, { sub: 22, name: 'Ios', platform: 'ios' })).reply.error, 'client-unproven', 'another platform needs proof too');
    assert.equal((await join(port, { sub: 21, name: 'Win', platform: 'windows', build: 62 })).reply.t, 'welcome');
    assert.equal((await join(port, { sub: 22, name: 'Ios', platform: 'ios', build: 45 })).reply.t, 'welcome', 'no rule for ios: any proven build');
    clients = {};
    await srv.heartbeat();
    assert.equal((await join(port, { sub: 23, name: 'Any' })).reply.t, 'welcome', 'rules lifted');
  } finally { clients = undefined; await srv.close(); }
});

test('strangers: a connection cap per address, and nothing but hello before a nonce', async () => {
  const srv = createServer({ serverId: SERVER, secret: 'z'.repeat(43), fetch, heartbeatMs: 0, perIp: 2 });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const c1 = await client(port), c2 = await client(port), c3 = await client(port);
    assert.equal(await c3.next(), null);   // the third from one address is closed at once
    c1.send({ t: 'join', ticket: sign({ sub: 1, name: 'Ann', nonce: 'x' }) });
    assert.equal((await c1.next()).error, 'unexpected');
    c2.end();
    assert.throws(() => createServer({ serverId: 'nope', secret: 'z'.repeat(43) }), /CSO_SERVER_ID/);
  } finally { await srv.close(); }
});

test('rules, presence and the player list', async () => {
  const srv = createServer({ serverId: SERVER, secret: 'r'.repeat(43), fetch, heartbeatMs: 0, perIp: 50, name: 'Paleto Nights', motd: 'Be nice', rules: 'No griefing|English in chat' });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 1, name: 'Ann' });
    assert.equal(a.hello.name, 'Paleto Nights');
    assert.deepEqual(a.reply.server, { id: SERVER, name: 'Paleto Nights', motd: 'Be nice', rules: ['No griefing', 'English in chat'] });
    assert.equal(a.reply.op, false);
    const b = await join(port, { sub: 2, name: 'Bo' });
    assert.equal((await a.c.next()).t, 'joined');
    b.c.send({ t: 'status', text: 'In Free Mode, Downtown' });
    assert.deepEqual((await a.c.next()).player, { id: 2, name: 'Bo', staff: null, status: 'In Free Mode, Downtown' });
    assert.equal((await b.c.next()).t, 'presence', 'the sender hears it too');
    a.c.send({ t: 'who' });
    assert.deepEqual((await a.c.next()).players.map((p) => p.name), ['Ann', 'Bo']);
    a.c.send({ t: 'chat', text: '/rules' });
    assert.equal((await a.c.next()).text, '1. No griefing\n2. English in chat');
    a.c.send({ t: 'ping' });
    assert.deepEqual(await a.c.next(), { t: 'pong' });
    for (const x of [a, b]) x.c.end();
  } finally { await srv.close(); }
});

test('operators kick and ban from the chat; bans are kept in the ban file and survive a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cso-cs-'));
  const banFile = path.join(dir, 'bans.json');
  const make = () => createServer({ serverId: SERVER, secret: 'o'.repeat(43), fetch, heartbeatMs: 0, perIp: 50, ops: [1], banFile });
  let srv = make();
  let { port } = await srv.listen(0, '127.0.0.1');
  try {
    const op = await join(port, { sub: 1, name: 'Ann' });
    assert.equal(op.reply.op, true);
    const mod = await join(port, { sub: 3, name: 'Mod', staff: { role: 'moderator', title: 'Mods', color: '#00ff00', icon: null } });
    assert.equal(mod.reply.op, true, 'account staff moderate community servers unless the operator turns it off');
    const bo = await join(port, { sub: 2, name: 'Bo' });
    while ((await op.c.next()).t !== 'joined');
    bo.c.send({ t: 'chat', text: '/kick Ann' });
    assert.match((await bo.c.next()).text, /operators/);
    op.c.send({ t: 'chat', text: '/ban bo 30 spawn killing' });
    assert.deepEqual(await bo.c.next(), { t: 'kicked', reason: 'spawn killing' });
    assert.equal((await join(port, { sub: 2, name: 'Bo' })).reply.error, 'banned-here');
    assert.equal(JSON.parse(fs.readFileSync(banFile, 'utf8'))['2'].reason, 'spawn killing');
    await srv.close();
    srv = make();
    ({ port } = await srv.listen(0, '127.0.0.1'));
    assert.equal((await join(port, { sub: 2, name: 'Bo' })).reply.error, 'banned-here', 'still banned after a restart');
    assert.equal(srv.unban(2), true);
    assert.equal((await join(port, { sub: 2, name: 'Bo' })).reply.t, 'welcome');
    fs.writeFileSync(banFile, '{broken');
    assert.throws(make, /bans.json/, 'a broken ban file stops the server instead of letting everyone in');
  } finally { await srv.close(); }
});

test('chat floods are slowed, then kicked; a silent player is closed as idle', async () => {
  const srv = createServer({ serverId: SERVER, secret: 'f'.repeat(43), fetch, heartbeatMs: 0, perIp: 50, chatBurst: 2, chatPerSec: 0.001, idleMs: 300 });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 1, name: 'Ann' });
    for (let i = 0; i < 12; i++) a.c.send({ t: 'chat', text: `spam ${i}` });
    const got = [];
    for (let m; (m = await a.c.next());) got.push(m.t === 'chat' ? 'chat' : m.error || m.reason);
    assert.deepEqual(got, ['chat', 'chat', ...Array(9).fill('slow-down'), 'flooding the chat']);
    const b = await join(port, { sub: 2, name: 'Bo' });
    assert.deepEqual(await b.c.next(), { t: 'kicked', reason: 'idle' });
  } finally { await srv.close(); }
});
