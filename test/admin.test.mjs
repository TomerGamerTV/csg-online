// The web admin panel: first-run setup token, scrypt sign-in, CSRF and origin checks, roles, the live console over
// Server-Sent Events, and the player / moderation / resources / config endpoints.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lanHost, joinGuest, wait } from './helpers.mjs';
import { hashPassword, verifyPassword, createAdminAuth } from '../src/admin/auth.mjs';

const PW = 'correct horse battery';

function panel(host) {
  const base = host.admin.url.replace(/\/$/, '');
  let cookie = '', csrf = '';
  const call = async (method, p, body, { headers = {}, noCsrf = false } = {}) => {
    const r = await fetch(`${base}${p}`, {
      method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(csrf && !noCsrf ? { 'x-csrf-token': csrf } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* not JSON */ }
    if (json?.csrf) csrf = json.csrf;
    return { status: r.status, json, headers: r.headers };
  };
  return { base, call, get cookie() { return cookie; }, set cookie(v) { cookie = v; }, set csrf(v) { csrf = v; } };
}

test('passwords: scrypt hash and verify', () => {
  const h = hashPassword('secret password');
  assert.equal(Buffer.from(h.hash, 'base64').length, 64);
  assert.ok(verifyPassword('secret password', h));
  assert.ok(!verifyPassword('secret passworD', h));
  const auth = createAdminAuth({});
  assert.equal(auth.needsSetup(), true);
  assert.equal(auth.fromCookie('cso_admin=forged.sig'), null);
});

test('admin panel: setup, sign-in, CSRF, roles, players, moderation, config, resources, console stream', async () => {
  const host = await lanHost({
    'resources/hello/resource.json': '{"description":"Says hello"}',
    'resources/hello/server.js': "cso.consoleCommand('hello', (args, raw, out) => out('hello ' + args.join(' ')));",
  }, { admin: { port: 0 } });
  const g = await joinGuest(host.addr.port, 'Gus');
  try {
    const p = panel(host);
    // The page: strict CSP with a nonce; no outside resources.
    const page = await fetch(`${p.base}/`);
    const csp = page.headers.get('content-security-policy');
    const nonce = /'nonce-([^']+)'/.exec(csp)[1];
    const html = await page.text();
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(html.includes(`<script nonce="${nonce}">`) && html.includes(`<style nonce="${nonce}">`));
    assert.ok(!/https?:\/\//.test(html.replace(/https:\/\/discord\.com\/api\/webhooks/g, '')), 'no outside URLs in the page');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');

    // First run: setup token from the console.
    let r = await p.call('GET', '/api/session');
    assert.deepEqual([r.status, r.json], [401, { setup: true }]);
    const token = /setup token: (\S+)/.exec(host.lines.join('\n'))[1];
    r = await p.call('POST', '/api/setup', { token: 'wrong', username: 'owner', password: PW });
    assert.equal(r.status, 403);
    r = await p.call('POST', '/api/setup', { token, username: 'owner', password: 'short' });
    assert.equal(r.status, 400);
    r = await p.call('POST', '/api/setup', { token, username: 'owner', password: PW });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.role, 'owner');
    assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    const users = JSON.parse(fs.readFileSync(path.join(host.dir, 'data', 'admin-users.json'), 'utf8'));
    assert.ok(users.users.owner.hash && !JSON.stringify(users).includes(PW), 'only the scrypt hash is stored');
    r = await p.call('POST', '/api/setup', { token, username: 'again', password: PW });
    assert.equal(r.status, 409, 'the token works once');

    // CSRF and origin checks.
    r = await p.call('POST', '/api/actions', { action: 'broadcast', text: 'hi' }, { noCsrf: true });
    assert.deepEqual([r.status, r.json.error], [403, 'csrf']);
    r = await p.call('POST', '/api/actions', { action: 'broadcast', text: 'hi' }, { headers: { origin: 'http://evil.example' } });
    assert.deepEqual([r.status, r.json.error], [403, 'cross-origin']);
    r = await fetch(`${p.base}/api/actions`, { method: 'POST', headers: { cookie: p.cookie, 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(r.status, 415, 'JSON only');
    r = await p.call('POST', '/api/actions', { action: 'broadcast', text: 'Hello from the panel' });
    assert.equal(r.status, 200);
    assert.equal((await g.c.until('notice')).text, 'Hello from the panel');

    // Overview and players.
    r = await p.call('GET', '/api/overview');
    assert.equal(r.json.players, 1);
    assert.equal(r.json.resources.started, 1);
    r = await p.call('GET', '/api/players');
    assert.deepEqual(r.json.players.map((x) => [x.id, x.name, x.guest]), [[g.id, 'Gus', true]]);

    // Moderation from the panel.
    r = await p.call('POST', '/api/players/action', { id: g.id, action: 'warn', reason: 'calm down' });
    assert.equal(r.status, 200);
    assert.match((await g.c.until('notice')).text, /calm down/);
    r = await p.call('POST', '/api/players/action', { id: 4242, action: 'ban', reason: 'cheating', minutes: null });
    assert.equal(r.json.ok, true);
    assert.equal(host.server.moderation.isBanned(4242).reason, 'cheating');
    r = await p.call('GET', '/api/moderation');
    assert.deepEqual(r.json.bans.map((b) => b.sub), [4242]);
    r = await p.call('POST', '/api/moderation', { action: 'whitelist-add', target: 'Friend' });
    assert.equal(host.server.moderation.isWhitelisted(null, 'friend'), true);
    r = await p.call('POST', '/api/players/action', { id: g.id, action: 'kick', reason: 'bye' });
    assert.deepEqual(await g.c.until('kicked'), { t: 'kicked', reason: 'bye' });
    r = await p.call('GET', '/api/audit');
    assert.ok(r.json.entries.some((e) => e.action === 'kick' && e.by === 'owner (panel)' && e.target === g.id));
    assert.ok(r.json.entries.some((e) => e.action === 'ban' && e.target === 4242));

    // Resources.
    r = await p.call('GET', '/api/resources');
    assert.deepEqual(r.json.resources.map((x) => [x.name, x.state, x.description]), [['hello', 'started', 'Says hello']]);
    assert.equal(r.json.resources[0].dir, undefined, 'folders are not shown');
    r = await p.call('POST', '/api/resources', { name: 'hello', action: 'stop' });
    assert.equal(r.json.resource.state, 'stopped');
    r = await p.call('POST', '/api/resources', { name: 'hello', action: 'start' });
    assert.equal(r.json.resource.state, 'started');

    // Settings: validated, applied live, saved to server.json.
    r = await p.call('POST', '/api/config', { motd: '&zbad'.repeat(100) });
    assert.equal(r.status, 400);
    r = await p.call('POST', '/api/config', { webhookUrl: 'https://evil.example/api/webhooks/1/abc' });
    assert.equal(r.status, 400);
    const hook = `https://discord.com/api/webhooks/123456789012345678/${'a'.repeat(68)}`;
    r = await p.call('POST', '/api/config', { name: 'Renamed', motd: '&aGreen &lbold', rules: ['No griefing', '', 'Have fun'], maxPlayers: 12, webhookUrl: hook, announcements: [{ everyMinutes: 30, text: '&eJoin our Discord' }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(host.server.statusInfo().name, 'Renamed');
    assert.equal(host.server.statusInfo().maxPlayers, 12);
    assert.deepEqual(host.server.info.rules, ['No griefing', 'Have fun']);
    assert.equal(host.webhooks.url, hook);
    const sj = JSON.parse(fs.readFileSync(path.join(host.dir, 'server.json'), 'utf8'));
    assert.equal(sj.name, 'Renamed'); assert.equal(sj.motd, '&aGreen &lbold'); assert.equal(sj.webhooks.url, hook); assert.equal(sj.announcements[0].everyMinutes, 30);
    assert.equal(sj.lanMode, true, 'other keys are kept');
    r = await p.call('GET', '/api/config');
    assert.ok(!JSON.stringify(r.json).includes('a'.repeat(68)), 'the webhook token is not shown');

    // Console: command over POST, output in the live stream.
    const ctl = new AbortController();
    const stream = await fetch(`${p.base}/api/console/stream`, { headers: { cookie: p.cookie }, signal: ctl.signal });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = stream.body.getReader();
    let seen = '';
    const readUntil = async (re) => { const end = Date.now() + 3000; while (!re.test(seen) && Date.now() < end) { const { value, done } = await reader.read(); if (done) break; seen += Buffer.from(value).toString(); } return re.test(seen); };
    assert.ok(await readUntil(/event: log/), 'the backlog arrives');
    r = await p.call('POST', '/api/console', { command: 'hello world' });
    assert.deepEqual(r.json.output, ['hello world'], 'a resource console command');
    assert.ok(await readUntil(/> hello world \(owner\)/), 'the command shows in the stream');
    r = await p.call('POST', '/api/console', { command: 'players' });
    assert.deepEqual(r.json.output, ['nobody']);
    ctl.abort();

    // A mod account: limited.
    r = await p.call('POST', '/api/users', { action: 'add', username: 'helper', password: 'helper password 1', role: 'mod' });
    assert.equal(r.status, 200);
    const m = panel(host);
    r = await m.call('POST', '/api/login', { username: 'helper', password: 'wrong password!' });
    assert.equal(r.status, 401);
    r = await m.call('POST', '/api/login', { username: 'helper', password: 'helper password 1' });
    assert.equal(r.json.role, 'mod');
    assert.equal((await m.call('GET', '/api/config')).status, 403);
    assert.equal((await m.call('POST', '/api/console', { command: 'players' })).status, 403);
    assert.equal((await m.call('GET', '/api/console/stream')).status, 403);
    assert.equal((await m.call('POST', '/api/players/action', { id: 77, action: 'ban', minutes: null })).status, 403, 'mods ban only for a time');
    assert.equal((await m.call('POST', '/api/players/action', { id: 77, action: 'ban', minutes: 30 })).json.ok, true);
    assert.equal((await m.call('POST', '/api/actions', { action: 'shutdown' })).status, 403);
    assert.equal((await m.call('GET', '/api/users')).status, 403);
    // Sign out ends the session.
    await m.call('POST', '/api/logout', {});
    assert.equal((await m.call('GET', '/api/overview')).status, 401);
    // Login rate limit: 5 wrong passwords lock the address.
    const x = panel(host);
    for (let i = 0; i < 5; i++) await x.call('POST', '/api/login', { username: 'owner', password: `nope ${i}` });
    assert.equal((await x.call('POST', '/api/login', { username: 'owner', password: PW })).status, 429);
  } finally { g.c.end(); await host.close(); }
});
