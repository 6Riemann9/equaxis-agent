# Equaxis 架构减负收官与模块化拆分报告

> 分支：`track/arch-reduction`
> 依据规范：[ARCHITECTURE_REDUCTION_DIRECTIVE.md](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md)

## 一、改造摘要

本次工作围绕 [ARCHITECTURE_REDUCTION_DIRECTIVE.md](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md) 第十节剩余未勾选项完成全部收官改造，核心目标在不改变任何安全边界、Trace 审计、Checkpoint 回滚与外部兼容导出的前提下达成以下四项结果：

1. **统一惰性生命周期原语落地**：新增 [src/lazy-lifecycle.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/src/lazy-lifecycle.mjs)，将 `web-crawler.ts`、`tool-catalog.ts`、`tool-scheduler.ts`、`protocol-tools.ts` 四个可选扩展改造为注册阶段零重模块导入、保持 `idle`、首次调用单飞初始化、失败可降级且可 `reset()` 恢复。
2. **统一工具执行契约（P4 收官）**：增强 [src/tool-contract.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/src/tool-contract.mjs)，建立 `descriptor -> invocation -> execute -> optional resultContract -> outcome` 单一权威管线，并将 [src/tool-executor.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/src/tool-executor.mjs)、[src/result-middleware.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/src/result-middleware.mjs)、[src/protocol-adapters.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/src/protocol-adapters.mjs) 接入同一契约。
3. **超大巨石文件拆分**：将 `.pi/extensions/reliability-harness.ts` 拆分为 `src/harness/` 下的独立职责模块（入口精简至 338 行 ≤ 350 行）；将 `src/equaxis-config.mjs` 拆分为 `src/config/{defaults,merge,validate}.mjs` 并保持原门面 100% 向后兼容。
4. **基线隔离测试与修复**：修复 [tests/runtime-root.test.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/tests/runtime-root.test.mjs) 硬编码包目录名 `"src"` 的基线失败问题，并新增 [tests/architecture-reduction-baseline.test.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/tests/architecture-reduction-baseline.test.mjs) 对启动隔离、惰性状态机、契约单飞与脱敏落盘进行实测。

---

## 二、改造前后实测数据对比

### 2.1 文件体积与拆分对比（实测行数 / 字节）

| 文件 | 改造前行数 | 改造前字节 | 改造后行数 | 改造后字节 | 变化幅度 | 职责归宿 |
|---|---|---|---|---|---|---|
| `.pi/extensions/reliability-harness.ts` | 1087 | 48063 | 338 | 13136 | -68.9% 行数 / -72.7% 字节 | 仅保留 Pi 事件挂接与状态编排 |
| `src/equaxis-config.mjs` | 731 | 36308 | 95 | 3544 | -87.0% 行数 / -90.2% 字节 | 分层加载门面与重导出 |
| `.pi/extensions/web-crawler.ts` | 59 | 2840 | 87 | 3968 | +28 行 | 移除静态 `web-crawler.mjs` 导入，接入 `createLazyService` |
| `.pi/extensions/tool-catalog.ts` | 96 | 5514 | 140 | 6768 | +44 行 | 移除静态 `tool-catalog.mjs` 导入，接入 `createLazyService` |
| `.pi/extensions/tool-scheduler.ts` | 44 | 1865 | 76 | 2898 | +32 行 | 移除静态 `tool-scheduler.mjs` 导入，接入 `createLazyService` |
| `.pi/extensions/protocol-tools.ts` | 412 | 18971 | 582 | 25655 | +170 行 | LSP/DAP/MCP/Advisor 全懒加载 + 统一协议执行器 + 降级返回 |
| `src/tool-contract.mjs` | 55 | 2242 | 532 | 21425 | +477 行 | 补齐 P4 校验、错误归一化与 `wrapToolExecution` |
| `src/tool-executor.mjs` | 176 | 7769 | 222 | 9173 | +46 行 | 接入 `wrapToolExecution` 并输出 `ToolOutcome` |
| `src/result-middleware.mjs` | 56 | 2279 | 54 | 1654 | -2 行 | 复用 `evaluateResultContract` 与单次管线标记 |
| `src/protocol-adapters.mjs` | 71 | 2843 | 110 | 4565 | +39 行 | 新增 `protocolToolDescriptor` 与 `createProtocolAdapterExecutor` |

### 2.2 新增拆分模块实测规模

| 新增文件 | 行数 | 字节 | 职责范围 |
|---|---|---|---|
| `src/lazy-lifecycle.mjs` | 287 | 9101 | `createLazyService` 状态机、并发单飞、`tryEnsure`、`healthCheck`、`reset`/`dispose`、宿主绑定查询 |
| `src/harness/approval-flow.mjs` | 217 | 8092 | TUI 审批（含 `denyRephrase`/`batchPerTurn`）、Web 审批队列轮询、`externalEditPolicy`、L1 审计、Fork 审批 |
| `src/harness/budget-guard.mjs` | 102 | 3878 | 单轮工具上限、高风险上限、`costBrake` 预算熔断预警与 `/equaxis-budget` 重置 |
| `src/harness/loop-guard.mjs` | 88 | 2975 | 连续重复调用签名检测、输入校验与 `repairAttempts` 上限、连续失败轮次无进展检测 |
| `src/harness/trace-recorder.mjs` | 176 | 7088 | 脱敏输入摘要（剥离 `write`/`edit` 正文与密钥）、`eval_outcome_recorded` 与 `tool_result` 写入 |
| `src/harness/session-state.mjs` | 316 | 13995 | 分支状态持久化/恢复、Mission 追踪、工具 Checkpoint、`registerHarnessCommands` |
| `src/config/defaults.mjs` | 204 | 5353 | `EQUAXIS_CONFIG_SCHEMA_VERSION`、`DEFAULT_EQUAXIS_CONFIG`、全局/项目配置路径 |
| `src/config/merge.mjs` | 192 | 9723 | `migrateEquaxisConfig`（v0→v1）、DSH 未知键拦截、安全数组并集 `mergeConfig` |
| `src/config/validate.mjs` | 253 | 16637 | 全配置段边界与路径安全性校验 `validateEquaxisConfig` |
| `tests/architecture-reduction-baseline.test.mjs` | 590 | 24883 | Profile 隔离、懒加载状态机与子进程 0 副作用、契约单飞、Harness 脱敏与拆分回归验证 |

### 2.3 运行模式（Profile）扩展装载对比

基于 `.pi/extensions/contracts.json`（共声明 28 个扩展契约，其中 21 个非 vendor 扩展）实测 `profileExtensionSelection` 与 `extensionPaths` 输出：

| Profile | 装载扩展数 | 相对 `full` 削减 | 加载内容 | 启动重模块/外部进程副作用 |
|---|---|---|---|---|
| `raw` | 0 | -100.0% | 无 Equaxis 扩展 | 0 |
| `minimal` | 4 | -85.7% | `provider.ts`、`reliability-harness.ts`、`harness-panel.ts`、`dashboard-command.ts` | 无 Python/Web/Catalog/Scheduler/Protocol/Harbor |
| `standard` | 8 | -71.4% | `minimal`（4 个）+ `tool-catalog.ts`、`tool-scheduler.ts`、`protocol-tools.ts`、`ast-tools.ts` | 3 个可选懒加载扩展注册期均为 `idle` |
| `full` | 28 | 基线 | 全部契约扩展（含 vendor） | `memory.ts` 与 4 个可选扩展均延迟至首次调用初始化 |

---

## 三、关键机制验证详情

### 3.1 惰性生命周期与隔离验证

在独立 Node 子进程中使用 Pi 真实加载器 `discoverAndLoadExtensions` 加载 `web-crawler.ts`、`tool-catalog.ts`、`tool-scheduler.ts`、`protocol-tools.ts`，并挂载 `node:module` `registerHooks` 监听模块加载事件，实测证明：

- 扩展注册阶段及 `protocol-tools.ts` 触发 `session_start` 后，7 个惰性服务（`web-crawler`、`tool-catalog`、`tool-scheduler`、`protocol-advisor`、`protocol-lsp`、`protocol-dap`、`protocol-mcp`）全部处于 `idle` 且 `loadAttempts === 0`。
- 上述阶段未加载任何重型模块：`src/web-crawler.mjs`、`src/tool-catalog.mjs`、`src/tool-scheduler.mjs`、`src/lsp-client.mjs`、`src/dap-client.mjs`、`src/protocol-transport.mjs`、`src/advisor.mjs`、`src/mcp-result-adapter.mjs`、`src/cross-protocol-registry.mjs`。
- 仅当触发 `tool_schedule` 与 `lsp_probe` 时，对应的 `tool-scheduler` 与 `protocol-lsp` 转为 `ready`，其余未触发模块依然保持 `idle` 且未被导入。
- 任意惰性服务初始化抛错时状态切换至 `degraded` 并返回可读原因（不抛出未捕获异常拖垮 Pi 核心），在 `reset()` 后能够恢复为 `idle` 并重新初始化成功。

### 3.2 统一工具执行契约（P4）

`src/tool-contract.mjs` 新增并固化了单一权威执行管线：

```text
ToolDescriptor 校验与风险元数据
  → ToolInvocation 构造与参数 Schema 校验
  → 单次执行（设置 CONTRACT_PIPELINE_SYMBOL 单飞上下文标记）
  → 可选声明式 resultContract 校验（未声明则跳过）
  → 归一化 ToolOutcome + normalizeToolError
```

- 在 `tool-executor.mjs` 中，若任务或描述符已声明 `resultContract`，由 `wrapToolExecution` 统一完成校验，不再叠加运行第二套结果中间件。
- 在 `result-middleware.mjs` 中，当工具未声明合同或 `CONTRACT_PIPELINE_SYMBOL.resultValidated === true` 时直接跳过，确保同一调用不会经过两套结果判断器、两套重试器或两套参数修复器。

### 3.3 基线测试修复与安全性验证

- **修复 [tests/runtime-root.test.mjs](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/tests/runtime-root.test.mjs#L60-L68)**：原第 62 行硬编码期待 `path.basename(pkgRoot) === "src"`，导致在 `equaxis-agent` / `equaxis-wt-arch` 等仓库目录名下必败；已改为读取并断言 `package.json` 的 `name === "equaxis-agent"`，并验证 `src`、`.pi/extensions`、`scripts` 关键目录及 `hasRuntimeMarkers(pkgRoot)` 存在。
- **Trace 脱敏落盘验证**：`src/harness/trace-recorder.mjs` 在记录前主动剥离 `write`/`edit` 工具参数中的 `content`、`oldText`、`newText`、`edits` 正文，并对全部载荷执行 `redactTraceValue`，实测确认写入 `traces.jsonl` 的内容不包含源码正文与 `sk-*` / `api_key=` / `Bearer` 凭证。

---

## 四、验收测试结果（全量实测）

1. **TypeScript 类型检查**：
   - 命令：`npm run check`（执行 `node scripts/check-types.mjs`）
   - 结果：退出码 `0`（0 错误）。
2. **核心与架构减负专项测试**：
   - 命令：`node --test tests/architecture-reduction-baseline.test.mjs tests/runtime-profiles.test.mjs tests/runtime-root.test.mjs tests/tool-*.test.mjs tests/result-middleware.test.mjs tests/config*.test.mjs tests/extension*.test.mjs tests/policy*.test.mjs tests/trace-store.test.mjs`
   - 结果：**125 项测试全部通过（125 pass, 0 fail, 0 skipped）**。
3. **协议适配器与关联回归测试**：
   - 命令：`node --test tests/protocol-adapters.test.mjs tests/doctor.test.mjs tests/productization.test.mjs tests/runtime-dashboard.test.mjs tests/protocol-regression.test.mjs tests/cross-protocol-registry.test.mjs tests/mcp-result-adapter.test.mjs tests/lsp-client.test.mjs tests/dap-client.test.mjs tests/web-crawler.test.mjs`
   - 结果：**54 项测试全部通过（54 pass, 0 fail, 0 skipped）**。

---

## 五、剩余边界与回滚说明

- **未删除既有入口与别名**：按 [ARCHITECTURE_REDUCTION_DIRECTIVE.md](file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-wt-arch/docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md) P6 原则，保留了 `src/config.mjs`、`src/memory-config.mjs`、`src/equaxis-config.mjs` 等门面导出，保证所有现有脚本、测试与 `pi-web` 调用零破坏。
- **扩展清单与边界**：本轮严格未改动 `.pi/extensions/contracts.json`、`src/policy.mjs`、`src/companion-*.mjs`、`pi-web/**`、`README*`、`CHANGELOG.md`；4 个可选扩展的工具/命令注册契约与原有声明完全一致。
- **回滚方式**：本轮改动全部位于 `track/arch-reduction` 分支单次或阶段提交内，如需回退可通过 `git revert <commit>` 或切换回基线提交即可无损恢复，不影响离线评测与已有 Trace 存储格式。
