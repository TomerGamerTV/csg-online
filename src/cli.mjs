// The cso-server command line: init, start, status, doctor, admin, import fivem|ragemp.
// runCli(argv, io) -> exit code (start resolves once the server is up and leaves it running). More commands can be
// added with registerCommand(name, fn, help).
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dgram from 'node:dgram';
import readline from 'node:readline';
import { loadConfig, validateConfig, initServerDir, checkImage, IMAGES, adminSettings, rconSettings, headlessWarnings } from './config.mjs';
import { createLogger } from './log.mjs';
import { createAdminAuth } from './admin/auth.mjs';
import { readJson } from './moderation/atomic.mjs';
import { scanRoots } from './content/manifest.mjs';
import { startHost, VERSION } from './app.mjs';
import { consoleCommand } from './console.mjs';
import { importFivem } from './import/fivem.mjs';
import { importRagemp } from './import/ragemp.mjs';

export { consoleCommand };

export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--') && !['lan', 'force', 'offline', 'console', 'no-copy', 'json', 'headless'].includes(a.slice(2))) { flags[a.slice(2)] = next; i++; } else flags[a.slice(2)] = true;
  }
  return { pos, flags };
}

const commands = new Map();
export function registerCommand(name, fn, help = '') { commands.set(name, { fn, help }); }

function usage(io) {
  io.out(`cso-server ${VERSION}\n\n${[...commands].map(([n, c]) => `  ${c.help || n}`).join('\n')}`);
  return 0;
}

function overridesOf(flags, cwd = process.cwd()) {
  const o = {};
  if (flags.lan) o.lanMode = true;
  if (flags.headless === true) o.headless = true;
  if (typeof flags['log-format'] === 'string') o.logFormat = flags['log-format'];
  if (typeof flags['log-file'] === 'string') o.logFile = path.resolve(cwd, flags['log-file']);
  for (const [f, k] of [['port', 'port'], ['http-port', 'httpPort'], ['host', 'host'], ['name', 'name']]) if (flags[f] !== undefined && flags[f] !== true) o[k] = flags[f];
  return o;
}

// ---- init ----
registerCommand('init', async ({ pos, flags }, io) => {
  const dir = path.resolve(io.cwd, pos[0] || '.');
  const r = initServerDir(dir, { lan: !!flags.lan, name: typeof flags.name === 'string' ? flags.name : '', port: Number(flags.port) || 7777, force: !!flags.force });
  for (const f of r.created) io.out(`created ${path.relative(io.cwd, f) || '.'}`);
  for (const f of r.kept) io.out(`kept    ${path.relative(io.cwd, f) || '.'}`);
  io.out(flags.lan ? '\nLAN server ready. Start it with: cso-server start' : '\nNext: add the server on your account page, put its id in server.json and its secret in CSO_SERVER_SECRET, then run: cso-server doctor');
  return 0;
}, 'init [dir] [--lan] [--name <name>] [--port <n>] [--force]   create server.json, mods/, resources/, data/');

// ---- start ----
// Exit code of a headless server stopped by its restart schedule, so a service manager that only restarts on
// failure brings it back (systemd: RestartForceExitStatus=75). 75 is EX_TEMPFAIL.
export const RESTART_EXIT_CODE = 75;
const countAdminAccounts = (dataDir) => { try { return Object.keys(readJson(path.join(dataDir, 'admin-users.json'), { users: {} }).users || {}).length; } catch { return null; } };

registerCommand('start', async ({ flags }, io) => {
  const { config, sources } = loadConfig({ dir: io.cwd, configPath: typeof flags.config === 'string' ? flags.config : null, env: io.env, overrides: overridesOf(flags, io.cwd) });
  const headless = config.headless === true;
  const { errors, warnings } = validateConfig(config);
  // Before the log is open: JSON lines when asked for, the familiar text otherwise. Both on stderr.
  const early = (level, msg) => io.err(config.logFormat === 'json' ? JSON.stringify({ time: new Date().toISOString(), level, msg }) : msg);
  for (const w of warnings) early('warn', `warning: ${w}`);
  if (errors.length) { for (const e of errors) early('error', `config: ${e}`); early('error', 'Fix these (cso-server doctor checks everything) and start again.'); return 1; }
  const log = createLogger({ format: config.logFormat, file: config.logFile || null, maxBytes: config.logMaxBytes, keep: config.logKeep, out: io.out });
  const exit = (c) => { log.close(); return io.exit ? io.exit(c) : process.exit(c); };
  if (headless) {
    for (const w of headlessWarnings(config, { env: io.env, adminAccounts: adminSettings(config).enabled ? countAdminAccounts(config.dataDir) : null })) log(`${w.what}: ${w.detail}`, w.level === 'FAIL' ? 'error' : 'warn');
    if (flags.console) log('--console is ignored in headless mode (use RCON or the admin panel)', 'warn');
  }
  const onShutdown = io.signals === false ? null : (reason) => host.close().then(() => exit(headless && reason === 'scheduled restart' ? RESTART_EXIT_CODE : 0));
  const host = await startHost(config, { log, fetch: io.fetch, env: io.env, onShutdown });
  const http = host.server.httpAddress();
  log(`${config.lanMode ? 'LAN' : 'community'} server ${host.server.serverId} on TCP/UDP ${host.addr.port}${http ? `, HTTP ${http.port}` : ''} (config: ${sources.join(', ') || 'defaults'}).${headless ? ' Headless: no console; SIGHUP reloads the config, SIGTERM stops.' : ' Type "help" for the console.'}`);
  io.host = host;
  io.log = log;
  // Signals: io.signals false (tests) handles none; an EventEmitter stands in for process (tests).
  const sigs = io.signals === false ? null : io.signals && typeof io.signals.on === 'function' ? io.signals : process;
  if (sigs) {
    let stopping = false;
    const stop = (sig) => {
      if (stopping) { log(`${sig} again: exiting without waiting`, 'warn'); return exit(1); }
      stopping = true;
      log(`${sig}: shutting down`);
      host.close().then(() => exit(0), (e) => { log(`shutdown: ${e.message}`, 'error'); exit(1); });
    };
    for (const sig of ['SIGINT', 'SIGTERM']) sigs.on(sig, () => stop(sig));
    // A terminal that closes sends SIGHUP too, so only headless servers (no terminal) take it as "reload".
    if (headless && process.platform !== 'win32') {
      sigs.on('SIGHUP', () => {
        log('SIGHUP: reloading the config');
        host.reloadConfig().catch((e) => log(`config reload failed, the old settings stay: ${e.message}`, 'error'));
      });
    }
  }
  // Headless never touches stdin: it may be closed, /dev/null, or a pipe nobody writes to.
  if (!headless) {
    const stdin = io.stdin === undefined ? process.stdin : io.stdin;
    if (stdin && (stdin.isTTY || io.env.CONSOLE === '1' || flags.console)) {
      readline.createInterface({ input: stdin }).on('line', (line) => {
        try { const r = consoleCommand(host, line, { out: log, exit }); r?.catch?.((e) => log(e.message)); } catch (e) { log(e.message); }
      });
    }
  }
  return 0;
}, 'start [--config server.json] [--lan] [--port <n>] [--http-port <n>] [--headless] [--log-format text|json] [--log-file <path>]   run the server');

// ---- status ----
// One {"t":"status"} line over TCP (spec/PROTOCOL.md §2.2). -> the status object; throws when nothing answers.
export function probeStatus(host, port, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = '';
    const done = (fn, v) => { clearTimeout(timer); sock.destroy(); fn(v); };
    const timer = setTimeout(() => done(reject, new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write('{"t":"status"}\n'));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) { if (buf.length > 16384) done(reject, new Error('answer too long')); return; }
      try { const m = JSON.parse(buf.slice(0, i)); if (m?.t !== 'status') throw new Error(`unexpected answer ${JSON.stringify(m?.t)}`); done(resolve, m); } catch (e) { done(reject, e); }
    });
    sock.on('error', (e) => done(reject, e));
    sock.on('close', () => done(reject, new Error('closed without an answer')));
  });
}

registerCommand('status', async ({ flags }, io) => {
  let address = '';
  const fail = (error) => { io.out(flags.json ? JSON.stringify({ ok: false, address, error }) : `down ${address} - ${error}`); return 1; };
  let config;
  try { config = loadConfig({ dir: io.cwd, configPath: typeof flags.config === 'string' ? flags.config : null, env: io.env, overrides: overridesOf(flags, io.cwd) }).config; } catch (e) { return fail(e.message); }
  const host = !config.host || config.host === '0.0.0.0' ? '127.0.0.1' : config.host === '::' ? '::1' : config.host;
  const port = Number(config.port);
  address = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail('no game port to ask (port is 0 or not set; pass --port)');
  try {
    const s = await probeStatus(host, port, Number(flags.timeout) > 0 ? Number(flags.timeout) : 3000);
    io.out(flags.json ? JSON.stringify({ ok: true, address, ...s }) : `up   ${address} - ${s.name || s.serverId}, ${s.players}/${s.maxPlayers} players, version ${s.version}`);
    return 0;
  } catch (e) { return fail(e.message); }
}, 'status [--json] [--config server.json] [--host <addr>] [--port <n>] [--timeout <ms>]   ask the running server; exit 0 when it answers (for health checks)');

// ---- admin (panel accounts, made on this machine) ----
const MAX_PASSWORD_INPUT = 4096;
// The password: ADMIN_OWNER_PASSWORD_FILE, else stdin (first line; typed twice and hidden on a terminal).
async function readPassword(io, { confirm = true } = {}) {
  const file = io.env.ADMIN_OWNER_PASSWORD_FILE;
  if (file) return fs.readFileSync(path.resolve(io.cwd, file), 'utf8').replace(/\r?\n$/, '');
  const stdin = io.stdin === undefined ? process.stdin : io.stdin;
  if (!stdin) throw new Error('no password: pipe it on stdin or set ADMIN_OWNER_PASSWORD_FILE');
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    const write = io.prompt || ((t) => process.stderr.write(t));
    const a = await promptHidden(stdin, write, 'Password: ');
    if (confirm && a !== await promptHidden(stdin, write, 'Again: ')) throw new Error('the two passwords differ');
    return a;
  }
  let data = '';
  stdin.setEncoding?.('utf8');
  for await (const chunk of stdin) { data += chunk; if (data.includes('\n') || data.length > MAX_PASSWORD_INPUT) break; }
  return data.split(/\r?\n/)[0];
}
function promptHidden(stdin, write, label) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const end = () => { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); write('\n'); };
    const onData = (d) => {
      for (const ch of String(d)) {
        if (ch === '\r' || ch === '\n') { end(); return resolve(buf); }
        if (ch === '\u0003' || ch === '\u0004') { end(); return reject(new Error('cancelled')); }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1); else if (buf.length < MAX_PASSWORD_INPUT) buf += ch;
      }
    };
    write(label);
    stdin.setEncoding?.('utf8');
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

registerCommand('admin', async ({ pos, flags }, io) => {
  const [sub, username] = pos;
  const help = 'usage: cso-server admin create-owner <username> | set-password <username> | list   (the password comes from stdin or the file in ADMIN_OWNER_PASSWORD_FILE)';
  if (flags.password !== undefined) { io.err('Passwords are not taken on the command line (they would show in the process list and shell history). Pipe it on stdin or set ADMIN_OWNER_PASSWORD_FILE.'); return 2; }
  if (!['create-owner', 'set-password', 'list'].includes(sub) || (sub !== 'list' && !username)) { io.err(help); return 2; }
  const { config } = loadConfig({ dir: io.cwd, configPath: typeof flags.config === 'string' ? flags.config : null, env: io.env, overrides: overridesOf(flags, io.cwd) });
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o750 });
  const auth = createAdminAuth({ dataDir: config.dataDir });
  if (sub === 'list') {
    const users = auth.users();
    io.out(users.map((u) => `${u.username.padEnd(24)} ${u.role}`).join('\n') || 'no accounts');
    return 0;
  }
  const exists = auth.users().some((u) => u.username === username);
  if (sub === 'create-owner' && exists) { io.err(`${username} already exists (cso-server admin set-password ${username} changes its password)`); return 1; }
  if (sub === 'set-password' && !exists) { io.err(`no account ${username}`); return 1; }
  const password = await readPassword(io, { confirm: true });
  const r = sub === 'create-owner' ? auth.addUser({ username, password, role: 'owner' }, 'command line') : auth.setPassword(username, password);
  if (!r.ok) { io.err(r.error); return 1; }
  io.out(sub === 'create-owner'
    ? `owner account ${username} created in ${path.join(config.dataDir, 'admin-users.json')}. A running server picks it up on reload (SIGHUP) or restart.`
    : `password of ${username} changed. Signed-in sessions stay until they expire or the server restarts.`);
  return 0;
}, 'admin create-owner|set-password <username> | admin list   panel accounts (password from stdin or ADMIN_OWNER_PASSWORD_FILE)');

// ---- doctor ----
const canBind = (kind, port, host) => new Promise((resolve) => {
  if (!port) return resolve(true);
  if (kind === 'udp') {
    const s = dgram.createSocket(host?.includes(':') ? 'udp6' : 'udp4');
    s.once('error', () => resolve(false));
    return s.bind(port, host, () => s.close(() => resolve(true)));
  }
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, host, () => s.close(() => resolve(true)));
});

registerCommand('doctor', async ({ flags }, io) => {
  const results = [];
  const check = (level, what, detail = '') => { results.push(level); io.out(`${level.padEnd(4)} ${what}${detail ? ` - ${detail}` : ''}`); };
  const major = Number(process.versions.node.split('.')[0]);
  check(major >= 22 ? 'ok' : 'FAIL', `Node ${process.versions.node}`, major >= 22 ? '' : 'Node 22 or newer is needed');
  let config;
  try {
    const r = loadConfig({ dir: io.cwd, configPath: typeof flags.config === 'string' ? flags.config : null, env: io.env, overrides: overridesOf(flags, io.cwd) });
    config = r.config;
    check(r.sources.length ? 'ok' : 'warn', 'config', r.sources.length ? r.sources.join(', ') : 'no server.json or server.properties: defaults only (cso-server init makes one)');
  } catch (e) { check('FAIL', 'config', e.message); return 1; }
  const v = validateConfig(config);
  for (const e of v.errors) check('FAIL', 'config', e);
  for (const w of v.warnings) check('warn', 'config', w);
  if (!v.errors.length) check('ok', `${config.lanMode ? 'LAN' : 'public'} server settings`);
  const ad = adminSettings(config), rc = rconSettings(config);
  check('ok', `headless ${config.headless ? 'on' : 'off'}`, `admin panel ${ad.enabled ? `on ${ad.host}:${ad.port}` : 'off'}, RCON ${rc.enabled ? `on ${rc.host}:${rc.port}` : 'off'}, logs ${config.logFormat}${config.logFile ? ` + ${config.logFile}` : ''}`);
  const ports = [['tcp', config.port, 'game port (TCP)', config.host], ['udp', config.port, 'status port (UDP)', config.host], ['tcp', config.httpPort, 'content port (HTTP)', config.host]];
  if (ad.enabled && ad.port) ports.push(['tcp', ad.port, 'admin panel port', ad.host]);
  if (rc.enabled && rc.port) ports.push(['tcp', rc.port, 'RCON port', rc.host]);
  for (const [kind, port, label, bindHost] of ports) {
    if (!port) continue;
    check((await canBind(kind, port, bindHost)) ? 'ok' : 'FAIL', `${label} ${port}`, '');
    if (results.at(-1) === 'FAIL') io.out('     in use by another program, or not allowed: pick another port or stop the other server');
  }
  try { fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o750 }); fs.accessSync(config.dataDir, fs.constants.W_OK); check('ok', `data folder ${config.dataDir}`); } catch (e) { check('FAIL', `data folder ${config.dataDir}`, e.message); }
  for (const w of headlessWarnings(config, { env: io.env, adminAccounts: ad.enabled ? countAdminAccounts(config.dataDir) : null })) check(w.level, w.what, w.detail);
  for (const kind of Object.keys(IMAGES)) {
    const img = checkImage(config.dir, kind);
    if (!img) check('warn', IMAGES[kind].file, 'not there (optional)');
    else if (!img.ok) check('FAIL', IMAGES[kind].file, img.error);
    else check('ok', IMAGES[kind].file, `${img.bytes.length} bytes`);
  }
  try {
    const r = await scanRoots([{ dir: config.modsDir, prefix: '' }]);
    const bytes = r.files.reduce((n, f) => n + f.size, 0);
    check('ok', 'mods', `${r.files.length} files, ${(bytes / 1048576).toFixed(1)} MiB${bytes > 50 * 1048576 ? ' (players are asked before downloading over 50 MiB)' : ''}`);
    for (const x of r.rejected.slice(0, 20)) check('warn', `mods/${x.path}`, `left out: ${x.reason}`);
    if (r.rejected.length > 20) check('warn', 'mods', `${r.rejected.length - 20} more files left out`);
  } catch (e) { check('FAIL', 'mods', e.message); }
  const needsAccount = !config.lanMode || config.lanAuth.includes('online') || config.lanAuth.includes('cert');
  if (needsAccount && !flags.offline) {
    try {
      const ctl = AbortSignal.timeout(5000);
      const r = await (io.fetch || fetch)(`${String(config.accountUrl).replace(/\/+$/, '')}/cso/keys`, { signal: ctl });
      const j = await r.json();
      const keys = (j.keys || []).filter((k) => k.alg === 'Ed25519');
      check(keys.length ? 'ok' : 'FAIL', `account server ${config.accountUrl}`, keys.length ? `${keys.length} signing key(s)` : 'no signing keys in /cso/keys');
    } catch (e) { check(config.lanMode ? 'warn' : 'FAIL', `account server ${config.accountUrl}`, `${e.message}${config.lanMode ? ' (LAN: cached keys are used when offline)' : ''}`); }
  }
  const failed = results.filter((r) => r === 'FAIL').length;
  io.out(failed ? `\n${failed} problem(s) to fix.` : '\nAll set.');
  return failed ? 1 : 0;
}, 'doctor [--config server.json] [--offline] [--headless]   check the setup');

// ---- import fivem | ragemp ----
registerCommand('import', async ({ pos, flags }, io) => {
  const [kind, src] = pos;
  const tools = { fivem: importFivem, ragemp: importRagemp };
  if (!tools[kind] || !src) {
    io.err('usage: cso-server import fivem|ragemp <server folder> [--out <new folder>] [--lan] [--no-copy] [--force] [--json]');
    return 2;
  }
  const r = tools[kind](path.resolve(io.cwd, src), { out: typeof flags.out === 'string' ? path.resolve(io.cwd, flags.out) : null, lan: !!flags.lan, copy: !flags['no-copy'], force: !!flags.force, version: VERSION });
  if (flags.json) io.out(JSON.stringify(r.report, null, 2));
  else for (const l of r.lines) io.out(l);
  return 0;
}, 'import fivem|ragemp <folder> [--out <folder>] [--lan] [--no-copy]   bring over a FiveM or RAGE:MP server');

registerCommand('help', async (a, io) => usage(io), 'help');

export async function runCli(argv, io = {}) {
  // Defaults are filled in on the caller's object, so it can read io.host after start.
  // stdin is left undefined (process.stdin is only touched by the commands that read it, never by a headless start).
  const defaults = { cwd: process.cwd(), env: process.env, out: (s) => console.log(s), err: (s) => console.error(s) };
  for (const [k, v] of Object.entries(defaults)) if (io[k] === undefined) io[k] = v;
  const { pos, flags } = parseArgs(argv);
  const name = pos.shift() || 'help';
  if (flags.version) { io.out(VERSION); return 0; }
  const c = commands.get(name);
  if (!c) { io.err(`unknown command ${name}`); usage(io); return 2; }
  try { return await c.fn({ pos, flags }, io); } catch (e) { io.err(e.message); return 1; }
}
