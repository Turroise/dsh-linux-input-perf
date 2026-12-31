#!/usr/bin/env node
// Unified apply / verify / rollback controller for the DSH slash/@ input performance patch
// Package 0.0.3; pinned to DSH 0.4.0-rc.1 / 0.4.0-rc.2. Refuses to touch any target when the installed
// version or a payload hash differs; delegates file edits to the host and
// client patchers stored in ./payload (each of which has its own SHA preflight).
//
// Usage: node apply.mjs <check|apply|verify|rollback|hook> [--root DIR] [--profile FILE] [--backup-dir DIR] [--json]
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAYLOAD = path.join(HERE, "payload");
const HOST_TOOL = path.join(PAYLOAD, "host", "apply_host_patch.mjs");
const CLIENT_TOOL = path.join(PAYLOAD, "client", "client_input_patch.py");
const HOST_LIB_REL = "node_modules/@deepseek-ai/dsh-file-reference-local/lib/index.js";
const SUPPORTED_DSH_VERSIONS = ["0.4.0-rc.1", "0.4.0-rc.2"];
const DSH_VERSION = SUPPORTED_DSH_VERSIONS[0];
const PACKAGE_VERSION = "0.0.3";
const HOME_DIR = process.env.HOME ?? "/root";
const DEFAULT_ROOT = path.join(HOME_DIR, ".npm-global", "lib", "node_modules", "@deepseek-ai", "dsh");
const DEFAULT_PROFILE = path.join(HOME_DIR, ".dsh", "profiles", "web", "cordis.patch.yml");
const START_MARK = "# >>> file-reference-local-perf (dsh-slash-at-perf) >>>";
const END_MARK = "# <<< file-reference-local-perf (dsh-slash-at-perf) <<<";

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sha256File = (f) => sha256(fs.readFileSync(f));
function parseArgs(argv) {
  const mode = argv[0];
  if (!["check", "apply", "verify", "rollback", "hook"].includes(mode)) {
    process.stderr.write("usage: apply.mjs <check|apply|verify|rollback|hook> [--root DIR] [--profile FILE] [--backup-dir DIR] [--json]\n");
    process.exit(64);
  }
  const o = { mode, json: false };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") { o.json = true; continue; }
    if (a === "--hook") { continue; }
    if (!["--root", "--profile", "--backup-dir"].includes(a)) { process.stderr.write(`unknown option ${a}\n`); process.exit(64); }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) { process.stderr.write(`missing value for ${a}\n`); process.exit(64); }
    o[a.slice(2).replace("-", "_")] = v; i += 1;
  }
  return o;
}
const opts = parseArgs(process.argv.slice(2));
const root = path.resolve(opts.root ?? process.env.DSH_ROOT ?? DEFAULT_ROOT);
const profile = path.resolve(opts.profile ?? process.env.DSH_PROFILE_PATCH ?? DEFAULT_PROFILE);
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
const defaultBackupDir = path.resolve(HERE, "..", "..", "backups", `dsh-slash-at-perf-${stamp}`);
// State pointer lives beside the profile config so every copy of this controller
// (task scripts or the copy under plugin-patcher/patches) sees the same last backup.
const stateDir = path.join(path.dirname(profile), ".slash-at-perf-state");

function statePath() {
  const key = sha256(`${root}\n${profile}`).slice(0, 16);
  return path.join(stateDir, `${key}.json`);
}
function readState() {
  try { return JSON.parse(fs.readFileSync(statePath(), "utf8")); } catch { return null; }
}
function writeState(obj) {
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = path.join(stateDir, `.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, statePath());
}

function verifyPayload() {
  const manPath = path.join(PAYLOAD, "manifest.json");
  if (!fs.existsSync(manPath)) return ["payload manifest missing" ];
  let man;
  try { man = JSON.parse(fs.readFileSync(manPath, "utf8")); } catch (e) { return [`payload manifest unreadable: ${e.message}`]; }
  const errs = [];
  for (const [rel, expected] of Object.entries(man.files ?? {})) {
    const f = path.join(PAYLOAD, rel);
    if (!fs.existsSync(f)) { errs.push(`payload missing ${rel}`); continue; }
    const got = sha256File(f);
    if (got !== expected) errs.push(`payload hash mismatch ${rel}: ${got}`);
  }
  for (const req of ["host/apply_host_patch.mjs", "host/pristine-lib-index.js", "host/patched-lib-index.js", "host/config-file-reference-local.patch.yml", "client/client_input_patch.py"]) {
    if (!Object.prototype.hasOwnProperty.call(man.files ?? {}, req)) errs.push(`payload manifest lacks ${req}`);
  }
  return errs;
}

function preflightVersion() {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return [`DSH root package.json not found: ${pkgPath}`];
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")); } catch (e) { return [`cannot parse ${pkgPath}: ${e.message}`]; }
  if (pkg.name !== "@deepseek-ai/dsh") return [`unexpected DSH package name ${pkg.name}`];
  if (!SUPPORTED_DSH_VERSIONS.includes(pkg.version)) return [`version mismatch: installed ${pkg.version}, patch expects ${SUPPORTED_DSH_VERSIONS.join(" or ")}; refusing to patch`];
  return [];
}

function run(cmd, args, env = undefined) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: env ?? process.env });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}
function parseJsonOut(r, label) {
  if (r.error) return { error: `${label}: ${r.error.message}` };
  try { return { data: JSON.parse(r.stdout), warnings: r.stderr.trim() || undefined, status: r.status }; }
  catch (e) { return { error: `${label} output not JSON (exit ${r.status}): ${r.stdout.slice(0, 400)} ${r.stderr.slice(0, 400)}` }; }
}
function hostLib() { return path.join(root, HOST_LIB_REL); }
function hostArgs(command, backupDir) {
  const a = [HOST_TOOL, command, "--lib", hostLib(), "--profile-patch", profile];
  if (command === "apply" && backupDir) a.push("--backup-dir", backupDir);
  return a;
}
function host(command, backupDir) {
  const r = run(process.execPath, hostArgs(command, backupDir), { ...process.env, NODE_PATH: path.join(root, "node_modules") });
  const p = parseJsonOut(r, `host ${command}`);
  if (p.error) return p;
  if (r.status !== 0) return { error: `host ${command} exit ${r.status}: ${p.data?.error ?? p.data?.message ?? r.stderr.trim() ?? r.stdout.trim()}` };
  return { data: p.data, warnings: p.warnings };
}
function client(command, backupDir) {
  const a = [CLIENT_TOOL, "--root", root, `--${command}`, "--json"];
  if (backupDir) a.push("--backup-dir", backupDir);
  const r = run("python3", a);
  const p = parseJsonOut(r, `client ${command}`);
  if (p.error) return p;
  if (r.status !== 0 || p.data?.ok === false) { const detail = (p.data?.errors ?? []).join("; ") || p.data?.result || p.data?.summary || r.stderr.trim() || r.stdout.trim().slice(0, 300); return { error: `client ${command} failed (exit ${r.status}): ${detail || "no detail"}` }; }
  return { data: p.data, warnings: p.warnings };
}

function summary() {
  const errors = [...preflightVersion(), ...verifyPayload()];
  let installedVersion = DSH_VERSION;
  try { installedVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? DSH_VERSION; } catch { /* keep expected version label */ }
  const out = { root, profile, dshVersion: installedVersion, supportedDshVersions: SUPPORTED_DSH_VERSIONS, errors, host: null, profileBlock: null, client: [], ok: false };
  if (errors.length) return out;
  const h = host("check");
  if (h.error) { errors.push(h.error); return out; }
  out.host = h.data.lib.status;
  out.profileBlock = h.data.profile ? h.data.profile.status : null;
  if (h.data.profile?.existingEntry) errors.push("profile has a file-reference-local entry outside the managed block");
  const c = client("check");
  if (c.error) { errors.push(c.error); return out; }
  out.client = c.data.targets.map((t) => ({ id: t.id, status: t.status, sha256: t.sha256 }));
  for (const s of ["pristine", "patched", "legacy_patched"].includes(out.host) ? [] : [`host status ${out.host}`]) errors.push(s);
  if (out.profileBlock && !["managed_block_present", "no_managed_block"].includes(out.profileBlock)) errors.push(`profile status ${out.profileBlock}`);
  for (const t of out.client) if (!["pristine", "patched"].includes(t.status)) errors.push(`client ${t.id} status ${t.status}`);
  out.ok = errors.length === 0;
  return out;
}
const isPatched = (s) => s.host === "patched" && s.profileBlock === "managed_block_present" && s.client.every((t) => t.status === "patched");
const isPristine = (s) => s.host === "pristine" && s.profileBlock === "no_managed_block" && s.client.every((t) => t.status === "pristine");

function print(s, extra = {}) {
  if (opts.json) { process.stdout.write(JSON.stringify({ ...s, ...extra }, null, 2) + "\n"); return; }
  const lines = [];
  lines.push(`dsh-slash-at-perf integration: ${opts.mode} — ${extra.status ?? (isPatched(s) ? "patched" : isPristine(s) ? "pristine" : "mixed/invalid")}`);
  lines.push(`  root:    ${s.root} (DSH ${s.dshVersion})`);
  lines.push(`  profile: ${s.profile}`);
  if (s.host) lines.push(`  host:    ${s.host} (${HOST_LIB_REL})`);
  if (s.profileBlock) lines.push(`  profile block: ${s.profileBlock}`);
  if (s.client.length) lines.push(`  client:  ${s.client.map((t) => `${t.id}=${t.status}`).join(" ")}`);
  if (extra.backupDir) lines.push(`  backups: ${extra.backupDir}`);
  if (extra.details) for (const d of extra.details) lines.push(`  ${d}`);
  for (const e of s.errors ?? []) lines.push(`  ERROR: ${e}`);
  if (extra.error) lines.push(`  ERROR: ${extra.error}`);
  process.stdout.write(lines.join("\n") + "\n");
}
function fail(s, code, error, extra = {}) {
  print(s, { ...extra, error, status: "refused" });
  process.exit(code);
}

const s0 = summary();
if (opts.mode === "check") { print(s0, { status: !s0.ok ? "invalid" : isPatched(s0) ? "patched" : isPristine(s0) ? "pristine" : "mixed" }); process.exit(s0.ok ? 0 : 1); }
if (!s0.ok) fail(s0, 2, "preflight failed; nothing was modified");

if (opts.mode === "verify") {
  const ok = isPatched(s0);
  print(s0, { status: ok ? "verified" : "verify-failed" });
  process.exit(ok ? 0 : 1);
}

if (opts.mode === "apply") {
  const needHost = s0.host !== "patched";
  const needProfile = s0.profileBlock === "no_managed_block";
  const needClient = s0.client.some((t) => t.status === "pristine");
  if (!needHost && !needProfile && !needClient) {
    if (!isPatched(s0)) fail(s0, 1, "mixed state: no pristine target but not all patched");
    print(s0, { status: "already-applied" });
    process.exit(0);
  }
  const backupDir = path.resolve(opts.backup_dir ?? defaultBackupDir);
  fs.mkdirSync(backupDir, { recursive: true });
  let didHost = false;
  let didClient = false;
  const warnings = [];
  try {
    if (needHost || needProfile) {
      const h = host("apply", path.join(backupDir, "host"));
      if (h.error) throw new Error(h.error);
      didHost = true;
      if (h.warnings) warnings.push(h.warnings);
    }
    if (needClient) {
      const c = client("apply", path.join(backupDir, "client"));
      if (c.error) throw new Error(c.error);
      didClient = true;
      if (c.warnings) warnings.push(c.warnings);
    }
    const s1 = summary();
    if (!s1.ok) throw new Error(`post-apply state invalid: ${s1.errors.join("; ")}`);
    if (!isPatched(s1)) throw new Error("post-apply state is not fully patched");
    const prev = readState();
    const discoveredClientRoot = findBackupWithClientState();
    const clientBackupDir = needClient
      ? path.join(backupDir, "client")
      : [
          prev?.clientBackupDir,
          prev?.backupDir ? path.join(prev.backupDir, "client") : null,
          discoveredClientRoot ? path.join(discoveredClientRoot, "client") : null,
        ].find((dir) => dir && hasClientStateDir(dir)) ?? null;
    const payload = JSON.parse(fs.readFileSync(path.join(PAYLOAD, "manifest.json"), "utf8"));
    const manifest = {
      patchId: "dsh-slash-at-perf", packageVersion: payload.packageVersion ?? PACKAGE_VERSION,
      dshVersion: s0.dshVersion, supportedDshVersions: SUPPORTED_DSH_VERSIONS, appliedAt: new Date().toISOString(),
      root, profile, backupDir, clientBackupDir, before: s0, after: s1, warnings,
    };
    fs.writeFileSync(path.join(backupDir, "integration-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeState({ root, profile, backupDir, clientBackupDir, packageVersion: manifest.packageVersion, appliedAt: manifest.appliedAt, previous: prev?.backupDir ?? null });
    print(s1, { status: "applied", backupDir, details: warnings });
    process.exit(0);
  } catch (e) {
    const details = [`apply failed, rolling back this run: ${e.message}`];
    if (didClient) { const r = client("rollback", path.join(backupDir, "client")); if (r.error) details.push(`client rollback: ${r.error}`); }
    if (didHost) { const r = host("revert"); if (r.error) details.push(`host revert: ${r.error}`); }
    const s2 = summary();
    fail(s2, 1, e.message, { backupDir, details });
  }
}

function candidateBackupRoots() {
  const roots = [path.resolve(HERE, "..", "..", "backups")];
  if (process.env.HOME) roots.push(path.join(process.env.HOME, ".dsh", "plugin-patcher", "backups"));
  roots.push(path.resolve(HERE, ".."));
  return [...new Set(roots.filter((d) => fs.existsSync(d)))];
}
function findBackupWithClientState() {
  for (const base of candidateBackupRoots()) {
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const clientDir = path.join(base, e.name, "client");
      let files = [];
      try { files = fs.readdirSync(clientDir); } catch { continue; }
      const stateFile = files.find((x) => x.endsWith(".state.json"));
      if (!stateFile) continue;
      try {
        const st = JSON.parse(fs.readFileSync(path.join(clientDir, stateFile), "utf8"));
        const targets = Object.values(st.targets ?? {});
        if (targets.length && targets.every((t) => t.path?.startsWith(root))) return path.join(base, e.name);
      } catch { /* ignore unreadable candidate */ }
    }
  }
  return undefined;
}
function hasClientStateDir(dir) {
  try { return fs.readdirSync(dir).some((name) => name.endsWith(".state.json")); } catch { return false; }
}

if (opts.mode === "rollback") {
  if (isPristine(s0)) { print(s0, { status: "already-pristine" }); process.exit(0); }
  const st = readState();
  const requestedBackup = opts.backup_dir ? path.resolve(opts.backup_dir) : undefined;
  const discoveredBackup = findBackupWithClientState();
  const backupDir = requestedBackup ?? (st?.backupDir ?? discoveredBackup);
  const clientPatched = s0.client.some((t) => t.status === "patched");
  if (clientPatched) {
    const clientDir = [
      requestedBackup ? path.join(requestedBackup, "client") : null,
      st?.clientBackupDir ?? null,
      st?.backupDir ? path.join(st.backupDir, "client") : null,
      discoveredBackup ? path.join(discoveredBackup, "client") : null,
    ].find((dir) => dir && hasClientStateDir(dir));
    if (!clientDir) fail(s0, 1, "client is patched but no backup directory is known; pass --backup-dir", { backupDir });
    const r = client("rollback", clientDir);
    if (r.error) fail(s0, 1, `client rollback failed (host untouched): ${r.error}`, { backupDir });
    const sc = client("check");
    if (sc.error || sc.data.targets.some((t) => t.status !== "pristine")) fail(summary(), 1, "client rollback did not restore pristine client bundles (host untouched)", { backupDir });
  }
  if (s0.host === "patched" || s0.profileBlock === "managed_block_present") {
    const r = host("revert");
    if (r.error) fail(summary(), 1, `host revert failed: ${r.error}`, { backupDir });
  }
  const s1 = summary();
  if (!isPristine(s1)) fail(s1, 1, "rollback did not restore pristine state");
  if (st) writeState({ ...st, rolledBackAt: new Date().toISOString(), lastBackupDir: backupDir ?? null });
  else writeState({ root, profile, backupDir, rolledBackAt: new Date().toISOString() });
  print(s1, { status: "rolled-back", backupDir });
  process.exit(0);
}

if (opts.mode === "hook") {
  // post-upgrade replay: same rules as apply, never blind-apply on version/hash mismatch.
  const backupDir = path.resolve(opts.backup_dir ?? defaultBackupDir);
  const need = s0.ok && !isPatched(s0);
  if (!s0.ok) { print(s0, { status: "hook-refused" }); process.exit(2); }
  if (!need) { print(s0, { status: "hook-already-applied" }); process.exit(0); }
  const args = [fileURLToPath(import.meta.url), "apply", "--root", root, "--profile", profile, "--backup-dir", backupDir];
  const r = spawnSync(process.execPath, args, { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

process.exit(64);
