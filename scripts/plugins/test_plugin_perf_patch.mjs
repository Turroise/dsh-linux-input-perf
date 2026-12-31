#!/usr/bin/env node
// Self-contained test for the optional plugin/layout DOM performance patch.
// Builds a temporary fake DSH root/profile with synthetic target files using the
// real manifest replacements, then exercises check/apply/verify/rollback and
// guards. Optionally verifies the shipped manifest against real backup files
// passed via --source-dir or PLUGIN_PERF_BACKUP_DIR (read-only).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APPLY = path.join(HERE, "apply_plugin_perf_patch.mjs");
const REAL_MANIFEST = path.join(HERE, "manifest.json");

let checks = 0;
function check(condition, name) {
  checks += 1;
  if (!condition) {
    console.error("FAIL: " + name);
    process.exit(1);
  }
  console.log("ok " + checks + " - " + name);
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function runCli(args) {
  return spawnSync(process.execPath, [APPLY, ...args], { encoding: "utf8" });
}

function applyReplacements(text, replacements) {
  let out = text;
  for (const rep of replacements) {
    const parts = out.split(rep.old);
    if (parts.length - 1 !== 1) throw new Error("anchor count " + (parts.length - 1));
    out = parts[0] + rep.new + parts.slice(1).join(rep.old);
  }
  return out;
}

function parseSourceArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--source-dir") return argv[i + 1] ? path.resolve(argv[i + 1]) : null;
    if (argv[i].startsWith("--source-dir=")) return path.resolve(argv[i].slice("--source-dir=".length));
  }
  return process.env.PLUGIN_PERF_BACKUP_DIR ? path.resolve(process.env.PLUGIN_PERF_BACKUP_DIR) : null;
}

function syntheticPristine(target) {
  const chunks = ["SYNTHETIC PRISTINE " + target.id + "\n"];
  target.replacements.forEach((rep, index) => {
    chunks.push("<<<BEGIN " + index + ">>>\n" + rep.old + "\n<<<END " + index + ">>>\n");
  });
  chunks.push("SYNTHETIC FOOTER " + target.id + "\n");
  return chunks.join("");
}

function targetPath(target, root, profile) {
  return target.scope === "root"
    ? path.join(root, ...target.relPath.split("/"))
    : path.join(profile, ...target.relPath.split("/"));
}

function writeFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function listBackupDirs(profile) {
  const base = path.join(profile, ".plugin-perf-patch", "backups");
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(base, entry.name)).sort();
}

function main() {
  const sourceDir = parseSourceArg(process.argv.slice(2));
  const realManifest = JSON.parse(fs.readFileSync(REAL_MANIFEST, "utf8"));
  check(realManifest.patchId === "dsh-input-dom-perf" && realManifest.packageVersion === "0.0.3" && realManifest.dshVersion === "0.4.0-rc.2", "shipped manifest header pins patch/version/dshVersion");
  check(Array.isArray(realManifest.targets) && realManifest.targets.length === 3, "shipped manifest has exactly 3 targets");

  const synthetic = {
    patchId: realManifest.patchId,
    packageVersion: realManifest.packageVersion,
    dshVersion: realManifest.dshVersion,
    targets: realManifest.targets.map((target) => {
      const pristine = syntheticPristine(target);
      const patched = applyReplacements(pristine, target.replacements);
      return {
        id: target.id,
        scope: target.scope,
        relPath: target.relPath,
        pristineSha: sha256(pristine),
        patchedSha: sha256(patched),
        replacements: target.replacements,
      };
    }),
  };
  const syntheticText = new Map();
  const syntheticPatchedText = new Map();
  for (const target of synthetic.targets) {
    const pristine = syntheticPristine(target);
    syntheticText.set(target.id, pristine);
    syntheticPatchedText.set(target.id, applyReplacements(pristine, target.replacements));
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-perf-test-"));
  const root = path.join(tmp, "dsh-root");
  const profile = path.join(tmp, "profile");
  const manifestPath = path.join(tmp, "manifest.json");
  let failed = false;
  try {
    writeFile(path.join(root, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.4.0-rc.2" }, null, 2) + "\n");
    fs.writeFileSync(manifestPath, JSON.stringify(synthetic, null, 2) + "\n");
    const allTargets = synthetic.targets.map((target) => ({ target, file: targetPath(target, root, profile) }));
    const writeState = (state) => {
      for (const item of allTargets) {
        const text = state === "patched" ? syntheticPatchedText.get(item.target.id) : syntheticText.get(item.target.id);
        writeFile(item.file, text);
      }
    };
    const readAll = () => new Map(allTargets.map((item) => [item.target.id, fs.readFileSync(item.file)]));
    const snapshot = (map) => allTargets.map((item) => [item.target.id, sha256(map.get(item.target.id))]);
    const baseArgs = ["--root", root, "--profile", profile, "--manifest", manifestPath];

    writeState("pristine");

    // 1) check pristine
    let res = runCli(["check", ...baseArgs]);
    check(res.status === 0 && /all pristine/.test(res.stdout), "check reports pristine with exit 0");

    // JSON mode is well-formed
    res = runCli(["check", ...baseArgs, "--json"]);
    let parsed = null;
    try { parsed = JSON.parse(res.stdout); } catch (err) { parsed = null; }
    check(res.status === 0 && parsed && parsed.ok === true && parsed.targets.length === 3, "check --json returns parseable ok summary");

    // 2) verify fails on pristine
    res = runCli(["verify", ...baseArgs]);
    check(res.status === 1 && /not all targets patched/.test(stderrOrStdout(res)), "verify fails on pristine with exit 1");

    // 3) apply -> applied
    res = runCli(["apply", ...baseArgs]);
    check(res.status === 0 && /applied: 3 targets patched/.test(res.stdout), "apply patches all targets with exit 0");
    let current = readAll();
    check(allTargets.every((item) => current.get(item.target.id).equals(Buffer.from(syntheticPatchedText.get(item.target.id)))), "patched target files equal synthetic patched text");

    // 4) backups exist and match pristine
    const backupsAfterApply = listBackupDirs(profile);
    check(backupsAfterApply.length === 1, "apply creates one timestamped backup directory");
    const backupDir = backupsAfterApply[0];
    const backupManifestPath = path.join(backupDir, "backup-manifest.json");
    check(fs.existsSync(backupManifestPath), "backup-manifest.json exists");
    const backupManifest = JSON.parse(fs.readFileSync(backupManifestPath, "utf8"));
    check(backupManifest.patchId === "dsh-input-dom-perf" && Array.isArray(backupManifest.targets) && backupManifest.targets.length === 3 && typeof backupManifest.createdAt === "string", "backup manifest records patch id, targets, timestamp");
    check(backupManifest.targets.every((entry) => {
      const file = path.join(backupDir, entry.backupFile);
      return fs.existsSync(file) && sha256(fs.readFileSync(file)) === entry.pristineSha;
    }), "backup files exist and match pristine SHA");

    // 5) idempotent second apply
    res = runCli(["apply", ...baseArgs]);
    check(res.status === 0 && /already-applied/.test(res.stdout), "second apply returns already-applied with exit 0");
    check(listBackupDirs(profile).length === 1, "already-applied does not create another backup directory");

    // 6) verify passes
    res = runCli(["verify", ...baseArgs]);
    check(res.status === 0 && /all targets patched/.test(res.stdout), "verify passes after apply");

    // 7) rollback restores byte-exact
    res = runCli(["rollback", ...baseArgs]);
    check(res.status === 0 && /rolled-back/.test(res.stdout), "rollback restores pristine with exit 0");
    current = readAll();
    check(allTargets.every((item) => current.get(item.target.id).equals(Buffer.from(syntheticText.get(item.target.id)))), "rollback restores byte-exact pristine files");

    // 8) idempotent second rollback
    res = runCli(["rollback", ...baseArgs]);
    check(res.status === 0 && /already-pristine/.test(res.stdout), "second rollback returns already-pristine with exit 0");

    // 9) mixed state apply refused with zero writes
    const mixedTarget = allTargets[0];
    writeFile(mixedTarget.file, syntheticPatchedText.get(mixedTarget.target.id));
    const beforeMixed = snapshot(readAll());
    const mixedBackupDir = path.join(tmp, "mixed-backup");
    res = runCli(["apply", ...baseArgs, "--backup-dir", mixedBackupDir]);
    check(res.status === 2 && /requires all targets pristine/.test(stderrOrStdout(res)), "mixed state apply is refused with exit 2");
    check(!fs.existsSync(mixedBackupDir), "refused mixed apply creates no backup directory");
    check(JSON.stringify(snapshot(readAll())) === JSON.stringify(beforeMixed), "refused mixed apply writes nothing");
    writeState("pristine");

    // 10) unknown hash refused
    const unknownTarget = allTargets[1];
    writeFile(unknownTarget.file, "tampered unknown content\n");
    const beforeUnknown = snapshot(readAll());
    res = runCli(["apply", ...baseArgs, "--backup-dir", path.join(tmp, "unknown-backup")]);
    check(res.status === 2 && /requires all targets pristine|unknown/.test(res.stderr), "unknown hash apply is refused with exit 2");
    check(JSON.stringify(snapshot(readAll())) === JSON.stringify(beforeUnknown), "refused unknown-hash apply writes nothing");
    res = runCli(["check", ...baseArgs]);
    check(res.status === 1, "check exits 1 on unknown hash");
    writeState("pristine");

    // 11) wrong DSH version refused
    const pkgFile = path.join(root, "package.json");
    const goodPkg = fs.readFileSync(pkgFile);
    fs.writeFileSync(pkgFile, JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.4.0-rc.1" }, null, 2) + "\n");
    const beforeWrongVersion = snapshot(readAll());
    const wrongVersionBackup = path.join(tmp, "wrong-version-backup");
    res = runCli(["apply", ...baseArgs, "--backup-dir", wrongVersionBackup]);
    check(res.status === 2 && /not supported|requires 0\.4\.0-rc\.2/.test(res.stderr), "wrong DSH version is refused with exit 2");
    check(!fs.existsSync(wrongVersionBackup), "wrong DSH version creates no backup directory");
    check(JSON.stringify(snapshot(readAll())) === JSON.stringify(beforeWrongVersion), "wrong DSH version writes nothing");
    res = runCli(["check", ...baseArgs]);
    check(res.status === 2, "check also refuses wrong DSH version with exit 2");
    fs.writeFileSync(pkgFile, goodPkg);

    // 12) tampered backup rollback refused with zero writes
    const tamperBackupDir = path.join(tmp, "tamper-backup");
    res = runCli(["apply", ...baseArgs, "--backup-dir", tamperBackupDir]);
    check(res.status === 0 && fs.existsSync(path.join(tamperBackupDir, "backup-manifest.json")), "explicit --backup-dir apply succeeds");
    const tamperManifest = JSON.parse(fs.readFileSync(path.join(tamperBackupDir, "backup-manifest.json"), "utf8"));
    const tamperEntry = tamperManifest.targets[0];
    const tamperFile = path.join(tamperBackupDir, tamperEntry.backupFile);
    const tamperOriginal = fs.readFileSync(tamperFile);
    fs.writeFileSync(tamperFile, "corrupted backup bytes\n");
    const beforeTamperRollback = snapshot(readAll());
    res = runCli(["rollback", ...baseArgs, "--backup-dir", tamperBackupDir]);
    check(res.status === 2 && /does not match pristine SHA/.test(res.stderr), "tampered backup rollback is refused with exit 2");
    check(JSON.stringify(snapshot(readAll())) === JSON.stringify(beforeTamperRollback), "refused tampered-backup rollback writes nothing");
    fs.writeFileSync(tamperFile, tamperOriginal);
    res = runCli(["rollback", ...baseArgs, "--backup-dir", tamperBackupDir]);
    check(res.status === 0 && /rolled-back/.test(res.stdout), "restored backup rolls back successfully");
    writeState("pristine");

    if (sourceDir && fs.existsSync(sourceDir)) {
      for (const target of realManifest.targets) {
        const candidates = [
          path.join(sourceDir, target.id, "client.js.orig"),
          path.join(sourceDir, target.id, "lib", "client.js.orig"),
        ];
        let found = candidates.find((file) => fs.existsSync(file));
        if (!found) {
          const stack = [sourceDir];
          while (stack.length > 0 && !found) {
            const dir = stack.pop();
            for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = path.join(dir, dirent.name);
              if (dirent.isDirectory()) stack.push(full);
              else if (dirent.name === "client.js.orig" && path.basename(dir) === target.id) found = full;
            }
          }
        }
        if (!found) {
          check(false, "real backup for " + target.id + " not found under --source-dir");
          continue;
        }
        const pristineText = fs.readFileSync(found, "utf8");
        check(sha256(Buffer.from(pristineText, "utf8")) === target.pristineSha, "real backup matches pristineSha for " + target.id);
        const patchedText = applyReplacements(pristineText, target.replacements);
        check(sha256(Buffer.from(patchedText, "utf8")) === target.patchedSha, "applying shipped replacements to real backup matches patchedSha for " + target.id);
      }
    } else {
      console.log("note: shipped manifest real-backup verification skipped (pass --source-dir or set PLUGIN_PERF_BACKUP_DIR)");
    }
  } catch (err) {
    failed = true;
    console.error("FAIL: unexpected error: " + (err && err.stack ? err.stack : err));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (err) { /* ignore */ }
  }
  if (failed) process.exit(1);
  console.log("checks=" + checks);
  console.log("ok:true");
}

function stderrOrStdout(res) {
  return (res.stderr || "") + (res.stdout || "");
}

main();
