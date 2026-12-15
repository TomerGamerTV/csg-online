// The server console commands, shared by the terminal, the web admin panel and RCON.
// consoleCommand(host, line, {out, exit}) -> whatever the command returns (a Promise for slow ones); output goes to out().
export const CONSOLE_HELP = 'players | status | say <text> | kick <id|name> [reason] | ban <id|name> [minutes] [reason] | unban <id> | bans | mute <id|name> [minutes] [reason] | unmute <id> | warn <id|name> <reason> | op <id> [mod|admin|owner] | deop <id> | whitelist on|off|add|remove|list [id|name] | reload | audit [n] | heartbeat | resources | ensure|restart|stop <resource> | gameplay | wipe-sandbox confirm | stop';

export function consoleCommand(host, line, io) {
  const server = host.server;
  const [cmd, who = '', ...rest] = line.trim().split(/\s+/);
  const log = io.out;
  const byName = (w) => (/^-?\d+$/.test(w) ? Number(w) : server.list().find((p) => p.name.toLowerCase() === w.toLowerCase())?.id);
  if (!cmd) return null;
  const res = host.resources;
  // Commands that resources registered (FiveM RegisterCommand, cso.consoleCommand) come first.
  if (res && res.runConsoleCommand(line, log)) return null;
  if (cmd === 'help') return log(`${CONSOLE_HELP}${res?.consoleCommands.size ? ` | ${[...res.consoleCommands.keys()].join(' | ')}` : ''}`);
  if (cmd === 'players') return log(server.list().map((p) => `${p.id} ${p.name}${p.status ? ` (${p.status})` : ''}`).join('\n') || 'nobody');
  if (cmd === 'status') return log(JSON.stringify(server.statusInfo()));
  if (cmd === 'bans') return log(JSON.stringify(server.bans(), null, 1));
  if (cmd === 'say') return server.say([who, ...rest].join(' '));
  if (cmd === 'heartbeat') return server.heartbeat().then((j) => log(JSON.stringify(j)));
  if (cmd === 'reload') return server.content?.scan().then((m) => log(`mods: ${m.files.length} files, ${m.totalBytes} bytes, ${server.content.rejected().length} rejected`));
  // Gameplay handoff (spec/PROTOCOL.md §7.1): the settings, and the wipe of every sandbox character on the account server.
  if (cmd === 'gameplay') { const g = server.gameplay(); return log(g.active ? `gameplay on: players play CSG Online in this server's sandbox (character: ${g.character})` : server.lanMode ? 'gameplay: not on LAN servers (the host app hands LAN players to CSG Online)' : 'gameplay off'); }
  if (cmd === 'wipe-sandbox') {
    if (who !== 'confirm') return log('wipe-sandbox confirm: deletes every sandbox character of this server (saves, stats, money) on the account server. It can\'t be undone.');
    return server.wipeSandbox(io.by || 'console').then((r) => log(r.ok ? `wiped: ${r.profiles} sandbox characters deleted` : `wipe failed: ${r.error || r.status}`));
  }
  if (cmd === 'audit') return log(server.audit.recent(Number(who) || 20).map((e) => JSON.stringify(e)).join('\n') || 'nothing yet');
  if (cmd === 'resources') return log(res ? res.list().map((r) => `${r.name.padEnd(24)} ${r.kind.padEnd(7)} ${r.state}${r.error ? ` (${r.error})` : ''}`).join('\n') || 'no resources' : 'no resources');
  if ((cmd === 'ensure' || cmd === 'restart' || cmd === 'start' || (cmd === 'stop' && who)) && res) {
    if (!res.has(who)) return log(`no resource ${who}`);
    if (cmd === 'stop') return log(res.stop(who) ? `stopped ${who}` : `${who} was not running`);
    const ok = cmd === 'start' ? res.start(who) : res.restart(who);
    server.audit.record({ action: `resource-${cmd}`, by: io.by || 'console', target: who });
    return log(ok ? `${who} started` : `${who} failed: ${res.list().find((r) => r.name === who)?.error || 'see the log'}`);
  }
  if (cmd === 'stop') return host.close().then(() => io.exit?.(0));
  if (cmd === 'whitelist') {
    const m = server.moderation;
    if (who === 'on' || who === 'off') { m.setWhitelist(who === 'on'); server.audit.record({ action: `whitelist-${who}`, by: io.by || 'console' }); return log(`whitelist ${who}`); }
    if (who === 'add' && rest[0]) { m.whitelistAdd(byName(rest[0]) ?? rest[0]); return log('added'); }
    if (who === 'remove' && rest[0]) return log(m.whitelistRemove(byName(rest[0]) ?? rest[0]) ? 'removed' : 'not on the whitelist');
    return log(JSON.stringify(m.whitelist()));
  }
  const by = io.by || 'console';
  const sub = byName(who);
  if (!Number.isSafeInteger(sub)) return log(cmd in { kick: 1, ban: 1, unban: 1, mute: 1, unmute: 1, warn: 1, op: 1, deop: 1 } ? `no player ${who}` : CONSOLE_HELP);
  if (cmd === 'kick') { const ok = server.kick(sub, rest.join(' ') || 'kicked'); if (ok) server.audit.record({ action: 'kick', by, target: sub, reason: rest.join(' ') }); return log(ok ? 'kicked' : 'not here'); }
  if (cmd === 'unban') return log(server.unban(sub, by) ? 'unbanned' : 'not banned here');
  if (cmd === 'unmute') return log(server.unmute(sub, by) ? 'unmuted' : 'not muted here');
  if (cmd === 'warn') { server.warn(sub, { reason: rest.join(' '), by }); return log('warned'); }
  if (cmd === 'op') { server.moderation.setOp(sub, rest[0] || 'mod', { by }); server.audit.record({ action: 'op', by, target: sub, role: rest[0] || 'mod' }); return log('done'); }
  if (cmd === 'deop') return log(server.moderation.deop(sub) ? 'done' : 'not an operator');
  if (cmd === 'ban' || cmd === 'mute') {
    const minutes = /^\d+$/.test(rest[0] || '') ? Number(rest.shift()) : null;
    server[cmd](sub, { minutes, reason: rest.join(' '), by });
    return log(cmd === 'ban' ? 'banned' : 'muted');
  }
  return log(CONSOLE_HELP);
}

// Runs a command and collects what it printed. -> lines
export async function runConsole(host, line, { by = 'console', allowStop = true } = {}) {
  const out = [];
  const first = String(line).trim().split(/\s+/);
  if (!allowStop && first[0] === 'stop' && first.length === 1) return ['Only the owner can shut the server down.'];
  try { await consoleCommand(host, String(line), { out: (s) => out.push(String(s)), by, exit: (c) => setTimeout(() => process.exit(c), 50) }); }
  catch (e) { out.push(`error: ${e.message}`); }
  return out;
}
