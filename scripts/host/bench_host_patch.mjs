#!/usr/bin/env node
// Benchmark for the patched host file-reference-local index (0.4.0-rc.1 / 0.4.0-rc.2).
// Run from scripts/host: node bench_host_patch.mjs [--out path.json]
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  WorkspaceFileSearch,
  listWorkspaceEntries,
  HOME_FILE_SEARCH_MAX_ENTRIES,
  HOME_FILE_SEARCH_SCAN_BUDGET_MS,
  DEFAULT_FILE_SEARCH_MAX_ENTRIES,
  DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS,
  DEFAULT_FILE_SEARCH_INDEX_TTL_MS
} from "./patched-lib-index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const outArg = process.argv.indexOf("--out");
const outPath = outArg >= 0 ? process.argv[outArg + 1] : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const signal = () => new AbortController().signal;
const localRead = (request, s) => listWorkspaceEntries(request, { fs, path, signal: s });
const fragment = yaml.load(fsSync.readFileSync(path.join(here, "config-file-reference-local.patch.yml"), "utf8"))[0].config;
const config = { maxResults: fragment.maxResults, maxEntries: fragment.maxEntries, excludedDirectories: fragment.excludedDirectories };

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
  return {
    n: samples.length,
    min: +sorted[0].toFixed(2),
    p50: +q(0.5).toFixed(2),
    p95: +q(0.95).toFixed(2),
    max: +sorted[sorted.length - 1].toFixed(2),
    mean: +(samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(2)
  };
}
async function timed(fn) {
  const started = performance.now();
  const value = await fn();
  return { ms: performance.now() - started, value };
}

const report = {
  target: "@deepseek-ai/dsh@0.4.0-rc.1/0.4.0-rc.2 dsh-file-reference-local/lib/index.js (patched)",
  node: process.version,
  homedir: os.homedir(),
  config: { maxResults: config.maxResults, maxEntries: config.maxEntries, excludedDirectoriesCount: config.excludedDirectories.length },
  constants: {
    DEFAULT_FILE_SEARCH_MAX_ENTRIES,
    DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS,
    DEFAULT_FILE_SEARCH_INDEX_TTL_MS,
    HOME_FILE_SEARCH_MAX_ENTRIES,
    HOME_FILE_SEARCH_SCAN_BUDGET_MS
  },
  home: {},
  project: {},
  synthetic: {}
};

// ---------- real $HOME workspace (home shallow mode) ----------
const home = os.homedir();
{
  const emptyRows = [];
  const coldRows = [];
  const coldReadCounts = [];
  const coldKinds = [];
  for (let i = 0; i < 5; i += 1) {
    const reads = [];
    const search = new WorkspaceFileSearch(home, config, async (request, s) => {
      const started = performance.now();
      const entries = await localRead(request, s);
      reads.push({ kind: request.kind, maxEntries: request.maxEntries, timeBudgetMs: request.timeBudgetMs, entries: entries.length, ms: +(performance.now() - started).toFixed(2) });
      return entries;
    });
    const empty = await timed(() => search.list("", signal()));
    emptyRows.push(empty.ms);
    const cold = await timed(() => search.list("a", signal()));
    coldRows.push(cold.ms);
    coldReadCounts.push(reads.length);
    coldKinds.push(...reads.map((r) => r.kind));
    if (i === 0) {
      report.home.firstEmptyResult = { ms: +empty.ms.toFixed(2), rows: empty.value.length };
      report.home.firstColdResult = { ms: +cold.ms.toFixed(2), rows: cold.value.length };
      report.home.firstColdReads = reads;
    }
    search.dispose();
  }
  report.home.emptyQuery = stats(emptyRows);
  report.home.bareQueryCold = stats(coldRows);
  report.home.coldReadCounts = coldReadCounts;
  report.home.coldReadKinds = [...new Set(coldKinds)];

  // Warm index, repeated bare queries, then invalidation (tool/result) and a burst of 8.
  const reads = [];
  const search = new WorkspaceFileSearch(home, config, async (request, s) => {
    const entries = await localRead(request, s);
    reads.push(request.kind);
    return entries;
  });
  await search.list("a", signal());
  const afterColdReads = reads.length;
  const warmQueries = ["a", "ai", "doc", "task", "readme", "xyz_no_match", "s", "proj", "bin", ".bash"];
  const warmSamples = [];
  for (let round = 0; round < 4; round += 1) {
    for (const q of warmQueries) {
      const r = await timed(() => search.list(q, signal()));
      warmSamples.push(r.ms);
    }
  }
  report.home.bareQueryWarm = stats(warmSamples);

  const slashRows = [];
  const slashQueries = [];
  try {
    const top = fsSync.readdirSync(home, { withFileTypes: true });
    const dirs = top.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
    for (const name of dirs.filter((n) => !n.startsWith(".")).slice(0, 2)) slashQueries.push(`${name}/`);
    if (dirs.includes(".dsh")) slashQueries.push(".dsh/");
  } catch { /* fall back to a fixed query below */ }
  if (slashQueries.length === 0) slashQueries.push(".dsh/");
  for (const q of slashQueries) {
    const r = await timed(() => search.list(q, signal()));
    slashRows.push({ query: q, ms: +r.ms.toFixed(2), rows: r.value.length });
  }
  report.home.slashQueries = slashRows;

  // tool/result invalidation while TTL is fresh: must not drop cache or rescan.
  const beforeInvalidate = reads.length;
  let maxBurst = 0;
  for (let i = 0; i < 8; i += 1) {
    search.invalidate();
    const r = await timed(() => search.list("a", signal()));
    maxBurst = Math.max(maxBurst, r.ms);
  }
  report.home.invalidateBurst8 = {
    additionalReads: reads.length - beforeInvalidate,
    maxMs: +maxBurst.toFixed(2),
    readsAfterCold: afterColdReads
  };

  // Still inside the 30s production TTL after a wait: no refresh may start.
  await sleep(120);
  const within = await timed(() => search.list("a", signal()));
  report.home.withinTtlAfterWait = { ms: +within.ms.toFixed(2), additionalReads: reads.length - beforeInvalidate };
  search.dispose();
}

// Short-TTL deterministic stale-while-refresh check on real home.
{
  const reads = [];
  const search = new WorkspaceFileSearch(home, config, async (request, s) => {
    reads.push(request.kind);
    await sleep(80); // prove stale callers do not wait for the refresh
    return localRead(request, s);
  }, { ttlMs: 200 });
  await search.list("a", signal());
  await sleep(240);
  const first = await timed(() => search.list("a", signal()));
  const second = await timed(() => search.list("a", signal()));
  const readsAfterTwoStale = reads.length;
  await sleep(130);
  const final = await timed(() => search.list("a", signal()));
  report.home.shortTtl = {
    ttlMs: 200,
    refreshDelayMs: 80,
    staleFirstMs: +first.ms.toFixed(2),
    staleSecondMs: +second.ms.toFixed(2),
    readsAfterTwoStale,
    finalReadsAfterWait: reads.length,
    postRefreshMs: +final.ms.toFixed(2)
  };
  search.dispose();
}

// ---------- real small project (task directory) ----------
{
  const proj = path.resolve(here, "..", "..");
  const reads = [];
  const search = new WorkspaceFileSearch(proj, config, async (request, s) => {
    const entries = await localRead(request, s);
    reads.push({ kind: request.kind, entries: entries.length });
    return entries;
  });
  const cold = await timed(() => search.list("host", signal()));
  const warm = [];
  for (let i = 0; i < 20; i += 1) {
    const r = await timed(() => search.list(i % 2 ? "script" : "host", signal()));
    warm.push(r.ms);
  }
  search.invalidate();
  const afterInvalidate = await timed(() => search.list("host", signal()));
  report.project = {
    root: proj,
    coldMs: +cold.ms.toFixed(2),
    coldRows: cold.value.length,
    coldReads: reads,
    warm: stats(warm),
    invalidateAdditionalReads: reads.length - 1,
    afterInvalidateMs: +afterInvalidate.ms.toFixed(2)
  };
  search.dispose();
}

// ---------- synthetic larger project: 4000 files, 40 dirs ----------
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "host-bench-proj-"));
  try {
    for (let d = 0; d < 40; d += 1) {
      const dir = path.join(root, `pkg${String(d).padStart(2, "0")}`, "src");
      await fs.mkdir(dir, { recursive: true });
      await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(dir, `file${String(i).padStart(3, "0")}.ts`), "x")));
    }
    const reads = [];
    const search = new WorkspaceFileSearch(root, config, async (request, s) => {
      const entries = await localRead(request, s);
      reads.push(entries.length);
      return entries;
    });
    const cold = await timed(() => search.list("file050", signal()));
    const warmSamples = [];
    for (let i = 0; i < 20; i += 1) warmSamples.push((await timed(() => search.list("file050", signal()))).ms);
    report.synthetic = {
      files: 4000,
      coldMs: +cold.ms.toFixed(2),
      coldEntries: reads[0],
      cappedOrBudgeted: reads[0] < 4000,
      coldRows: cold.value.length,
      warm: stats(warmSamples)
    };
    search.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const text = JSON.stringify(report, null, 2);
if (outPath) {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, text + "\n");
}
process.stdout.write(text + "\n");
