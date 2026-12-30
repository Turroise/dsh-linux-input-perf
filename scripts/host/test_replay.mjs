#!/usr/bin/env node
// End-to-end replay test for apply_host_patch.mjs on temporary copies only.
// Never touches the real installed lib or real profile.
// Usage: node test_replay.mjs [--lib <pristine installed lib/index.js>] [--profile <cordis.patch.yml>] [--out <json>]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const defaultDshRoot = process.env.DSH_ROOT || path.join(os.homedir(), ".npm-global", "lib", "node_modules", "@deepseek-ai", "dsh");
const sourceLib = arg("--lib", path.join(defaultDshRoot, "node_modules", "@deepseek-ai", "dsh-file-reference-local", "lib", "index.js"));
const profileArg = arg("--profile", "");
const defaultProfile = process.env.DSH_PROFILE_PATCH || path.join(os.homedir(), ".dsh", "profiles", "web", "cordis.patch.yml");
if (!fs.existsSync(sourceLib)) {
  console.error(`test_replay: lib not found: ${sourceLib} (pass --lib <path> or set DSH_ROOT)`);
  process.exit(2);
}
const sourceProfile = profileArg || (fs.existsSync(defaultProfile) ? defaultProfile : "");
const outPath = arg("--out", "");
const script = path.join(here, "apply_host_patch.mjs");
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

function run(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  assert.equal(result.status, expectedStatus, `expected exit ${expectedStatus}, got ${result.status}: ${result.stderr}`);
  return result.status === 0 ? JSON.parse(result.stdout) : result;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "host-patch-replay-test-"));
const summary = { tmp, sourceLib, sourceProfile, checks: [] };
try {
  const libCopy = path.join(tmp, "lib", "index.js");
  const profileCopy = path.join(tmp, "profile", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(libCopy), { recursive: true });
  fs.mkdirSync(path.dirname(profileCopy), { recursive: true });
  fs.copyFileSync(sourceLib, libCopy);
  if (sourceProfile) fs.copyFileSync(sourceProfile, profileCopy);
  else fs.writeFileSync(profileCopy, "");
  const origLib = fs.readFileSync(libCopy);
  const origProfile = fs.readFileSync(profileCopy);

  let r = run(["check", "--lib", libCopy, "--profile-patch", profileCopy]);
  assert.equal(r.lib.status, "pristine");
  assert.equal(r.profile.status, "no_managed_block");
  summary.checks.push("check pristine");

  r = run(["apply", "--lib", libCopy, "--profile-patch", profileCopy, "--backup-dir", path.join(tmp, "backup")]);
  assert.equal(r.lib.status, "applied");
  assert.equal(r.lib.sha256, "6382df236acdaa63fee29cd95f93078ffc085369942720810e8e0a59e1bb775f");
  assert.equal(r.profile.status, "applied");
  assert.equal(sha256(fs.readFileSync(path.join(r.backupDir, "lib-index.js.orig"))), sha256(origLib));
  assert.equal(sha256(fs.readFileSync(path.join(r.backupDir, "cordis.patch.yml.orig"))), sha256(origProfile));
  assert.ok(fs.existsSync(path.join(r.backupDir, "manifest.json")));
  summary.checks.push("apply lib+profile with backups");

  const profileText = fs.readFileSync(profileCopy, "utf8");
  let yaml = null;
  for (const basePath of [path.join(here, "x.js"), path.join(defaultDshRoot, "package.json")]) {
    try { yaml = createRequire(basePath)("js-yaml"); break; } catch { /* try the next resolution root */ }
  }
  if (yaml) {
    const parsed = yaml.load(profileText);
    const entry = parsed.find((item) => item && item.id === "file-reference-local");
    assert.equal(entry.config.maxEntries, 8000);
    assert.equal(entry.config.maxResults, 20);
    assert.equal(entry.config.gitAware, true);
    assert.equal(entry.config.excludedDirectories.length, 24);
    assert.ok(entry.config.excludedDirectories.includes("node_modules"));
    assert.ok(entry.config.excludedDirectories.includes(".cache"));
    assert.ok(!entry.config.excludedDirectories.includes(".dsh"));
  } else {
    assert.ok(profileText.includes("maxEntries: 8000"));
    assert.ok(profileText.includes("gitAware: true"));
    assert.ok(profileText.includes("- .cache"));
    assert.ok(!profileText.includes("- .dsh\n"));
  }
  summary.checks.push("yaml parse + expected config");

  r = run(["apply", "--lib", libCopy, "--profile-patch", profileCopy, "--backup-dir", path.join(tmp, "backup2")]);
  assert.equal(r.lib.status, "already_patched");
  assert.equal(r.profile.status, "already_applied");
  summary.checks.push("idempotent second apply");

  r = run(["revert", "--lib", libCopy, "--profile-patch", profileCopy]);
  assert.equal(r.lib.sha256, "11e2560e632a3d12afd31887df634e38dc0f28c87787acdad01c3e95aedc2dc0");
  assert.equal(r.profile.status, "reverted");
  assert.equal(sha256(fs.readFileSync(libCopy)), sha256(origLib), "lib restored byte-exact");
  assert.equal(sha256(fs.readFileSync(profileCopy)), sha256(origProfile), "profile restored byte-exact");
  summary.checks.push("revert byte-exact");

  r = run(["revert", "--lib", libCopy, "--profile-patch", profileCopy]);
  assert.equal(r.lib.status, "already_pristine");
  assert.equal(r.profile.status, "already_absent");
  summary.checks.push("idempotent second revert");

  fs.writeFileSync(libCopy, "// tampered\n");
  const failed = run(["apply", "--lib", libCopy], 2);
  assert.match(failed.stderr, /unexpected lib target hash/);
  summary.checks.push("unknown lib hash refused");

  summary.ok = true;
  summary.output = JSON.stringify(summary, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, summary.output + "\n");
  }
  process.stdout.write(summary.output + "\n");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
