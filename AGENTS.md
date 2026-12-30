# Agent Instructions — `dungeon-jam-mock-server`

Standalone mock Discord REST, Gateway, and Voice (TLS WSS + UDP) server with a control API (`/__control/*`) and dev dashboard (`/ui`), used by **Dungeon Jam** for local development, E2E tests, and CI.

## Useful Commands

```bash
npm install     # Install dependencies
npm run build   # Compile TypeScript to dist/ and copy src/ui/index.html
npm run dev     # Build and start locally on ports 4000 (HTTP/GW/UI), 4443 (Voice WSS), 50000 (UDP)
npm test        # Run Vitest integration tests (real discord.js + @discordjs/voice)
```

## Architecture Quick Map

* `src/rest.ts` — `/api/v10/*` REST router + fault-injection middleware
* `src/gateway.ts` — Main Gateway WebSocket (`/gateway`), session expiry (60s), disconnect/kick/move controls
* `src/voice-gateway.ts` — TLS Voice v8 WSS (`aead_aes256_gcm_rtpsize`, `dave_protocol_version: 0`)
* `src/voice-udp.ts` — UDP IP discovery + AES-256-GCM decryptor + UDP fault controls
* `src/audio-analyzer.ts` — Packet/byte rates, sequence gaps, optional Opus → PCM RMS decoding
* `src/certs.ts` — Pure-JS self-signed CA + `localhost`/`127.0.0.1` leaf cert generator
* `src/control.ts` — `/__control/*` HTTP API + SSE stream (`/events`) + `/ca.pem`
* `src/ui/index.html` — Single-file offline dev dashboard served at `/ui`
* `src/index.ts` / `src/cli.ts` — Programmatic `startMockDiscord()` API and `mock-discord` CLI

## Mandatory Release Reminder for Agents

Because this repository is consumed as a separate repo by **`dungeon-jam`**, **whenever you finish making changes here**:

1. **Follow [`.agents/skills/release-mock-server/SKILL.md`](./.agents/skills/release-mock-server/SKILL.md).**
2. **Always remind the user** to:
   * Review, commit, and **push** changes to `origin main`.
   * **Create and push a version tag** (e.g. `v0.1.0`) if `dungeon-jam` needs to consume the update.
   * **Bump the pinned reference in `dungeon-jam`** (`package.json` once consumed as a dependency, or note that sibling clones must pull & run `npm run build`).
   * Push/tag this repo **before** pushing `dungeon-jam` changes that depend on it.
3. Never run `git push` or push tags automatically unless the user explicitly asks you to.

## Packaging Note

`dist/` is gitignored. If `dungeon-jam` installs this repo via a `github:` URL rather than a published package/tarball, remember that `npm` does **not** install `devDependencies` of git dependencies when running `prepare` — so either publish prebuilt `dist/` via a GitHub Package / Release tarball (recommended) or commit built artifacts on release tags.
