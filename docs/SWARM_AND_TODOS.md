# Equaxis 多代理协同（Swarm）与统一任务树（Todos）指南

**适用版本**：Equaxis `1.5.0` · 核心实现：[src/swarm/swarm-manager.mjs](../src/swarm/swarm-manager.mjs)、[src/task-store.mjs](../src/task-store.mjs)、[.pi/extensions/task-todos.ts](../.pi/extensions/task-todos.ts)

> 关联文档：[SANDBOX.md](SANDBOX.md) · [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md) · [DESKTOP_GUIDE.md](DESKTOP_GUIDE.md)

Equaxis 将 **多代理团队编排（Swarm）** 与 **防偏航 DAG 任务图（Todos）** 打通为同一套协同底座：Swarm 负责并发拆解工作并隔离文件系统改动，Task Store 负责以单源状态跟踪跨回合依赖与上下文防遗忘背诵（Recitation）。

---

## 一、Multi-Agent Swarm 协作架构

Swarm 由协调者（Coordinator）与若干专职 Worker 组成，所有状态与消息由 [src/swarm/swarm-manager.mjs](../src/swarm/swarm-manager.mjs) 与可扩展 `.pi/extensions/swarm.ts` 驱动，并同样可通过 Hub Daemon `/swarms*` 接口供桌面端实时观测与调度。

### 1. Worker 生命周期状态机

| 状态 | 含义 | 资源消耗与唤醒机制 |
| --- | --- | --- |
| `working` | 正在执行本轮工具调用或推理生成 | 活跃运行中 |
| `waiting` | 空闲休眠等待消息板通知 | **零 Token 消耗**；收到 `@<name>` 或 `@all` 时由 `swarm_wait` 即时唤醒 |
| `stopped` | 未驻留内存（例如进程重启恢复后） | 再次向该成员发消息时可重新拉起 |
| `killed` | 已被永久销毁并清理独立工作区 | 不可恢复；需在销毁前先合入或审阅其工作树产出 |

### 2. 核心调度原语（`swarm` / 消息板）

- **派生 Worker（`add`）**：
  - 支持单个具名角色（`name` + 明确边界的 `brief`）；
  - 支持同构并发池（`n` 参数自动生成 `<name>-1` .. `<name>-<n>`）或分片批处理（`tasks` 数组按切片分配独立目标）；
  - 支持 `fork: "<member>"`（或 `"coordinator"`）从已有上下文分叉派生；
  - 支持工作区模式：`inherit`（适合只读分析/审计）或隔离 `worktree`（独立 Git Worktree 副本，避免多 Worker 同时编辑同一文件冲突）。
- **消息板通信（`post_message` / `read_board` / `swarm_wait`）**：
  - 使用序号 `since` 增量拉取未读消息（`read_board`），使用 `@<name>` 点对点唤醒下一环同侪，仅在最终汇总或遇到阻塞时唤醒 `@coordinator`；
  - 闲置时调用 `swarm_wait` 挂起，严禁轮询空转。
- **动态模型切换与热熔断**：
  - 通过 `switchModel` 在保持 Worker 完整对话历史的条件下平滑切换底层模型（应对配额耗尽或按任务复杂度升降级）；
  - Swarm 全局受共享预算 `costBrake` 守卫约束，避免多个并发 Worker 失控消耗费用。
- **Worktree 审查与合入（`worktreeDiff` / `worktreeMerge`）**：
  - Coordinator 或审查者可在主分支不动的前提下检查特定 Worker 的 `worktreeDiff`，确认无误后通过 `worktreeMerge` 安全合并回目标工作树，随后再执行 `killWorker` 释放临时目录；冲突时 `worktreeMerge` 附带 `conflictReport`，并支持 `notifyOnConflict: true` 推送解决提示至公告板。

### 3. Worktree 冲突诊断与预检同步（`conflicts` / `sync`）

- **`swarm conflicts`（只读三方冲突诊断）**：底层经 `git merge-tree` 预检与临时目录 `git merge-file` 生成结构化冲突 hunk（`<<<<<<<` / `=======` / `>>>>>>>`，受文件数、hunk 数与字符上限约束），结合 `ownedPaths` 标注同侪路径所有权归属，并对 hunk 片段执行 `redactSecretText` 全量脱敏后产出 `resolutionPrompt`。该操作**零主分支与工作区副作用**，在权限策略中归类为只读低风险（可在 Plan Mode 下调用），对应 Hub 路由 `GET/POST /swarms/worktree/conflicts`。
- **`swarm sync`（预检优先的无损同步）**：支持 `strategy: "rebase"`（默认）或 `"merge"`，先执行临时脏提交 + `git merge-tree` 预检；检测到冲突或未授权脏树时立即拒绝执行，绝不改写 Worker 分支或遗留半 rebase 脏工作树。冲突结果附带 `conflictReport`，传入 `notifyOnConflict: true` 时向共享公告板发送 `@<worker>` 解决提示，对应 Hub 路由 `POST /swarms/worktree/sync`。

---

## 二、统一任务图与防偏航机制（Todos / Task Graph）

长程多步编码最常见的失效模式是“上下文压缩（Compaction）后忘掉剩余计划”或“同时在多个未完成任务间来回跳跃”。Equaxis 通过 [src/task-store.mjs](../src/task-store.mjs) 与 [.pi/extensions/task-todos.ts](../.pi/extensions/task-todos.ts) 消除这一问题：

### 1. 工具与交互命令

| 能力入口 | 用途 |
| --- | --- |
| `todo_write` | 创建或全量替换结构化任务清单（含状态、`owner`、`blockedBy` 依赖数组） |
| `task_update` | 增量更新单条任务状态（`pending` / `in_progress` / `completed` / `blocked`）、负责人或依赖关系 |
| `task_list` | 查询当前任务树、阻塞链与统计计数 |
| `/tasks` | CLI / TUI 2.0 内随时展开交互式任务树状态面板 |

### 2. DAG 环路防护、单写者纪律与持久化

- **拓扑防环校验**：写入或更新 `blockedBy` 时，任务存储引擎自动执行有向无环图（DAG）环路检测，拒绝产生相互死锁的循环依赖（如 `A -> B -> A`）。
- **单一 `in_progress` 约束**：同一 `owner` 在任一时刻只允许保持 **1** 个 `in_progress` 任务，强迫多步执行保持线性聚焦，完成后再认领下一条。
- **会话级持久化落盘**：任务状态统一持久化保存至用户隔离运行态目录 `~/.equaxis/projects/<slug>-<hash12>/runtime/tasks/<sessionId>.json`（不向外部工作区写入瞬态目录），重启或断线重连后任务图不会丢失。
- **压缩后末尾背诵（`<equaxis_active_tasks>`）与 `goal-state` 联动**：
  - 当对话发生 `compact` 或恢复会话时，系统自动在上下文尾部重新注入紧凑的 `<equaxis_active_tasks>` 摘要块，保证模型在长程后期依然紧盯剩余任务；
  - 若启用了 `goal-state` 扩展，任务列表状态与高阶目标状态机双向同步。

---

## 三、推荐实践工作流

1. 面对跨多个文件/模块的大型改动，先用 `todo_write` 拆解出带 `blockedBy` 依赖的阶段节点；
2. 对可并行开发的独立模块，通过 Swarm + 隔离 `worktree` 派生 Worker 并把对应任务 `owner` 分配过去；
3. 各 Worker 完成后经 `worktreeDiff` 与独立验证后 `worktreeMerge`，并在任务图中将对应条目推进到 `completed`。
