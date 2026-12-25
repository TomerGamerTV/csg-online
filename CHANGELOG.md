# Changelog

## Unreleased

- **Security**: any player on the server could ban others by typing `/constructor <name>` in the chat. Words that aren't
  commands now only show the list of commands. Update as soon as you can, and check your ban list for bans nobody made.
- Less work per change on busy servers: messages to many players are encoded once, and the check of what a player can see
  no longer builds text keys. With 200 players and 2,000 entities a cell change takes 0.03 ms instead of 0.75 ms; a 4 KB
  event to 100 players 0.1 ms instead of 0.75 ms. Messages and their order are the same.
- **Headless mode** for a VPS, Docker or systemd: `cso-server start --headless` (or `HEADLESS=1`, `"headless": true`,
  `headless=true`). It never reads stdin, keeps the admin panel off unless `admin.enabled` is `true`, prints no setup
  token, reloads the config on SIGHUP and stops on SIGTERM/SIGINT (players get a shutdown notice first). A scheduled
  restart exits with code 75.
- `cso-server admin create-owner | set-password | list`: admin panel accounts from the command line; the password
  comes from a hidden prompt, stdin or `ADMIN_OWNER_PASSWORD_FILE`, never from an argument.
- `cso-server status [--json]`: health check against the game port (exit 0 when the server answers).
- `--log-format json` and `--log-file` with size-based rotation (`logMaxBytes`, `logKeep`).
- `doctor --headless` warns about a panel or RCON reachable from outside, a short RCON password, the server secret in
  `server.json`, a data folder other users can read, and more.
- Example `deploy/Dockerfile`, `deploy/docker-compose.yml` and `deploy/cso-server.service`.
- The default account server address lives in one place (`src/defaults.mjs`).
- `npm test` runs on Node 22 too (it passed a folder to `node --test`, which Node 22 doesn't expand; now a glob).
- Public repository files: `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, a test workflow for Node 22 and 24.

## 0.3.0 — 2026-12-11 (protocol v2)

- `cso-server` command line: `init`, `start`, `doctor`, `import fivem`, `import ragemp`.
- `server.json` or `server.properties`, with the environment on top.
- LAN servers: UDP beacon and mDNS discovery; joins with an online LAN ticket, an offline identity cert or as a guest;
  optional password checked without being sent.
- Status ping over UDP (64 bytes, never amplified) and TCP.
- Mods: a manifest and a resumable download server for the `mods/` folder.
- World sync for v2 clients: positions, server entities, trigger zones, routing buckets, state bags, named events.
- Moderation in `data/`: timed bans, mutes, warnings, whitelist, operator roles, player records, audit log.
- Server icon and banner upload.
- Resources: native `resource.json` resources, FiveM-style resources (JavaScript and Lua server scripts, with a
  built-in Lua 5.4) and RAGE:MP-style packages, each in its own `node:vm` context with a hang watchdog.
- Web admin panel, Source RCON, Discord webhooks, announcements and scheduled restarts.
- Gameplay handoff: players on a public server play CSG Online in the server's own sandbox (play scopes). The
  `welcome` says whether a server hands players to the game (`server.gameplay`).
- v1 clients keep working unchanged.

## 0.2.0 — 2026-11-28

- Rules and message of the day sent on join; `/rules`.
- Presence (`status`) and the player list (`who`).
- Chat flood limits.
- Operators (`OPS`) and account staff can kick and ban from chat; bans are kept in a file and survive restarts.
- Joins refused when the account server's client version rules forbid the player's game build.

## 0.1.0 — 2026-11-28

- First version: Ed25519 join tickets checked against the account server's keys, heartbeats to the server list,
  kicks from the account server's revocations, connection limits.
