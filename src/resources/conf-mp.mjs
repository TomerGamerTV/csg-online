// Reads a RAGE:MP-style conf.json and maps it to community server settings.
//
//   name -> name, maxplayers -> maxPlayers, port -> port, language -> language, gamemode -> mp.gamemode,
//   url -> links.website, voice-chat -> mp.voiceChat, stream-distance -> mp.streamDistance
//
// `csharp: true` is refused (no C# runtime here). `announce` is ignored: this server is never announced to
// another project's master list; public servers are listed through the account page instead.
import fs from 'node:fs';
import path from 'node:path';

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const bool = (v) => v === true || v === 1 || ['true', '1', 'yes', 'on', 'enabled'].includes(String(v).toLowerCase());

// raw: the parsed object (or its JSON text). -> {settings, mp, diagnostics, refused, raw}
export function parseMpConf(raw) {
  let j = raw;
  const diagnostics = [];
  if (typeof raw === 'string') {
    try { j = JSON.parse(raw.replace(/^﻿/, '')); } catch (e) { return { settings: {}, mp: {}, raw: null, refused: true, diagnostics: [{ level: 'error', code: 'bad-json', message: `conf.json: ${e.message}` }] }; }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { settings: {}, mp: {}, raw: null, refused: true, diagnostics: [{ level: 'error', code: 'bad-json', message: 'conf.json must be a JSON object' }] };
  const settings = {}, mp = {};
  if (j.name !== undefined) settings.name = String(j.name).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40);
  const max = num(j.maxplayers ?? j.maxPlayers);
  if (max !== undefined) {
    if (Number.isInteger(max) && max >= 1) settings.maxPlayers = Math.min(max, 1024);
    else diagnostics.push({ level: 'warn', code: 'maxplayers', message: `maxplayers ${j.maxplayers}: not a number, ignored` });
    if (max > 1024) diagnostics.push({ level: 'warn', code: 'maxplayers', message: 'maxplayers is capped at 1024' });
  }
  const port = num(j.port);
  if (port !== undefined) { if (Number.isInteger(port) && port > 0 && port < 65536) settings.port = port; else diagnostics.push({ level: 'warn', code: 'port', message: `port ${j.port}: ignored` }); }
  if (j.language !== undefined) settings.language = String(j.language).slice(0, 8);
  if (j.url !== undefined && /^https?:\/\//.test(String(j.url))) settings.links = { website: String(j.url).slice(0, 200) };
  if (j.gamemode !== undefined) mp.gamemode = String(j.gamemode).slice(0, 40);
  if (j['voice-chat'] !== undefined) mp.voiceChat = bool(j['voice-chat']);
  if (j['stream-distance'] !== undefined) { const d = num(j['stream-distance']); if (Number.isFinite(d) && d > 0) mp.streamDistance = d; }
  for (const k of ['bind', 'allow-cef-debugging', 'enable-nodejs', 'resource-scan-thread-limit', 'disallow-multiple-connections-per-ip', 'limit-time-of-connections-per-ip', 'fastdl-host', 'encryption', 'enable-http-security', 'server-side-weapons-only-mode']) {
    if (j[k] !== undefined) mp[k.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = j[k];
  }
  let refused = false;
  if (j.csharp === true || String(j.csharp).toLowerCase() === 'enabled' || String(j.csharp).toLowerCase() === 'true') {
    refused = true;
    diagnostics.push({ level: 'error', code: 'csharp', message: 'conf.json turns on csharp: C# gamemodes are not supported. Port the C# code to JavaScript packages, then set csharp to false.' });
  }
  if (j.announce !== undefined && bool(j.announce)) diagnostics.push({ level: 'info', code: 'announce', message: 'announce is ignored: this server is never announced to an outside master list. List a public server from your account page.' });
  if (j['enable-nodejs'] !== undefined && !bool(j['enable-nodejs'])) diagnostics.push({ level: 'info', code: 'nodejs', message: 'enable-nodejs is false: server packages still run here (JavaScript is the only runtime)' });
  return { settings, mp, diagnostics, refused, raw: j };
}

export function loadMpConf(dir) {
  const file = path.join(dir, 'conf.json');
  if (!fs.existsSync(file)) return null;
  return { file, ...parseMpConf(fs.readFileSync(file, 'utf8')) };
}
