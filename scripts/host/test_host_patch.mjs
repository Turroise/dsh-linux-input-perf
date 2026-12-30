import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  WorkspaceFileSearch,
  listWorkspaceEntries,
  isHomeWorkspace,
  DEFAULT_FILE_SEARCH_MAX_ENTRIES,
  DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS,
  DEFAULT_FILE_SEARCH_INDEX_TTL_MS,
  HOME_FILE_SEARCH_MAX_ENTRIES,
  HOME_FILE_SEARCH_SCAN_BUDGET_MS,
  FILE_REFERENCE_DIAGNOSTIC_ENV,
  LocalFileReferenceService
} from "./patched-lib-index.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const signal = () => new AbortController().signal;
const localHost = (s) => ({ fs, path, signal: s });
const localRead = (request, s) => listWorkspaceEntries(request, localHost(s));

async function tmpDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}
async function write(root, rel, text = "x") {
  const target = path.join(root, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
}
function dirent(name, kind) {
  return {
    name,
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "symlink"
  };
}

test("home shallow traversal: top level plus one non-hidden level, never full BFS", async () => {
  const home = await tmpDir("host-home-");
  try {
    await write(home, "README.md");
    await write(home, ".env", "SECRET=not-read");
    await write(home, "visible/child.txt");
    await write(home, "visible/nested/deep.txt");
    await write(home, ".hiddenTop/secret.txt");
    await write(home, ".cache/big.bin");
    await write(home, "node_modules/pkg/index.js");
    const entries = await listWorkspaceEntries({
      kind: "shallow",
      root: home,
      maxEntries: 50000,
      excludedDirectories: [".cache", "node_modules"]
    }, localHost(signal()));
    const paths = entries.map((entry) => entry.path).sort();
    assert.ok(paths.includes("README.md"));
    assert.ok(paths.includes(".env"));
    assert.ok(paths.includes("visible"));
    assert.ok(paths.includes("visible/child.txt"));
    assert.ok(paths.includes(".hiddenTop"));
    assert.ok(!paths.includes(".hiddenTop/secret.txt"), "hidden top-level dirs are not descended");
    assert.ok(paths.includes("visible/nested"), "depth-1 directory entry is visible");
    assert.ok(!paths.includes("visible/nested/deep.txt"), "depth-2 contents are not indexed");
    assert.ok(!paths.some((p) => p.startsWith(".cache")), "excluded top-level dir omitted");
    assert.ok(!paths.some((p) => p.startsWith("node_modules")), "excluded dependency dir omitted");
    assert.ok(paths.length < 12);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("shallow traversal clamps maxEntries to 2000 and time budget to 100ms", async () => {
  const huge = {
    readdir: async () => Array.from({ length: 2500 }, (_, i) => dirent(`f${String(i).padStart(4, "0")}.txt`, "file"))
  };
  const host = { fs: huge, path, signal: signal() };
  const entries = await listWorkspaceEntries({
    kind: "shallow",
    root: "/fake-home",
    maxEntries: 50000,
    excludedDirectories: [],
    timeBudgetMs: 5000
  }, host);
  assert.equal(entries.length, 2000, "hard cap is 2000 even when caller asks for more");

  const started = Date.now();
  let calls = 0;
  const slow = {
    readdir: async (absolute) => {
      calls += 1;
      if (absolute === "/fake-home") return [dirent("a", "dir"), dirent("b", "dir"), dirent("c", "dir")];
      await sleep(60);
      return [dirent(`${path.basename(absolute)}-child.txt`, "file")];
    }
  };
  const budgeted = await listWorkspaceEntries({
    kind: "shallow",
    root: "/fake-home",
    maxEntries: 5000,
    excludedDirectories: []
  }, { fs: slow, path, signal: signal() });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 260, `bounded wall time, got ${elapsed}ms`);
  assert.ok(calls <= 3, `stops starting new dirs after budget, calls=${calls}`);
  assert.ok(!budgeted.some((entry) => entry.path.startsWith("c/")), "third dir never scanned");
});

test("symlinks are not followed and permission errors are skipped", async () => {
  const home = await tmpDir("host-perm-");
  const locked = path.join(home, "locked");
  try {
    await write(home, "ok/good.txt");
    await write(home, "locked/secret.txt");
    await fs.symlink(home, path.join(home, "loop"), "dir");
    await fs.symlink(home, path.join(home, "ok", "up"), "dir");
    await fs.chmod(locked, 0o000);
    const entries = await listWorkspaceEntries({
      kind: "tree",
      root: home,
      maxEntries: 1000,
      excludedDirectories: []
    }, localHost(signal()));
    const paths = entries.map((entry) => entry.path);
    assert.ok(paths.includes("ok/good.txt"));
    assert.ok(!paths.some((p) => p.startsWith("locked/")), "unreadable dir skipped");
    assert.ok(!paths.some((p) => p.includes("loop/")), "symlink loop never traversed");
    assert.ok(!paths.some((p) => p.includes("ok/up/")), "nested symlink never traversed");
    assert.ok(paths.length < 10, "no recursion through symlink loop");
  } finally {
    await fs.chmod(locked, 0o755).catch(() => {});
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("home workspace: no full tree BFS; bare queries use shallow index; slash uses one directory listing", async () => {
  const home = await tmpDir("host-home-mode-");
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await write(home, "README.md");
    await write(home, "visible/child.txt");
    await write(home, "visible/nested/deep.txt");
    await write(home, ".hiddenTop/secret.txt");
    await write(home, ".cache/big.bin");
    await write(home, "node_modules/pkg/index.js");
    const calls = [];
    const read = async (request, s) => {
      calls.push(request);
      return localRead(request, s);
    };
    const config = {
      maxResults: 20,
      maxEntries: 50000,
      excludedDirectories: [".cache", "node_modules"]
    };
    const search = new WorkspaceFileSearch(home, config, read);
    assert.equal(isHomeWorkspace(home), true);
    assert.equal(isHomeWorkspace(path.join(home, "sub")), false);

    let rows = await search.list("", signal());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "directory");
    assert.ok(rows.some((row) => row.path === "README.md"));
    assert.ok(!rows.some((row) => row.path === "visible/child.txt"), "empty query lists top level only");

    rows = await search.list("child", signal());
    assert.equal(calls.length, 2);
    assert.equal(calls[1].kind, "shallow");
    assert.equal(calls[1].maxEntries, 2000);
    assert.ok(calls[1].timeBudgetMs <= 100);
    assert.ok(rows.some((row) => row.path === "visible/child.txt"));

    const beforeReuse = calls.length;
    rows = await search.list("ch", signal());
    assert.equal(calls.length, beforeReuse, "warm home query uses cached shallow index");
    assert.ok(rows.some((row) => row.path === "visible/child.txt"));

    rows = await search.list("deep", signal());
    assert.deepEqual(rows, [], "deep files are not indexed by home shallow index");
    assert.equal(calls.length, beforeReuse, "no rescan for deep miss");

    rows = await search.list("visible/", signal());
    assert.equal(calls.at(-1).kind, "directory");
    assert.ok(rows.some((row) => row.path === "visible/child.txt"));
    assert.ok(rows.some((row) => row.path === "visible/nested"));

    rows = await search.list("visible/nested/", signal());
    assert.ok(rows.some((row) => row.path === "visible/nested/deep.txt"), "explicit directory navigation still works");

    rows = await search.list("../outside", signal());
    assert.deepEqual(rows, [], "directory traversal outside root remains blocked");

    rows = await search.list(".hiddenTop/", signal());
    assert.ok(rows.some((row) => row.path === ".hiddenTop/secret.txt"), "explicit directory navigation into hidden dir works");
    assert.equal(calls.at(-1).kind, "directory");
  } finally {
    process.env.HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("project index: TTL cache, lazy refresh, concurrent dedupe, stale-while-refresh", async () => {
  const otherHome = await tmpDir("host-other-home-");
  const oldHome = process.env.HOME;
  process.env.HOME = otherHome;
  const proj = await tmpDir("host-project-");
  try {
    await write(proj, "src/a.ts");
    await write(proj, "docs/readme.md");
    await write(proj, "node_modules/dep/x.js");
    let calls = [];
    let delay = 0;
    let failNext = false;
    const read = async (request, s) => {
      calls.push(request);
      if (delay) await sleep(delay);
      if (failNext) {
        failNext = false;
        throw new Error("simulated scan failure");
      }
      return localRead(request, s);
    };
    const config = {
      maxResults: 20,
      maxEntries: 8000,
      excludedDirectories: ["node_modules"]
    };
    const search = new WorkspaceFileSearch(proj, config, read, { ttlMs: 80, scanBudgetMs: 500 });
    const ctl = new AbortController();

    let rows = await search.list("a", ctl.signal);
    assert.equal(calls.length, 1);
    assert.ok(rows.some((row) => row.path === "src/a.ts"));
    assert.ok(!rows.some((row) => row.path.includes("node_modules")));

    rows = await search.list("readme", ctl.signal);
    assert.equal(calls.length, 1, "warm project query hits cache");
    assert.ok(rows.some((row) => row.path === "docs/readme.md"));

    search.invalidate();
    rows = await search.list("a", ctl.signal);
    assert.equal(calls.length, 1, "tool/result invalidation never triggers a scan within TTL");
    await sleep(30);
    rows = await search.list("a", ctl.signal);
    assert.equal(calls.length, 1, "no scan before TTL expires");

    await write(proj, "src/newfile.ts");
    await sleep(70);
    delay = 60;
    const started = Date.now();
    rows = await search.list("newfile", ctl.signal);
    const firstLatency = Date.now() - started;
    assert.ok(firstLatency < 50, `stale index answers immediately, got ${firstLatency}ms`);
    assert.deepEqual(rows, [], "stale refresh still returns previous snapshot");
    assert.equal(calls.length, 2, "TTL expiry triggers one lazy background refresh");

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, (_, i) => search.list(i % 2 ? "newfile" : "a", ctl.signal))
    );
    assert.equal(calls.length, 2, "concurrent queries coalesce onto one refresh");
    assert.ok(concurrent.every((result) => !result.some((row) => row.path === "src/newfile.ts")));
    assert.ok(concurrent.some((result) => result.some((row) => row.path === "src/a.ts")));

    await sleep(90);
    rows = await search.list("newfile", ctl.signal);
    assert.equal(calls.length, 2, "settled refresh is cached");
    assert.ok(rows.some((row) => row.path === "src/newfile.ts"), "new snapshot visible after refresh completes");

    delay = 0;
    search.invalidate();
    await sleep(90);
    failNext = true;
    rows = await search.list("a", ctl.signal);
    assert.ok(rows.some((row) => row.path === "src/a.ts"), "old snapshot retained during/after failed refresh");
    assert.equal(calls.length, 3);
    await sleep(20);
    rows = await search.list("newfile", ctl.signal);
    assert.equal(calls.length, 3, "failed refresh is backed off for TTL");
    assert.ok(rows.some((row) => row.path === "src/newfile.ts"));

    search.dispose();
    rows = await search.list("a", ctl.signal);
    assert.deepEqual(rows, [], "disposed search returns no candidates");
  } finally {
    process.env.HOME = oldHome;
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(otherHome, { recursive: true, force: true });
  }
});

test("cold project queries are concurrent-deduped", async () => {
  const otherHome = await tmpDir("host-other-home2-");
  const oldHome = process.env.HOME;
  process.env.HOME = otherHome;
  const proj = await tmpDir("host-project2-");
  try {
    await write(proj, "src/a.ts");
    await write(proj, "src/b.ts");
    let reads = 0;
    const read = async (request, s) => {
      reads += 1;
      await sleep(50);
      return localRead(request, s);
    };
    const search = new WorkspaceFileSearch(proj, {
      maxResults: 20,
      maxEntries: 8000,
      excludedDirectories: []
    }, read);
    const [a, b] = await Promise.all([search.list("a", signal()), search.list("b", signal())]);
    assert.equal(reads, 1, "two cold queries share one traversal");
    assert.ok(a.some((row) => row.path === "src/a.ts"));
    assert.ok(b.some((row) => row.path === "src/b.ts"));
    search.dispose();
  } finally {
    process.env.HOME = oldHome;
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(otherHome, { recursive: true, force: true });
  }
});

test("config defaults: maxEntries 8000, home caps, TTL, diagnostic environment switch", async () => {
  assert.equal(DEFAULT_FILE_SEARCH_MAX_ENTRIES, 8000);
  assert.equal(DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS, 300);
  assert.equal(DEFAULT_FILE_SEARCH_INDEX_TTL_MS, 30000);
  assert.equal(HOME_FILE_SEARCH_MAX_ENTRIES, 2000);
  assert.equal(HOME_FILE_SEARCH_SCAN_BUDGET_MS, 100);
  assert.equal(FILE_REFERENCE_DIAGNOSTIC_ENV, "DSH_FILE_REFERENCE_DIAGNOSTIC");
  const defaults = LocalFileReferenceService.Config({});
  assert.equal(defaults.maxResults, 20);
  assert.equal(defaults.maxEntries, 8000);
  assert.deepEqual(defaults.excludedDirectories, [
    ".git", "node_modules", "dist", "build", "out", "coverage", "target",
    ".next", ".nuxt", ".turbo", ".venv", "__pycache__", ".pytest_cache",
    ".mypy_cache", ".gradle"
  ]);

  const home = await tmpDir("host-diag-");
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const oldDiag = process.env[FILE_REFERENCE_DIAGNOSTIC_ENV];
  try {
    await write(home, "a.txt");
    delete process.env[FILE_REFERENCE_DIAGNOSTIC_ENV];
    const originalStderrWrite = process.stderr.write;
    const quiet = [];
    process.stderr.write = (chunk) => { quiet.push(String(chunk)); return true; };
    try {
      const s1 = new WorkspaceFileSearch(home, { maxResults: 20, maxEntries: 8000, excludedDirectories: [] }, localRead);
      await s1.list("a", signal());
      s1.dispose();
    } finally {
      process.stderr.write = originalStderrWrite;
    }
    assert.ok(!quiet.join("").includes("file-reference-local:diag"), "no diagnostics by default");

    process.env[FILE_REFERENCE_DIAGNOSTIC_ENV] = "1";
    const noisy = [];
    process.stderr.write = (chunk) => { noisy.push(String(chunk)); return true; };
    try {
      const s2 = new WorkspaceFileSearch(home, { maxResults: 20, maxEntries: 8000, excludedDirectories: [] }, localRead);
      await s2.list("a", signal());
      s2.invalidate();
      s2.dispose();
    } finally {
      process.stderr.write = originalStderrWrite;
    }
    const logs = noisy.join("");
    assert.ok(logs.includes("[file-reference-local:diag]"), "diagnostic logs enabled only by env");
    assert.ok(logs.includes("home_shallow_ready"));
    assert.ok(logs.includes("invalidate_ignored"));
  } finally {
    if (oldDiag === undefined) delete process.env[FILE_REFERENCE_DIAGNOSTIC_ENV];
    else process.env[FILE_REFERENCE_DIAGNOSTIC_ENV] = oldDiag;
    process.env.HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("home directory query does not build an index and out-of-root paths stay empty", async () => {
  const home = await tmpDir("host-home-dir-");
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await write(home, "visible/a.txt");
    await write(home, "visible/.hidden.txt");
    await write(home, ".cache/big.bin");
    const calls = [];
    const search = new WorkspaceFileSearch(home, {
      maxResults: 20,
      maxEntries: 8000,
      excludedDirectories: [".cache"]
    }, async (request, s) => {
      calls.push(request);
      return localRead(request, s);
    });
    let rows = await search.list("visible/", signal());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "directory");
    assert.ok(rows.some((row) => row.path === "visible/a.txt"));
    assert.ok(!rows.some((row) => row.path === "visible/.hidden.txt"), "hidden entries omitted unless fragment starts with dot");
    rows = await search.list("visible/.", signal());
    assert.ok(rows.some((row) => row.path === "visible/.hidden.txt"), "dot fragment reveals hidden entries");
    assert.equal(calls.length, 2);
    assert.equal(calls.filter((call) => call.kind === "tree" || call.kind === "shallow").length, 0, "directory queries never build an index");
    rows = await search.list("./", signal());
    assert.ok(rows.length >= 1);
    rows = await search.list("/etc/", signal());
    assert.deepEqual(rows, [], "absolute directory outside root stays empty");
  } finally {
    process.env.HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("project tree scan honors maxEntries, wall-clock budget and skips EACCES directories", async () => {
  // Entry cap on a normal tree.
  const rootEntries = Array.from({ length: 300 }, (_, i) => dirent(`f${String(i).padStart(3, "0")}.txt`, "file"));
  const capped = await listWorkspaceEntries({
    kind: "tree",
    root: "/fake-proj",
    maxEntries: 50,
    excludedDirectories: []
  }, { fs: { readdir: async () => rootEntries }, path, signal: signal() });
  assert.equal(capped.length, 50, "tree stops at maxEntries");

  // Wall-clock budget on a slow tree.
  const started = Date.now();
  const slowDirs = ["d0", "d1", "d2", "d3"];
  const slow = {
    readdir: async (absolute) => {
      if (absolute === "/fake-slow") return slowDirs.map((name) => dirent(name, "dir"));
      await sleep(60);
      return [dirent(`${path.basename(absolute)}-child.txt`, "file")];
    }
  };
  const budgeted = await listWorkspaceEntries({
    kind: "tree",
    root: "/fake-slow",
    maxEntries: 8000,
    excludedDirectories: [],
    timeBudgetMs: 100
  }, { fs: slow, path, signal: signal() });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 350, `bounded tree wall time, got ${elapsed}ms`);
  assert.ok(!budgeted.some((entry) => entry.path.startsWith("d3/")), "late dirs skipped by budget");

  // Permission errors below the root are skipped, not fatal.
  const permFs = {
    readdir: async (absolute) => {
      if (absolute === "/fake-perm") return [dirent("ok", "dir"), dirent("locked", "dir")];
      if (absolute === "/fake-perm/locked") {
        const error = new Error("permission denied");
        error.code = "EACCES";
        throw error;
      }
      return [dirent("good.txt", "file")];
    }
  };
  const perm = await listWorkspaceEntries({
    kind: "tree",
    root: "/fake-perm",
    maxEntries: 100,
    excludedDirectories: []
  }, { fs: permFs, path, signal: signal() });
  assert.ok(perm.some((entry) => entry.path === "ok/good.txt"));
  assert.ok(!perm.some((entry) => entry.path.startsWith("locked/")), "EACCES dir contributes no entries");
  assert.ok(perm.some((entry) => entry.path === "locked"), "unreadable directory still appears as its own entry");
});

test("normal project index request uses maxEntries 8000 and 300ms scan budget", async () => {
  const proj = await tmpDir("host-budget-");
  const oldHome = process.env.HOME;
  process.env.HOME = path.join(proj, ".."); // ensure the project itself is not $HOME
  try {
    await write(proj, "src/a.ts");
    const requests = [];
    const search = new WorkspaceFileSearch(proj, {
      maxResults: 20,
      maxEntries: 8000,
      excludedDirectories: []
    }, async (request, s) => {
      requests.push(request);
      return localRead(request, s);
    });
    await search.list("a", signal());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].kind, "tree");
    assert.equal(requests[0].maxEntries, 8000);
    assert.equal(requests[0].timeBudgetMs, 300);
    search.dispose();
  } finally {
    process.env.HOME = oldHome;
    await fs.rm(proj, { recursive: true, force: true });
  }
});


test("config fragment parses and is accepted by the plugin Config schema", () => {
  const require = createRequire(import.meta.url);
  const yaml = require("js-yaml");
  const fragmentPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "config-file-reference-local.patch.yml");
  const parsed = yaml.load(fsSync.readFileSync(fragmentPath, "utf8"));
  assert.ok(Array.isArray(parsed) && parsed.length === 1);
  assert.equal(parsed[0].id, "file-reference-local");
  const config = parsed[0].config;
  const validated = LocalFileReferenceService.Config(config);
  assert.equal(validated.maxResults, 20);
  assert.equal(validated.maxEntries, 8000);
  assert.equal(validated.excludedDirectories.length, 24);
  for (const name of [".git", "node_modules", "target", ".venv", ".cache", ".conda", ".npm", ".npm-global", ".vscode-server", ".rustup", ".local", ".apptainer", ".apptainer_tmp"]) {
    assert.ok(validated.excludedDirectories.includes(name), `missing exclusion ${name}`);
  }
  assert.ok(!validated.excludedDirectories.includes(".dsh"), "DSH config dir stays navigable");
});
