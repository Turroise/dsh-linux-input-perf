# Changelog

All notable changes to this project are documented here. This project aims to
follow [Semantic Versioning](https://semver.org/).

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
