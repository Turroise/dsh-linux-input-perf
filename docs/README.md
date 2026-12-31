# Documentation

Package 0.0.3 supports DSH `0.4.0-rc.1` and `0.4.0-rc.2` for the core host/client patch; the optional plugin/layout DOM performance patch targets DSH `0.4.0-rc.2` only.

- [root-cause.md](root-cause.md) — why large Linux/home workspaces make `@`/`/` input sluggish, and the optional Git-aware project index.
- [architecture.md](architecture.md) — host, client, and integration layers; supported versions 0.4.0-rc.1 / 0.4.0-rc.2; activation and rollback.
- [benchmarks.md](benchmarks.md) — measurement methodology, before/after numbers, and limits.
- [troubleshooting.md](troubleshooting.md) — common failures and recovery.
- [security-sanitization.md](security-sanitization.md) — safety model, guard rails, public-repo sanitization.
- [container-analysis.md](container-analysis.md) — container attribution and Linux filesystem scalability analysis (measured; container is not the root cause).
- [plugin-perf.md](plugin-perf.md) — optional client plugin/DOM performance patch for DSH `0.4.0-rc.2` web profiles (v0.0.3): root causes, patches, measurements, commands, rollback, limits.
