#!/usr/bin/env node
// Replayable apply/revert tool for the host-side file-reference-local patch and
// the matching cordis.patch.yml config fragment (package 0.0.3; DSH 0.4.0-rc.1 / 0.4.0-rc.2).
//
// Usage:
//   node scripts/host/apply_host_patch.mjs check  --lib <.../lib/index.js> [--profile-patch <cordis.patch.yml>]
//   node scripts/host/apply_host_patch.mjs apply  --lib <.../lib/index.js> [--profile-patch <cordis.patch.yml>] [--backup-dir <dir>]
//   node scripts/host/apply_host_patch.mjs revert --lib <.../lib/index.js> [--profile-patch <cordis.patch.yml>]
//
// The lib patch is a full-file replacement payload with pinned SHA-256 on both
// the pristine and patched sides. Config is appended as a marker-delimited
// block; revert removes only that block. Backups and a manifest are written
// before any mutation when --backup-dir (or the default backups/host-<stamp>)
// is used. Nothing is modified unless apply/revert is explicitly requested.
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const PRISTINE_FILE = path.join(here, "pristine-lib-index.js");
const PATCHED_FILE = path.join(here, "patched-lib-index.js");
const FRAGMENT_FILE = path.join(here, "config-file-reference-local.patch.yml");
const PRISTINE_SHA = "11e2560e632a3d12afd31887df634e38dc0f28c87787acdad01c3e95aedc2dc0";
const PATCHED_SHA = "6382df236acdaa63fee29cd95f93078ffc085369942720810e8e0a59e1bb775f";
const SUPPORTED_DSH_VERSIONS = ["0.4.0-rc.1", "0.4.0-rc.2"];
// v0.0.1 patched lib bytes: recognized only so an existing v0.0.1 install can be
// upgraded in place (with backup) or reverted to the pinned pristine payload.
const LEGACY_PATCHED_SHAS = new Set(["02198e6f16f4f6d82a0c68a0ab759d0b7e7cc27ab3d34aa960ce8e3f6f3fa5d5"]);
const START_MARK = "# >>> file-reference-local-perf (dsh-slash-at-perf) >>>";
const END_MARK = "# <<< file-reference-local-perf (dsh-slash-at-perf) <<<";

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const sha256File = (file) => sha256(fs.readFileSync(file));
function fail(message) {
  process.stderr.write(`apply_host_patch: ${message}\n`);
  process.exit(2);
}
function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (!key.startsWith("--")) fail(`unexpected argument ${key}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for ${key}`);
    options[key.slice(2)] = value;
    i += 1;
  }
  if (!["check", "apply", "revert"].includes(command)) fail("first argument must be check, apply, or revert");
  if (!options.lib) fail("--lib <path-to-dsh-file-reference-local/lib/index.js> is required");
  return options;
}
function readFragment() {
  const raw = fs.readFileSync(FRAGMENT_FILE, "utf8").trimEnd();
  return raw + "\n";
}
function readJsonIfPresent(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { fail(`cannot parse ${file}: ${error instanceof Error ? error.message : String(error)}`); }
}
function assertSupportedDshVersion(target) {
  const dir = path.dirname(target);
  const pkg = readJsonIfPresent(path.resolve(dir, "..", "package.json"));
  if (pkg && pkg.name === "@deepseek-ai/dsh-file-reference-local" && !SUPPORTED_DSH_VERSIONS.includes(pkg.version)) {
    fail(`unsupported @deepseek-ai/dsh-file-reference-local version ${pkg.version}; patch supports ${SUPPORTED_DSH_VERSIONS.join(", ")}`);
  }
  const rootPkg = readJsonIfPresent(path.resolve(dir, "..", "..", "..", "..", "package.json"));
  if (rootPkg && rootPkg.name === "@deepseek-ai/dsh" && !SUPPORTED_DSH_VERSIONS.includes(rootPkg.version)) {
    fail(`unsupported DSH version ${rootPkg.version}; patch supports ${SUPPORTED_DSH_VERSIONS.join(", ")}`);
  }
}
function managedBlock() {
  return `${START_MARK}\n${readFragment()}${END_MARK}\n`;
}
function validateYaml(text, label) {
  try {
    const require = createRequire(path.join(here, "apply_host_patch.mjs"));
    const yaml = require("js-yaml");
    return yaml.load(text);
  } catch (error) {
    process.stderr.write(`apply_host_patch: YAML validation skipped for ${label}: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  }
}
function assertPayloadIntegrity() {
  const pristine = sha256File(PRISTINE_FILE);
  const patched = sha256File(PATCHED_FILE);
  if (pristine !== PRISTINE_SHA) fail(`pristine payload hash mismatch: ${pristine}`);
  if (patched !== PATCHED_SHA) fail(`patched payload hash mismatch: ${patched}`);
}
function backupTargets(options, stamp) {
  const backupDir = options["backup-dir"] ?? path.resolve(here, "..", "..", "backups", `host-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const manifest = { createdAt: new Date().toISOString(), command: options.command, targets: [] };
  return { backupDir, manifest };
}
function writeAtomic(target, text, mode) {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.host-patch-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(temp, text, typeof mode === "number" ? { mode } : undefined);
  if (typeof mode === "number") fs.chmodSync(temp, mode);
  fs.renameSync(temp, target);
}
function libStatus(target) {
  if (!fs.existsSync(target)) fail(`lib target not found: ${target}`);
  const sha = sha256File(target);
  if (sha === PRISTINE_SHA) return "pristine";
  if (sha === PATCHED_SHA) return "patched";
  if (LEGACY_PATCHED_SHAS.has(sha)) return "legacy_patched";
  fail(`unexpected lib target hash ${sha}; refusing to touch it (expected pristine ${PRISTINE_SHA}, patched ${PATCHED_SHA}, or a known legacy patched hash)`);
}
function findBlock(text) {
  const start = text.indexOf(START_MARK);
  const end = text.indexOf(END_MARK);
  if (start < 0 && end < 0) return null;
  if (start < 0 || end < 0 || end < start) fail("profile patch has a partial managed block; repair manually");
  let blockEnd = end + END_MARK.length;
  if (text[blockEnd] === "\n") blockEnd += 1;
  return { start, end: blockEnd };
}
function hasExistingEntry(text) {
  return /(?:^|\n)- id:\s*file-reference-local\s*(?:\n|$)/.test(text);
}
function handleLib(options, backup) {
  const target = path.resolve(options.lib);
  assertSupportedDshVersion(target);
  const status = libStatus(target);
  const before = fs.readFileSync(target);
  const beforeSha = sha256(before);
  const mode = fs.statSync(target).mode & 0o777;
  if (options.command === "check") {
    return { target, status };
  }
  if (options.command === "apply") {
    if (status === "patched") return { target, status: "already_patched", sha256: beforeSha };
    if (backup) {
      const backupFile = path.join(backup.backupDir, "lib-index.js.orig");
      fs.writeFileSync(backupFile, before);
      backup.manifest.targets.push({ kind: "lib-index.js", path: target, beforeSha, backup: backupFile });
    }
    const payload = fs.readFileSync(PATCHED_FILE);
    writeAtomic(target, payload, mode);
    const afterSha = sha256File(target);
    if (afterSha !== PATCHED_SHA) fail(`post-apply hash mismatch: ${afterSha}`);
    const check = spawnSync(process.execPath, ["--check", target], { encoding: "utf8" });
    if (check.status !== 0) fail(`node --check failed on patched lib: ${check.stderr}`);
    return status === "legacy_patched"
      ? { target, status: "upgraded", beforeStatus: status, beforeSha, sha256: afterSha }
      : { target, status: "applied", beforeSha, sha256: afterSha };
  }
  if (status === "pristine") return { target, status: "already_pristine", sha256: beforeSha };
  writeAtomic(target, fs.readFileSync(PRISTINE_FILE), mode);
  const afterSha = sha256File(target);
  if (afterSha !== PRISTINE_SHA) fail(`post-revert hash mismatch: ${afterSha}`);
  return { target, status: "reverted", beforeSha, sha256: afterSha };
}
function handleProfile(options, backup) {
  if (!options["profile-patch"]) return null;
  const target = path.resolve(options["profile-patch"]);
  if (!fs.existsSync(target)) fail(`profile patch not found: ${target}`);
  const text = fs.readFileSync(target, "utf8");
  const block = managedBlock();
  const existing = findBlock(text);
  if (options.command === "check") {
    return { target, status: existing ? "managed_block_present" : "no_managed_block", existingEntry: !existing && hasExistingEntry(text) };
  }
  if (options.command === "apply") {
    if (existing) {
      if (text.slice(existing.start, existing.end) === block) return { target, status: "already_applied", sha256: sha256(text) };
      if (backup) {
        const backupFile = path.join(backup.backupDir, "cordis.patch.yml.orig");
        fs.writeFileSync(backupFile, text);
        backup.manifest.targets.push({ kind: "cordis.patch.yml", path: target, beforeSha: sha256(text), backup: backupFile });
      }
      const updated = text.slice(0, existing.start) + block + text.slice(existing.end);
      validateYaml(updated, target);
      writeAtomic(target, updated);
      return { target, status: "updated_managed_block", sha256: sha256(updated) };
    }
    if (hasExistingEntry(text)) fail("profile patch already has a file-reference-local entry outside the managed block; merge the fragment manually");
    if (backup) {
      const backupFile = path.join(backup.backupDir, "cordis.patch.yml.orig");
      fs.writeFileSync(backupFile, text);
      backup.manifest.targets.push({ kind: "cordis.patch.yml", path: target, beforeSha: sha256(text), backup: backupFile });
    }
    const prefix = text.length === 0 ? "" : text.endsWith("\n") ? text : text + "\n";
    const updated = prefix + block;
    const parsed = validateYaml(updated, target);
    if (parsed !== undefined) {
      const entry = Array.isArray(parsed) && parsed.find((item) => item && item.id === "file-reference-local");
      if (!entry || entry.config?.maxEntries !== 8000 || entry.config?.gitAware !== true || entry.config?.excludedDirectories?.length !== 24) {
        fail("appended config did not parse to the expected file-reference-local entry");
      }
    }
    writeAtomic(target, updated);
    return { target, status: "applied", sha256: sha256(updated) };
  }
  if (!existing) return { target, status: "already_absent", sha256: sha256(text) };
  const updated = text.slice(0, existing.start) + text.slice(existing.end);
  writeAtomic(target, updated);
  return { target, status: "reverted", sha256: sha256(updated) };
}
function main() {
  const options = parseArgs(process.argv.slice(2));
  assertPayloadIntegrity();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
  const backup = options.command === "apply" ? backupTargets(options, stamp) : null;
  const result = { command: options.command, lib: handleLib(options, backup), profile: handleProfile(options, backup) };
  if (backup && backup.manifest.targets.length > 0) {
    fs.writeFileSync(path.join(backup.backupDir, "manifest.json"), JSON.stringify(backup.manifest, null, 2) + "\n");
    result.backupDir = backup.backupDir;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
main();
