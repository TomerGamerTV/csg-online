// The server log: plain text ("<ISO time> <message>") or JSON lines ({"time","level","msg"}), to stdout and,
// optionally, to a file that is rotated by size (file -> file.1 -> file.2 ..., the oldest dropped).
import fs from 'node:fs';
import path from 'node:path';

export const LOG_FORMATS = Object.freeze(['text', 'json']);
export const LOG_LEVELS = Object.freeze(['info', 'warn', 'error']);
export const LOG_DEFAULT_MAX_BYTES = 10 * 1024 * 1024, LOG_DEFAULT_KEEP = 5;

// The level of a line logged without one: script errors and lines that start with "error" are errors.
export const levelOf = (msg) => (/^(SCRIPT ERROR|error\b)/i.test(msg) ? 'error' : 'info');

// A size-rotated append-only file. write(line) adds line + '\n'.
export function createRotatingFile(file, { maxBytes = LOG_DEFAULT_MAX_BYTES, keep = LOG_DEFAULT_KEEP } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd = null, size = 0;
  const open = () => { fd = fs.openSync(file, 'a', 0o640); size = fs.fstatSync(fd).size; };
  const rotate = () => {
    fs.closeSync(fd); fd = null;
    for (let i = keep - 1; i >= 1; i--) { try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch {} }
    if (keep >= 1) fs.renameSync(file, `${file}.1`); else fs.unlinkSync(file);
    try { fs.unlinkSync(`${file}.${keep + 1}`); } catch {}
    open();
  };
  open();
  return {
    file,
    write(line) {
      const buf = Buffer.from(`${line}\n`);
      if (size > 0 && size + buf.length > maxBytes) rotate();
      fs.writeSync(fd, buf);
      size += buf.length;
    },
    close() { if (fd !== null) { fs.closeSync(fd); fd = null; } },
  };
}

// -> log(msg, level?) with log.close(). out gets each formatted line (stdout: what systemd's journal and
// `docker logs` read).
export function createLogger({ format = 'text', file = null, maxBytes, keep, out = (s) => process.stdout.write(`${s}\n`), now = () => new Date() } = {}) {
  const sink = file ? createRotatingFile(file, { maxBytes, keep }) : null;
  let fileBroken = false;
  // Text lines look as they always did; only a level passed in (warn, error) is written before the message.
  const log = (msg, given = null) => {
    const time = now().toISOString(), text = String(msg), level = given || levelOf(text);
    const line = format === 'json' ? JSON.stringify({ time, level, msg: text }) : `${time} ${given && given !== 'info' ? `${given}: ` : ''}${text}`;
    out(line);
    if (sink && !fileBroken) {
      try { sink.write(line); } catch (e) { fileBroken = true; out(format === 'json' ? JSON.stringify({ time, level: 'error', msg: `log file ${sink.file}: ${e.message}` }) : `${time} error: log file ${sink.file}: ${e.message}`); }
    }
  };
  log.format = format;
  log.close = () => sink?.close();
  return log;
}
