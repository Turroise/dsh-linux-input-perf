# Optional client DOM performance patch (v0.0.3)

This directory contains an optional, separate client-side performance patch for
DeepSeek Harness web profiles on **DSH 0.4.0-rc.2**. It is independent of the
core host/client slash/@ input patch (`scripts/host/`, `scripts/client/` and the
top-level `scripts/apply.sh` / `verify.sh` / `rollback.sh`). Applying it does
not change the core patch payload and requires no server restart; refresh the
browser page after apply or rollback.

## What it patches

The patch edits three already-installed client bundle files in place:

| Target id | Scope | Relative path | Purpose |
| --- | --- | --- | --- |
| `dsh-status-rotator` | profile | `node_modules/dsh-status-rotator/lib/client.js` | Avoid `getBoundingClientRect` for every added node; only measure nodes that can be a status notice. |
| `dsh-better-sidebar` | profile | `node_modules/dsh-better-sidebar/lib/client.js` | Skip the 500 ms `elementsFromPoint` hit-test while a composer input is focused or the trigger menu is open. |
| `dsh-client-ui-layout` | root | `node_modules/@deepseek-ai/dsh-client-ui-layout/lib/client.js` | Coalesce `refreshThemeColor` calls from `<style>` mutations (200 ms debounce, timer cleared on dispose). |

The manifest stores only minimal exact source anchors (`old` / `new`
substrings) and SHA-256 pins. It does not contain or redistribute third-party
plugin packages; the patch is applied to the user's own installed copies.

Target versions: **DSH 0.4.0-rc.2**. The script validates the DSH root
`package.json` version and refuses any other version with exit 2 and zero writes.

## Hashes

| Target | Pristine SHA-256 | Patched SHA-256 |
| --- | --- | --- |
| `dsh-status-rotator` | `9ebe19539627a2fa1e7c92db43547fb40032a65bc5698b25c9786e0a543825d7` | `8c43f7f4d355963868d2873f518336590b5545c2f1d4b9e27f424f90fccb7f72` |
| `dsh-better-sidebar` | `f67ac0e2c9132a4a3b3ccfb6e1287ba7e907f51c3ca0f922283d290c890de88f` | `883ece69ce521f50245829734d987735336ef2549073b1a8e2012eaea41edfaa` |
| `dsh-client-ui-layout` | `03a7a568907c69d84220ce81790186abed1b621568b39fccb2715e6fd8c214ed` | `1ac27ce5eb046b26064c271bfa37440bb0801734f985b5b1df95f391210e78df` |

## Commands

```bash
# Read-only status: exit 0 if all pristine or all patched, exit 1 otherwise
node scripts/plugins/apply_plugin_perf_patch.mjs check

# Apply (idempotent; exits 0 with already-applied when all targets are patched)
bash scripts/plugins/apply.sh
# Optional explicit backup directory
node scripts/plugins/apply_plugin_perf_patch.mjs apply --backup-dir /path/to/backup

# Verify (exit 0 only when all three targets are patched)
bash scripts/plugins/verify.sh

# Roll back (uses the latest backup under the default location if --backup-dir is omitted)
bash scripts/plugins/rollback.sh
# Or pick a specific backup
node scripts/plugins/apply_plugin_perf_patch.mjs rollback --backup-dir /path/to/backup
```

Options and defaults:

- `--root DIR`: DSH root, default `$DSH_ROOT` or
  `$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`.
- `--profile DIR`: web profile directory, default `$DSH_PROFILE_DIR` or
  `$HOME/.dsh/profiles/web`.
- `--backup-dir DIR`: backup directory for apply; for rollback, the backup
  to restore. The default backup location is
  `<profile>/.plugin-perf-patch/backups/<UTC timestamp>`.
- `--manifest FILE`: manifest path, default `manifest.json` beside
  the script.
- `--json`: emit a JSON result object. `-h` / `--help`: usage.

Exit codes: `0` success / already in the requested state; `1` check or
verify failure, or a write failure; `2` refused precondition with zero writes
(wrong DSH version, mixed/missing/unknown state on apply, non-empty backup
directory, tampered or missing backup on rollback, invalid manifest).

## Safety and rollback

- **Version guard**: the DSH root `package.json` must report `0.4.0-rc.2`
  before any write; otherwise exit 2 with zero writes.
- **State guard**: apply requires all three targets to match their pristine
  SHA-256. Mixed, missing, or unknown states are refused with exit 2 and zero
  writes. A second apply is idempotent (`already-applied`).
- **Preflight**: every replacement anchor must occur exactly once in the
  in-memory content and the resulting SHA-256 must equal the manifest
  `patchedSha` for all targets before any file is written.
- **Backups**: apply saves each original file and a `backup-manifest.json`
  (patch id/version, targets, paths, hashes, backup file names, timestamp) under
  the backup directory. An existing non-empty backup directory is refused.
- **Atomic writes**: patched and restored files are written to a temporary file
  in the same directory and renamed into place. If any write or post-write hash
  check fails, all originals are restored and the script exits 1.
- **Rollback**: verifies every backup file against the manifest `pristineSha`
  first; if all current targets are already pristine it returns
  `already-pristine` (exit 0). Targets in an unknown state are refused with
  exit 2 and zero writes. Restoration is verified against the pristine SHA.
- **No restart, no network, no secrets**: the patch only edits the three local
  client bundles. Refresh the browser page to load the changed bundles. No
  credentials or configuration files are touched.
- **Overwrite caveat**: re-installing or updating `dsh-status-rotator` or
  `dsh-better-sidebar` overwrites the profile patch; upgrading DSH overwrites
  the layout patch. After either, run `check` and re-apply if the targets
  are back to pristine (or re-port the anchors if the hashes changed).

## Tests

```bash
node scripts/plugins/test_plugin_perf_patch.mjs
# Optional: also verify the shipped manifest against real backup .orig files
node scripts/plugins/test_plugin_perf_patch.mjs --source-dir <backup directory>
```

The self-contained test builds a temporary fake DSH root and profile with
synthetic target files and exercises pristine check, verify failure, apply,
idempotent apply, backups, rollback, idempotent rollback, mixed-state refusal,
unknown-hash refusal, wrong DSH version refusal, and tampered-backup refusal.
When a source directory is supplied it also checks that applying the manifest
replacements to the real backup files reproduces each `patchedSha` exactly.
