---
name: release-mock-server
description: >
  Release and sync workflow for dungeon-jam-mock-server. Use whenever changes
  are finished in this repository or before updating dungeon-jam to consume a
  new mock server version (commit, push, version tag, packaging reminder, and
  consumer update steps).
---

# Release & Sync Workflow (`dungeon-jam-mock-server`)

Use this checklist whenever you finish code, protocol, or UI changes in `dungeon-jam-mock-server` so consumers (especially `dungeon-jam`) never end up out of sync or referencing missing commits/tags.

## 1. Verify Locally

1. Check working tree: `git status` and `git diff --stat`.
2. Build and run all integration tests:
   ```bash
   npm run build
   npm test
   ```
3. Confirm both `test/faults.integration.spec.ts` and `test/protocol.integration.spec.ts` pass before preparing a release.

## 2. Version & Tag Check

Decide whether the changes warrant a new version tag:
* **Patch (`0.1.x`)**: bug fixes, UI tweaks, test updates, non-breaking docs.
* **Minor (`0.x.0`)**: new control API endpoints, new fault modes, new fixture capabilities.
* **Major (`x.0.0`)**: breaking changes to `startMockDiscord()`, CLI flags, or `/__control/*` API contract.

## 3. Always Remind the User to Complete These Steps

Unless the user explicitly asked you to push and tag, **do not run `git push` yourself**. Instead, clearly surface this exact checklist with the next version filled in:

1. **Bump version in `package.json`** (if releasing):
   ```powershell
   npm version patch --no-git-tag-version   # or minor / major
   ```
2. **Commit & push `main` first** (before pushing dependent `dungeon-jam` changes):
   ```powershell
   git add .
   git commit -m "feat: <short summary>"
   git push origin main
   ```
3. **Create and push the annotated release tag:**
   ```powershell
   git tag -a v<X.Y.Z> -m "Release v<X.Y.Z>"
   git push origin v<X.Y.Z>
   ```
4. **Update `dungeon-jam` (consumer repo):**
   * **If using a sibling clone:** on every machine, pull `dungeon-jam-mock-server` at `v<X.Y.Z>` and run `npm install && npm run build`.
   * **If using a pinned `devDependency`:** bump `dungeon-jam-mock-server` to `v<X.Y.Z>`, run `npm install`, then verify with:
     ```powershell
     npm run test:e2e -- --tags "@discord-mock"
     ```

## 4. Packaging Reminder

`dist/` is ignored in `.gitignore`. When installing via a raw `github:<owner>/dungeon-jam-mock-server#v<X.Y.Z>` URL, `npm` does not install `devDependencies` for `prepare` scripts (so `tsc` won't be available unless prebuilt artifacts are distributed via GitHub Packages, a Release tarball, or a release branch/tag that includes `dist/`). Flag this whenever wiring `dungeon-jam/package.json` or CI for the first time.
