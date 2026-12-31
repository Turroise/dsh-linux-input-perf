# Root cause analysis

Package 0.0.3 targets `@deepseek-ai/dsh@0.4.0-rc.1` and `0.4.0-rc.2`, host-side `@deepseek-ai/dsh-file-reference-local` and the
client input-trigger / `@`-reference bundles. Measurements below come from the patch's
own benchmark harness (see [benchmarks.md](benchmarks.md)).

## Symptom

When the active workspace is the Linux home directory (`$HOME` / `~`), or another large
Linux tree, typing `/` or `@` in the DeepSeek Harness composer is sluggish. The
symptom is most visible when the Web GUI is used from a Windows browser over SSH
port forwarding: each keystroke triggers work on the Linux host before the menu can
settle. The host-side measurements in this repository are from Linux; the SSH tunnel
itself was not benchmarked, so network round-trip time is an additional, unmeasured
cost on top of the host work described here.

## Evidence

- The local file-reference index has a default ceiling of **50,000 entries**. Walking
  the measured home tree reached that ceiling with `capped=true` in 175–318 ms
  (317.98 / 178.44 / 174.55 ms over three cold runs), and the tree is far larger
  than 50,000 entries (a saturation probe reached 300,000 entries in 2.19 s without
  finishing).
- The first bare `@` query paid **226 ms** total, of which 205.86 ms was the
  home-directory BFS.
- Once indexed, **every** bare query still synchronously filtered, scored and sorted
  all 50,000 paths: 13–16 ms per keystroke. Typing an `@` reference therefore paid
  that cost repeatedly.
- Tool/result activity calls `search.invalidate()`. Each invalidation discarded the
  index and started a background rescan of the 50,000-entry tree (~212.7 ms). A
  two-second burst produced five rescans (147–371 ms each, ~1.3 s of scanning) and
  pushed query latency up to 210 ms (stress run total 1.80 s).
- Queries containing `/`, and the empty `@` query, are handled by a direct directory
  listing instead of the index and were already fast (0.3–1.3 ms).
- The `/` menu is served by `commands.list` and `skills.list` over in-memory maps and
  fixed skill roots; the client prewarms both when a session scope is created. No
  home-tree walk is involved, and opening `/` produced no new `commands.list` or
  `skills.list` requests. `/` is therefore not the source of the large-tree lag.
- The unpatched client does not prefetch, but it sends one `fileReferences/list`
  request per keystroke while the `@` menu is active. An 8-character `@` burst sent
  8 requests (6 cancelled client-side), each of which reached the host.

## Why the home directory is special

Workspaces are normally small project trees, where a full walk and per-query scan
are well under a millisecond. `$HOME` on a Linux workstation can contain hundreds of
thousands of files plus large dependency, cache and toolchain directories. Treating it
as an ordinary workspace scales the 50,000-entry cap into a 13–16 ms cost on every
keystroke and a 200+ ms rescan after anything invalidates the cache.

## What the patch changes

1. **Shallow index for the home directory** — when the workspace root resolves to
   `os.homedir()`, only the top level and one non-hidden level below it are indexed,
   hard-capped at 2,000 entries and 100 ms. Explicit `.dsh/...` directory navigation
   still works because directory queries bypass the index.
2. **Cheaper index lifecycle** — 8,000-entry cap, 300 ms scan budget, 30 s TTL,
   stale-while-refresh, concurrent scan deduplication, and `invalidate()` no longer
   drops a fresh index. A 24-entry excluded-directory list keeps large caches out.
3. **Optional Git-aware project index** — for local non-home project workspaces
   (`gitAware` default `true`), tracked and untracked non-ignored files are listed
   through a read-only `git ls-files -z` invocation with timeout, output cap, and
   cancellation; `.gitignore` is respected and any failure falls back to BFS. Home
   workspaces remain shallow BFS and remote execution hosts remain BFS.
4. **Client-side coalescing** — non-empty `@` queries are debounced by 120 ms
   (leading empty query stays immediate), intermediate keystrokes cancel pending
   fetches, and the last successful result is cached per session and exact request
   key so the menu can render cached rows before the live RPC settles.

See [architecture.md](architecture.md) for the patch structure and [benchmarks.md](benchmarks.md)
for before/after numbers.
