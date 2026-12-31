# DSH Slash / @ 输入性能修复（0.0.3 · 支持 0.4.0-rc.1 / 0.4.0-rc.2）

> 社区补丁，非 DeepSeek 官方项目。核心 host/client 补丁目标版本：`@deepseek-ai/dsh@0.4.0-rc.1` 与 `@deepseek-ai/dsh@0.4.0-rc.2`；可选的客户端插件/DOM 性能补丁仅支持 `0.4.0-rc.2` web profile。
> 适用于 DSH 在 Linux 家目录（或大型 Linux 目录树）作为工作区时的文件索引与 slash/`@` 输入路径。

## 解决什么问题

当工作区是 Linux 家目录（`$HOME` / `~`）或很大的 Linux 目录树时，DeepSeek Harness 的 `/` 与 `@` 补全菜单会明显卡顿；从 Windows 浏览器通过 SSH 端口转发访问运行在 Linux 上的 DSH Web GUI 时，这种卡顿尤其明显——每次按键都要穿过转发隧道发起请求，并在 Linux 主机侧触发文件索引工作。

已定位的主要原因：

- 家目录文件索引上限为 50,000 条；实测冷建索引耗时 **175–318 ms**，首次 `@` 裸词查询 **226 ms**，且真实的树远大于 50,000 条。
- 索引建好后，每次不带 `/` 的 `@` 查询仍要同步过滤、打分、排序 50,000 条路径：**13–16 ms/键**。
- 工具/结果事件调用 `invalidate()`，使缓存失效并后台重扫 50,000 条（单次约 213 ms）；2 秒压力测试中出现 5 次重扫（约 1.3 秒扫描时间），查询最慢被推到 210 ms。
- 客户端在 `@` 菜单激活时每按一键就发一次 `fileReferences/list`：8 连击发出 8 次请求（6 次被客户端中止）。

`/` 菜单不走文件索引：它使用 `commands.list` 与 `skills.list`，客户端在会话建立时已预热并缓存；实测打开 `/` 的 p95 为 37–62 ms，因此本补丁**未修改** `/` 的命令、技能或菜单代码。

## 项目目的

在不修改 DSH 上游源码仓库的前提下，以**版本与哈希受校验、带备份、可完整回滚**的补丁形式，修复 Linux / 家目录文件索引和 slash、`@` 输入路径的性能问题，并公开复现、验证与回滚所需的全部代码和文档。

## 方案概览

1. **主机侧（`scripts/host/`）**
   - 工作区为 `os.homedir()` 时使用浅层索引：只索引顶层和一层非隐藏子目录，硬上限 2,000 条 / 100 ms；显式 `@.dsh/` 等带 `/` 的目录查询不受影响。
   - 默认索引上限 8,000 条、扫描预算 300 ms；索引 TTL 30 秒，过期查询立即返回旧索引并只触发一次共享后台刷新；并发查询共享扫描；`invalidate()` 在索引新鲜时为空操作。
   - 24 个缓存/工具链目录排除项（如 `node_modules`、`.cache`、`.conda`、`.npm`、`.vscode-server`、`.rustup`、`.local` 等）；有意不排除 `.dsh`，以保留 `@.dsh/` 导航。
   - **可选 Git 感知索引（`.git` 仅作辅助优化）**：本地执行主机、非家目录项目工作区且配置 `gitAware` 不为 `false`（默认 `true`）时，用 `git -C <cwd> ls-files -z --cached --others --exclude-standard`（参数数组、不经 shell）枚举已跟踪和未跟踪且未被 `.gitignore` 忽略的文件，派生出祖先目录条目（`kind: 'directory'`，无尾斜杠；文件为 `kind: 'file'`），应用同一 `excludedDirectories` 与 `maxEntries` 并做确定性排序。命令设置约 300 ms 扫描预算超时、输出上限和取消信号；git 不存在、非 Git 仓库、失败、超时或输出过大时静默返回 `null` 并回退现有 BFS；空 Git 仓库返回空索引而不回退。家目录工作区始终走浅层 BFS，远程 execution host 始终走 BFS，均不启用 Git 索引；因此**在家目录初始化 `.git` 并不会让 `~` 工作区走 Git 索引**，此优化只对项目仓库工作区生效。诊断仅在 `DSH_FILE_REFERENCE_DIAGNOSTIC=1` 时输出。配置片段包含 `gitAware: true`，可在 profile 托管块中改为 `false` 关闭（若重新执行 apply，托管块会被标准片段重写；需要长期关闭时请同步修改配置片段或手动保留改动）。
   - `apply_host_patch.mjs` 使用完整文件替换 + profile 托管配置块，校验原始/补丁后哈希，备份并支持幂等应用与逐字节回滚；可识别 v0.0.1 已打补丁的主机文件哈希并在升级时备份后原地更新。
2. **客户端（`scripts/client/`）**
   - `client_input_patch.py` 对两个内建客户端 bundle 做精确锚点替换：`dsh-client-input-trigger` 支持可选的 `debounceMs` 与 `cachedCandidates`；`dsh-client-ui-reference` 的 `@` source 设置 120 ms 防抖，并为「同一会话 + 完全相同的请求」缓存上一次成功结果。
   - 空 query（刚按下 `@`）立即请求，只有非空 query 才做尾随防抖；不添加 `warm`/预取钩子，`fileReferences/list` 仍只在 `@` 菜单激活时发出。
   - 带版本、目标包版本与上游 SHA-256 守卫，支持 `--check` / `--apply` / `--rollback`，原子写入并保留备份。
3. **集成安装/验证/回滚（`scripts/integration/`）**
   - `apply.mjs` 提供 `check` / `apply` / `verify` / `rollback` / `hook`；统一校验 DSH 版本（`0.4.0-rc.1` / `0.4.0-rc.2`）、payload 清单（6 个文件 SHA-256）和目标文件哈希，不匹配即 exit 2 且零写入；状态指针位于 profile 同目录的 `.slash-at-perf-state/`；回滚固定先 client、失败即停，再 host。兼容从公开 v0.0.1 托管块、状态指针与旧补丁状态升级：旧主机补丁哈希显示为 `legacy_patched` 并在备份后原地更新，client 已打补丁时保留原 client 备份指针以便回滚。
   - `deploy.mjs` 可选择把负载与控制器部署到 `~/.dsh/plugin-patcher/patches/dsh-slash-at-perf/`，并在 `post-upgrade.sh` 中维护托管块，使升级后按相同守卫重放；`hook` 在版本或哈希不匹配时跳过而不盲目修改。升级已有部署前会备份旧 `post-upgrade.sh` 与旧负载目录、保留 `.state`，支持 `--rollback <backup-root>` 逐字节回滚。
   - 顶层 `scripts/apply.sh`、`verify.sh`、`rollback.sh` 是便捷入口。

## 支持的 DSH 版本

当前发布（0.0.3）的核心 host/client 补丁支持 `@deepseek-ai/dsh@0.4.0-rc.1` 与 `@deepseek-ai/dsh@0.4.0-rc.2`；可选插件/DOM 性能补丁仅支持 `@deepseek-ai/dsh@0.4.0-rc.2`。安装器与客户端补丁都会检查 DSH 根 `package.json`、目标包版本与上游文件哈希：三个目标文件的 SHA-256 在 `0.4.0-rc.1` 和 `0.4.0-rc.2` 中相同；其他未知或更高版本会被拒绝，需要重新移植并更新哈希清单。DSH 自动升级也可能覆盖已打补丁的安装文件，遇到升级请先运行 `node scripts/integration/apply.mjs check` 复查（只读）。

## 快速开始

前置：已安装 `@deepseek-ai/dsh@0.4.0-rc.1` 或 `0.4.0-rc.2`，并具备 Node.js 与 Python 3。默认路径：

- DSH 根：`$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`
- profile：`$HOME/.dsh/profiles/web/cordis.patch.yml`

可用 `--root`、`--profile`、`--backup-dir`，或环境变量 `DSH_ROOT`、`DSH_PROFILE_PATCH` 覆盖。

```bash
# 1) 应用（幂等；先备份，再替换 host 模块并追加 profile 托管块，再打 client bundle）
bash scripts/apply.sh --backup-dir /path/to/backup

# 2) 只读校验（仅接受 patched 状态）
bash scripts/verify.sh
node scripts/integration/apply.mjs check   # 只读状态：pristine / patched / mixed / invalid（旧版已打补丁显示 legacy_patched）

# 3) 可选：部署到 plugin-patcher，让升级后自动重放
node scripts/integration/deploy.mjs --check
node scripts/integration/deploy.mjs

# 4) 让补丁生效
#    - client bundle：刷新浏览器页面或新开页面即可；
#    - host 模块与 profile 片段：在方便时手动重启承载 dsh web 的进程。
#    本仓库不会自动重启任何进程。

# 5) 回滚（先 client 后 host；备份目录保留）
bash scripts/rollback.sh
# 若状态指针丢失：bash scripts/rollback.sh --backup-dir <上次 apply 的备份目录>
```

安装细节、`hook` 模式与状态指针说明见 [scripts/integration/README.md](scripts/integration/README.md)。

## 性能摘要（均有实测依据）

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| 家目录冷裸词查询 `@a` | BFS 175–318 ms；首次查询 226 ms（50,000 条，`capped=true`） | p50 2.42 ms / p95 3.49 ms（5 次，浅层 327 条）；独立复测 p95 5.02 ms |
| 家目录热裸词查询 | 13–16 ms/键（同步处理 50,000 条） | p50 0.22 ms / p95 0.31 ms（40 次）；独立复测 p95 0.35 ms |
| 家目录空 `@` 查询 | 1.30 ms | p50 0.42 ms / p95 2.05 ms |
| 8 次 `invalidate()` + 查询 | 2 秒内 5 次 50k 重扫（约 1.3 秒扫描），最慢查询 210 ms | 额外读取 **0** 次，最慢查询 0.25 ms |
| 8 连击 `@` 的 `fileReferences/list` RPC | 8 次（6 次中止） | **2 次**（空 query 立即发 + 末 query） |
| `/` 打开 p95（家目录工作区） | 61.8 ms | 57.7 ms（未改代码，噪声范围内） |
| 家目录 8 连击 `@` 末键→稳定 | 82.7 ms（冷 50k BFS 分摊在 8 次请求中）；仅 client 补丁的冷态 398.1 ms | host+client：151.4 ms（约 = 120 ms 尾随防抖 + 渲染） |

说明与边界：

- 客户端测量在隔离 DSH 安装副本、全新最小 profile 与 headless Chromium 上进行，使用真实按键事件；**没有**在真实生产 profile 上做浏览器基准，也**没有**对真实 SSH 端口转发链路做基准（隧道 RTT 是主机侧数字之外的额外延迟）。
- 主机数字来自真实 `$HOME` 上直接运行补丁模块 + 生产 profile 配置；合成 4,000 文件项目冷查询 11.16 ms、热 p95 4.06 ms。
- 客户端补丁以末键 120 ms 尾随防抖换取中间请求合并；缓存命中时首批菜单行在 10.3–22.4 ms 出现，比实时 RPC 完成早 11.8–45.4 ms。
- 详细方法、完整表格与局限见 [docs/benchmarks.md](docs/benchmarks.md)。

## 安全与回滚

- **守卫**：DSH 版本、目标包版本、payload 清单与目标文件 SHA-256 任一不匹配即拒绝写入（exit 2，零写入）；已打补丁时重复 apply 幂等返回 `already-applied`。
- **备份**：每次 apply 在备份目录保留逐字节 `.orig` 文件；回滚校验上游哈希后恢复，client 失败即停在 host 之前；备份不自动删除。
- **不自动重启、不改凭据、不联网**：补丁只修改本地安装文件与 profile；host 补丁由用户手动重启 `dsh web` 生效，client 补丁刷新页面生效。
- **公开仓库已脱敏**：不含个人路径/用户名/主机名/IP/SSH 目标/会话 ID/密钥/token/内部任务与私有插件信息；测试与回放脚本只操作临时副本或显式参数。详见 [docs/security-sanitization.md](docs/security-sanitization.md)。

## SSH / Linux 场景

典型场景：DSH 运行在 Linux（可能是容器或远程主机），浏览器在 Windows，通过 SSH 端口转发访问 Web GUI。慢的根源是 Linux 侧对大型家目录的索引与逐键请求，而不是 `/` 菜单本身。补丁把家目录索引限制在浅层并避免失效风暴，同时把连续 `@` 输入的多发请求合并为 2 次；但隧道本身的网络往返无法由补丁消除。容器归因与实测见 [docs/container-analysis.md](docs/container-analysis.md)：容器不是根因，也不是兼容性故障，而是 DSH 在全树规模上的扩展性问题，容器与 SSH 只是放大环境条件。

## 文档

- [docs/root-cause.md](docs/root-cause.md)：根因与基线证据
- [docs/architecture.md](docs/architecture.md)：主机/客户端/集成架构与生效方式
- [docs/benchmarks.md](docs/benchmarks.md)：基准方法与结果、边界
- [docs/troubleshooting.md](docs/troubleshooting.md)：常见问题与恢复
- [docs/security-sanitization.md](docs/security-sanitization.md)：安全模型与脱敏说明
- [docs/container-analysis.md](docs/container-analysis.md)：容器 vs DSH 归因与 Linux 文件系统扩展性分析
- [scripts/integration/README.md](scripts/integration/README.md)：安装器、状态指针、回滚与 hook
- [docs/plugin-perf.md](docs/plugin-perf.md)：可选客户端插件/DOM 性能补丁（v0.0.3，DSH `0.4.0-rc.2`）
- [scripts/plugins/README.md](scripts/plugins/README.md)：可选插件补丁用法、默认路径、安全与回滚
- [tests/README.md](tests/README.md)：测试矩阵与命令

## v0.0.3：可选客户端插件/DOM 性能修复（DSH 0.4.0-rc.2）

v0.0.3 在核心 host/client 补丁之外，新增一个独立的可选客户端补丁 `scripts/plugins/`，只针对 **DSH `0.4.0-rc.2` web profile**，修复打开 `/` 菜单与输入时由两个 profile 插件和布局客户端造成的 DOM 性能热点（不修改核心补丁 payload，也不需要重启服务，刷新页面即生效）。

修复的三个问题：

- **`dsh-status-rotator`**：`MutationObserver` 对每个新增节点调用 `getBoundingClientRect` 做可见性测量，菜单/列表批量渲染时触发布局风暴。补丁先用 `matches('[role="status"][aria-live="polite"]')` 过滤，只测量可能是状态公告的节点；`getBoundingClientRect` 调用从 **218** 降至 **43–63**。
- **`dsh-better-sidebar`**：`DockFallback` 每 500 ms 用 `elementsFromPoint` 做命中测试，与输入法/菜单渲染抢主线程。补丁在输入框聚焦（`[data-composer-input]`）或触发菜单打开（`[data-trigger-menu]`）时跳过命中测试；输入/菜单期间 `elementsFromPoint` 调用降为 **0**。
- **DSH 布局 `ThemePresenter.refreshThemeColor`**：`<style>` 变更会直接触发 `refreshThemeColor()`，而 `dsh-claude-style` 会重写约 710 KB 样式，使其成为头号热点。补丁改为 200 ms 防抖的 `scheduleThemeColorRefresh()`，并在 `dispose()` 清理定时器；`refreshThemeColor` 不再位于热点前列。

实测（本机浏览器性能采样）：首次打开 `/` 菜单约 0.7–1.0 s；打补丁后温态/首次打开约 **0.2 s**，重复打开约 **0.14–0.23 s**。

安装与回滚（默认 `--root` 为 `$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`，`--profile` 为 `$HOME/.dsh/profiles/web`；也可用 `DSH_ROOT`、`DSH_PROFILE_DIR` 覆盖）：

```bash
node scripts/plugins/apply_plugin_perf_patch.mjs check   # 只读：全部 pristine 或全部 patched 时 exit 0
bash scripts/plugins/apply.sh                            # 应用（幂等，先备份，再原子写入）
bash scripts/plugins/verify.sh                           # 仅当三个目标都已 patched 时 exit 0
bash scripts/plugins/rollback.sh                         # 按最近备份逐字节回滚
```

默认备份在 `<profile>/.plugin-perf-patch/backups/<UTC 时间戳>/`，含原始文件与 `backup-manifest.json`；已有非空备份目录会被拒绝。补丁只改三个已安装客户端 bundle，**无需重启**，刷新页面即可生效；不需要修改 profile 配置或访问凭据。

注意与边界：

- 必须刷新页面才能加载改过的 bundle；
- 三个热点不是全部延迟：仍有约 0.12–0.2 s 残留来自上游 React 菜单测量/`querySelectorAll` 与 `dsh-claude-style` 样式重写；`/` 菜单触发逻辑未改，引号/反引号仍按上游语义触发 slash 菜单；
- 重新安装或更新 `dsh-status-rotator` / `dsh-better-sidebar` 会覆盖 profile 插件补丁；升级 DSH 会覆盖布局补丁，之后请重新 `check` 并按需重新 apply（哈希变化时需重新移植锚点）；
- 仅支持 DSH `0.4.0-rc.2`；核心 host/client 补丁仍支持 `0.4.0-rc.1` 与 `0.4.0-rc.2`；
- 清单只保存最小精确锚点与 SHA-256，不包含也不分发第三方插件包。详见 [docs/plugin-perf.md](docs/plugin-perf.md) 与 [scripts/plugins/README.md](scripts/plugins/README.md)。

---
## 测试

快速检查（脚本细节与前置条件见 [tests/README.md](tests/README.md)）：

```bash
# 可选插件/DOM 性能补丁测试（自建临时 fixture；可加 --source-dir <备份目录> 校验真实备份）
node scripts/plugins/test_plugin_perf_patch.mjs

# 主机单元测试（20 项：原 11 项 + 9 项 Git 感知索引/回退测试；需能解析 DSH node_modules）
node --test scripts/host/test_host_patch.mjs

# 主机重放测试：只操作临时副本
node scripts/host/test_replay.mjs --lib scripts/host/pristine-lib-index.js --profile <无托管块的 cordis.patch.yml>

# 集成隔离 fake-root 测试：在临时目录构造 rc.1 / rc.2 两套安装与 profile，
# 覆盖 check/apply/verify/already-applied/rollback、旧版升级、版本/哈希守卫与 deploy 升级
node scripts/integration/test_fake_root.mjs --source-root <只读的 pristine DSH 安装根>

# 客户端补丁只读校验（对临时安装副本）
python3 scripts/client/client_input_patch.py --root <temp-dsh-root> --check
node scripts/client/verify_client_patch.mjs --root <temp-dsh-root> --expect pristine
```

---

# DSH Slash / @ Input Performance Patch (0.0.3 · supports 0.4.0-rc.1 / 0.4.0-rc.2)

> Community patch, not an official DeepSeek project. Core host/client patch target versions: `@deepseek-ai/dsh@0.4.0-rc.1` and `@deepseek-ai/dsh@0.4.0-rc.2`; the optional client plugin/DOM performance patch supports DSH `0.4.0-rc.2` web profiles only.
> Applies to DeepSeek Harness file indexing and the slash/`@` input path when a Linux home directory (or a large Linux tree) is used as the workspace.

## What problem it solves

When the active workspace is the Linux home directory (`$HOME` / `~`) or another large Linux tree, the `/` and `@` completion menus in DeepSeek Harness feel sluggish. This is especially visible when a Windows browser reaches a DSH Web GUI running on Linux through SSH port forwarding: every keystroke crosses the tunnel and triggers file-index work on the Linux host.

Measured causes:

- The file index is capped at **50,000 entries**. A cold home-tree walk took **175–318 ms**, and the first bare `@` query took **226 ms**; the actual tree is far larger than 50,000 entries.
- After indexing, every bare `@` query still synchronously filtered, scored, and sorted all 50,000 paths: **13–16 ms per keystroke**.
- Tool/result events call `invalidate()`, discarding the cache and starting a background 50,000-entry rescan (~213 ms). A 2-second stress run triggered five rescans (~1.3 s of scanning) and pushed the slowest query to 210 ms.
- While the `@` menu is active, the unpatched client sends one `fileReferences/list` per keystroke: an 8-character burst sent 8 requests (6 aborted client-side).

The `/` menu does not use the file index: it is backed by `commands.list` and `skills.list`, which the client prewarms and caches when a session scope is created. Opening `/` measured 37–62 ms p95, so this patch **does not modify** the `/` commands, skills, or menu code.

## Project purpose

Fix the Linux/home-directory file-index and slash/`@` input path as a **version- and hash-guarded, backed-up, fully reversible** patch set, without modifying the upstream DSH source repository. This repository publishes all code and documentation needed to reproduce, verify, and roll back the change.

## Solution overview

1. **Host side (`scripts/host/`)**
   - When the workspace resolves to `os.homedir()`, index only the top level and one non-hidden level (hard cap 2,000 entries / 100 ms). Explicit directory queries such as `@.dsh/` still work.
   - Default index cap 8,000 entries, 300 ms scan budget; 30 s TTL with lazy stale-while-refresh; concurrent queries share one scan; `invalidate()` is a no-op while the index is fresh.
   - 24 excluded cache/toolchain directories (e.g. `node_modules`, `.cache`, `.conda`, `.npm`, `.vscode-server`, `.rustup`, `.local`). `.dsh` is intentionally not excluded so `@.dsh/` navigation keeps working.
   - **Optional Git-aware index (`.git` as an auxiliary optimization only)**: for a local execution host on a non-home project workspace with `gitAware` not `false` (default `true`), run `git -C <cwd> ls-files -z --cached --others --exclude-standard` (argument array, never a shell) to enumerate tracked and untracked non-ignored files, derive ancestor directory entries (`kind: 'directory'`, no trailing slash; files are `kind: 'file'`), apply the same `excludedDirectories` and `maxEntries` limits, and sort deterministically. The command has a timeout reusing the ~300 ms scan budget, an output cap, and abort-signal cancellation. If git is missing, the directory is not a Git repository, the command fails or times out, or output is too large, it silently returns `null` and falls back to the existing BFS walk; an empty Git repository returns an empty index without falling back. Home-directory workspaces always use the shallow BFS and remote execution hosts always use BFS, never Git; **initializing `.git` in the home directory therefore does not switch `~` to the Git index** — this optimization applies only to project-repository workspaces. Diagnostics are emitted only when `DSH_FILE_REFERENCE_DIAGNOSTIC=1`. The config fragment sets `gitAware: true`; set it to `false` in the managed profile block to disable Git (a later `apply` rewrites the managed block from the fragment, so change the fragment too or keep the edit manually for a persistent opt-out).
   - `apply_host_patch.mjs` does a full-file replacement plus a managed profile block, verifying pristine/patched hashes, backing up, and supporting idempotent apply and byte-exact revert. It recognizes the v0.0.1 patched host hash as `legacy_patched` and upgrades it in place with a backup.
2. **Client side (`scripts/client/`)**
   - `client_input_patch.py` makes exact-anchor edits in two built-in client bundles: `dsh-client-input-trigger` gains optional `debounceMs` and `cachedCandidates`; the `dsh-client-ui-reference` `@` source sets a 120 ms debounce and caches the last successful result per session and exact request key.
   - The empty query (just `@`) is leading-edge; only non-empty queries use trailing debounce. No `warm`/prefetch hook is added, so `fileReferences/list` is still only requested while the `@` menu is active.
   - Version, target-package-version, and upstream SHA-256 guards; `--check` / `--apply` / `--rollback`; atomic writes with backups.
3. **Integration controller (`scripts/integration/`)**
   - `apply.mjs` provides `check` / `apply` / `verify` / `rollback` / `hook`. It validates the DSH version (`0.4.0-rc.1` / `0.4.0-rc.2`), the payload manifest (6 files with SHA-256), and target hashes; a mismatch exits 2 with zero writes. A state pointer lives in `.slash-at-perf-state/` beside the profile. Rollback is fixed to client first (stop on failure), then host. It upgrades safely from the public v0.0.1 managed block, state pointer, and patched state: a v0.0.1 host hash is reported as `legacy_patched` and updated in place with a backup, and when client bundles are already patched the prior client backup pointer is preserved for rollback.
   - `deploy.mjs` optionally installs the payload and controller under `~/.dsh/plugin-patcher/patches/dsh-slash-at-perf/` and maintains a managed block in `post-upgrade.sh` so the patch replays after upgrades. `hook` skips instead of patching when version or hashes do not match. Upgrading an existing deployment first backs up the old `post-upgrade.sh` and payload directory, preserves `.state`, and supports `--rollback <backup-root>` for byte-exact restore.
   - Top-level `scripts/apply.sh`, `verify.sh`, and `rollback.sh` are convenience wrappers.

## Supported DSH version

This release (0.0.3) supports `@deepseek-ai/dsh@0.4.0-rc.1` and `@deepseek-ai/dsh@0.4.0-rc.2` for the core host/client patch; the optional plugin/DOM performance patch supports `@deepseek-ai/dsh@0.4.0-rc.2` only. The installer and client patcher check the DSH root `package.json`, target package versions, and upstream file hashes: the three target files have identical SHA-256 values in `0.4.0-rc.1` and `0.4.0-rc.2`, while other unknown or newer versions are refused and require a deliberate re-port and updated hash pins. DSH auto-upgrades can also overwrite patched installation files; after an upgrade, re-check read-only with `node scripts/integration/apply.mjs check`.

## Quick start

Prerequisites: `@deepseek-ai/dsh@0.4.0-rc.1` or `0.4.0-rc.2` installed, Node.js, and Python 3. Defaults:

- DSH root: `$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`
- profile: `$HOME/.dsh/profiles/web/cordis.patch.yml`

Override with `--root`, `--profile`, `--backup-dir`, or `DSH_ROOT` / `DSH_PROFILE_PATCH`.

```bash
# 1) Apply (idempotent; backs up, replaces the host module, appends the profile block, patches client bundles)
bash scripts/apply.sh --backup-dir /path/to/backup

# 2) Read-only verification (accepts only the patched state)
bash scripts/verify.sh
node scripts/integration/apply.mjs check   # read-only: pristine / patched / mixed / invalid (old patched state shows legacy_patched)

# 3) Optional: deploy to plugin-patcher for post-upgrade replay
node scripts/integration/deploy.mjs --check
node scripts/integration/deploy.mjs

# 4) Activate
#    - client bundles: refresh the browser page or open a new one;
#    - host module and profile fragment: restart the process hosting dsh web when convenient.
#    Nothing in this repository restarts processes automatically.

# 5) Roll back (client first, then host; backups are kept)
bash scripts/rollback.sh
# If the state pointer is gone: bash scripts/rollback.sh --backup-dir <backup dir from apply>
```

See [scripts/integration/README.md](scripts/integration/README.md) for hook mode, the state pointer, and rollback details.

## Evidence-backed performance summary

| Metric | Before | After |
| --- | --- | --- |
| Home cold bare query `@a` | BFS 175–318 ms; first query 226 ms (50,000 entries, `capped=true`) | p50 2.42 ms / p95 3.49 ms (5 runs, 327 shallow entries); independent rerun p95 5.02 ms |
| Home warm bare query | 13–16 ms/key (50,000 paths) | p50 0.22 ms / p95 0.31 ms (40 queries); independent rerun p95 0.35 ms |
| Home empty `@` query | 1.30 ms | p50 0.42 ms / p95 2.05 ms |
| 8 × `invalidate()` + query | 5 rescans of 50k in 2 s (~1.3 s scanning), worst query 210 ms | **0** additional reads, worst query 0.25 ms |
| `fileReferences/list` RPCs for an 8-key `@` burst | 8 (6 aborted) | **2** (empty leading query + final query) |
| `/` open p95 (home workspace) | 61.8 ms | 57.7 ms (code unchanged; within noise) |
| Home 8-key `@` burst, last key → settled | 82.7 ms (cold 50k BFS spread across 8 requests); client-only cold run 398.1 ms | host+client: 151.4 ms (~120 ms trailing debounce + render) |

Notes and limits:

- Client measurements used an isolated DSH install copy, a fresh minimal profile, and headless Chromium with real key events. There was **no** browser benchmark against a real production profile and **no** benchmark of a real SSH port-forwarding path (tunnel RTT adds latency beyond the host numbers).
- Host numbers come from running the patched module directly against a real `$HOME` with the production profile config; the synthetic 4,000-file project measured 11.16 ms cold and 4.06 ms p95 warm.
- The client patch trades a 120 ms trailing debounce on the final query for coalescing intermediate requests. With a warm cache, the first menu rows appeared at 10.3–22.4 ms, 11.8–45.4 ms before the live RPC finished.
- Full methodology, tables, and limitations: [docs/benchmarks.md](docs/benchmarks.md).

## Safety and rollback

- **Guards**: DSH version, target package versions, payload manifest, and target file SHA-256 must all match; any mismatch exits 2 and writes nothing. Re-applying is idempotent (`already-applied`).
- **Backups**: each apply keeps byte-exact `.orig` files in the backup directory; rollback verifies upstream hashes and restores them, stopping before the host if the client step fails. Backups are not deleted automatically.
- **No automatic restart, no credential changes, no network calls**: the patch edits local installation files and the profile only. The host patch activates when the user restarts `dsh web`; client bundles activate on page refresh.
- **Sanitized public snapshot**: no personal paths/usernames, hostnames/IPs, SSH targets, session IDs, keys/tokens, internal task details, or private plugin names. Tests and replay scripts operate on temporary copies or explicit paths. See [docs/security-sanitization.md](docs/security-sanitization.md).

## SSH / Linux context

Typical setup: DSH runs on Linux (possibly in a container or remote host) while the browser runs on Windows and reaches the Web GUI through SSH port forwarding. The lag originates in Linux-side indexing of a large home directory and in per-keystroke requests, not in the `/` menu itself. The patch bounds the home index to a shallow view, removes invalidation storms, and coalesces a continuous `@` burst into 2 RPCs. Network round-trip time through the tunnel is outside the patch's control. The container attribution and measurements are in [docs/container-analysis.md](docs/container-analysis.md): the container is not the root cause nor a compatibility fault; this is an algorithmic scalability problem at whole-tree scale, with the container and SSH acting as environmental amplifiers.

## Documentation

- [docs/root-cause.md](docs/root-cause.md) — root cause and baseline evidence
- [docs/architecture.md](docs/architecture.md) — host/client/integration architecture and activation
- [docs/benchmarks.md](docs/benchmarks.md) — benchmark methodology, results, limits
- [docs/troubleshooting.md](docs/troubleshooting.md) — common failures and recovery
- [docs/security-sanitization.md](docs/security-sanitization.md) — safety model and sanitization
- [docs/container-analysis.md](docs/container-analysis.md) — container-vs-DSH attribution and Linux filesystem scalability analysis
- [scripts/integration/README.md](scripts/integration/README.md) — installer, state pointer, rollback, hook
- [docs/plugin-perf.md](docs/plugin-perf.md) — optional client plugin/DOM performance patch (v0.0.3, DSH `0.4.0-rc.2`)
- [scripts/plugins/README.md](scripts/plugins/README.md) — optional plugin patch usage, defaults, safety, rollback
- [tests/README.md](tests/README.md) — test matrix and commands

## v0.0.3: optional client plugin/DOM performance fix (DSH 0.4.0-rc.2)

Beyond the core host/client patch, v0.0.3 adds a separate optional client patch under `scripts/plugins/` for **DSH `0.4.0-rc.2` web profiles only**. It removes DOM performance hotspots caused by two profile plugins and the layout client when opening the `/` menu and typing (it does not change the core patch payload, requires no server restart, and activates on page refresh).

The three problems fixed:

- **`dsh-status-rotator`**: its `MutationObserver` called `getBoundingClientRect` for every added node to test visibility, creating a layout storm while menus/lists rendered in bulk. The patch first filters with `matches('[role="status"][aria-live="polite"]')` and measures only nodes that can be a status notice; `getBoundingClientRect` calls dropped from **218** to **43–63**.
- **`dsh-better-sidebar`**: `DockFallback` ran an `elementsFromPoint` hit-test every 500 ms, contending with typing and menu rendering. The patch skips that hit-test while a composer input is focused (`[data-composer-input]`) or the trigger menu is open (`[data-trigger-menu]`); `elementsFromPoint` calls during typing/menu open dropped to **0**.
- **DSH layout `ThemePresenter.refreshThemeColor`**: `<style>` mutations called `refreshThemeColor()` directly, and `dsh-claude-style` rewrites about 710 KB of styles, making it the top hotspot. The patch debounces it through `scheduleThemeColorRefresh()` (200 ms) and clears the timer in `dispose()`; `refreshThemeColor` is no longer among the top hotspots.

Measured on the local browser performance profile: the first `/` open took about 0.7–1.0 s before the patch; after the patch a warm/first open takes about **0.2 s** and repeated opens take about **0.14–0.23 s**.

Install and roll back (defaults: `--root` is `$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh`, `--profile` is `$HOME/.dsh/profiles/web`; override with `DSH_ROOT` / `DSH_PROFILE_DIR`):

```bash
node scripts/plugins/apply_plugin_perf_patch.mjs check   # read-only: exit 0 if all pristine or all patched
bash scripts/plugins/apply.sh                            # apply (idempotent, backup first, atomic writes)
bash scripts/plugins/verify.sh                           # exit 0 only if all three targets are patched
bash scripts/plugins/rollback.sh                         # byte-exact rollback from the latest backup
```

Backups default to `<profile>/.plugin-perf-patch/backups/<UTC timestamp>/` and contain the original files plus `backup-manifest.json`; an existing non-empty backup directory is refused. The patch only edits the three installed client bundles. **No restart is needed**; refresh the page to activate. No profile configuration or credentials are touched.

Caveats:

- Refresh the page to load the patched bundles;
- not all latency is removed: about 0.12–0.2 s remains from upstream React menu fitting / `querySelectorAll` and `dsh-claude-style` style rewrites; `/` menu triggering is unchanged, so quotes and backticks still open the slash menu under upstream trigger semantics;
- reinstalling or updating `dsh-status-rotator` / `dsh-better-sidebar` overwrites the profile patch; upgrading DSH overwrites the layout patch — run `check` afterwards and re-apply if the targets are pristine (re-port anchors if hashes changed);
- only DSH `0.4.0-rc.2` is supported by this optional patch; the core host/client patch still supports `0.4.0-rc.1` and `0.4.0-rc.2`;
- the manifest stores minimal exact anchors and SHA-256 pins only; it does not contain or redistribute third-party plugin packages. See [docs/plugin-perf.md](docs/plugin-perf.md) and [scripts/plugins/README.md](scripts/plugins/README.md).

---
## Tests

Quick checks (prerequisites and full commands in [tests/README.md](tests/README.md)):

```bash
# Optional plugin/DOM performance patch test (builds temporary fixtures; add --source-dir <backup dir> to check real backups)
node scripts/plugins/test_plugin_perf_patch.mjs

# Host unit tests (20 cases: original 11 + 9 Git-aware index/fallback tests; needs DSH node_modules resolvable)
node --test scripts/host/test_host_patch.mjs

# Host replay test on temporary copies
node scripts/host/test_replay.mjs --lib scripts/host/pristine-lib-index.js --profile <cordis.patch.yml without managed block>

# Integration fake-root test: builds temporary rc.1 and rc.2 installs/profiles and covers
# check/apply/verify/already-applied/rollback, legacy upgrades, version/hash guards, and deploy upgrades
node scripts/integration/test_fake_root.mjs --source-root <read-only pristine DSH install root>

# Client patch read-only verification (against a temporary install copy)
python3 scripts/client/client_input_patch.py --root <temp-dsh-root> --check
node scripts/client/verify_client_patch.mjs --root <temp-dsh-root> --expect pristine
```

## License

MIT © 2026 Turroise. Upstream DeepSeek Harness is MIT-licensed; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
