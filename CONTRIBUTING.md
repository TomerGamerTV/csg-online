# Contributing

- **No dependencies.** The server uses Node's built-in modules only (Node 22 or newer). Don't add npm packages,
  also not for tests.
- **Tests.** Run `npm test` before you send a change, and add tests for what you change. All tests must pass on
  Node 22 and 24.
- **Original code only.** Never paste or translate code from FiveM / Cfx.re, RAGE:MP, the game, or any other
  project whose license doesn't allow it. The compatibility layers are written from public documentation of how those
  APIs behave, not from their source.
- **No game files.** Don't add game assets, extracted game data or anything from the game's engine.
- **Protocol changes** go into `spec/PROTOCOL.md` (and `spec/vectors.json` when they touch tokens or hashes) in the
  same change, and must keep v1 clients working.
- Note user-visible changes in `CHANGELOG.md` under "Unreleased".

Security problems: see `SECURITY.md`, not the issue tracker.

By contributing you agree that your contribution is licensed under the MIT license (`LICENSE`).
