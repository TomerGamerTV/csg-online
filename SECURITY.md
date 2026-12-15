# Security

## Supported versions

| Version | Supported |
| --- | --- |
| 0.3.x | Yes |
| Older | No |

## Reporting a problem

Please report security problems privately, through this repository's **Security** tab ("Report a vulnerability",
GitHub private vulnerability reporting). Don't open a public issue, pull request or discussion for them.

Include what is affected (version or commit), how to reproduce it, and what an attacker gains.

## Scope

In scope:

- Everything reachable over the network: the game port (TCP handshake, join ticket, LAN cert and password checks,
  in-session messages, UDP status ping), the HTTP content server (mods manifest and downloads, `/ping`, `/health`,
  FiveM-style endpoints), LAN discovery (UDP beacon, mDNS).
- Join ticket, LAN ticket and identity cert verification: anything that lets someone join as another player, replay a
  ticket, or use one kind of token in place of another.
- The web admin panel (sign-in, sessions, CSRF, roles) and RCON.
- Webhooks: anything that lets a player make the server post mentions or content it shouldn't.
- Path handling in the content server and the `import` commands.

Out of scope:

- Resources are trusted code. `node:vm` and the built-in Lua runtime keep resources apart from each other; they are
  **not** a security boundary. A resource that escapes them, reads files, or uses up memory or CPU is not a
  vulnerability in this package. Only run resources you trust.
- Problems that need the server's own files, environment or admin account first.
- Denial of service by sheer traffic volume (the limits in the server reduce it; they can't stop it).
- The central account server and the game client: they are separate projects.

## What to expect

This is a small project. We'll try to confirm a report within a week and keep you updated while a fix is made. Fixes
go into the latest 0.3.x release.
