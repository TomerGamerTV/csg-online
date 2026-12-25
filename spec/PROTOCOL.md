# Car Stealing Online — Community Server Protocol & Wire Specifications (v2.0)

This document defines the wire contracts between four parties:
- the **account server** (central): signs join tickets with Ed25519, publishes its keys, keeps the server browser list
  and runs the game's online services
- the **community server** (this package): self-hosted, MIT licensed
- the **game client** (the app on Windows, Linux, macOS, iOS and Android), which also hosts Open to LAN games
- **web browsers** showing the server list

The community server in this repository is original code: no game assets, no engine code, and no code from
FXServer/Cfx.re or RAGE:MP.

---

## 1. Control & Gameplay Plane Protocol (TCP NDJSON, v1 & v2)

Transport: TCP, UTF-8, newline-delimited JSON (`\n`, optional `\r\n`), max **16 KiB** per line in v2 (**4 KiB** before authentication).

### 1.1 Handshake & Authentication (central account server + LAN)

1. **Client -> Server:**
   - v1 client: `{"t":"hello"}`
   - v2 client: `{"t":"hello","proto":2,"caps":["mods","events","bags","world","lan"]}`
   - Status-only probe (closes immediately after reply, see §2): `{"t":"status"}`
2. **Server -> Client:**
   ```json
   {
     "t": "hello",
     "proto": 2,
     "serverId": "s0123456789abcdef",
     "nonce": "<32-byte base64url>",
     "exp": 1796959605,
     "name": "My Server",
     "motd": "&aWelcome to &6Bay City RP&r!",
     "flavor": "cso",
     "auth": ["online"],
     "pwRequired": false,
     "caps": ["mods", "events", "bags", "world"],
     "modsHash": "<sha256 hex or empty>"
   }
   ```
   - For **LAN servers**, `serverId` has the form `lan:<16-hex-host-key-fingerprint>` and `auth` lists allowed tiers in preference order (e.g. `["online","cert","guest"]`).
3. **Client -> Server (`join`):**
   - **Public server (online ticket):**
     Client requests `POST <account server>/cso/join-ticket` with `scs-ticket` header and body `{"server": serverId, "nonce": nonce, "addr": "host:port"}`.
     Server verifies Ed25519 signature over `cso-join:v1.<payload_b64url>` with public key from `GET /cso/keys`.
     Ticket payload: `{v:1, kid, iss:"cso", sub, name, aud, nonce, addr?, iat, exp, staff, muted, supporter?, platform, build}`.
     If `addr` is present in claims, server checks it matches one of its own configured public/bound addresses (prevents relay-MITM on direct connect).
   - **LAN server — Tier 1 (online LAN ticket):**
     Client requests `POST <account server>/cso/lan-ticket` with `{"aud": serverId, "nonce": nonce, "addr": "ip:port"}`.
     Signed over domain-separated bytes `cso-lan:v1.<payload_b64url>` (cannot ever be replayed on a public server).
   - **LAN server — Tier 2 (offline 14-day identity cert):**
     While online, client caches a signed cert from `POST /cso/identity-cert` (`cso-id:v1.<payload_b64url>`, `{v:1, kid, iss:"cso", sub, name, devicePub:<raw 32B Ed25519 base64>, staff, iat, exp}`).
     On LAN join: `{"t":"join","mode":"cert","cert":"<p>.<sig>","proof":"<Ed25519 sig over cso-lan-proof:v1.<serverId>.<nonce> by devicePub>","pw":"<optional hmac>"}`.
   - **LAN server — Tier 3 (guest, only when host allows `"guest"`):**
     `{"t":"join","mode":"guest","name":"PlayerName","pw":"<optional hmac>"}` -> assigned negative ephemeral id, `guest: true`, never granted op.
   - **Optional LAN/server password:**
     `pw = base64url(HMAC-SHA256(PBKDF2-SHA256(password, serverId, 100000, 32), nonce))`. Never sent plaintext.
4. **Server -> Client (`welcome` or `error`):**
   ```json
   {
     "t": "welcome",
     "proto": 2,
     "you": {"id": 42, "name": "Alice", "staff": null, "supporter": "star", "guest": false, "status": ""},
     "players": [],
     "server": {
       "id": "s0123456789abcdef",
       "name": "My Server",
       "motd": "&aWelcome!",
       "rules": ["Be respectful"],
       "flavor": "cso",
       "modsUrl": "/mods/manifest.json",
       "modsHash": "",
       "gameplay": true
     },
     "op": false,
     "bucket": 0,
     "globalState": {}
   }
   ```
   `server.gameplay` (v2, added 2026-12-11): `true` when the server hands its players to CSG Online (it sends a
   `session` message, §7.1); `false` when it never will (a Node server in LAN mode, or `gameplay.enabled: false`).
   With `false` apps say the server has chat only instead of waiting for a game. Absent (older servers, and the apps'
   own Open to LAN hosts, which send `session` once the host plays, §7.2): apps behave as before.
   Errors: `expired`, `signature`, `malformed`, `audience`, `nonce`, `addr-mismatch`, `password`, `not-whitelisted`, `banned`, `banned-here`, `full`, `client-version`, `client-unproven`, `auth-mode-refused`.

### 1.2 In-Session Messages (v1 + v2)

v1 messages (fully preserved):
- Client -> Server: `chat`, `status`, `who`, `ping`
- Server -> Client: `chat`, `presence`, `players`, `pong`, `notice`, `joined`, `left`, `kicked`, `error`

v2 messages:
- `{"t":"pos","x":0,"y":0,"z":0,"h":0,"vx":0,"vy":0,"vz":0,"veh":0}` (client -> server, 5–10 Hz, drives routing/colshapes/interest)
- `{"t":"ev","name":"resource:event","args":[...]}` (bidirectional named custom events, capped at 8 KiB & 20/s per client)
- `{"t":"bag","target":"global"|"player:42"|"entity:7","key":"...","val":...}` (state bag sync)
- `{"t":"ent+","ent":{"id":1,"kind":"vehicle|object|blip|marker|ped","model":"sportscar","x":0,"y":0,"z":0,"h":0,"bucket":0,"data":{}}}`
- `{"t":"ent~","id":1,"patch":{...}}`
- `{"t":"ent-","id":1}`
- `{"t":"bucket","bucket":0}` (routing bucket / dimension change)
- `{"t":"session","scope":"c:<serverId>|lan:<sid>","economy":"sandbox","character":"copy|fresh","maxPlayers":32,"lanDirect":false}` (gameplay handoff: the app enters this play scope and starts CSG Online, see section 7)

---

## 2. Status Ping & Connection Strength

Served on the community server's main port over **both** UDP and TCP:

### 2.1 UDP Status Ping (Zero Amplification)
- **Request (exactly 64 bytes):**
  - Bytes `0..3`: ASCII `CSOQ` (`0x43 0x53 0x4F 0x51`)
  - Byte `4`: protocol version (`0x01`)
  - Bytes `5..12`: 8-byte random client nonce
  - Bytes `13..63`: zero padding (`0x00`)
- **Response (exactly 64 bytes — never larger than request -> zero amplification):**
  - Bytes `0..3`: ASCII `CSOR` (`0x43 0x53 0x4F 0x52`)
  - Byte `4`: protocol version (`0x01`)
  - Bytes `5..12`: echo of client's 8-byte nonce
  - Byte `13`: server protocol version (`2`)
  - Bytes `14..15`: `players` (uint16 big-endian)
  - Bytes `16..17`: `maxPlayers` (uint16 big-endian)
  - Byte `18`: `flags` bitmask (`bit 0 = password`, `bit 1 = whitelist`, `bit 2 = hasMods`, `bit 3 = lan`)
  - Byte `19`: `flavorCode` (`0 = cso`, `1 = cso+cfx-api`, `2 = cso+mp-api`)
  - Bytes `20..23`: `serverTimeSec` (uint32 big-endian, unix seconds)
  - Bytes `24..63`: UTF-8 truncated server short name (zero-padded, max 40 bytes)

### 2.2 TCP Status Fallback
Client connects, sends `{"t":"status"}\n`, times RTT until receiving one JSON line, then server closes:
```json
{"t":"status","proto":2,"serverId":"...","name":"...","motd":"...","players":12,"maxPlayers":64,"flavor":"cso","locked":0,"modsCount":3,"modsHash":"...","version":"1.0.0"}
```

### 2.3 Signal Strength Bars (Canonical Thresholds Everywhere)
| Ping (RTT ms) | Bars | Level | Color token |
| --- | ---: | --- | --- |
| `<= 50 ms` | `5` | Excellent | green (`#22c55e`) |
| `51 – 100 ms` | `4` | Good | green (`#4ade80`) |
| `101 – 160 ms` | `3` | Fair | amber (`#eab308`) |
| `161 – 250 ms` | `2` | Poor | orange (`#f97316`) |
| `> 250 ms` | `1` | Bad | red (`#ef4444`) |
| unreachable / timeout | `0` | Offline | gray (`#64748b`) |

Native apps take 3 samples (median), max 16 in flight.
Web server lists: if `pingUrl` is configured (`https://...` returning `204` with `Access-Control-Allow-Origin: *` and `Cache-Control: no-store`), measure 5 `fetch(..., {cache:'no-store'})` samples, discard sample 1, take median. Otherwise compute geographic estimate from viewer country vs server country, displayed with `~` prefix (e.g. `~45 ms`).

---

## 3. LAN Discovery & Open to LAN

### 3.1 Dual Discovery Channels (Merged by `sid`)
1. **DNS-SD / Bonjour (`_cso-lan._tcp`)** — REQUIRED for iOS (no Apple multicast entitlement needed) and supported on macOS (`NWListener`/`NWBrowser`), Android (`NsdManager`), Windows (`DnsServiceRegister`/`DnsServiceBrowse`), Linux & Node (minimal mDNS responder).
   - Service type: `_cso-lan._tcp`
   - TXT record keys: `v=1`, `sid=<16 hex>`, `name=<max 40>`, `motd=<max 80>`, `players=<n>`, `max=<n>`, `proto=2`, `build=<n>`, `mode=<str>`, `flavor=<cso|cso+cfx-api|cso+mp-api>`, `pw=<0|1>`, `mods=<n>`, `auth=<online|cert|guest>`, `plat=<ios|mac|android|windows|linux|server>`.
2. **UDP Multicast + Subnet Broadcast** — Windows, Linux, macOS, Android, Node:
   - Multicast group: `239.255.77.77`, UDP port `7778` (plus subnet broadcast fallback on port `7778`).
   - Beacon payload (<= 1200 bytes): `CSOLAN1\n` + compact JSON:
     ```json
     {"v":1,"sid":"a1b2c3d4e5f60708","name":"Alice's Bay City","motd":"&aFree roam LAN!","port":7777,"httpPort":7778,"players":2,"max":16,"proto":2,"build":56,"mode":"freeroam","flavor":"cso","pw":false,"mods":0,"auth":"online","plat":"windows"}
     ```
   - Active discovery probe: client sends `CSOLAN1?` to `239.255.77.77:7778` (and broadcast); hosts immediately respond with their beacon (rate-limited to 1/s per peer).
   - **Security invariant:** The join IP is ALWAYS the packet's source IP (or resolved DNS-SD A/AAAA address), NEVER trusted from inside the JSON payload.
   - Entry TTL: 5 seconds without beacon -> removed from live LAN list.

---

## 4. MOTD Color & Formatting Codes

Supports both **Minecraft (`§` / `&`)** and **FiveM (`^0`–`^9`)** formatting codes, rendered safely as DOM spans (NEVER raw HTML):

| Code | FiveM | Color / Style |
| --- | --- | --- |
| `&0` / `§0` | — | `#18181b` (Black) |
| `&1` / `§1` | `^4` | `#1d4ed8` (Dark Blue) |
| `&2` / `§2` | `^2` | `#15803d` (Dark Green) |
| `&3` / `§3` | `^5` | `#0e7490` (Dark Aqua) |
| `&4` / `§4` | `^1` | `#b91c1c` (Dark Red) |
| `&5` / `§5` | `^6` | `#7e22ce` (Dark Purple) |
| `&6` / `§6` | `^3` | `#d97706` (Gold) |
| `&7` / `§7` | `^7` | `#cbd5e1` (Gray) |
| `&8` / `§8` | `^9` | `#64748b` (Dark Gray) |
| `&9` / `§9` | — | `#60a5fa` (Blue) |
| `&a` / `§a` | — | `#4ade80` (Green) |
| `&b` / `§b` | — | `#22d3ee` (Aqua) |
| `&c` / `§c` | `^8` | `#f87171` (Red) |
| `&d` / `§d` | — | `#e879f9` (Light Purple) |
| `&e` / `§e` | — | `#facc15` (Yellow) |
| `&f` / `§f` | `^0` | `#ffffff` (White) |
| `&l` / `§l` | — | **Bold** |
| `&o` / `§o` | — | *Italic* |
| `&n` / `§n` | — | <u>Underline</u> |
| `&m` / `§m` | — | ~~Strikethrough~~ |
| `&r` / `§r` | `^*` | Reset |

Plain-text stripping removes all valid color/style sequences (`/[&§][0-9a-flmnor]|\^[0-9*]/gi`).

---

## 5. Mods / Content Pack Manifest

Served over HTTP at `GET /mods/manifest.json` on the community server's HTTP port:
```json
{
  "v": 1,
  "serverId": "s0123456789abcdef",
  "hash": "<sha256 of canonical sorted entries>",
  "totalBytes": 1245184,
  "files": [
    {
      "path": "vehicles/handling.meta",
      "url": "/mods/files/vehicles/handling.meta",
      "size": 45120,
      "sha256": "<64 hex>",
      "side": "client",
      "required": true
    }
  ]
}
```
Client safety rules:
- Reject any path with `..`, leading `/` or `\`, drive letters (`C:`), control chars, or case-insensitive collisions.
- Allowed extensions only: `.meta`, `.xml`, `.json`, `.ytd`, `.ydr`, `.yft`, `.ybn`, `.ymap`, `.ytyp`, `.ymt`, `.ycd`, `.awc`, `.oac`, `.dat`, `.gxt2`, `.rpf`, `.js`, `.css`, `.html`, `.png`, `.webp`, `.jpg`, `.ogg`, `.wav`.
- Explicitly forbidden: `.exe`, `.dll`, `.so`, `.dylib`, `.asi`, `.bat`, `.cmd`, `.sh`, `.ps1`, `.vbs`, `.jar`, `.apk`, `.ipa`, `.wasm`.
- No HTTP redirects followed; verify streamed SHA-256 matches manifest before caching.
- Prompt user consent if total download > 50 MiB or if client scripts (`.js`) are present.

---

## 6. Public Server Browser List Schema (`GET /cso/servers`)

Backwards-compatible superset of v1 fields:
```json
{
  "viewerCountry": "US",
  "servers": [
    {
      "id": "s0123456789abcdef",
      "name": "Bay City Legends RP",
      "motd": "&aSeason 2 Live! &eCustom Cars & Jobs",
      "description": "Serious RP with custom economy, gangs, and active staff.",
      "address": "play.example.com:7777",
      "region": "na",
      "country": "US",
      "language": "en",
      "tags": ["roleplay", "mods", "economy"],
      "flavor": "cso+cfx-api",
      "proto": 2,
      "players": 42,
      "maxPlayers": 128,
      "version": "1.0.0",
      "official": false,
      "owner": "Bob",
      "ownerTier": "star",
      "modsCount": 14,
      "modsBytes": 24500000,
      "locked": 0,
      "icon": "/cso/servers/s0123456789abcdef/icon?v=a1b2c3d4",
      "banner": "/cso/servers/s0123456789abcdef/banner?v=e5f60708",
      "links": {
        "discord": "https://discord.gg/example",
        "website": "https://example.com"
      },
      "pingUrl": "https://ping.example.com/ping",
      "promoted": true,
      "featured": false,
      "rank": 1,
      "rankCents": 2500
    }
  ]
}
```
### List order (decided by the account server)
1. Official servers.
2. Servers staff are featuring right now.
3. Approved supporter servers, by supporter rank (higher first; at the same rank, the one ranked most recently
   first). One ranked server per supporter.
4. Every other listed server, by players, then name. These show no links, description links or banner.

---

## 7. Gameplay Handoff: Play Scopes

Community and LAN servers do not run game sessions themselves (the package has no engine code). Gameplay stays CSG
Online's own P2P sessions, matched and saved by the account server. A **play scope** partitions
that: a player in scope `c:<serverId>` or `lan:<sid>` is matched only with players in the same scope, and their
saves, stats and money live in a **sandbox profile** for that scope, never in their official character. The official
Online is scope `null`.

### 7.1 Public community servers

1. After `welcome` (v2, non-guest players), the community server calls `POST /cso/servers/admit {player,
   character?}` (same bearer auth and address check as the heartbeat; `character` is its `gameplay.character`).
   Answer `200 {scope:"c:<serverId>", exp}`; `403 {error:"delisted"}` (delisted, or the owner's account banned);
   `404 {error:"no-such-player"}`; `400 {error:"bad-player"}`. The admission lasts 10 minutes and is renewed by every
   heartbeat that lists the player in `playerIds` (a list of ids next to the `players` count; a list in `players`
   itself is accepted too). On leave or kick it calls `POST /cso/servers/release {player}`, on a ban `POST
   /cso/servers/release {player, reason:"ban"}` -> `200 {ok, released}`. A ban release makes `play-scope` answer
   `banned` until the next admit (an unban on that server). After a `429`, a `5xx` or no answer, a server may ask for
   the same admission again (it only sets a new end time), later each time and never before a `Retry-After`.
2. Only after a `200` admit, the server sends the client `{"t":"session","scope":"c:<serverId>","economy":"sandbox",
   "character":"copy|fresh","maxPlayers":N}`. Server config `gameplay.enabled` (default true) and
   `gameplay.character` (default `copy`). (The resource API's older `sendSession` also sends `t:"session"`, with
   `mode/hostAddr/sessionId/token` and no `scope`: a client acts on the gameplay handoff only when `scope` is set.)
3. The app calls `POST /cso/play-scope {scope}` with its game ticket. `200 {scope, economy:"sandbox", character,
   created}` or `403 {error}`: `not-admitted`, `banned`, `delisted`, `scope-owner-gone`; `400 {error:"bad-scope"}`
   for a malformed scope. `character` is the profile's (a profile keeps the mode it was made with). Entering a scope
   also drops the player's matchmaking ads from before. Then it starts CSG Online
   the normal way for that platform (same sign-in, same Online server), and shows the scope in its UI.
4. Going back to official Online, the app calls `POST /cso/play-scope {scope:null}` before starting it: `200
   {scope:null, economy:"official"}`.

### 7.2 LAN (Open to LAN)

1. The host app, signed in, calls `POST /cso/play-scope {scope:"lan:<sid>", host:true}` (`sid` = the 16 hex of its
   `lan:<sid>` server id): `200 {scope, economy:"sandbox", character:"copy", created, exp}`; it owns that scope while
   it renews it (`POST /cso/play-scope` again, at least every 5 minutes; 10 minutes unrenewed and the scope ends).
   `403 {error:"scope-taken"}` while another signed-in player owns that sid. The host plays in its own scope too.
2. When the host app's lobby admits a player (online LAN ticket or identity cert), the host app calls `POST /cso/lan/admit
   {sid, player}` with its own game ticket -> `200 {scope, exp}` (10 minutes; the host renews by admitting again);
   `403 {error:"not-scope-owner"}`, `400 bad-sid | bad-player`, `404 no-such-player`. `POST /cso/lan/release {sid,
   player, reason?:"ban"}` on kick/ban/leave -> `200 {ok, released}`. Guests (negative ids) can't be admitted.
3. The host sends `{"t":"session","scope":"lan:<sid>","economy":"sandbox","character":"copy","lanDirect":true}` once
   its own Online has started. `lanDirect` asks the joiner to keep peer traffic on the LAN (no relay for LAN peers).
4. LAN sandbox profile: one per player for all LAN play (`lan`), copied from the official character on first use.
5. Without internet a LAN server still gives lobby, chat and presence (identity certs), but no gameplay: the app says
   so. Fully offline LAN gameplay would need a local stand-in for the account server's game services; not in 2.0.
6. A LAN server run by the Node package (`lanMode`) sends no `session` message: it has no game ticket, so it can't
   own a `lan:<sid>` scope. Steps 1-3 are the Open to LAN host app's. Its `welcome` says so with `server.gameplay:
   false` (§1.1), as does a public server with `gameplay.enabled: false`; apps then show "This server has chat only.
   There's no game to join here." rather than waiting for the host to play.

### 7.3 What players and hosts can rely on

- Play in a scope never changes the player's official character: progress made on a server stays on that server.
- Players are only matched with players in the same scope.
- `character: copy` starts a server's profile as a copy of the player's official character; `fresh` starts a new one.
- A community server's owner can wipe its profiles: `POST /cso/servers/wipe {}` (bearer) -> `200 {ok, profiles}`.
  A player still on the server gets a new profile on their next request.
