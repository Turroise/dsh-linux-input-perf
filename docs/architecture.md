# Architecture

This repository (package version 0.0.2) is a versioned patch set for
`@deepseek-ai/dsh@0.4.0-rc.1` and `@deepseek-ai/dsh@0.4.0-rc.2`. It has
two runtime layers and one integration controller.

## 1. Host layer (`scripts/host/`)

- `patched-lib-index.js` is the patched drop-in replacement for the installed
  `node_modules/@deepseek-ai/dsh-file-reference-local/lib/index.js`.
- `pristine-lib-index.js` is the upstream reference copy (`SHA-256`
  `11e2560e...2dc0`); the patched file hashes to `6382df23...775f`.
  The v0.0.1 patched hash (`02198e6f...a5d5`) is recognized only as
  `legacy_patched` for in-place upgrades and rollback.
- `host-lib-index.diff` is the reviewable unified diff.
- `config-file-reference-local.patch.yml` is the profile patch fragment inserted
  into `~/.dsh/profiles/web/cordis.patch.yml` under the managed markers
  `# >>> file-reference-local-perf (dsh-slash-at-perf) >>>` / `<<<`; it sets
  `gitAware: true` by default.
- `apply_host_patch.mjs` performs the full-file replacement and the managed profile
  block, with `check`, `apply`, and `revert`. It verifies the pristine/patched SHA
  before writing, backs up `lib-index.js` and `cordis.patch.yml` to the backup
  directory, checks installed DSH/target package versions when metadata is present,
  recognizes the v0.0.1 patched host hash as `legacy_patched`, and is idempotent.

Key host behaviors:

- Home workspace (`cwd === os.homedir()`): shallow traversal (top level plus one
  non-hidden level), capped at 2,000 entries and 100 ms.
- Default index: `maxEntries: 8000`, scan budget 300 ms.
- Index TTL: 30 s, lazy; a stale query returns the old index immediately and starts
  one shared background refresh. Concurrent callers share a scan; `invalidate()` is
  a no-op while the index is fresh, so tool/result churn does not trigger rescans.
- Per-workspace `searchPool`; profile config sets `maxResults: 20` and 24 excluded
  directories (for example `node_modules`, `.cache`, `.conda`, `.npm`,
  `.vscode-server`, `.rustup`, `.local`, container toolchain directories). `.dsh` is
  deliberately **not** excluded so explicit `@.dsh/` navigation keeps working.
- Shallow mode never descends hidden top-level directories; explicit directory
  queries (queries containing `/`) bypass the index and still list them.
- Optional Git-aware index (`.git` as an auxiliary optimization only): for local
  execution hosts on non-home workspaces with `gitAware` not `false` (default
  `true`), `WorkspaceFileSearch` runs `git -C <cwd> ls-files -z --cached --others
  --exclude-standard` with an argument vector (no shell), a timeout reusing the
  300 ms scan budget, an output cap, and abort-signal cancellation. It keeps
  tracked and untracked non-ignored files, derives ancestor directory entries
  (`kind: 'directory'`, no trailing slash) and file entries (`kind: 'file'`),
  applies `excludedDirectories` to any path segment and caps by `maxEntries` with
  deterministic sorting. Any missing git, non-repository, failure, timeout, or
  oversized output returns `null` and falls back to the existing BFS walk; an
  empty Git repository returns an empty index without fallback. Home workspaces
  and remote execution hosts always stay on BFS. Diagnostics are opt-in via
  `DSH_FILE_REFERENCE_DIAGNOSTIC=1`.

## 2. Client layer (`scripts/client/`)

`client_input_patch.py` edits two installed client bundles with exact string anchors
and appends a marker comment (`dsh-client-patch:client-input-debounce-cache-v1`):

- `@deepseek-ai/dsh-client-input-trigger/lib/client.js` — adds optional
  `debounceMs` and `cachedCandidates` support to sources. A cached result is emitted
  synchronously as `source-settled`, then the live fetch still runs. Non-empty
  queries are delayed by the source debounce; the empty query is leading-edge. Abort
  clears pending timers and cancels in-flight requests.
- `@deepseek-ai/dsh-client-ui-reference/lib/client.js` — `@` source sets
  `debounceMs: 120` and keeps a per-session cache keyed by the exact request
  (`query`, `quoted`, `drilled`, `position`). It does **not** add a `warm`/prefetch
  hook, so `fileReferences/list` is still only requested while the `@` menu is
  active.

The patch is guarded by DSH versions `0.4.0-rc.1` / `0.4.0-rc.2`, target package
versions, and upstream bundle SHA-256 hashes. `--check` is read-only, `--apply` backs up and writes
atomically, `--rollback` restores from the backup after verifying hashes. Source maps
are not regenerated; the upstream `.map` files remain but do not exactly match the
patched bundle offsets.

## 3. Integration layer (`scripts/integration/`)

- `payload/` holds the six pinned files (host pristine/patched lib, diff, config,
  `apply_host_patch.mjs`, `client_input_patch.py`) and `manifest.json` with their
  SHA-256 hashes plus `packageVersion: 0.0.2`, `dshVersion: 0.4.0-rc.1`
  (compatibility baseline field), and `supportedDshVersions:
  ["0.4.0-rc.1", "0.4.0-rc.2"]`. Rebuild it with
  `node scripts/integration/build_payload.mjs` after changing any payload file.
- `apply.mjs` is the single controller behind `scripts/apply.sh`, `verify.sh`, and
  `rollback.sh`. Modes: `check`, `apply`, `verify`, `rollback`, `hook`. It
  validates the DSH version, payload manifest, and target hashes before writing;
  refuses on mismatch with exit code 2 and zero writes; stores a state pointer at
  `<profile-dir>/.slash-at-perf-state/<hash-of-root+profile>.json`; and rolls back
  client first (stop on failure) and then host. Existing v0.0.1 managed blocks,
  state pointers, and patched files are upgraded safely with backups; a legacy host
  status is reported as `legacy_patched`, and the prior client backup pointer is
  preserved when only the host needs upgrading.
- `deploy.mjs` optionally installs the payload and controller under
  `~/.dsh/plugin-patcher/patches/dsh-slash-at-perf/` and maintains a managed block
  in `post-upgrade.sh` so the patch is replayed after DSH upgrades. The hook runs
  `apply.mjs hook`, which skips rather than patches if version or hashes do not match.
  Upgrades back up the old `post-upgrade.sh` and payload directory and keep `.state`;
  `--rollback <backup-root>` restores that pre-upgrade state.

## 4. Activation and rollback

- Client bundles take effect on a browser refresh or new page; no server restart is
  required.
- The host module and profile fragment are loaded when `dsh web` starts, so the
  user must restart the hosting process at a convenient time. Nothing in this
  repository restarts processes automatically.
- `bash scripts/rollback.sh` restores the previous bytes and removes the managed
  profile block. Backups are kept, not deleted. See [troubleshooting.md](troubleshooting.md).
