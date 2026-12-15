// Server-Sent Events for the admin panel: the console log as it happens.
// push(line) adds a log line (kept in a ring of `backlog` lines); attach(req, res) streams them, starting after the
// client's Last-Event-ID (or the whole backlog), with a comment every 15 s to keep proxies from closing it.
export function createSseHub({ backlog = 500, heartbeatMs = 15_000, maxClients = 50 } = {}) {
  const clients = new Set();
  const ring = [];
  let seq = 0;
  const frame = (e) => `id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
  const timer = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, heartbeatMs);
  timer.unref?.();
  function publish(event, data, keep = false) {
    const e = { id: ++seq, event, data };
    if (keep) { ring.push(e); if (ring.length > backlog) ring.shift(); }
    for (const c of clients) c.write(frame(e));
    return e;
  }
  return {
    push: (line) => publish('log', { at: Date.now(), line: String(line) }, true),
    publish,
    recent: (n = backlog) => ring.slice(-n).map((e) => e.data),
    attach(req, res) {
      if (clients.size >= maxClients) { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('too many viewers'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 3000\n\n');
      const last = Number(req.headers['last-event-id']) || 0;
      for (const e of ring) if (e.id > last) res.write(frame(e));
      clients.add(res);
      const done = () => clients.delete(res);
      req.on('close', done); res.on('close', done);
    },
    get clients() { return clients.size; },
    close() { clearInterval(timer); for (const c of clients) { try { c.end(); } catch { /* gone */ } } clients.clear(); },
  };
}
