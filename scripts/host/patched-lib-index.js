import z from "@deepseek-ai/schemastery";
import { HarnessError } from "@deepseek-ai/dsh-error";
import FileReferenceService, { FILE_REFERENCE_PROMPT } from "@deepseek-ai/dsh-file-reference";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z as z$1 } from "zod";
import "@deepseek-ai/dsh-file-reference/grammar";
//#region lib/types/list-workspace-entries.js
/**
* Reads of one workspace tree for `@file` completion. {@link listWorkspaceEntries} is self-contained, so the same function
* reads the Harness host through `node:fs/promises` and an execution host through `ctx.execHosts.define()`.
*
* @module @deepseek-ai/dsh-file-reference-local/src/list-workspace-entries
*/
/** Valid result of {@link listWorkspaceEntries}. */
const workspaceEntriesSchema = z$1.array(z$1.object({
	path: z$1.string(),
	kind: z$1.enum(["file", "directory"])
}));
/**
* Read the regular files and directories of one workspace tree in name order, without following symbolic links.
* A traversal returns each entry's path relative to the root. A directory listing returns each entry's path as the
* request's `directory` followed by the entry's name, and returns nothing for a directory that is outside the root,
* lies inside an excluded directory, is reached through a symbolic link, is missing, or cannot be read.
*
* Sent as source text through `ctx.execHosts.define()`, so it references only its parameters and JavaScript globals.
*
* @param request - the root, the traversal or directory to read, and the entry bounds.
* @param host - filesystem and path access of the machine that holds the tree, and cancellation.
* @returns entries with `/`-separated paths: at most `maxEntries` of a traversal, and at most what `host.limits` lets
*   one message hold.
* @throws the filesystem error when a traversal cannot read its root, so a caller never takes an unreadable workspace
*   for an empty one, and the abort reason once `host.signal` aborts. An unreadable directory below the root contributes
*   no entries.
*/
async function listWorkspaceEntries(request, host) {
	host.signal.throwIfAborted();
	const root = host.path.resolve(request.root);
	const excluded = new Set(request.excludedDirectories);
	const isTree = request.kind === "tree";
	const isShallow = request.kind === "shallow";
	const maxEntries = isTree ? request.maxEntries : isShallow ? Math.min(request.maxEntries ?? 2000, 2000) : Number.POSITIVE_INFINITY;
	const defaultBudgetMs = isTree ? 300 : isShallow ? 100 : Number.POSITIVE_INFINITY;
	const budgetMs = isShallow ? Math.min(Number.isFinite(request.timeBudgetMs) ? request.timeBudgetMs : 100, 100) : Number.isFinite(request.timeBudgetMs) ? request.timeBudgetMs : defaultBudgetMs;
	const timed = isTree || isShallow;
	const deadline = timed ? Date.now() + budgetMs : Number.POSITIVE_INFINITY;
	const outOfTime = () => timed && Date.now() >= deadline;
	let messageBytes = Number.POSITIVE_INFINITY;
	if (host.limits !== void 0) messageBytes = host.limits.maxMessageBytes - 4096;
	const entries = [];
	if (maxEntries <= 0) return entries;
	const directories = [];
	if (isTree || isShallow) directories.push({
		absolute: root,
		display: "",
		depth: 0
	});
	else {
		const absolute = host.path.resolve(root, request.directory);
		const fromRoot = host.path.relative(root, absolute);
		if (fromRoot === ".." || fromRoot.startsWith(`..${host.path.sep}`)) return entries;
		/* v8 ignore next -- only Windows can produce a cross-volume absolute relative path */
		if (host.path.isAbsolute(fromRoot)) return entries;
		let current = root;
		for (const segment of fromRoot.split(host.path.sep).filter(Boolean)) {
			if (excluded.has(segment)) return entries;
			current = host.path.join(current, segment);
			try {
				const status = await host.fs.lstat(current);
				host.signal.throwIfAborted();
				if (status.isSymbolicLink() || !status.isDirectory()) return entries;
			} catch (_missing) {
				host.signal.throwIfAborted();
				return entries;
			}
		}
		directories.push({
			absolute,
			display: request.directory,
			depth: 0
		});
	}
	for (let index = 0; index < directories.length; index += 1) {
		const directory = directories[index];
		host.signal.throwIfAborted();
		if (outOfTime()) break;
		let listed;
		try {
			listed = await host.fs.readdir(directory.absolute, { withFileTypes: true });
		} catch (error) {
			host.signal.throwIfAborted();
			const ignored = error !== null && typeof error === "object" && ["EACCES", "EPERM", "ENOENT", "ENOTDIR"].includes(error.code);
			if (isTree && directory.absolute === root && !ignored) throw error;
			continue;
		}
		host.signal.throwIfAborted();
		listed.sort((left, right) => Number(left.name > right.name) - Number(left.name < right.name));
		for (const entry of listed) {
			if (outOfTime()) return entries;
			if (entry.isSymbolicLink()) continue;
			const isDirectory = entry.isDirectory();
			if (isDirectory && excluded.has(entry.name)) continue;
			if (!isDirectory && !entry.isFile()) continue;
			if (request.kind === "directory" && !request.hidden && entry.name.startsWith(".")) continue;
			const path = `${directory.display}${entry.name}`;
			messageBytes -= 2 * path.length + 64;
			if (messageBytes < 0) return entries;
			entries.push({
				path,
				kind: isDirectory ? "directory" : "file"
			});
			if (entries.length >= maxEntries) return entries;
			if (isTree && isDirectory) directories.push({
				absolute: host.path.join(directory.absolute, entry.name),
				display: `${path}/`,
				depth: directory.depth + 1
			});
			else if (isShallow && isDirectory && directory.depth === 0 && !entry.name.startsWith(".")) directories.push({
				absolute: host.path.join(directory.absolute, entry.name),
				display: `${path}/`,
				depth: 1
			});
		}
	}
	return entries;
}
//#endregion
//#region lib/types/search.js
/**
* Workspace discovery for `@file` completion. The index contains paths
* only: selected values remain ordinary prompt text and file contents stay
* behind the model-facing `read` tool.
*
* @module @deepseek-ai/dsh-file-reference-local/src/search
*/
/** Default maximum entries retained in one workspace search index. */
const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 8e3;
/** Default wall-clock budget for one project tree scan. */
const DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS = 3e2;
/** Default lifetime of a settled index snapshot before a lazy background refresh. */
const DEFAULT_FILE_SEARCH_INDEX_TTL_MS = 3e4;
/** Entry cap and wall-clock budget for the home-directory shallow index. */
const HOME_FILE_SEARCH_MAX_ENTRIES = 2e3;
const HOME_FILE_SEARCH_SCAN_BUDGET_MS = 1e2;
/** Default: the optional Git-aware index is attempted for local non-home project trees. */
const DEFAULT_FILE_SEARCH_GIT_AWARE = true;
/** Hard cap on one `git ls-files -z` stdout; larger output falls back to the workspace walk. */
const GIT_LS_FILES_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
/** Read-only Git enumeration arguments; passed as an array and never through a shell. */
const GIT_LS_FILES_ARGS = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
/** Dedicated diagnostic log switch; normal runs emit nothing. */
const FILE_REFERENCE_DIAGNOSTIC_ENV = "DSH_FILE_REFERENCE_DIAGNOSTIC";
function diagnosticEnabled() {
	return process.env[FILE_REFERENCE_DIAGNOSTIC_ENV] === "1";
}
function logDiagnostic(event, details) {
	if (!diagnosticEnabled()) return;
	try {
		process.stderr.write(`[file-reference-local:diag] ${JSON.stringify({
			event,
			...details
		})}\n`);
	} catch {}
}
/**
* Directory basenames omitted from traversal unless the deployment overrides
* them: version-control and dependency stores plus build-output names that no
* ecosystem also uses for sources. Generated files carry the basenames of the
* sources that produced them, so an unfiltered tree both spends the entry
* budget twice and ranks `dist/x.js` beside `src/x.ts` for every query.
*
* `lib` is deliberately absent: Ruby gems and many npm packages keep their
* sources there, and excluding it would make `@` miss those sources entirely
* and silently. A workspace that builds into `lib` adds it through
* `excludedDirectories`.
*/
const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES = [
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"target",
	".next",
	".nuxt",
	".turbo",
	".venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".gradle"
];
/**
* Read a tree of the Harness host's own filesystem.
* @param request - the traversal or directory to read.
* @param signal - cancels the read.
* @returns the entries {@link listWorkspaceEntries} reports for the request.
*/
const readLocalWorkspace = (request, signal) => listWorkspaceEntries(request, {
	fs,
	path,
	signal
});
/** True when the workspace root is the current user's home directory. */
function isHomeWorkspace(root) {
	try {
		return path.resolve(root) === path.resolve(os.homedir());
	} catch {
		return false;
	}
}
/**
* Spawn `git` directly with an argument array (no shell), bounded output and a deadline.
* @param args - complete argument vector after the executable name.
* @param options - timeout, output cap and abort signal.
* @returns stdout text.
* @throws the process, timeout, output-cap or abort error.
*/
function runGitCommand(args, options) {
	return new Promise((resolvePromise, rejectPromise) => {
		execFile("git", args, {
			encoding: "utf8",
			maxBuffer: options.maxBufferBytes,
			timeout: Math.max(1, Math.ceil(options.timeoutMs)),
			killSignal: "SIGKILL",
			signal: options.signal,
			windowsHide: true
		}, (error, stdout) => {
			if (error !== null) rejectPromise(error);
			else resolvePromise(typeof stdout === "string" ? stdout : "");
		});
	});
}
/**
* Run one injected or default Git enumeration under the same deadline and abort signal,
* so a slow or hung runner cannot hold the index build past its scan budget.
*/
function runGitWithDeadline(runGit, args, options) {
	return new Promise((resolvePromise, rejectPromise) => {
		const signal = options.signal;
		if (signal?.aborted) {
			try {
				signal.throwIfAborted();
			} catch (error) {
				rejectPromise(error);
			}
			return;
		}
		let settled = false;
		let timer;
		const cleanup = () => {
			if (timer !== void 0) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const settle = (callback, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			callback(value);
		};
		const onAbort = () => {
			settle(rejectPromise, errorReason(signal.reason, "file search aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
			timer = setTimeout(() => {
				settle(rejectPromise, new Error("git ls-files timed out"));
			}, options.timeoutMs);
		}
		Promise.resolve().then(() => runGit(args, options)).then((value) => {
			settle(resolvePromise, value);
		}, (error) => {
			settle(rejectPromise, error);
		});
	});
}
/**
* Convert NUL-delimited `git ls-files -z` output into deterministic file and ancestor-directory
* entries. Any path segment matching an excluded directory removes the file (and thus its
* derived directories); paths are `/`-separated and directories carry no trailing slash.
*/
function parseGitLsFilesOutput(stdout, request, maxBufferBytes) {
	const raw = typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString("utf8") : stdout == null ? "" : String(stdout);
	if (Buffer.byteLength(raw, "utf8") > maxBufferBytes) return null;
	const excluded = new Set(request.excludedDirectories ?? []);
	const entries = new Map();
	for (const filePath of raw.split("\0")) {
		if (filePath === "" || filePath.startsWith("/")) continue;
		const segments = filePath.split("/");
		if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || /^[A-Za-z]:$/.test(segment))) continue;
		if (segments.some((segment) => excluded.has(segment))) continue;
		let prefix = "";
		for (let index = 0; index < segments.length - 1; index += 1) {
			prefix = index === 0 ? segments[index] : `${prefix}/${segments[index]}`;
			if (!entries.has(prefix)) entries.set(prefix, {
				path: prefix,
				kind: "directory"
			});
		}
		if (!entries.has(filePath)) entries.set(filePath, {
			path: filePath,
			kind: "file"
		});
	}
	const sorted = [...entries.values()].sort((left, right) => compareText(left.path, right.path) || kindRank(left.kind) - kindRank(right.kind));
	const maxEntries = request.maxEntries;
	if (!Number.isSafeInteger(maxEntries)) return maxEntries <= 0 ? [] : sorted;
	return sorted.slice(0, Math.max(0, maxEntries));
}
/**
* Optional Git-aware workspace index. Returns null on every unavailable, unsupported,
* failed, timed-out or oversized read so the caller falls back to the bounded workspace
* walk. A successful empty listing (empty Git repository) returns `[]` and is not retried.
* @param request - the tree request (root, maxEntries, excludedDirectories, timeBudgetMs).
* @param options - abort signal, runner override, timeout and output cap.
* @returns deterministic entries, `[]` for an empty repository, or `null` to fall back.
* @throws the abort reason when `options.signal` aborts.
*/
async function readGitWorkspaceEntries(request, options = {}) {
	const signal = options.signal;
	if (signal?.aborted) signal.throwIfAborted();
	if (request.kind !== "tree" || isHomeWorkspace(request.root)) return null;
	const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : Number.isFinite(request.timeBudgetMs) ? request.timeBudgetMs : DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS;
	const maxBufferBytes = Number.isFinite(options.maxBufferBytes) && options.maxBufferBytes > 0 ? options.maxBufferBytes : GIT_LS_FILES_MAX_BUFFER_BYTES;
	const runGit = options.runGit ?? runGitCommand;
	const args = ["-C", request.root, ...GIT_LS_FILES_ARGS];
	const startedAt = Date.now();
	try {
		const stdout = await runGitWithDeadline(runGit, args, {
			signal,
			timeoutMs,
			maxBufferBytes
		});
		if (signal?.aborted) signal.throwIfAborted();
		const entries = parseGitLsFilesOutput(stdout, request, maxBufferBytes);
		if (entries === null) {
			logDiagnostic("git_index_fallback", {
				root: request.root,
				reason: "output_too_large",
				elapsedMs: Date.now() - startedAt
			});
			return null;
		}
		logDiagnostic("git_index_ready", {
			root: request.root,
			entries: entries.length,
			elapsedMs: Date.now() - startedAt,
			maxEntries: request.maxEntries,
			timeoutMs
		});
		return entries;
	} catch (error) {
		if (signal?.aborted) throw errorReason(signal.reason, "file search aborted");
		logDiagnostic("git_index_fallback", {
			root: request.root,
			reason: error instanceof Error ? error.message : String(error),
			elapsedMs: Date.now() - startedAt
		});
		return null;
	}
}
/**
* Cancellable, reusable fuzzy index rooted at one agent working directory,
* on the machine its reader reaches. Directory-scoped queries list live
* state; bare fuzzy queries share one bounded traversal. A settled snapshot is
* reused for the TTL and refreshed lazily in the background; concurrent
* callers wait on the same traversal. Home-directory workspaces are shallow
* (top level plus one non-hidden level) and never run a full-tree walk.
*/
var WorkspaceFileSearch = class {
	root;
	config;
	read;
	settled;
	/** The traversal in flight. */
	generation;
	/** Earliest time a failed or stale refresh may be attempted again. */
	retryAt = 0;
	/** Aborted by {@link dispose}; cancels the traversal and every directory listing in flight. */
	lifetime = new AbortController();
	isHome;
	options;
	/**
	* @param root - absolute workspace root on the machine `read` reaches.
	* @param config - result and entry limits, and excluded directory basenames.
	* @param read - reads the tree: {@link readLocalWorkspace}, or a run on an execution host.
	* @param options - TTL, scan budgets and home shallow cap (defaults are production values).
	*/
	constructor(root, config, read, options = {}) {
		this.root = root;
		this.config = config;
		this.read = read;
		this.options = {
			ttlMs: options.ttlMs ?? DEFAULT_FILE_SEARCH_INDEX_TTL_MS,
			scanBudgetMs: options.scanBudgetMs ?? DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS,
			homeScanBudgetMs: options.homeScanBudgetMs ?? HOME_FILE_SEARCH_SCAN_BUDGET_MS,
			homeMaxEntries: options.homeMaxEntries ?? HOME_FILE_SEARCH_MAX_ENTRIES,
			gitAware: options.gitAware ?? config.gitAware === true,
			gitRead: options.gitRead ?? readGitWorkspaceEntries,
			gitMaxBufferBytes: options.gitMaxBufferBytes ?? GIT_LS_FILES_MAX_BUFFER_BYTES
		};
		this.isHome = isHomeWorkspace(root);
		if (config.gitAware !== void 0 && typeof config.gitAware !== "boolean") throw new Error("file search gitAware must be a boolean");
		if (!Number.isSafeInteger(config.maxResults) || config.maxResults <= 0) throw new Error("file search maxResults must be a positive safe integer");
		if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries <= 0) throw new Error("file search maxEntries must be a positive safe integer");
		if (config.excludedDirectories.some((name) => name.length === 0 || name.includes("/") || name.includes("\\"))) throw new Error("file search excludedDirectories entries must be non-empty directory basenames");
	}
	/**
	* Return ranked path candidates for the current token.
	* @param rawQuery - path text following `@` or `@"`.
	* @param signal - cancels this caller's wait without killing an index shared by a newer query.
	* @returns at most `maxResults` deterministic candidates.
	*/
	async list(rawQuery, signal) {
		signal.throwIfAborted();
		if (this.lifetime.signal.aborted) return [];
		const query = rawQuery.replaceAll("\\", "/");
		const slash = query.lastIndexOf("/");
		if (query === "" || slash >= 0) {
			const directory = slash < 0 ? "" : query.slice(0, slash + 1);
			const fragment = slash < 0 ? "" : query.slice(slash + 1);
			return this.listDirectory(directory, fragment, signal);
		}
		return rankCandidates((await this.indexFor(signal)).filter((candidate) => visibleForGlobalQuery(candidate.path, query)), query, this.config.maxResults);
	}
	/**
	* Historical tool/result invalidation hook. Freshness is now TTL-driven, so
	* an invalidation never discards the snapshot or starts a scan.
	*/
	invalidate() {
		logDiagnostic("invalidate_ignored", { root: this.root });
	}
	/**
	* Abort the traversal and the directory listings in flight, and make later queries return no candidates. The
	* aborted reads settle on their own; the owner of the reader waits for them.
	*/
	dispose() {
		this.lifetime.abort(/* @__PURE__ */ new Error("file search index disposed"));
		this.generation = void 0;
		this.settled = void 0;
	}
	/**
	* The entries a bare fuzzy query ranks. Only the first query of a workspace
	* waits for a traversal; afterwards a snapshot answers immediately for up to
	* the TTL and a stale snapshot refreshes lazily in the background.
	* @param signal - cancels this caller's wait without killing a shared traversal.
	* @returns indexed paths, at most one refresh behind the tree.
	*/
	async indexFor(signal) {
		const now = Date.now();
		if (this.settled !== void 0) {
			const stale = now - this.settled.refreshedAt >= this.options.ttlMs;
			if (stale && this.generation === void 0 && now >= this.retryAt) {
				logDiagnostic("refresh_start", {
					root: this.root,
					mode: this.isHome ? "home_shallow" : "tree",
					staleMs: now - this.settled.refreshedAt
				});
				this.ensureIndex().catch((error) => {
					logDiagnostic("refresh_error", {
						root: this.root,
						error: error instanceof Error ? error.message : String(error)
					});
				});
			}
			return this.settled.entries;
		}
		return waitForPromise(this.ensureIndex(), signal);
	}
	/**
	* Try the optional Git-aware index for a project tree. Any unavailable, failed or
	* oversized Git read falls back to the bounded workspace walk; an empty Git
	* repository is a valid empty index and is not retried with the walk.
	*/
	async readGit(request) {
		const signal = this.lifetime.signal;
		let entries = null;
		try {
			entries = await this.options.gitRead(request, {
				signal,
				timeoutMs: request.timeBudgetMs,
				maxBufferBytes: this.options.gitMaxBufferBytes
			});
		} catch (error) {
			if (signal.aborted) throw error;
			logDiagnostic("git_index_error", {
				root: this.root,
				error: error instanceof Error ? error.message : String(error)
			});
		}
		if (signal.aborted) throw errorReason(signal.reason, "file search aborted");
		if (entries !== null && entries !== void 0) return entries;
		logDiagnostic("git_fallback_bfs", { root: this.root });
		return this.read(request, signal);
	}
	ensureIndex() {
		if (this.generation !== void 0) return this.generation;
		const startedAt = Date.now();
		const isHome = this.isHome;
		const request = isHome ? {
			kind: "shallow",
			root: this.root,
			maxEntries: Math.min(this.options.homeMaxEntries, HOME_FILE_SEARCH_MAX_ENTRIES),
			excludedDirectories: this.config.excludedDirectories,
			timeBudgetMs: Math.min(this.options.homeScanBudgetMs, HOME_FILE_SEARCH_SCAN_BUDGET_MS)
		} : {
			kind: "tree",
			root: this.root,
			maxEntries: this.config.maxEntries,
			excludedDirectories: this.config.excludedDirectories,
			timeBudgetMs: this.options.scanBudgetMs
		};
		const useGit = !isHome && request.kind === "tree" && this.options.gitAware === true;
		const traversal = useGit ? this.readGit(request) : this.read(request, this.lifetime.signal);
		const generation = traversal.then((entries) => {
			/* v8 ignore next -- disposal aborts this traversal, so it reaches the
			* rejection handler instead; the guard only covers a scan that finished
			* its last directory in the instant before the abort landed, and must
			* not hand a disposed index its entries back. */
			if (this.lifetime.signal.aborted) return entries;
			this.generation = void 0;
			this.retryAt = 0;
			this.settled = {
				entries,
				refreshedAt: Date.now()
			};
			logDiagnostic(isHome ? "home_shallow_ready" : "index_ready", {
				root: this.root,
				entries: entries.length,
				elapsedMs: Date.now() - startedAt,
				maxEntries: request.maxEntries,
				timeBudgetMs: request.timeBudgetMs
			});
			return entries;
		}, (error) => {
			/* v8 ignore next -- dispose clears `generation` synchronously; this only protects an unexpected scan failure */
			if (this.generation === generation) this.generation = void 0;
			this.retryAt = Date.now() + this.options.ttlMs;
			throw error;
		});
		this.generation = generation;
		return generation;
	}
	async listDirectory(displayDirectory, fragment, signal) {
		return rankCandidates(await this.read({
			kind: "directory",
			root: this.root,
			directory: displayDirectory,
			hidden: fragment.startsWith("."),
			excludedDirectories: this.config.excludedDirectories
		}, AbortSignal.any([signal, this.lifetime.signal])), fragment, this.config.maxResults);
	}
};
function visibleForGlobalQuery(path, query) {
	if (query.startsWith(".") || query.includes("/.")) return true;
	return !path.split("/").some((segment) => segment.startsWith("."));
}
function rankCandidates(candidates, query, limit) {
	const ranked = [];
	for (const candidate of candidates) {
		const score = scoreCandidate(candidate, query);
		if (score !== void 0) ranked.push({
			candidate,
			score
		});
	}
	ranked.sort((left, right) => right.score - left.score || kindRank(left.candidate.kind) - kindRank(right.candidate.kind) || (query === "" ? 0 : left.candidate.path.length - right.candidate.path.length) || compareText(left.candidate.path, right.candidate.path));
	return ranked.slice(0, limit).map((entry) => entry.candidate);
}
function scoreCandidate(candidate, query) {
	if (query === "") return 0;
	const path = candidate.path.toLowerCase();
	const name = path.slice(path.lastIndexOf("/") + 1);
	const needle = query.toLowerCase();
	const directoryBonus = candidate.kind === "directory" ? 25 : 0;
	if (name === needle) return 1e3 + directoryBonus;
	if (name.startsWith(needle)) return 900 + directoryBonus;
	if (name.includes(needle)) return 700 + directoryBonus;
	if (path.includes(needle)) return 500 + directoryBonus;
	const subsequence = subsequenceScore(path, needle);
	return subsequence === void 0 ? void 0 : 300 + subsequence + directoryBonus;
}
function subsequenceScore(target, query) {
	let targetIndex = 0;
	let gap = 0;
	for (const character of query) {
		const found = target.indexOf(character, targetIndex);
		if (found < 0) return void 0;
		gap += found - targetIndex;
		targetIndex = found + 1;
	}
	return Math.max(0, 100 - gap);
}
function kindRank(kind) {
	return kind === "directory" ? 0 : 1;
}
function compareText(left, right) {
	/* v8 ignore next -- entries and candidates are unique; host enumeration
	* order determines which comparison direction sort requests. */
	return left < right ? -1 : left > right ? 1 : 0;
}
function waitForPromise(promise, signal) {
	/* v8 ignore next -- `list()` checks this signal immediately before its synchronous call into this helper */
	if (signal.aborted) return Promise.reject(errorReason(signal.reason, "file search aborted"));
	return new Promise((resolvePromise, rejectPromise) => {
		const onAbort = () => {
			rejectPromise(errorReason(signal.reason, "file search aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then((value) => {
			signal.removeEventListener("abort", onAbort);
			resolvePromise(value);
		}, (error) => {
			signal.removeEventListener("abort", onAbort);
			rejectPromise(errorReason(error, "file search index failed"));
		});
	});
}
function errorReason(reason, fallback) {
	return reason instanceof Error ? reason : new Error(fallback, { cause: reason });
}
//#endregion
//#region lib/types/index.js
/**
* Implementation of `ctx.fileReferences` over the checkout a Session's tool calls target: the Harness host's own
* filesystem, or the selected execution host through the optional `ctx.execHosts` service.
*
* @module @deepseek-ai/dsh-file-reference-local
*/
/**
* Owner of the file-reference discovery service. Candidates come from the checkout the Session's tool calls target:
* its working directory on the Harness host, or the directory of the execution host its last `workspace-root/change`
* selected.
*/
var LocalFileReferenceService = class extends FileReferenceService {
	static inject = ["agents", "workingDirectory"];
	static Config = z.object({
		maxResults: z.number().step(1).min(1).default(20),
		maxEntries: z.number().step(1).min(1).default(DEFAULT_FILE_SEARCH_MAX_ENTRIES),
		excludedDirectories: z.array(z.string()).default([...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES]),
		gitAware: z.boolean().default(DEFAULT_FILE_SEARCH_GIT_AWARE)
	});
	config;
	/** Each agent's index handle, with the pool key of its execution host and directory; `host` is undefined for the Harness host. */
	searches = /* @__PURE__ */ new Map();
	/** Snapshots shared by every agent rooted at the same host and directory. */
	searchPool = /* @__PURE__ */ new Map();
	execHostRead;
	/** Reads in flight on either machine; the plugin's disposal waits for them. */
	reads = /* @__PURE__ */ new Set();
	promptFibers = /* @__PURE__ */ new Map();
	promptDisposals = /* @__PURE__ */ new Set();
	/** Set when the plugin unloads; a lookup that resumes afterwards starts no read. */
	unloaded = false;
	constructor(ctx, config = {}) {
		super(ctx);
		this.config = {
			maxResults: config.maxResults ?? 20,
			maxEntries: config.maxEntries ?? DEFAULT_FILE_SEARCH_MAX_ENTRIES,
			excludedDirectories: config.excludedDirectories ?? DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
			gitAware: config.gitAware ?? DEFAULT_FILE_SEARCH_GIT_AWARE
		};
		validateConfig(this.config);
		const installPrompt = (agent) => {
			const existing = this.promptFibers.get(agent);
			if (existing !== void 0) return existing;
			const fiber = agent.ctx.inject(["systemPrompt"], (scope) => {
				scope.systemPrompt.section({
					name: "context:file-reference",
					order: scope.systemPrompt.getSectionOrder("FILE_REFERENCE"),
					text: FILE_REFERENCE_PROMPT,
					retirement: "The instructions for context:file-reference no longer apply."
				});
			});
			this.promptFibers.set(agent, fiber);
			return fiber;
		};
		const disposePrompt = (agent) => {
			const fiber = this.promptFibers.get(agent);
			if (fiber === void 0) return;
			this.promptFibers.delete(agent);
			const task = fiber.dispose().catch((error) => {
				ctx.logger.warn(`file-reference-local: prompt cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
			});
			this.promptDisposals.add(task);
			task.finally(() => {
				this.promptDisposals.delete(task);
			});
		};
		ctx.inject(["execHosts"], (scope) => {
			this.execHostRead = {
				execHosts: scope.execHosts,
				run: scope.execHosts.define(listWorkspaceEntries, { result: workspaceEntriesSchema })
			};
			scope.effect(() => () => {
				this.execHostRead = void 0;
			}, "file-reference-local: execution-host read");
		});
		for (const agent of ctx.agents.list()) installPrompt(agent);
		ctx.on("agent/created", async ({ agent }) => {
			await installPrompt(agent);
		});
		ctx.on("agent/disposed", ({ agent }) => {
			this.releaseSearch(agent);
			disposePrompt(agent);
		});
		ctx.effect(() => async () => {
			this.unloaded = true;
			for (const { search } of this.searchPool.values()) search.dispose();
			this.searchPool.clear();
			this.searches.clear();
			const promptFibers = [...this.promptFibers.values()];
			this.promptFibers.clear();
			const reads = Promise.allSettled(this.reads);
			try {
				await Promise.all([...promptFibers.map((fiber) => fiber.dispose()), ...this.promptDisposals]);
			} finally {
				await reads;
			}
		}, "file-reference-local: search cache");
	}
	/**
	* List candidates of the checkout the agent's tool calls target.
	* @param agent - target agent, whose Session names the checkout.
	* @param query - path text following `@` or `@"`.
	* @param signal - caller cancellation.
	* @returns deterministic path-only candidates, relative to the checkout's directory unless the query is absolute;
	*   none once the plugin has unloaded.
	* @throws the failure of `ctx.workingDirectory.ensure` when no execution host is selected, such as
	*   `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE`.
	* @throws HarnessError `FILE_REFERENCE_HOST_UNAVAILABLE` when no execution-host registry is loaded, or the
	*   registry's own `HarnessError` when the host cannot run the read. Both arise only from a read of the selected
	*   execution host, which a directory query and the first bare query of a checkout need; a bare query of an indexed
	*   checkout answers from its index.
	* @throws the caller's abort reason; a bare query that waits for the first index wraps a reason that is not an
	*   `Error`.
	* @throws `Error` `file search index disposed` when a read the lookup waits for is cancelled: a later lookup found
	*   the agent's directory or execution host changed, the agent was disposed, or the plugin unloaded.
	*/
	async list(agent, query, signal) {
		let host = this.ctx.workingDirectory.host(agent.session);
		if (host === void 0) {
			await this.ctx.workingDirectory.ensure(agent, signal);
			if (this.unloaded) return [];
			host = this.ctx.workingDirectory.host(agent.session);
		}
		signal.throwIfAborted();
		const cwd = host === void 0 ? this.ctx.workingDirectory.get(agent.session) : host.cwd;
		const key = `${host === void 0 ? "local" : `host:${host.id}`}\u0000${cwd}`;
		let cached = this.searches.get(agent);
		if (cached?.key !== key) {
			if (cached !== void 0) this.releaseSearch(agent);
			let pooled = this.searchPool.get(key);
			if (pooled === void 0) {
				let read = readLocalWorkspace;
				if (host !== void 0) {
					const hostId = host.id;
					read = async (request, readSignal) => {
						const defined = this.execHostRead;
						if (defined === void 0) throw new HarnessError(`file references of execution host ${JSON.stringify(hostId)} are unavailable: no execution host registry is loaded`, "FILE_REFERENCE_HOST_UNAVAILABLE");
						try {
							return await defined.run(defined.execHosts.handle(hostId), request, {
								signal: readSignal,
								awaitStop: true
							});
						} catch (error) {
							readSignal.throwIfAborted();
							throw error;
						}
					};
				}
				pooled = {
					search: new WorkspaceFileSearch(cwd, this.config, this.tracked(read), {
						gitAware: host === void 0 && this.config.gitAware !== false
					}),
					refs: 0
				};
				this.searchPool.set(key, pooled);
			}
			pooled.refs += 1;
			cached = {
				key,
				search: pooled.search
			};
			this.searches.set(agent, cached);
			logDiagnostic("search_acquired", {
				root: cwd,
				host: host?.id,
				refs: pooled.refs,
				mode: cached.search.isHome ? "home_shallow" : "tree"
			});
		}
		return cached.search.list(query, signal);
	}
	/** Detach one agent from its pooled snapshot; dispose it only when no agent references it. */
	releaseSearch(agent) {
		const cached = this.searches.get(agent);
		if (cached === void 0) return;
		this.searches.delete(agent);
		const pooled = this.searchPool.get(cached.key);
		if (pooled === void 0) return;
		pooled.refs -= 1;
		if (pooled.refs <= 0) {
			this.searchPool.delete(cached.key);
			pooled.search.dispose();
			logDiagnostic("search_disposed", { root: pooled.search.root });
		}
	}
	/** Record each read of a reader in {@link reads} until it settles. */
	tracked(read) {
		return (request, signal) => {
			const reading = read(request, signal);
			this.reads.add(reading);
			const settled = () => {
				this.reads.delete(reading);
			};
			reading.then(settled, settled);
			return reading;
		};
	}
};
function validateConfig(config) {
	if (!Number.isSafeInteger(config.maxResults) || config.maxResults <= 0) throw new Error("file-reference-local: maxResults must be a positive safe integer");
	if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries <= 0) throw new Error("file-reference-local: maxEntries must be a positive safe integer");
	if (config.excludedDirectories.some((name) => name.length === 0 || name.includes("/") || name.includes("\\"))) throw new Error("file-reference-local: excludedDirectories entries must be non-empty directory basenames");
	if (typeof config.gitAware !== "boolean") throw new Error("file-reference-local: gitAware must be a boolean");
}
//#endregion
export {
	LocalFileReferenceService,
	LocalFileReferenceService as default,
	WorkspaceFileSearch,
	listWorkspaceEntries,
	readGitWorkspaceEntries,
	visibleForGlobalQuery,
	rankCandidates,
	isHomeWorkspace,
	FILE_REFERENCE_DIAGNOSTIC_ENV,
	DEFAULT_FILE_SEARCH_GIT_AWARE,
	GIT_LS_FILES_MAX_BUFFER_BYTES,
	DEFAULT_FILE_SEARCH_MAX_ENTRIES,
	DEFAULT_FILE_SEARCH_SCAN_BUDGET_MS,
	DEFAULT_FILE_SEARCH_INDEX_TTL_MS,
	HOME_FILE_SEARCH_MAX_ENTRIES,
	HOME_FILE_SEARCH_SCAN_BUDGET_MS
};
