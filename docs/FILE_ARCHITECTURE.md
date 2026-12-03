# Equaxis File Architecture

本文档按当前 v0.6 代码库整理 Equaxis 的分层结构与核心文件职责。`node_modules/`、`.git/`、`.equaxis/`、`.pi/runtime/` 与构建输出目录（`dist/`、`target/`）属于依赖、运行数据或编译产物，不纳入源码模块清单。

## System Overview

Equaxis 在 Pi Kernel 1.3.0 之上建立三层结构：**四包微内核（`packages/*`） → 应用编排层（`src/` + `.pi/extensions/` + `scripts/`） → 桌面端与 Rust 原生核心（`desktop/` + `crates/equaxis-native/`）**。

```text
Pi Coding Agent (CLI / RPC)  +  Equaxis Desktop (Electron + React)
        │                                 │
        ▼                                 ▼
.pi/extensions/ (22 第一方扩展 + vendor)  crates/equaxis-native/ (Rust stdio NDJSON-RPC)
        │                                 │
        └──────────┬──────────────────────┘
                   ▼
             src/ 应用编排层
       (policy / harness / config / subagents / companion / skills / graph)
                   │  via package.json#imports (#protocol, #sandbox, #memory, #observability)
                   ▼
        packages/ 四包微内核
  ├── packages/protocol/       (#protocol: 零内部依赖契约、permission、secrets、path-safety)
  ├── packages/sandbox/        (#sandbox: 5 层隔离、网络代理、workspace-guard、process-tree)
  ├── packages/memory/         (#memory: 纯 Node 四层 Markdown 记忆栈与离线 Dreaming)
  └── packages/observability/  (#observability: TelemetryHub、轮转 JSONL、redact、OTLP、Doctor)
```

## Source Of Truth

| Contract | File | Purpose |
|---|---|---|
| Unified Config | `.pi/equaxis.json` | 项目级统一配置入口 |
| Config Schema | `.pi/equaxis.schema.json` | 统一配置的 JSON Schema |
| Extension Manifest | `.pi/extensions/contracts.json` | 扩展加载顺序、能力宣言、`promptImpact` 与 `failureMode` |
| Shared Protocol | `packages/protocol/index.mjs` | 跨包契约、`RISK`、6 档权限策略、凭据与路径安全原语 |

## Top-Level Directories & Root Files

| Path | Role |
|---|---|
| `package.json` | npm 脚本、`#protocol`/`#sandbox`/`#memory`/`#observability` 子路径映射与打包清单 |
| `tsconfig.json` | 主工程严格 TypeScript 检查配置（`.pi/extensions/*.ts`、`src/**/*.mjs`、`packages/**/*.mjs`） |
| `tsconfig.extensions.json` | Pi 扩展目录专项 TypeScript 配置 |
| `packages/` | 四包微内核（`protocol`、`sandbox`、`memory`、`observability`） |
| `src/` | Equaxis 编排层核心 JS 模块（策略、分层配置、Harness 护栏、子代理、Companion、技能、图谱） |
| `.pi/` | Pi/Equaxis 配置（`equaxis.json`、`equaxis.schema.json`、`settings.json`）与扩展目录 |
| `scripts/` | CLI 入口、静态门禁（`check-types.mjs`、`check-arch-deps.mjs`）、安装与诊断脚本 |
| `desktop/` | Electron + Vite + React 桌面客户端 |
| `crates/equaxis-native/` | Rust 原生引擎（`fs_engine`、`git_engine`、`pty_engine`、`path_guard`、`windows_sandbox`） |
| `docs/` | 架构、沙箱、策略、记忆、Companion 与扩展打包文档 |
| `tests/` | `node:test` 单元测试、集成测试与协议回归测试 |

## `packages/` 四包微内核

- **`packages/protocol/`**：`index.mjs`、`sandbox-spec.mjs`、`memory-port.mjs`、`telemetry.mjs`、`permission.mjs`、`secrets.mjs`、`path-safety.mjs`。零内部包依赖，所有包与外围层的共同协议底座。
- **`packages/sandbox/`**：`index.mjs`、`executor.mjs`、`session.mjs`、`probe.mjs`、`os-backends.mjs`、`windows-sandbox.mjs`、`container-session.mjs`、`ssh-backend.mjs`、`network-proxy.mjs`、`workspace-guard.mjs`、`worktree.mjs`、`process-tree.mjs`、`native-accelerator.mjs`。仅向上依赖 `#protocol/*`。
- **`packages/memory/`**：`index.mjs`、`paths.mjs`、`secrets.mjs`、`store.mjs`、`scanner.mjs`、`retriever.mjs`、`wiki-graph.mjs`、`transcripts.mjs`、`dreamer.mjs`。纯 Node ESM 四层文件记忆引擎。
- **`packages/observability/`**：`index.mjs`、`bus.mjs`、`store.mjs`、`paths.mjs`、`metrics.mjs`、`redact.mjs`、`otlp.mjs`、`span.mjs`、`doctor.mjs`、`diagnostics.mjs`。工作区遥测、脱敏与探针框架。

## `src/` 应用编排与治理模块

| Subsystem | Key Files |
|---|---|
| 配置体系 | `equaxis-config.mjs`、`config.mjs`、`config-sections.mjs`、`config-migration.mjs`、`config/{defaults,merge,validate}.mjs`、`runtime-root.mjs`、`runtime-profiles.mjs` |
| 策略与 Harness 护栏 | `policy.mjs`、`shell-allowlist.mjs`、`approval-queue.mjs`、`tool-repair.mjs`、`advisor.mjs`、`harness/{loop-guard,budget-guard,approval-flow,session-state}.mjs` |
| 扩展底座与工具合约 | `extension-compat.mjs`、`extension-runtime-services.mjs`、`lazy-lifecycle.mjs`、`runtime-doctor.mjs`、`tool-contract.mjs`、`tool-catalog.mjs`、`tool-scheduler.mjs`、`context-budget.mjs`、`protocol-adapters.mjs`、`lsp-client.mjs`、`dap-client.mjs`、`web-crawler.mjs` |
| 记忆、图谱与目标状态 | `companion-runtime.mjs`、`prefix-stability.mjs`、`goal-state.mjs`、`wake-scheduler.mjs`、`code-index.mjs`、`doc-index.mjs`、`ast-tools.mjs`、`model-slots.mjs` |
| 多 Agent 与技能 | `subagent-{runtime,executor,state-store}.mjs`、`role-templates.mjs`、`companion-{store,artifacts,team,templates,stream,notify,webhook,pwa}.mjs`、`skill-{store,lifecycle,install}.mjs`、`version-store.mjs` |
| 资源与产物 | `resource-uri.mjs`、`resource-provider-registry.mjs`、`productization.mjs` |

## `.pi/extensions/` 与 `scripts/`

- **`.pi/extensions/`**：`contracts.json` 声明扩展顺序与能力；第一方扩展涵盖 `provider.ts`、`reliability-harness.ts`、`harness-panel.ts`、`dashboard-command.ts`、`desktop.ts`、`sandbox.ts`、`skills.ts`、`memory.ts`、`web-crawler.ts`、`tool-catalog.ts`、`tool-scheduler.ts`、`protocol-tools.ts`、`subagent-engine.ts`、`companion.ts`、`ast-tools.ts`、`intent-gate.ts`、`code-graph.ts`、`goal-state.ts`、`refine.ts`、`doc-wiki.ts`、`settings-panel.ts`、`prefix-stability.ts`，以及 `vendor/my-pi-setup/` 第三方托管扩展。
- **`scripts/`**：`equaxis.mjs`（CLI 主入口）、`check-types.mjs`（TS 双配置检查）、`check-arch-deps.mjs`（跨层 AST 依赖门禁）、`setup.mjs`（初始化）、`harness-snapshot.mjs`（基于 `#observability` 与 `#memory` 的只读快照）、`companion.mjs`（Companion worker CLI）、`smoke-desktop.mjs`、`config-edit.mjs`、`equaxis-product.mjs`、`test-protocols.mjs`、`mcp-eval-server.mjs`。

## `desktop/` 与 `crates/equaxis-native/`

- **`desktop/src/main/`**：`index.ts`（Electron 主入口与自定义 `equaxis://` 协议）、`desktop-runtime.ts`、`bridge-server.ts`（回环 HTTP/WS RPC Bridge）、`agent-bridge.ts`（Pi RPC 桥）、`equaxis-services.ts`（配置/Doctor/遥测/记忆/审批桥接）、`native-client.ts`（Rust 原生 stdio 客户端）、`permission-modes.ts`、`desktop-extras.ts`、`preview-manager.ts`、`paths.ts`。
- **`desktop/src/shared/protocol.ts`** & **`desktop/src/renderer/`**：共享类型协议、Zustand store 与 Chat / Cowork / Code / Diff / Terminal React 视图。
- **`crates/equaxis-native/src/`**：`main.rs`、`fs_engine.rs`、`git_engine.rs`、`pty_engine.rs`、`path_guard.rs`、`windows_sandbox.rs`。

## Maintenance Notes

- 新增跨包契约与安全原语统一沉入 `packages/protocol/` 并保持零内部包依赖，改动后执行 `npm run check`。
- 修改或新增扩展注册能力时，同步维护 `.pi/extensions/contracts.json` 顺序与能力清单。
- 修改配置字段或默认值时，同步校验 `src/config/{defaults,merge,validate}.mjs`、`src/config-sections.mjs`、`.pi/equaxis.json` 与 `.pi/equaxis.schema.json`。
