// Discord webhook notices: players joining and leaving, kicks, bans, mutes and warnings, server start and stop, and
// (when turned on) the chat.
//
// Only https://discord.com/api/webhooks/<id>/<token> and https://canary.discord.com/... are accepted, so the server
// can't be pointed at anything else. Every message has allowed_mentions {parse: []}: a player named "@everyone"
// pings nobody. Messages go out one at a time (at most 5 in a burst, then one every 2.5 s), the queue keeps the
// newest 100, and a 429 answer is waited out. Chat lines that wait next to each other go out as one message, a line each;
// every other notice is a message of its own.
export const WEBHOOK_RE = /^https:\/\/(?:canary\.)?discord\.com\/api\/webhooks\/(\d{15,25})\/([A-Za-z0-9_-]{30,100})$/;
export const DEFAULT_EVENTS = Object.freeze(['join', 'leave', 'kick', 'ban', 'unban', 'mute', 'warn', 'start', 'stop']);

const MESSAGE_MAX = 2000;   // characters Discord takes in one message

export function validateWebhookUrl(url) {
  if (url === '' || url == null) return { ok: true, url: '' };
  const s = String(url).trim();
  let u;
  try { u = new URL(s); } catch { return { ok: false, error: 'not a URL' }; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return { ok: false, error: 'only plain https://discord.com/api/webhooks/... URLs' };
  if (!WEBHOOK_RE.test(`${u.origin}${u.pathname}`) || s !== `${u.origin}${u.pathname}`) return { ok: false, error: 'must be https://discord.com/api/webhooks/<id>/<token> (or canary.discord.com)' };
  return { ok: true, url: s };
}
// For showing in the panel: the id, not the token.
export const maskWebhook = (url) => { const m = WEBHOOK_RE.exec(String(url || '')); return m ? `https://discord.com/api/webhooks/${m[1]}/••••` : ''; };

// Markdown and mention characters in player-supplied text are escaped so they show as typed.
export const escapeDiscord = (s) => String(s ?? '').replace(/[\\*_~`|>#[\]()-]/g, '\\$&').replace(/@/g, '@\u200b').slice(0, 1800);

export function createWebhookNotifier({ url = '', events = DEFAULT_EVENTS, chat = false, fetch = globalThis.fetch, log = () => {}, burst = 5, everyMs = 2500, now = () => Date.now(), serverName = () => '' } = {}) {
  let target = validateWebhookUrl(url).ok ? String(url || '').trim() : '';
  let enabled = new Set(events);
  let relayChat = !!chat;
  const queue = [];   // {text, chat}
  let tokens = burst, last = now(), busy = false, pausedUntil = 0, dropped = 0, sent = 0, timer = null;
  const refill = () => { const t = now(); tokens = Math.min(burst, tokens + (t - last) / everyMs); last = t; };
  function schedule(ms) { if (timer) return; timer = setTimeout(() => { timer = null; pump(); }, Math.max(10, ms)); timer.unref?.(); }
  async function pump() {
    if (busy || !queue.length || !target) return;
    if (now() < pausedUntil) return schedule(pausedUntil - now());
    refill();
    if (tokens < 1) return schedule((1 - tokens) * everyMs);
    tokens -= 1;
    busy = true;
    const next = queue.shift();
    while (next.chat && queue[0]?.chat && next.text.length + 1 + queue[0].text.length <= MESSAGE_MAX) next.text += `\n${queue.shift().text}`;
    try {
      const r = await fetch(`${target}?wait=false`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: next.text, allowed_mentions: { parse: [] } }) });
      if (r.status === 429) {
        let retry = 5;
        try { const j = await r.json(); retry = Number(j.retry_after) || 5; } catch { /* no body */ }
        pausedUntil = now() + retry * 1000;
        queue.unshift(next);
      } else if (!r.ok) log(`discord webhook: ${r.status}`);
      else sent++;
    } catch (e) { log(`discord webhook: ${e.message}`); }
    busy = false;
    if (queue.length) schedule(0);
  }
  function send(content, chatLine = false) {
    if (!target) return false;
    queue.push({ text: String(content).slice(0, MESSAGE_MAX), chat: chatLine });
    if (queue.length > 100) { queue.shift(); dropped++; }
    pump();
    return true;
  }
  const who = (p) => `**${escapeDiscord(p?.name || '?')}** (${p?.id ?? '?'})`;
  const notify = {
    join: (p) => `${who(p)} joined`,
    leave: (p) => `${who(p)} left`,
    kick: (e) => `${escapeDiscord(e.targetName || e.target)} was kicked by ${escapeDiscord(e.by)}${e.reason ? `: ${escapeDiscord(e.reason)}` : ''}`,
    ban: (e) => `${escapeDiscord(e.targetName || e.target)} was banned${e.minutes ? ` for ${e.minutes} min` : ''} by ${escapeDiscord(e.by)}${e.reason ? `: ${escapeDiscord(e.reason)}` : ''}`,
    unban: (e) => `${escapeDiscord(e.target)} was unbanned by ${escapeDiscord(e.by)}`,
    mute: (e) => `${escapeDiscord(e.targetName || e.target)} was muted${e.minutes ? ` for ${e.minutes} min` : ''} by ${escapeDiscord(e.by)}${e.reason ? `: ${escapeDiscord(e.reason)}` : ''}`,
    warn: (e) => `${escapeDiscord(e.targetName || e.target)} was warned by ${escapeDiscord(e.by)}${e.reason ? `: ${escapeDiscord(e.reason)}` : ''}`,
    start: () => `Server ${escapeDiscord(serverName())} is up`,
    stop: () => `Server ${escapeDiscord(serverName())} is shutting down`,
  };
  return {
    send: (content) => send(content),
    event(kind, payload) { if (!enabled.has(kind) || !notify[kind]) return false; return send(notify[kind](payload || {})); },
    chat(p, text) { if (!relayChat) return false; return send(`${who(p)}: ${escapeDiscord(text)}`.replace(/[\r\n\u0085\u2028\u2029]+/g, ' '), true); },   // one line, so nobody can fake another player's
    // Wires the notifier to a server: joins, leaves, chat, and moderation actions from the audit log.
    attach(server, auditEvents) {
      const j = (p) => this.event('join', p), l = (p) => this.event('leave', p), c = (p, t) => this.chat(p, t);
      server.events.on('playerJoin', j); server.events.on('playerLeave', l); server.events.on('chat', c);
      const a = (e) => { if (notify[e.action] && e.action !== 'start' && e.action !== 'stop') this.event(e.action, { ...e, targetName: e.targetName || server.player(e.target)?.name || '' }); };
      auditEvents?.on('record', a);
      return () => { server.events.off('playerJoin', j); server.events.off('playerLeave', l); server.events.off('chat', c); auditEvents?.off('record', a); };
    },
    setUrl(u) { const v = validateWebhookUrl(u); if (!v.ok) throw new Error(`webhook: ${v.error}`); target = v.url; },
    configure({ events: ev, chat: ch } = {}) { if (ev) enabled = new Set(ev); if (ch !== undefined) relayChat = !!ch; },
    get url() { return target; },
    stats: () => ({ queued: queue.length, sent, dropped }),
    // Sends what is queued (used on shutdown), waiting at most ms.
    async flush(ms = 3000) { const end = now() + ms; while (queue.length && now() < end && target) { if (!busy) { tokens = Math.max(tokens, 1); pausedUntil = 0; await pump(); } else await new Promise((r) => setTimeout(r, 20)); } },
    close() { clearTimeout(timer); timer = null; },
  };
}
