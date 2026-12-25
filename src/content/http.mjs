// A small HTTP server for the content plane (no dependencies):
//   GET /mods/manifest.json        the manifest (CORS open)
//   GET /mods/files/<path>         a manifest file: Range requests, ETag = its SHA-256, cached forever (immutable)
//   GET /ping                      204, for browsers to time a round trip
//   GET /health                    JSON status
// Other routes plug in through the router (registerHttpRoute on the server): exact paths, or prefixes ending "/*".
import http from 'node:http';
import fs from 'node:fs';
import { pipeline } from 'node:stream';
import { validateModPath } from './manifest.mjs';

export function createRouter() {
  const exact = new Map(), prefix = [];
  return {
    // handler(req, res, {url, rest}) -> anything; may be async. Throws are answered with 500.
    add(method, pattern, handler) {
      const m = String(method || 'GET').toUpperCase();
      if (pattern.endsWith('/*')) prefix.push({ m, p: pattern.slice(0, -1), handler });
      else exact.set(`${m} ${pattern}`, handler);
    },
    find(method, pathname) {
      const m = method === 'HEAD' ? 'GET' : method;
      const h = exact.get(`${m} ${pathname}`);
      if (h) return { handler: h, rest: '' };
      const hit = prefix.filter((r) => r.m === m && pathname.startsWith(r.p)).sort((a, b) => b.p.length - a.p.length)[0];
      return hit ? { handler: hit.handler, rest: pathname.slice(hit.p.length) } : null;
    },
  };
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'range, if-none-match', 'access-control-expose-headers': 'content-range, content-length, etag, accept-ranges' };
export function sendJson(res, status, obj, headers = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(res.req?.method === 'HEAD' ? undefined : body);
}

// "bytes=a-b" | "bytes=a-" | "bytes=-n" -> {start, end}; 'bad' when unsatisfiable; null to ignore (send it all).
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') { const n = Number(m[2]); if (!n) return 'bad'; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) return 'bad';
  return { start, end };
}

function serveFile(req, res, f) {
  const etag = `"${f.sha256}"`;
  const base = { ...CORS, etag, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable', 'content-type': 'application/octet-stream', 'x-content-sha256': f.sha256 };
  let st;
  try { st = fs.statSync(f.abs); } catch { return sendJson(res, 404, { error: 'not-found' }, CORS); }
  if (st.size !== f.size || st.mtimeMs !== f.mtimeMs) return sendJson(res, 503, { error: 'changed', message: 'the file changed since the manifest was made; try again after the next scan' }, { ...CORS, 'retry-after': '5' });
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, base); return res.end(); }
  const range = req.headers.range ? parseRange(req.headers.range, f.size) : null;
  if (range === 'bad') { res.writeHead(416, { ...base, 'content-range': `bytes */${f.size}` }); return res.end(); }
  const { start, end } = range || { start: 0, end: f.size - 1 };
  const len = f.size ? end - start + 1 : 0;
  res.writeHead(range ? 206 : 200, { ...base, 'content-length': len, ...(range ? { 'content-range': `bytes ${start}-${end}/${f.size}` } : {}) });
  if (req.method === 'HEAD' || !len) return res.end();
  pipeline(fs.createReadStream(f.abs, { start, end }), res, () => {});   // unlike pipe(), closes the file when the player drops the download
}

// content: a content store (or null). health(): extra fields for /health. router: shared with plugins.
export function createHttpServer({ content = null, health = () => ({}), router = createRouter(), log = () => {} } = {}) {
  router.add('GET', '/ping', (req, res) => { res.writeHead(204, { 'access-control-allow-origin': '*', 'cache-control': 'no-store', 'timing-allow-origin': '*' }); res.end(); });
  router.add('GET', '/health', (req, res) => sendJson(res, 200, { ok: true, ...health() }, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' }));
  router.add('GET', '/mods/manifest.json', (req, res) => {
    const m = content?.manifest() || { v: 1, serverId: '', hash: '', totalBytes: 0, files: [] };
    sendJson(res, 200, m, { ...CORS, 'cache-control': 'no-cache', etag: `"${m.hash || 'empty'}"` });
  });
  router.add('GET', '/mods/files/*', (req, res, { rest }) => {
    let rel;
    try { rel = rest.split('/').map(decodeURIComponent).join('/').normalize('NFC'); } catch { return sendJson(res, 400, { error: 'bad-path' }, CORS); }
    // Only files the manifest lists are ever served, and only after the same path rules a client applies.
    const f = !validateModPath(rel) && content?.lookup(rel);
    if (!f) return sendJson(res, 404, { error: 'not-found' }, CORS);
    serveFile(req, res, f);
  });
  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return sendJson(res, 400, { error: 'bad-url' }); }
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...CORS, 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-max-age': '86400' }); return res.end(); }
    const hit = router.find(req.method, url.pathname);
    if (!hit) return sendJson(res, 404, { error: 'not-found' });
    try { await hit.handler(req, res, { url, rest: hit.rest }); }
    catch (e) { log(`http ${req.method} ${url.pathname}: ${e.message}`); if (!res.headersSent) sendJson(res, 500, { error: 'server-error' }); else res.destroy(); }
  });
  server.on('clientError', (e, sock) => sock.destroy());
  server.headersTimeout = 10_000; server.requestTimeout = 60_000;
  return { server, router, listen: (port, host) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(server.address()); }); }),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
