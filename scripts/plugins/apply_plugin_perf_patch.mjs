#!/usr/bin/env node
// Optional client-side DOM performance patch for DSH 0.4.0-rc.2 web profiles.
// Applies minimal exact anchor replacements to three installed client bundles.
// No external dependencies. Does not restart anything; refresh the page to activate.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXPECTED_DSH_VERSION = "0.4.0-rc.2";
const DEFAULT_MANIFEST = path.join(HERE, "manifest.json");
const DEFAULT_BACKUP_SUBDIR = path.join(".plugin-perf-patch", "backups");
const COMMANDS = new Set(["check", "apply", "verify", "rollback"]);

function usage() {
  return [
    "Usage: node apply_plugin_perf_patch.mjs <check|apply|verify|rollback> [options]",
    "",
    "Options:",
    "  --root DIR        DSH root (default: $DSH_ROOT or $HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh)",
    "  --profile DIR     Web profile directory (default: $DSH_PROFILE_DIR or $HOME/.dsh/profiles/web)",
    "  --backup-dir DIR  Backup directory for apply, or a specific backup to restore for rollback",
    "  --manifest FILE   Manifest path (default: manifest.json beside this script)",
    "  --json            Print machine-readable JSON",
    "  -h, --help        Show this help",
    "",
    "Exit codes: 0 ok / already in requested state; 1 check/verify failure or write failure; 2 refused precondition (zero writes).",
  ].join("\n");
}

function parseArgs(argv) {
  const opts = {
    command: null,
    root: process.env.DSH_ROOT || path.join(os.homedir(), ".npm-global", "lib", "node_modules", "@deepseek-ai", "dsh"),
    profile: process.env.DSH_PROFILE_DIR || path.join(os.homedir(), ".dsh", "profiles", "web"),
    backupDir: null,
    manifest: DEFAULT_MANIFEST,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") { opts.help = true; continue; }
    if (arg === "--json") { opts.json = true; continue; }
    const eq = arg.indexOf("=");
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    const takeValue = () => {
      if (eq >= 0) return arg.slice(eq + 1);
      i += 1;
      if (i >= argv.length) throw new Error("missing value for " + key);
      return argv[i];
    };
    if (key === "--root") { opts.root = path.resolve(takeValue()); continue; }
    if (key === "--profile") { opts.profile = path.resolve(takeValue()); continue; }
    if (key === "--backup-dir") { opts.backupDir = path.resolve(takeValue()); continue; }
    if (key === "--manifest") { opts.manifest = path.resolve(takeValue()); continue; }
    if (arg.startsWith("-")) throw new Error("unknown option: " + arg);
    if (opts.command === null) { opts.command = arg; continue; }
    throw new Error("unexpected argument: " + arg);
  }
  return opts;
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function isHex64(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function safeId(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, "_");
}

function validateRoot(root) {
  const pkgPath = path.join(root, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (err) {
    return { ok: false, reason: "cannot read DSH root package.json at " + pkgPath + " (" + (err.code || err.message) + ")" };
  }
  if (!pkg || typeof pkg.version !== "string") {
    return { ok: false, reason: "DSH root package.json has no version at " + pkgPath };
  }
  if (pkg.version !== EXPECTED_DSH_VERSION) {
    return { ok: false, reason: "DSH root version " + pkg.version + " is not supported; this patch requires " + EXPECTED_DSH_VERSION };
  }
  return { ok: true, version: pkg.version };
}

function loadManifest(file) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error("cannot read manifest " + file + " (" + (err.code || err.message) + ")");
  }
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.targets) || manifest.targets.length === 0) {
    throw new Error("manifest has no targets array");
  }
  if (manifest.patchId !== "dsh-input-dom-perf") {
    throw new Error("manifest patchId must be dsh-input-dom-perf");
  }
  if (manifest.dshVersion !== EXPECTED_DSH_VERSION) {
    throw new Error("manifest dshVersion " + manifest.dshVersion + " is not " + EXPECTED_DSH_VERSION);
  }
  const seen = new Set();
  for (const target of manifest.targets) {
    if (!target || typeof target.id !== "string" || !target.id) throw new Error("manifest target is missing an id");
    if (seen.has(target.id)) throw new Error("duplicate manifest target id: " + target.id);
    seen.add(target.id);
    if (target.scope !== "root" && target.scope !== "profile") throw new Error("target " + target.id + " has invalid scope");
    if (typeof target.relPath !== "string" || !target.relPath || path.isAbsolute(target.relPath)) throw new Error("target " + target.id + " has invalid relPath");
    if (target.relPath.split("/").includes("..") || target.relPath.split("\\").includes("..")) throw new Error("target " + target.id + " relPath escapes the root");
    if (!isHex64(target.pristineSha) || !isHex64(target.patchedSha)) throw new Error("target " + target.id + " has invalid SHA-256 pins");
    if (!Array.isArray(target.replacements) || target.replacements.length === 0) throw new Error("target " + target.id + " has no replacements");
    for (const rep of target.replacements) {
      if (!rep || typeof rep.old !== "string" || !rep.old || typeof rep.new !== "string") throw new Error("target " + target.id + " has an invalid replacement");
    }
  }
  return manifest;
}

function targetPath(target, opts) {
  return target.scope === "root"
    ? path.join(opts.root, ...target.relPath.split("/"))
    : path.join(opts.profile, ...target.relPath.split("/"));
}

function inspectTargets(manifest, opts) {
  return manifest.targets.map((target) => {
    const file = targetPath(target, opts);
    let state = "missing";
    let sha = null;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) {
        state = "unknown";
      } else {
        sha = sha256(fs.readFileSync(file));
        state = sha === target.pristineSha ? "pristine" : sha === target.patchedSha ? "patched" : "unknown";
      }
    } catch (err) {
      state = err && err.code === "ENOENT" ? "missing" : "unknown";
    }
    return { target, path: file, state, sha };
  });
}

function countStates(entries) {
  const counts = { pristine: 0, patched: 0, missing: 0, unknown: 0 };
  for (const entry of entries) counts[entry.state] = (counts[entry.state] || 0) + 1;
  return counts;
}

function summarizeStates(entries) {
  return entries.map((entry) => entry.target.id + "=" + entry.state).join(", ");
}

function baseResult(command, opts, entries, extra) {
  const result = {
    ok: false,
    command,
    root: opts.root,
    profile: opts.profile,
    targets: entries.map((entry) => ({
      id: entry.target.id,
      scope: entry.target.scope,
      relPath: entry.target.relPath,
      state: entry.state,
      sha: entry.sha,
    })),
    ...extra,
  };
  return result;
}

function finish(opts, code, result, humanLines) {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (code === 0) {
    console.log(humanLines.join("\n"));
  } else {
    console.error(humanLines.join("\n"));
  }
  return code;
}

function refuse(opts, code, message, entries, command) {
  const result = baseResult(command, opts, entries, { error: message });
  return finish(opts, code, result, ["refused: " + message]);
}

function buildPatched(target, pristineBuffer) {
  let out = pristineBuffer.toString("utf8");
  target.replacements.forEach((rep, index) => {
    const parts = out.split(rep.old);
    if (parts.length - 1 !== 1) {
      throw new Error("target " + target.id + " replacement " + index + ": anchor occurs " + (parts.length - 1) + " times (expected 1)");
    }
    out = parts[0] + rep.new + parts.slice(1).join(rep.old);
  });
  const buffer = Buffer.from(out, "utf8");
  const actual = sha256(buffer);
  if (actual !== target.patchedSha) {
    throw new Error("target " + target.id + ": result SHA " + actual + " does not match patchedSha " + target.patchedSha);
  }
  return buffer;
}

function atomicWrite(file, data) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, "." + path.basename(file) + ".tmp-" + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
  let mode = null;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch (err) {
    mode = null;
  }
  try {
    fs.writeFileSync(tmp, data);
    if (mode !== null) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (cleanupErr) { /* ignore */ }
    throw err;
  }
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "$1Z");
}

function backupDirsUnder(profile) {
  const base = path.join(profile, DEFAULT_BACKUP_SUBDIR);
  let names;
  try {
    names = fs.readdirSync(base, { withFileTypes: true });
  } catch (err) {
    return [];
  }
  return names
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(base, entry.name))
    .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
}

function cmdCheck(opts, manifest) {
  const version = validateRoot(opts.root);
  if (!version.ok) return refuse(opts, 2, version.reason, [], "check");
  const entries = inspectTargets(manifest, opts);
  const counts = countStates(entries);
  const allPristine = counts.pristine === entries.length;
  const allPatched = counts.patched === entries.length;
  const result = baseResult("check", opts, entries, { dshVersion: version.version, ok: allPristine || allPatched, counts });
  const lines = entries.map((entry) => "  " + entry.target.id + ": " + entry.state);
  const summary = allPristine ? "all pristine" : allPatched ? "all patched" : "mixed/incomplete (pristine=" + counts.pristine + ", patched=" + counts.patched + ", missing=" + counts.missing + ", unknown=" + counts.unknown + ")";
  lines.push("check: " + summary);
  return finish(opts, allPristine || allPatched ? 0 : 1, result, lines);
}

function cmdVerify(opts, manifest) {
  const version = validateRoot(opts.root);
  if (!version.ok) return refuse(opts, 2, version.reason, [], "verify");
  const entries = inspectTargets(manifest, opts);
  const allPatched = entries.every((entry) => entry.state === "patched");
  const result = baseResult("verify", opts, entries, { dshVersion: version.version, ok: allPatched });
  const lines = entries.map((entry) => "  " + entry.target.id + ": " + entry.state);
  lines.push(allPatched ? "verify: all targets patched" : "verify: not all targets patched (" + summarizeStates(entries) + ")");
  return finish(opts, allPatched ? 0 : 1, result, lines);
}

function cmdApply(opts, manifest) {
  const version = validateRoot(opts.root);
  if (!version.ok) return refuse(opts, 2, version.reason, [], "apply");
  let entries = inspectTargets(manifest, opts);
  if (entries.every((entry) => entry.state === "patched")) {
    const result = baseResult("apply", opts, entries, { dshVersion: version.version, ok: true, status: "already-applied" });
    return finish(opts, 0, result, ["already-applied: all targets are patched"]);
  }
  if (!entries.every((entry) => entry.state === "pristine")) {
    return refuse(opts, 2, "apply requires all targets pristine; found: " + summarizeStates(entries), entries, "apply");
  }
  let built;
  try {
    built = entries.map((entry) => {
      const orig = fs.readFileSync(entry.path);
      if (sha256(orig) !== entry.target.pristineSha) throw new Error("target " + entry.target.id + " changed during preflight");
      return { entry, orig, patched: buildPatched(entry.target, orig) };
    });
  } catch (err) {
    return refuse(opts, 2, "apply anchor check failed: " + err.message, entries, "apply");
  }
  const backupDir = opts.backupDir || path.join(opts.profile, DEFAULT_BACKUP_SUBDIR, utcStamp());
  try {
    const stat = fs.statSync(backupDir);
    if (!stat.isDirectory()) return refuse(opts, 2, "backup path exists and is not a directory: " + backupDir, entries, "apply");
    if (fs.readdirSync(backupDir).length > 0) return refuse(opts, 2, "backup directory exists and is not empty: " + backupDir, entries, "apply");
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }

  let startedWrites = false;
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const createdAt = new Date().toISOString();
    const backupTargets = [];
    for (const item of built) {
      const backupFile = safeId(item.entry.target.id) + ".orig";
      fs.writeFileSync(path.join(backupDir, backupFile), item.orig);
      backupTargets.push({
        id: item.entry.target.id,
        scope: item.entry.target.scope,
        relPath: item.entry.target.relPath,
        path: item.entry.path,
        pristineSha: item.entry.target.pristineSha,
        patchedSha: item.entry.target.patchedSha,
        backupFile,
      });
    }
    const backupManifest = {
      patchId: manifest.patchId,
      packageVersion: manifest.packageVersion,
      dshVersion: manifest.dshVersion,
      createdAt,
      targets: backupTargets,
    };
    fs.writeFileSync(path.join(backupDir, "backup-manifest.json"), JSON.stringify(backupManifest, null, 2) + "\n");
    startedWrites = true;
    for (const item of built) {
      atomicWrite(item.entry.path, item.patched);
    }
    for (const item of built) {
      const actual = sha256(fs.readFileSync(item.entry.path));
      if (actual !== item.entry.target.patchedSha) {
        throw new Error("post-write verification failed for " + item.entry.target.id);
      }
    }
    entries = inspectTargets(manifest, opts);
    const result = baseResult("apply", opts, entries, { dshVersion: version.version, ok: true, status: "applied", backupDir });
    const lines = ["applied: " + entries.length + " targets patched", "backup: " + backupDir, ...entries.map((entry) => "  " + entry.target.id + ": " + entry.state)];
    lines.push("refresh the browser page to activate the updated client bundles");
    return finish(opts, 0, result, lines);
  } catch (err) {
    let restoreError = null;
    if (startedWrites) {
      for (const item of built) {
        try {
          atomicWrite(item.entry.path, item.orig);
        } catch (restoreErr) {
          restoreError = restoreErr;
        }
      }
    }
    let message = "apply failed: " + err.message;
    if (startedWrites) {
      message += restoreError
        ? "; restoring originals also failed: " + restoreError.message
        : "; restored all original files";
    }
    const result = baseResult("apply", opts, inspectTargets(manifest, opts), { dshVersion: version.version, error: message, backupDir });
    return finish(opts, 1, result, [message]);
  }
}

function loadBackupManifest(backupDir) {
  const file = path.join(backupDir, "backup-manifest.json");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error("cannot read backup manifest in " + backupDir + " (" + (err.code || err.message) + ")");
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.targets)) throw new Error("backup manifest is malformed");
  return data;
}

function cmdRollback(opts, manifest) {
  const version = validateRoot(opts.root);
  if (!version.ok) return refuse(opts, 2, version.reason, [], "rollback");
  let entries = inspectTargets(manifest, opts);
  const allPristineNow = entries.every((entry) => entry.state === "pristine");
  let backupDir = opts.backupDir;
  if (!backupDir) {
    const dirs = backupDirsUnder(opts.profile);
    backupDir = dirs.length > 0 ? dirs[0] : null;
  }
  if (!backupDir || !fs.existsSync(backupDir)) {
    if (allPristineNow) {
      const result = baseResult("rollback", opts, entries, { dshVersion: version.version, ok: true, status: "already-pristine" });
      return finish(opts, 0, result, ["already-pristine: all targets already match the pristine SHA"]);
    }
    return refuse(opts, 2, backupDir ? "backup directory not found: " + backupDir : "no backup directory found under " + path.join(opts.profile, DEFAULT_BACKUP_SUBDIR), entries, "rollback");
  }

  let backupManifest;
  try {
    backupManifest = loadBackupManifest(backupDir);
  } catch (err) {
    return refuse(opts, 2, err.message, entries, "rollback");
  }
  const backupById = new Map();
  for (const item of backupManifest.targets) {
    if (item && typeof item.id === "string") backupById.set(item.id, item);
  }
  const restorePlan = [];
  for (const entry of entries) {
    const backupItem = backupById.get(entry.target.id);
    if (!backupItem || typeof backupItem.backupFile !== "string" || !backupItem.backupFile) {
      return refuse(opts, 2, "backup manifest is missing a file for target " + entry.target.id, entries, "rollback");
    }
    if (path.basename(backupItem.backupFile) !== backupItem.backupFile) {
      return refuse(opts, 2, "backup manifest has an unsafe backup file name for target " + entry.target.id, entries, "rollback");
    }
    const backupFile = path.join(backupDir, backupItem.backupFile);
    let data;
    try {
      data = fs.readFileSync(backupFile);
    } catch (err) {
      return refuse(opts, 2, "backup file for target " + entry.target.id + " is unreadable (" + (err.code || err.message) + ")", entries, "rollback");
    }
    if (sha256(data) !== entry.target.pristineSha) {
      return refuse(opts, 2, "backup file for target " + entry.target.id + " does not match pristine SHA", entries, "rollback");
    }
    restorePlan.push({ entry, data });
  }
  const bad = entries.filter((entry) => entry.state !== "pristine" && entry.state !== "patched");
  if (bad.length > 0) {
    return refuse(opts, 2, "rollback refuses targets that are neither pristine nor patched: " + summarizeStates(entries), entries, "rollback");
  }
  if (allPristineNow) {
    const result = baseResult("rollback", opts, entries, { dshVersion: version.version, ok: true, status: "already-pristine", backupDir });
    return finish(opts, 0, result, ["already-pristine: all targets already match the pristine SHA"]);
  }

  const previous = restorePlan.map((item) => ({ entry: item.entry, data: fs.readFileSync(item.entry.path) }));
  try {
    for (const item of restorePlan) atomicWrite(item.entry.path, item.data);
    for (const item of restorePlan) {
      const actual = sha256(fs.readFileSync(item.entry.path));
      if (actual !== item.entry.target.pristineSha) {
        throw new Error("post-restore verification failed for " + item.entry.target.id);
      }
    }
    entries = inspectTargets(manifest, opts);
    const result = baseResult("rollback", opts, entries, { dshVersion: version.version, ok: true, status: "rolled-back", backupDir });
    const lines = ["rolled-back: " + entries.length + " targets restored to pristine", "backup: " + backupDir, ...entries.map((entry) => "  " + entry.target.id + ": " + entry.state)];
    lines.push("refresh the browser page to activate the restored client bundles");
    return finish(opts, 0, result, lines);
  } catch (err) {
    let restoreError = null;
    for (const item of previous) {
      try {
        atomicWrite(item.entry.path, item.data);
      } catch (restoreErr) {
        restoreError = restoreErr;
      }
    }
    const message = "rollback failed: " + err.message + (restoreError ? "; restoring previous state also failed: " + restoreError.message : "; restored previous state");
    return finish(opts, 1, baseResult("rollback", opts, inspectTargets(manifest, opts), { dshVersion: version.version, error: message, backupDir }), [message]);
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error("error: " + err.message);
    console.error(usage());
    return 2;
  }
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  if (!opts.command || !COMMANDS.has(opts.command)) {
    console.error("error: expected one of check, apply, verify, rollback");
    console.error(usage());
    return 2;
  }
  let manifest;
  try {
    manifest = loadManifest(opts.manifest);
  } catch (err) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, command: opts.command, error: err.message }, null, 2));
    } else {
      console.error("refused: " + err.message);
    }
    return 2;
  }
  switch (opts.command) {
    case "check": return cmdCheck(opts, manifest);
    case "verify": return cmdVerify(opts, manifest);
    case "apply": return cmdApply(opts, manifest);
    case "rollback": return cmdRollback(opts, manifest);
    default: return 2;
  }
}

process.exitCode = main();
