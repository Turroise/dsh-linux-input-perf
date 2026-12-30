# Integration controller

`apply.mjs` is the single entry point behind `scripts/apply.sh`, `scripts/verify.sh`, and
`scripts/rollback.sh`. It targets `@deepseek-ai/dsh@0.4.0-rc.1` only.

## Files

- `apply.mjs` — `check`, `apply`, `verify`, `rollback`, and `hook` modes.
- `payload/` — the six pinned payload files and `manifest.json` (SHA-256 per file).
- `build_payload.mjs` — rebuilds `payload/` and `manifest.json` from `scripts/host/`
  and `scripts/client/`; fails on host pristine/patched SHA drift.
- `deploy.mjs` — optional plugin-patcher deployment: copies the payload and
  `apply.mjs` to `~/.dsh/plugin-patcher/patches/dsh-slash-at-perf/` and maintains
  a managed block in `post-upgrade.sh` so the patch replays after upgrades.

## Entry points

```bash
bash scripts/apply.sh      # idempotent apply
bash scripts/verify.sh     # read-only verification (accepts only the patched state)
bash scripts/rollback.sh   # restore previous state (client first, then host)
node scripts/integration/apply.mjs check   # read-only: pristine/patched/mixed/invalid
node scripts/integration/deploy.mjs --check
node scripts/integration/deploy.mjs
```

Common options: `--root <dsh-root>`, `--profile <cordis.patch.yml>`,
`--backup-dir <dir>`, `--json`. Defaults:
`$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh` and
`$HOME/.dsh/profiles/web/cordis.patch.yml` (also overridable via `DSH_ROOT` and
`DSH_PROFILE_PATCH`).

## Apply and post-upgrade replay

- Manual: `bash scripts/apply.sh --backup-dir <new-dir>`. If already patched, it
  reports `already-applied` (exit 0) and changes nothing.
- After an upgrade: `post-upgrade.sh` calls the deployed `apply.mjs hook`. On a
  version or hash mismatch the hook prints `SKIP`/the reason and does not patch
  blindly; it does not block other patcher steps. `MODE=check` only checks.
- State pointer: `<profile-dir>/.slash-at-perf-state/<hash-of-root-and-profile>.json`
  records the most recent successful `backupDir`. Local and deployed copies share it.

## Rollback

- `bash scripts/rollback.sh`, optionally with `--backup-dir <dir>`.
- Order is fixed: client first (stop on failure, host untouched), then host revert
  (which also removes the profile managed block).
- A successful rollback reports `rolled-back`; the three target SHA-256 values return
  to the upstream hashes (host `11e2560e…`, input-trigger `1619811e…`, ui-reference
  `2555309c…`), and the profile has no `file-reference-local-perf` block.
- Backups are retained. Each apply backup directory contains
  `integration-manifest.json` and `client/`; host and profile backups are stored in
  the same directory.

## Activation (no automatic restart)

- The two client bundles take effect on a browser refresh or new page; no service
  restart is needed.
- The host module and profile fragment are loaded when `dsh web` starts. The user
  must restart the hosting process at a convenient time for the host change to take
  effect; rollback behaves the same way. This project never restarts processes.
- On 0.4.0-rc.1 the client patch is compatible with an unpatched host (it uses the
  existing RPC protocol); the host patch takes effect independently.

## Notes

- Do not patch a non-`0.4.0-rc.1` install; the controller refuses it. After an
  upgrade, re-port the patch and regenerate the payload manifest and hash pins.
- Do not hand-edit the managed block in `post-upgrade.sh`; `deploy.mjs` maintains it
  and is idempotent.
- `verify` accepts only the patched state. After rollback, use
  `apply.mjs check` (a `verify` failure with exit 1 is expected).
- Browser end-to-end benchmarks against an isolated fresh profile were used during
  development; the E2E harness depended on private fixture setup and is not shipped.
  Use `scripts/client/bench_browser.mjs` for generic browser measurements.
