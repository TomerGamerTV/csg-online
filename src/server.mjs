// The v1 entry point, kept for existing callers: createServer with the v1 defaults (heartbeat body exactly
// {players, maxPlayers, version}, version "0.2.0"). The server itself is core/server.mjs; new code should use it.
import { createServer as createCoreServer } from './core/server.mjs';

export function createServer(opts = {}) {
  return createCoreServer({ heartbeatMeta: false, version: '0.2.0', ...opts });
}
export { PROTO, SERVER_CAPS, AUTH_TIERS } from './core/server.mjs';
