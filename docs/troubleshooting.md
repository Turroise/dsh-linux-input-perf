# Troubleshooting

Applies to patch package 0.0.3 (DSH `0.4.0-rc.1` / `0.4.0-rc.2` for the core host/client patch; `0.4.0-rc.2` only for the optional plugin/layout patch).

## The installer refuses to run

`apply.mjs` requires `@deepseek-ai/dsh@0.4.0-rc.1` or `0.4.0-rc.2` and exact upstream file hashes.
A version or hash mismatch exits with status 2 and writes nothing. Do not bypass the
guard: re-port the patch and regenerate the payload manifest for the new release.

Useful read-only checks:

```bash
node scripts/integration/apply.mjs check --root <dsh-root> --profile <cordis.patch.yml>
python3 scripts/client/client_input_patch.py --root <dsh-root> --check
node scripts/client/verify_client_patch.mjs --root <dsh-root> --expect pristine
node scripts/host/apply_host_patch.mjs check --lib <dsh-root>/node_modules/@deepseek-ai/dsh-file-reference-local/lib/index.js
```

## The patch is applied but behavior is unchanged

- Client bundles (`dsh-client-input-trigger/lib/client.js`, `dsh-client-ui-reference/lib/client.js`) are loaded by the browser: refresh the page or open a new one.
- The host plugin (`dsh-file-reference-local`) and the profile fragment are read when `dsh web` starts. Restart the process that hosts `dsh web` at a convenient time; this repository never restarts it automatically.
- Confirm the profile block exists between the `file-reference-local-perf (dsh-slash-at-perf)` markers and that `verify.sh` reports verified.

## `verify.sh` fails with `verify-failed` after rollback

`verify` only accepts the patched state. After `rollback.sh`, run
`node scripts/integration/apply.mjs check` and expect `pristine`/`rolled-back`.

## `rollback.sh` cannot find a backup

The state pointer is stored beside the profile at
`<profile-dir>/.slash-at-perf-state/<hash-of-root-and-profile>.json`. If it is
missing, pass the backup directory used by the last apply:

```bash
bash scripts/rollback.sh --backup-dir <backup-dir>
```

Rollback restores the client target first; if that fails it stops before touching
the host file or profile.

## Plugin-patcher hook skipped after an upgrade

`deploy.mjs` installs a managed block into `~/.dsh/plugin-patcher/post-upgrade.sh`.
The hook runs `apply.mjs hook`, which refuses to patch when the DSH version or file
hashes do not match the pinned payload and prints a `SKIP`/reason. This is expected
after an upstream upgrade; re-port the patch before deploying a new version.

## Tests cannot resolve `js-yaml` or `@deepseek-ai/*`

`scripts/host/test_host_patch.mjs` imports the patched module, which imports
`@deepseek-ai/schemastery`, `@deepseek-ai/dsh-error`,
`@deepseek-ai/dsh-file-reference`, and `zod`. Those packages live in the installed
DSH tree. Make them resolvable for the test run, e.g. from a temporary copy of the
repository:

```bash
ln -s "$DSH_ROOT/node_modules" scripts/host/node_modules
```

The symlink is ignored by git and must not be committed. `test_replay.mjs` also needs
a pristine `lib/index.js` and a `cordis.patch.yml` without the managed block; pass
`--lib` and `--profile`, or rely on the default `$HOME/.npm-global/...` install and
`$HOME/.dsh/profiles/web/cordis.patch.yml` paths.

## Input lag remains over SSH

The patch removes repeated host-side scans and coalesces RPCs, but it cannot remove
network round-trip time between a Windows browser and the Linux host. Each remaining
request still traverses the SSH forwarding channel. No SSH-tunnel benchmark was run
as part of this patch.

## Git-aware index (`@` results differ in a project workspace)

For local non-home project workspaces, the host patch uses
`git -C <cwd> ls-files -z --cached --others --exclude-standard` when `gitAware` is
`true` (the default). Files ignored by `.gitignore` are therefore absent from the
bare-word index, while explicit directory queries (`@dir/`) still list directories
live. If git is not installed, the workspace is not a Git repository, `git ls-files`
fails or times out, or its output exceeds the cap, the service silently falls back to
the BFS workspace walk. Empty Git repositories return an empty index.

To opt out, set `gitAware: false` in the managed `file-reference-local` profile
block, or change it in `config-file-reference-local.patch.yml` before applying. Note
that a later `apply` rewrites the managed profile block from the fragment, so a
persistent manual opt-out needs the fragment edited as well. Home-directory
workspaces and remote execution hosts never use Git. Set
`DSH_FILE_REFERENCE_DIAGNOSTIC=1` to log Git index readiness/fallback reasons.

## The home `@` menu shows fewer files than before

This is intentional. In the home directory, the index covers the top level and one
non-hidden level (up to 2,000 entries), hidden top-level directories are not
descended, and 24 cache/toolchain directories are excluded. Type a path with `/`
(for example `@.dsh/` or `@some-dir/`) to list a directory explicitly; those queries
bypass the index.

## Rebuilding the payload

After editing any file under `scripts/host/` or `scripts/client/` that is part of
the payload, run:

```bash
node scripts/integration/build_payload.mjs
```

It regenerates `scripts/integration/payload/` and `manifest.json` and fails on SHA
drift. `scripts/host/SHA256SUMS` similarly pins the host deliverables; regenerate it
if you change host files:

```bash
cd scripts/host && sha256sum apply_host_patch.mjs bench_host_patch.mjs config-file-reference-local.patch.yml host-lib-index.diff patched-lib-index.js pristine-lib-index.js run_checks.sh test_host_patch.mjs test_replay.mjs > SHA256SUMS
```
