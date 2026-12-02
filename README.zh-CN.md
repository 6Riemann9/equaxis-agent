<div align="center">

<img src="assets/equaxis-pink-terminal-logo.svg" alt="Equaxis" width="420" />

# EQUAXIS · 衡枢

**被治理的 Agent 运行时 · The governed agent runtime**

</div>

> 🇨🇳 **衡枢 Equaxis** — 不重写 Pi:通过 Extension API 在 Pi 内核之上,加确定性护栏、受治理的记忆、代码知识图谱与诚实的评估闭环。
>
> 🇬🇧 **Equaxis** — doesn't rewrite [Pi](https://pi.dev/). It rides on `@earendil-works/pi-coding-agent` via the extension API, adding deterministic guardrails, governed memory, a code knowledge graph, and an honest evaluation loop.

![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)
![Python](https://img.shields.io/badge/python-%3E%3D3.10-3776AB?logo=python&logoColor=white)
![Pi](https://img.shields.io/badge/pi-1.3.0-111111)
![CI](https://img.shields.io/github/actions/workflow/status/6Riemann9/equaxis-agent/verify.yml?branch=main&label=CI)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

```text
┌──────────────────────────────────────────────────────────────┐
│                       Pi Kernel 1.3.0                        │
│               models · sessions · TUI · tools                │
└──────────────────────────────┬───────────────────────────────┘
                               │  extension events
┌──────────────────────────────▼───────────────────────────────┐
│     Equaxis Harness (profiles: raw / minimal / std / full)   │
│      policy · approval · trace · unified tool contract       │
└───┬────────┬──────────┬──────────┬────────┬────────┬─────────┘
    ▼        ▼          ▼          ▼        ▼        ▼
 Memory  Companion  CodeGraph  Subagents   Eval   Pi-Web
 SQLite  teammates   symbols     DAG     holdout  Memory Atlas
  + KG   (M0–M20+)   / calls   no-replay  gates   + KG + audit
```

## 能力矩阵

| 领域 | 能力说明 |
|---|---|
| 🛡️ **治理** | 确定性风险分级（`low`/`medium`/`high`/`blocked`）、敏感路径保护、人工审批、L1 审计轨迹、成本熔断 |
| 🧩 **架构减负 Profile** | 4 级运行模式（`raw`、`minimal`、`standard`、`full`）、可选扩展惰性初始化、统一 `ToolDescriptor`/`ToolInvocation`/`ToolOutcome` 工具契约 |
| 🤝 **Companion 队友 (M0–M20+)** | 持久 AI 队友（独立 `workspaces/<name>` 与私有 `HOME`）、`DELEGATE`/`MESSAGE`/`HIRE` 协作协议、`directory`/`bwrap`/`container`/`microvm` 执行后端、diff/patch/revert、分级凭据、预算控制、SSE 实时流与零构建 Web 应用 |
| 🧠 **记忆与知识图谱** | 纯 Node 原生后端（`node:sqlite` + ONNX embeddings）与可选 Python/Chroma 桥；`wing`/`room`/`hall` 规范、Dream 整合、Pi-Web 实体全库钻取、最短路径追踪与审计回滚 |
| 🗺️ **CodeGraph** | TS 编译器构建符号/导入/调用索引——调用者、影响面、死代码、编辑覆盖 |
| 🤖 **子代理** | DAG 调度、按模型并发分桶、机器可检查证据、no-replay 重试策略 |
| 🎯 **评估** | holdout 双集接受门、能力×版本交叉矩阵、基于离线 Trace 的决策溯源 |
| 📚 **技能** | SKILL.md 生命周期、负空间路由、受验 GitHub 远程安装、可回滚 refine 账本 |
| 🎯 **长任务** | 持久目标状态、token 配额、门控、租约、交接、定时自动唤醒 |
| 📡 **可观测** | JSONL trace、provider 前缀缓存稳定性、pi-web 实时仪表盘 |

## 快速开始

```powershell
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent
npm run setup          # 工具链检查 + 安装 + doctor
$env:OPENAI_API_KEY = "<your-key>"
npm run equaxis -- --approve   # 仅首次
```

`npm run verify:full` = TypeScript 检查 + Node 测试 + 协议 + 记忆 + 评估套件（CI 在 `ubuntu-latest` 与 `windows-latest` 双平台同步校验 `pi-web` 类型检查/单测及 `scripts/equaxis.mjs` `100755` 可执行权限位）。

## 运行 Profile

在 `.pi/equaxis.json` 的 `runtime.profile` 配置（`src/runtime-profiles.mjs`）：

| Profile | 加载范围 | 适用场景 |
|---|---|---|
| `raw` | 不加载 Equaxis 扩展（`pi:raw`） | Pi 原生基线对照与故障隔离 |
| `minimal` | 仅核心治理层（`reliability`、`provider`、`harness-panel`、`dashboard-command`） | 日常编码，零 Python/网络启动副作用 |
| `standard` | `minimal` + 本地进程内工程工具（`protocol-tools`、`ast-tools`、`tool-catalog`、`tool-scheduler`） | 默认配置，可选扩展按需惰性初始化 |
| `full` | 加载清单内全部显式启用的扩展（`memory`、`skills`、`subagent-engine`、`companion`、`web-crawler`、`code-graph`、`doc-wiki`、`goal-state`、`refine` 等） | 完整协作编排、记忆、图谱与评测任务 |

## 指挥台

| 命令 / 工具 | 作用 |
|---|---|
| `/equaxis` · `/equaxis-mode enforce\|audit\|off` | 治理状态、切换策略模式 |
| `/companion` · `npm run companion` | 管理持久队友、派发任务、查看 diff/patch/revert、协作拓扑、预算、审批、凭据与 `serve` |
| `/memory` · `recall` · `memory_graph_search` | 记忆状态、语义召回、图谱检索 |
| `/equaxis-code-graph` · `code_graph_query` | 代码索引状态、调用者/影响面/死代码查询 |
| `/equaxis-goal status\|wake\|schedule` | 持久目标、配额探针、定时自动唤醒 |
| `/equaxis-wiki search\|graph\|ingest` | 文档索引、wikilink 图谱、重建 |
| `/equaxis-refine list\|record\|rollback` | 自改进账本，可撤销 |
| `/skills` · `skill_install` | 本地 + 受验 GitHub 远程技能 |
| `/equaxis-checkpoint restore <id>` | 回滚工具写入 |

## 安全

- **模型提议、确定性策略裁决**：高风险调用被阻断或转人工审批（`enforce` 模式下无交互 UI 默认拒绝）。
- **命令注入与路径边界防护**：只读 shell 白名单拦截 `$()`/反引号命令替换、`&`/`&&`/`||`/`;`/`|` 链式拼接与文件重定向；`policy.mjs` 拦截 PowerShell `-EncodedCommand`/`iex`/`Start-Process`、CMD 链式写入，并对 Windows 反斜杠、大小写、`.`/`..` 穿越、NTFS ADS 流与盘符相对路径做规范化防护。
- **网络与供应链护栏**：`web-crawler.mjs` 封堵内网/保留段、IPv4-mapped IPv6（`::ffff:*`）、八进制/十六进制/单整数 IPv4 及云元数据地址（`169.254.169.254`、`fd00:ec2::254`、`100.100.100.200`、`metadata.google.internal`），并在重定向每一跳强制复检 DNS（禁用绕过缓存）；`skill-install.mjs` 拒绝 `-` 开头参数注入、`..`/反斜杠/`%2e%2e` 与控制字符，强制 `https://raw.githubusercontent.com` 并禁用重定向、校验目录不越界出 `skillsDir`。
- **进程清理与凭据隔离**：`process-cleanup.mjs` 校验 PID/信号边界与超时兜底（Windows `taskkill /T /F` / POSIX `-pid` 进程组）；凭据永不进记忆或 Trace，write/edit 正文不进 Trace 流。
- **信任边界声明**：Equaxis 是围绕 Pi 的应用层工程 harness，**不是** OS 级硬沙箱（需要 OS 级隔离时请启用 Companion 的 `bwrap` 或 `container` 后端）。详见 [安全审计报告](docs/SECURITY_AUDIT_REPORT.md)。

## 文档

[架构](docs/ARCHITECTURE.md) · [架构减负规范](docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md) · [Companion](docs/COMPANION.md) · [策略](docs/POLICY.md) · [记忆](docs/MEMORY.md) · [安全审计报告](docs/SECURITY_AUDIT_REPORT.md) · [评估](docs/EVALUATION_ARCHITECTURE.md) · [扩展互通](docs/EXTENSION_PACKAGING.md) · [优化建议](docs/EQUAXIS_OPTIMIZATION_PLAN.md) · [English](README.md)

## 许可证

MIT
