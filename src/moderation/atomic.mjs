// Small JSON files written atomically: a temp file next to the target, then a rename over it.
import fs from 'node:fs';
import path from 'node:path';

export const writeJsonAtomic = (file, value) => writeTextAtomic(file, JSON.stringify(value, null, 1));
export function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
// The same without holding up the server: `parts` (an iterable of strings) is written part by part, with other work in
// between. Returns { done, cancel }. After cancel() the file is never replaced, also when the write was almost finished.
export function writePartsAtomic(file, parts) {
  const tmp = `${file}.${process.pid}.parts.tmp`, stop = new AbortController();
  const drop = () => { try { fs.rmSync(tmp, { force: true }); } catch { /* the next write replaces it */ } };
  const done = (async () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(tmp, parts, { signal: stop.signal });
      stop.signal.throwIfAborted();
      fs.renameSync(tmp, file);   // in the same turn as the check, so a cancelled write can't land later
    } catch (e) { drop(); throw e; }
  })();
  return { done, cancel() { stop.abort(); drop(); } };
}
// The parsed file, `fallback` when it doesn't exist, or a thrown error naming the file when it can't be read.
export function readJson(file, fallback) {
  if (!file || !fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file}: ${e.message}`); }
}
