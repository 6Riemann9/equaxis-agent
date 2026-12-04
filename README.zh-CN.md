<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/equaxis-logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/equaxis-logo-light.svg" />
  <img src="assets/equaxis-logo-light.svg" alt="Equaxis" width="360" />
</picture>

# EQUAXIS · 衡枢

**被治理的 Agent 运行时 · The governed agent runtime**

> 🇨🇳 **衡枢 Equaxis** — 不重写 Pi：通过 Extension API、四包微内核与 Electron Desktop，在 Pi 内核之上提供确定性安全治理、5 层沙箱隔离、纯 Node 文件式记忆与统一可观测性。
>
> 🇬🇧 **Equaxis** — doesn't rewrite [Pi](https://pi.dev/). It layers a 4-package microkernel (`#protocol`, `#sandbox`, `#memory`, `#observability`), Electron Desktop, and a Rust native engine (`equaxis-native`) onto `@earendil-works/pi-coding-agent` via the Extension API.

![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)
![Pi](https://img.shields.io/badge/pi-1.3.0-111111)
![Rust](https://img.shields.io/badge/rust-equaxis--native-orange)
![CI](https://img.shields.io/github/actions/workflow/status/6Riemann9/equaxis-agent/verify.yml?branch=main&label=CI)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

```text
┌─────────────────────────────────────────────────────────────────────────┐
│             Pi Kernel 1.3.0 (CLI / RPC)   +   Equaxis Desktop           │
│         models · sessions · TUI · tools · Electron + Rust native        │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │  extension events / RPC
┌────────────────────────────────────▼────────────────────────────────────┐
│        Equaxis Orchestration (`src/` + `.pi/extensions/`, 4 profiles)   │
│     policy · approval-flow · loop/budget guards · lazy-lifecycle        │
└───┬──────────────────┬──────────────────┬──────────────────┬────────────┘
    ▼                  ▼                  ▼                  ▼
#protocol          #sandbox           #memory         #observability
纯数据契约        5 层隔离沙箱       4 层 Markdown     TelemetryHub + OTLP
permission        出网过滤代理       memory_20250818    redactWithStats
secrets/paths     Rust Win32/POSIX   Dreaming + Wiki    Doctor + Prefix
```

## 能力矩阵

| 领域 | 能力说明 |
|---|---|
| 🛡️ **治理与策略** | 确定性风险分级（`low`/`medium`/`high`/`blocked`）、`protectPaths`、6 档权限模式（`default`/`acceptEdits`/`plan`/`auto`/`dontAsk`/`bypass`）、人工审批流、Checkpoint 回滚与成本熔断 |
| 📦 **四包微内核** | 严格无环单向依赖边界（`#protocol` 零内部依赖；`#sandbox`/`#memory`/`#observability` 仅单向依赖 `#protocol/*`，由 `scripts/check-arch-deps.mjs` AST 门禁护航） |
| 🧱 **5 层沙箱与原生引擎** | 支持 `host`、`worktree`、`os-sandbox`（Linux `bwrap` / macOS `seatbelt` / Windows `crates/equaxis-native` Restricted Token）、`container` 与 `ssh`，配合 DNS Pinning 出网过滤代理 |
| 🖥️ **Equaxis Desktop** | Electron + React 桌面客户端（`desktop/`）+ Rust 原生加速核心（`crates/equaxis-native`），提供 Chat/Cowork/Code 工作台、Diff 评审、ConPTY 终端与审批操作 |
| 🧩 **运行 Profile** | 4 级运行档位（`raw`、`minimal`、`standard`、`full`）与按需惰性初始化（`src/lazy-lifecycle.mjs`） |
| 🤝 **Companion 队友 (M0–M20+)** | 持久 AI 队友（独立 `workspaces/<name>` 与私有 `HOME`）、`DELEGATE`/`MESSAGE`/`HIRE` 协作、`directory`/`bwrap`/`container`/`ssh` 后端、diff/patch/revert、审批、预算、SSE 流与 PWA |
| 🧠 **纯 Node 文件记忆** | 零 Python 依赖的四层 Markdown 记忆栈（`MEMORY.md`、`notes/`、`wiki/`、`transcripts/`）、`memory_20250818` 六命令、双语检索、Wiki 实体图谱与离线 Dream 整合 |
| 🗺️ **CodeGraph & DocWiki** | 基于 TypeScript 编译器的符号/导入/调用索引 + 确定性 Markdown 文档切片与 WikiLink 图谱 |
| 🤖 **子代理调度** | 隔离进程 DAG 调度、按模型并发分桶、可校验交付证据与 no-replay 重试 |
| 📚 **技能与长任务** | 带候选审校与版本回滚的 `SKILL.md` 生命周期、受验 GitHub 远程安装、持久 `goal-state` 配额与自动唤醒 |
| 📡 **可观测性** | `TelemetryHub` 项目全局 JSONL 事件流（按大小自动轮转）、`redactWithStats` 脱敏审计、GenAI OTLP/HTTP 导出与 KV Prefix 稳定性监测 |

## 快速开始

```powershell
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent
npm run setup          # Node 工具链检查 + 依赖安装 + 配置校验 + Doctor
$env:OPENAI_API_KEY = "<your-key>"
npm run equaxis -- --approve   # 仅首次
```

**构建并启动桌面端（含 Rust 原生核心）**：

```powershell
npm run desktop:build  # 编译 crates/equaxis-native (release) 并构建 Electron/Vite 产物
npm run desktop        # 启动 Equaxis Desktop
```

**常用校验命令**：

```powershell
npm run check          # TypeScript 双配置校验 + 架构依赖 AST 门禁
npm test               # Node.js 单元测试与集成测试
npm run desktop:test   # Rust cargo test + Desktop typecheck + Desktop 单测
```

## 运行 Profile

在 `.pi/equaxis.json` 的 `runtime.profile` 配置（`src/runtime-profiles.mjs`）：

| Profile | 加载范围 | 适用场景 |
|---|---|---|
| `raw` | 不加载 Equaxis 扩展（`pi:raw`） | Pi 原生基线对照与故障隔离 |
| `minimal` | 仅核心治理层（`provider`、`reliability`、`harness-panel`、`dashboard-command`） | 日常编码，最低启动开销 |
| `standard` | `minimal` + 本地进程内工程工具（`protocol-tools`、`ast-tools`、`tool-catalog`、`tool-scheduler`） | 默认配置，可选扩展按需惰性初始化 |
| `full` | 加载清单内全部启用扩展（`sandbox`、`skills`、`memory`、`subagent-engine`、`companion`、`web-crawler`、`code-graph`、`doc-wiki`、`goal-state`、`refine`、`desktop-command`、`prefix-stability`、`intent-gate`、`settings-panel`） | 完整协作编排、记忆、沙箱、图谱与桌面协同 |

## 指挥台

| 命令 / 工具 | 作用 |
|---|---|
| `/equaxis` · `/equaxis-mode enforce\|audit\|off` | 查看治理状态、切换策略模式 |
| `/desktop` · `npm run desktop` | 查看桌面端与 Rust 原生核心状态，或拉起桌面应用 |
| `/sandbox` · `bash` / `powershell` | 查看沙箱层级与网络策略，在隔离边界中执行命令 |
| `/companion` · `npm run companion` | 管理持久队友、派发任务、查看 diff/patch/revert、审批与凭据 |
| `/memory` · `/memory-search` · `/memory-dream` · `memory` | 文件式记忆状态、检索、Dream 整理与 `memory_20250818` 维护 |
| `/equaxis-code-graph` · `code_graph_query` | 代码索引状态、调用者/影响面/死代码查询 |
| `/equaxis-goal status\|wake\|schedule` | 持久目标、配额探针、定时自动唤醒 |
| `/equaxis-wiki search\|graph\|ingest` | 文档索引、WikiLink 图谱与重建 |
| `/equaxis-refine list\|record\|rollback` | 自改进账本与回滚 |
| `/skills` · `skill_install` | 本地与受验 GitHub 远程技能 |
| `/equaxis-checkpoint restore <id>` | 回滚工具写入 |

## 安全

- **共享协议权威（`#protocol`）**：凭据检测/脱敏规则（`secrets.mjs`）、阻断悬空符号链接与 Windows ADS/保留设备名的路径牢笼（`path-safety.mjs`）、6 档桌面权限决策（`permission.mjs`）统一沉淀在 `#protocol`。
- **命令注入与路径护栏**：只读 shell 白名单拦截命令替换、非法链式拼接与敏感路径重定向；`policy.mjs` 与 `#sandbox` 防护 PowerShell/CMD 绕过、路径穿越、NTFS ADS 流、尾部点/空格及盘符相对路径。
- **5 层沙箱与出网代理**：`network-proxy.mjs` 实施域名白名单、IPv4/IPv6 SSRF 封堵与 DNS Pinning，平台后端支持 `bwrap` / `seatbelt` / Windows Restricted Token / `container` 隔离。
- **进程回收与凭据隔离**：`process-tree.mjs` 收敛 PID 树清理（Windows `taskkill /T /F` / POSIX `-pid` 进程组）；凭据与写工具正文不直落记忆转录与遥测事件流。

## 文档

[架构](docs/ARCHITECTURE.md) · [统一运行时](docs/UNIFIED_RUNTIME.md) · [文件架构](docs/FILE_ARCHITECTURE.md) · [沙箱](docs/SANDBOX.md) · [Companion](docs/COMPANION.md) · [策略](docs/POLICY.md) · [记忆](docs/MEMORY.md) · [架构减负规范](docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md) · [扩展互通](docs/EXTENSION_PACKAGING.md) · [Provider 配置](docs/PROVIDER.md) · [English](README.md)

## 许可证

MIT
