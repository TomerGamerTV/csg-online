// Gameplay handoff (spec/PROTOCOL.md §7.1): admit after the welcome, the `session` message, release on leave, kick and
// ban, player ids in the heartbeat, the gameplay settings (server.json, server.properties, environment, admin panel)
// and the owner's sandbox wipe. LAN servers send no session message (§7.2 is the host app's job).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer, admitRetryMs } from '../src/core/server.mjs';
import { loadConfig, validateConfig, serverOptions } from '../src/config.mjs';
import { runConsole } from '../src/console.mjs';
import { startHost } from '../src/app.mjs';
import { fakeFetch, client, joinTicket, signToken, SERVER, KID, nowS, tmpDir, wait, freeTcpPort, until } from './helpers.mjs';

const SECRET = 'g'.repeat(43);
// The account server's play-scope endpoints, answering like the account server does.
const accountFetch = () => fakeFetch({
  '/cso/servers/admit': (url, opts) => ({ ok: true, status: 200, json: async () => ({ scope: `c:${SERVER}`, exp: nowS() + 600, _body: JSON.parse(opts.body) }) }),
  '/cso/servers/release': () => ({ ok: true, status: 200, json: async () => ({ ok: true, released: true }) }),
  '/cso/servers/wipe': () => ({ ok: true, status: 200, json: async () => ({ ok: true, profiles: 3 }) }),
});
const pub = (o = {}) => createServer({ serverId: SERVER, secret: SECRET, fetch: o.fetch || accountFetch(), heartbeatMs: 0, perIp: 50, ...o });
async function join(port, claims = {}, { proto = 2 } = {}) {
  const c = await client(port);
  c.send({ t: 'hello', ...(proto === 2 ? { proto: 2 } : {}) });
  const hello = await c.next();
  c.send({ t: 'join', ticket: joinTicket({ nonce: hello.nonce, ...claims }) });
  return { c, hello, reply: await c.next() };
}
const callsTo = (f, suffix) => f.calls.filter((x) => x.url.endsWith(suffix)).map((x) => ({ auth: x.opts.headers.authorization, body: JSON.parse(x.opts.body) }));

test('public server: admit after the welcome, then the session message; leave, kick and ban release', async () => {
  const fetch = accountFetch();
  const srv = pub({ fetch, maxPlayers: 24 });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 41, name: 'Ana' });
    assert.equal(a.reply.t, 'welcome');
    assert.equal(a.reply.server.gameplay, true, 'the welcome says this server offers its game (§1.1)');
    assert.deepEqual(await a.c.until('session'), { t: 'session', scope: `c:${SERVER}`, economy: 'sandbox', character: 'copy', maxPlayers: 24 });
    assert.deepEqual(callsTo(fetch, '/cso/servers/admit'), [{ auth: `Bearer ${SECRET}`, body: { player: 41, character: 'copy' } }]);

    // The heartbeat lists the joined players (renews their admissions).
    await srv.heartbeat();
    assert.deepEqual(callsTo(fetch, '/cso/servers/heartbeat').at(-1).body.playerIds, [41]);

    // Leave: released.
    a.c.end();
    await until(() => callsTo(fetch, '/cso/servers/release').length === 1);
    assert.deepEqual(callsTo(fetch, '/cso/servers/release')[0], { auth: `Bearer ${SECRET}`, body: { player: 41 } });

    // Kick: released.
    const b = await join(port, { sub: 42, name: 'Bo' });
    await b.c.until('session');
    srv.kick(42, 'bye');
    await until(() => callsTo(fetch, '/cso/servers/release').length === 2);
    assert.deepEqual(callsTo(fetch, '/cso/servers/release')[1].body, { player: 42 });

    // Ban: released as a ban, online or not.
    const c = await join(port, { sub: 43, name: 'Cy' });
    await c.c.until('session');
    srv.ban(43, { reason: 'griefing' });
    await until(() => callsTo(fetch, '/cso/servers/release').length === 3);
    assert.deepEqual(callsTo(fetch, '/cso/servers/release')[2].body, { player: 43, reason: 'ban' });
    srv.ban(44, { reason: 'offline ban' });
    await until(() => callsTo(fetch, '/cso/servers/release').length === 4);
    assert.deepEqual(callsTo(fetch, '/cso/servers/release')[3].body, { player: 44, reason: 'ban' });

    // v1 clients aren't admitted (they can't play CSG Online from here).
    const v1 = await join(port, { sub: 45, name: 'Old' }, { proto: 1 });
    assert.equal(v1.reply.t, 'welcome');
    assert.equal('gameplay' in v1.reply.server, false, 'v1 welcome unchanged');
    await wait(50);
    assert.ok(!callsTo(fetch, '/cso/servers/admit').some((x) => x.body.player === 45));
    for (const x of [b, c, v1]) x.c.end();
  } finally { await srv.close(); }
});

test('an admit the account server refuses sends no session message; gameplay off sends nothing and lists no ids', async () => {
  const refusing = fakeFetch({ '/cso/servers/admit': () => ({ ok: false, status: 403, json: async () => ({ error: 'delisted' }) }) });
  const lines = [];
  let srv = pub({ fetch: refusing, log: (l) => lines.push(l) });
  let { port } = await srv.listen(0, '127.0.0.1');
  try {
    const a = await join(port, { sub: 51, name: 'Dee' });
    assert.equal(a.reply.t, 'welcome');
    assert.deepEqual((await a.c.drain(80)).filter((m) => m.t === 'session'), []);
    assert.ok(lines.some((l) => /gameplay admit Dee \(51\): 403 delisted/.test(l)));
    a.c.end();
  } finally { await srv.close(); }

  const fetch = accountFetch();
  srv = pub({ fetch, gameplay: { enabled: false } });
  ({ port } = await srv.listen(0, '127.0.0.1'));
  try {
    const a = await join(port, { sub: 52, name: 'Eve' });
    assert.equal(a.reply.server.gameplay, false, 'gameplay off: the welcome says chat only');
    assert.deepEqual((await a.c.drain(80)).filter((m) => m.t === 'session'), []);
    await srv.heartbeat();
    assert.equal('playerIds' in callsTo(fetch, '/cso/servers/heartbeat').at(-1).body, false);
    assert.deepEqual(callsTo(fetch, '/cso/servers/admit'), []);
    // Turned on live (the admin panel), with fresh characters: the next join is admitted.
    assert.deepEqual(srv.setGameplay({ enabled: true, character: 'fresh' }), { enabled: true, character: 'fresh', active: true });
    const b = await join(port, { sub: 53, name: 'Fay' });
    assert.equal(b.reply.server.gameplay, true);
    assert.equal((await b.c.until('session')).character, 'fresh');
    assert.deepEqual(callsTo(fetch, '/cso/servers/admit')[0].body, { player: 53, character: 'fresh' });
    for (const x of [a, b]) x.c.end();
  } finally { await srv.close(); }
});

test('LAN mode: no admissions and no session message (the Node LAN server holds no game ticket)', async () => {
  const fetch = accountFetch();
  const srv = createServer({ lanMode: true, dataDir: tmpDir(), fetch, perIp: 50, lanAuth: ['online', 'guest'] });
  const LAN = srv.serverId;
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    assert.equal(srv.gameplay().active, false);
    const c = await client(port);
    c.send({ t: 'hello', proto: 2 });
    const hello = await c.next();
    c.send({ t: 'join', mode: 'online', ticket: signToken('cso-lan:v1.', { v: 1, kid: KID, iss: 'cso', sub: 61, name: 'Lan', aud: LAN, nonce: hello.nonce, iat: nowS(), exp: nowS() + 60 }) });
    const welcome = await c.next();
    assert.equal(welcome.t, 'welcome');
    assert.equal(welcome.server.gameplay, false, 'a Node LAN server tells apps it has chat only');
    assert.deepEqual((await c.drain(80)).filter((m) => m.t === 'session'), []);
    assert.deepEqual(callsTo(fetch, '/cso/servers/admit'), []);
    assert.equal((await srv.wipeSandbox()).error, 'lan-mode');
    c.end();
  } finally { await srv.close(); }
});

test('config: gameplay in server.json, server.properties and the environment; validated; passed to the server', () => {
  const dir = tmpDir();
  let { config } = loadConfig({ dir, env: {} });
  assert.deepEqual(serverOptions(config).gameplay, { enabled: true, character: 'copy' }, 'on, copy by default');
  fs.writeFileSync(path.join(dir, 'server.properties'), 'gameplay-enabled=false\ngameplay-character=fresh\n');
  ({ config } = loadConfig({ dir, env: {} }));
  assert.deepEqual(serverOptions(config).gameplay, { enabled: false, character: 'fresh' });
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ gameplay: { enabled: true } }));
  ({ config } = loadConfig({ dir, env: { GAMEPLAY_CHARACTER: 'copy' } }));
  assert.deepEqual(serverOptions(config).gameplay, { enabled: true, character: 'copy' }, 'server.json over server.properties, the environment over both');
  ({ config } = loadConfig({ dir, env: { GAMEPLAY_ENABLED: '0' } }));
  assert.equal(serverOptions(config).gameplay.enabled, false);
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ lanMode: true, gameplay: { character: 'new' } }));
  ({ config } = loadConfig({ dir, env: {} }));
  assert.ok(validateConfig(config).errors.some((e) => /gameplay.character/.test(e)));
});

test('console: gameplay status and the wipe (it needs "confirm")', async () => {
  const fetch = accountFetch();
  const srv = pub({ fetch });
  const host = { server: srv };
  assert.match((await runConsole(host, 'gameplay'))[0], /gameplay on: .*character: copy/);
  assert.match((await runConsole(host, 'wipe-sandbox'))[0], /can't be undone/);
  assert.deepEqual(callsTo(fetch, '/cso/servers/wipe'), []);
  assert.deepEqual(await runConsole(host, 'wipe-sandbox confirm', { by: 'rcon 127.0.0.1' }), ['wiped: 3 sandbox characters deleted']);
  assert.deepEqual(callsTo(fetch, '/cso/servers/wipe'), [{ auth: `Bearer ${SECRET}`, body: {} }]);
  assert.equal(srv.audit.recent(5).at(-1).action, 'gameplay-wipe');
});

test('admin panel: the gameplay settings are shown and saved; only the owner can wipe the sandbox', async () => {
  const dir = tmpDir();
  const httpPort = await freeTcpPort();
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ name: 'Pub', serverId: SERVER, secret: SECRET, host: '127.0.0.1', port: 0, httpPort, maxConnectionsPerIp: 50, udpStatus: false, admin: { port: 0 } }));
  const { config } = loadConfig({ dir, env: {} });
  const lines = [];
  const fetch = accountFetch();
  const host = await startHost(config, { log: (l) => lines.push(l), fetch, env: {} });
  try {
    const base = host.admin.url.replace(/\/$/, '');
    let cookie = '', csrf = '';
    const call = async (method, p, body) => {
      const r = await globalThis.fetch(`${base}${p}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const set = r.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const json = await r.json().catch(() => null);
      if (json?.csrf) csrf = json.csrf;
      return { status: r.status, json };
    };
    const token = /setup token: (\S+)/.exec(lines.join('\n'))[1];
    assert.equal((await call('POST', '/api/setup', { token, username: 'owner', password: 'correct horse battery' })).status, 200);
    let r = await call('GET', '/api/config');
    assert.deepEqual(r.json.gameplay, { enabled: true, character: 'copy', active: true });
    assert.equal(r.json.lanMode, false);
    assert.equal((await call('POST', '/api/config', { gameplayCharacter: 'clone' })).status, 400);
    r = await call('POST', '/api/config', { gameplayEnabled: true, gameplayCharacter: 'fresh' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(host.server.gameplay().character, 'fresh');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8')).gameplay, { enabled: true, character: 'fresh' });
    assert.equal((await call('POST', '/api/gameplay/wipe', {})).status, 400, 'needs confirm');
    r = await call('POST', '/api/gameplay/wipe', { confirm: true });
    assert.deepEqual([r.status, r.json], [200, { ok: true, profiles: 3 }]);
    // A mod or admin can't.
    assert.equal((await call('POST', '/api/users', { username: 'adm', password: 'correct horse battery', role: 'admin' })).status, 200);
    cookie = ''; csrf = '';
    assert.equal((await call('POST', '/api/login', { username: 'adm', password: 'correct horse battery' })).status, 200);
    assert.equal((await call('POST', '/api/gameplay/wipe', { confirm: true })).status, 403);
    assert.equal(callsTo(fetch, '/cso/servers/wipe').length, 1);
  } finally { await host.close(); }
});

test('an admission without an answer that counts is asked for again; a refusal is not; a kicked or gone player is not', async () => {
  const seen = {}, bad = (status, error) => ({ ok: false, status, json: async () => ({ error }) });
  const fetch = fakeFetch({
    '/cso/servers/release': () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    '/cso/servers/admit': (url, o) => {
      const { player } = JSON.parse(o.body), n = seen[player] = (seen[player] || 0) + 1;
      if (player === 62) return bad(403, 'delisted');
      if (player === 63) return bad(404, 'no-such-player');
      if (player >= 64) return bad(503);
      if (n === 1) return bad(429, 'slow-down');
      if (n === 2) throw new Error('fetch failed');
      return { ok: true, status: 200, json: async () => ({ scope: `c:${SERVER}` }) };
    },
  });
  const lines = [], srv = pub({ fetch, log: (l) => lines.push(l) });
  // A resource whose handler throws must not count as a failed admission.
  srv.events.on('gameplayAdmit', () => { throw new Error('a broken resource'); });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const all = await Promise.all([61, 62, 63, 64, 65, 66].map((sub) => join(port, { sub, name: `P${sub}` })));
    const [a, , , gone, kicked, rejoined] = all;
    await until(() => seen[64] && seen[65] && seen[66]);
    gone.c.end();
    kicked.c.sock.pause(); srv.kick(65, 'bye');   // its connection may stay open for a while
    rejoined.c.end();
    const banned = await join(port, { sub: 67, name: 'P67' });
    await until(() => seen[67]);
    srv.ban(67, { reason: 'griefing' });
    await until(() => callsTo(fetch, '/cso/servers/release').some((x) => x.body.player === 67 && x.body.reason === 'ban'));
    const back = await join(port, { sub: 66, name: 'P66' });
    assert.equal(back.reply.t, 'welcome');
    assert.equal((await a.c.until('session')).scope, `c:${SERVER}`);
    assert.equal(seen[61], 3);
    assert.ok(lines.some((l) => /P61 \(61\): admitted at try 3/.test(l)));
    await wait(1600);
    assert.deepEqual((await a.c.drain(1)).filter((m) => m.t === 'session'), [], 'one session message');
    assert.deepEqual([61, 62, 63, 64, 65, 67].map((sub) => seen[sub]), [3, 1, 1, 1, 1, 1]);
    for (const x of [...all, back, banned]) x.c.end();
  } finally { await srv.close(); }
  const before = JSON.stringify(seen);
  await wait(1600);
  assert.equal(JSON.stringify(seen), before, 'a closed server asks for nobody');
});

test('an admission retry waits longer each time, is spread at random, and honours Retry-After', () => {
  assert.deepEqual([0, 1, 4, 5, 2000].map((n) => admitRetryMs(n, null, () => 0.5)), [1000, 2000, 16_000, 30_000, 30_000]);
  assert.deepEqual([admitRetryMs(0, null, () => 0), admitRetryMs(0, null, () => 1)], [500, 1500]);
  assert.equal(admitRetryMs(0, '7', () => 0), 7500);
  const date = admitRetryMs(0, new Date(Date.now() + 20_000).toUTCString(), () => 0);
  assert.ok(date > 18_000 && date <= 20_500, String(date));
  assert.equal(admitRetryMs(0, '86400', () => 0), 600_500, 'at most 10 minutes');
  for (const junk of ['soon', '-5', new Date(0).toUTCString()]) assert.equal(admitRetryMs(0, junk, () => 0), 500);
});
