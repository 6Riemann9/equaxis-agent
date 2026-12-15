# Equaxis 系统架构

**版本对齐**：Equaxis `1.5.0` · Pi 内核 `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai` / `@earendil-works/pi-tui` `1.8.0` · Node.js `>= 22.19.0` · 桌面端 `@equaxis/desktop`（Electron `^45.6.1` + React `^19.1.0`）· 原生底座 `equaxis-native` `1.5.0`（Rust 2021）

Equaxis 是一个以纯 Node.js 微内核为核心、由 Rust 原生辅助进程与 Electron 桌面端协同支撑的本地自主编码智能体运行时。本文档描述当前仓库拓扑、微内核分层边界、v1.5.0 统一运行时、M14 会话性能引擎及双前端交付架构。

---

## 1. 设计目标与工程边界

Equaxis 围绕“控制面可靠、工具契约单一、跨端行为一致、沙箱与策略纵深隔离”构建：

- **上游内核解耦**：以 `@earendil-works/pi-coding-agent` `1.8.0`（及配套 `pi-ai` / `pi-tui` `1.8.0`）作为核心模型对话与工具循环内核，通过公开 CLI 启动器、Extension API 与 `.pi/extensions/contracts.json` 契约集成，不修改或分叉上游源码。
- **四包微内核分层**：核心能力沉淀为 `packages/protocol/`、`packages/sandbox/`、`packages/memory/`、`packages/observability/` 四个纯 ESM 包，通过 [package.json](../package.json) 中的 `imports` 子路径（`#protocol`、`#sandbox`、`#memory`、`#observability`）向外暴露，并由静态架构门禁 [check-arch-deps.mjs](../scripts/check-arch-deps.mjs) 强制执行单向依赖约束。
- **单一权威工具管道**：全部工具调用统一经由 [tool-contract.mjs](../src/tool-contract.mjs) 暴露的 5 阶段单通管道校验与执行，避免工具侧出现旁路状态或重复执行。
- **渐进降级与可审计性**：基础扩展故障按 `contracts.json` 中的 `failureMode` 语义显式降级或阻断；沙箱、权限、策略、记忆与成本制动均在运行时留下结构化轨迹。

---

## 2. 仓库目录拓扑与包依赖矩阵

当前仓库按职责划分为以下核心目录（注：仓库不存在独立的 `bin/` 目录，CLI 可执行入口直接由 [package.json](../package.json) 的 `bin.equaxis` 字段指向 [scripts/equaxis.mjs](../scripts/equaxis.mjs)）：

```text
equaxis-agent/
├── package.json                  # 根包清单（v1.5.0）、#protocol/#sandbox/#memory/#observability 子路径映射、bin 入口
├── scripts/                      # 启动器（equaxis.mjs）、向导（setup.mjs）与静态检查脚本（check-arch-deps.mjs 等）
├── src/                          # 运行时编排层：runtime-profiles、tool-contract、policy、harness、checkpoint-manager、tui 辅助
│   ├── config/                   # 分层配置加载与 defaults.mjs
│   └── harness/                  # 审批流、预算熔断、循环检测、权限 CLI 与会话状态
├── packages/                     # 四包微内核（零循环依赖、纯 Node.js ESM）
│   ├── protocol/                 # 零内部包依赖：permission、sandbox-spec、memory-port、telemetry、secrets、path-safety 等
│   ├── sandbox/                  # 5 层执行隔离、OS 后端、网络代理过滤、workspace-guard、Shadow Git、SSH 与探针
│   ├── memory/                   # 4 层文件记忆存储、BM25 检索、Dreaming 巩固、Secret 脱敏与路径越狱防护
│   └── observability/            # 结构化遥测与诊断追踪（基于 effect ^3.22.6 等）
├── crates/equaxis-native/        # Rust 原生 helper（v1.5.0）：NDJSON-RPC 守护进程、PTY、AppContainer/NTFS ACL、path_guard、Shadow Git 引擎
├── desktop/                      # @equaxis/desktop（v1.5.0）：Electron ^45.6.1 主进程 + React ^19.1.0 + Zustand ^5.0.0 渲染层
├── relay/                        # Cloudflare Worker + Durable Objects 远控中继（PA v2 配对、WSS、WebRTC 信令）
├── mobile/                       # Equaxis Mobile（Flutter Android 客户端，与桌面三主题/双圆角/PA v2 同源）
├── .pi/                          # 运行时配置与扩展注册表：equaxis.json、equaxis.schema.json、extensions/contracts.json
│   └── extensions/               # Pi 1.8.0 扩展入口（30 个顶层 .ts 扩展 + vendor/my-pi-setup/ 扩展）
├── tests/                        # Node 内置 test runner 单元测试、协议回归、沙箱探针与回归矩阵测试
├── AGENTS.md / GLOSSARY.md       # 编码 Agent 自动指引与全仓库唯一权威领域术语表
└── docs/                         # 架构、治理、沙箱、记忆、踩坑红线、设计语言、联动清单、协议全景与 ADR 决策记录
```

### 静态依赖隔离规则（`check-arch-deps.mjs`）

[check-arch-deps.mjs](../scripts/check-arch-deps.mjs) 作为 `npm run check` 的核心门禁，通过 AST 扫描强制执行以下拓扑约束：

| 模块层级 | 允许导入 | 禁止导入 |
| --- | --- | --- |
| `#protocol` (`packages/protocol/*`) | Node 内置模块及外部合规依赖 | 禁止导入任何 `#sandbox` / `#memory` / `#observability` / `src/` / `.pi/` |
| `#sandbox` / `#memory` / `#observability` | 仅可导入 `#protocol/*` 与自身包内模块 | 彼此之间零横向交叉导入；禁止跨包相对导入 |
| `scripts/`、`src/`、`.pi/extensions/` | 通过 `#protocol` / `#sandbox` / `#memory` / `#observability` 子路径导入 | 禁止直接以相对路径越界导入 `packages/<pkg>/*.mjs` |
| `desktop/src/` | Electron / React 生态、`#protocol` 等受控子路径，及通过 `paths.ts` 的 `importRepoModule` 桥接白名单模块 | 禁止对 `src/` 或 `.pi/` 进行任何静态 `import`/`require` 相对引用；`importRepoModule` 必须使用匹配 `DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST` 的静态字符串字面量 |

---

## 3. Equaxis v1.5.0 统一运行时架构

```text
+-----------------------------------------------------------------------------+
| 用户界面层：CLI + TUI 2.0 (equaxis-tui.ts)  |  Electron 45.6.1 + React 19    |
+-----------------------------------------------------------------------------+
                                      |
                                      v
+-----------------------------------------------------------------------------+
| 启动与 Profile 裁剪层：scripts/equaxis.mjs -> runtime-profiles.mjs           |
|   raw (0 扩展) | minimal (4 核心) | full (默认全部 37 项 + 专科工具懒加载)    |
+-----------------------------------------------------------------------------+
                                      |
                                      v
+-----------------------------------------------------------------------------+
| Pi 1.8.0 核心内核 (@earendil-works/pi-coding-agent / pi-ai / pi-tui)        |
|   + 扩展契约注册表 (.pi/extensions/contracts.json, manifestVersion=1)        |
|   + 运行时共享服务：config | diagnostics | trace | status                    |
+-----------------------------------------------------------------------------+
                                      |
          +---------------------------+---------------------------+
          v                           v                           v
+-------------------+     +-----------------------+     +---------------------+
| tool-contract.mjs |     | 治理与记忆层           |     | M14 会话与持久层     |
| 5 阶段单通执行管道 |     | policy / harness /    |     | SQLite FTS5 trigram |
| descriptor ->     |     | checkpoint-manager /  |     | Checkpoint rewind/  |
| invocation ->     |     | #memory (4 层记忆)    |     | fork + 范围分页缓存  |
| execute (single)  |     +-----------------------+     +---------------------+
| -> resultContract |                 |
| -> outcome        |                 v
+-------------------+     +-----------------------+     +---------------------+
                          | #sandbox 5 层沙箱隔离  | <-> | equaxis-native      |
                          | host/worktree/os/     |     | Rust NDJSON-RPC     |
                          | container/ssh + UDS   |     | (24 workers / 256Q) |
                          +-----------------------+     +---------------------+
```

### 3.1 Runtime Profiles 三档运行模式

通过 `EQUAXIS_PROFILE` 环境变量、`.equaxis/equaxis.json`（兼容 `.pi/equaxis.json`）中的 `profile` 字段或 `--profile` 参数，[runtime-profiles.mjs](../src/runtime-profiles.mjs) 中的 `RUNTIME_PROFILES` 与 `profileExtensionSelection` 决定本次会话激活的扩展子集：

| Profile | 定位 | 扩展装载策略（以 `.pi/extensions/contracts.json` 37 项契约为准） |
| --- | --- | --- |
| `raw` | 纯上游基准模式 | `extensionIds: []`——不加载任何 Equaxis 扩展，仅运行原生 Pi `1.8.0`（对应 `npm run pi:raw`，即 `pi --no-extensions`） |
| `minimal` | 极简安全验证环境 | 强制装载 `fatal` 核心（`provider`、`reliability`）+ `harness-panel`、`dashboard-command` |
| `full` | 默认全能力工作台（按需懒加载） | `extensionIds: null`——装载 `contracts.json` 中的全部 37 项扩展（专科工具统一 `defaultActive: false` + `tool_search` 按需激活；仍受 `extensions.enabled` / `extensions.disabled` 裁剪） |

### 3.2 分层配置与 Schema 校验

运行配置由 [defaults.mjs](../src/config/defaults.mjs) 提供基础默认树 `DEFAULT_EQUAXIS_CONFIG`，并通过项目级 `.equaxis/equaxis.json`（本仓自举配置见 [.pi/equaxis.json](../.pi/equaxis.json)，外部项目兼容回退 `.pi/equaxis.json`）与 JSON Schema [.pi/equaxis.schema.json](../.pi/equaxis.schema.json) 合并校验（支持全局目录、`EQUAXIS_CONFIG` 环境变量覆盖、项目配置及 CLI/环境变量即时覆写）。所有关键子系统共用 `contracts.json` 声明的 4 类基础运行时服务：`config`、`diagnostics`、`trace`、`status`。

### 3.3 单一权威 `tool-contract` 执行管道

[tool-contract.mjs](../src/tool-contract.mjs) 定义了版本号 `TOOL_CONTRACT_VERSION = 1` 与全局符号 `CONTRACT_PIPELINE_SYMBOL = Symbol.for("equaxis.toolContract.pipeline")`。所有受管工具通过 `wrapToolExecution` 纳入同一套 5 阶段单通管道：

1. **Descriptor 阶段（`validateToolDescriptor`）**：校验工具名称、参数 Schema、`risk`（闭集 `VALID_RISKS = ["low", "medium", "high", "blocked", "unknown"]`）及 `sideEffect`（闭集 `VALID_SIDE_EFFECTS = ["read", "write", "side-effect", "none", "unknown"]`）。
2. **Invocation 阶段（`validateToolInvocation`）**：校验调用输入参数结构、路径越界与策略前置条件。
3. **Execute 阶段（`singlePass: true`）**：严格保证每次工具调用在单次管道内仅触发一次底层执行，杜绝重复副作用或重放篡改。
4. **ResultContract 阶段（可选 `evaluateResultContract`）**：对输出载荷执行结构、截断与异常可见性校验。
5. **Outcome 阶段（`createToolOutcome`）**：归并成功/失败/拒绝原因并输出统一诊断包，供 Harness、观测层及回归测试 [protocol-regression.mjs](../src/protocol-regression.mjs) 消费。

### 3.4 扩展契约与失败语义

[.pi/extensions/contracts.json](../.pi/extensions/contracts.json)（`schemaVersion: 1`，`manifestVersion: 1`，兼容范围 `piRange: ">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0"`）记录了全部 37 个内置与第三方封装扩展的 `failureMode`、`services`、`requires`、`provides` 及 `promptImpact`：

- **`fatal` 语义（2 项）**：`provider`（`provider.ts`）与 `reliability`（`reliability-harness.ts`）为核心治理基石；若加载失败或核心依赖缺失，启动器必须显式报错并阻断非安全运行。
- **`degrade` 语义（35 项）**：包括 28 项第一方能力扩展与 7 项 `vendor/my-pi-setup/extensions/*` 封装扩展；单点失败或被 Profile 裁剪时，由 [extension-compat.mjs](../src/extension-compat.mjs)（`validateExtensionManifest`、`checkExtensionContracts`、`inspectLoadedExtensions`）记录诊断状态并优雅降级，不影响主会话循环。

---

## 4. M14 会话与性能引擎

v1.5.0 针对万行级长会话、高频工具输出和复杂回滚场景重构了持久化、检索与虚拟化渲染链路：

### 4.1 SQLite FTS5 `trigram` 会话全文检索

桌面端主进程通过 [session-index.ts](../desktop/src/main/session-index.ts)、[session-index-fts.ts](../desktop/src/main/session-index-fts.ts) 与 [session-index-service.ts](../desktop/src/main/session-index-service.ts) 维护本地会话索引库（默认位于 `~/.equaxis/session-index.sqlite`，若运行环境不满足则降级至 `.json` 回退存储）：

- **零外部编译依赖**：通过动态 `createRequire("node:sqlite")`（`loadNodeSqliteModule()`）加载 Node.js 内置 SQLite 模块。
- **Trigram 混合检索**：采用 SQLite FTS5 `trigram` 分词器配合自动同步触发器，并在单条搜索文本上界 `MAX_SEARCH_TEXT_LENGTH = 65_536`（64 KB）内截取全文内容；`buildFtsTrigramQuery` 自动对 `>= 3` 字符查询走 FTS5 MATCH + BM25 加权摘要，对 `< 3` 字符短查询降级为 `LIKE` 精确子串匹配，原生支持中文与代码标识符。
- **后台线程与增量监听**：单例 `SessionIndexStore` 将解析与建库卸载至 Node `worker_threads`（`session-index-worker.mjs`），并对会话目录挂载 `500ms` 防抖 `fs.watch` 增量同步，避免阻塞 Electron 主进程事件循环。

### 4.2 持久化 Checkpoint 回滚与会话分叉

- **双引擎回合快照**：[checkpoint-manager.mjs](../src/checkpoint-manager.mjs) 提供 `createTurnCheckpoint`、`listTurnCheckpoints`、`diffTurnCheckpoint`、`restoreTurnCheckpoint`，优先基于 Shadow Git 隔离仓库追踪工作区变更（每 `SHADOW_GC_INTERVAL = 50` 触发一次清理），并在非 Git 或受限环境中无缝回退至 `workspace-guard` 快照存储；Rust 侧 [checkpoint_engine/mod.rs](../crates/equaxis-native/src/checkpoint_engine/mod.rs) 为大模型仓提供单文件 `50 MiB` 上限与 `1 MiB` / `8 MiB` diff 截断保护。
- **会话回溯（Rewind）与分叉（Fork）**：桌面端 `session-rewind-fork.ts` 中的 `sessionRewindOperation` 在回滚前先安全终止活跃运行态，生成 `.bak` 备份，按目标消息节点截断记录并修复 `parentId` 链完整性，最后以原子写入提交并触发索引重算；`sessionForkOperation` 则从任意历史消息分叉出独立新会话树。

### 4.3 长会话窗口分页与滚动锚点

- **主进程按需范围读取**：`sessionsReadRangeOperation` 内建 4 条目 LRU 缓存，支持 `limit`（`1..400`）及 `beforeIndex` / `offset` 游标分页，并返回 `hasMoreBefore` / `hasMoreAfter` 边界标记，避免一次性反序列化数十 MB 会话 JSONL。
- **渲染层驻留控制与防跳动锚点**：[session-retention.ts](../desktop/src/renderer/store/session-retention.ts) 规定默认窗口策略（`DEFAULT_MAX_CACHED_SESSIONS = 12`、`DEFAULT_MAX_MESSAGES_PER_SESSION = 400`、`DEFAULT_MAX_TOOL_CARDS_PER_SESSION = 200`、`DEFAULT_OLDER_MESSAGES_PAGE_SIZE = 100`），通过 `mergeOlderMessagesWindow` 向前拼接历史消息；[ChatThreadPane.tsx](../desktop/src/renderer/components/ChatThreadPane.tsx) 结合 `@tanstack/react-virtual`、`pendingAnchorRef` 与 `useLayoutEffect`，并在 `scrollTop <= 32` 时联动 [LoadOlderMessagesBanner.tsx](../desktop/src/renderer/components/chat/LoadOlderMessagesBanner.tsx) 的 `computeAnchoredScrollTop` 精确锁定视口偏移，确保向顶部加载历史消息时画面零跳动。

---

## 5. 双前端交互与原生辅助底座

### 5.1 CLI 与 TUI 2.0 渲染层

- CLI 入口 [scripts/equaxis.mjs](../scripts/equaxis.mjs) 解析 Profile、子命令、模型供应商与桌面联动参数，并注入受控系统提示词顺序以最大化 KV Prefix 缓存命中。
- TUI 2.0 由 [.pi/extensions/equaxis-tui.ts](../.pi/extensions/equaxis-tui.ts) 与 [equaxis-tui-plugins.mjs](../src/tui/equaxis-tui-plugins.mjs) 实现，在共享 Pi `1.8.0` 终端能力之上提供可插拔主题/插件渲染、状态栏遥测与斜杠命令面板；当检测到外部 TUI Shell 冲突时自动让渡接管权。

### 5.2 桌面端（`@equaxis/desktop` v1.5.0）

- 清单见 [desktop/package.json](../desktop/package.json)：基于 Electron `^45.6.1`、React `^19.1.0`、Zustand `^5.0.0`、TanStack Virtual `^3.13.0` 与 xterm.js `^5.5.0`。
- 打包启用 `asar: true`，并将编译后的 `native`（`equaxis-native`）与 `runtime` 资源置于 `extraResources`，面向 Windows / macOS / Linux 生成可独立分发的安装包。

### 5.3 原生辅助进程（`equaxis-native` v1.5.0）

- 清单见 [crates/equaxis-native/Cargo.toml](../crates/equaxis-native/Cargo.toml)，主循环在 [crates/equaxis-native/src/main.rs](../crates/equaxis-native/src/main.rs) 中实现。
- Node 主进程通过标准输入/输出（`stdio`）以逐行 NDJSON-RPC 协议与 Rust 子进程通信；原生服务内置有界线程池与背压队列（`MAX_RPC_WORKERS = 24`、`MAX_RPC_QUEUE = 256`），同时为延迟敏感方法（`health.ping`、`pty.write`、`pty.resize`、`sandbox.kill`）提供独立快路径通道，并承担高速 PTY 终端、路径越狱防御（[path_guard.rs](../crates/equaxis-native/src/path_guard.rs)）、Windows AppContainer 沙箱探针与 Shadow Git 快照计算。

---

## 6. 文档总览与交叉索引

- 架构与核心子系统：
  - [SANDBOX.md](SANDBOX.md) — 5 层沙箱纵深防御、各 OS 隔离后端矩阵与网络过滤代理
  - [POLICY.md](POLICY.md) — 策略评估、风险分级、权限模式、AST 守卫、成本熔断与审批门禁
  - [MEMORY.md](MEMORY.md) — 纯 Node.js 4 层文件记忆系统与 M14 SQLite FTS5 会话检索
  - [EXTENSION_PACKAGING.md](EXTENSION_PACKAGING.md) — 扩展契约注册表、双向兼容、Profile 路由与打包规范
- 运营、协议与平台矩阵：
  - [PROVIDER.md](PROVIDER.md) — 模型供应商接入与故障排查
  - [COMPANION.md](COMPANION.md) — 桌面与协同伴侣端架构协议
  - [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md) — 私有化 Hub 部署与远程同步
  - [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md) — 质量门禁、版本发布与签名流程
  - [WINDOWS_REGRESSION_MATRIX.md](WINDOWS_REGRESSION_MATRIX.md) — Windows 专项路径、Shell 与沙箱回归矩阵
- 仓库入口与治理文档：
  - [文档总索引](README.md) · [AGENTS.md](../AGENTS.md) · [GLOSSARY.md](../GLOSSARY.md) · [DEV_PITFALLS.md](engineering/DEV_PITFALLS.md) · [DESIGN_SYSTEM.md](engineering/DESIGN_SYSTEM.md) · [CHANGE_PLAYBOOK.md](engineering/CHANGE_PLAYBOOK.md) · [RUNTIME_STATE_AND_ENV.md](engineering/RUNTIME_STATE_AND_ENV.md) · [PROTOCOLS_MAP.md](engineering/PROTOCOLS_MAP.md) · [ADR 索引](adr/0001-upstream-pi-without-fork.md) · [README.md](../README.md) · [README.zh-CN.md](../README.zh-CN.md) · [CHANGELOG.md](../CHANGELOG.md) · [CONTRIBUTING.md](../CONTRIBUTING.md) · [SECURITY.md](../SECURITY.md) · [SUPPORT.md](../SUPPORT.md)
