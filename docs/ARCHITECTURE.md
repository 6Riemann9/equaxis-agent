# Equaxis 架构设计

## 设计目标

Equaxis 解决的不是“如何再写一个聊天机器人”，而是“如何把一个具备完整工具能力、行为带概率性的 Coding Agent，变成可治理、可隔离、可审计且支持桌面端/CLI 双端一致运行的工作台”。

Pi Kernel（`@earendil-works/pi-coding-agent`）负责通用智能与会话交互，Equaxis 负责微内核能力与确定性治理。二者通过 Pi Extension API 与标准化 `#protocol` 契约保持清晰边界，Pi 升级模型或工具时无需重写核心主循环。

## 总体分层与四包微内核

自 v0.6 起，Equaxis 核心基础设施从早期单仓脚本收敛为四个低耦合内部包（通过 `package.json#imports` 子路径映射暴露），并由 `scripts/check-arch-deps.mjs` 做静态 AST 门禁护航：

```text
  #protocol (packages/protocol/*)        ── 零内部依赖：SandboxSpec / MemoryPort / Telemetry / Permission / Secrets / PathSafety
       ▲             ▲             ▲
       │             │             │
   #sandbox      #memory    #observability  ── 仅单向依赖 #protocol/*，彼此零交叉导入
       ▲             ▲             ▲
       └─────────────┴──────┬──────┘
                            │
        应用编排层 (`src/` + `.pi/extensions/` + `scripts/`)
                            │
                            ▼
     桌面与原生加速 (`desktop/` + `crates/equaxis-native/`)
```

- **`#protocol` (`packages/protocol/*`)**：跨层单一权威契约——`sandbox-spec.mjs`、`memory-port.mjs`、`telemetry.mjs`、`permission.mjs`（6 档权限策略与 `RISK`）、`secrets.mjs`（统一凭据检测/脱敏规则）与 `path-safety.mjs`（路径段校验与递归 `lstatSync` 符号链接解析）。
- **`#sandbox` (`packages/sandbox/*`)**：5 层隔离执行器（`host` / `worktree` / `os-sandbox` / `container` / `ssh`）、DNS Pinning 出网代理（`network-proxy.mjs`）、`CheckpointStore` 与 `StaleEditGuard`（`workspace-guard.mjs`）、进程树回收（`process-tree.mjs`）以及 Rust 原生沙箱桥（`windows-sandbox.mjs`）。
- **`#memory` (`packages/memory/*`)**：纯 Node ESM 四层文件式记忆栈（`MEMORY.md`、`notes/`、`wiki/`、`transcripts/`），彻底移除早期的 Python 桥接进程，实现零外部数据库依赖的 `memory_20250818` 六命令与离线 Dreaming。
- **`#observability` (`packages/observability/*`)**：工作区级 `TelemetryHub` 事件/Span 总线、`createRotatingJsonlStore`、分级 `redactWithStats`、GenAI OTLP/HTTP 导出器与可插拔 `DoctorRegistry`。

## 运行链路

```text
用户输入（CLI / RPC / Equaxis Desktop）
   │
   ▼
Pi Kernel 1.3.0
   │ before_agent_start：静态治理提示词 -> 技能块 -> 尾段动态记忆/意图 -> prefix-stability 观测
   ▼
Pi Agent Loop（LLM 规划）
   │ tool_call：输入校验 -> policy.mjs & #protocol/permission 硬门禁 -> StaleEditGuard / Checkpoint
   ▼
Harness / Sandbox ── blocked / denied ──► 向 Pi 返回 block + reason
   │ allowed / HITL approved
   ▼
受控工具执行（read / write / edit / #sandbox bash|powershell / memory / ...）
   │ tool_result
   ▼
TelemetryHub（events.jsonl 轮转 + OTLP）+ Pi 分支状态（equaxis-reliability-state）
```

Memory 与 Sandbox 扩展并列运行在受治理扩展链中：所有模型工具调用都会经过 `reliability-harness.ts` 的 `tool_call` 前置检查与 `policy.mjs` 的凭据/受保护路径拦截。

## 为什么使用 Pi Extension

直接 fork 或改写 Pi 源码会产生高昂维护成本，也很难验证原始能力未被破坏。Pi Extension API 提供了稳定的无侵入切面：

- `before_agent_start`：分层追加稳定约束与动态上下文，不重写 Pi 原生系统能力。
- `tool_call`：真实工具执行前的最后一道确定性策略与权限模式门禁。
- `tool_result`：收集工具执行结果、修复反馈与延迟，并按元数据摘要入遥测流。
- `turn_start` / `turn_end`：驱动单轮调用上限与 Session Cost Brake 成本熔断。
- `session_start` / `session_tree` / `session_before_fork`：按会话分支隔离运行时状态与清理资源。
- `registerCommand`：把治理、记忆、沙箱、图谱与桌面控制台集成进 Pi 命令面板。

## 状态与遥测存储

Equaxis 运行期产生两类核心可观测数据：

1. **分支状态**：通过 `pi.appendEntry("equaxis-reliability-state", data)` 写入当前 Pi 会话树，切分支时不串扰旧分支计数器与审批状态。
2. **统一遥测流（`#observability`）**：通过 `TelemetryHub` 持久化至 `resolveTelemetryRoot()` 解析目录——默认为项目全局 `~/.equaxis/projects/<repo-slug>/telemetry/events.jsonl`（若设置 `observability.storage: "workspace"` 则写入 `.pi/runtime/telemetry/events.jsonl`），按文件大小自动轮转并默认执行全量凭据脱敏。

工具入参在进入遥测前会裁剪大段源码正文，只保留路径、行范围、字符数等元数据摘要，避免为了审计而泄露工作区源码或明文凭据。

## 故障语义

- `enforce` 模式下策略分类或路径校验发生异常时，默认 **fail-closed** 阻断危险写入/命令。
- 无交互 UI 且未配置允许队列时，需要人工审批的高风险操作一律拒绝；`plan` 模式由 `#protocol/permission` 与提示词双重强制只读。
- 单次审批仅批准当次工具调用，不自动扩大为会话级永久放行。
- 遥测写盘或 OTLP 上报失败仅记录诊断计数器，不阻断正常 Agent 工具闭环。

## 保留的 Pi 能力与 Desktop / Native 边界

- Equaxis 不重写 Pi 的模型目录、认证、会话文件、压缩与内置文件工具；随时可通过 `npm run pi:raw` 跳过所有项目扩展运行裸 `pi`。
- Electron 桌面端（`desktop/`）通过 `AgentBridge` 以 RPC 模式驱动 Pi，并通过 `paths.ts::importRepoModule` 按白名单按需复用根仓核心逻辑；重负载文件系统遍历、Git 查询、ConPTY 终端与 Windows Restricted Token 内核沙箱由独立 Rust 二进制 `crates/equaxis-native` 经 stdio NDJSON-RPC 承担。
