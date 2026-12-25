// Headless mode: flags/env/config precedence, no stdin, the admin panel off by default, admin create-owner, JSON
// logs and the rotating log file, SIGHUP reload, SIGTERM shutdown, the status command and doctor's warnings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { loadConfig, adminSettings, validateConfig } from '../src/config.mjs';
import { runCli, parseArgs, RESTART_EXIT_CODE } from '../src/cli.mjs';
import { createLogger, createRotatingFile } from '../src/log.mjs';
import { tmpDir, fakeFetch, joinGuest, wait, SERVER, until } from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/cso-server.mjs', import.meta.url));
const PW = 'correct horse battery';
const io = (cwd, extra = {}) => {
  const out = [], err = [];
  return { cwd, env: {}, fetch: fakeFetch(), out: (s) => out.push(s), err: (s) => err.push(s), stdin: null, signals: false, lines: out, errors: err, ...extra };
};
// A LAN server folder that starts on free ports with nothing broadcast.
function lanDir(extra = {}) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ name: 'Box', lanMode: true, lanAuth: ['guest'], host: '127.0.0.1', port: 0, httpPort: 0, lanBroadcast: false, mdns: false, ...extra }));
  return dir;
}
const setJson = (dir, patch) => { const f = path.join(dir, 'server.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch })); };

test('headless: server.properties < server.json < environment < --headless; log settings; panel off by default', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'server.properties'), 'headless=true\nlog-format=json\nlog-file=logs/server.log\n');
  let c = loadConfig({ dir, env: {} }).config;
  assert.equal(c.headless, true);
  assert.equal(c.logFormat, 'json');
  assert.equal(c.logFile, path.join(dir, 'logs', 'server.log'), 'log file is relative to the server folder');
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ headless: false, logFormat: 'text' }));
  c = loadConfig({ dir, env: {} }).config;
  assert.equal(c.headless, false, 'server.json wins over server.properties');
  assert.equal(c.logFormat, 'text');
  assert.equal(loadConfig({ dir, env: { HEADLESS: '1', LOG_FORMAT: 'json' } }).config.headless, true, 'HEADLESS=1 wins over server.json');
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ headless: true }));
  assert.equal(loadConfig({ dir, env: { HEADLESS: '0' } }).config.headless, false, 'HEADLESS=0 turns it off');
  assert.equal(loadConfig({ dir, env: { HEADLESS: '0' }, overrides: { headless: true } }).config.headless, true, 'the flag wins over the environment');
  assert.deepEqual(parseArgs(['start', '--headless', '--log-format', 'json', '--log-file', 'x.log']).flags, { headless: true, 'log-format': 'json', 'log-file': 'x.log' });
  assert.deepEqual(parseArgs(['start', '--headless', 'extra']).pos, ['start', 'extra'], '--headless takes no value');

  // The admin panel: on by default, off by default when headless, on again only when asked for.
  const base = loadConfig({ dir: tmpDir(), env: {} }).config;
  assert.equal(adminSettings(base).enabled, true);
  assert.equal(adminSettings({ ...base, headless: true }).enabled, false);
  assert.equal(adminSettings({ ...base, headless: true, admin: { enabled: true } }).enabled, true);
  assert.equal(adminSettings(loadConfig({ dir: tmpDir(), env: { HEADLESS: '1', ADMIN_ENABLED: '1' } }).config).enabled, true);
  // Validation of the log settings.
  const bad = validateConfig({ ...base, lanMode: true, logFormat: 'xml', logMaxBytes: 10, logKeep: 99 }).errors.join('\n');
  assert.match(bad, /logFormat/); assert.match(bad, /logMaxBytes/); assert.match(bad, /logKeep/);
});

test('headless start: no stdin, no panel, JSON logs, SIGHUP reload, status, SIGTERM; scheduled restart exits 75', async () => {
  const dir = lanDir({ admin: { port: 0 } });
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const signals = new EventEmitter();
  const exits = [];
  const t = io(dir, { env: { CONSOLE: '1' }, stdin, signals, exit: (c) => exits.push(c) });
  assert.equal(await runCli(['start', '--headless', '--console', '--log-format', 'json'], t), 0, t.errors.join('\n'));
  const host = t.host;
  try {
    assert.equal(stdin.listenerCount('data') + stdin.listenerCount('readable'), 0, 'stdin is never read, even on a TTY with CONSOLE=1 and --console');
    stdin.write('stop\n');
    await wait(50);
    assert.deepEqual(exits, []);
    assert.equal(host.admin, null, 'the admin panel stays off');
    const logs = t.lines.map((l) => JSON.parse(l));
    for (const l of logs) assert.deepEqual(Object.keys(l), ['time', 'level', 'msg']);
    assert.ok(logs.some((l) => l.level === 'warn' && /--console is ignored/.test(l.msg)));
    assert.ok(logs.some((l) => /^LAN server lan:[0-9a-f]{16} on TCP\/UDP \d+/.test(l.msg) && /Headless/.test(l.msg)));
    assert.ok(!t.lines.join('\n').includes('setup token: '));

    // status, as a health check would run it.
    const port = String(host.addr.port);
    let s = io(dir);
    assert.equal(await runCli(['status', '--json', '--port', port], s), 0);
    const st = JSON.parse(s.lines[0]);
    assert.equal(st.ok, true); assert.equal(st.name, 'Box'); assert.equal(st.players, 0); assert.equal(st.address, `127.0.0.1:${port}`);
    s = io(dir);
    assert.equal(await runCli(['status', '--port', port], s), 0);
    assert.match(s.lines[0], /^up {3}127\.0\.0\.1:\d+ - Box, 0\/32 players, version /);

    // SIGHUP: the live config reload.
    setJson(dir, { name: 'Renamed', motd: '&bhi' });
    signals.emit('SIGHUP');
    await until(() => host.server.statusInfo().name === 'Renamed');
    assert.ok(t.lines.some((l) => JSON.parse(l).msg.startsWith('config reloaded')));
    // A broken file is reported and the old settings stay.
    fs.writeFileSync(path.join(dir, 'server.json'), '{oops');
    signals.emit('SIGHUP');
    await until(() => t.lines.some((l) => { const j = JSON.parse(l); return j.level === 'error' && j.msg.startsWith('config reload failed'); }));
    assert.equal(host.server.statusInfo().name, 'Renamed');

    // A scheduled restart of a headless server exits with 75, so systemd's Restart=on-failure brings it back.
    const { c } = await joinGuest(host.addr.port);
    await host.shutdown('scheduled restart');
    assert.deepEqual(exits, [RESTART_EXIT_CODE]);
    const notice = await c.until('notice');
    assert.equal(notice.text, 'The server is shutting down.', 'players are told before they are disconnected');
    s = io(dir);
    assert.equal(await runCli(['status', '--json', '--port', port, '--timeout', '500'], s), 1);
    assert.equal(JSON.parse(s.lines[0]).ok, false);
  } finally { await host.close(); }

  // SIGTERM: shut down, exit 0; a second signal exits at once.
  const dir2 = lanDir();
  const signals2 = new EventEmitter(), exits2 = [];
  const t2 = io(dir2, { signals: signals2, exit: (c) => exits2.push(c) });
  assert.equal(await runCli(['start', '--headless'], t2), 0);
  signals2.emit('SIGTERM');
  signals2.emit('SIGTERM');
  await until(() => exits2.length === 2);
  assert.deepEqual(exits2, [1, 0]);
  assert.match(t2.lines.join('\n'), /SIGTERM: shutting down/);
  assert.match(t2.lines.join('\n'), /warn: SIGTERM again/, 'text logs mark warnings');
  // Without --headless, SIGHUP is not taken over (a closing terminal sends it).
  const signals3 = new EventEmitter();
  const t3 = io(lanDir({ admin: { enabled: false } }), { signals: signals3, exit: () => {} });
  await runCli(['start'], t3);
  assert.equal(signals3.listenerCount('SIGHUP'), 0);
  assert.equal(signals3.listenerCount('SIGTERM'), 1);
  await t3.host.close();
});

test('headless admin panel: no setup token; admin create-owner from stdin or a file, never argv; SIGHUP picks it up', async () => {
  const dir = lanDir({ admin: { enabled: true, port: 0 } });
  const signals = new EventEmitter();
  const t = io(dir, { signals, exit: () => {} });
  assert.equal(await runCli(['start', '--headless'], t), 0);
  const host = t.host;
  try {
    assert.ok(host.admin, 'admin.enabled true turns it on');
    const text = t.lines.join('\n');
    assert.ok(!/setup token: /.test(text), 'the setup token is not printed');
    assert.match(text, /warn: admin panel has no accounts/);
    assert.match(text, /admin create-owner/);
    assert.equal(host.admin.auth.setupToken, null);
    const r = await fetch(`${host.admin.url}api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: host.admin.url.slice(0, -1) }, body: JSON.stringify({ token: 'x', username: 'owner', password: PW }) });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /admin create-owner/);

    // Never on the command line.
    let a = io(dir);
    assert.equal(await runCli(['admin', 'create-owner', 'boss', '--password', PW], a), 2);
    assert.match(a.errors[0], /not taken on the command line/);
    assert.equal(await runCli(['admin', 'create-owner'], io(dir)), 2, 'a username is needed');
    // From stdin.
    a = io(dir, { stdin: Readable.from([`${PW}\n`]) });
    assert.equal(await runCli(['admin', 'create-owner', 'boss'], a), 0, a.errors.join('\n'));
    assert.match(a.lines[0], /owner account boss created/);
    a = io(dir, { stdin: Readable.from(['short\n']) });
    assert.equal(await runCli(['admin', 'create-owner', 'other'], a), 1);
    assert.match(a.errors[0], /at least 10/);
    a = io(dir, { stdin: Readable.from([`${PW}\n`]) });
    assert.equal(await runCli(['admin', 'create-owner', 'boss'], a), 1, 'an existing name is refused');
    // From ADMIN_OWNER_PASSWORD_FILE (one trailing newline dropped).
    fs.writeFileSync(path.join(dir, 'pw.txt'), 'another long password\n', { mode: 0o600 });
    a = io(dir, { env: { ADMIN_OWNER_PASSWORD_FILE: 'pw.txt' } });
    assert.equal(await runCli(['admin', 'set-password', 'boss'], a), 0, a.errors.join('\n'));
    a = io(dir);
    assert.equal(await runCli(['admin', 'list'], a), 0);
    assert.match(a.lines[0], /^boss +owner$/);
    const users = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'admin-users.json'), 'utf8')).users;
    assert.equal(users.boss.role, 'owner');
    assert.ok(!JSON.stringify(users).includes('another long password'), 'only the hash is stored');

    assert.equal(host.admin.auth.login({ username: 'boss', password: 'another long password' }, '1.1.1.1').ok, false, 'not yet: the running server reads accounts on reload');
    signals.emit('SIGHUP');
    await until(() => t.lines.some((l) => l.includes('config reloaded')));
    assert.equal(host.admin.auth.login({ username: 'boss', password: 'another long password' }, '1.1.1.2').ok, true);
  } finally { await host.close(); }
});

test('logs: JSON lines and text lines; the log file rotates by size and keeps logKeep old files', () => {
  const lines = [];
  const at = () => new Date('2026-12-12T10:00:00.000Z');
  const j = createLogger({ format: 'json', out: (s) => lines.push(s), now: at });
  j('hello'); j('slow', 'warn'); j('SCRIPT ERROR: x.lua:1: boom');
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [
    { time: '2026-12-12T10:00:00.000Z', level: 'info', msg: 'hello' },
    { time: '2026-12-12T10:00:00.000Z', level: 'warn', msg: 'slow' },
    { time: '2026-12-12T10:00:00.000Z', level: 'error', msg: 'SCRIPT ERROR: x.lua:1: boom' },
  ]);
  const tl = [];
  const tx = createLogger({ out: (s) => tl.push(s), now: at });
  tx('hello'); tx('slow', 'warn'); tx('SCRIPT ERROR: y');
  assert.deepEqual(tl, ['2026-12-12T10:00:00.000Z hello', '2026-12-12T10:00:00.000Z warn: slow', '2026-12-12T10:00:00.000Z SCRIPT ERROR: y'], 'text lines look as they always did');

  const dir = tmpDir(), file = path.join(dir, 'logs', 'server.log');
  const log = createLogger({ format: 'json', file, maxBytes: 4096, keep: 2, out: () => {} });
  for (let i = 0; i < 200; i++) log(`line ${i} ${'x'.repeat(80)}`);
  log.close();
  const files = fs.readdirSync(path.dirname(file)).sort();
  assert.deepEqual(files, ['server.log', 'server.log.1', 'server.log.2'], 'two old files kept, older ones dropped');
  for (const f of files) assert.ok(fs.statSync(path.join(dir, 'logs', f)).size <= 4096);
  const last = fs.readFileSync(file, 'utf8').trim().split('\n').at(-1);
  assert.match(JSON.parse(last).msg, /^line 199 /);
  assert.ok(fs.readFileSync(`${file}.1`, 'utf8').trim().split('\n').every((l) => JSON.parse(l).level === 'info'));
  // An existing file is appended to, and its size counts.
  const f2 = path.join(dir, 'b.log');
  fs.writeFileSync(f2, 'y'.repeat(4000) + '\n');
  const r = createRotatingFile(f2, { maxBytes: 4096, keep: 1 });
  r.write('z'.repeat(200)); r.close();
  assert.equal(fs.readFileSync(f2, 'utf8'), `${'z'.repeat(200)}\n`);
  assert.equal(fs.readFileSync(`${f2}.1`, 'utf8').length, 4001);
});

test('doctor: headless warnings', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({
    headless: true, port: 0, httpPort: 0, serverId: SERVER, secret: 's'.repeat(40),
    admin: { enabled: true, host: '0.0.0.0', port: 0 }, rcon: { enabled: true, password: 'shortish1' },
    restartSchedule: { times: ['04:00'] }, logFile: 'logs/server.log',
  }));
  const t = io(dir);
  await runCli(['doctor', '--offline'], t);
  const text = t.lines.join('\n');
  assert.match(text, /ok {3}headless on - admin panel on 0\.0\.0\.0:0, RCON on 127\.0\.0\.1:25575, logs text \+ /);
  assert.match(text, /warn config - the admin panel listens on 0\.0\.0\.0/);
  assert.match(text, /warn admin panel has no accounts - create the owner with: cso-server admin create-owner/);
  assert.match(text, /warn RCON password is short/);
  assert.match(text, /warn server secret in a config file - move it to the CSO_SERVER_SECRET/);
  assert.match(text, /warn scheduled restarts - the server exits with code 75/);
  // RCON without a password is an error; the secret in the environment is fine.
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ headless: true, port: 0, httpPort: 0, serverId: SERVER, rcon: { enabled: true } }));
  const t2 = io(dir, { env: { CSO_SERVER_SECRET: 's'.repeat(40) } });
  assert.equal(await runCli(['doctor', '--offline'], t2), 1);
  const text2 = t2.lines.join('\n');
  assert.match(text2, /FAIL config - rcon\.password/);
  assert.match(text2, /admin panel off/);
  assert.ok(!/server secret in a config file/.test(text2));
});

// The real thing: a child process with stdin from /dev/null or an unused pipe, real signals.
test('headless process: closed stdin, SIGHUP reload, status as a health check, SIGTERM exits 0', { skip: process.platform === 'win32' }, async () => {
  const dir = lanDir({ name: 'Proc' });
  const child = spawn(process.execPath, [BIN, 'start', '--log-format', 'json'], { cwd: dir, env: { ...process.env, HEADLESS: '1', CONSOLE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
  try {
    const started = await until(() => out.find((l) => /on TCP\/UDP \d+/.test(l.msg)), 10_000);
    const port = /TCP\/UDP (\d+)/.exec(started.msg)[1];
    child.stdin.write('stop\n');   // ignored: headless reads no console even with CONSOLE=1
    child.stdin.end();
    await wait(200);
    assert.equal(child.exitCode, null, `still running (stderr: ${stderr})`);
    const health = spawn(process.execPath, [BIN, 'status', '--port', port], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(await new Promise((r) => health.on('exit', r)), 0);
    setJson(dir, { name: 'Proc 2' });
    child.kill('SIGHUP');
    await until(() => out.find((l) => l.msg.startsWith('config reloaded')), 5000);
    const t = io(dir);
    assert.equal(await runCli(['status', '--json', '--port', port], t), 0);
    assert.equal(JSON.parse(t.lines[0]).name, 'Proc 2');
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 0, sig: null });
    assert.ok(out.some((l) => l.msg === 'SIGTERM: shutting down'));
    const after = spawn(process.execPath, [BIN, 'status', '--port', port, '--timeout', '500'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(await new Promise((r) => after.on('exit', r)), 1);
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }

  // stdin from /dev/null.
  const c2 = spawn(process.execPath, [BIN, 'start', '--headless'], { cwd: lanDir(), stdio: ['ignore', 'pipe', 'pipe'] });
  let o2 = '';
  c2.stdout.on('data', (d) => { o2 += d; });
  const e2 = new Promise((r) => c2.on('exit', (code) => r(code)));
  try {
    await until(() => /on TCP\/UDP \d+/.test(o2), 10_000);
    await wait(150);
    assert.equal(c2.exitCode, null, 'an empty stdin does not stop it');
    c2.kill('SIGINT');
    assert.equal(await e2, 0);
  } finally { if (c2.exitCode === null) c2.kill('SIGKILL'); }
});

test('start with its HTTP port taken says so and exits, so systemd or Docker can start it again', async () => {
  const other = net.createServer();
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const { port } = other.address();
  const child = spawn(process.execPath, [BIN, 'start', '--headless'], { cwd: lanDir({ httpPort: port }), stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text += d; });
  const exited = new Promise((r) => child.on('exit', r));
  const late = setTimeout(() => child.kill('SIGKILL'), 20_000);   // killed: the code is null
  try {
    assert.equal(await exited, 1, text);
    assert.match(text, new RegExp(`EADDRINUSE.*:${port}`));
  } finally { clearTimeout(late); other.close(); }
});
