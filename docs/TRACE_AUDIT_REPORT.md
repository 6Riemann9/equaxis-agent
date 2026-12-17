# Equaxis 全量 Trace 整理与可观测性体系深度审计报告

> **审计基准日期**：2026-12-14（历史基线） · **状态追踪更新**：2026-12-15
> **文档性质**：第一至六章完整保留 **2026-12-14 历史全量审计基线**，并修正部分归因与统计口径；**第七章**汇总截至 **2026-12-15** 已落地整改项与剩余待决项。
> **审计范围**：本机 `~/.equaxis/` 全量运行期遥测（Telemetry）、审批与 Swarm 状态、Pi 会话 JSONL、Hub/Launcher 日志、3,269 个 `projects/` 子目录，以及 `packages/observability/`、`packages/protocol/`、`.pi/extensions/`、`src/`、`desktop/`、`tests/` 相关源码体系。
> **隐私与脱敏声明**：本报告严格以只读方式采集并聚合统计，不含任何明文 API Key、Bearer/Hub Token、凭据路径或私人对话正文，所有用户目录均以 `~` 或 `C:\Users\<USER>` 脱敏替代。

---

## 一、执行摘要

本次全量盘点共扫描 `~/.equaxis/` 下 **79.56 MB** 本地运行数据（涵盖 **9,920+** 个文件），并逐行审计 **124 个会话 JSONL（32.04 MB / 12,954 行）**、两个主力真实项目的 **8,656 条遥测事件（4.08 MiB）**、**650 条 L1 审批决策**、**521 行 Hub/PA-Hub/Launcher 日志**以及 **3,269 个 `projects/` 子目录**。

审计结论集中在两方面：

1. **Trace 暴露出的真实系统与工程问题**：
   - **测试与评估污染严重失控**：`~/.equaxis/projects/` 中 **3,266 / 3,269（99.91%）** 的目录为测试/评估脚本写入的垃圾目录（共 **11.51 MB / 9,561 个文件**，仅 `2026-12-14` 当天即新增 **972 个**）；4 次 E2E 测试（`equaxis-e2e-bridge-*`）还直接污染了真实 `~/.equaxis/hub/hub.log`；`equaxis-agent` 项目的 259 个遥测会话中有 **247 个（95.4%）为零轮次测试空跑**。
   - **Hub 启动旧锁回收频次偏高与客户端竞态并发**：`hub.log` 36 次启动中有 **17 次触发 `stale_lock_reclaimed`（47.2%）**，12 次记录正常 `daemon_stopped`（该计数包含异常退出遗留、桌面端热重启/多终端接管及历史锁未清理等多种情形，不能直接等同于进程崩退率）；`pa-hub/hub.log` 4 次启动中有 **3 次回收旧锁（75%）**；同时记录 **18 次 `http_request_failed`**（含审批并发过期 404 6 次、死会话 409 2 次、模型/鉴权 500/400 5 次）。
   - **Windows 工具链与沙箱路径高频踩坑**：124 个会话中工具失败 Top 项集中于受保护路径拦截（`node_modules/` 64 次）、WSL UTF-16LE 乱码错误（67 次）、Unix 命令缺失退出码 127（`rg`/`node`/`python` 共 42 次）、`edit` 陈旧文本匹配失败（39 次）及跨目录写导致 `checkpoint_failed`（9 次）。
   - **上游鉴权与模型稳定性故障**：会话共出现 **91 次 `stopReason=error`（2.46%）**、**16 次 `aborted`（0.43%）**、**23 次纯空回复（`stopReason=stop` 且无文本无工具，全部发生于 DeepSeek 系列，占 0.62%）**，错误集中在 Provider Key 脚本失败（17 次）、本地网关 `127.0.0.1:3425` `ECONNREFUSED`（12 次）、上游 502/503（26 次）。
   - **历史会话样本 Compaction 零记录与非原子写入隐患**：2026-12-14 采样窗口内 124 个会话 **Compaction 次数为 0**（最大单文件体积达 4.05 MB / 1,744 行；是否触发 Compaction 取决于单轮真实上下文 Token 占用与触发阈值，不能单凭磁盘行/体积推论失效），另存在 1 处崩溃导致的 **12,214 字节 `\x00` 损坏行**。

2. **Trace / 可观测性体系自身十大结构性短板（2026-12-14 基线）**：
   - `Desktop -> Hub -> Pi CLI -> Swarm Worker -> Subagent` 链路多处断链（`Desktop`/`Hub` 未生成传播 `traceId`，`swarm-manager.mjs` 与 `swarm.ts` 误读不存在的 `EQUAXIS_SPAN_ID`）；
   - JSONL 轮转与清理策略碎片化（`events.jsonl` 单项上限 5 MB×5=25 MB 且无 TTL，`l1-decisions.jsonl` / `hooks-log.jsonl` / `subagents/events.jsonl` / `board.jsonl` / `checkpoints` / `sessions` 均无轮转与 GC）；
   - `equaxis-reliability-state` 每轮全量快照写入，占全量会话 **26.87% 行数 / 4.42% 字节**（近期会话 **28.16% 行数 / 6.16% 字节**）；
   - `persistMinLevel="info"` 截断造成 `provider_request`/`tool_exec_start` 等 `debug` 事件丢失，留下大量“无头配对半事件”；
   - 错误分类与上下文吞吐丢失（`checkpoint_failed` 吞掉异常详情，`turn_end` 未记 `stopReason`/`errorClass`，`l1-decisions.jsonl` 缺少 `decision` 与 `traceId`）；
   - `projects/remove`、`config.json`、`models.json`、`auth.json` 变更完全缺乏审计日志；
   - `diagnostics-bundle.ts` 扫描不存在的 `~/.equaxis/logs` 与 `~/.equaxis/telemetry`，导致诊断包漏收所有真实日志；
   - `packages/observability/paths.mjs` 与 `packages/protocol/equaxis-paths.mjs` 路径解析优先级分裂，且 `tests/helpers/isolated-home.mjs` 漏设 `EQUAXIS_HOME`；
   - 子系统埋点重复与命名错误（`subagent_subagent_*` 双前缀、`abort_requested` 双重触发）；
   - Desktop 端缺失运行态 Trace Timeline、错误聚合、L1/L2 审计与 Hub 状态面板。

---

## 二、全景数据盘点

### 2.1 `~/.equaxis/` 根目录磁盘与目录资产总览

| 目录 / 文件 | 占用大小 (MB) | 文件数 | 角色与现状说明 |
| :--- | ---: | ---: | :--- |
| `agent/` | 40.945 | 209 | 含 `sessions/`（32.04 MB）、`models.json`、`auth.json` 等 |
| `projects/` | 16.143 | 9,637 | **3,269 个目录**：仅 3 个真实项目目录，其余 **3,266 个为测试污染** |
| `backups/` | 11.555 | 4 | 历史备份 zip 与修复备份快照（`repair-2026-12-14T13-30-50-277Z`） |
| `session-index.sqlite*` | 10.219 | 3 | 主库 6.121 MB + WAL 4.067 MB + SHM 0.031 MB（WAL 未主动 checkpoint） |
| `skills/` | 0.447 | 41 | 用户级技能包 |
| `launcher/` | 0.197 | 9 | 启动器脚本与 `launcher.log`（37.1 KB） |
| `hub/` | 0.034 | 5 | Hub 控制面状态、`hub.log`（30.7 KB）、`hub.state.json`、`hub.lock` |
| `desktop-settings.json` 等配置 | 0.012 | 5 | `config.json`、`desktop-projects.json`、`desktop-ui-state.json` 等 |
| `pa-hub/` | 0.003 | 5 | PA-Hub 控制面日志（2.39 KB）与状态 |
| `teleport/` | 0.001 | 2 | 会话跨机迁移状态/锁 |
| **合计** | **79.56** | **9,920** | **非测试无效目录占比极高** |

### 2.2 两个核心真实项目 Telemetry 与 Runtime 明细

| 观测维度 | `my-text-equaxis-7218e04ef6ce` | `equaxis-agent-6588837a3335` |
| :--- | :--- | :--- |
| `telemetry/events.jsonl` 体积 / 行数 | **3,104,436 B**（2.96 MiB / 3.10 MB），**5,746 行** | **1,167,591 B**（1.11 MiB / 1.17 MB），**2,910 行** |
| JSON 解析错误行数 | 0 | 0 |
| 时间跨度 (UTC) | `2026-12-05T13:13` .. `2026-12-14T12:38` | `2026-12-03T15:45` .. `2026-12-14T13:32` |
| 唯一 `traceId` / `sessionId` | 41 / 28 | 335 / 259 |
| 含 `spanId` / 含 `parentSpanId` 条目 | 3,972 (69.1%) / 1,912 (**33.3%**) | 776 (26.7%) / 202 (**6.9%**) |
| 按 `level` 分布 | `info`: 4,606 · `debug`: 1,077 · `error`: 48 · `warn`: 15 | `info`: 2,513 · `debug`: 345 · `error`: 30 · `warn`: 22 |
| 按 `kind` 分布 | `llm`: 1,869 · `lifecycle`: 1,202 · `tool`: 1,081 · `policy`: 864 · `custom`: 494 · `sandbox`: 135 · `prefix`: 91 · `approval`: 10 | `custom`: 1,445 · `lifecycle`: 682 · `llm`: 491 · `tool`: 138 · `policy`: 89 · `prefix`: 36 · `sandbox`: 17 · `approval`: 12 |
| 主要来源 Top 5 (`source`) | `reliability` (3,670)、`harness-panel` (1,468)、`sandbox` (151)、`memory` (94)、`prefix-stability` (91) | `reliability` (809)、`harness-panel` (656)、`memory` (288)、`task-todos` (243)、`intent-gate` (154) |
| 无 `session_shutdown` 会话 / 0 轮会话 | 23 / 3（共 28 会话） | **166 / 247**（共 259 会话） |
| `prefix-stability.json` 体积 | 5,306 B（91 次 `prefix_stability` 事件，含 3 次跌至 0.0009–0.0011） | 6,533 B（36 次 `prefix_stability` 事件） |
| `runtime/approvals/l1-decisions.jsonl` | **128,245 B**，**640 行**（`medium`: 477、`low`: 120、`blocked`: 38、`high`: 5；无 `traceId`/`decision`） | **1,967 B**，**10 行**（`low`: 6、`medium`: 4；无 `traceId`/`decision`） |
| `runtime/swarms/default/` | `board.jsonl` 26,053 B（15 条，seq 1..15，无 `traceId`）；`roster.json` 9,680 B（7 成员，累计 `$0.3761`，`coordinator` 费用 `0`） | 无 |

**`events.jsonl` 体积构成 Top 贡献事件（以 `my-text-equaxis` 为例）**：
- `reliability:tool_allowed`：818 条，**630.4 KB**（均长 789 B，最大 1,243 B）
- `reliability:turn_end`：783 条，**598.9 KB**（均长 783 B，最大 948 B）
- `reliability:tool_result`：856 条，**510.1 KB**（均长 610 B）
- `reliability:turn_start`：790 条，**256.9 KB**（均长 333 B）
- 仅上述 4 类事件即占 `my-text-equaxis` 3.10 MB 事件流的 **65.8%**；而在 `equaxis-agent` 中，单是各扩展在 `session_start` 阶段盲写的状态事件（`session_start` 257、`memory_status` 254、`task_store_loaded` 243、`intent_gate_injected` 154、`code_graph_status` 128、`ast_tools_started` 120、`goal_state_loaded` 115、`wiki_status` 115、`protocol_tools_started` 107、`refine_status` 104）合计 **1,493 条（占总事件 51.3%）**，直接膨胀了项目日志。

### 2.3 `~/.equaxis/agent/sessions/**/*.jsonl` 全量会话审计

| 指标 | 全量统计结果 | 备注与异常特征 |
| :--- | :--- | :--- |
| `.jsonl` 文件总数 / 总体积 | **124 个文件** / **32.04 MB**（33,595,270 B） | 分布于 15 个工作区目录（含 1 个临时测试目录） |
| 总行数 / JSON 解析错误 | **12,954 行** / **1 行损坏** | 1 处 `12,214 B` 全 `\x00` NUL 字节行（异常断电/未原子刷盘） |
| `Compaction` / `Branch` 次数 | **0** / **0** | 最大单文件达 **4,052.4 KB（1,744 行）** 仍未触发压缩 |
| Assistant 消息总数 | **3,704 条** | `toolUse`: 3,314 (89.47%) · `stop`: 283 (7.64%) · `error`: 91 (**2.46%**) · `aborted`: 16 (**0.43%**) |
| 纯空停止率 (`stopReason=stop` 且无文本无工具) | **23 / 3,704（0.62%）** | 100% 发生于 `openai-inprior/deepseek-v4-*`（`hasThinking=false, types=[]`） |
| `equaxis-reliability-state` 自定义记录 | **3,481 条** / **1,486,279 B（1.42 MB）** | 占全量行数 **26.87%**（字节 4.42%）；在含该记录的 113 个会话中占 **28.10% 行**；2026-12 月会话占比 **28.16% 行（6.16% 字节）**，单条 `p50=447 B / max=877 B` |
| 主力模型分布 Top 5 (按消息/切换计数) | `openai-inprior/gpt-5.5` (1,530) · `deepseek/deepseek-v4-flash` (1,069) · `magpie/deepseek/deepseek-flash` (444) · `magpie/auto/deepseek-v4.1-flash` (218) · `openai-inprior/gpt-5.6-sol` (200) | — |

**Assistant 侧异常 Top 分布（共 107 次非正常结束，已脱敏）**：
1. **API Key 鉴权脚本解析失败**：17 次（自定义上游 A 14 次、`openai-inprior` 3 次，外部脚本返回错误导致鉴权失败）
2. **本地端口连接被拒**：12 次（`Connection error.: connect ECONNREFUSED 127.0.0.1:3425`）
3. **上游网关 502/503 错误**：26 次（含 `Upstream access forbidden` 10 次、`Upstream request failed` 8 次、OpenResty 502 HTML 3 次、503 `upstream failed` 3 次、502 `upstream failed` 2 次）
4. **用户/框架中断与超时**：18 次（`Operation aborted` 12 次、`Aborted after 1 retry attempt` 2 次、`This operation was aborted` 2 次、`stream_timeout` 2 次）+ `Request timed out` 3 次 + `terminated` 2 次
5. **服务端限流/过载**：10 次（`Our servers are currently overloaded`）
6. **HTTP 401 / 404**：2 次（401 无响应体 1 次；404 `Model "gpt-5.6-sol" is not supported...` 1 次）

**工具失败 Top 10（`role=toolResult, isError=true`，已脱敏）**：
1. `bash` 受保护路径拦截 `node_modules/`：**64 次**（另 `.env` 6 次、`*.key` 7 次）
2. `bash` WSL UTF-16LE 乱码错误（`wsl: ... localhost NAT ...` / BIOS 虚拟化未启）：**67 次**（53 + 14）
3. `edit` 陈旧行匹配失败（`STALE_EDIT_OLD_TEXT_MISSING` 29 次 + `AMBIGUOUS` 10 次）：**39 次**
4. `bash` 无输出非零退出码（exit 2 26 次 + exit 1 14 次）：**40 次**
5. `bash` Unix 工具链缺失退出码 127（`rg` 22 次、`node` 12 次、`python` 8 次）：**42 次**
6. `write`/`bash` 疑似明文密钥拦截（`possible raw secret in tool arguments`）：**20 次**（13 + 7）
7. `bash` 超时（30s ACP guardrail 6 次 + 20s 5 次）：**11 次**
8. `bash` 拒绝高危审批（`high-risk action denied by user`）：**6 次**
9. `bash` Git 无交互凭据失败（exit 128）：**5 次**
10. `bash` 跨盘符路径 `cd /test/equaxis-fullstack` 不存在：**6 次**

### 2.4 Hub / PA-Hub / Launcher 日志盘点

| 日志文件 | 体积 / 行数 | 核心统计与异常事实 |
| :--- | :--- | :--- |
| `~/.equaxis/hub/hub.log` | 30.7 KB / 208 行 | 非 JSONL 纯文本格式（`[ts] [LVL] event json`）。`daemon_started`: **36**、`daemon_stopped`: **12**、**`WARN stale_lock_reclaimed` (`dead_pid`): 17 次（47.2%）**、`WARN http_request_failed`: **18 次**（`POST /approvals/resolve` 404 6 次、`ESESSIONDEAD` 409 2 次、`EMODELFAILED` 500 2 次、`EAUTHREQUIRED`/缺失 Key 4 次、`Unknown provider` 500 1 次等）、`managed_session_started`: 47（其中 **4 次为 `AppData\Local\Temp\equaxis-e2e-bridge-*` E2E 测试写入**）。 |
| `~/.equaxis/pa-hub/hub.log` | 2.39 KB / 19 行 | `daemon_started`: 4、**`WARN stale_lock_reclaimed`: 3 次（75%）**、`warm_pool_ready`: 7、`managed_session_started`: 5。 |
| `~/.equaxis/launcher/launcher.log` | 37.1 KB / 294 行 | 含 **51 行非结构化裸文本**（npm/vite stderr 直接混入）。发生 **4 次 `npm error code EBUSY`**（Electron 运行时锁住 `desktop/node_modules/electron/dist/icudtl.dat` 与 `debug.log` 导致 `npm install` 退出码 `4294963214`）及 **1 次 Vite 构建失败**。 |

### 2.5 `~/.equaxis/projects/` 3,269 个目录精准画像与测试泄漏定位

对 `C:\Users\<USER>\.equaxis\projects\` 全部 **3,269 个目录（16.14 MB / 9,637 文件）** 逐一盘点：
- **真实用户工作区目录仅 3 个**（占 **4.63 MB / 76 文件**）：`my-text-equaxis-7218e04ef6ce`、`equaxis-agent-6588837a3335`、`<USER>-f31f91cbe5b4`（用户家目录会话）。
- **测试/评估污染垃圾目录高达 3,266 个（占 99.91% 目录数，11.51 MB，9,561 文件，含 118 个空目录）**：其中包括 **497 个 `telemetry/events.jsonl`（4.70 MB）**、**685 个 `l1-decisions.jsonl`（322 KB）** 与大量 `runtime/checkpoints/`、`runtime/swarms/`、`runtime/versions/`、`runtime/subagents/`；仅 `equaxis-sub-ws2-1qdent-52af08871650` 单目录即残留 **842.3 KB**（含 775.9 KB 失败子代理日志 `audit_*-attempt1.out`）。
- **时间趋势仍在持续恶化**：`2026-12-11`（623 个）→ `2026-12-12`（1,386 个）→ `2026-12-14`（**当天新建 972 个**，约相当于当天执行了 ~7 轮全套测试/评估）。

| 目录前缀画像 | 累计目录数 | 12-14 当天新增 | 内含典型污染文件 | 定位源码/测试文件与根因 |
| :--- | ---: | ---: | :--- | :--- |
| `appr-flow-l1-ws` + `sched-approval-ws` | **498** (249+249) | **158** (79+79) | `runtime/approvals/{l1-decisions.jsonl,requests/,decisions/}` | `scripts/eval-suites/schedule-approval.mjs`（仅 L314–359 局部设 `EQUAXIS_HOME`，前序基准用例未隔离） |
| `equaxis-skill-lifecycle-*` | **261** | **56** | `runtime/versions/skill/`, `telemetry/events.jsonl` | `tests/skill-lifecycle.test.mjs`（仅 L225 第 10 个用例设 `EQUAXIS_HOME`，L11/L108 的 8 个用例裸跑） |
| `equaxis-task-store-*` | **123** | **21** | `runtime/tasks/*.json`, `runtime/goals/goal-state.json` | `tests/task-store.test.mjs`（仅 L295–300 局部设 `EQUAXIS_HOME`，前 3 个用例裸跑） |
| `repo` / `workspace` / `ws` | **278** (106+104+68) | **68** (29+23+16) | `runtime/{hooks-log.jsonl,swarms/,checkpoints/}`, `telemetry/` | 多测试以 `path.join(tmp, "repo"/"workspace"/"ws")` 建子目录且未调用 `withIsolatedHome`（如 `tests/hooks-runtime-wire.test.mjs`、`tests/checkpoint-fallback-write.test.mjs`、`tests/hub-daemon-managed-cursor.test.mjs` 等） |
| `companion-m13-*` / `m20-*` / `m18-*` / `test-*` | **217** | **70** | `companion/`, `runtime/approvals/` | `tests/companion-m13.test.mjs`、`companion-m20.test.mjs`、`companion-m18-pwa-diff.test.mjs`、`companion.test.mjs`（全文件零 `EQUAXIS_HOME` 隔离） |
| `goal-state-test-*` | **105** | **35** | `runtime/goals/goal-state.json` | `tests/goal-state.test.mjs`（全文件零隔离） |
| `equaxis-sub-ws2-*` + `equaxis-subagent-*` | **248** | **49** | `runtime/subagents/{events.jsonl,artifacts/}`, `runtime/isolated/` | `tests/subagent-runtime.test.mjs`（L572 未隔离）、`subagent-executor.test.mjs`、`subagent-state-store.test.mjs`、`subagent.integration.test.mjs` |
| `equaxis-hub-swarm-*` / `swarm-*` / `coord-*` / `default-math-*` / `eq-ownership-*` / `equaxis-board-unread-*` / `equaxis-cli-swarm-*` / `equaxis-wt-*` | **360+** | **~70** | `runtime/swarms/`, `runtime/worktrees/`, `telemetry/events.jsonl` | `tests/swarm-lifecycle.test.mjs`、`swarm-rpc-rollback-and-diagnostics.test.mjs`、`swarm-auto-and-discovery.test.mjs`、`swarm-roster-worktree.test.mjs`、`swarm-subagent-wave5.test.mjs` |
| `equaxis-approval-*` / `equaxis-e2e-*` | **195+** | **~70** | `runtime/approvals/`, `runtime/goals/` | `tests/approval-flow.test.mjs`、`approval-queue.test.mjs`、`e2e-approval-schedule-matrix.test.mjs`、`desktop/tests/approval-schedule-e2e.test.mjs` |
| `eq-roadmap-*` / `eq-accept-*` / `eq-wave*` / `eq-hint-*` | **200+** | **~110** | `runtime/{checkpoints,refine,tasks,handoffs,tool-outputs}/`, `telemetry/` | `tests/task-acceptance.test.mjs`、`automation-tools.test.mjs`、`long-task-orchestration-wave4.test.mjs`、`compaction-memory-wave3.test.mjs`、`complex-code-intel-wave2.test.mjs`、`code-intelligence.test.mjs` |
| `hygiene-*` / `code-index-test-*` / `equaxis-skill-install-*` / `equaxis-shadow-*` / `equaxis-sandbox/ckpt/guard/hardened-*` / `equaxis-trace-prop-*` / `equaxis-services-test-*` | **500+** | **~100** | `runtime/tool-outputs/`, `runtime/shadow-checkpoints/`, `telemetry/` | `tests/code-intelligence.test.mjs`、`code-index.test.mjs`、`skill-install.test.mjs`、`shadow-checkpoint-bridge.test.mjs`、`sandbox-kernel.test.mjs`、`observability-kernel.test.mjs`、`desktop/tests/agent-bridge.test.mjs` 等 |

> **全局统计**：在扫描的 **331 个** `tests/`、`desktop/tests/`、`scripts/eval-suites/` 文件中，仅 **60 个** 引用了 `withIsolatedHome` 或 `EQUAXIS_HOME`，多达 **197 个** 使用 `mkdtempSync`/`tmpdir` 的测试文件完全未配置隔离环境；更严重的是 `tests/helpers/isolated-home.mjs` 自身仅设置 `HOME`/`USERPROFILE`/`PI_CODING_AGENT_DIR`，**并未设置 `EQUAXIS_HOME`**，导致即便调用了 `withIsolatedHome` 的测试在触发 `packages/observability/paths.mjs` 时仍直接穿透到宿主机 `C:\Users\<USER>\.equaxis\projects\`！

---

## 三、Trace 暴露出的真实运行与工程问题 Top 7

1. **P0 — 测试隔离双层击穿导致宿主机状态库长期污染**
   - **量化证据**：`~/.equaxis/projects/` 中 3,266/3,269 为测试目录；`hub.log` 含 4 次 E2E 测试记录；`equaxis-agent-6588837a3335` 含 247 个零轮次测试空会话；`agent/sessions/` 混入 `--C--Users-<USER>-AppData-Local-Temp-equaxis-rt-settings-*` 目录。
   - **源码定位**：`tests/helpers/isolated-home.mjs:7-13` 缺少 `EQUAXIS_HOME` 与 `EQUAXIS_E2E_HOME`；`packages/observability/paths.mjs:121-124` 仅读取 `env?.EQUAXIS_HOME` 后直接回退 `os.homedir()`，完全忽略 `env.HOME` / `env.USERPROFILE`；197 个测试文件及 `scripts/eval-suites/schedule-approval.mjs` 未全面隔离。

2. **P0 — Hub Daemon 旧锁回收频次偏高（47.2%–75%）及控制面状态竞态**
   - **量化证据**：`hub.log` 36 次启动仅 12 次记录正常 `daemon_stopped`，**17 次（47.2%）** 触发 `stale_lock_reclaimed`；`pa-hub/hub.log` 4 次启动 **3 次（75%）** 回收旧锁（该数字合计数同时包含异常退出遗留、热重启/多端切换接管及历史锁残留，不可直接等价为进程崩溃率）。HTTP 请求失败 18 次，含 6 次 `POST /approvals/resolve` 404（待批已超时或失效）及 4 次 `ESESSIONDEAD`/`EMODELFAILED`（子进程已死但客户端仍发请求）。
   - **源码定位**：`src/hub-daemon/daemon-lifecycle.mjs` 与 Desktop 退出/热更新链未能优雅关闭 detached daemon；`src/hub-daemon/managed-sessions.mjs:115-121` 在早期曾将无 API Key 错返回 HTTP 500（12-08 记录），后已收敛为 `EAUTHREQUIRED` 400。

3. **P0 — Windows 工具链与沙箱边界高频撞墙（占会话工具失败 75%+）**
   - **量化证据**：工具失败集中为 `node_modules/` 受保护写入（64 次）、WSL 未就绪输出 UTF-16LE 乱码（67 次，日志中呈现不可读控制字符）、bash 缺 `rg`/`node`/`python` 报错 127（42 次）、`edit` 失配（39 次）、跨目录写 `D:/tmp/...` 触发 `checkpoint_failed`（9 次）。
   - **源码定位**：`src/harness/session-state.mjs:270-300` 对跨出 `projectRoot` 的写入尝试创建快照失败；Windows 工具执行前缺少对 `wsl` 不可用/编码解码（UTF-16LE）的适配与 `rg`/`python` 能力探针提示。

4. **P1 — 上游模型鉴权脚本脆性、502/ECONNREFUSED 与 DeepSeek 空回复**
   - **量化证据**：91 次会话 `error` 中，外部 Key 解析脚本失败 17 次、本地代理 `127.0.0.1:3425` 拒连 12 次、502/503 上游失败 26 次；另有 **23 次 `stopReason=stop` 且完全无文本、无 thinking、无 toolCall 的静默空停**，100% 集中在 `openai-inprior/deepseek-v4-*`。
   - **源码定位**：Pi 流式响应处理对 `stopReason="stop"` 但 `content=[]` 的空包未触发自动重试或异常标注，直接按成功结束透传给用户。

5. **P1 — 历史样本 Compaction 零记录与崩溃写损风险**
   - **量化证据**：124 个历史采样会话（含单文件 4.05 MB / 1,744 行记录）在采样期内 **`compaction` 记录数为 0**；`2026-08-21` 会话文件第 248 行残留 **12,214 字节 `\x00` 填充损坏行**。
   - **口径说明**：会话文件总体积/行数与真实上下文 Token 占用并非严格线性等价（高比例来自工具结果 JSON 与状态条目），因此是否触发 Compaction 仍需结合上下文窗口占比与设定阈值核验；另外会话文件增量追加需完善异常截断与自愈校验。

6. **P1 — 扩展埋点竞态、状态不同步与前缀缓存抖动**
   - **量化证据**：`my-text-equaxis` 与 `equaxis-agent` 中每次用户中止均在 5–12 ms 内连续写入 2 条 `abort_requested`（`abort_signal` + `agent_settled`）；`swarms/default/roster.json` 中 `coordinator` `costUsd=0` 且 `state` 滞留 `working`；`prefix_stability` 在 `toolCount` 变化（19→24→18）时稳定度从 `1.0` 断崖跌至 `0.0009–0.0011`。
   - **源码定位**：`.pi/extensions/reliability-harness.ts:323,326-332` 在 `agent_end` 提前调用 `resetRun()` 清空了 `abortRecordedForRun` 标志，紧接着 `agent_settled` 再次调用 `recordAbortOnce()` 形成双写；`src/swarm/swarm-manager.mjs:234-247` 仅同步 worker 费用未回填 coordinator 会话文件费用。

7. **P2 — 启动器更新与 Electron 进程文件锁冲突**
   - **量化证据**：`launcher.log` 记录 **4 次 `npm error code EBUSY`**（`icudtl.dat` / `debug.log` 被占锁），导致依赖同步非零退出（`4294963214`）。

---

## 四、Equaxis Trace / 可观测性体系自身十大不足剖析

| 编号 | 缺陷类别 | 现状与量化实证 | 源码精确位置 |
| :---: | :--- | :--- | :--- |
| **1** | **全链路分布式追踪多处断链** | Desktop 发起会话/Prompt、Hub 转发 RPC 时均未生成/透传 `EQUAXIS_TRACE_ID`；`swarm.ts` 与 `swarm-manager.mjs` 误读不存在的 `EQUAXIS_SPAN_ID`（协议规范为 `EQUAXIS_PARENT_SPAN_ID`）；`board.jsonl`、`l1-decisions.jsonl`、`hub.log` 零 `traceId`。实测 `events.jsonl` 仅 **33.3%**（`my-text-equaxis`）与 **6.9%**（`equaxis-agent`）含 `parentSpanId`。 | `packages/protocol/telemetry.mjs:19-23`、`src/swarm/swarm-manager.mjs:196-199`、`.pi/extensions/swarm.ts:249`、`src/hub-daemon/managed-sessions.mjs` |
| **2** | **日志轮转与生命周期清理体系割裂** | 仅 `events.jsonl`（5 MB×5=25 MB）与 `hub.log`（1 MB×3=3 MB）有字节轮转且**均无按天/TTL 清理**；`l1-decisions.jsonl`（已达 128 KB）、`hooks-log.jsonl`、`subagents/events.jsonl`、`board.jsonl`、`runtime/checkpoints/`、`runtime/tool-outputs/`、`agent/sessions/`、`launcher.log` **全部无大小上限与自动 GC**。 | `packages/observability/store.mjs:39-40`、`src/approval-queue.mjs:191-205`、`src/subagent-state-store.mjs:71-77`、`src/swarm/board-store.mjs` |
| **3** | **`equaxis-reliability-state` 每轮全量膨胀会话日志** | 每个 `turn_end` 无条件全量 `appendEntry` 写入 `mode/mission/costWarnedThresholds` 等完整状态，占全量 124 个会话 **26.87% 行数（3,481/12,954 行），字节占比 4.42%（1.42 MB / 32.04 MB）**，近期会话达 **28.16% 行数 / 6.16% 字节**（单文件多达 524 条）。 | `.pi/extensions/reliability-harness.ts:47,307`、`src/harness/session-state.mjs:170-189` |
| **4** | **`persistMinLevel="info"` 截断造成半边事件与启动噪声** | 2026-12-08 起 `info` 过滤掉 `debug` 级 `provider_request`、`tool_exec_start`、`tool_exec_end(ok)`，却保留 `info` 级 `provider_response` 和 `error` 级 `tool_exec_end`，造成请求/响应断配对；同时 8 个扩展每次 `session_start` 各写一条 `info` 状态，致 `equaxis-agent` 产生 1,493 条无效启动噪声（51.3%）。 | `src/extension-runtime-services.mjs:17,46-62`、`.pi/extensions/harness-panel.ts:345,393,408`、`.pi/extensions/{memory,task-todos,code-graph,ast-tools,goal-state,doc-wiki,protocol-tools,refine}.ts` |
| **5** | **错误归因缺失与异常吞噬** | `snapshotToolCheckpoint` `catch` 吞掉错误栈与目标路径，致 9 次 `checkpoint_failed` 仅有 `{ toolName }`；`turn_end` 未透传 `stopReason`/`errorClass`/`httpStatus`；`provider_response` 仅记 `httpStatus`，导致会话 JSONL 中 17 次 Key 错、12 次 `ECONNREFUSED`、26 次 502/503 在 `events.jsonl` 中**完全不可见**；`l1-decisions.jsonl` 缺少 `decision` 结论枚举与 `sessionId`。 | `src/harness/session-state.mjs:297-299`、`.pi/extensions/reliability-harness.ts:306`、`.pi/extensions/harness-panel.ts:368-377`、`src/approval-queue.mjs:195-202` |
| **6** | **配置、模型与项目列表变更审计完全盲区** | `projects/remove`（`removeProjectsFromRegistry`）、`projects/add`、`config.json`、`models.json`、`auth.json`、`desktop-settings.json` 变更均无任何结构化审计事件，唯一可追溯历史反而是修复脚本留下的 `config.json.before-repair-20261213.bak`。 | `desktop/src/main/desktop-runtime/project-session-handlers.ts:140-161`、`desktop/src/main/projects-service.ts`、`desktop/src/main/model-config-service.ts` |
| **7** | **`DiagnosticsBundle` 日志采集路径与真实架构脱节** | `collectRecentLogs()` 写死扫描 `~/.equaxis/logs` 与 `~/.equaxis/telemetry`（两者在磁盘上**根本不存在**），导致用户点“导出诊断包”时 `recent-logs.txt` 漏掉全部真实核心日志（`hub.log`、`pa-hub/hub.log`、`launcher.log`、项目级 `telemetry/events.jsonl`），仅兜底写入几行冷启动耗时。 | `desktop/src/main/diagnostics-bundle.ts:288-312` |
| **8** | **路径解析器多套并存且语义分裂** | `packages/observability/paths.mjs:121-124` 仅识别 `EQUAXIS_HOME` 后直接调用 `os.homedir()`，而 `packages/protocol/equaxis-paths.mjs:82-116` 按 `EQUAXIS_HOME -> EQUAXIS_E2E_HOME -> HOME -> USERPROFILE -> os.homedir()` 解析，导致测试隔离和自定义 `env` 传参行为严重不一致。 | `packages/observability/paths.mjs:121-124`、`packages/protocol/equaxis-paths.mjs:82-116`、`desktop/src/main/settings/shared.ts:11-32` |
| **9** | **子系统事件重复拼接与双轨冗余** | `subagent-engine.ts:267` 在转调时二次拼接 `subagent_` 前缀，与 `subagent-runtime.mjs` 自带前缀叠加产生 `subagent_subagent_queued/started/failed`；`reliability` 与 `harness-panel` 对工具/Turn 双轨埋点但无头 Worker 不加载 `harness-panel`，使 747/856（87.3%）工具调用缺失 `provider_request`/`tool_exec` 维度。 | `.pi/extensions/subagent-engine.ts:267`、`src/subagent-runtime.mjs:363-833`、`.pi/extensions/reliability-harness.ts` vs `harness-panel.ts` |
| **10** | **桌面端人类可读诊断与 Trace 面板极度贫瘠** | `DeveloperTab` 仅展示 `StartupTraceSection`（6 阶段冷启动耗时）与 Doctor 汇总计数；`StorageTab` 仅展示目录体积且“清理日志”只清单个项目遥测，**不清理 `hub.log`/垃圾项目目录**；桌面端完全没有实时/历史 Trace Timeline、错误分类聚合榜、L1/L2 审批记录与 Hub 健康面板。 | `desktop/src/renderer/components/settings/StartupTraceSection.tsx`、`DeveloperTab.tsx`、`desktop/src/main/settings/storage.ts:199-256` |

---

## 五、分优先级整改清单（P0 / P1 / P2）

### 5.1 P0（立即修复：止血测试污染、修复诊断包盲区与核心链路断链）

| 编号 | 整改项 | 目标改动文件 | 具体策略设计 | 预期收益 |
| :--- | :--- | :--- | :--- | :--- |
| **P0-1** | **彻底封堵测试与评估脚本对宿主机 `~/.equaxis/` 的隔离穿透** | `tests/helpers/isolated-home.mjs`<br>`packages/observability/paths.mjs`<br>`scripts/eval-suites/schedule-approval.mjs`<br>及 Wave 2 漏隔离测试（见第六章清单） | 1. `isolated-home.mjs` 增加 `EQUAXIS_HOME = homeDir` 与 `EQUAXIS_E2E_HOME = homeDir`（注意 `resolveUserHomeDir` 将 `EQUAXIS_HOME` 视为用户主目录根并自动拼接 `.equaxis`，切勿设为 `equaxisDir` 以免双层嵌套 `.equaxis/.equaxis`）；<br>2. `packages/observability/paths.mjs` 统一复用 `resolveUserHomeDir`（`#protocol/equaxis-paths`），尊崇 `EQUAXIS_HOME`/`EQUAXIS_E2E_HOME`/`HOME`/`USERPROFILE`；<br>3. 为所有创建临时工作区的测试统一在 `before`/`beforeEach` 或 `t.after` 启用文件级 `withIsolatedHome(t)`（严禁仅包住单个用例），**并增加 CI 门禁断言测试跑完后宿主机 `~/.equaxis/projects/` 目录数零增长**。 | 消除 99.9% 测试垃圾目录写入（阻断每日近千个目录与数 MB 无效 I/O），保护 `hub.log` 与 `equaxis-agent` 真实遥测纯净度。 |
| **P0-2** | **修复 `DiagnosticsBundle` 真实日志收集盲区** | `desktop/src/main/diagnostics-bundle.ts` | `collectRecentLogs()` 改为采集：`<equaxisHome>/hub/hub.log`、`<equaxisHome>/pa-hub/hub.log`、`<equaxisHome>/launcher/launcher.log`，以及当前活跃 `cwd` 通过 `listTelemetryCandidateDirs()` 解析出的 `events.jsonl` 尾部（各脱敏限行限字节）。 | 让桌面端“导出诊断包”首次具备真实排障价值，覆盖 Hub/Launcher/Agent 全部现场。 |
| **P0-3** | **打通 `Desktop -> Hub -> Pi CLI -> Swarm -> Subagent` 全链路 Trace 透传** | `desktop/src/main/hub-daemon-client.ts`<br>`src/hub-daemon/control-plane.mjs`<br>`src/hub-daemon/managed-sessions.mjs`<br>`src/hub-daemon/pi-rpc-backend.mjs`<br>`.pi/extensions/swarm.ts`<br>`src/swarm/swarm-manager.mjs`<br>`src/approval-queue.mjs` | 1. Desktop 请求头注入 `x-equaxis-trace-id` / `x-equaxis-parent-span-id`；<br>2. Hub `/sessions/ensure`、`/sessions/prompt`、`/swarms/add` 记录并透传 `EQUAXIS_TRACE_ID` 与 `EQUAXIS_PARENT_SPAN_ID` 到 Pi RPC 子进程与 `hub.log`；<br>3. 修复 `swarm.ts:249` 与 `swarm-manager.mjs:198` 误读 `EQUAXIS_SPAN_ID` 的 Bug，统一改用 `TRACE_ENV_KEYS.PARENT_SPAN_ID`；<br>4. 为 `board.jsonl`、`l1-decisions.jsonl` 补充可选 `traceId`、`spanId`、`sessionId` 字段。 | 实现从桌面端用户点击到 Subagent 工具执行的全链路 Trace 串联（`parentSpanId` 覆盖率从 6.9%–33% 提升至 >90%）。 |
| **P0-4** | **修复 `abort_requested` 双写与 `checkpoint_failed` 错误吞噬** | `.pi/extensions/reliability-harness.ts`<br>`src/harness/session-state.mjs` | 1. 将 `agent_end` 的 `resetRun()` 延迟到 `agent_settled` 末或保留 run abort 去重状态至 `agent_settled` 完成；<br>2. `snapshotToolCheckpoint` `catch (err)` 记录 `error` 摘要（脱敏）与脱敏相对路径，`tool_result`/`turn_end` 写入 `stopReason`、`errorClass`、`httpStatus`。 | 消除重复 Abort 告警，定位 100% `checkpoint_failed` 与模型请求失败根因。 |

### 5.2 P1（高优先级：止损磁盘膨胀、收敛噪声事件与补齐审计治理）

| 编号 | 整改项 | 目标改动文件 | 具体策略设计 | 预期收益 |
| :--- | :--- | :--- | :--- | :--- |
| **P1-1** | **治理 `equaxis-reliability-state` 每轮全量写放大** | `.pi/extensions/reliability-harness.ts`<br>`src/harness/session-state.mjs` | 改为 **Dirty-Diff / 节流快照 + 终态复核** 策略：构造后 `reset(state)` 建立首轮基线，默认仅当核心字段变化或每 N 轮（如每 5 轮）写盘，`flushIfDirty()` 在 `agent_end`/`agent_settled`/`session_shutdown` 重新比对完整序列化 JSON 保证 `completed`/`aborted`/成本制动终态必落盘。 | 预期减少会话 `.jsonl` 行数 **20%–26%**（对应磁盘字节收益约 **3%–6%**，并消除终态漂移）。 |
| **P1-2** | **消除 `persistMinLevel` 断头事件与启动状态噪声** | `src/extension-runtime-services.mjs`<br>`.pi/extensions/harness-panel.ts`<br>`.pi/extensions/{memory,task-todos,code-graph,ast-tools,goal-state,doc-wiki,protocol-tools,refine}.ts`<br>`.pi/extensions/subagent-engine.ts` | 1. 扩展启动横幅事件（`memory_status`、`task_store_loaded`、`code_graph_status` 等）统一降级为 `level: "debug"`（仅在异常或状态异常时发 `warn`/`error`）；<br>2. `provider_request`/`tool_exec_start` 与 `provider_response`/`tool_exec_end` 对齐采样级别或由 `reliability` 统一记录带 `durationMs`/`httpStatus`/`errorClass` 的单条完整终态事件；<br>3. 修复 `subagent-engine.ts:267` 双重 `subagent_subagent_*` 前缀。 | 降低无效启动日志 >50%，消除配对事件断链与事件名冗余。 |
| **P1-3** | **统一全系统 JSONL 轮转与 TTL 自动清理（GC）** | `packages/observability/store.mjs`<br>`src/approval-queue.mjs`<br>`src/hooks-engine.mjs`<br>`src/subagent-state-store.mjs`<br>`src/swarm/board-store.mjs`<br>`src/hub-daemon/state-storage.mjs` | 1. 将 `l1-decisions.jsonl`、`hooks-log.jsonl`、`subagents/events.jsonl` 统一迁入带上限的 `createRotatingJsonlStore`（如默认 2 MB×3）；<br>2. 为 `events.jsonl` 归档与 `runtime/checkpoints/`、`runtime/tool-outputs/` 增加启动期惰性 TTL 清理（如默认保留 14 天 / 上限 50 MB）；<br>3. 增加 `launcher.log` 1 MB 上限截断轮转与结构化行格式，并在 Desktop `StorageTab` 提供“一键清理孤立/过期测试项目目录”按钮。 | 杜绝长期运行后 `l1-decisions.jsonl`、`checkpoints/`、`tool-outputs/` 无限增长。 |
| **P1-4** | **补齐核心配置与项目注册表变更审计** | `desktop/src/main/desktop-runtime/project-session-handlers.ts`<br>`desktop/src/main/desktop-runtime/settings-ops.ts`<br>`desktop/src/main/model-config-service.ts` | 写入统一安全审计流 `~/.equaxis/audit/config-audit.jsonl`（受 `createRotatingJsonlStore` 保护且强制脱敏），记录 `projects/add`、`projects/remove`、`config.json`、`models.json`、`auth.json`（仅记录 provider 变更类型，绝不记明文密钥）与 `desktop-settings.json` 关键变更的 `timestamp`、`actor`、`action`、`diffKeys`。 | 解决 `config.json` 被改写或项目被移除后“无案可查”的盲区。 |
| **P1-5** | **修复由 Trace 暴露出的运行时真实缺陷** | `desktop/src/main/hub-daemon-client.ts` & `src/hub-daemon/daemon-lifecycle.mjs`<br>LLM 流响应解析与 `packages/sandbox/`<br>`src/swarm/swarm-manager.mjs` | 1. 排查并收敛 Hub `stale_lock_reclaimed` 偏高（47.2%，含异常退出、热重启/多端切换接管与历史锁残留）的退出清理钩子与 Desktop 关窗/升级前等待；<br>2. 针对 DeepSeek 空回复（`stopReason=stop` 且 `content=[]`）增加自动重发或显式标注 `errorClass="empty_stop"`；<br>3. Windows `wsl` 输出强制按 UTF-16LE（检测 NUL 间隔字节）解码后再入日志，避免 67 次乱码污染；<br>4. 修复 `roster.json` 中 `coordinator` 费用同步为 0 的漏计；<br>5. 核查长会话自动 Compaction 在上下文窗口与阈值条件下的实际触发行为，并增加会话 JSONL 末尾 `\x00` 损坏行自愈裁剪。 | 直接降低线上失败率与不可诊断黑盒故障。 |

### 5.3 P2（体验与可观测性跃升：桌面端面板与 OTLP 生态强化）

| 编号 | 整改项 | 目标改动文件 | 具体策略设计 | 预期收益 |
| :--- | :--- | :--- | :--- | :--- |
| **P2-1** | **建设桌面端“运行诊断与 Trace 观测台”** | `desktop/src/renderer/components/settings/system/DeveloperTab.tsx`<br>新增 `RuntimeTraceSection.tsx` 及主进程只读查询 RPC | 在保留 `StartupTraceSection` 的基础上，新增：**① 最近异常与失败聚合榜**（401 / `ECONNREFUSED` / 工具失败 / `checkpoint_failed` Top N）；**② 会话/Turn Trace 瀑布视图**（按 `traceId` 串联 Turn → LLM → Tool → Approval → Subagent 耗时）；**③ Hub / PA-Hub 健康状态、僵死锁历史与 `l1-decisions` 只读审计表**；**④ 垃圾测试项目目录一键扫描清理**。 | 让人类开发者无需翻找多处分散 JSONL 即可 10 秒定位问题。 |
| **P2-2** | **统一标准化错误分类字典（`errorClass`）** | `packages/protocol/telemetry.mjs`<br>`src/hub-daemon/managed-sessions.mjs`<br>`.pi/extensions/reliability-harness.ts` | 约定跨层统一枚举 `errorClass`：`auth_missing`、`auth_401`、`upstream_5xx`、`rate_limit_429`、`network_econnrefused`、`model_not_found`、`empty_stop`、`tool_validation`、`sandbox_blocked`、`user_abort`、`timeout`，所有 `error` 事件强制携带。 | 实现 CLI、Hub、Desktop 三端错误聚合口径 100% 一致。 |

---

## 六、Wave 2 优先修复：导致 `~/.equaxis/projects/` 污染的测试文件清单

按 `2026-12-14` 单日及历史累计泄漏量排序，建议 Wave 2 按以下优先级批量统一接入 `withIsolatedHome(t)`（修复 `tests/helpers/isolated-home.mjs` 同步注入 `EQUAXIS_HOME` 后一键替换）：

1. **Tier 1（单文件日泄漏 20–160 目录，最优先）**：
   - `scripts/eval-suites/schedule-approval.mjs`（累计 498 个 / 单日 158 个；仅局部设 `EQUAXIS_HOME`，需在入口/出口统一隔离）
   - `tests/skill-lifecycle.test.mjs`（累计 261 个 / 单日 56 个；L11/L108 `workspace()` 缺隔离）
   - `tests/task-store.test.mjs`（累计 123 个 / 单日 21 个；L38 `makeTmp()` 缺隔离）
   - `tests/companion-m13.test.mjs`（累计 105 个 / 单日 35 个；全文件缺隔离）
   - `tests/goal-state.test.mjs`（累计 105 个 / 单日 35 个；全文件缺隔离）
   - `tests/subagent-runtime.test.mjs`（累计 96 个；L571–572 `equaxis-sub-ws2-*` 缺隔离且遗留 842 KB 产物）
2. **Tier 2（累计 40–90 目录）**：
   - `tests/swarm-lifecycle.test.mjs`、`tests/swarm-rpc-rollback-and-diagnostics.test.mjs`、`tests/swarm-auto-and-discovery.test.mjs`、`tests/swarm-roster-worktree.test.mjs`
   - `tests/companion-m20.test.mjs`、`tests/task-acceptance.test.mjs`、`tests/code-index.test.mjs`、`tests/skill-install.test.mjs`
   - `tests/subagent-executor.test.mjs`、`tests/subagent-state-store.test.mjs`、`tests/subagent.integration.test.mjs`
   - `tests/approval-flow.test.mjs`、`tests/approval-queue.test.mjs`、`tests/e2e-approval-schedule-matrix.test.mjs`
   - `tests/code-intelligence.test.mjs`、`tests/shadow-checkpoint-bridge.test.mjs`、`tests/sandbox-kernel.test.mjs`
3. **Tier 3（累计 7–40 目录及 E2E `hub.log` 污染源）**：
   - `tests/observability-kernel.test.mjs`（`equaxis-trace-prop-*` 缺隔离）、`tests/hooks-engine.test.mjs`、`tests/hooks-runtime-wire.test.mjs`、`tests/version-store.test.mjs`、`tests/checkpoint-fallback-write.test.mjs`
   - `tests/complex-code-intel-wave2.test.mjs`、`tests/compaction-memory-wave3.test.mjs`、`tests/long-task-orchestration-wave4.test.mjs`、`tests/swarm-subagent-wave5.test.mjs`、`tests/automation-tools.test.mjs`、`tests/companion.test.mjs`、`tests/companion-m18-pwa-diff.test.mjs`
   - `desktop/tests/approval-schedule-e2e.test.mjs`、`desktop/tests/checkpoint-plan-ui.test.mjs`、`desktop/tests/pa-fleet-manager.test.mjs`、`desktop/tests/agent-bridge.test.mjs`，以及向真实 `~/.equaxis/hub/hub.log` 写入 `equaxis-e2e-bridge-*` 的桌面端桥接 E2E 测试（核查 `EQUAXIS_HUB_STATE_DIR` 透传）。
4. **存量清理建议**：待上述隔离修补就绪并验证测试零泄漏后，在用户确认下可安全归档/清理 `~/.equaxis/projects/` 中除 `my-text-equaxis-7218e04ef6ce`、`equaxis-agent-6588837a3335`、`<USER>-f31f91cbe5b4` 外的 **3,266 个历史测试目录**，立即释放 **11.51 MB / 9,561 个碎文件**。

---

## 七、当前整改状态与验证追踪表（截至 2026-12-15）

下表对照第一至六章的 2026-12-14 历史审计基线，记录截至 **2026-12-15** 已落实的代码/测试/文档整改进度与尚未彻底完结的尾巴，严禁将历史基线误当作未修复现状或将未完成项写成“全部完结”：

| 审计条目 | 当前状态 | 核心修改落点与实证行为 | 对应回归与核查边界 |
| :--- | :--- | :--- | :--- |
| **P0-1 测试隔离与零污染** | **已落地（核心链路与真实 Worktree 验证通过）** | `packages/observability/paths.mjs` 已统一复用 `#protocol/equaxis-paths` 的 `resolveEquaxisHomeDir`；`tests/helpers/isolated-home.mjs` 已补齐 `EQUAXIS_HOME` / `EQUAXIS_E2E_HOME` 并清理 `EQUAXIS_AGENT_DIR`；Wave 2 主要漏隔离测试与评估脚本已接入，宿主机 `~/.equaxis/projects/` 维持仅 3 个受保护目录（含真实 Git Worktree 共享遥测场景回归）。 | `tests/equaxis-paths-and-migration.test.mjs`、`tests/observability-kernel.test.mjs`；全套 `npm test` + `npm --prefix desktop test` 跑完后核对宿主机目录增量严格为 0。 |
| **P0-2 `DiagnosticsBundle` 与 OTLP 外发脱敏** | **阶段性已落实（按三种模式约束，待实机验证）** | `desktop/src/main/diagnostics-bundle.ts` 从 `hub/hub.log`、`pa-hub/hub.log`、`launcher/launcher.log` 与项目 `telemetry/events.jsonl` 有界尾读并双重正则脱敏；`packages/observability/otlp.mjs` 的 `enforceOtlpRedactionMode()` 保留显式 `"preview"` 预览级别，将 `"disabled"` 及非法值强制升为 `"full"`；显式正文采集字段始终 `"full"` 脱敏；Desktop `exportOtlpTraces` 开启正文采集时将整个导出请求升至 `"full"`。`spanToOtlpJson` 对 `span.name`、`events[].name`、`equaxis.source`、`equaxis.session.id` 同步兜底脱敏；指定未命中 `traceId` 或无 Trace `push` 返回 `ok: false, spanCount: 0`，根 Span 固定 `"equaxis.task"`。 | `desktop/tests/diagnostics-bundle.test.mjs`、`tests/observability-kernel.test.mjs`（本机 HTTP Collector 测试）、`desktop/tests/observability-center.test.mjs`（**边界**：受控单测使用可控 `fetchImpl` 桩与合成数据，真实外部 OTLP Collector 实机链路待签收）。 |
| **P0-3 全链路逐轮 `traceContext` 传播** | **已落地（受控 LLM 流真实 Pi 循环验证）** | `packages/observability/{span,bus}.mjs` 支持 `setTraceContext({ reset })` 与 `rebindActiveSpanTrace`；`src/hub-daemon/rpc-trace-coordinator.mjs` 与 `src/harness/trace-router.mjs` 联动，以严格校验的 `/equaxis-trace` 命令（`source === "extension"` 且 `disposition === "handled"`）在空闲同步 `/equaxis-trace clear` 与运行中前置 `/equaxis-trace queue <behavior> <msgHash> <traceId|none>`（统一空文本摘要）；`enqueueRemote` / `dropRemote` 只要派发命令即无条件置脏 `remoteTraceDirty = true`，回执超时/失败时再标记 `remoteQueueUncertain = true`，后续空闲同步 `syncIdleTrace` 据此强制发送 `/equaxis-trace clear-queue` 并重校准（仅在各自 RPC 成功后清零对应标志），彻底防止回执超时后误命中过期 `syncedTraceKey`；在 Pi 1.8.0 `turn_start -> message_start(user)`（跳过 `system` 消息）按 `steer > followUp` 原地重绑。 | `tests/hub-lifecycle-wave3.test.mjs`（受控 LLM 流的真实 `@earendil-works/pi-agent-core` `runAgentLoop` + `reliabilityHarness` 多轮复测，含 `queue`/`drop` 回执超时强制 `clear-queue` 与重同步 A、无 Trace 空闲隔离）、`tests/observability-kernel.test.mjs`。 |
| **P0-4 `abort_requested` 去重与 `checkpoint_failed` 错误上下文** | **已落地** | `.pi/extensions/reliability-harness.ts` 将 `resetRun()` 推迟到 `agent_settled` 收尾后，消除双写 `abort_requested`；`src/harness/session-state.mjs` 在 `snapshotToolCheckpoint` `catch` 记录脱敏错误与相对路径。 | `tests/trace-observability-eval-regression.test.mjs`。 |
| **P1-1 Harness 状态节流、含密钥首任务激活与重试/中止终态收敛** | **已落地（含 `abortRetry()` 分支识别与密钥首任务验证）** | `src/harness/session-state.mjs` 对 `mission`/`costWarnedThresholds` 浅拷贝防活引用共享；`updateMissionFromPrompt` 对含密钥首任务经 `redactSensitiveValue`（兜底 `"[redacted task]"`）脱敏激活不滞留 `idle`；`reactivateMissionForRun`、`settleMissionOnAgentSettled` 与 `resolveEffectiveSettledAborted` 结合 `isAssistantEntryOmittedInBranch`（`context_edit(replacement: null)`）及 `session_compact_failed` 将退避 `abortRetry()` 精确收敛为 `aborted`，保持重试耗尽与 compaction 失败为 `failed`；`createStatePersistController` 未初始化跳过收紧为严格匹配扩展未初始化错误消息。 | `tests/trace-observability-eval-regression.test.mjs`（覆盖重试成功、耗尽、退避 `abortRetry()`、含密钥首任务、Compaction 失败/续跑与严格错误上抛）。 |
| **P1-2/P2 观测面板、锚点防转移与跨项目来源隔离** | **已落地（后端与受控 React Hooks 调度单测覆盖；Electron 实机待验）** | 公共归属与白名单清洗抽离至 `desktop/src/main/observability/shared.ts`（`MAX_EVENTS_SAFETY_CAP = 200000`，白名单覆盖 24 个规范字段）；`allProjects` 聚合候选包含授权主项目（含已注册项目）与 `scratch-sessions`，且 `detectSharedTelemetryDirectory` 在 Worktree/外部共享 `rootDir`/多项目目录严禁放行未授权未知来源事件/Trace/回归/快照；非 `h:` 锚点主 `runId` 固定首事件指纹 `~<6hex>` 防轮转后转移并保留 `legacyRunIds`（含 `h:` 晚 Span 兼容），截断前标记 `hasSiblingRuns` 阻止裸 `traceId` 误命中；`saveTraceRegressionCase` 验证来源唯一属于当前项目并按项目独立限容；`deleteTraceRegressionCase` 写索引前核验全部快照归属；前端经 `activeCwdRef` + 单调 `reqSeqRef` 隔离异步请求与跨项目残余。 | `desktop/tests/observability-center.test.mjs`（**边界**：含主进程读盘、受控 `fetch`、SSR 与真实 React Hooks 状态调度单测，尚不含 Electron 实机窗口点击）；**待后续 P2/实机**：继续细拆 `TraceRegressionPanel.tsx` 子视图、统一跨端 `errorClass` 与 Electron 实机端到端签收。 |
| **Windows 终端、多窗格工作台与 PA 世代/互斥隔离** | **阶段性已落实（受控单测覆盖；实机/公网待签收）** | 终端：`outputCursor` 单调增量 + `collapseSameRowConptyRedraw` + 线性行状态机 `markCrossRowCursorJumps`（前导 `\n` 无条件置 `crossedNewline = true`，换行递增 `currentRow`，覆盖 `H/f/d`、`[23]J`、`A/B/E/F` 默认 1）+ 按物理行与 `\r` 分片状态机 `applyCursorJumpLineBoundaries`（`\r` 后纯 SGR 如 `\x1b[0m` 只追加样式不抹除前序报错）；分屏：`pruneLeafPreservingIds` + `clampSplitRatioForSize` + `computeSplitAriaBounds`（统一 `Math.round` + `[0, 100]` 钳制，586px 锁定 `59..59` 且 `200..2000px` 含 588px/600px 恒满足 `min <= now <= max`）；PA（`pairing.ts`/`config-helpers.ts` 已拆分）：`NodeSocketTarget` 绑定 `(ws, epoch, nodeId)`、**仅 Node 侧**（`startNodeConnection`/`scheduleNodeReconnect`/断连清理）直接调用 `rtcBridge.closeAll(...)`，`scheduleNodeReconnect`/`scheduleClientReconnect` 递进新世代、冻结命令快照回调、`autoStartIfConfigured`/`pairClaim` 纳入 `nodeOpSeq`/`clientOpSeq` 互斥与 `snapshotBuildSeq` 单调序。 | `desktop/tests/terminal-win-helpers.test.mjs`、`desktop/tests/split-layout.test.mjs`、`desktop/tests/pa-fleet-manager.test.mjs`（**边界**：均基于受控 mock WebSocket / `fetch` / React dispatcher 单测）；**待签收**：真实 ConPTY 宿主会话录制、Electron 实机交互、线上 Relay 与 Android 真机蜂窝网切换压测。 |
