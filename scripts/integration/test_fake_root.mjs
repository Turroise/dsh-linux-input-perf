#!/usr/bin/env node
// Isolated fake-root test for the integration controller (rc.1 + rc.2),
// version/hash guards, legacy profile upgrade, and plugin-patcher deploy upgrade.
// Reads pristine client bundles from --source-root (or DSH_ROOT / default install)
// without ever writing to that installation.
// Usage: node scripts/integration/test_fake_root.mjs [--source-root DIR] [--out FILE]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const APPLY = path.join(HERE, "apply.mjs");
const DEPLOY = path.join(HERE, "deploy.mjs");
const HOST_APPLY = path.join(REPO, "scripts", "host", "apply_host_patch.mjs");
const PRISTINE_LIB = path.join(REPO, "scripts", "host", "pristine-lib-index.js");
const CLIENT_PATCH = path.join(REPO, "scripts", "client", "client_input_patch.py");
const CLIENT_VERIFY = path.join(REPO, "scripts", "client", "verify_client_patch.mjs");
const HOST_PRISTINE = "11e2560e632a3d12afd31887df634e38dc0f28c87787acdad01c3e95aedc2dc0";
const HOST_PATCHED = "6382df236acdaa63fee29cd95f93078ffc085369942720810e8e0a59e1bb775f";
const LEGACY_HASH = "02198e6f16f4f6d82a0c68a0ab759d0b7e7cc27ab3d34aa960ce8e3f6f3fa5d5";
const CLIENT_UPSTREAM = {
  "dsh-client-input-trigger": "1619811efebaa562e2928136fa917ac2b342f3d1e3c712359b28124619c4774f",
  "dsh-client-ui-reference": "2555309cc7cbdca84b760694edbbe06033799f023d1a6347510e73971d539690",
};
const SUPPORTED_VERSIONS = ["0.4.0-rc.1", "0.4.0-rc.2"];
const OLD_PROFILE_BLOCK = [
  "# >>> file-reference-local-perf (dsh-slash-at-perf) >>>",
  "- id: file-reference-local",
  "  name: '@deepseek-ai/dsh-file-reference-local'",
  "  config:",
  "    maxResults: 20",
  "    maxEntries: 8000",
  "    excludedDirectories:",
  "      - .git",
  "      - node_modules",
  "# <<< file-reference-local-perf (dsh-slash-at-perf) <<<",
  "",
].join("\n");
const OLD_HOOK_BLOCK = [
  "# >>> dsh-slash-at-perf (slash/@ input perf) >>>",
  "# old v0.0.1 managed hook block",
  "if [ -f \"$DIR/patches/dsh-slash-at-perf/apply.mjs\" ]; then echo old; fi",
  "# <<< dsh-slash-at-perf <<<",
].join("\n");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const sourceRoot = path.resolve(arg("--source-root", process.env.DSH_ROOT || path.join(os.homedir(), ".npm-global", "lib", "node_modules", "@deepseek-ai", "dsh")));
const outPath = arg("--out", "");
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
const shaFile = (file) => sha(fs.readFileSync(file));

if (!fs.existsSync(path.join(sourceRoot, "package.json"))) {
  console.error(`test_fake_root: source DSH root not found: ${sourceRoot} (pass --source-root or set DSH_ROOT)`);
  process.exit(2);
}
if (shaFile(PRISTINE_LIB) !== HOST_PRISTINE) {
  console.error("test_fake_root: scripts/host/pristine-lib-index.js hash mismatch");
  process.exit(2);
}
for (const [pkg, expected] of Object.entries(CLIENT_UPSTREAM)) {
  const file = path.join(sourceRoot, "node_modules", "@deepseek-ai", pkg, "lib", "client.js");
  if (!fs.existsSync(file) || shaFile(file) !== expected) {
    console.error(`test_fake_root: source client bundle is missing or not pristine: ${file}`);
    process.exit(2);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "integration-fake-root-"));
const summary = { tmp, sourceRoot, checks: [], ok: false };
const run = (script, args, expectedStatus = 0) => {
  const result = spawnSync(script.endsWith(".py") ? "python3" : process.execPath, [script, ...args], { encoding: "utf8", env: process.env });
  assert.equal(result.status, expectedStatus, `expected exit ${expectedStatus}, got ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
};
const parseJson = (result) => JSON.parse(result.stdout);
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[path.relative(dir, full).split(path.sep).join("/")] = shaFile(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}
function makeRoot(name, version) {
  const base = path.join(tmp, name);
  const root = path.join(base, "dsh");
  const profile = path.join(base, "profile", "cordis.patch.yml");
  write(path.join(root, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version }, null, 2) + "\n");
  const hostDir = path.join(root, "node_modules", "@deepseek-ai", "dsh-file-reference-local");
  write(path.join(hostDir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-file-reference-local", version }, null, 2) + "\n");
  write(path.join(hostDir, "lib", "index.js"), fs.readFileSync(PRISTINE_LIB));
  for (const pkg of Object.keys(CLIENT_UPSTREAM)) {
    const dir = path.join(root, "node_modules", "@deepseek-ai", pkg);
    write(path.join(dir, "package.json"), JSON.stringify({ name: `@deepseek-ai/${pkg}`, version }, null, 2) + "\n");
    write(path.join(dir, "lib", "client.js"), fs.readFileSync(path.join(sourceRoot, "node_modules", "@deepseek-ai", pkg, "lib", "client.js")));
  }
  write(profile, "# fake profile\n- id: keep-me\n  name: '@example/keep-me'\n  config: {}\n");
  return { base, root, profile, hostLib: path.join(hostDir, "lib", "index.js"), backups: path.join(base, "backups") };
}

try {
  for (const version of SUPPORTED_VERSIONS) {
    const env = makeRoot(`rc-${version}`, version);
    const original = {
      host: shaFile(env.hostLib),
      clientInput: shaFile(path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-input-trigger", "lib", "client.js")),
      clientRef: shaFile(path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-ui-reference", "lib", "client.js")),
      profile: shaFile(env.profile),
    };
    let r = run(APPLY, ["check", "--root", env.root, "--profile", env.profile]);
    assert.match(r.stdout, /pristine/);
    summary.checks.push(`${version}: check pristine`);

    const backupDir = path.join(env.backups, "apply");
    r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", backupDir]);
    assert.match(r.stdout, /applied/);
    assert.equal(shaFile(env.hostLib), HOST_PATCHED);
    assert.notEqual(shaFile(path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-input-trigger", "lib", "client.js")), original.clientInput);
    assert.notEqual(shaFile(path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-ui-reference", "lib", "client.js")), original.clientRef);
    const profileText = fs.readFileSync(env.profile, "utf8");
    assert.ok(profileText.includes("gitAware: true"), "new config fragment added");
    assert.ok(profileText.includes("# >>> file-reference-local-perf (dsh-slash-at-perf) >>>"));
    assert.ok(fs.existsSync(path.join(backupDir, "integration-manifest.json")));
    assert.ok(fs.existsSync(path.join(backupDir, "host", "lib-index.js.orig")));
    assert.ok(fs.existsSync(path.join(backupDir, "host", "cordis.patch.yml.orig")));
    summary.checks.push(`${version}: apply with backups`);

    r = run(APPLY, ["verify", "--root", env.root, "--profile", env.profile]);
    assert.match(r.stdout, /verified/);
    summary.checks.push(`${version}: verify`);

    const patchedSnap = { root: snapshot(env.root), profile: shaFile(env.profile) };
    r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", path.join(env.backups, "apply-2")]);
    assert.match(r.stdout, /already-applied/);
    assert.deepEqual({ root: snapshot(env.root), profile: shaFile(env.profile) }, patchedSnap);
    summary.checks.push(`${version}: already-applied idempotent`);

    r = run(APPLY, ["rollback", "--root", env.root, "--profile", env.profile]);
    assert.match(r.stdout, /rolled-back/);
    assert.equal(shaFile(env.hostLib), original.host, "host restored byte-exact");
    assert.equal(shaFile(path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-input-trigger", "lib", "client.js")), original.clientInput, "input-trigger restored byte-exact");
    assert.equal(shaFile(path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-ui-reference", "lib", "client.js")), original.clientRef, "ui-reference restored byte-exact");
    assert.equal(shaFile(env.profile), original.profile, "profile restored byte-exact");
    assert.ok(fs.existsSync(backupDir), "backups retained after rollback");
    summary.checks.push(`${version}: rollback byte-exact`);

    r = run(APPLY, ["check", "--root", env.root, "--profile", env.profile]);
    assert.match(r.stdout, /pristine/);
    summary.checks.push(`${version}: check pristine after rollback`);
  }

  // Existing v0.0.1 managed profile block is upgraded safely and backed up.
  {
    const env = makeRoot("legacy-profile", "0.4.0-rc.2");
    const keep = "# keep this entry\n- id: keep-me\n  name: '@example/keep-me'\n  config: {}\n";
    write(env.profile, keep + OLD_PROFILE_BLOCK);
    const oldProfileBytes = fs.readFileSync(env.profile);
    const backupDir = path.join(env.backups, "legacy");
    let r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", backupDir]);
    assert.match(r.stdout, /applied/);
    assert.equal(sha256File(path.join(backupDir, "host", "cordis.patch.yml.orig")), sha(oldProfileBytes));
    const upgraded = fs.readFileSync(env.profile, "utf8");
    assert.ok(upgraded.includes("gitAware: true"));
    assert.ok(upgraded.includes("keep-me"));
    assert.equal(upgraded.split("# >>> file-reference-local-perf (dsh-slash-at-perf) >>>").length - 1, 1, "single managed block");
    r = run(APPLY, ["verify", "--root", env.root, "--profile", env.profile]);
    assert.match(r.stdout, /verified/);
    r = run(APPLY, ["rollback", "--root", env.root, "--profile", env.profile]);
    assert.match(r.stdout, /rolled-back/);
    assert.equal(fs.readFileSync(env.profile, "utf8"), keep, "rollback removes managed block and keeps unrelated profile entries");
    summary.checks.push("legacy v0.0.1 profile block upgraded and rolled back");
  }

  // Optional legacy v0.0.1 patched lib upgrade (uses git history if the old blob is available).
  {
    const oldLib = spawnSync("git", ["-C", REPO, "show", "HEAD:scripts/host/patched-lib-index.js"], { encoding: "utf8" });
    if (oldLib.status === 0 && sha(Buffer.from(oldLib.stdout, "utf8")) === LEGACY_HASH) {
      const env = makeRoot("legacy-host", "0.4.0-rc.2");
      fs.writeFileSync(env.hostLib, oldLib.stdout);
      const originalHost = shaFile(env.hostLib);
      let r = run(APPLY, ["check", "--root", env.root, "--profile", env.profile]);
      assert.match(r.stdout, /legacy_patched/);
      r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", path.join(env.backups, "legacy-host")]);
      assert.match(r.stdout, /applied/);
      assert.equal(shaFile(env.hostLib), HOST_PATCHED);
      r = run(APPLY, ["verify", "--root", env.root, "--profile", env.profile]);
      assert.match(r.stdout, /verified/);
      r = run(APPLY, ["rollback", "--root", env.root, "--profile", env.profile]);
      assert.match(r.stdout, /rolled-back/);
      assert.equal(shaFile(env.hostLib), HOST_PRISTINE, "legacy host upgraded then rolled back to pristine");
      assert.notEqual(originalHost, HOST_PRISTINE);
      summary.checks.push("legacy v0.0.1 patched host upgraded and rolled back");

      // Fully patched v0.0.1 state: client already patched, old host lib, old
      // profile block, and an old state pointer. Upgrading host only must keep
      // the client backup pointer so rollback still restores the client bytes.
      const full = makeRoot("legacy-full", "0.4.0-rc.2");
      const keepProfile = fs.readFileSync(full.profile);
      const pristineClientInput = shaFile(path.join(full.root, "node_modules", "@deepseek-ai", "dsh-client-input-trigger", "lib", "client.js"));
      const pristineClientRef = shaFile(path.join(full.root, "node_modules", "@deepseek-ai", "dsh-client-ui-reference", "lib", "client.js"));
      const oldBackup = path.join(full.backups, "v001");
      let rf = run(APPLY, ["apply", "--root", full.root, "--profile", full.profile, "--backup-dir", oldBackup]);
      assert.match(rf.stdout, /applied/);
      fs.writeFileSync(full.hostLib, oldLib.stdout);
      fs.writeFileSync(full.profile, Buffer.concat([keepProfile, Buffer.from(OLD_PROFILE_BLOCK, "utf8")]));
      const upgradedBackup = path.join(full.backups, "v002");
      rf = run(APPLY, ["apply", "--root", full.root, "--profile", full.profile, "--backup-dir", upgradedBackup]);
      assert.match(rf.stdout, /applied/);
      assert.equal(shaFile(full.hostLib), HOST_PATCHED);
      assert.ok(fs.readFileSync(full.profile, "utf8").includes("gitAware: true"));
      const stateDir = path.join(path.dirname(full.profile), ".slash-at-perf-state");
      const stateFile = fs.readdirSync(stateDir).find((name) => name.endsWith(".json"));
      assert.ok(stateFile, "state pointer written");
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, stateFile), "utf8"));
      assert.ok(state.clientBackupDir && fs.existsSync(state.clientBackupDir), "client backup pointer preserved across host-only upgrade");
      rf = run(APPLY, ["rollback", "--root", full.root, "--profile", full.profile]);
      assert.match(rf.stdout, /rolled-back/);
      assert.equal(shaFile(full.hostLib), HOST_PRISTINE);
      assert.equal(shaFile(path.join(full.root, "node_modules", "@deepseek-ai", "dsh-client-input-trigger", "lib", "client.js")), pristineClientInput);
      assert.equal(shaFile(path.join(full.root, "node_modules", "@deepseek-ai", "dsh-client-ui-reference", "lib", "client.js")), pristineClientRef);
      assert.equal(fs.readFileSync(full.profile, "utf8"), keepProfile.toString("utf8"));
      summary.checks.push("legacy v0.0.1 fully-patched state upgraded with client backup pointer preserved");
    } else {
      summary.checks.push("legacy v0.0.1 patched host: git blob unavailable, skipped");
    }
  }

  // Version guards reject rc.3 / unknown versions with zero writes.
  for (const version of ["0.4.0-rc.3", "0.4.9"]) {
    const env = makeRoot(`guard-${version}`, version);
    const before = snapshot(env.root);
    const profileBefore = shaFile(env.profile);
    let r = run(APPLY, ["check", "--root", env.root, "--profile", env.profile], 1);
    assert.match(r.stdout, /version mismatch/);
    const backupDir = path.join(env.backups, "guard");
    r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", backupDir], 2);
    assert.match(r.stdout, /preflight failed; nothing was modified/);
    assert.deepEqual(snapshot(env.root), before, "unknown version leaves root untouched");
    assert.equal(shaFile(env.profile), profileBefore, "unknown version leaves profile untouched");
    assert.ok(!fs.existsSync(backupDir), "unknown version creates no backup dir");
    r = run(CLIENT_PATCH, ["--root", env.root, "--check"], 2);
    assert.match(r.stdout, /unexpected dsh version/);
    r = run(CLIENT_VERIFY, ["--root", env.root, "--expect", "pristine"], 1);
    assert.match(r.stdout, /FAIL dsh-version-supported/);
    r = run(HOST_APPLY, ["check", "--lib", env.hostLib], 2);
    assert.match(r.stderr, /unsupported/);
    assert.deepEqual(snapshot(env.root), before);
    summary.checks.push(`${version}: version guard refused with zero writes`);
  }

  // Tampered target hashes and payload hashes are refused with zero writes.
  {
    const env = makeRoot("tamper-host", "0.4.0-rc.2");
    fs.writeFileSync(env.hostLib, "// tampered host lib\n");
    const before = snapshot(env.root);
    const profileBefore = shaFile(env.profile);
    const backupDir = path.join(env.backups, "tamper");
    const r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", backupDir], 2);
    assert.match(r.stdout, /preflight failed; nothing was modified/);
    assert.deepEqual(snapshot(env.root), before);
    assert.equal(shaFile(env.profile), profileBefore);
    assert.ok(!fs.existsSync(backupDir));
    summary.checks.push("tampered host hash refused with zero writes");
  }
  {
    const env = makeRoot("tamper-client", "0.4.0-rc.2");
    const clientFile = path.join(env.root, "node_modules", "@deepseek-ai", "dsh-client-input-trigger", "lib", "client.js");
    fs.appendFileSync(clientFile, "\n// tampered client\n");
    const before = snapshot(env.root);
    const profileBefore = shaFile(env.profile);
    const backupDir = path.join(env.backups, "tamper-client");
    const r = run(APPLY, ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", backupDir], 2);
    assert.match(r.stdout, /preflight failed; nothing was modified/);
    assert.deepEqual(snapshot(env.root), before);
    assert.equal(shaFile(env.profile), profileBefore);
    assert.ok(!fs.existsSync(backupDir));
    summary.checks.push("tampered client hash refused with zero writes");
  }
  {
    const env = makeRoot("tamper-payload", "0.4.0-rc.2");
    const controllerDir = path.join(tmp, "tampered-controller");
    fs.mkdirSync(controllerDir, { recursive: true });
    fs.cpSync(APPLY, path.join(controllerDir, "apply.mjs"));
    fs.cpSync(path.join(HERE, "payload"), path.join(controllerDir, "payload"), { recursive: true });
    fs.appendFileSync(path.join(controllerDir, "payload", "host", "patched-lib-index.js"), "\n// tampered payload\n");
    const before = snapshot(env.root);
    const profileBefore = shaFile(env.profile);
    const backupDir = path.join(env.backups, "tamper-payload");
    const r = run(path.join(controllerDir, "apply.mjs"), ["apply", "--root", env.root, "--profile", env.profile, "--backup-dir", backupDir], 2);
    assert.match(r.stdout, /payload hash mismatch/);
    assert.match(r.stdout, /preflight failed; nothing was modified/);
    assert.deepEqual(snapshot(env.root), before);
    assert.equal(shaFile(env.profile), profileBefore);
    assert.ok(!fs.existsSync(backupDir));
    summary.checks.push("tampered payload hash refused with zero writes");
  }

  // deploy.mjs upgrade from a v0.0.1-like plugin-patcher deployment, then rollback.
  {
    const pp = path.join(tmp, "plugin-patcher");
    const postUpgrade = path.join(pp, "post-upgrade.sh");
    const oldTarget = path.join(pp, "patches", "dsh-slash-at-perf");
    const oldScript = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "perf_rc=0",
      OLD_HOOK_BLOCK,
      "exit \"${perf_rc:-0}\"",
      "",
    ].join("\n");
    write(postUpgrade, oldScript);
    write(path.join(oldTarget, "apply.mjs"), "// old v0.0.1 apply.mjs\n");
    write(path.join(oldTarget, "payload", "host", "patched-lib-index.js"), "// old payload\n");
    write(path.join(oldTarget, ".state", "keep.txt"), "preserve-me\n");
    const oldTargetSnap = snapshot(oldTarget);
    const oldScriptSha = shaFile(postUpgrade);

    let r = run(DEPLOY, ["--plugin-patcher", pp, "--check"]);
    const checkReport = parseJson(r);
    assert.equal(checkReport.patchSame, false);
    assert.equal(checkReport.hookSame, false);
    assert.equal(checkReport.wouldWrite, true);

    r = run(DEPLOY, ["--plugin-patcher", pp]);
    const deployReport = parseJson(r);
    assert.equal(deployReport.status, "installed");
    const deployBackup = deployReport.backupRoot;
    assert.ok(fs.existsSync(deployBackup));
    assert.equal(shaFile(path.join(deployBackup, "post-upgrade.sh.orig")), oldScriptSha);
    assert.equal(snapshot(path.join(deployBackup, "patches", "dsh-slash-at-perf"))["apply.mjs"], sha(Buffer.from("// old v0.0.1 apply.mjs\n", "utf8")));
    assert.equal(fs.readFileSync(path.join(oldTarget, ".state", "keep.txt"), "utf8"), "preserve-me\n", ".state preserved across deploy upgrade");
    assert.ok(fs.existsSync(path.join(oldTarget, "apply.mjs")));
    assert.ok(fs.existsSync(path.join(oldTarget, "payload", "manifest.json")));
    const manifest = JSON.parse(fs.readFileSync(path.join(oldTarget, "payload", "manifest.json"), "utf8"));
    assert.equal(manifest.packageVersion, "0.0.3");
    assert.deepEqual(manifest.supportedDshVersions, SUPPORTED_VERSIONS);
    const newScript = fs.readFileSync(postUpgrade, "utf8");
    assert.ok(newScript.includes("0.4.0-rc.2"));
    assert.equal(newScript.split("# >>> dsh-slash-at-perf (slash/@ input perf) >>>").length - 1, 1);
    const bashCheck = spawnSync("bash", ["-n", postUpgrade], { encoding: "utf8" });
    assert.equal(bashCheck.status, 0, bashCheck.stderr);
    summary.checks.push("deploy upgrade backs up old deployment and keeps state");

    r = run(DEPLOY, ["--plugin-patcher", pp]);
    assert.equal(parseJson(r).status, "already-installed");
    summary.checks.push("deploy upgrade idempotent");

    r = run(DEPLOY, ["--plugin-patcher", pp, "--rollback", deployBackup]);
    assert.equal(parseJson(r).status, "rolled-back");
    assert.equal(shaFile(postUpgrade), oldScriptSha, "post-upgrade.sh restored byte-exact");
    assert.deepEqual(snapshot(oldTarget), oldTargetSnap, "old deployed payload restored byte-exact");
    summary.checks.push("deploy rollback restores old deployment byte-exact");
  }

  summary.ok = true;
  const output = JSON.stringify(summary, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, output + "\n");
  }
  process.stdout.write(output + "\n");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

function sha256File(file) {
  return shaFile(file);
}
