#!/usr/bin/env node
// Build scripts/integration/payload from the host and client deliverables,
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
const HOST_PRISTINE = "11e2560e632a3d12afd31887df634e38dc0f28c87787acdad01c3e95aedc2dc0";
const HOST_PATCHED = "02198e6f16f4f6d82a0c68a0ab759d0b7e7cc27ab3d34aa960ce8e3f6f3fa5d5";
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
const hostPristine = sha(path.join(TASK, "scripts/host/pristine-lib-index.js"));
const hostPatched = sha(path.join(TASK, "scripts/host/patched-lib-index.js"));
if (hostPristine !== HOST_PRISTINE) { console.error(`host pristine hash drift: ${hostPristine}`); process.exit(2); }
if (hostPatched !== HOST_PATCHED) { console.error(`host patched hash drift: ${hostPatched}`); process.exit(2); }
const py = spawnSync("python3", ["-B", "-c", "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", path.join(TASK, "scripts/client/client_input_patch.py")], { encoding: "utf8" });
if (py.status !== 0) { console.error("client python syntax check failed:", py.stderr); process.exit(2); }
fs.mkdirSync(path.join(PAYLOAD, "host"), { recursive: true });
fs.mkdirSync(path.join(PAYLOAD, "client"), { recursive: true });
const manifest = { patchId: "dsh-slash-at-perf", dshVersion: "0.4.0-rc.1", builtAt: new Date().toISOString(), files: {} };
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
