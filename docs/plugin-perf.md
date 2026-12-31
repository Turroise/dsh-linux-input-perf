# Optional client plugin / DOM performance patch (v0.0.3)

This document describes the optional client-side DOM performance patch added in
package **0.0.3**. It is independent of the core host/client slash and `@` input
patch (which still supports DSH `0.4.0-rc.1` and `0.4.0-rc.2`). The optional patch
targets **DSH `0.4.0-rc.2` web profiles only** and applies to two profile plugins
(`dsh-status-rotator` and `dsh-better-sidebar`) plus the DSH layout client bundle
(`dsh-client-ui-layout`). It is not bundled into the `scripts/integration/payload`
manifest and does not change the core patch state.

## Symptoms

On a DSH `0.4.0-rc.2` web profile with large sessions and the two profile plugins
installed, typing a single `/` (or opening the slash/completion menu) could stall the
browser main thread for roughly 0.7–1.0 s on the first open. The input menu itself was
upstream React code; the work was dominated by three other client-side hotspots that
ran during the same interaction.

## Root causes and patches

| # | Hotspot | Root cause | Patch |
| --- | --- | --- | --- |
| 1 | `dsh-status-rotator` (`getBoundingClientRect` layout storm) | Its `MutationObserver` called visibility measurement (`getBoundingClientRect`) for every added node while scanning the DOM, so rendering a menu or list with many nodes triggered hundreds of forced layouts. | Check `node.matches('[role="status"][aria-live="polite"]')` first and only measure nodes that can actually be a status notice. `getBoundingClientRect` calls dropped from **218** to **43–63**. |
| 2 | `dsh-better-sidebar` (`elementsFromPoint` hit-test every 500 ms) | `DockFallback` periodically measured the header/entry area with `elementsFromPoint` every 500 ms, competing with typing and menu rendering. | Skip the hit-test while a composer input is focused (`[data-composer-input]`) or the trigger menu is open (`[data-trigger-menu]`). `elementsFromPoint` during typing / menu open dropped to **0**. |
| 3 | DSH layout `ThemePresenter.refreshThemeColor` | A head `<style>` `MutationObserver` called `refreshThemeColor()` on every style mutation; `dsh-claude-style` rewrites about **710 KB** of CSS, making repeated `getComputedStyle` + theme-color updates a top hotspot. | Coalesce refreshes with `scheduleThemeColorRefresh()` using a 200 ms `setTimeout` debounce, and clear the timer in `dispose()`. `refreshThemeColor` is no longer a top hotspot. |

The exact replacement anchors and SHA-256 pins live in
[scripts/plugins/manifest.json](../scripts/plugins/manifest.json). The manifest
contains only minimal source anchors (`old` / `new` substrings) and never stores or
redistributes full third-party plugin bundles.

## Measurements

Measured in the live DSH `0.4.0-rc.2` web profile (Chromium DevTools performance
profile) before and after the three patches:

| Metric | Before | After |
| --- | --- | --- |
| `getBoundingClientRect` calls during one menu interaction | 218 | 43–63 |
| `elementsFromPoint` calls while typing / menu open | Continuous (500 ms periodic) | 0 |
| `refreshThemeColor` ranking | Top hotspot (driven by `<style>` mutations) | Not a top hotspot |
| Warm / first-open interaction | Initial open ~0.7–1.0 s | Warm first-open ~0.2 s; repeated opens ~0.14–0.23 s |

These are single-machine engineering measurements, not a CI gate or a universal
guarantee. Absolute timings depend on session size, plugin set, machine, and browser.

## Target files and hashes

| Target | Scope | Relative path | Pristine SHA-256 | Patched SHA-256 |
| --- | --- | --- | --- | --- |
| `dsh-status-rotator` | profile | `node_modules/dsh-status-rotator/lib/client.js` | `9ebe19539627a2fa1e7c92db43547fb40032a65bc5698b25c9786e0a543825d7` | `8c43f7f4d355963868d2873f518336590b5545c2f1d4b9e27f424f90fccb7f72` |
| `dsh-better-sidebar` | profile | `node_modules/dsh-better-sidebar/lib/client.js` | `f67ac0e2c9132a4a3b3ccfb6e1287ba7e907f51c3ca0f922283d290c890de88f` | `883ece69ce521f50245829734d987735336ef2549073b1a8e2012eaea41edfaa` |
| `dsh-client-ui-layout` | root | `node_modules/@deepseek-ai/dsh-client-ui-layout/lib/client.js` | `03a7a568907c69d84220ce81790186abed1b621568b39fccb2715e6fd8c214ed` | `1ac27ce5eb046b26064c271bfa37440bb0801734f985b5b1df95f391210e78df` |

`scope: root` resolves under the DSH root (`$DSH_ROOT` or the default install
root); `scope: profile` resolves under the web profile directory (`$DSH_PROFILE_DIR`
or `$HOME/.dsh/profiles/web`).

## Commands

```bash
# Read-only status (exit 0 if all pristine or all patched; exit 1 otherwise)
node scripts/plugins/apply_plugin_perf_patch.mjs check

# Apply (creates backups, verifies hashes; idempotent)
bash scripts/plugins/apply.sh

# Verify all three targets are patched (exit 0 only if patched)
bash scripts/plugins/verify.sh

# Roll back to pristine using the latest backup (or pass --backup-dir)
bash scripts/plugins/rollback.sh
node scripts/plugins/apply_plugin_perf_patch.mjs rollback --backup-dir /path/to/backup
```

Defaults:

- `--root DIR`: `$DSH_ROOT` or `$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`
- `--profile DIR`: `$DSH_PROFILE_DIR` or `$HOME/.dsh/profiles/web`
- `--backup-dir DIR`: default
  `<profile>/.plugin-perf-patch/backups/<UTC timestamp>`
- `--manifest FILE`: `scripts/plugins/manifest.json` beside the script
- `--json`: machine-readable result; `-h` / `--help`: usage

Exit codes: `0` success or already in the requested state; `1` check/verify failure
or a write failure; `2` refused precondition with zero writes (wrong DSH version,
mixed/missing/unknown state on apply, non-empty backup directory, tampered or missing
backup, or invalid manifest).

After apply or rollback, **refresh the browser page** to load the changed client
bundles. No server restart, profile config edit, credential access, or network call is
involved.

## Safety and rollback

- The DSH root `package.json` version must be `0.4.0-rc.2`; otherwise the script exits 2
  with zero writes.
- `apply` requires all three targets to be pristine and verifies every anchor occurs
  exactly once and every result SHA-256 equals `patchedSha` in memory before writing.
  It backs up all originals plus `backup-manifest.json`, writes each file atomically
  (temp file in the same directory + rename), and verifies the post-write hashes. Any
  failure restores all originals and exits 1.
- A second `apply` on fully patched targets returns `already-applied` (exit 0).
- `rollback` verifies every backup file against `pristineSha` first, refuses unknown
  current states with exit 2 and zero writes, restores all targets atomically, and
  verifies the pristine hashes. Repeated rollback returns `already-pristine` (exit 0).
- An existing non-empty `--backup-dir` is refused, so backups are never overwritten.

## Limits and caveats

- **Refresh required**: the patch only changes on-disk client bundles; the already
  loaded page keeps its old code until refreshed.
- **Residual latency is not eliminated**: roughly 0.12–0.2 s of warm interaction time
  remains from upstream React menu fitting / `querySelectorAll` work and
  `dsh-claude-style` style rewrites. The three patches remove the largest avoidable
  layout/hit-test/theme-refresh costs, not all input latency.
- **Upstream trigger semantics unchanged**: typing quotes or backticks still opens the
  slash menu when upstream trigger logic decides to; this patch does not alter menu
  triggering, commands, or skills.
- **Updates overwrite patches**: reinstalling/updating `dsh-status-rotator` or
  `dsh-better-sidebar` replaces the patched profile copy, and upgrading DSH replaces
  the layout bundle. Re-run `check` afterwards; if the targets are pristine, re-apply,
  and if the hashes changed, the anchors need a deliberate re-port.
- **Version pin**: only DSH `0.4.0-rc.2` is supported for this optional patch. The core
  host/client patch remains supported on `0.4.0-rc.1` and `0.4.0-rc.2`.
- **No redistribution**: the manifest stores minimal anchors only; no third-party
  plugin packages are included in this repository.

## Tests

```bash
node scripts/plugins/test_plugin_perf_patch.mjs
# Optional: also check the shipped manifest against real backup .orig files
node scripts/plugins/test_plugin_perf_patch.mjs --source-dir <backup directory>
```

The self-contained test builds temporary fake root/profile fixtures with synthetic
targets, exercises all commands and guards, and (when a backup source is supplied)
replays the shipped replacements over the real pristine backups to confirm each
`patchedSha` byte-exact.
