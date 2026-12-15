// Scheduled announcements and restart warnings.
//
//   announcements: [{text, everyMinutes, offsetMinutes?}]   text may use the MOTD colour codes (&a, ^2 ...)
//   restart: {times: ["04:00", ...] (server local time), warnMinutes: [15, 5, 1], message?}
//
// tick(nowMs) does what is due at that moment; start() calls it every second. A restart broadcasts the warnings,
// then calls onRestart() at the time (the CLI shuts the server down cleanly; a process manager starts it again).
import { validateMotd } from '../core/motd.mjs';

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function validateSchedule({ announcements = [], restart = null } = {}) {
  const errors = [];
  if (!Array.isArray(announcements)) errors.push('announcements must be a list');
  else announcements.forEach((a, i) => {
    if (!a || typeof a.text !== 'string' || !a.text.trim()) errors.push(`announcements[${i}]: text is needed`);
    else if (!validateMotd(a.text).ok) errors.push(`announcements[${i}]: ${validateMotd(a.text).error}`);
    if (!Number.isFinite(Number(a?.everyMinutes)) || Number(a?.everyMinutes) < 1) errors.push(`announcements[${i}]: everyMinutes must be at least 1`);
  });
  if (restart) {
    if (!Array.isArray(restart.times) || !restart.times.every((t) => TIME_RE.test(String(t)))) errors.push('restart.times: a list of "HH:MM" times');
    if (restart.warnMinutes && (!Array.isArray(restart.warnMinutes) || !restart.warnMinutes.every((m) => Number.isInteger(m) && m > 0 && m <= 120))) errors.push('restart.warnMinutes: whole minutes, 1-120');
  }
  return errors;
}

// say(text): broadcast a notice. onRestart(): called at a restart time.
export function createScheduler({ say, onRestart = () => {}, announcements = [], restart = null, log = () => {}, now = () => Date.now() }) {
  let anns = [], rs = null, timer = null;
  const lastAnn = new Map();   // index -> minute number it last ran
  const firedWarn = new Set(); // `${dayMinute target}:${warn}` already sent, per day
  let lastRestartKey = null;
  function update({ announcements: a = anns, restart: r = rs } = {}) {
    anns = (a || []).filter((x) => x && x.text && Number(x.everyMinutes) >= 1).map((x) => ({ text: String(x.text).slice(0, 300), every: Math.floor(Number(x.everyMinutes)), offset: Math.floor(Number(x.offsetMinutes) || 0) }));
    rs = r && Array.isArray(r.times) && r.times.length ? { times: r.times.filter((t) => TIME_RE.test(String(t))), warn: [...new Set((r.warnMinutes || [15, 5, 1]).map(Number))].sort((x, y) => y - x), message: r.message || 'The server restarts in {m} minute(s).' } : null;
    lastAnn.clear();
  }
  update({ announcements, restart });

  function tick(at = now()) {
    const minute = Math.floor(at / 60_000);
    anns.forEach((a, i) => {
      if ((minute - a.offset) % a.every !== 0 || lastAnn.get(i) === minute) return;
      lastAnn.set(i, minute);
      say(a.text);
    });
    if (!rs) return;
    const d = new Date(at);
    const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const nowMin = d.getHours() * 60 + d.getMinutes();
    for (const t of rs.times) {
      const [, hh, mm] = TIME_RE.exec(t);
      const target = Number(hh) * 60 + Number(mm);
      for (const w of rs.warn) {
        const key = `${dayKey}:${target}:${w}`;
        if (((target - w + 1440) % 1440) === nowMin && !firedWarn.has(key)) { firedWarn.add(key); say(rs.message.replace('{m}', String(w))); }
      }
      const key = `${dayKey}:${target}`;
      if (target === nowMin && lastRestartKey !== key) {
        lastRestartKey = key;
        log(`scheduled restart (${t})`);
        say('The server is restarting now.');
        Promise.resolve().then(onRestart).catch((e) => log(`restart: ${e.message}`));
      }
    }
    if (firedWarn.size > 500) firedWarn.clear();
  }
  return {
    tick, update,
    start(everyMs = 1000) { if (!timer) { timer = setInterval(() => tick(), everyMs); timer.unref?.(); } },
    stop() { clearInterval(timer); timer = null; },
    get announcements() { return anns.map((a) => ({ text: a.text, everyMinutes: a.every, offsetMinutes: a.offset })); },
    get restart() { return rs ? { times: rs.times, warnMinutes: rs.warn, message: rs.message } : null; },
  };
}
