# Equaxis 扩展契约、兼容规范与打包指南

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0` · 契约清单 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json)（`schemaVersion: 1`，`manifestVersion: 1`）

本文档整合 Equaxis 扩展体系的兼容性规范、契约注册机制、Runtime Profile 归属矩阵、KV Prefix 注入顺序及纯 Node.js 打包分发边界，适用于编写、审计或升级 `.pi/extensions/` 下的全部扩展模块。

---

## 1. 扩展契约注册表与失败语义（`contracts.json`）

Equaxis 通过 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json) 集中登记并校验全部 **35** 个内置及封装扩展（`piRange: ">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0"`）。每项契约均明确声明 `id`、`entry`、`failureMode`、`services`（可选接入 `config`、`diagnostics`、`trace`、`status` 四项统一运行时服务）、`requires`、`provides` 与 `promptImpact`。

### 1.1 `fatal` 核心扩展（2 项）

除 `raw` 纯基准模式外，`fatal` 级扩展在所有运行配置下强制装载；若其中任一项加载失败或核心依赖缺失，启动器必须显式报错并阻断非安全运行：

| 扩展 ID | 入口文件 | 核心职责 |
| --- | --- | --- |
| `provider` | `.pi/extensions/provider.ts` | 模型供应商认证解析、路由与连接器状态管理 |
| `reliability` | [.pi/extensions/reliability-harness.ts](../.pi/extensions/reliability-harness.ts) | 策略控制面、风险审批门禁、预算/成本制动与工具契约拦截 |

### 1.2 第一方 `degrade` 扩展（26 项，位于 `.pi/extensions/*.ts`）

单点初始化失败或被 Profile 裁剪时，由 [src/extension-compat.mjs](../src/extension-compat.mjs) 捕获并按 `degrade` 语义降级记录诊断状态，不影响主代理循环：

- **交互界面与控制面**：`harness-panel`（[.pi/extensions/harness-panel.ts](../.pi/extensions/harness-panel.ts)）、`dashboard-command`（`dashboard-command.ts`）、`desktop-command`（`desktop.ts`）、`settings-panel`（`settings-panel.ts`）、`equaxis-tui`（[.pi/extensions/equaxis-tui.ts](../.pi/extensions/equaxis-tui.ts)，TUI 2.0 渲染层，在检测到外部 TUI Shell 时自动让渡接管权）
- **安全隔离与工具调度**：`sandbox`（[.pi/extensions/sandbox.ts](../.pi/extensions/sandbox.ts)）、`tool-catalog`（`tool-catalog.ts`）、`tool-scheduler`（`tool-scheduler.ts`）、`protocol-tools`（`protocol-tools.ts`）
- **记忆、上下文与知识演化**：`memory`（`memory.ts`）、`skills`（`skills.ts`）、`context-hygiene`（[.pi/extensions/context-hygiene.ts](../.pi/extensions/context-hygiene.ts)）、`prefix-stability`（`prefix-stability.ts`）、`doc-wiki`（`doc-wiki.ts`）
- **代码智能、任务规划与多代理协同**：`code-intelligence`（[.pi/extensions/code-intelligence.ts](../.pi/extensions/code-intelligence.ts)）、`ast-tools`（`ast-tools.ts`）、`code-graph`（`code-graph.ts`）、`task-todos`（[.pi/extensions/task-todos.ts](../.pi/extensions/task-todos.ts)）、`intent-gate`（`intent-gate.ts`）、`goal-state`（`goal-state.ts`）、`refine`（`refine.ts`）、`subagent-engine`（`subagent-engine.ts`）、`swarm`（[.pi/extensions/swarm.ts](../.pi/extensions/swarm.ts)）、`companion`（`companion.ts`）
- **外部信息获取**：`web-crawler`（`web-crawler.ts`）、`browser`（`browser.ts`）

### 1.3 第三方封装 `degrade` 扩展（7 项，位于 `vendor/my-pi-setup/extensions/*`）

以下 7 项扩展经由契约清单统一纳管，统一遵循 `degrade` 降级语义与权限守卫边界：
`ask-user`、`copy-all`、`firecrawl-search`、`model-info`、`summaries`、`ui-customization`、`workflows`。

---

## 2. Runtime Profiles 归属与动态裁剪

[src/runtime-profiles.mjs](../src/runtime-profiles.mjs) 定义的 `RUNTIME_PROFILES` 与 `profileExtensionSelection` 控制不同运行档位的扩展装载集合，并与 [.pi/equaxis.json](../.pi/equaxis.json) 的 `extensions.enabled` / `extensions.disabled` 配置共同生效：

| Profile | 加载集合 | 说明 |
| --- | --- | --- |
| `raw` | `[]`（0 扩展） | 纯上游 Pi `1.8.0` 基线（等价于 `npm run pi:raw` -> `pi --no-extensions`），不加载任何扩展 |
| `minimal` | `fatal`（`provider`、`reliability`）+ `harness-panel`、`dashboard-command` | 最小受管治理面，适合隔离冒烟与 CI 基准校验 |
| `standard` | `fatal`（`provider`、`reliability`）+ `sandbox`、`equaxis-tui`、`settings-panel`、`tool-catalog`、`memory`、`skills`、`task-todos`、`code-intelligence`、`context-hygiene`、`swarm` | 默认生产模式，覆盖日常编码、沙箱、记忆、TUI 2.0、任务清单与 Swarm 协同 |
| `full` | 全部 35 项契约扩展（`extensionIds: null`） | 开启全量实验性与高级分析扩展（仍响应用户的 `extensions.disabled` 显式关闭，且非 `raw` 模式无法关闭 `fatal` 扩展） |

---

## 3. 双向 Pi 兼容规范与上下文注入顺序

### 3.1 双向互操作模型

- **向 Equaxis 接入标准 Pi 扩展**：遵循 `@earendil-works/pi-coding-agent` `1.8.0` Extension API 的扩展可直接接入加载链，并由 [src/extension-compat.mjs](../src/extension-compat.mjs)（`validateExtensionManifest`、`checkExtensionContracts`、`inspectLoadedExtensions`、`diffExtensionCapabilities`）校验元数据、声明依赖及潜在能力冲突。扩展暴露的工具均自动收敛至 [src/tool-contract.mjs](../src/tool-contract.mjs) 5 阶段单通管道与 [POLICY.md](POLICY.md) 策略评估。
- **向原生 Pi 暴露 Equaxis 扩展包**：根目录 [package.json](../package.json) 通过 `"pi": { "extensions": ["./.pi/extensions"] }` 向标准 Pi `1.8.0` 宿主声明扩展发现路径；当在非 Equaxis 宿主运行且缺乏专属底座服务时，`degrade` 扩展按契约安全降级运行。

### 3.2 KV Prefix 缓存友好的注入顺序

为避免每回合系统提示词频繁抖动导致模型 KV Prefix 缓存失效，提示词相关扩展严格按以下稳定序列向模型上下文注入内容：

1. `intent-gate` / `reliability`（意图门控与全局高优先安全约束）
2. `skills`（当前匹配触发的工作流技能指引）
3. `memory`（按相关性 JIT 召回的长期记忆片段）
4. `task-todos`（当前结构化任务与阶段目标清单）
5. `prefix-stability`（提示词尾部稳定性校验与锚点对齐）

---

## 4. 兼容性检查、升级 SOP 与打包红线

### 4.1 静态与回归门禁

- **全仓架构与版本门禁（`npm run check`）**：串联执行类型检查（`check-types.mjs`）、微内核依赖边界扫描（[check-arch-deps.mjs](../scripts/check-arch-deps.mjs)）、子进程派生卫生检查（`check-spawn-hygiene.mjs`）、锁文件强一致校验（`check-pi-versions.mjs --strict-lockfile`）、异常可见性与文件体积上限检查。
- **协议与扩展契约回归**：通过 [src/protocol-regression.mjs](../src/protocol-regression.mjs) 验证工具契约、策略评估与扩展能力矩阵在修改后无回归退化。

### 4.2 上游 Pi 升级标准操作流程（SOP）

当升级 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai` 与 `@earendil-works/pi-tui` 时，严格按以下步骤执行：

1. **版本区间核对**：确认目标 Pi 版本位于 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json) 的 `piRange` 区间内；若跨大/次版本升级，先同步评估并更新 `piRange` 与清单版本号。
2. **依赖与锁文件同步**：同时升级根 [package.json](../package.json) 中三个 `@earendil-works/pi-*` 包版本并刷新锁文件，确保 `check-pi-versions.mjs --strict-lockfile` 通过。
3. **契约与能力差分**：运行 `diffExtensionCapabilities` 与 `checkExtensionContracts`，重点检查 `provider`、`reliability`（`fatal`）及 `equaxis-tui`（TUI 2.0 渲染钩子）是否发生签名漂移。
4. **多 Profile 启动验证**：分别验证 `raw`、`minimal`、`standard`、`full` 四档 Profile 加载行为并执行完整 `npm run check` 与核心测试套件。

### 4.3 纯 Node.js 打包边界与严禁事项

- **分发包结构**：npm 根包由 [package.json](../package.json) 的 `files` 清单精确收敛交付范围（Pure Node.js ESM 代码、`.pi/` 配置与扩展、受控文档与脚本）；桌面应用通过 [desktop/package.json](../desktop/package.json) 使用 `electron-builder` 开启 `asar: true`，并将编译产物 `native` 与 `runtime` 通过 `extraResources` 打包进平台安装器。
- **架构禁令（硬性红线）**：
  - **严禁引入 Python 运行时或第三方语言桥接服务**：所有扩展（含 `memory`、`code-intelligence`、`ast-tools`、`swarm`）必须维持 100% 纯 Node.js ESM 或通过既定 Rust `equaxis-native` 原生通道实现，不得附带 Python 解释器依赖、外部守护进程脚本或跨语言临时胶水服务。
  - **严禁架构越权导入**：`.pi/extensions/` 仅可通过 `#protocol`、`#sandbox`、`#memory`、`#observability` 子路径和受管运行时服务接口调用微内核能力，禁止跨层级相对引用内部私有文件，亦禁止桌面端静态引入 `.pi/` 或 `src/` 非白名单路径（受 `check-arch-deps.mjs` 硬拦截）。
  - **严禁旁路执行工具**：任何新扩展注册的工具都必须接入 `tool-contract` 管道与策略审批流，禁止私自派生未受控 Shell 或写入受保护路径。

---

## 相关文档

- [ARCHITECTURE.md](ARCHITECTURE.md) — 微内核拓扑、Runtime Profiles 与统一运行时设计
- [POLICY.md](POLICY.md) — 策略风险判定、权限模式与审批流
- [SANDBOX.md](SANDBOX.md) — 5 层隔离后端与工作区守卫
- [MEMORY.md](MEMORY.md) — 纯 Node.js 4 层记忆架构与 M14 FTS5 会话检索
- [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md) — CI 门禁、构建与版本发布工程
