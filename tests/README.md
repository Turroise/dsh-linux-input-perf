# Tests and verification

Matrix for patch package 0.0.3 (DSH `0.4.0-rc.1` / `0.4.0-rc.2` for the core host/client patch; `0.4.0-rc.2` only for the optional plugin/layout patch).

All tests run against temporary copies or explicitly supplied targets. None of the
scripts in this repository starts, stops, or restarts `dsh web`, and the tests never
write to the real installation unless you explicitly point `--root`/`--lib` at it.

## Prerequisites

- Node.js with built-in `node:test` and `--check` support.
- Python 3 for `client_input_patch.py`.
- An installed `@deepseek-ai/dsh@0.4.0-rc.1` or `0.4.0-rc.2` (or an isolated copy) for tests
  that import DSH packages or patch a root.
- `js-yaml` resolvable for host tests. In a temporary clone, symlink the installed
  `node_modules` into `scripts/host/` (gitignored):

  ```bash
  ln -s "$DSH_ROOT/node_modules" scripts/host/node_modules
  ```

  where `DSH_ROOT` defaults to
  `$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`.

## Host unit tests

20 `node:test` cases: the original 11 covering shallow traversal, entry/time caps,
symlinks and permission errors, home routing, TTL/stale-while-refresh behavior,
concurrent scan dedupe, defaults, and config parsing, plus 9 Git-aware cases
covering tracked/untracked/ignored files, repository-subdirectory relative paths,
derived directories, exclusions, `maxEntries`, empty repositories, fallback paths
(non-repo, missing git, runner failure, timeout, oversized output, `gitAware: false`),
abort cancellation, and home workspaces never invoking Git:

```bash
node --test scripts/host/test_host_patch.mjs
```

## Host replay test (temporary copies)

Copies a pristine `lib/index.js` and a profile patch to a temp directory, then runs
check → apply (backups) → idempotent apply → revert byte-exact → tamper refusal:

```bash
node scripts/host/test_replay.mjs \
  --lib scripts/host/pristine-lib-index.js \
  --profile <cordis.patch.yml without managed block> \
  --out /tmp/host-replay.json
```

With no arguments it uses
`$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-file-reference-local/lib/index.js`
and `$HOME/.dsh/profiles/web/cordis.patch.yml`; if the default profile is absent an
empty profile is used.

## Client patch verification (temporary copy)

```bash
python3 scripts/client/client_input_patch.py --root <temp-dsh-root> --check
node scripts/client/verify_client_patch.mjs --root <temp-dsh-root> --expect pristine
python3 scripts/client/client_input_patch.py --root <temp-dsh-root> --apply --backup-dir <temp-backup>
node scripts/client/verify_client_patch.mjs --root <temp-dsh-root> --expect patched
python3 scripts/client/client_input_patch.py --root <temp-dsh-root> --rollback --backup-dir <temp-backup>
node scripts/client/verify_client_patch.mjs --root <temp-dsh-root> --expect pristine
```

`verify_client_patch.mjs` checks the DSH version, target status, marker count,
`node --check` syntax, debounce/cache markers, and that no `warm`/prefetch hook was
added to `ui-reference`.

## Integration apply / verify / rollback (temporary copy)

Point both `--root` and `--profile` at temporary copies and pass a fresh
`--backup-dir`:

```bash
node scripts/integration/apply.mjs check   --root <temp-dsh-root> --profile <temp-profile>
node scripts/integration/apply.mjs apply   --root <temp-dsh-root> --profile <temp-profile> --backup-dir <temp-backup>
node scripts/integration/apply.mjs verify  --root <temp-dsh-root> --profile <temp-profile>
node scripts/integration/apply.mjs apply   --root <temp-dsh-root> --profile <temp-profile> --backup-dir <temp-backup>
node scripts/integration/apply.mjs rollback --root <temp-dsh-root> --profile <temp-profile>
node scripts/integration/apply.mjs check   --root <temp-dsh-root> --profile <temp-profile>
```

Expected states: `pristine` → `applied` → `verified` → `already-applied` →
`rolled-back` → `pristine`. The profile fragment is written inside
`file-reference-local-perf (dsh-slash-at-perf)` markers.

## Integration fake-root test (rc.1 + rc.2)

Builds isolated temporary fake installs and profiles from pristine files read from
`--source-root` (read-only, never modified), then exercises check/apply/verify/
already-applied/rollback for both `0.4.0-rc.1` and `0.4.0-rc.2`, legacy v0.0.1
managed profile/host/state upgrades, version guards (unknown versions), target and
payload hash tamper with zero writes, and plugin-patcher deploy upgrade/idempotence/
rollback:

```bash
node scripts/integration/test_fake_root.mjs --source-root <read-only pristine DSH root>
```

## Optional plugin/DOM performance patch test (temporary fixtures)

`scripts/plugins/test_plugin_perf_patch.mjs` builds a temporary fake DSH root
and profile with synthetic target files derived from the shipped manifest
replacements. It covers pristine check, verify failure, apply, idempotent
apply, backup creation/content, byte-exact rollback, idempotent rollback,
mixed-state/unknown-hash/wrong-DSH-version/tampered-backup refusals with zero
writes, and `--json` output. Targets DSH `0.4.0-rc.2` only.

```bash
node scripts/plugins/test_plugin_perf_patch.mjs
```

To also verify the shipped manifest against real pristine backup files
(read-only), pass a backup directory or set `PLUGIN_PERF_BACKUP_DIR`; otherwise
that part prints a skip note:

```bash
node scripts/plugins/test_plugin_perf_patch.mjs --source-dir <backup directory>
```

## Plugin patch controller (temporary fixtures)

Point `--root` and `--profile` at temporary copies and pass a fresh
`--backup-dir` (the same sequence is exercised by the self-contained test):

```bash
node scripts/plugins/apply_plugin_perf_patch.mjs check  --root <temp-dsh-root> --profile <temp-profile>
node scripts/plugins/apply_plugin_perf_patch.mjs apply  --root <temp-dsh-root> --profile <temp-profile> --backup-dir <temp-backup>
node scripts/plugins/apply_plugin_perf_patch.mjs verify --root <temp-dsh-root> --profile <temp-profile>
node scripts/plugins/apply_plugin_perf_patch.mjs rollback --root <temp-dsh-root> --profile <temp-profile> --backup-dir <temp-backup>
```

## Syntax checks

```bash
node --check scripts/host/apply_host_patch.mjs
node --check scripts/host/patched-lib-index.js
node --check scripts/host/test_host_patch.mjs
node --check scripts/host/test_replay.mjs
node --check scripts/host/bench_host_patch.mjs
node --check scripts/client/verify_client_patch.mjs
node --check scripts/client/bench_browser.mjs
node --check scripts/integration/apply.mjs
node --check scripts/integration/build_payload.mjs
node --check scripts/integration/deploy.mjs
node --check scripts/integration/test_fake_root.mjs
node --check scripts/plugins/apply_plugin_perf_patch.mjs
node --check scripts/plugins/test_plugin_perf_patch.mjs
python3 -m py_compile scripts/client/client_input_patch.py
bash -n scripts/apply.sh scripts/verify.sh scripts/rollback.sh scripts/host/run_checks.sh
bash -n scripts/plugins/apply.sh scripts/plugins/verify.sh scripts/plugins/rollback.sh
```

## Optional benchmarks

The host benchmark needs the installed DSH modules resolvable (see above) and a real
`$HOME`; run it from `scripts/host/`:

```bash
node bench_host_patch.mjs --out /tmp/host-bench.json
```

The browser benchmark needs an isolated DSH root and a Chromium binary (`CHROME_PATH`):

```bash
node scripts/client/bench_browser.mjs --dsh-root <isolated-root> --label <label> \
  --workspace <workspace-dir> --out /tmp/browser-bench.json
```

These are engineering benchmarks, not a CI gate. `scripts/host/run_checks.sh` runs
the host tests, replay, benchmark, and `node --check` and writes logs under
`evidence/host/` (gitignored).
