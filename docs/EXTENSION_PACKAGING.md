# Equaxis 扩展契约、兼容规范与打包指南

**适用版本**：Equaxis `1.5.0` · npm 包 `equaxis-agent` · Pi 内核 `1.8.0` · 契约清单 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json)（`schemaVersion: 1`，`manifestVersion: 1`）

本文档整合 Equaxis 扩展体系的兼容性规范、契约注册机制、Runtime Profile 归属矩阵、KV Prefix 注入顺序、`equaxis ext` 开发者 CLI 工具链、第三方扩展信任审计与纯 Node.js 打包分发边界，适用于编写、校验、打包或审计 `.pi/extensions/` 及第三方扩展模块。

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

- **分发包结构**：npm 根包 `equaxis-agent` 由 [package.json](../package.json) 的 `files` 清单精确收敛交付范围（Pure Node.js ESM 代码、`.pi/` 配置与扩展、受控文档与脚本）；桌面应用通过 [desktop/package.json](../desktop/package.json) 使用 `electron-builder` 开启 `asar: true`，并将编译产物 `native` 与 `runtime` 通过 `extraResources` 打包进平台安装器。
- **架构禁令（硬性红线）**：
  - **严禁引入 Python 运行时或第三方语言桥接服务**：所有扩展（含 `memory`、`code-intelligence`、`ast-tools`、`swarm`）必须维持 100% 纯 Node.js ESM 或通过既定 Rust `equaxis-native` 原生通道实现，不得附带 Python 解释器依赖、外部守护进程脚本或跨语言临时胶水服务。
  - **严禁架构越权导入**：`.pi/extensions/` 仅可通过 `#protocol`、`#sandbox`、`#memory`、`#observability` 子路径和受管运行时服务接口调用微内核能力，禁止跨层级相对引用内部私有文件，亦禁止桌面端静态引入 `.pi/` 或 `src/` 非白名单路径（受 `check-arch-deps.mjs` 硬拦截）。
  - **严禁旁路执行工具**：任何新扩展注册的工具都必须接入 `tool-contract` 管道与策略审批流，禁止私自派生未受控 Shell 或写入受保护路径。

---

## 5. 扩展开发者 CLI 工具链（`equaxis ext`）

Equaxis 通过 [src/cli-ext.mjs](../src/cli-ext.mjs) 提供零额外依赖的本地扩展脚手架、契约与权限校验以及确定性打包流程，统一经 `equaxis ext <init|validate|pack>` 调用（支持 `--json` 机器可读输出）。

### 5.1 `equaxis ext init <name>` — 初始化扩展骨架

```bash
equaxis ext init my-tool [--dir <path>] [--force] [--json]
```

- **命名约束**：扩展 `name` 必须满足 kebab-case（`/^[a-z][a-z0-9-]{1,48}$/`），拒绝路径分隔符或 `..` 路径穿越；未传 `--dir` 时在当前工作目录创建 `<name>/`，指定 `--dir <path>` 时直接写入该目录下。
- **生成文件清单**：
  1. `<name>.ts`：现代 Equaxis/Pi TypeScript 扩展骨架，注册演示斜杠命令与只读工具（`annotations.readOnlyHint: true`）；使用纯内联 TypeScript 接口、不依赖外部未安装类型包，可独立通过 `tsc --noEmit` 严格检查。
  2. `<name>.contract.json`：声明 `id`、`version`、`entry`、`piRange`、`failureMode`、`runtimeServices`、`commands`、`shortcuts`、`permissions` 与 `compatiblePi` 元数据。
  3. `<name>.test.mjs`：基于 `node:test` 的独立骨架单元测试。

### 5.2 `equaxis ext validate [targetPath]` — 契约、冲突与权限核验

```bash
equaxis ext validate [targetPath] [--host-root <dir>] [--pi-version <ver>] [--json]
```

`targetPath` 可指向扩展目录、`.contract.json` 或 `.ts`/`.js`/`.mjs` 入口文件（省略时检测当前目录）。校验失败时退出码为非零，并输出结构化诊断：

1. **入口与体积边界**：校验入口文件存在、不得越出扩展目录、TypeScript/JS 语法无误，且源码（含局部相对依赖）严格 `<= 800` 行。
2. **契约字段与 SemVer 范围**：校验 `id`、`version`、`piRange`（复用 `src/extension-compat.mjs` 的 `isValidVersionRange` / `satisfiesVersion`）、`failureMode`（`fatal` / `degrade`）与 `runtimeServices`（`config` / `diagnostics` / `trace` / `status`）。
3. **命令与快捷键防冲突**：汇总契约声明及 AST 静态扫描到的 `registerCommand` / `registerShortcut` 调用，拒绝与 Pi 内置交互命令/保留快捷键、Equaxis CLI 保留子命令（如 `doctor`、`help`、`status`、`config`、`ext`）以及宿主 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json) 已注册项发生重名冲突（含动态不可静态解析注册拦截）。
4. **权限面静态审计（`permissions`）**：对照扩展源码静态 AST 扫描的高风险原语，强制核验 `permissions` 声明一致性（见第 6 节）。
5. **Pi 兼容矩阵校验**：结合 `compatiblePi` 与 `piRange` 校验当前宿主 Pi 版本及目标矩阵（`0.83.0`、`1.3.0`、`1.8.0`、`2.0.0` 等）兼容性。

### 5.3 `equaxis ext pack [targetPath]` — Fail-Closed 确定性打包

```bash
equaxis ext pack [targetPath] [--out-dir <dir>] [--json]
```

- **Fail-Closed 门禁**：打包前强制执行 `validateExtension`；任一校验失败立即阻断退出，不生成任何归档文件。
- **确定性纯 Node.js 归档**：使用 Node 内置 `zlib.gzipSync`（无 tar/zip 第三方依赖、无非确定时间戳）生成 `<id>-<version>.equaxis-ext.json.gz`，内含完整 `manifest`、排序后的 POSIX 路径 `files`（含文本 LF 规范化后的 base64 内容、字节大小与逐文件 `sha256`）及整包 `integrity.contentSha256` / 归档字节总摘要 `sha256`。

---

## 6. 权限声明规范（`permissions`）与兼容矩阵

### 6.1 `permissions` 四维权限模型

每个扩展契约必须显式声明 `permissions` 对象：

```json
"permissions": {
  "fs": ["workspace:write"],
  "network": ["https://api.example.com"],
  "shell": false,
  "hooks": ["session_start"]
}
```

| 字段 | 类型 | 静态 AST 强制校验规则 |
| --- | --- | --- |
| `fs` | `string[]` | 源码中调用 `writeFile`、`appendFile`、`rm`、`rmdir`、`unlink`、`mkdir`、`rename`、`copyFile`、`cp`、`chmod`、`chown`、`truncate`、`createWriteStream` 等写入/变更原语时，必须声明非空 `permissions.fs` |
| `network` | `string[]` | 源码中导入 `http`/`https`/`net`/`tls`/`dgram`/`http2` 或调用 `fetch`、`WebSocket`、`XMLHttpRequest`、`EventSource` 等网络原语时，必须声明非空 `permissions.network` |
| `shell` | `boolean` | 源码中引用 `child_process`/`node:child_process` 或调用 `spawn`/`exec`/`execFile`/`fork`/`pi.exec` 等子进程原语时，必须显式声明 `permissions.shell: true` |
| `hooks` | `string[]` | 源码中通过 `pi.on("<event>", ...)` 订阅的生命周期钩子事件，未列入 `permissions.hooks` 时发出审计告警 |

### 6.2 `compatiblePi` 兼容矩阵元数据

扩展契约通过 `piRange` 与 `compatiblePi` 描述宿主兼容边界：

```json
"compatiblePi": {
  "range": ">=1.3.0 <2.0.0",
  "tested": ["1.8.0"],
  "hostEquaxis": "1.5.0"
}
```

`equaxis ext validate` 会同时报告 `installedPiVersion`、`compatibleWithInstalledPi` 以及各基线 Pi 版本的矩阵判定结果 `compatibilityMatrix.targets`。

---

## 7. `equaxis doctor` 第三方扩展信任级别审计

[src/runtime-doctor.mjs](../src/runtime-doctor.mjs) 在保留前 7 项启动预检探针顺序不变的基础上，于报告末尾追加 `extension-trust` 探针，并输出结构化 `extensionTrust` 字段。

- **扫描范围**：工作区与运行时 `.pi/extensions/*.{ts,js,mjs}`（及 `<dir>/index.{ts,js,mjs}`，自动排除 `vendor/`）与用户级 `~/.equaxis/extensions`（可通过 `EQUAXIS_EXTENSIONS_DIR` 覆盖）。
- **信任分级**：

| 信任级别 | 判定条件 | `doctor` 行为 |
| --- | --- | --- |
| `core-contracted` | 在工作区/运行时 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json) 中已签约纳管的扩展 | 标记为受信任（`trusted: true`） |
| `signed-third-party` | 用户扩展目录中携带含有效 `signature` 契约的第三方扩展 | 标记为受信任第三方扩展 |
| `unsigned-third-party` | 用户扩展目录中携带 `.contract.json` 但缺少签名的第三方扩展 | 列入 `extensionTrust.untrusted` 并发出审查告警 |
| `third-party-uncontracted` | `.pi/extensions/` 中未在 `contracts.json` 登记的扩展，或用户目录中无契约文件的扩展 | 列入 `extensionTrust.uncontracted` 与 `checks` 告警清单（提示人工复核权限，不阻断合法 Pi 生态扩展加载） |

---

## 相关文档

- [ARCHITECTURE.md](ARCHITECTURE.md) — 微内核拓扑、Runtime Profiles 与统一运行时设计
- [POLICY.md](POLICY.md) — 策略风险判定、权限模式与审批流
- [SANDBOX.md](SANDBOX.md) — 5 层隔离后端与工作区守卫
- [MEMORY.md](MEMORY.md) — 纯 Node.js 4 层记忆架构与 M14 FTS5 会话检索
- [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md) — CI 门禁、构建与版本发布工程
