# Changelog

All notable changes to this project are documented here. This project aims to
follow [Semantic Versioning](https://semver.org/).

## 0.0.2 — 2026-12-30

Adds the optional Git-aware host index and extends support to DeepSeek Harness
`0.4.0-rc.2`, whose target files are byte-identical to `0.4.0-rc.1`.

### Added

- Optional `gitAware` file-reference config (boolean, default `true`) in
  `LocalFileReferenceService.Config`, validation, and
  `config-file-reference-local.patch.yml`. For local execution hosts on
  non-home workspaces, the host index can enumerate files with
  `git -C <cwd> ls-files -z --cached --others --exclude-standard` using an
  argument vector (no shell), a ~300 ms scan-budget timeout, an output cap,
  and abort-signal cancellation. Derived ancestor directories, `excludedDirectories`,
  `maxEntries`, and deterministic sorting match the workspace index shape.
  Missing git, non-repositories, failures, timeouts, oversized output, and
  `gitAware: false` fall back to the existing BFS walk; an empty Git repository
  returns an empty index without fallback. Home workspaces remain shallow BFS
  and remote execution hosts remain BFS; Git diagnostics are opt-in via
  `DSH_FILE_REFERENCE_DIAGNOSTIC=1`.
- Host unit tests for tracked/untracked/ignored files, repository-subdirectory
  paths, derived directories, exclusions, `maxEntries`, empty repositories,
  fallback paths (non-repo, missing git, runner failure, timeout, oversized
  output, `gitAware: false`, home workspaces), and abort cancellation (20 host
  tests total: the original 11 plus 9 Git-aware tests).
- Isolated fake-root integration test (`scripts/integration/test_fake_root.mjs`)
  covering `0.4.0-rc.1` and `0.4.0-rc.2` check/apply/verify/already-applied/
  rollback, legacy v0.0.1 profile/host/state upgrades, version and hash guards
  with zero writes, and deploy upgrade/rollback.
- `deploy.mjs --rollback <backup-root>` restores a pre-upgrade
  `post-upgrade.sh` and deployed payload byte-exact, including `.state`.

### Changed

- Package version, README (Chinese first, complete English section), docs,
  script comments, and payload manifest now record `0.0.2`. The payload
  manifest keeps `dshVersion` and adds `packageVersion` and
  `supportedDshVersions: ["0.4.0-rc.1", "0.4.0-rc.2"]`.
- Version guards in the host patch, client patch, client verifier, integration
  controller, and payload builder accept `0.4.0-rc.1` and `0.4.0-rc.2`; other
  versions remain refused.
- v0.0.1 compatibility: the previous patched host hash is reported as
  `legacy_patched` and upgraded in place with a backup; re-applying upgrades
  an old managed profile block; a prior client backup pointer is retained
  across host-only upgrades; deploy upgrades back up the old hook/payload and
  preserve `.state`.

## 0.0.1 — 2026-12-30

Initial public snapshot for DeepSeek Harness `0.4.0-rc.1`.

### Added

- Host-side patch for the `file-reference-local` service: shallow index for
  the home directory, 8,000-entry cap, 300 ms scan budget, 30 s TTL with lazy
  stale-while-refresh, concurrent scan deduplication, no-op invalidation, and
  the accompanying 24-entry excluded-directory config fragment.
- Client-side patch for `dsh-client-input-trigger` and
  `dsh-client-ui-reference`: per-source debounce (120 ms trailing for
  non-empty `@` queries, immediate leading fetch for the empty query) and a
  per-session exact-request candidate cache. No prefetch or warm hook is added.
- Integration controller (`apply.mjs`) with `check`, `apply`, `verify`,
  `rollback`, and `hook` modes; DSH version, payload manifest, and file SHA-256
  guards; byte-exact backups; and a rollback state pointer.
- Optional `deploy.mjs` installer for a plugin-patcher `post-upgrade.sh` hook.
- Host unit tests, temp-copy replay test, client verifier, host/client
  benchmark scripts, and documentation.
