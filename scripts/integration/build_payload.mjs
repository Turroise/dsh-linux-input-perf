#!/usr/bin/env node
// Build scripts/integration/payload from the host and client deliverables (package 0.0.3),
// then pin every payload file in payload/manifest.json. Fails on any SHA/version drift.
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASK = path.resolve(HERE, "..", "..");
const PAYLOAD = path.join(HERE, "payload");
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const PACKAGE_VERSION = "0.0.3";
const DSH_VERSION = "0.4.0-rc.1";
const SUPPORTED_DSH_VERSIONS = ["0.4.0-rc.1", "0.4.0-rc.2"];
const HOST_PRISTINE = "11e2560e632a3d12afd31887df634e38dc0f28c87787acdad01c3e95aedc2dc0";
const HOST_PATCHED = "6382df236acdaa63fee29cd95f93078ffc085369942720810e8e0a59e1bb775f";
const files = [
  ["host/apply_host_patch.mjs", "scripts/host/apply_host_patch.mjs"],
  ["host/pristine-lib-index.js", "scripts/host/pristine-lib-index.js"],
  ["host/patched-lib-index.js", "scripts/host/patched-lib-index.js"],
  ["host/config-file-reference-local.patch.yml", "scripts/host/config-file-reference-local.patch.yml"],
  ["host/host-lib-index.diff", "scripts/host/host-lib-index.diff"],
  ["client/client_input_patch.py", "scripts/client/client_input_patch.py"],
];
const missing = files.filter(([, src]) => !fs.existsSync(path.join(TASK, src)));
if (missing.length) { console.error("missing deliverables:", missing.map((x) => x[1]).join(", ")); process.exit(2); }
const versionFile = fs.readFileSync(path.join(TASK, "VERSION"), "utf8").trim();
if (versionFile !== PACKAGE_VERSION) { console.error(`VERSION drift: ${versionFile} != ${PACKAGE_VERSION}`); process.exit(2); }
const hostPristine = sha(path.join(TASK, "scripts/host/pristine-lib-index.js"));
const hostPatched = sha(path.join(TASK, "scripts/host/patched-lib-index.js"));
if (hostPristine !== HOST_PRISTINE) { console.error(`host pristine hash drift: ${hostPristine}`); process.exit(2); }
if (hostPatched !== HOST_PATCHED) { console.error(`host patched hash drift: ${hostPatched}`); process.exit(2); }
const py = spawnSync("python3", ["-B", "-c", "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", path.join(TASK, "scripts/client/client_input_patch.py")], { encoding: "utf8" });
if (py.status !== 0) { console.error("client python syntax check failed:", py.stderr); process.exit(2); }
fs.mkdirSync(path.join(PAYLOAD, "host"), { recursive: true });
fs.mkdirSync(path.join(PAYLOAD, "client"), { recursive: true });
const manifest = {
  patchId: "dsh-slash-at-perf",
  packageVersion: PACKAGE_VERSION,
  dshVersion: DSH_VERSION,
  supportedDshVersions: SUPPORTED_DSH_VERSIONS,
  builtAt: new Date().toISOString(),
  files: {},
};
for (const [rel, src] of files) {
  const from = path.join(TASK, src);
  const to = path.join(PAYLOAD, rel);
  const tmp = to + `.tmp-${process.pid}`;
  fs.copyFileSync(from, tmp);
  if (rel.endsWith(".mjs") || rel.endsWith(".py")) fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, to);
  manifest.files[rel] = sha(to);
}
fs.writeFileSync(path.join(PAYLOAD, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(JSON.stringify(manifest, null, 2));
console.log(`payload built: ${Object.keys(manifest.files).length} files`);
