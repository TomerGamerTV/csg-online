# Car Stealing Online community server

Run your own server, list it in the server browser, and know for sure who joins, without ever handling anyone's
password, device key or game ticket.

Version 0.3 (protocol v2). MIT licensed, Node 22 or newer, no dependencies. This is original server code: nothing
from the game, the engine or any game files, and it needs none of them to run. It hosts identity, chat, presence,
rules, the listing, moderation and server scripts. Game sessions themselves run between the players' game clients
and the central account server's online services; this package doesn't host them.

Players always sign in through the central account server, also on a self-hosted server: it vouches for who they
are (the join ticket) and keeps the public server list. Your server never sees their password or game ticket.

Not affiliated with Rockstar Games, Take-Two Interactive, Cfx.re or RAGE:MP. FiveM and RAGE:MP are trademarks of
their owners.

## What it does

- **Doorman.** Players connect over TCP and say `hello`; the server answers with a one-time nonce. The player's app
  asks the account server for a **join ticket** for this server and nonce, and hands it over. The server checks the
  Ed25519 signature against the account server's published key, that the ticket is for this server and this
  connection's nonce, and that it is less than 60 seconds old. Then the player is in, with their id, name, staff badge
  and mute flag. One connection per player: joining again replaces the old one.
- **Server browser.** Every 30 seconds it sends a heartbeat (player count, version) to the account server, which lists
  it in the browser while it keeps doing so.
- **Rules and welcome.** Your server name, a message of the day and up to 20 rules go to every player who joins
  (`/rules` shows them again).
- **Chat** between joined players (dropped for muted players), with a flood limit: 5 messages, then one every
  2 seconds; a player who keeps going past it is kicked.
- **Presence.** Players can say what they're doing (`status`), everyone sees it in the player list (`who`, `/who`).
- **Moderation.** Bans, unbans and kicks made by the account server's staff reach you in every heartbeat answer. Your own bans and kicks:
  from the console (`kick`, `ban <id|name> [minutes] [reason]`, `unban`, `bans`, `say`) or in the chat by your
  operators (`OPS`) and, unless you set `TRUST_STAFF=0`, by the account server's staff (`/kick`, `/ban`, `/unban`). Your bans
  are kept in `data/bans.json` and survive restarts; a broken ban file stops the server rather than letting everyone in.
- **Stranger limits.** No state for a connection before `hello`; 4 connections per address, 256 half-open in all,
  10 seconds to complete the handshake, 4 KiB per message before joining (16 KiB after), 120 seconds of silence closes a joined player.

## What's new in 0.3 (protocol v2)

- **`cso-server` command line**: `init` (starter folder), `start` (`--headless` for VPS, Docker, systemd), `status`
  (health check), `admin create-owner`, `doctor` (checks before going live). `npm start`
  and the old `bin/start.mjs` still work and still read the same environment variables.
- **`server.json`** (or Minecraft-style `server.properties`) next to the server, with the environment on top.
- **LAN servers** (`"lanMode": true`): no account, no listing. Players on the network find it by UDP beacon
  (`239.255.77.77:7778`) and Bonjour/mDNS (`_cso-lan._tcp`), and join with an online LAN ticket, an offline 14-day
  identity cert, or as a guest when you allow it. An optional password is checked without ever being sent.
- **Status ping**: a 64-byte UDP probe on the game port (never answered with more bytes than asked) and a
  `{"t":"status"}` line over TCP, for server lists and signal bars.
- **Mods**: everything in `mods/` that passes the safety rules is listed at `GET /mods/manifest.json` and downloadable
  (resumable) from the HTTP port. `GET /ping` lets web pages time a round trip.
- **World sync** for v2 clients: positions, server entities (vehicles, objects, blips, markers, peds) sent by
  distance, trigger zones, routing buckets (dimensions), state bags and named events between server code and players.
- **Moderation** kept in `data/`: bans, timed bans, mutes, warnings, whitelist, operators with roles
  (`owner`, `admin`, `mod`), per-player records, and an audit log of every action.
- **Server icon and banner**: drop `server-icon.png` / `server-banner.png` next to `server.json`; they are uploaded
  when they change.

v1 clients keep working exactly as before. The wire protocol is in `spec/PROTOCOL.md`, its test vectors in
`spec/vectors.json`.

## Quickstart

Node 22 or newer, no dependencies.

```sh
npx cso-community-server init my-server  # or: --lan for a LAN server
cd my-server
npx cso-community-server doctor          # node, config, ports, icon/banner, mods, account server
npx cso-community-server start           # type "help" in the console
```

Where this page or the server says `cso-server`, run `npx cso-community-server`, or install the `cso-server` command
once with `npm install -g cso-community-server`. To update: `npx cso-community-server@latest start`, or
`npm install -g cso-community-server@latest`.

From a copy of this repository, run `node <this folder>/bin/cso-server.mjs` instead. The Docker and systemd files in
`deploy/` are only in the repository, not in the npm package.

A public server needs its id and secret before `doctor` passes: see [Public server](#public-server).

On the first start the console prints `Admin panel first-run setup token: ...`. Open `http://127.0.0.1:40120`,
enter the token and create the owner account (see [Web admin panel](#web-admin-panel)).

On a VPS, in Docker or under systemd, run it with `--headless` instead (see [Running headless](#running-headless)).

### Public server

Sign in on the central account server's account page (`<accountUrl>/account`; `cso-server init` prints the link),
add your server under **Your community servers**
with its public address (`host:port`; the host must resolve to the machine the server runs on, heartbeats from
another address are refused). Put the id in `server.json` (`"serverId"`) and the secret in `CSO_SERVER_SECRET`.

### Gameplay: CSG Online on your server

Players who join a public server play CSG Online in your server's own sandbox: they are matched only with players
on your server, and the money, rank and progress they make there stay there. Their own characters on the official
Online are never changed. Their sandbox character starts as a copy of their own (`"character": "copy"`, the
default) or as a new one (`"fresh"`). Settings: `"gameplay": {"enabled": true, "character": "copy"}`, or
`gameplay-enabled` / `gameplay-character` in `server.properties`, or `GAMEPLAY_ENABLED` / `GAMEPLAY_CHARACTER`. The
admin panel's Settings page changes both while the server runs. `wipe-sandbox confirm` in the console (or **Delete
all sandbox characters** in the panel, owner only) deletes every sandbox character of your server.

How it works: after the welcome the server admits the player on the account server and sends the app
`{"t":"session","scope":"c:<serverId>","economy":"sandbox","character","maxPlayers"}`; leaving, a kick or a ban ends
the admission, and every heartbeat lists the joined players. Only v2 clients signed in with a join ticket are
admitted (not v1 clients).

LAN servers run by this package don't hand players to CSG Online: the server has no game ticket of its own, so it can't
hold a LAN play scope. LAN players get the lobby, chat and presence; CSG Online on a LAN is the app's own Open to LAN
host (`spec/PROTOCOL.md` §7.2).

The welcome tells apps which it is: `server.gameplay` is `true` when the server hands its players to CSG Online and
`false` when it never will (LAN mode, or `"gameplay": {"enabled": false}`). With `false` the apps say the server has
chat only, instead of waiting for a game that won't start.

### LAN mode

`cso-server init --lan`, then `cso-server start`. Its id (`lan:<16 hex>`) comes from a key made on
first start (`data/lan-host.pem`): keep that file to keep the id. Open UDP 7778 (beacon) and 5353 (mDNS) in the
host's firewall so other machines can find it; players can always join by address.

### Settings

`server.json` keys, the `server.properties` key, and the environment variable for each:

| `server.json` | `server.properties` | Environment | Default | |
| --- | --- | --- | --- | --- |
| `serverId` | `server-id` | `CSO_SERVER_ID` | | From your account page (public servers) |
| `secret` | `server-secret` | `CSO_SERVER_SECRET` | | Keep it in the environment, not in shared files |
| `accountUrl` | `account-url` | `CSO_ACCOUNT_URL` | the central account server | Point it at another account server (for example a test one) |
| `host` / `port` | `server-ip` / `server-port` | `HOST` / `PORT` | `0.0.0.0` / `7777` | Game port: TCP, plus the UDP status ping |
| `httpPort` | `http-port` | `HTTP_PORT` | `7778` | Mods, `/ping`, `/health`. `0`: off |
| `adminPort` | `admin-port` | `ADMIN_PORT` | `40120` | Web admin panel port (same as `admin.port`) |
| `publicAddrs` | `public-addrs` | `PUBLIC_ADDRS` | | `host:port` list players connect to (checked against tickets) |
| `maxPlayers` | `max-players` | `MAX_PLAYERS` | `32` | |
| `maxConnectionsPerIp` | `max-connections-per-ip` | `MAX_CONNECTIONS_PER_IP` | `4` | |
| `name`, `motd`, `description` | `server-name`, `motd`, `description` | `SERVER_NAME`, `MOTD`, `DESCRIPTION` | | MOTD colour codes: `&a`, `§6`, `^1` (see `spec/PROTOCOL.md` §4), 2 lines max |
| `rules` | `rules` | `RULES` | | List, or text separated by `\|` |
| `tags`, `language` | `tags`, `language` | `TAGS`, `LANGUAGE` | | For the server browser |
| `ops` | `ops` | `OPS` | | Player ids with full control (owners), comma separated |
| `trustStaff` | `trust-staff` | `TRUST_STAFF` | `true` | The account server's staff can moderate your server |
| `whitelist` | `white-list` | `WHITELIST` | | `true`/`false` at start; `/whitelist` changes it while running |
| `lanMode` | `lan-mode` | `LAN_MODE` | `false` | |
| `lanAuth` | `lan-auth` | `LAN_AUTH` | `online,cert` | How LAN players may join: `online`, `cert`, `guest` |
| `lanPassword` | `lan-password` | `LAN_PASSWORD` | | A password for joining (LAN or public) |
| `onlineMode` | `online-mode` | `ONLINE_MODE` | `true` | `false`: a LAN server that never needs the internet (no `online` tier) |
| `lanBroadcast`, `mdns` | `lan-broadcast`, `lan-mdns` | `LAN_BROADCAST`, `LAN_MDNS` | `true` | |
| `flavor` | `flavor` | `FLAVOR` | `cso` | `cso`, `cso+cfx-api`, `cso+mp-api` |
| `dataDir`, `modsDir`, `resourcesDir` | `data-dir`, ... | `DATA_DIR`, ... | `data`, `mods`, `resources` | Relative to the server folder |
| `packagesDir`, `clientPackagesDir` | `packages-dir`, ... | `PACKAGES_DIR`, ... | `packages`, `client_packages` | RAGE:MP-style folders |
| `resources` | | | `{}` | `{ensure: [names], hangTimeoutMs: 3000, startTimeoutMs: 10000, restartOnHang: true, nodeBuiltins: [...]}` |
| `compat` | | `COMPAT_FIVEM`, `COMPAT_RAGEMP` | `{}` | `{fivem, ragemp, exposeIp: false, fivemQueryPort}` |
| `convars` | | | `{}` | FiveM-style convars: `{"name": "value"}` or `{"name": {"value", "replicated": true}}` |
| `admin` | | `ADMIN_HOST`, `ADMIN_ENABLED` | on (off when headless), `127.0.0.1:40120` | `{enabled, host, port, secureCookie}` |
| `rcon` | | `RCON_ENABLED`, `RCON_HOST`, `RCON_PORT`, `RCON_PASSWORD` | off, `127.0.0.1:25575` | `{enabled, host, port, password}` |
| `webhooks` | | `DISCORD_WEBHOOK_URL` | off | `{url, events: [...], chat: false}` |
| `announcements` | | | `[]` | `[{text, everyMinutes, offsetMinutes}]` |
| `restartSchedule` | | | none | `{times: ["04:00"], warnMinutes: [15, 5, 1]}` (local time) |
| `gameplay` | `gameplay-enabled`, `gameplay-character` | `GAMEPLAY_ENABLED`, `GAMEPLAY_CHARACTER` | on, `copy` | `{enabled, character: "copy" \| "fresh"}`: CSG Online in your server's sandbox (public servers) |
| `banFile` | | `BAN_FILE` | | The v1 ban file, if you want to keep using one |
| `headless` | `headless` | `HEADLESS` | `false` | No console, admin panel off unless `admin.enabled` is `true`, SIGHUP reloads. `--headless` |
| `logFormat` | `log-format` | `LOG_FORMAT` | `text` | `text` or `json` (one `{"time","level","msg"}` per line). `--log-format` |
| `logFile` | `log-file` | `LOG_FILE` | | Also write the log to this file (relative to the server folder). `--log-file` |
| `logMaxBytes`, `logKeep` | `log-max-bytes`, `log-keep` | `LOG_MAX_BYTES`, `LOG_KEEP` | 10 MiB, `5` | The log file is renamed to `.1` when it would pass this size; this many old files are kept |

A v1 install's `bans.json` next to the server is copied into `data/` on the first start.

Your server's address is public once it is listed. Put it behind a host or proxy that filters DDoS traffic if you can;
the account server can't protect your IP.

### Console and chat commands

Console: `players`, `status`, `say`, `kick`, `ban <id|name> [minutes] [reason]`, `unban`, `bans`, `mute`, `unmute`,
`warn`, `op <id> [mod|admin|owner]`, `deop`, `whitelist on|off|add|remove|list`, `reload` (rescan mods), `audit [n]`,
`heartbeat`, `resources`, `ensure <res>`, `start <res>`, `restart <res>`, `stop <res>`, `gameplay` (the gameplay
settings), `wipe-sandbox confirm` (delete every sandbox character), `stop`. Commands that resources
register (`cso.consoleCommand`, FiveM `RegisterCommand`, RAGE:MP `mp.events.addCommand`) are listed by `help`.

Chat: everyone has `/who`, `/rules`, `/status`. Mods: `/kick`, `/ban`, `/unban`, `/mute`, `/unmute`, `/warn`.
Admins also `/whitelist`, `/say`. Owners also `/op`, `/deop`. Account staff count as admin / mod unless
`trustStaff` is off.

## Running headless

For a VPS, Docker or systemd, where nobody watches the server: `cso-server start --headless` (or `HEADLESS=1`, or
`"headless": true` in `server.json`, or `headless=true` in `server.properties`; the flag wins over the environment,
which wins over the files). A headless server:

- **never reads stdin**: it runs with stdin closed, `/dev/null` or a pipe. Use RCON or the admin panel for commands.
- **keeps the admin panel off** unless `"admin": {"enabled": true}` (or `ADMIN_ENABLED=1`). When it is on, no setup
  token is printed; make the owner account on the machine instead, as the user the server runs as:

  ```sh
  cso-server admin create-owner alice                          # asks twice on a terminal, hidden
  printf '%s\n' "$PASSWORD" | cso-server admin create-owner alice   # or the first line of stdin
  ADMIN_OWNER_PASSWORD_FILE=/run/secrets/admin cso-server admin create-owner alice
  cso-server admin set-password alice                          # same password sources
  cso-server admin list
  ```

  The password is never taken as an argument (`--password` is refused). A running server picks up new accounts
  on reload or restart.
- **reloads the config on SIGHUP** (`systemctl reload`, `docker kill -s HUP`): the same live reload as the panel's
  Settings page; settings that need a restart (ports, LAN mode, server id) are listed in the log. A broken
  `server.json` is logged and the old settings stay.
- **stops on SIGTERM or SIGINT**: players get a "shutting down" notice, data is saved, the webhook says goodbye,
  exit code 0. A second signal exits at once. A scheduled restart exits with code **75**, so a service manager that
  restarts only on failure still brings it back.

Logs go to stdout (systemd's journal, `docker logs`). `--log-format json` writes one
`{"time","level","msg"}` object per line (`level`: `info`, `warn`, `error`). `--log-file logs/server.log` also
writes them to a file, renamed to `server.log.1` (and so on, `logKeep` files) when it reaches `logMaxBytes`.

**Is it up?** `cso-server status` sends the `{"t":"status"}` probe to the game port (from `server.json`, or
`--port` / `--host`) and exits 0 when the server answers, 1 when not. `--json` prints the status line. That is the
Docker `HEALTHCHECK`.

**Before going live**, `cso-server doctor --headless` also checks the admin panel and RCON ports, warns about a panel
or RCON reachable from outside, a panel with no accounts, a short RCON password, the server secret kept in
`server.json` instead of `CSO_SERVER_SECRET`, a data folder other users can read, and scheduled restarts.

### systemd

`deploy/cso-server.service` runs it as its own `cso` user with a read-only system (`ProtectSystem=strict`; only
`/srv/cso-server` is writable), `NoNewPrivileges`, no capabilities, a system-call filter,
`Restart=on-failure` and `RestartForceExitStatus=75`:

```sh
sudo useradd --system --home-dir /srv/cso-server --shell /usr/sbin/nologin cso
sudo cp -r . /opt/cso-server                        # from this folder
sudo install -d -o cso -g cso -m 750 /srv/cso-server
sudo -u cso node /opt/cso-server/bin/cso-server.mjs init /srv/cso-server
sudo install -m 600 /dev/null /etc/cso-server.env     # CSO_SERVER_SECRET=... for a public server
sudo cp /opt/cso-server/deploy/cso-server.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now cso-server
systemctl reload cso-server                            # re-read server.json
journalctl -u cso-server -f
```

### Docker

`deploy/Dockerfile` (`node:22-alpine`, user `cso`, the server folder is the volume `/srv/cso`, `HEALTHCHECK` with
`cso-server status`) and `deploy/docker-compose.yml` (restart `unless-stopped`, read-only root, all capabilities
dropped, secrets from `deploy/cso.env`):

```sh
docker compose -f deploy/docker-compose.yml run --rm cso init .       # once: server.json in the volume
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml kill -s HUP cso           # reload server.json
docker compose -f deploy/docker-compose.yml exec cso node /opt/cso-server/bin/cso-server.mjs status
```

To use the admin panel in Docker, set `ADMIN_ENABLED=1` and `ADMIN_HOST=0.0.0.0` (inside the container) and publish
it as `127.0.0.1:40120:40120` so only the host itself can reach it. LAN discovery (UDP beacon, mDNS) needs
`network_mode: host`; players can always join by address.

## Native mods (resources)

A resource is a folder in `resources/` (folders named `[category]` are only for grouping and are searched inside).
A native one has a `resource.json`:

```json
{ "main": "server.js", "client": ["client/*.js"], "files": ["html/**"], "dependencies": ["other-resource"], "config": {} }
```

`server.js` runs with a global `cso` object:

```js
cso.onPlayerJoin((p) => p.notice(`Welcome, ${p.name}`));
cso.onNet('race:finish', (playerId, time) => cso.emitNet(-1, 'race:result', playerId, time));
cso.command('heal', (p) => cso.emitNet(p.id, 'heal'), { role: 'mod', help: 'Heal yourself' });
cso.consoleCommand('races', (args, line, out) => out('3 races running'));
const car = cso.world.create({ kind: 'vehicle', model: 'sportscar', x: 0, y: 0, z: 70 });   // removed when the resource stops
cso.state.global.set('weather', 'rain');
cso.export('topTimes', () => [...]);           // other resources: cso.exports.races.topTimes()
cso.http((req, res) => res.end('ok'));        // served at http://host:7778/<resource>/...
```

Also: `cso.players()`, `cso.player(id)`, `cso.setBucket`, `cso.say`, `cso.kick`, `cso.data` / `cso.setData`
(per-player storage), `cso.resource` (`name`, `dir`, `config`), `cso.on(event, fn)` for any server event.

Every resource runs in its own `node:vm` context with `console`, timers, `fetch`, `Buffer`, `URL`, and `require` for
its own files, JSON, its `node_modules`, and a short list of Node modules (`assert buffer crypto events path
querystring string_decoder url util`; add more with `resources.nodeBuiltins`). Native add-ons (`.node`) and ES
modules (`.mjs`) are refused. A call that runs longer than 3 s is cut off and the resource is restarted (at most
3 times in 10 minutes). Everything a resource made (events, commands, entities, timers, HTTP routes, client files)
is removed when it stops.

`node:vm` keeps resources apart from each other and from the server; **it is not a security boundary**. Only run
resources you trust, as with any server plugin. A hang inside an `async` function after an `await` is not caught by
the time limit.

`resources.ensure` lists what starts, in order (dependencies first); without it everything found starts.
`ensure`, `restart` and `stop <res>` work in the console, the admin panel and RCON.

## Porting from FiveM

```sh
cso-server import fivem /path/to/fxserver-data --out my-server
```

It reads `server.cfg` (and the files it `exec`s: `ensure`/`start`/`stop`, `sv_hostname`, `sv_projectName`,
`sv_maxclients`, `sets tags` / `locale`, `set`/`setr` convars, `endpoint_add_tcp` port) and every resource's
`fxmanifest.lua` / `__resource.lua`, copies the resources into `my-server/resources/` (all but escrowed ones, and
without their `stream/` folders), and writes `server.json` and `migration-report.json`. Options:
`--lan` (a LAN server), `--no-copy` (only the report), `--force` (replace an existing `server.json`), `--json` (the
report on stdout). Secrets (`sv_licenseKey`, `steam_webApiKey`, `rcon_password`, anything named like a key, token,
password or connection string) are never copied; the report lists the ones it left out. `sv_master*` lines are ignored.

The report sorts every resource:

| Status | Meaning |
| --- | --- |
| compatible | JavaScript and/or Lua server scripts: runs with the FiveM API layer |
| partial | Runs, but something is missing here: Lua client scripts, a NUI page, a SQL driver, `stream/` files, files from other resources |
| needs-port | Only C# server code: copied but not run; port the server scripts to JavaScript or Lua |
| escrowed | Encrypted resources: not copied |

Resources with `fx_version` run with FiveM-style globals: `RegisterNetEvent`, `AddEventHandler`, `TriggerEvent`,
`TriggerClientEvent`, `CancelEvent`, `RegisterCommand`, `GetPlayers`, `GetPlayerName`, `GetPlayerIdentifiers`
(`cso:<id>` and a per-server `license:` hash, never anyone's real accounts), `DropPlayer`, `GetConvar`,
`SetConvarReplicated`, routing buckets, `GlobalState` / `Player(id).state` / `Entity(id).state`, `CreateVehicle` /
`CreateObject` / `CreatePed`, `exports`, `setTick`, `Wait`, `Citizen.CreateThread`, `PerformHttpRequest`,
`SetHttpHandler`, `source` inside net events. `GetPlayerEndpoint` gives `a.b.c.0` unless `compat.exposeIp` is on.

### Lua server scripts

`server_script` and `shared_script` files ending in `.lua` run in a built-in Lua 5.4 (written for this project, no
native code, nothing to install). All the Lua files of a resource share one set of globals, and they get the same
functions as the JavaScript layer above, plus what FiveM's Lua has on top:

```lua
RegisterNetEvent('garage:store', function(plate)
  local src = source                           -- the player who sent it
  local money = exports.bank:balance(src)      -- exports of JavaScript or Lua resources
  Player(src).state:set('lastPlate', plate, true)
  TriggerClientEvent('garage:stored', src, plate, json.encode({ price = 400 }))
end)

Citizen.CreateThread(function()
  while true do
    Wait(1000)                                 -- threads, Wait, SetTimeout, promise.new / Citizen.Await
    GlobalState.uptime = (GlobalState.uptime or 0) + 1
  end
end)

exports('nearest', function(x, y, z) return #(vector3(x, y, z) - vector3(0.0, 0.0, 70.0)) end)
```

- The language: everything in Lua 5.4 (integers and floats, metatables, closures, varargs, `goto`, `<const>` and
  `<close>`, coroutines, integer division and bitwise operators), with the standard libraries `string` (patterns,
  `format`), `table`, `math`, `utf8`, `coroutine`, `os.time` / `os.clock` / `os.date` / `os.difftime`, `load` (text
  only), `pcall` / `xpcall` / `error` with `file:line` messages, and `debug.traceback`. Also `json`, `vector2` /
  `vector3` / `vector4` / `vec`, `promise`, `IsDuplicityVersion()`.
- Not there: `io`, `os.execute` / `os.getenv` and the rest of `os` and `debug`, `require` / `dofile` / `loadfile`,
  `string.pack` / `unpack` / `dump`, binary chunks, weak tables (`__mode` is ignored), `__gc`, `collectgarbage` (it
  answers but does nothing), `msgpack`, `quat`, natives that only exist on FiveM's own server (the same as for
  JavaScript). `print(0/0)` shows `nan`. Very deep recursion (several thousand levels) ends with "stack overflow".
- Errors in event handlers, commands and threads are logged as `SCRIPT ERROR: file:line: message` with a Lua
  traceback; the resource keeps running. An error in a file's top-level code, or a syntax error, stops the resource
  from starting.
- Runaway code: every call into Lua, and every step of a thread between two `Wait`s, has the same time limit as
  JavaScript (`resources.hangTimeoutMs`, 3 s). A loop that never ends, also inside a thread, stops the resource and
  starts it again (3 times in 10 minutes). `pcall` can't catch it.
- Speed: a plain loop runs as fast as standard Lua; function calls and table-heavy code are roughly 3 to 4 times
  slower. Fine for game-server scripts, not for heavy number crunching.
- Memory: the time limit doesn't limit memory. A script that builds huge tables or strings can use up the server's
  memory, so only run Lua resources you trust (the same as JavaScript ones).
- Lua client scripts are not run (game clients run JavaScript); they are still sent to players with the resource.

Server lists that ask FiveM-style endpoints get `/info.json`, `/players.json`, `/dynamic.json` and `POST /client`
on the HTTP port (convars that look like secrets are left out). They identify the server as `CSO-Server <version>`.
Set `compat.fivemQueryPort` to also answer the UDP `getinfo` query. The server never contacts FiveM's or
RAGE:MP's master lists.

## Porting from RAGE:MP

```sh
cso-server import ragemp /path/to/ragemp-server --out my-server
```

It reads `conf.json` (`name`, `maxplayers`, `port`, `gamemode`, `stream-distance`, `language`) and copies
`packages/` and `client_packages/`. Packages with C# files and `"csharp": true` are reported as needs-port (C# is
not run); `mp.browsers` pages are reported because the game client does not show them yet. `announce` is ignored
(the server is listed by the account server instead).

Each `packages/<name>/index.js` runs with an `mp` global: `mp.events.add` / `addRemote` / `call` / `remove` /
`addCommand`, `player.call(...)`, `mp.players` (`forEach`, `at`, `exists`, `toArray`, `broadcast`, `call`,
`forEachInRange`, `forEachInDimension`), `mp.vehicles` / `objects` / `peds` / `blips` / `markers` `.new(...)`,
`mp.colshapes.newSphere` / `newCircle` / `newTube` / `newCuboid` / `newRectangle` (with `playerEnterColshape` /
`playerExitColshape`), `player.dimension`, `player.setVariable` / `getVariable` (state bags), `mp.world.time` /
`weather`, `mp.joaat`, `mp.Vector3`, `mp.config`. Packages can `require` each other's files under `packages/`.
Events the server raises itself (`playerJoin`, `playerQuit`, `playerChat`, ...) can't be called by players.

## Web admin panel

On by default at `http://127.0.0.1:40120` (only this machine can reach it); off by default in
[headless mode](#running-headless). It shows the server, players (kick, ban,
mute, warn, message), bans/mutes/warnings/whitelist, the audit log, resources (start/stop/restart), mods, a live
console you can type into, settings (name, MOTD with a preview, rules, tags, max players, gameplay, webhook,
announcements, restart times; saved to `server.json` and applied without a restart where possible), and accounts.
The owner can also delete all sandbox characters there.

- **First run:** the console prints a one-time setup token. Enter it in the panel to create the owner account.
  Headless servers print no token: use `cso-server admin create-owner <name>`.
- **Roles:** `mod` (players, moderation, broadcast), `admin` (also console, resources, settings), `owner` (also
  accounts and shutdown).
- **Security:** passwords are hashed with scrypt; sessions are signed HttpOnly SameSite=Strict cookies (12 h);
  every change needs the session's CSRF token; 5 wrong passwords lock an address out for 5 minutes; a strict
  Content-Security-Policy; nothing is cached or framed. Accounts are in `data/admin-users.json`.
- To reach it from elsewhere, keep it on `127.0.0.1` and use an SSH tunnel (`ssh -L 40120:127.0.0.1:40120 host`) or a
  reverse proxy with HTTPS (then set `admin.secureCookie: true`). Binding it to a public address prints a warning.

## RCON

Source RCON for existing tools (mcrcon, rcon-cli and the like). Off by default:

```json
"rcon": { "enabled": true, "port": 25575, "password": "at least 8 characters" }
```

or `RCON_ENABLED=1 RCON_PASSWORD=...`. It listens on `127.0.0.1` unless you set `rcon.host`. Commands are the
console's (`players`, `say`, `kick`, `ban`, `ensure`, `stop`, ...). Every
command goes to the audit log as `rcon <ip>`. 3 wrong passwords lock an address out for 5 minutes; 4 connections per
address; 10 commands per second. RCON sends the password in clear text: use it on `127.0.0.1` or through a tunnel.

## Discord webhooks

```json
"webhooks": { "url": "https://discord.com/api/webhooks/<id>/<token>", "events": ["join", "leave", "kick", "ban"], "chat": false }
```

or `DISCORD_WEBHOOK_URL=...`. Posts the server going up and down, joins and leaves, and kicks, bans, unbans, mutes and
warnings from any source (console, chat, panel, RCON, account server staff). `chat: true` also relays chat. Only
`https://discord.com/api/webhooks/...` and `canary.discord.com` URLs are accepted. Every message is sent with
`allowed_mentions: {parse: []}` and player text is escaped, so nobody can ping `@everyone` through your server.
At most 5 messages at once, then one every 2.5 s; Discord's rate-limit answers are waited out. Chat lines that have to wait are sent together as
one message, a line each. The URL is a secret: the panel only shows it masked.

## Announcements and scheduled restarts

```json
"announcements": [{ "text": "&aVote for us!", "everyMinutes": 30 }],
"restartSchedule": { "times": ["04:00", "16:00"], "warnMinutes": [15, 5, 1] }
```

Announcements go to every player every N minutes (`offsetMinutes` moves them within the cycle). At a restart time
players are warned at each `warnMinutes`, then the server stops; run it under a service manager (systemd,
Docker `restart: unless-stopped`, a loop script) so it comes back.

## Protocol

Newline-delimited JSON over TCP. The full v2 protocol (LAN auth tiers, status ping, world messages, mods manifest) is
in `spec/PROTOCOL.md`; v1 is a subset of it:

| From | Message |
| --- | --- |
| client | `{"t":"hello"}` (v2: `{"t":"hello","proto":2,"caps":[...]}`), or `{"t":"status"}` for one status line |
| server | `{"t":"hello","serverId","nonce","exp","name"}` (v2 adds `proto, motd, flavor, auth, pwRequired, caps, modsHash`) |
| client | `{"t":"join","ticket"}` (ticket from `POST /cso/join-ticket {server, nonce}` on the account server) |
| server | `{"t":"welcome","you":{id,name,staff,status},"players":[...],"server":{id,name,motd,rules},"op"}` or `{"t":"error","error"}` and close |
| client | `{"t":"chat","text"}`, `{"t":"status","text"}`, `{"t":"who"}`, `{"t":"ping"}`; v2 also `pos`, `ev`, `bag`, `bucket`, `session` |
| server | `chat`, `presence`, `players`, `pong`, `notice`, `joined`, `left`, `kicked`; v2 also `ev`, `bag`, `ent+`, `ent~`, `ent-`, `bucket`, `session` (gameplay: `{"t":"session","scope","economy","character","maxPlayers"}`, §7) |

Errors at the join: `expired`, `signature`, `malformed`, `audience`, `nonce`, `addr-mismatch`, `password`,
`not-whitelisted`, `banned` (by account server staff), `banned-here` (by you), `full`, `auth-mode-refused`, `client-version` and
`client-unproven` (with a `message` saying what to update to). The last two are the account server's client version
rules, which arrive in every heartbeat answer (`clients: {platform: {min, block, latest}}`): a ticket's `build` is the
one the account server's game check proved, so a client can't get past them by claiming another. Joined players get
`{"t":"error","error":"slow-down"}` when they chat or send events too fast.

Join ticket: `<payload base64url>.<signature base64url>`, Ed25519 over the bytes `cso-join:v1.<payload base64url>`,
payload `{v:1, kid, iss:"cso", sub, name, aud, nonce, addr?, iat, exp, staff, muted, supporter?, platform, build}`. LAN
tickets and identity certs use their own prefixes (`cso-lan:v1.`, `cso-id:v1.`), so none can stand in for another.
Keys: `GET /cso/keys` on the account server (kept an hour, fetched again for an unknown `kid`; LAN servers keep the
last good answer on disk for 30 days). `src/core/ticket.mjs` is the check.

## Server code (for resources)

`src/core/server.mjs` `createServer(options)` returns the server with everything a resource needs:
`onPlayerJoin(fn)`, `onPlayerLeave(fn)`, `onNetEvent(name, fn)` (`'*'` for all), `emitNet(target, name, ...args)`,
`onCommand(name, fn, {role, help})`, `registerHttpRoute(method, path, handler)`, `world` (entities, colshapes),
`stateBags` / `globalState`, `buckets` and `setBucket`, `moderation`, `audit`, `content`, `events` (also `chat`,
`pos`, `colshapeEnter`, `colshapeExit`, `bucketChange`, `bucketRequest`, `session`, `heartbeat`). See
`docs/ARCHITECTURE.md`.

## Tests

```sh
npm test
```

Changes are listed in `CHANGELOG.md`. How to contribute: `CONTRIBUTING.md`. Reporting a security problem:
`SECURITY.md`.

## License

MIT (see `LICENSE`).
