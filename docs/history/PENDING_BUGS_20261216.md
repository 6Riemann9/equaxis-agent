# Equaxis Agent 待修复缺陷与验收清单（2026-12-16）

> [!NOTE]
> **归档结案说明（2026-12-16）**：本文档记录的第五轮只读 Codex 复核清单（**F01–F10**）及跨平台 CI 修复已于 2026-12-16 通过 PR `#236`（`66803c9`）、`#237`（`86fa651`）、`#238`（`9ce1f9b`）和 `#239`（`c5bcb5c`）全部修复并合入 `main`。本文档已从 `docs/engineering/PENDING_BUGS_20261216.md` 归档至 `docs/history/PENDING_BUGS_20261216.md`，仅作历史审计溯源保留。

> **当前基线提交**：`a629242`（已强制同步覆盖至 `main` / `origin/main`）  
> **审计依据**：第五轮只读 Codex 复核报告（综合评分 **8.2 / 10**，结论 **🔴 Request Changes**）  
> **门禁状态**：在 `a629242` 基线上，全仓静态门禁 `npm run check`（10 项全绿）、`typecheck`、`lint`、`desktop build` 与全量非跳过测试（`Root 1,382 + Desktop 751 = 2,133 pass, 0 fail, 6 platform/Docker skipped`）均通过，宿主机 `C:\Users\32032\.equaxis\projects` 维持 3 目录无泄漏；`.pi/extensions/reliability-harness.ts` 保持 **347 行**（`<= 350` 上限）。

下面按 **P0 → P1 → 测试假绿与 P2** 顺序整理明日开工直接可执行的待修缺陷、精确源码位置、最小复现场景与建议改法，避免重复踩坑或仅做表面修补。

---

## 一、P0 阻断项（数据隔离与凭据安全）

### 1. `[F01 / P0-A]` 共享遥测目录 Session 归属冲突与仅归档日志尾读丢失

- **精确位置**：
  - [traces-and-otlp.ts](../../desktop/src/main/observability/traces-and-otlp.ts#L210-L281)
  - [traces-and-otlp.ts](../../desktop/src/main/observability/traces-and-otlp.ts#L421-L454)
  - [traces-and-otlp.ts](../../desktop/src/main/observability/traces-and-otlp.ts#L616-L624)
  - [trace-aggregation.ts](../../desktop/src/main/observability/trace-aggregation.ts#L218-L238)
- **问题与复现**：
  1. **Session 归属首次优先未标冲突（F01-A）**：`sessionCwdMap` 仅记录首个 `cwd`（`!sessionCwdMap.has(sid)`），当同 `traceId=T`、`sessionId=S` 先写 `session_start(cwd=B)`、再写 `turn_end(cwd=A, objective="A-only")` 时，`saveTraceRegressionCase` 在过滤列表未命中后回落聚合未过滤原始事件，使 **B 成功将 A 的运行保存为 B 的 `"ok"` 回归基线**；`allProjects` 亦将该运行归入 B。
  2. **仅归档尾读丢失（F01-B）**：全量 `sessionCwdMap` 预扫描依赖 `src.telemetrySnap.exists`（主活跃 `events.jsonl` 存在），当主文件不存在而仅有轮转归档文件（如 `events.jsonl.1`）且 `includeArchives: true` 时，`limit: 1` 查询会丢失 A 的合法尾迹；此外需在文档中明示全量预扫描窗口上限为 `MAX_EVENTS_SAFETY_CAP = 200000`。
- **修复要求**：
  - 抽取统一归属模块（如 `desktop/src/main/observability/ownership.ts`），将 Session 归属状态区分为 `unique | conflict`，出现多个不同项目 `cwd` 即不可逆标记 `conflict`，禁止自动推导与单轮混合赋标；
  - 彻底移除 `saveTraceRegressionCase` 基于未过滤 `rawTelemetrySnap.events` 授权写基线的后门，改为复用与 `listObservabilityTraces` 一致的项目隔离查询（关闭展示 500 截断）；
  - 取消 `src.telemetrySnap.exists &&` 前置门禁，支持纯归档目录全量映射还原。

### 2. `[F02 / P0-A]` 物理快照读/删标准不一致与重复 ID 跨项目误删

- **精确位置**：
  - [traces-and-otlp.ts](../../desktop/src/main/observability/traces-and-otlp.ts#L692-L733)
  - [traces-and-otlp.ts](../../desktop/src/main/observability/traces-and-otlp.ts#L771-L809)
- **问题与复现**：
  1. **读取绕过（F02-A）**：共享目录中物理快照 `eval-snapshots/legacy.json` 不含 `projectCwd`，但索引 `trace-regressions.json` 含 `{ id: "ref", projectCwd: "B", snapshotId: "legacy" }` 时，`deleteTraceRegressionCase` 正确拒绝删除，而 `getTraceRegressionSnapshot(B, "legacy")` 回落借用索引 `regCase.projectCwd` **放行读取正文**。
  2. **重复 ID 误删 A 记录（F02-B）**：若共享索引含重复 `id: "dup"`（一条属 B、一条属 A），B 调用删除仅 `.find()` 验证首条属 B，随后 `.filter((item) => item.id !== id)` **连同 A 的索引记录一并抹除**，且物理快照循环只检查匹配首条记录。
- **修复要求**：
  - 在共享目录下读取物理快照禁止用索引替补来源证明，物理快照缺失 `projectCwd` 即拒绝访问；
  - 删除与读取索引时改用 `.filter(...)` 审查**全部**同名/同 `snapshotId` 记录及对应物理快照，发现跨项目或归属冲突一律拒绝并回滚写盘；
  - 顺手将回归存储逻辑拆出至 `desktop/src/main/observability/regression-store.ts`，避免 `traces-and-otlp.ts`（当前已 **1,485 行**）突破 1,500 行软门禁。

### 3. `[F03 / P0-A]` LLM Payload（及辅助读路径）缺少同源项目隔离

- **精确位置**：
  - [observability-ops.ts](../../desktop/src/main/desktop-runtime/observability-ops.ts#L57-L64)
  - [llm-payloads.ts](../../desktop/src/main/observability/llm-payloads.ts#L758-L905)
  - [transcript.ts](../../desktop/src/main/observability/transcript.ts#L750-L855)
  - [llm-payload-store.mjs](../../packages/observability/llm-payload-store.mjs#L1087-L1099)
- **问题与复现**：
  - 在共享遥测目录开启 `localContentLink` 且仅存在 A 项目事件与 Payload 时，B 查询 Trace 列表返回空，但 B **直接调用 `getTraceLlmPayloads`（仅传 `traceId=T`、不传 `sessionId`）仍返回 `found: true` 并泄出 A 的 Payload 正文**。
- **修复要求**：
  - 在 `getTraceLlmPayloads` 与 `getTraceTranscript` 的共享目录回落路径接入统一项目归属校验（`verifyProjectTraceAuxiliaryAccess`），校验 `sessionId` 与 `traceId` 对应的事件在共享目录必须无冲突且确有归属当前项目的记录，否则统一 fail-closed 返回 `{ found: false }`。

### 4. `[F04 / P0-B]` PA 自动重连凭据拼接与恢复缓冲区滞后脱敏

- **精确位置**：
  - [pa-fleet-manager.ts](../../desktop/src/main/pa-fleet-manager.ts#L832-L845)
  - [pa-fleet-manager.ts](../../desktop/src/main/pa-fleet-manager.ts#L953-L993)
  - [pa-fleet-manager.ts](../../desktop/src/main/pa-fleet-manager.ts#L1159-L1169)
  - [socket-connect.ts](../../desktop/src/main/pa-fleet/socket-connect.ts#L289-L299)
  - [socket-connect.ts](../../desktop/src/main/pa-fleet/socket-connect.ts#L456-L466)
  - [dispatch-dedup.ts](../../desktop/src/main/pa-fleet/dispatch-dedup.ts#L215-L288)
  - [node-downlink.ts](../../desktop/src/main/pa-fleet/node-downlink.ts#L839-L850)
  - [rtc-bridge.ts](../../desktop/src/main/pa-fleet/rtc-bridge.ts#L183-L193)
- **问题与复现**：
  1. **新 Relay 混用旧 Token（F04-A）**：`scheduleClientReconnect`（L989-990）将 `latest?.relayUrl` 与 `latest?.token` 分开回退；当新配置切至 Relay B 但 Token 暂空时，会把 **A 的旧 Token 携带至 Relay B** 建连。同时 `socket-connect.ts` 握手前 `close` 错误及自动重连外层 `catch` 仍可能向 `lastError` 漏出未洗干净的新旧凭据文本。
  2. **恢复缓冲区未脱敏且未切身份清场（F04-B）**：`handleLocalAgentEvent` 先将原始 `event` 写入 `this.streamRingBuffer.stampEvent(...)`，随后才执行 `scrubValueSecrets`，导致同连接 `resume_session` 收到未脱敏历史事件，且 A 切至 B 后新世代 `resume_session` 仍能拉出旧世代遗留事件。另外 `rtc-bridge.ts` 入口校验后到异步回发 `rtc_outbound_frame` 间仍存在窄窗口。
- **修复要求**：
  - 引入原子凭证选择函数：当存在最新配置 `latest` 时整体校验 `relayUrl` 与 `token` 非空，任一缺失即放弃重连；所有错误回调统一用新旧多令牌数组清洗；
  - 在写入 `streamRingBuffer.stampEvent` **之前**执行 `scrubValueSecrets`；在 `StreamRingBuffer` 绑定连接身份键（Relay URL + nodeId + Token 摘要），身份切换时立即清空旧恢复缓存；`rtc-bridge.ts` 异步发送前复核 `sessions` 与 `relayEpoch`。

---

## 二、P1 阻断项（状态机竞态、锚点稳定性与 UI/终端缺陷）

### 5. `[F05 / P1-D]` `updateConfig` 异步持久化覆盖主动断连（新增退化）与 `pairClaim` 覆盖新配置

- **精确位置**：
  - [pa-fleet-manager.ts](../../desktop/src/main/pa-fleet-manager.ts#L383-L398)
  - [pa-fleet-manager.ts](../../desktop/src/main/pa-fleet-manager.ts#L1071-L1090)
  - [config-helpers.ts](../../desktop/src/main/pa-fleet/config-helpers.ts#L245-L280)
  - [pairing.ts](../../desktop/src/main/pa-fleet/pairing.ts#L367-L385)
  - [pa-fleet-manager.test.mjs](../../desktop/tests/pa-fleet-manager.test.mjs#L2662-L2669)
- **问题与复现**：
  1. **`a629242` 相对 `b69ebb4` 新增退化**：`updateConfig` 在 `await collectLocalProjectsHelper(...)` 之前提前求值了布尔参数 `allowNodeAutoPatch`/`allowClientAutoPatch`；当在途异步枚举期间用户主动执行 `disconnectNode({ disableAutoConnect: true })` / `disconnectFleet({ disableAutoConnect: true })` 后，原 `updateConfig` 恢复写盘时仍将 `autoConnectNode`/`autoConnectClient` 覆写回 `true`，新实例化 `PaFleetManager` 启动后会重新连出 2 条 Socket。同时第 4/5 轮重整中误删了 `b69ebb4` 在 [pa-fleet-manager.test.mjs](../../desktop/tests/pa-fleet-manager.test.mjs#L2662-L2669) 对 `stAfterE` 开关为 `false` 的两条关键断言。
  2. **配对旧审批覆盖新配置**：`pairing.ts:371-382` 在 `onApproved` 操作序号校验前就调用 `writePaNodeConfig` 落盘，旧审批延迟到达可把配置写回 A。
- **修复要求**：
  - 将 `allowNodeAutoPatch`/`allowClientAutoPatch` 改为在写 `pa-desktop.json` 前现场求值的回调 `canPatchNodeAuto()`/`canPatchClientAuto()`，并在 `writePaNodeConfig` 前再次检查 `shouldAbort()`；
  - `executeNodePairClaim` 接入 `canCommitConfig()`，校验 `configUpdateSeq` 与操作序号通过后才写盘；
  - **必须恢复** `stAfterE` 持久化断言并新增重启实例化 `autoStartIfConfigured()` 零重连断言。

### 6. `[F06 / P1-C]` Trace 运行锚点三处扩展反例

- **精确位置**：
  - [trace-aggregation.ts](../../desktop/src/main/observability/trace-aggregation.ts#L160-L289)
  - [traces-and-otlp.ts](../../desktop/src/main/observability/traces-and-otlp.ts#L263-L316)
  - [observability-id.ts](../../desktop/src/shared/observability-id.ts#L24-L61)
- **问题与复现**：
  1. **同首事件指纹轮转接管（反例 A）**：两轮共享完全相同的 `timestamp`/`sessionId`/`traceId`/`spanId`/`turn_start` 且无 `text`/`prompt`（仅后续 `mission.objective` 分别为 `"one"` / `"two"`）时，首事件指纹相同导致淘汰 `"one"` 后 `"two"` 退化接管 `"one"` 的 `~c0008c` 书签。
  2. **`h:` 历史 Span 别名缺失与碰撞兼容（反例 B）**：`firstExecSpanId` 当前仅读取首个任意带 `spanId` 的事件（如先到的 `prefix_stability` 元数据事件），会遗漏紧随其后的 `turn_start(execution-span)`；且无指纹 `@s:` 在多轮碰撞淘汰后仍可能误命中。
  3. **跨来源先截断后合并（反例 C）**：源 A 有最早的 `T` 及 500 条更新 Trace，源 B 有最新的 `T`；各来源先独立调用 500 截断导致 A 中的旧 `T` 被裁掉，全局 `countsByTraceId` 看不到 A 的 `T`，B 的 `T` 缺少 `hasSiblingRuns = true` 从而裸 `traceId=T` 仍误命中。
- **修复要求**：
  - 对首事件指纹碰撞组改用包含整轮内容摘要的 `~c:<6hex>` 锚点且不输出共享兼容别名；
  - `h:` 锚点同时记录首个任意 `spanId` 与首个执行类事件 `spanId` 并在同 `traceId` 内清理重复出现的模糊别名；
  - `aggregateTracesFromEvents` 增加可选 `maxReturned` 参数，跨源合并前传 `Infinity` 全量统计 `hasSiblingRuns` 后再统一 500 截断。

### 7. `[F07 / P1-A]` Hub Trace 远端回执超时丢失导致下轮命中过期缓存

- **精确位置**：
  - [rpc-trace-coordinator.mjs](../../src/hub-daemon/rpc-trace-coordinator.mjs#L49-L57)
  - [rpc-trace-coordinator.mjs](../../src/hub-daemon/rpc-trace-coordinator.mjs#L117-L220)
  - [trace-router.mjs](../../src/harness/trace-router.mjs#L121-L129)
- **问题与复现**：
  - 初始同步 A 后在运行中发送 `/equaxis-trace queue B`，若 Harness 已实际入队但 RPC 回执超时丢包（`sendTraceSlashCommand` 返回 `false`），`enqueueRemote` 直接 `return null` 而未置脏 `remoteTraceDirty` 也未标记队列待确认，随后 B 被消费使远端切换到 B；下一轮空闲切回 A 时，协调器误命中未失效的本地 `syncedTraceKey(A)` 跳过同步，导致 **A 的任务实际跑在 B 的 Trace 与父 Span 下**。
- **修复要求**：
  - 一旦发出有远端副作用的 `/equaxis-trace queue`（或 `clear`/`drop`）命令，不论回执是否超时，立即置脏 `remoteTraceDirty = true`，若回执失败再标记 `remoteQueueUncertain = true` 并在后续空闲分支强制发 `/equaxis-trace clear-queue` 与重新校准。

### 8. `[F08 / P1-J]` 前端 OTLP 跨项目误提交配置、旧 Trace 残留与 Replay Permission 未复位

- **精确位置**：
  - [OtlpAdapterPanel.tsx](../../desktop/src/renderer/components/observability/OtlpAdapterPanel.tsx#L81-L237)
  - [ObservabilityView.tsx](../../desktop/src/renderer/components/ObservabilityView.tsx#L96-L163)
  - [TraceRegressionPanel.tsx](../../desktop/src/renderer/components/observability/TraceRegressionPanel.tsx#L74)
  - [TraceRegressionPanel.tsx](../../desktop/src/renderer/components/observability/TraceRegressionPanel.tsx#L147-L191)
- **问题与复现**：
  1. **A 配置提交给 B（反例 A）**：切项目 `A -> B` 后在 B 的配置返回前，`OtlpAdapterPanel` 未清空 `snapshot`、表单输入框与待提交 `headers`，且未在加载期间/失败态禁用保存按钮，此时点击保存会**将 A 的隐私配置与端点提交给 B**。
  2. **旧 Trace 参与新项目导出（反例 B）**：`ObservabilityView` 切换 `targetCwd` 时保留前序 `tracesData` 直到新请求返回，`OtlpAdapterPanel` 回退读取 `traces[0]` 发起含 A 旧 `runId` 的导出请求。
  3. **Permission Mode 跨项目残留（反例 C）**：`TraceRegressionPanel` 切 `cwd` 时清了 `replayModelKey`，但 `replayPermission` 未复位回 `"plan"`（仍保留之前手动选择的 `"default"`）。
- **修复要求**：
  - `OtlpAdapterPanel` 增加 `loadedCwd === cwd && snapshot && !loading` 提交就绪门禁与切 `cwd` 全表单/Header 草稿/错误态同步重置；
  - `ObservabilityView` 切项目立即清空 `tracesData`，并在 `OtlpAdapterPanel` 内按 `projectCwd` 再次过滤 `traces`；
  - `TraceRegressionPanel` 切 `cwd` 同步重置 `replayPermission` 为 `"plan"`。

### 9. `[F09 / P1-F]` ConPTY 混合无可见字符 SGR 与前导换行仍吞掉终端报错

- **精确位置**：
  - [terminal-helpers.ts](../../desktop/src/renderer/lib/terminal-helpers.ts#L235-L311)
- **问题与复现**：
  - 以下两类输入在历史回放 `sanitizeTerminalReplayOutput` 与实时过滤路径上都会丢失前序 `Error` 文本（输出 `"\x1b[0mPrompt"` / `"Prompt"`）：
    1. `"\x1b[2;1HError: EACCES\r\x1b[0m\x1b[1;1H\rPrompt"`（`\r` 后紧跟纯 SGR `\x1b[0m`）；
    2. `"\nError\x1b[1;1H\rPrompt"`（前导 `\n` 时 `lineHasVisibleContent` 为假未置 `crossedNewline`）。
- **修复要求**：
  - 遇到 `\r?\n` 且 `currentRow === null` 时无条件置 `crossedNewline = true`；
  - 将 `applyCursorJumpLineBoundaries` 的单行正则替换为按物理行和 `\r` 分段重写的状态逻辑：仅当 `\r` 后的分片包含可见字符时覆盖行正文，纯 SGR 控制码只追加样式而不抹除前文。

---

## 三、测试假绿、P2 与文档口径修复 `[F10 & P2]`

1. **PA 快照绑定反向变异假绿（F10-A）**：
   - 当前撤销 `createDownlinkContext.pushSnapshotNow` 绑定后既有 6 项 PA 测试仍全部通过；需补充在 A 收到 `abort_session` 并暂停 `host.agentAbort()` 后切换到 Relay B（等待 B 初始快照发出），再释放 A 的 `agentAbort()` 时验证 B 快照计数不变的强竞争测试（同时完善握手延迟断言）。
2. **OTLP React Hooks 测试加载异常假绿（F10-B）**：
   - [observability-center.test.mjs](../../desktop/tests/observability-center.test.mjs#L5155-L5165) 的 mock 配置返回 `global`/`project` 而非真实组件读取的 `globalEditable`/`projectEditable`，测试悄悄进入 `Cannot read properties of undefined (reading 'localContentLink')` 错误分支却依然通过；需修复为真实契约字段、强制断言无错误横幅并用真实调度/DOM 覆盖 F08 三项反例。
3. **清理残留静态源码断言**：
   - 清理 [observability-center.test.mjs](../../desktop/tests/observability-center.test.mjs#L4082-L4089)（`panelSrc.indexOf`）、[terminal-win-helpers.test.mjs](../../desktop/tests/terminal-win-helpers.test.mjs#L523-L539)（`paneSrc.includes`）、[split-layout.test.mjs](../../desktop/tests/split-layout.test.mjs#L476-L483)（`cwSrc.includes`）并以运行态行为验证替代。
4. **相邻分屏尺寸 ARIA 取整一致性（P2）**：
   - [split-layout.ts](../../desktop/src/renderer/lib/split-layout.ts#L116-L127) `computeSplitAriaBounds` 当前对上下界分别用 `ceil`/`floor` 而当前值用 `round`，导致 588px（`now=58, min=59`）与 600px（`now=57, min=58`）出现越界，需统一百分比取整策略保证 `aria-valuemin <= aria-valuenow <= aria-valuemax`。
5. **代码注释与工程文档口径校准**：
   - [shared.ts](../../desktop/src/main/observability/shared.ts#L682-L759) 严格白名单实际为 **24 个字段**，且非法 `baselineStatus` 目前回落 `"ok"` 需改为 `"error"` 并校正说明；
   - 同步更新 `docs/TRACE_AUDIT_REPORT.md` 与 `docs/LESSONS_LEARNED.md`：标明 `MAX_EVENTS_SAFETY_CAP = 200000`、`allProjects` 实际候选包含授权主项目与 `scratch-sessions`、仅 Node 侧直接调用 `rtcBridge.closeAll()`，以及受控单测与真机待签收的边界。
