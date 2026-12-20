<div align="center">

<a href="#why-equaxis">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/equaxis-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/equaxis-hero-light.svg" />
    <img src="assets/equaxis-hero-dark.svg" alt="Equaxis v1.5.0 — 衡枢：被治理的 Agent 运行时" width="100%" />
  </picture>
</a>

<br />

[![Version](https://img.shields.io/badge/version-1.5.0-22C55E?style=flat-square)](CHANGELOG.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Pi Kernel](https://img.shields.io/badge/pi%20kernel-1.8.0-0EA5E9?style=flat-square)](package.json)
[![Electron](https://img.shields.io/badge/electron-45.6.1-47848F?style=flat-square&logo=electron&logoColor=white)](desktop/package.json)
[![Rust Native](https://img.shields.io/badge/rust-equaxis--native-F97316?style=flat-square&logo=rust&logoColor=white)](crates/equaxis-native/Cargo.toml)
[![Tests](https://img.shields.io/badge/tests-1%2C310%20(967%20%E6%A0%B8%E5%BF%83%20%2B%20343%20%E6%A1%8C%E9%9D%A2)-10B981?style=flat-square)](#verification-gates)
[![Eval](https://img.shields.io/badge/eval%20bench-8%20%E5%A5%97%E4%BB%B6%20%C2%B7%2040%2F40-38BDF8?style=flat-square)](#verification-gates)
[![CI](https://img.shields.io/github/actions/workflow/status/6Riemann9/equaxis-agent/verify.yml?branch=main&style=flat-square&label=CI)](https://github.com/6Riemann9/equaxis-agent/actions/workflows/verify.yml)
[![License](https://img.shields.io/badge/license-MIT-6366F1?style=flat-square)](LICENSE)

<p>
  <strong>衡枢 Equaxis — 不重写 Pi，为概率型编码智能体注入确定性治理、OS 内核隔离与原生工程速度。</strong><br />
  <sub>基于 <code>@earendil-works/pi-coding-agent</code> <code>1.8.0</code>，以四包无环微内核（<code>#protocol</code>、<code>#sandbox</code>、<code>#memory</code>、<code>#observability</code>）、Electron 45 桌面工作台、Rust 原生引擎、M14 FTS5 会话引擎与 Swarm 多智能体总线构建全栈受控运行时。</sub>
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#why-equaxis">核心亮点</a> ·
  <a href="#architecture-panorama">架构全景</a> ·
  <a href="#quick-start">极速上手</a> ·
  <a href="#capability-deep-dive">深度能力</a> ·
  <a href="#documentation-map">文档导航</a> ·
  <a href="ROADMAP.md#zh-cn">路线图</a>
</p>

</div>

---

<a id="why-equaxis"></a>
## 核心工程亮点（v1.5.0）

Equaxis 解决的不是“再写一个对话套壳”，而是把具备完整工具权限的 Coding Agent 变成**可治理、可隔离、可审计、双端一致且可回滚**的生产级工作台：

| 核心域 | v1.5.0 真实工程能力与实测基线 | 状态 |
|---|---|---|
| **M14 会话与全文检索引擎** | `node:sqlite` **FTS5 trigram** 64 KB 全文索引（10,000 条记录测试门禁 `p95 < 30 ms`，实测 `14.24 ms`）；`worker_threads` + `fs.watch` 防抖卸载 5,000 个 `.jsonl` 扫描（主线程阻塞门禁 `p99 < 50 ms`，实测 `11.02 ms`）；`sessionsReadRange` 无断层向上分页与持久化 `sessionRewind` 回滚/分叉（先停活跃进程、`.bak` 备份、保留配对 `toolCall`/`toolResult`、修复孤儿 `parentId` 链）。 | `已验证` |
| **CLI / TUI 2.0** | 圆角双栏欢迎卡与编辑器边框、无脏底色工具卡片、**6 套高定内置主题**（`twilight` / `obsidian` / `tokyo` / `nord` / `celadon` / `paper`）实时预览与外部插件兼容让位、Windows Terminal 标签标题守卫；无 `--` 直连本地子命令（`doctor`、`setup`、`diagnostics`、`model`、`hub`、`teleport`）与编辑距离 `<= 2` 拼写防误发。 | `已上线` |
| **Equaxis Desktop 桌面工作台** | **Electron 45.6.1 + React 19 + Shiki + Rust 原生引擎**（`@equaxis/desktop`）：13 领域单源 RPC、M17 多窗口与 `equaxis://` 深链接、`Ctrl+F` 会话内检索、图片灯箱与 `gitImageDiff` 滑块对比、脱敏 HTML 导出与 PKZIP 诊断包、多模型对比与 Eval Bench 面板、Worktree 退出向导及 `.blockmap` + `SHA-512`/`SHA-256` 防降级自动更新。 | `已上线` |
| **5 层 OS 沙箱与零网络 AppContainer** | `#sandbox` 五层正交隔离（`host` / `worktree` / `os-sandbox` / `container` / `ssh`）。Windows 在 `network = "none"` 下优先启用**零网络能力 AppContainer**（`CreateAppContainerProfile`，`CapabilityCount = 0` 内核级阻断出网与回环），不支持时安全回退 `Restricted Token` + NTFS ACL + Job Object；Linux `bwrap`；macOS `seatbelt`；DNS Pinning SSRF 代理。 | `内核级隔离` |
| **Swarm、Companion 与统一任务树** | 原生 **Swarm** 消息板（`swarm`、`post_message`、`read_board`、`swarm_wait`）支持 `n`-池、分片 `tasks`、`fork`、热切模型、Worktree Diff/Merge 与成本熔断，联动统一 **Task Graph**（`todo_write`、`task_update`、`task_list`、`/tasks`、`blockedBy` DAG 判环与 `<equaxis_active_tasks>` 压缩背诵）；另含 **Companion** 持久队友与子代理。 | `多智能体` |
| **纯 Node 四层记忆与 CodeGraph** | 零 Python 依赖 Markdown 记忆栈（`MEMORY.md` ≤200 行 / 25 KB、`notes/`、`wiki/`、`transcripts/*.jsonl`）、`memory_20250818` 六命令、中英双语词法/BM25 检索与三门禁四阶段离线 Dreaming；集成 TS AST `CodeGraph`、确定性 `DocWiki` 与常驻 LSP `multi_edit`。 | `零 Python` |
| **确定性策略门禁与可观测性** | AST Shell 命令分类器（`policy.mjs` / `shell-ast.mjs`）、6 档权限模式（`default`/`acceptEdits`/`plan`/`auto`/`dontAsk`/`bypass`）、单次 HITL 审批、Prompt Injection 防线（13 正样本 100% 检出 / 7 负样本 0 误报）、4 优先级 MCP 工具策略与 `TelemetryHub` JSONL + GenAI OTLP/HTTP 导出。 | `Fail-Closed` |
| **全仓验证与工程棘轮** | **1,310 项自动化测试**（主仓 `967` 项 [Windows 实测 `963 pass / 4 Linux 专项跳过`] + 桌面端 `343` 项）+ **Eval Benchmark**（`8` 套件 `40/40` 全通过，`score = 1`）+ `npm run check`（TS 双配置、AST 架构依赖环、spawn 卫生、`--strict-lockfile`、空 `catch` 与文件行数棘轮）。 | `40/40 Eval` |

---

<a id="architecture-panorama"></a>
## 架构全景

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/equaxis-arch-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/equaxis-arch-light.svg" />
    <img src="assets/equaxis-arch-dark.svg" alt="Equaxis v1.5.0 四层全栈架构图" width="100%" />
  </picture>
</div>

<details>
<summary><strong>展开查看四包微内核源码映射与 4 档 Runtime Profile 说明（<code>#protocol</code> / <code>#sandbox</code> / <code>#memory</code> / <code>#observability</code>）</strong></summary>

#### 四包无环微内核（`package.json#imports`）

由 `scripts/check-arch-deps.mjs` 在构建与 CI 阶段执行静态 AST 依赖门禁：

| 包别名 | 源码目录 | 核心职责与依赖约束 |
|---|---|---|
| `#protocol` | `packages/protocol/*` | **零内部依赖**。跨端单一事实源：`sandbox-spec`、`memory-port`、`telemetry`、`permission`（6 档权限与风险等级）、`secrets`、`path-safety`、`prompt-injection`、`approval-events`、`hooks-schema`、`teleport` 与 `workspace-events`，并通过 `desktop/scripts/protocol-alias.mjs` 静态打包进桌面端。 |
| `#sandbox` | `packages/sandbox/*` | **仅单向依赖 `#protocol/*`**。负责 5 层隔离后端（`os-backends`、`windows-sandbox`、`worktree`、`container-session`、`ssh-backend`）、DNS Pinning 出网过滤代理（`network-proxy`）、`shadow-checkpoint`、`workspace-guard`、`process-tree` 与受控子进程执行（`spawn-managed`）。 |
| `#memory` | `packages/memory/*` | **仅单向依赖 `#protocol/*`**。纯 Node.js ESM 四层 Markdown 文件记忆栈（`store`、`retriever`、`dreamer`、`wiki-graph`、`transcripts`、`scanner`、`secrets`、`paths`）。 |
| `#observability` | `packages/observability/*` | **仅单向依赖 `#protocol/*`**。`TelemetryHub` 事件/Span 总线、自动轮转 JSONL 存储、`redactWithStats` 分级脱敏、GenAI OTLP/HTTP 导出器、`DoctorRegistry` 与诊断包生成器。 |

#### 3 档运行 Profile（`src/runtime-profiles.mjs` · `.equaxis/equaxis.json`）

可通过 `--profile <name>` 或环境变量 `EQUAXIS_PROFILE=<name>` 按需切换：

| Profile | 加载范围 | 适用场景 |
|---|---|---|
| `raw` | `0` 个 Equaxis 扩展（`npm run pi:raw`） | 上游 Pi `1.8.0` 纯净基线对照与故障隔离 |
| `minimal` | 仅核心治理层（`provider`、`reliability-harness`）+ `harness-panel`、`dashboard-command` | 最低启动开销，保留完整策略门禁、审批、成本熔断与审计追踪 |
| `full` *（默认）* | `.pi/extensions/contracts.json` 内全部启用扩展（包含 `sandbox`、`equaxis-tui`、`settings-panel`、`tool-catalog`、`memory`、`skills`、`task-todos`、`code-intelligence`、`context-hygiene`、`swarm`、`web-crawler`、`browser`、`companion`、`subagent-engine`、`ast-tools`、`code-graph`、`doc-wiki`、`goal-state`、`refine`、`tool-scheduler`、`protocol-tools` 等） | 默认生产工作台：全量扩展就绪，专科工具通过 `defaultActive: false` + `tool_search` 按需懒加载激活 |

</details>

---

<a id="quick-start"></a>
## 30 秒极速上手

### 1. npm 全局安装与启动

> **分发渠道与版本对照**：
>
> | 分发渠道 | 当前版本 | 涵盖范围与说明 |
> |---|---|---|
> | **源码仓库主干（`main`）** | **`1.5.0`** | 仓库清单（`package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml`）对齐的完整开发与测试基线 |
> | **npm 公开注册表（`equaxis-agent`）** | **`0.3.6`** | `v1.5.0` 正式 Tag 发布前，npm 注册表当前已发布的全局 CLI 版本 |
> | **GitHub 公开预发布（Releases）** | **`v1.0.0-rc.1`** | [GitHub Releases](https://github.com/6Riemann9/equaxis-agent/releases) 当前公开的桌面端预发布制品（未签名 `-rc` 包；`Equaxis-Desktop-1.5.0-*` 产物将在正式打标 `v1.5.0` 后产出） |

需 **Node.js >= 22.19.0**（见 `package.json#engines`）。如需立即运行 `1.5.0` 完整功能与桌面端，请使用下方 **2. 从源码构建**。

```powershell
# 全局安装（当前 npm 公开版本为 0.3.6）
npm install -g equaxis-agent

# 配置模型凭据（或在 TUI 内执行 /login，与桌面端共享 ~/.equaxis/agent/auth.json）
$env:OPENAI_API_KEY = "<your-key>"      # DeepSeek / Anthropic / Google / models.json 参见 docs/PROVIDER.md

# 启动受治理的交互运行时
equaxis --approve   # 仅对本次运行生效
```

> [!TIP]
> **跨端凭据目录对齐（v1.5.0）**：CLI 与 Equaxis Desktop 统一遵循 `EQUAXIS_AGENT_DIR` / `PI_CODING_AGENT_DIR`（未设置时默认 `~/.equaxis/agent/`，首次启动自动无损迁移历史 `~/.pi/agent/`），共享 `auth.json`、`models.json` 与 `settings.json`，并支持项目级 `.equaxis/auth.json`（兼容 `.pi/auth.json`）覆盖。

### 2. 从源码构建、桌面端与自托管 Hub

<details open>
<summary><strong>源码初始化、桌面端编译与自托管 Hub 命令</strong></summary>

```powershell
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent

npm run setup                          # 工具链校验 + 安装主仓/桌面依赖 + 配置校验 + Doctor
npm run equaxis -- --approve           # 仅对本次运行生效

# 无 `--` 直连本地子命令（编辑距离 <= 2 拼写拦截防误发）
equaxis doctor                         # 运行时、扩展契约、extension-trust、沙箱与凭据体检
equaxis model list                     # 查看 main / dream / advisor / planner / worker 模型槽位
equaxis ext init my-tool               # 脚手架生成、AST 权限审计（validate）与打包扩展
equaxis --profile full                 # 以全量扩展档位启动
```

**构建 Equaxis Desktop（`Electron 45.6.1` + `React 19` + `equaxis-native`）与安装包完整性核验**：

```powershell
npm run desktop:build                  # 编译 crates/equaxis-native (release) 并构建 Electron/Vite 产物
npm run desktop                        # 启动 Equaxis Desktop 工作台

# 预编译 GitHub Releases 安装包校验（对应 v1.5.0 正式发布流水线；当前公开预发布版本为 v1.0.0-rc.1）：
# sha256sum --ignore-missing -c SHA256SUMS.txt
# gh attestation verify ./Equaxis-Desktop-1.5.0-win-x64-setup.exe --repo 6Riemann9/equaxis-agent
```

**本地 Detached Hub Daemon（本地默认 `127.0.0.1:30143` / 容器模板 `30142`）**：

```bash
node scripts/hub-daemon.mjs start      # 启动后台守护进程（SHA-256 timingSafeEqual Token 鉴权）
node scripts/hub-daemon.mjs status --json
docker compose -f deploy/docker-compose.yml up -d --build   # 或通过非 root 只读容器自托管部署
```

</details>

### 3. 核心斜杠命令与工具速查

| 功能域 | 命令 / 工具 | 作用说明 |
|---|---|---|
| **治理与权限** | `/equaxis` · `/equaxis-mode enforce\|audit\|off` · `/mode` | 查看治理状态，切换策略模式或 6 档权限策略 |
| **TUI 2.0** | `/theme` · `/tui` · `/help` · `/cmd` | 实时预览 6 套主题（`twilight`..`paper`）、切换圆角卡片、命令索引 |
| **Swarm 与任务** | `/swarm` · `/tasks` · `swarm` · `todo_write` | 调度 Swarm Worker、公告板协同、Worktree Diff/Merge 与持久化 Todos |
| **内核沙箱** | `/sandbox` · `bash` / `powershell` | 探测当前隔离引擎（`AppContainer`/`bwrap`/`seatbelt`），管理出网白名单 |
| **记忆与知识库** | `/memory` · `/memory-search` · `/memory-dream` · `/equaxis-wiki` | 查看四层文件记忆、双语词法检索与 4 阶段离线 Dream 整理 |
| **代码智能与回滚** | `/equaxis-code-graph` · `multi_edit` · `lsp_query` · `/equaxis-checkpoint` | AST 调用链/影响面分析、带 LSP 增量诊断的原子编辑、快照回滚 |
| **队友、目标与桌面** | `/companion` · `/equaxis-goal` · `/equaxis-refine` · `/skills` · `/desktop` | 持久 AI 队友、目标配额与自动唤醒、自改进账本、技能与桌面联动 |

---

<a id="capability-deep-dive"></a>
## 深度能力矩阵

<details>
<summary><strong>1. Equaxis Desktop 桌面工作台与 Rust 原生核心（<code>desktop/</code> + <code>crates/equaxis-native/</code>）</strong></summary>

- **13 领域单源强类型 RPC**（`desktop/src/shared/rpc/registry.ts`）：以单一契约驱动 `system`、`fs`、`git`、`pty`、`session`、`governance`、`preview`、`settings`、`models`、`projects`、`browser`、`tasks`、`swarm` 全部方法，在编译期确保 Main / Preload / HTTP-WS Bridge / Renderer 1:1 对齐。
- **Rust `equaxis-native` v1.5.0 原生引擎**：通过 stdio NDJSON-RPC（`--stdio`）承担高频文件系统检索（`fs_engine.rs`）、串行化 Git 状态/Diff/Worktree 管理（`git_engine.rs`）、多标签 ConPTY 终端（`pty_engine.rs`）、独立 Shadow Git 整仓原子快照（`checkpoint_engine.rs`）、路径守卫（`path_guard.rs`）与 Windows 内核沙箱（`windows_sandbox.rs`）。
- **端到端工作台与 M17 能力**：Chat / Cowork / Code 三模态、M17 多窗口调度（`windowList`、侧栏“在新窗口打开”、Swarm 独立窗口）与 `equaxis://` 深链接（`open` / `project` / `teleport`）、`Ctrl+F` / `Cmd+F` 会话内检索、图片灯箱与 `gitImageDiff` 滑块 Diff、脱敏 `html`/`md`/`json` 会话导出（`/export`）与纯 Node PKZIP 诊断包（`diagnosticsExportBundle`）、多模型并发对比（`modelsCompare` TTFT/费用/Jaccard 重叠度）与 Eval Bench 面板（`evalBenchSnapshot`），以及 `.blockmap` + `SHA-512`/`SHA-256` 防降级自动更新。

</details>

<details>
<summary><strong>2. Multi-Agent Swarm、Companion (M0–M20+) 与隔离子代理</strong></summary>

- **Equaxis 原生 Swarm（`.pi/extensions/swarm.ts` + `src/swarm/`）**：基于协同公告板（`swarm`、`post_message`、`read_board`、`swarm_wait`）支持单 Worker 启动、同构并发池（`n = 1..8`）、分片子任务（`tasks`）、历史上下文分叉（`fork`）、原地热切模型（`swarmSwitchModel`）、Worktree 隔离与冲突预检合并（`merge` / `rebase` / `squash`）及成本熔断；桌面端内置蜂巢拓扑与 Diff 抽屉（`SwarmOverviewPane`、`SwarmHiveGraph`、`SwarmWorktreeDrawer`）。
- **Companion 持久队友（`scripts/companion.mjs` · `docs/COMPANION.md`）**：拥有独立工作区（`~/.equaxis/projects/<slug>-<hash>/companion/workspaces/<name>/`）与私有 `HOME`，支持 `DELEGATE`（含 CJK 二元组自动路由与 `MAX_DELEGATION_DEPTH = 3` 防环）、`MESSAGE`、`HIRE`（`MAX_TEAMMATES = 8`）、`patch`/`revert` 冲突保护（`409`）、移动端审批桥接、SSE 实时事件流与零构建 PWA。
- **DAG 子代理引擎（`.pi/extensions/subagent-engine.ts`）**：按模型并发分桶的隔离进程 DAG 调度，内置环境变量擦除、交付证据校验与 no-replay 重试。

</details>

<details>
<summary><strong>3. 五层 OS 内核沙箱、Windows AppContainer 与安全护栏</strong></summary>

- **五层正交后端（`#protocol/sandbox-spec` · `docs/SANDBOX.md`）**：`host` → `worktree` → `os-sandbox` → `container`（无特权 OCI `--read-only --cap-drop=ALL`）→ `ssh`（严格拦截 `-` 选项注入）。
- **Windows 内核级零网络 AppContainer（`windows_sandbox.rs`）**：在 `network = "none"` 模式下调用 `CreateAppContainerProfile` 与 `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`（`CapabilityCount = 0`）建立临时无网络能力 AppContainer，由内核直接封锁外网与回环连接（`networkEnforcedByKernel: true`），叠加 AppContainer SID NTFS ACL、`protectedPaths` 显式 `DENY_ACCESS` ACE、私有桌面、Job Object 限额及退出 RAII 彻底清理；环境受限时诚实回退 `CreateRestrictedToken`。
- **Linux & macOS 原生隔离**：Linux Bubblewrap（`bwrap`、`--unshare-net`、`--ro-bind-try` 保护路径只读覆盖）；macOS Seatbelt（`sandbox-exec` 默认全拒绝与代理端口收紧）。
- **SSRF 与间接提示注入防线**：`packages/sandbox/network-proxy.mjs` 在建连层实施 DNS Pinning（`resolveAndPinUrl` + `createPinnedLookup`）并在每次重定向重新解析，拦截私网/回环/云元数据/4in6/NAT64 IP；`packages/protocol/prompt-injection.mjs` 对外部工具结果剥离 Unicode Tag、BiDi 与零宽字符混淆。

</details>

<details>
<summary><strong>4. M14 会话引擎与纯 Node 四层文件记忆栈</strong></summary>

- **M14 SQLite FTS5 与后台 Worker 索引（`desktop/src/main/session-index*.ts`）**：
  - 全局复用单例 `DatabaseSync`（WAL 模式），支持 `PRAGMA user_version` 无损迁移（`v0 -> v1` 构建 `FTS5 trigram` 虚表与增删改自动触发器，并支持 `<3` 字符短词精确回退匹配）。
  - 后台 `worker_threads`（`session-index-worker.ts`）配合 `fs.watch` 防抖增量同步，在 5,000 个 `.jsonl` 扫描测试中保持主线程事件循环 `p99 = 11.02 ms`（门禁 `< 50 ms`）。
  - 前端维护 400 条有界消息窗口，支持 `sessionsReadRange` 无断层向上分页（含 `mtimeMs/size` 缓存失效与滚动锚点补偿）以及 `sessionRewind` 原子回滚/分叉（先停活跃子进程、写入 `.bak`、保留配对 `toolCall`/`toolResult`、修复孤儿 `parentId` 链）。
- **纯 Node 四层记忆栈（`packages/memory/` · `docs/MEMORY.md`）**：
  - 默认按 Git 公共根全局隔离存储于 `~/.equaxis/projects/<slug>-<hash12>/memory/`：`transcripts/*.jsonl`（第 1 层自动脱敏转录）→ `notes/*.md`（第 2 层闭集 4 类 YAML frontmatter）→ `wiki/*.md`（第 3 层 WikiLink 知识页）→ `MEMORY.md`（第 4 层导航索引，严格限制 ≤200 行 / ≤25 KB）。
  - 通过 Anthropic `memory`（`memory_20250818` 6 命令）统一交互，支持中英双语词法/BM25 检索、`memoryAge` 鲜度提醒与三门禁四阶段离线 Dreaming（`Orient → Gather → Consolidate → Prune & Index`）。

</details>

<a id="verification-gates"></a>
<details>
<summary><strong>5. 自动化验证矩阵、Eval 基准与开发指令</strong></summary>

| 验证命令 | 覆盖范围与实测基线 |
|---|---|
| `npm run check` | TypeScript 双配置校验（`tsconfig.json` & `tsconfig.extensions.json`）、AST 架构依赖门禁、Windows `spawn` 卫生门禁、Pi `1.8.0` `--strict-lockfile` 锁定、空 `catch` AST 棘轮（`check-error-visibility.mjs`）、大文件行数棘轮（`check-file-size.mjs`）、命令冲突与文档防漂移门禁（`check-docs-drift.mjs`） |
| `npm test` | 主仓 Node.js 自动化测试：**967 项**（覆盖 139 个测试文件；当前 Windows 实测 `963 pass / 0 fail / 4 Linux 专项跳过`） |
| `npm run desktop:test` | Rust `cargo test`（`equaxis-native`）+ Desktop `tsc --noEmit` + 桌面测试套件（**343 项**，覆盖 73 个测试文件，含 M14 Wave 1–3 与 5 并发 Worktree 压测） |
| `npm run eval:bench -- --json` | **8 大离线评测套件 / 40 项校验**（策略白名单、沙箱路径安全、记忆栈、Prefix 稳定性、可观测指标、提示注入检测、MCP 策略矩阵、调度审批安全）：**40/40 全通过（`score = 1`）**，耗时 ~347 ms |
| `npm run test:protocols` | MCP / ACP / LSP / DAP 协议适配器验证套件 |
| `npm run smoke:desktop` | Desktop Bridge 与 `equaxis-native` 端到端冒烟验证及子孙进程零泄漏断言 |
| `npm --prefix desktop run test:e2e` | Playwright 真实 Electron 7 大稳定性恢复测试（`desktop/tests/e2e/electron-resilience-m5.spec.ts`） |
| PA 移动端 / WebRTC / Relay 测试边界 | Android Flutter 客户端（`mobile/`，PR #277 已移除未接入原生实现的 WebRTC 空壳）统一走加密 WSS 中继通道，支持只读远程文件树/预览（`FilesScreen`）与未暂存/已暂存 Diff 审查（`DiffScreen`）；`flutter test` 在本地覆盖 `PaController`、`StreamSeqDeduplicator`、WSS 重连与界面单测（实体 Android 真机与公网 TLS `wss://` 待实机签收）；桌面端 `PaRtcBridge` / `pa-rtc-host.ts`（面向 PA Web 可选 DataChannel）仅验证模拟 IPC 信令；Node 协议与安全测试针对环回 `src/pa-relay/local-relay.mjs`（`ws://127.0.0.1`）与 `#protocol/pa-relay-security`，Cloudflare Worker（`relay/src/index.ts`）本地仅通过 `npm --prefix relay run typecheck` 检查（详见 [PA 验收报告](docs/pa/PA_ACCEPTANCE_REPORT.md)） |
| `npm --prefix desktop run test:magpie` | 先构建桌面端，再手动运行。通过本机 Magpie 发起一次随机码校验和一次短对话，服务商可能计费。 |
| `npm --prefix desktop run test:magpie -- --queue` | 使用支持工具调用的 Magpie 模型，在临时项目拒绝写入、调整两条消息的顺序并重载窗口。手动恢复队列后核对会话日志中的两次回复。会产生真实请求，服务商可能计费。 |
| `npm --prefix desktop run test:magpie:restart` | 把 `EQUAXIS_LIVE_MODEL` 设为第二个 Magpie 模型。通过 CLI 和无窗口桌面端发起真实请求，重启桥接服务和浏览器后确认队列保持暂停，切换模型并手动恢复，核对只发送一次。服务商可能计费。 |
| `npm --prefix desktop run test:magpie:skills` | 构建桌面端后，在无窗口浏览器中用本地 Magpie 默认模型分别调用用户、项目、兼容目录的技能，检查同名命令、草稿、重载后的气泡及文件引用。三次请求可能计费。 |

真实测试使用 `~/.equaxis/agent/models.json` 里指向本机的 Magpie 服务与 `settings.json` 中的默认模型。在 PowerShell 中可先设 `$env:EQUAXIS_LIVE_MODEL = 'auto/glm-5.3-flash'`，换成配置中与默认值不同的模型 ID，验证新对话首条消息的路由。脚本创建临时工作区，核对会话文件记录的模型及用量卡片显示的 token 数。常规测试不会触发这些请求。

</details>

---

<a id="documentation-map"></a>
## 文档导航

完整分类目录见 [文档总索引](docs/README.md)。近期规划见 [M24–M29 产品路线图](docs/planning/ROADMAP_M24_M29.md)。模型分工、双盲检查和用量统计见 [独立审查指南](docs/verification/REPAIR_REVIEW.md)。

| 分类 | 文档链接 |
|---|---|
| **快速入门与安装** | [安装与完整性校验](docs/INSTALL.md) · [30 秒快速上手](docs/QUICKSTART.md) · [Desktop 桌面指南](docs/DESKTOP_GUIDE.md) · [升级与迁移指南](docs/UPGRADING.md) · [故障排查手册](docs/TROUBLESHOOTING.md) |
| **CLI、配置与核心架构** | [文档总索引](docs/README.md) · [架构设计](docs/ARCHITECTURE.md) · [领域术语表](GLOSSARY.md) · [开发踩坑与防回归红线](docs/engineering/DEV_PITFALLS.md) · [多文件联动清单](docs/engineering/CHANGE_PLAYBOOK.md) · [状态与环境变量地图](docs/engineering/RUNTIME_STATE_AND_ENV.md) · [跨进程协议全景图](docs/engineering/PROTOCOLS_MAP.md) · [前端设计语言规范](docs/engineering/DESIGN_SYSTEM.md) · [CLI 命令参考](docs/CLI_REFERENCE.md) · [配置项全量参考](docs/CONFIG_REFERENCE.md) · [Provider 与模型槽位](docs/PROVIDER.md) · [Hooks 与 MCP 集成](docs/HOOKS_AND_MCP.md) |
| **多智能体、记忆与扩展** | [Swarm 与统一任务树](docs/SWARM_AND_TODOS.md) · [Companion 持久队友](docs/COMPANION.md) · [纯 Node 四层记忆](docs/MEMORY.md) · [扩展兼容性矩阵](docs/EXTENSION_COMPATIBILITY.md) · [扩展开发指南](docs/EXTENSION_DEV_GUIDE.md) · [扩展契约与打包](docs/EXTENSION_PACKAGING.md) |
| **安全隔离、Hub 与发版** | [5 层沙箱与 AppContainer](docs/SANDBOX.md) · [治理与策略说明](docs/POLICY.md) · [自托管 Hub Daemon](docs/SELF_HOSTED_HUB.md) · [发布工程与签名更新](docs/RELEASE_ENGINEERING.md) · [Windows 回归矩阵](docs/WINDOWS_REGRESSION_MATRIX.md) · [安全漏洞报告](SECURITY.md) · [更新日志](CHANGELOG.md) |
| **社区与历史归档** | [贡献指南](CONTRIBUTING.md) · [支持与帮助](SUPPORT.md) · [行为准则](CODE_OF_CONDUCT.md) · [历史文档归档索引](docs/history/README.md) · [English](README.md) |

---

<div align="center">
  <sub>基于 <a href="LICENSE">MIT License</a> 开源发布 · 为可验证、可治理的工程级 AI 运行时而生。</sub>
</div>
