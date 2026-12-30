# Benchmarks and methodology

All numbers were recorded against `@deepseek-ai/dsh@0.4.0-rc.1` on a Linux host;
package 0.0.2 also supports `0.4.0-rc.2`, whose three target files have identical
SHA-256 hashes to rc.1.
These are engineering measurements from temporary copies and isolated profiles, not a
production-profile browser benchmark. Raw logs and machine-specific artifacts are
not shipped in this repository.

## Host measurements

Method: Node imported the patched `dsh-file-reference-local` module directly and
constructed `WorkspaceFileSearch` with the production profile configuration
(`maxResults: 20`, `maxEntries: 8000`, 24 excluded directories). The workspace was a
real Linux `$HOME`; an additional synthetic 4,000-file project was used for scale.
Reads went through the real `listWorkspaceEntries` implementation.

| Scenario | Baseline | Patched |
| --- | --- | --- |
| Home bare query, cold | BFS 175–318 ms; first query 226.19 ms for 50,000 entries (`capped=true`) | p50 2.42 ms, p95 3.49 ms (5 runs, 327 shallow entries); an independent rerun measured p95 5.02 ms |
| Home bare query, warm | 13–16 ms per key (50,000 paths filtered/scored/sorted) | p50 0.22 ms, p95 0.31 ms over 40 queries; independent rerun p95 0.35 ms |
| Home empty `@` query | 1.30 ms | p50 0.42 ms, p95 2.05 ms |
| 8 × `invalidate()` + query | 5 rescans in a 2 s stress run (~1.3 s total scan), worst query 210 ms | 0 additional reads, worst query 0.25 ms |
| Repeated invalidation inside the 30 s TTL | rescans on every invalidation | 1 read total (cold); no refresh while fresh |
| Short TTL 200 ms with an 80 ms refresh delay | — | two stale queries 0.36 / 0.25 ms; total reads 2 (one cold, one shared refresh); post-refresh query 0.34 ms |
| Directory queries (`dir/`) | 0.43–0.49 ms | 0.38 / 0.23 ms; `.dsh/` 0.44 ms |
| Synthetic project, 4,000 files / 40 dirs | — | cold 11.16 ms; warm p50 2.18 ms, p95 4.06 ms |

The home shallow index deliberately omits depth-2 contents and hidden top-level
directories. It is a completion index for `$HOME`, not a recursive `find`.
The optional Git-aware project index (`gitAware`, default `true`) is not included
in the latency table above; its correctness, fallback, timeout, cancellation, and
guard behavior are covered by the host unit and isolated fake-root integration tests.

## Client and browser measurements

Method: an isolated `DSH_HOME` with a fresh shipped profile and an isolated copy of the
DSH install was started with `dsh web --no-open --host localhost --port 0`. A
headless Chromium was driven over the DevTools protocol with real key events. The
page used a `MutationObserver` plus `performance.now()` to record keydown → first
option visible → last DOM change (settled), and the Network domain counted API RPCs.
Workspaces were the real `$HOME` and a 14-file fixture directory. Runs waited for
server startup to settle and used warm trials for menu-open latency; the first `@`
request after startup could be delayed ~0.7–0.9 s by server startup work in both
pristine and patched runs and was excluded from the warm statistics.

| Scenario | Pristine | Client patch |
| --- | --- | --- |
| 8-character `@` burst on `$HOME`: `fileReferences/list` RPCs | 8 (6 aborted client-side) | 2 (empty leading query + final query) |
| 8-character `@` burst on the 14-file fixture: RPCs | 8 | 2 |
| `@` menu open, warm, p95 (`$HOME` / fixture) | 45.1 / 37.4 ms | 46.3 / 38.4 ms |
| `/` menu open, p95 (`$HOME` / fixture) | 61.8 / 37.0 ms | 57.7 / 46.5 ms |
| `/` burst, last key → settled | 9.5 / 14.4 ms | 9.4 / 7.6 ms |
| Host + client patched: `$HOME` `@` 8-key burst, last key → settled | 82.7 ms (cold 50k BFS spread across 8 requests) | 151.4 ms |
| Host + client patched: fixture `@` 8-key burst, last key → settled | 26.2 ms | 139.6 ms |

Interpretation:

- The client patch trades a trailing 120 ms debounce on the final non-empty query
  for not sending intermediate requests. With the host patch applied, the last-key
  settle on `$HOME` was 151.4 ms (about the same as the 14-file fixture's 139.6 ms, i.e.
  debounce plus render), versus a client-only cold `$HOME` run where the final
  request still hit the 50k BFS and settled at 398.1 ms.
- With the cache warm, the first cached menu row appeared at 10.3–22.4 ms, i.e.
  11.8–45.4 ms before the live RPC finished. Pristine had to wait for the RPC
  (first row 5.8–17 ms after it).
- Idle prefetch: `fileReferences/list` was never called before the `@` menu opened,
  during `/` bursts, or in the 900 ms idle window, in every run.
- `/`: the client prewarmed `commands.list` and `skills.list` once per session;
  opening the menu added zero calls. Menu rows were 42 on `$HOME` and 11 on the
  fixture; p95 was 37–62 ms, so `/` was left unpatched.

## Integration verification

- `apply.mjs` was exercised on temporary copies: `check` → pristine, `apply` →
  applied with backups and state pointer, `verify` → verified, second `apply` →
  already applied, `rollback` → rolled back, re-`check` → pristine. See
  `tests/README.md` for commands.
- `scripts/integration/test_fake_root.mjs` covers both `0.4.0-rc.1` and
  `0.4.0-rc.2` fake roots (including legacy v0.0.1 upgrades and guard refusals)
  without touching the installed DSH or profile.
- An end-to-end browser run used a fresh minimal profile and an isolated install,
  never the production profile. It confirmed the 8→2 RPC reduction and that
  command/skill names were unchanged (6/6 commands, 34/34 skills in the fixture
  profile).

## Limits

- No browser benchmark was run against the real production profile (which loads
  third-party plugins) or against the live `dsh web` instance. Host-side numbers were
  measured on the real `$HOME`.
- The SSH port-forwarding setup itself was not benchmarked; browser-side RTT over a
  tunnel adds latency that these host/client numbers do not include.
- Headless Chromium was used; IME composition input, physical displays, slow disks,
  and extreme load were not covered.
- Real-profile rollback and the plugin-patcher hook were verified on copies; a live
  production rollback was not performed during benchmarking.
- Source maps are not regenerated for the patched client bundles.
