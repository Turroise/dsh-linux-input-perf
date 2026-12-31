# Security, safety, and sanitization

## Scope of changes

The patch modifies only local files:

- `<dsh-root>/node_modules/@deepseek-ai/dsh-file-reference-local/lib/index.js`
- `<dsh-root>/node_modules/@deepseek-ai/dsh-client-input-trigger/lib/client.js`
- `<dsh-root>/node_modules/@deepseek-ai/dsh-client-ui-reference/lib/client.js`
- the managed block in the chosen `cordis.patch.yml`
- optionally `~/.dsh/plugin-patcher/patches/dsh-slash-at-perf/` and a managed
  block in `post-upgrade.sh` via `deploy.mjs`

Nothing in the runtime patch opens network connections, collects telemetry, or
changes credentials. Benchmark scripts use a local loopback connection only.
The optional Git-aware index only runs a local read-only `git -C <cwd> ls-files -z
--cached --others --exclude-standard` for local non-home project workspaces, with
an argument vector (no shell), a timeout, an output cap, and abort-signal
cancellation; failures silently fall back to BFS. It never writes to the Git index,
never uses a shell, and diagnostics are emitted only when
`DSH_FILE_REFERENCE_DIAGNOSTIC=1`.

## Guard rails

- Version pins (package 0.0.3): DSH root and target packages must be `0.4.0-rc.1` or `0.4.0-rc.2` for the core host/client patch; the optional plugin/layout patch requires DSH `0.4.0-rc.2`.
- Hash pins: upstream file SHA-256 values are verified before any write; payload
  files are pinned in `manifest.json`; the integration controller re-verifies the
  manifest. Any mismatch exits non-zero with zero writes.
- Backups: every apply writes byte-exact `.orig` copies to a backup directory;
  rollback restores them after verifying upstream hashes.
- Idempotence: a second apply reports `already-applied`/`already_patched`; a second
  rollback is a no-op.
- No automatic restarts. The host patch is activated by the user restarting `dsh web`.
- `apply.mjs` refuses ambiguous profile state (e.g. an existing unrelated
  `file-reference-local` entry) instead of guessing.
- Tests and replay operate on temporary copies; the test scripts accept explicit
  `--lib`/`--profile`/`--root` paths and never write to the targets they read.

## Public-repo sanitization

This repository was prepared from a private development workspace. Before
publication, all text files were scanned for private material and cleaned:

- no local usernames or group names, personal paths, mount or workspace roots,
  hostnames or IP addresses, SSH targets, session IDs, tokens/keys, personal email
  addresses, internal task IDs, private plugin or infrastructure names, or unrelated
  project workspace details;
- default paths are portable (`$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`,
  `$HOME/.dsh/profiles/web/cordis.patch.yml`) and overridable with `--root`,
  `--profile`, `--backup-dir`, `DSH_ROOT`, and `DSH_PROFILE_PATCH`;
- test fixtures use `os.tmpdir()` or explicit arguments;
- no raw evidence JSON/logs, backups, state pointers, handoffs, or task-control
  files are included;
- benchmark scripts that depended on the private environment were omitted or
  parameterized; the published scripts contain no private fixture names.

To re-check the tree, keep a private pattern list outside this repository (so the
patterns themselves are not committed) and scan every tracked file with it, for
example with `grep -RIf <private-pattern-file> . --exclude-dir=.git`. Treat the scan
as a backstop; review documentation and test fixtures manually as well.

## Licensing

This project is MIT-licensed (`LICENSE`). Upstream DSH remains MIT-licensed and is
attributed in `THIRD_PARTY_NOTICES.md`. The repository does not redistribute the DSH
package; it contains small reference copies of the `file-reference-local` module for
diffing, verification, and patching.
