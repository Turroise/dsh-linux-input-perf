#!/usr/bin/env python3
"""Versioned client-bundle patch (package 0.0.3) for DSH 0.4.0-rc.1 / 0.4.0-rc.2 slash/@ input performance.

Patch id: client-input-debounce-cache-v1
Targets (inside the installed @deepseek-ai/dsh package tree):
  node_modules/@deepseek-ai/dsh-client-input-trigger/lib/client.js
  node_modules/@deepseek-ai/dsh-client-ui-reference/lib/client.js

Changes:
  1. input-trigger controller: optional per-source debounceMs (delayed candidate
     fetch, aborted with the request generation) and optional cachedCandidates
     (synchronous cached rows shown before the async settlement).
  2. ui-reference @ source: debounceMs=120; per-session exact-request cache of
     the last successful candidate rows, exposed through cachedCandidates.
     No warm/prefetch hook is added: file references are still only requested
     while the @ menu is active.

The script never edits a live install unless --apply is passed explicitly.
Usage:
  python3 client_input_patch.py --root <dsh-root> --check
  python3 client_input_patch.py --root <dsh-root> --apply [--backup-dir DIR]
  python3 client_input_patch.py --root <dsh-root> --rollback [--backup-dir DIR]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

PATCH_ID = "client-input-debounce-cache-v1"
PATCH_SCHEMA = 1
DSH_VERSION = "0.4.0-rc.1"
SUPPORTED_DSH_VERSIONS = ("0.4.0-rc.1", "0.4.0-rc.2")

OLD_FETCH = 'fetchCandidates(hit,roster){this.stopFetch();const generation=this.menu.getSnapshot().generation;const projection=this.project();this.fetches=new Map(roster.map(source=>[source,new AbortController]));for(const[source,controller]of this.fetches){const{signal}=controller;const fetch=async()=>{let delay;let items;try{items=await source.candidates(projection,{query:hit.query,quoted:hit.quoted,position:hit.position,drilled:this.drilled,signal,refreshAfter:ms=>{delay=ms}})}catch(error){if(signal.aborted)return;console.error(`[ui-input-trigger] source "${source.name}" candidates failed:`,error);this.reduce({type:`source-failed`,generation,source:source.name});return}if(signal.aborted)return;this.reduce({type:`source-settled`,generation,source:source.name,items});if(delay===void 0||this.fetches.get(source)!==controller)return;if(!this.menu.getSnapshot().groups.some(group=>group.source===source.name))return;const timer=setTimeout(()=>{signal.removeEventListener(`abort`,cancel);fetch()},delay);const cancel=()=>{clearTimeout(timer)};signal.addEventListener(`abort`,cancel,{once:true})};fetch()}}'

NEW_FETCH = '''fetchCandidates(hit,roster){this.stopFetch();const generation=this.menu.getSnapshot().generation;const projection=this.project();this.fetches=new Map(roster.map(source=>[source,new AbortController]));for(const[source,controller]of this.fetches){const{signal}=controller;const req={query:hit.query,quoted:hit.quoted,position:hit.position,drilled:this.drilled};const fetch=async()=>{let delay;let items;try{items=await source.candidates(projection,{query:hit.query,quoted:hit.quoted,position:hit.position,drilled:this.drilled,signal,refreshAfter:ms=>{delay=ms}})}catch(error){if(signal.aborted)return;console.error(`[ui-input-trigger] source "${source.name}" candidates failed:`,error);this.reduce({type:`source-failed`,generation,source:source.name});return}if(signal.aborted)return;this.reduce({type:`source-settled`,generation,source:source.name,items});if(delay===void 0||this.fetches.get(source)!==controller)return;if(!this.menu.getSnapshot().groups.some(group=>group.source===source.name))return;const timer=setTimeout(()=>{signal.removeEventListener(`abort`,cancel);fetch()},delay);const cancel=()=>{clearTimeout(timer)};signal.addEventListener(`abort`,cancel,{once:true})};if(typeof source.cachedCandidates==="function"){try{const cached=source.cachedCandidates(projection,req);if(Array.isArray(cached)&&cached.length>0&&!signal.aborted)this.reduce({type:`source-settled`,generation,source:source.name,items:cached})}catch(error){console.error(`[ui-input-trigger] source "${source.name}" cachedCandidates failed:`,error)}}const debounceMs=source.debounceMs;const delayFetch=(source.debounceEmptyQuery===true||req.query!=="")&&typeof debounceMs==="number"&&debounceMs>0;if(delayFetch){const timer=setTimeout(()=>{signal.removeEventListener("abort",cancel);if(!signal.aborted)fetch()},debounceMs);const cancel=()=>{clearTimeout(timer)};signal.addEventListener("abort",cancel,{once:true})}else fetch()}}'''

REF_HEAD_OLD = 'const source={trigger:`@`,name:`reference`,showGroupTitle:false,async candidates(session,{query,quoted,drilled,signal}){'
REF_HEAD_NEW = 'const referenceCache=new Map;const referenceCacheKey=(sessionId,req)=>JSON.stringify([sessionId,req.query,req.quoted===true,req.drilled===true,req.position??""]);const source={trigger:`@`,name:`reference`,showGroupTitle:false,debounceMs:120,cachedCandidates(session,req){const entry=referenceCache.get(session.sessionId);return entry!==void 0&&entry.key===referenceCacheKey(session.sessionId,req)?entry.items:void 0},async candidates(session,{query,quoted,drilled,position,signal}){'

REF_RETURN_OLD = 'return[...fileItems.flatMap(candidate=>fileCandidate(candidate,quoted===true,withLocation,t)),...sessionRows.filter(item=>item.child).map(item=>item.row),...sessionRows.filter(item=>!item.child).map(item=>item.row)]},header('
REF_RETURN_NEW = 'const items=[...fileItems.flatMap(candidate=>fileCandidate(candidate,quoted===true,withLocation,t)),...sessionRows.filter(item=>item.child).map(item=>item.row),...sessionRows.filter(item=>!item.child).map(item=>item.row)];referenceCache.set(session.sessionId,{key:referenceCacheKey(session.sessionId,{query,quoted,drilled,position}),items});return items},header('

TARGETS = [
    {
        "id": "input-trigger",
        "package": "@deepseek-ai/dsh-client-input-trigger",
        "file": "lib/client.js",
        "upstream_sha256": "1619811efebaa562e2928136fa917ac2b342f3d1e3c712359b28124619c4774f",
        "marker": "/* dsh-client-patch:client-input-debounce-cache-v1:input-trigger */",
        "edits": [("controller-fetch-debounce-cache", OLD_FETCH, NEW_FETCH)],
        "description": "input-trigger controller: per-source debounceMs + cachedCandidates seed; abort cancels pending debounce timers",
    },
    {
        "id": "ui-reference",
        "package": "@deepseek-ai/dsh-client-ui-reference",
        "file": "lib/client.js",
        "upstream_sha256": "2555309cc7cbdca84b760694edbbe06033799f023d1a6347510e73971d539690",
        "marker": "/* dsh-client-patch:client-input-debounce-cache-v1:ui-reference */",
        "edits": [
            ("reference-source-head", REF_HEAD_OLD, REF_HEAD_NEW),
            ("reference-candidates-cache", REF_RETURN_OLD, REF_RETURN_NEW),
        ],
        "description": "ui-reference @ source: debounceMs=120 + per-session exact-request candidate cache; no warm/prefetch",
    },
]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def locate_target(root: Path, target: dict) -> Path:
    return root / "node_modules" / target["package"] / target["file"]


def preflight_root(root: Path) -> list[str]:
    errors = []
    pkg = root / "package.json"
    if not pkg.is_file():
        return [f"missing dsh package.json under root: {root}"]
    try:
        manifest = read_json(pkg)
    except Exception as exc:  # noqa: BLE001
        return [f"unreadable dsh package.json: {exc}"]
    if manifest.get("name") != "@deepseek-ai/dsh":
        errors.append(f"unexpected root package name: {manifest.get('name')!r}")
    installed_version = manifest.get("version")
    if installed_version not in SUPPORTED_DSH_VERSIONS:
        errors.append(
            f"unexpected dsh version {installed_version!r}; patch supports {' or '.join(SUPPORTED_DSH_VERSIONS)}"
        )
    for target in TARGETS:
        pkg_path = root / "node_modules" / target["package"] / "package.json"
        if not pkg_path.is_file():
            errors.append(f"missing package manifest: {pkg_path}")
            continue
        m = read_json(pkg_path)
        if m.get("name") != target["package"]:
            errors.append(f"{pkg_path}: unexpected name {m.get('name')!r}")
        if m.get("version") != installed_version:
            errors.append(f"{target['package']}: version {m.get('version')!r} != installed dsh version {installed_version!r}")
        if not locate_target(root, target).is_file():
            errors.append(f"missing client bundle: {locate_target(root, target)}")
    return errors


def installed_dsh_version(root: Path):
    try:
        return read_json(root / "package.json").get("version")
    except Exception:  # noqa: BLE001
        return None


def apply_edits(original: str, target: dict, patched: bool = False) -> tuple[str, list[str]]:
    notes = []
    text = original
    for name, old, new in target["edits"]:
        if patched:
            continue
        if old == new:
            notes.append(f"{name}: no-op edit")
            continue
        count = text.count(old)
        if count != 1:
            raise PatchError(f"{target['package']}: anchor {name!r} matched {count} times (expected 1)")
        text = text.replace(old, new, 1)
        notes.append(f"{name}: anchor matched once; replaced {len(old)} -> {len(new)} chars")
    if not text.endswith("\n"):
        text += "\n"
    marker = target["marker"]
    if marker not in text:
        text += marker + "\n"
    return text, notes


class PatchError(RuntimeError):
    pass


def target_status(root: Path, target: dict) -> dict:
    path = locate_target(root, target)
    data = path.read_bytes()
    raw_text = data.decode("utf-8")
    cur_sha = sha256(data)
    marker_present = target["marker"] in raw_text
    if marker_present:
        # Reconstruct the expected patched bytes from the upstream anchors checked
        # in memory when the source is pristine; for an already patched file we verify
        # every replacement anchor is present and every removed anchor is gone.
        missing_new = [name for name, old, new in target["edits"] if new not in raw_text]
        residual_old = [name for name, old, new in target["edits"] if old in raw_text and old != new]
        status = "patched" if not missing_new and not residual_old else "unknown"
        return {"status": status, "sha256": cur_sha, "path": str(path),
                "missing_new": missing_new, "residual_old": residual_old}
    upstream_sha = target["upstream_sha256"]
    if cur_sha != upstream_sha:
        return {"status": "unknown", "sha256": cur_sha, "expected_upstream": upstream_sha, "path": str(path)}
    try:
        patched_text, notes = apply_edits(raw_text, target)
    except PatchError as exc:
        return {"status": "unknown", "sha256": cur_sha, "path": str(path), "error": str(exc)}
    patched_sha = sha256(patched_text.encode("utf-8"))
    return {"status": "pristine", "sha256": cur_sha, "patched_sha256": patched_sha,
            "path": str(path), "notes": notes}


def atomic_write(path: Path, text: str, mode: int) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", required=True, help="installed @deepseek-ai/dsh package root (contains package.json)")
    g = parser.add_mutually_exclusive_group(required=True)
    g.add_argument("--check", action="store_true", help="report status without writing")
    g.add_argument("--apply", action="store_true", help="apply the patch (writes files)")
    g.add_argument("--rollback", action="store_true", help="restore the upstream client bundles from backups")
    parser.add_argument("--backup-dir", default=None, help="where upstream backups + state live (default: <root>/../../.client-patch-backups)")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve()
    backup_dir = Path(args.backup_dir).resolve() if args.backup_dir else (root.parent.parent / ".client-patch-backups")
    state_path = backup_dir / (PATCH_ID + ".state.json")

    errors = preflight_root(root)
    report = {
        "patch_id": PATCH_ID,
        "root": str(root),
        "dsh_version": installed_dsh_version(root),
        "supported_dsh_versions": list(SUPPORTED_DSH_VERSIONS),
        "targets": [],
    }
    if errors:
        report["ok"] = False
        report["errors"] = errors
        print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else "\n".join(errors))
        return 2

    statuses = {t["id"]: target_status(root, t) for t in TARGETS}
    for t in TARGETS:
        report["targets"].append({"id": t["id"], "package": t["package"], **{k: v for k, v in statuses[t["id"]].items() if k != "path"}, "path": str(locate_target(root, t))})

    if args.check:
        ok = all(s["status"] in ("pristine", "patched") for s in statuses.values())
        report["ok"] = ok
        if args.json:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        else:
            for item in report["targets"]:
                extra = ""
                if item["status"] == "pristine":
                    extra = f" (patched sha256 would be {item.get('patched_sha256')})"
                print(f"{item['status']:8s} {item['package']}: {item['path']}{extra}")
        return 0 if ok else 1

    if args.apply:
        if all(s["status"] == "patched" for s in statuses.values()):
            report["ok"] = True
            report["result"] = "already-patched"
            print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else f"{PATCH_ID}: already patched under {root}")
            return 0
        unknown = [tid for tid, s in statuses.items() if s["status"] not in ("pristine", "patched")]
        if unknown:
            report["ok"] = False
            report["errors"] = [f"unknown/unsupported file variant for: {', '.join(unknown)}; refusing to guess"]
            print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else report["errors"][0])
            return 1
        backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        state = read_json(state_path) if state_path.is_file() else {"patch_id": PATCH_ID, "targets": {}}
        changed = []
        for t in TARGETS:
            st = statuses[t["id"]]
            path = locate_target(root, t)
            if st["status"] == "patched":
                continue
            upstream_text = path.read_text(encoding="utf-8")
            patched_text, notes = apply_edits(upstream_text, t)
            backup = backup_dir / f"{t['package'].replace('/', '_')}.{PATCH_ID}.{stamp}.upstream.js"
            backup.write_bytes(path.read_bytes())
            state["targets"][t["id"]] = {"package": t["package"], "path": str(path), "backup": str(backup),
                                         "upstream_sha256": st["sha256"], "patched_sha256": sha256(patched_text.encode("utf-8")),
                                         "applied_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
            mode = stat.S_IMODE(path.stat().st_mode)
            atomic_write(path, patched_text, mode)
            check = target_status(root, t)
            if check["status"] != "patched":
                raise RuntimeError(f"post-apply verification failed for {t['package']}: {check}")
            changed.append({"id": t["id"], "package": t["package"], "notes": notes,
                            "before_sha256": st["sha256"], "after_sha256": check["sha256"], "backup": str(backup)})
        state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        report["ok"] = True
        report["result"] = "applied"
        report["changed"] = changed
        print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else
              f"{PATCH_ID}: applied to {len(changed)} target(s) under {root}")
        return 0

    if args.rollback:
        if not state_path.is_file():
            report["ok"] = False
            report["errors"] = [f"no state file at {state_path}; nothing to roll back"]
            print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else report["errors"][0])
            return 1
        state = read_json(state_path)
        restored = []
        for t in TARGETS:
            entry = state.get("targets", {}).get(t["id"])
            if not entry:
                continue
            backup = Path(entry["backup"])
            if not backup.is_file():
                report.setdefault("errors", []).append(f"missing backup {backup}")
                continue
            path = locate_target(root, t)
            data = backup.read_bytes()
            if sha256(data) != entry["upstream_sha256"]:
                report.setdefault("errors", []).append(f"backup sha mismatch for {backup}")
                continue
            atomic_write(path, data.decode("utf-8"), stat.S_IMODE(path.stat().st_mode))
            restored.append({"id": t["id"], "package": t["package"], "restored_sha256": entry["upstream_sha256"]})
            del state["targets"][t["id"]]
        state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        report["ok"] = not report.get("errors")
        report["result"] = "rolled-back"
        report["restored"] = restored
        print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else
              f"{PATCH_ID}: restored {len(restored)} target(s); state {state_path}")
        return 0 if report["ok"] else 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
