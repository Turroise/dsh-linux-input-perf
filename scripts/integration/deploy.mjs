#!/usr/bin/env node
// Install the integration payload under <plugin-patcher>/patches/dsh-slash-at-perf
// (package 0.0.3; DSH 0.4.0-rc.1 / 0.4.0-rc.2) and append an idempotent managed block
// to post-upgrade.sh. Backs up before writing.
// Usage: node deploy.mjs [--plugin-patcher DIR] [--check]
//        node deploy.mjs [--plugin-patcher DIR] --rollback <backup-root>
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PATCH_ID = "dsh-slash-at-perf";
const START = "# >>> dsh-slash-at-perf (slash/@ input perf) >>>";
const END = "# <<< dsh-slash-at-perf <<<";
const argv = process.argv.slice(2);
let pp = null; let check = false;
let rollbackDir = null;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--check") check = true;
  else if (argv[i] === "--plugin-patcher") { pp = argv[i + 1]; i += 1; }
  else if (argv[i] === "--rollback") { rollbackDir = argv[i + 1]; i += 1; }
  else { console.error(`unknown option ${argv[i]}`); process.exit(64); }
}
if (rollbackDir !== null && (rollbackDir === undefined || rollbackDir.startsWith("--"))) { console.error("missing value for --rollback"); process.exit(64); }
pp = path.resolve(pp ?? process.env.DSH_PLUGIN_PATCHER ?? path.join(process.env.HOME ?? "/root", ".dsh", "plugin-patcher"));
const postUpgrade = path.join(pp, "post-upgrade.sh");
const targetDir = path.join(pp, "patches", PATCH_ID);
const payloadDir = path.join(HERE, "payload");
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
const backupRoot = path.join(pp, "backups", `${PATCH_ID}-deploy-${now}`);
function fail(msg) { console.error(`deploy: ${msg}`); process.exit(2); }
if (rollbackDir !== null) {
  const backup = path.resolve(rollbackDir);
  if (!fs.existsSync(backup)) fail(`rollback backup directory not found: ${backup}`);
  const orig = path.join(backup, "post-upgrade.sh.orig");
  if (!fs.existsSync(orig)) fail(`rollback backup lacks post-upgrade.sh.orig: ${backup}`);
  const origText = fs.readFileSync(orig, "utf8");
  const checkTmp = path.join(backup, `.post-upgrade-check-${process.pid}.sh`);
  fs.writeFileSync(checkTmp, origText);
  const chkOrig = spawnSync("bash", ["-n", checkTmp], { encoding: "utf8" });
  fs.unlinkSync(checkTmp);
  if (chkOrig.status !== 0) fail(`bash -n failed on backed-up post-upgrade.sh: ${chkOrig.stderr}`);
  const backupPatch = path.join(backup, "patches", PATCH_ID);
  const report = { pluginPatcher: pp, targetDir, backupRoot: backup, restoredPostUpgrade: false, restoredPayload: false, removedPayload: false };
  fs.mkdirSync(path.dirname(postUpgrade), { recursive: true });
  const tmp = `${postUpgrade}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, origText);
  fs.chmodSync(tmp, fs.existsSync(postUpgrade) ? (fs.statSync(postUpgrade).mode & 0o777) : 0o755);
  fs.renameSync(tmp, postUpgrade);
  report.restoredPostUpgrade = true;
  if (fs.existsSync(backupPatch)) {
    fs.mkdirSync(path.join(pp, "patches"), { recursive: true });
    const stage = path.join(pp, "patches", `.${PATCH_ID}.rollback-${process.pid}`);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.cpSync(backupPatch, stage, { recursive: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stage, targetDir);
    report.restoredPayload = true;
  } else {
    fs.rmSync(targetDir, { recursive: true, force: true });
    report.removedPayload = true;
  }
  console.log(JSON.stringify({ ...report, status: "rolled-back" }, null, 2));
  process.exit(0);
}
if (!fs.existsSync(postUpgrade)) fail(`post-upgrade.sh not found: ${postUpgrade}`);
if (!fs.existsSync(path.join(payloadDir, "manifest.json"))) fail("payload manifest missing; run build_payload.mjs first");
const manifest = JSON.parse(fs.readFileSync(path.join(payloadDir, "manifest.json"), "utf8"));
for (const [rel, expected] of Object.entries(manifest.files)) {
  const f = path.join(payloadDir, rel);
  if (!fs.existsSync(f)) fail(`payload missing ${rel}`);
  const got = sha(f);
  if (got !== expected) fail(`payload hash mismatch ${rel}: ${got}`);
}
function listFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".state" || e.name === "backups") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out); else out.push(path.relative(base, p));
  }
  return out;
}
const srcFiles = [["apply.mjs", path.join(HERE, "apply.mjs")], ...listFiles(payloadDir).map((rel) => [path.posix.join("payload", rel.split(path.sep).join("/")), path.join(payloadDir, rel)])];
const targetFiles = listFiles(targetDir);
let patchSame = targetFiles.length === srcFiles.length;
if (patchSame) {
  for (const [rel, src] of srcFiles) {
    const dst = path.join(targetDir, rel);
    if (!fs.existsSync(dst) || sha(dst) !== sha(src)) { patchSame = false; break; }
  }
}
const hookBlock = [
  START,
  "# 幂等重放 slash/@ 输入性能补丁；仅当 DSH 版本=0.4.0-rc.1/0.4.0-rc.2 且目标 SHA 匹配时应用，版本/SHA 不匹配拒绝盲打。",
  "if [ -f \"$DIR/patches/dsh-slash-at-perf/apply.mjs\" ]; then",
  "  echo \"-- slash/@ 输入性能补丁（幂等，版本/SHA 校验）:\"",
  "  _slash_perf_root=\"${DSH_ROOT:-$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh}\"",
  "  _slash_perf_apply=\"$DIR/patches/dsh-slash-at-perf/apply.mjs\"",
  "  _slash_perf_profile=\"$DSH_HOME_DIR/profiles/web/cordis.patch.yml\"",
  "  if [ \"$MODE\" = check ]; then",
  "    _slash_perf_out=$(node \"$_slash_perf_apply\" check --root \"$_slash_perf_root\" --profile \"$_slash_perf_profile\" 2>&1)",
  "    _slash_perf_rc=$?",
  "    if [ -n \"$_slash_perf_out\" ]; then echo \"$_slash_perf_out\" | sed 's/^/   /'; fi",
  "    if [ \"$_slash_perf_rc\" -ne 0 ]; then echo \"   WARN slash/@ 输入性能补丁状态异常（--check 未写盘）\"; fi",
  "  else",
  "    _slash_perf_out=$(node \"$_slash_perf_apply\" hook --root \"$_slash_perf_root\" --profile \"$_slash_perf_profile\" --backup-dir \"$DIR/backups/dsh-slash-at-perf-$(date +%Y%m%d-%H%M%S)\" 2>&1)",
  "    _slash_perf_rc=$?",
  "    if [ -n \"$_slash_perf_out\" ]; then echo \"$_slash_perf_out\" | sed 's/^/   /'; fi",
  "    if [ \"$_slash_perf_rc\" -ne 0 ]; then",
  "      echo \"   FAIL slash/@ 输入性能补丁未应用（版本或 SHA 不匹配，或目标状态未知）；未盲打，需人工重新移植\"",
  "      perf_rc=2",
  "    fi",
  "  fi",
  "else",
  "  echo \"   SKIP 缺少 $DIR/patches/dsh-slash-at-perf/apply.mjs\"",
  "fi",
  END,
].join("\n");
const original = fs.readFileSync(postUpgrade, "utf8");
let updated = original;
const sIdx = original.indexOf(START);
const eIdx = original.indexOf(END);
if (sIdx >= 0 || eIdx >= 0) {
  if (sIdx < 0 || eIdx < 0 || eIdx < sIdx) fail("post-upgrade.sh has a partial dsh-slash-at-perf managed block");
  const blockEnd = eIdx + END.length;
  updated = original.slice(0, sIdx) + hookBlock + original.slice(blockEnd);
} else {
  const exitLine = 'exit "${perf_rc:-0}"';
  const pos = original.lastIndexOf(exitLine);
  if (pos < 0) fail(`cannot find final ${exitLine} in post-upgrade.sh`);
  updated = original.slice(0, pos) + hookBlock + "\n\n" + original.slice(pos);
}
const hookSame = updated === original;
const report = { pluginPatcher: pp, targetDir, patchSame, hookSame, check, backupRoot: null };
if (check) { console.log(JSON.stringify({ ...report, wouldWrite: !patchSame || !hookSame }, null, 2)); process.exit(0); }
if (patchSame && hookSame) { console.log(JSON.stringify({ ...report, status: "already-installed" }, null, 2)); process.exit(0); }
fs.mkdirSync(backupRoot, { recursive: true });
report.backupRoot = backupRoot;
if (!patchSame) {
  if (fs.existsSync(targetDir)) {
    fs.cpSync(targetDir, path.join(backupRoot, "patches", PATCH_ID), { recursive: true });
  }
  const stage = path.join(pp, "patches", `.${PATCH_ID}.stage-${process.pid}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(path.join(HERE, "apply.mjs"), path.join(stage, "apply.mjs"));
  fs.mkdirSync(path.join(stage, "payload"), { recursive: true });
  for (const [rel, src] of srcFiles) {
    if (rel === "apply.mjs") continue;
    const dst = path.join(stage, "payload", ...rel.split("/").slice(1));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o755);
  }
  fs.chmodSync(path.join(stage, "apply.mjs"), 0o755);
  // preserve runtime state pointer if the deployed copy already had one
  const oldState = path.join(targetDir, ".state");
  const newState = path.join(stage, ".state");
  if (fs.existsSync(oldState)) fs.cpSync(oldState, newState, { recursive: true });
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.renameSync(stage, targetDir);
}
if (!hookSame) {
  fs.writeFileSync(path.join(backupRoot, "post-upgrade.sh.orig"), original);
  const tmp = `${postUpgrade}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, updated);
  fs.chmodSync(tmp, fs.statSync(postUpgrade).mode & 0o777);
  const chk = spawnSync("bash", ["-n", tmp], { encoding: "utf8" });
  if (chk.status !== 0) { fs.unlinkSync(tmp); fail(`bash -n failed on updated post-upgrade.sh: ${chk.stderr}`); }
  fs.renameSync(tmp, postUpgrade);
}
fs.writeFileSync(path.join(backupRoot, "deploy-manifest.json"), JSON.stringify({ ...report, status: "installed", installedAt: new Date().toISOString(), payloadManifest: manifest }, null, 2) + "\n");
console.log(JSON.stringify({ ...report, status: "installed" }, null, 2));
