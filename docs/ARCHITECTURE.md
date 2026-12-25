# Community server architecture (0.3, protocol v2)

Original code, MIT, Node 22+ built-ins only (no npm dependencies, no game files, no engine code, no code from other
multiplayer frameworks). The wire contracts are `spec/PROTOCOL.md` and `spec/vectors.json`.

```
bin/cso-server.mjs ── src/cli.mjs ── init / start / status / doctor / admin / import fivem|ragemp (src/import/*)
                          └── src/log.mjs  text or JSON log lines, size-rotated log file
bin/start.mjs (v1 launcher = "start")      │
                                           ▼
                                   src/app.mjs  startHost(config)
              ┌────────────────────────────┼─────────────────────────────────┐
              ▼                            ▼                                 ▼
   src/core/server.mjs             src/content/*                       src/lan/*
   TCP NDJSON control plane        manifest.mjs  scan mods/ + rules    identity.mjs  host key, key cache
   + UDP status (core/status)      http.mjs      /mods, /ping, /health beacon.mjs    UDP beacon + probe, LanBrowser
   + HTTP server (content/http)                  + plugin router       mdns.mjs      _cso-lan._tcp responder
              │
   uses: core/ticket.mjs (4 token domains + password proof), core/motd.mjs,
         moderation/store.mjs + audit.mjs (data/*.json, audit.jsonl),
         world/entities.mjs + interest.mjs + buckets.mjs + statebags.mjs
   src/config.mjs: server.json / server.properties / env, validation, initServerDir, icon+banner upload
   src/server.mjs, src/ticket.mjs: v1 import paths (v1 defaults; re-exports)

   startHost also wires:
   src/resources/*   loader (resource.json, fxmanifest, RAGE:MP packages) + runtime (node:vm per resource)
   src/compat/cfx/*  FiveM-style globals (api.mjs) + /info.json etc. and UDP getinfo (endpoints.mjs)
   src/compat/mp/*   RAGE:MP-style `mp` namespace
   src/admin/*       web panel (http, pages, auth, sse), rcon, webhooks, schedule
   src/console.mjs   one console command set for the terminal, the panel and RCON
```

## Startup order (`src/app.mjs` `startHost`)

1. Load and validate config; open the moderation store and audit log (audit records are also emitted on
   `host.auditEvents` for webhooks and the panel); every log line also goes to the SSE hub (`host.hub`).
2. `createServer`, then `createResourceManager` and `discoverResources` (before `listen`, so resources see the first
   players). For the `cso+mp-api` flavor, `conf.json` is read into `cfg.mp`.
3. FiveM endpoints on the HTTP router when `isCfxEnabled(cfg)`; optional UDP query responder on `compat.fivemQueryPort`.
4. `listen`, then `resources.startAll(cfg.resources.ensure)`; RAGE:MP `packagesLoaded` fires after it.
5. Webhook notifier (`attach(server, auditEvents)`, then the `start` message), scheduler, RCON (if enabled), admin
   panel (if enabled). A failure in RCON or the panel is logged and the server keeps running.
6. `host.reloadConfig()` re-reads `server.json` and applies what it can live (name, MOTD, rules, tags, language,
   max players, webhooks, announcements, restart schedule); it returns `restartNeeded` for the rest.
   `host.shutdown(reason)` calls the CLI's `onShutdown` (or `host.close()`); `close` sends the webhook `stop`
   message, flushes it (1.5 s at most), stops resources and closes every listener.

## Resources (`src/resources/`)

- `loader.mjs` `discoverResources(cfg)`: `resources/<name>/` with `resource.json` (kind `cso`), `fxmanifest.lua` /
  `__resource.lua` (kind `fivem`; `[category]` folders are searched), `packages/<name>/index.js` (kind `ragemp`).
  Duplicate names are reported, the first wins.
- `manifest-fx.mjs`: a Lua tokenizer that reads only the declarations of a manifest (`fx_version`, `server_script(s)`,
  `client_script(s)`, `shared_script(s)`, `files`, `ui_page`, `dependencies`, ...) without running any Lua; globs
  (`*`, `**`, `?`); escrow detection (`FXAP` header); flags for Lua, C#, NUI, SQL drivers, `stream/`. Lua server and
  shared scripts are runnable (`lua-server` is an `info` diagnostic); only C# makes a FiveM resource unrunnable.
- `conf-mp.mjs`: RAGE:MP `conf.json` → settings; `csharp: true` is refused, `announce` ignored.
- `runtime.mjs` `createResourceManager`: one `vm.createContext` per resource. States `stopped → starting → started →
  stopping → stopped` (or `error`). Every call into a resource goes through one compiled
  `vm.Script` (`cso:call`) run with `timeout` (`hangMs`, 3 s; top-level code `startMs`, 10 s). A timeout outside
  startup tears the resource down and restarts it (3 times per 10 min at most). Everything a resource registers is
  tracked and undone on stop: server event listeners, net events, commands, console commands, HTTP handler,
  entities it created, timers, content roots for its client files (`content.addRoot(dir, prefix, include)`),
  exports. Dependencies start first; a dependency cycle or a missing dependency fails the dependent resource.
- `require` inside a resource: relative paths only inside the resource folder (RAGE:MP: inside `packages/`),
  `node_modules` lookups, JSON, and the `DEFAULT_BUILTINS` allowlist (+ `resources.nodeBuiltins`); `.node` and
  `.mjs` are refused. Modules are evaluated in the resource's own context.
- Manager events: `starting`, `started`, `stopping`, `stopped`, `failed`, `teardown`.

## Compatibility layers (`src/compat/`)

- One core per kind per server (`manager.core('fivem' | 'ragemp')`), shared by all resources of that kind, so events
  and exports cross between resources as they do on those platforms.
- cfx core: event bus with net-safe names (`RegisterNetEvent`), `CancelEvent` stack, convars from `cfg.convars`
  (replicated ones are pushed to players as `cso:convars`), player functions over the server's player handles,
  routing buckets, state-bag proxies, entity handles, `exports[res][fn]`, ticks (`setTick`, `Wait`).
  Identifiers: `cso:<sub>` and `license:<HMAC-SHA256(data/compat-id.key, sub)>`; IPs are masked to `a.b.c.0`
  unless `compat.exposeIp`. Ped handles are `0x40000000 + n`.
- cfx endpoints: `/info.json`, `/players.json`, `/dynamic.json`, `POST /client` (`getinfo`), all with
  `server: CSO-Server <version>`; secret-looking convars are never listed. UDP `getinfo`/`getstatus` replies are at
  most 1200 bytes and rate-limited per address. No master-list heartbeat exists anywhere.
- mp core: `mp.events` with `RESERVED_EVENTS` (server-raised names clients can't call), `MpPlayer` (properties
  backed by player state bags; keeps its last handle so `playerQuit` handlers can read the name), entity pools over
  `server.world`, colshapes (sphere, cylinder, box), dimensions = routing buckets.
- cfx Lua (`cfx/lua.mjs` `createLuaHost(rc, globals, {hangMs, startMs})`): made by `runtime.mjs` on a FiveM
  resource's first `.lua` server/shared script; scripts run in manifest order (shared, then server; `.js` and `.lua`
  interleaved), all `.lua` files of a resource share one Lua state. Every JS-layer global is wrapped generically
  (Lua args → `toJS`, call, result → `fromJS`), so the Lua API *is* the JS layer; Lua-only parts are written there:
  threads, `source`, `exports`, `GlobalState`/`Player(id).state`/`Entity(id).state` as Lua objects over the JS bag
  proxies, `json`, `promise`, vectors, `GetEntityCoords` returning a `vector3`.
  - Threads: every entry into Lua (top-level chunk, a handler, a command, an export, a timer, a thread resume) runs
    the function as a host thread (`LuaState.thread` / `step`) inside `withDeadline(hangMs | startMs)`. `Wait(ms)`
    yields a `WaitReq`; the host resumes the thread with the resource sandbox's `setTimeout`, which goes through
    `invoke`, so resumes are tracked, stop with the resource, and their hangs reach the watchdog. `Citizen.Await`
    yields a `WaitReq` with a promise. `source` is the sandbox's `source` when the thread starts, set as the Lua
    global for each step of that thread.
  - Hangs: `LuaHang` carries `code: 'ERR_SCRIPT_EXECUTION_TIMEOUT'`, the code `invoke` already treats as a hang, so a
    Lua loop (also inside a thread, after a `Wait`) stops and restarts the resource like a hung JS call. At startup
    it fails the start ("ran longer than … while starting").
  - Errors: a Lua error in a handler/command/callback is logged as `SCRIPT ERROR: file:line: msg` plus the Lua
    traceback; in top-level code it fails the start; in an export it is thrown to the caller.
  - Exports: `exports('name', fn)` puts a JS wrapper in `rc.exportsTable` (marked as Lua). `exports.res:fn(...)` /
    `exports['res'].fn(...)` go through `rc.exportsOf(res)` (the manager's `invoke`); when the target is also Lua, the
    values pass unconverted (`LuaArgs`/`LuaRets`), so several results and tables with functions survive.

## Lua runtime (`src/lua/`)

Lua 5.4 written from the reference manual; no code from PUC-Lua, fengari, CfxLua or any other implementation.

- `lexer.mjs` → `parser.mjs` (syntax tree) → `compile.mjs` (JS source) → `index.mjs` `LuaState.load` (`new Function`).
  Each Lua function becomes a JS **generator** function `(args array) → results array`; calls are `yield*`, so
  `coroutine.yield` and the host's `Wait` travel through every Lua frame (and through `pcall`, `coroutine.wrap`,
  `pairs` with `__pairs`) to whoever resumed. Library functions are plain JS functions `(args) → results` or `LFn`
  generators when they call back into Lua and must stay yieldable. Natives that call Lua and can't yield
  (`table.sort` comparators, `gsub` callbacks, metamethods) use `callSync`, which reports "attempt to yield across a
  C-call boundary".
- Locals are JS `let`s named `name$N` (closures, upvalues and per-iteration loop variables come from JS scoping);
  generated code only contains those names, JSON-quoted strings and numbers, and calls on `L` (the state), so Lua
  can't reach JS globals. `goto`: a block with labels compiles to a labelled `for (;;)` around a `switch` on a state
  variable (`goto` = set state + `continue`); locals declared directly in such a block are hoisted before the loop.
- Values (`runtime.mjs`): nil `undefined`; integers are JS integers (|n| ≤ 2^53) or `BigInt` (rest of int64, with
  wrap-around); floats are non-integral JS numbers or an `LF` box for integral floats (`2.0`); strings are byte
  strings (one char code per byte; files are read as latin1, `interop.mjs` converts to/from UTF-8 at the JS
  boundary); `LuaTable` = array part + `Map`; `LFn`; `Coroutine`; `Userdata` (vectors, `JsRef`).
- Errors: `LuaError(value, level)`; each compiled function's `catch` calls `L.err(e, ln, info)`, which adds
  `chunk:line:` for level 1 (or counts the level down) and a traceback line. JS errors from host functions become Lua
  errors there; JS stack overflow becomes "stack overflow".
- Budget: `B.n` is decremented at every function entry and loop iteration; every 4096 steps `B.tick()` compares the
  clock with `budget.deadline`, set per host call by `withDeadline(ms, fn)` (nested calls keep the sooner deadline)
  and throws `LuaHang`, which `pcall`, `xpcall`, `coroutine.resume` and `__close` never catch.
- `stdlib.mjs`: base (no `dofile`/`loadfile`/`require`; `load` text only), `coroutine`, `string` (`pattern.mjs`:
  a backtracking matcher with a depth cap → "pattern too complex"; `format` with C rounding), `table`, `math`
  (xoshiro128** PRNG), `utf8`, `os.time/clock/date/difftime`, `debug.traceback` only. `vector.mjs`: FiveM vectors.

## Import (`src/import/`)

`importFivem(dir, opts)` / `importRagemp(dir, opts)` → `{outDir, report, serverJson, lines}`. They only read the
source folder, never run its code, refuse an `--out` inside it, and refuse to replace `server.json` without `force`.
Statuses: `compatible` (JavaScript and/or Lua server code), `partial`, `needs-port` (C# only), `escrowed`.

## Headless mode and the command line (`src/cli.mjs`, `src/log.mjs`)

- `headless` is an ordinary config key (`server.properties` `headless` < `server.json` < `HEADLESS` < `--headless`),
  as are `logFormat`, `logFile`, `logMaxBytes`, `logKeep`. `adminSettings(cfg)` turns the panel off by default when
  `headless` is set; only an explicit `admin.enabled: true` (or `ADMIN_ENABLED=1`) turns it on.
- `start`: config errors and warnings go to stderr before the log exists (JSON lines when `logFormat` is `json`).
  Then `createLogger` writes every line to stdout and, with `logFile`, to a `createRotatingFile` (append, sync
  writes, rename to `.1`..`.N` by size). `startHost` passes an optional level (`warn`, `error`) as the log's second
  argument; text lines show it only when given, so the text format is unchanged.
- Headless `start` never touches `process.stdin` (`runCli` no longer defaults `io.stdin`; non-headless `start` and
  `admin` read it only when they need it). Signals: SIGINT/SIGTERM → `host.close()` → exit 0, a second signal → exit
  1; SIGHUP → `host.reloadConfig()` (headless only, since a closing terminal also sends SIGHUP). `io.signals` can be
  an EventEmitter in tests. A scheduled restart of a headless server exits with `RESTART_EXIT_CODE` (75).
- `host.close()` first sends joined players a `notice` ("The server is shutting down.") and waits 250 ms for it to
  leave the socket, then stops everything as before.
- Headless panel: `startHost` prints no setup token (`auth.setup` then answers 409 pointing to the command);
  `cso-server admin create-owner|set-password|list` writes `data/admin-users.json` through `createAdminAuth` with the
  password from `ADMIN_OWNER_PASSWORD_FILE` or stdin (hidden, typed twice, on a TTY), never argv. `reloadConfig`
  also re-reads the accounts.
- `status`: `probeStatus(host, port)` sends `{"t":"status"}` to the game port (`0.0.0.0` → `127.0.0.1`) and exits
  0 on a `t:"status"` answer, 1 on anything else.
- `headlessWarnings(cfg)` (config.mjs): what `doctor` and a headless `start` warn about beyond `validateConfig`.
- `deploy/`: example `Dockerfile` (node:22-alpine, user `cso`, volume `/srv/cso`, `HEALTHCHECK` = `status`),
  `docker-compose.yml`, `cso-server.service` (systemd, hardened, `RestartForceExitStatus=75`).

## Host tools (`src/admin/`)

- `auth.mjs`: scrypt (N=16384) password hashes in `data/admin-users.json`; HMAC-signed session cookie
  (`data/admin-secret.key`); in-memory sessions (12 h sliding) each with a CSRF token; a one-time setup token while
  no account exists (not in headless mode); 5 failed logins per address → 5 min lockout.
- `http.mjs`: a separate HTTP server (default `127.0.0.1:40120`). Strict CSP with a per-response nonce, `no-store`,
  `frame-ancestors 'none'`; changes need the CSRF header, `application/json`, and a matching `Origin` when sent.
  Every action is written to the audit log with `by: "<user> (panel)"`.
- `pages.mjs`: the single page; all text is set with `textContent` (no HTML from data).
- `sse.mjs`: console stream with a backlog ring buffer.
- `rcon.mjs`: Source RCON server (auth, exec, 4 KiB chunks), lockout after 3 wrong passwords, 10 commands/s.
- `webhooks.mjs`: Discord URL allowlist, queue (100 max), token bucket (5, then 1 per 2.5 s), 429 `retry_after`,
  waiting chat lines joined into one message (up to 2,000 characters; other notices never),
  `allowed_mentions: {parse: []}` on every message, Markdown/mention escaping.
- `schedule.mjs`: a per-minute tick for announcements and restart warnings; `onRestart` calls `host.shutdown`.

## Control plane (`src/core/server.mjs`)

- One TCP port. Before `hello`: only a per-address counter (default 4) and a global half-open cap (256), 4 KiB lines,
  10 s to finish the handshake. `{"t":"status"}` before `hello` gets one status line and the connection closes.
- While the server starts, the port is open and answers `status`, but a `hello` waits (under the same 10 s) until the mods
  are read and, with `startHost`, the resources run (`holdPlayers: true`, then `ready()`). Every player
  gets the real `modsHash` and every resource sees every join. The icon and banner upload runs beside the start.
- `hello` with `proto:2` marks a v2 connection; anything else is v1 and gets byte-for-byte the v1 shapes
  (`publicOf(p, proto)` builds each player view per recipient).
- Sending: always through `send`/`sendLine`. The first line of an event loop turn corks the socket and a `setImmediate`
  uncorks it, so a turn is one write per player, with `TCP_NODELAY` on. Once 64K characters wait, the socket is
  uncorked at once. Close with `conn.end()` or `drop(conn)`: a bare `conn.destroy()` loses what is held.
- Nonce: 32 random bytes, single use, 60 s.
- Join paths: public `ticket` (`cso-join:v1.`, with `addr` bound to `publicAddrs` or the socket's own address, or
  only the port when no public address is configured); LAN `online` (`cso-lan:v1.`), `cert` (`cso-id:v1.` +
  device proof over `cso-lan-proof:v1.<serverId>.<nonce>`), `guest` (negative ephemeral id, never an operator).
  Password: HMAC proof per spec, PBKDF2 key derived once at start.
- Order of checks: auth tier allowed → password → token → ban (account revocations, then local) → whitelist →
  client version rules (online tickets only) → capacity → replace an existing connection of the same player.
- Roles: `OPS` = owner; `data/ops.json` roles; account staff `admin`→admin, `moderator`→mod when `trustStaff`.
  Chat commands check the role (`mod` < `admin` < `owner`); plugin commands registered with `onCommand` run first,
  so a resource can replace a built-in.
- Limits for joined players: 16 KiB lines; chat 5 burst then 1 per 2 s (kick after 10 refusals); events 20/s and
  8 KiB (kick after 200 refusals); `pos` 20/s (extra updates dropped).
- Heartbeat (public only): v1 body `{players, maxPlayers, version}` plus v2 metadata (`proto, motd, description,
  flavor, tags, language, modsCount, modsBytes, locked`) unless `heartbeatMeta:false` (what `src/server.mjs` sets).
  The account server may ignore fields it doesn't know; the v1 fields are the ones it must accept.
  With gameplay on, the body also has `playerIds` (joined, non-guest players), which renews their admissions.
- Gameplay handoff (`spec/PROTOCOL.md` §7.1, public servers, `gameplay.enabled`, default on): after the welcome of a
  v2, non-guest player the server calls `POST /cso/servers/admit {player, character}` (Bearer secret) and, on `200
  {scope}`, sends `{"t":"session","scope","economy":"sandbox","character","maxPlayers"}`. A refused admit is logged
  and sends nothing. After a 429, a 5xx or no answer at all it is asked for again (`admitRetryMs`: about 1 s, doubling to
  30 s, spread at random, never before a `Retry-After`) until the player is admitted, refused or gone.
  `left()` releases an admitted player (`POST /cso/servers/release {player[, reason:"ban"]}`);
  `ban()` marks the release as a ban (or releases an offline player as one). `wipeSandbox()` calls `POST
  /cso/servers/wipe` (console `wipe-sandbox confirm`, panel `POST /api/gameplay/wipe`, owner). `setGameplay()` changes
  the settings live (panel, config reload). LAN mode never admits: a Node LAN server has no game ticket to own a
  `lan:<sid>` scope with. The resource API's older `sendSession(target, {mode, hostAddr, sessionId, token})` also
  sends `t:"session"` (without `scope`); clients tell them apart by `scope`.

## World (v2 clients only)

- `InterestGrid`: 500 m cells; a viewer sees its own cell and the 8 around it.
- `World`: entities with ids; `blip`s are global by default; `colshape`s are server-only (sphere, cylinder or box) and emit
  enter/exit on `pos` updates and bucket changes.
- `createEntitySync`: a seen-set per player; sends `ent+` (with the entity's state bag as `state`), `ent~` (only the
  changed fields), `ent-` on create/update/remove, cell changes and bucket changes.
- `Buckets`: routing bucket per player (0 default). Server-authoritative; a client `bucket` request is refused unless a
  resource listens for `bucketRequest`.
- `StateBags`: `global`, `player:<id>`, `entity:<id>`; JSON values up to 4 KiB; replicated keys go to v2 players
  (entity bags only to players who see the entity); a player may write only their own bag or bags of entities they own.

## Moderation (`data/`)

`bans.json` (v1 shape), `mutes.json`, `warnings.json`, `whitelist.json`, `ops.json`, `players.json`, `audit.jsonl`.
Atomic writes (temp + rename). Moderation files that can't be read stop the server (fail closed); a broken
`players.json` is moved aside. `players.json` (one player per line) is saved 2 s after a change, in the background: only
the players who changed are turned into text again, the text of the others is kept in memory, and the file is written in
256 KB parts to a temp file that then replaces it. So the file is always one whole save, never a mix of two. A save that
fails is logged and tried again. `cso.data()` hands out live objects, so the players whose objects a resource has read are
compared at every save too: an edit without `cso.setData()` is saved within about 2 s of the read, or, on an object kept
for longer, with the next save by anyone. One write runs at a time; on a slow disk the next one follows directly, so a
crash loses at most the changes of 2 s (or of one write, if that is longer) plus one write. On close it is written at once, ahead of a save still in progress. Edit it only while the
server is stopped; a running server writes over it.

## Content (`mods/`)

Recursive scan with the spec's rules (extension allow/deny list incl. double extensions, no `..`/absolute/drive/
backslash/control chars, NFC only, case-insensitive collisions, symlinks only inside the root, dotfiles skipped).
Manifest hash = SHA-256 over sorted `path\tsize\tsha256\n` lines (empty string with no files). Files under
`optional/` are `required:false`. The HTTP server serves only paths in the manifest, re-validates them, supports
single Range requests, `ETag` = SHA-256, `immutable` caching, and answers 503 for a file changed since the scan.
A download that drops closes its file, and a read error drops the download.

## LAN

- Host id: Ed25519 key in `data/lan-host.pem` (0600) → `lan:<first 16 hex of SHA-256(raw public key)>`.
- Keys: `/cso/keys` cached in memory 1 h and on disk 30 days (`data/cso-keys-cache.json`) so `cert` joins work offline.
  At most one download every 30 s, whatever key ids players send; who joins with an unknown one meanwhile waits for it.
- Beacon: every 1.5 s to `239.255.77.77:7778` + every interface's broadcast address; answers `CSOLAN1?` probes
  directly, once per second per peer. `LanBrowser` keys entries by `sid`, uses the packet source address, 5 s TTL,
  and sends probes from a separate ephemeral socket.
- mDNS: PTR/SRV/TXT/A for `_cso-lan._tcp.local`, legacy-unicast answers (id echoed, TTL 10) for one-shot queries,
  two announcements on start, goodbye on stop. Binding 5353 is best-effort.

## Plugin surface (what resources and the compatibility layers build on)

`createServer()` returns: `events` (`playerJoin`, `playerLeave`, `netEvent`, `chat`, `command`, `pos`,
`colshapeEnter`, `colshapeExit`, `bucketChange`, `bucketRequest`, `session`, `heartbeat`), `onPlayerJoin`,
`onPlayerLeave`, `onNetEvent`, `emitNet(target, name, ...args)` (id, -1, id list, `{bucket}`), `onCommand`,
`registerHttpRoute` / `router` (exact paths or `/prefix/*`; FiveM `/info.json` etc. go here), `sendSession`,
`player(id)` (handle: `name`, `pos`, `bucket`, `role`, `state`, `send`, `notice`, `emit`, `kick`, `setBucket`,
`data`/`setData` for the persistent per-player store), `world`, `stateBags`, `globalState`, `buckets`, `setBucket`,
`interest`, `moderation`, `audit`, `content` (`addRoot(dir, prefix)` for resource client files), `lan`
(`identity`, `beacon`, `mdns`, `fields`), `statusInfo`, `setMotd`, `setInfo`, `stats`, `counters`. The CLI takes more
commands via `registerCommand(name, fn, help)`.

## Known limits

- Resources: `node:vm` is not a security boundary (trusted code only). The hang timeout covers synchronous code;
  a resource that loops forever after an `await` is not caught (Lua threads are: their budget is checked in every
  loop). C# and NUI/CEF pages are not run; Lua client scripts are only served to players.
- Lua: see the gaps listed in README "Lua server scripts". A long-running single library call (a huge `gsub`,
  `string.rep`, `table.sort`) is not interrupted by the budget (the vm timeout of the surrounding `invoke` still
  applies to handler calls, not to top-level code at startup).
- FiveM layer: player ping is reported as 0; `SetEntityCoords` on a player sends a `cso:setPosition` event the
  client has to honour; natives that only make sense on FXServer's game state are not provided.

- Multicast/broadcast discovery is tested with unicast targets only (looped-back multicast and broadcast aren't
  delivered on every machine); it has not yet been checked on a real LAN with two machines.
- A unicast probe sent to the LAN port of the same machine reaches whichever socket bound that port last (kernel
  rule for shared UDP ports), so same-machine discovery relies on multicast or mDNS.
- Guests can't be banned (their ids don't persist); kick them, or turn guests off.
- With no `publicAddrs` configured, a ticket's `addr` is checked by port only (a server behind NAT doesn't know its
  public IP).
- The account server endpoints for LAN tickets, identity certs and image upload (`/cso/lan-ticket`,
  `/cso/identity-cert`, `PUT /cso/servers/image/*`) are not part of this package; the server side here is ready for them.
