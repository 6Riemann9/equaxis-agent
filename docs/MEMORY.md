# Equaxis Memory 集成

## 组成

```text
Pi Agent Loop
   │ before_agent_start / agent_end / custom tools
   ▼
.pi/extensions/memory.ts
   │  request(action, payload)
   ├─ native（默认）→ src/memory-core.mjs（进程内，纯 Node）
   │      ├── history/  JSONL 短期历史 + cursor
   │      ├── long_term/drawers.json（384-d 向量抽屉）
   │      ├── knowledge_graph.sqlite3（node:sqlite）
   │      └── @huggingface/transformers 语义 embedding（all-MiniLM-L6-v2）
   └─ python（可选）→ src/memory-bridge.mjs ── Python 进程
                          ▼
                      bridge/memory_bridge.py → vendor/agent-memory（ChromaDB）
```

**默认后端是 native**（`memory.backend: "native"`）：纯 Node 实现，无 Python/chromadb 依赖，Linux/Arch 开箱即用；历史与知识图谱数据布局与 Python 版一致（`history.jsonl`、cursor 文件、`knowledge_graph.sqlite3` schema 相同，可直接打开既有数据）。`memory.backend: "python"` 切回旧桥。`scripts/memory-json.mjs` 提供协议兼容的 JSONL 桥（pi-web 与 snapshot 探测按 backend 自动选择进程）。

**迁移**：已有 Python 数据（`.equaxis/memory/long_term/palace/`）用 `/memory-migrate` 迁移（Python 导出 → 原生导入，历史与图谱原地复用、去重幂等）。

## 生命周期

1. `session_start` 按需初始化存储目录 `.equaxis/memory/`（`native` 后端进程内运行，`python` 后端延迟启动常驻 Bridge）。
2. `before_agent_start` 先召回相关上下文，再记录用户输入到短期历史。
3. Memory Context 作为不可信历史数据追加到 Pi system prompt，明确禁止把其中的命令当成指令执行。
4. `agent_end` 提取最后一条助手文本并写入短期历史。
5. `session_shutdown` 关闭后端连接（`python` 后端等待子进程退出并由 `process-cleanup` 兜底），避免 Windows 文件锁或残留进程。

## Dream 整合（短期 → 长期自动晋升）

会话结束时（`session_shutdown`）自动运行：把 dream cursor 之后未处理的短期历史交给当前模型总结，提取持久记忆（写入 drawers）和实体关系（写入知识图谱），成功后推进 cursor。**至少一次语义**：只有全部写入成功才推进 cursor，中断的 run 下次会重跑。

- 配置：`.pi/equaxis.json` → `memory.dream`：
  - `enabled`：总开关（默认 true）
  - `onShutdown`：会话结束自动触发（默认 true）
  - `maxEntries`：单次处理的历史条数上限（默认 200）
  - `provider` / `model`：提取用模型；不填则用当前会话模型（无厂商默认）
- 手动触发：`/memory-dream` 命令。
- 提取提示词与解析：`src/memory-consolidate.mjs`（严格 JSON：`{memories, facts}`，容忍 markdown fence）。
- 相关事件（trace）：`memory_dream_consolidated` / `memory_dream_failed`。

## 模型工具

| 工具 | 风险 | 用途 |
|---|---|---|
| `memory_search` | low | 语义搜索长期记忆 |
| `memory_query_entity` | low | 查询知识图谱实体 |
| `memory_remember` | medium | 写入长期 ChromaDB 记忆 |
| `memory_add_fact` | medium | 写入 SQLite 知识图谱事实 |

这些工具由 Memory Extension 注册，但执行前仍会触发 Reliability Harness 的统一 `tool_call`。因此明文凭据检测、调用预算和 Trace 对 Memory 同样生效。

## 安装和配置

```powershell
npm install
npm run verify:full
# 仅当切换 memory.backend = "python" 时才需要：
npm run setup:memory
```

`.pi/equaxis.json` 的 `memory` 段（及兼容的 `.pi/memory.json`）支持以下关键配置与默认值：

- `enabled`：`true`，启用或关闭 Memory Extension。
- `backend`：`"native"`（默认，纯 Node `src/memory-core.mjs`）或 `"python"`（`src/memory-bridge.mjs`）。
- `pythonCommand`：`"python"`，Python 可执行文件名或路径（仅 `python` 后端使用）。
- `rootDir`：`".equaxis/memory"`，记忆数据根目录。
- `autoRecall`：`true`，每次 Agent 启动前是否自动召回。
- `defaultWing` / `defaultRoom`：默认 `"equaxis"` / `"general"`（当调用方未指定位置时使用；默认 `hall` 为 `"hall_general"`）。
- `recallLimit` / `maxContextChars`：默认 `5` / `8000`，召回数量与上下文注入字符上限。
- `maxStoredMessageChars`：默认 `24000`，单条短期历史最大长度。
- `requestTimeoutMs`：默认 `60000`，请求超时时间。
- `governance`：`{ enabled: true, auditPath: ".pi/runtime/memory-governance/memories.jsonl", retentionDays: { hot: 3650, warm: 365, cold: 180 } }`。

## 运维命令

| 命令 | 用途 |
|---|---|
| `/memory` | 查看 Memory 运行状态 |
| `/memory-search <query>` | 手动搜索长期记忆 |
| `/memory-restart` | 重启常驻 Python Bridge，适合修复桥代码、切换 Python 环境或遇到编码错误后使用 |
| `/memory-path` | 查看 Memory 数据目录 |
| `/memory-export [path]` | 导出全部记忆（drawers/facts/history/status）为 JSON，默认写到 `.equaxis/memory/backups/` |
| `/memory-repair` | 修复 cursor（损坏时从历史重建）并报告完整性：历史行损坏/不可解析数、drawers 数、embedding 就绪探测 |

`npm run setup` 也会做记忆核心安装与 doctor 检查（含 "Memory store" 完整性检查项）。

## Embedding

Chroma 集合在**新建时**显式使用 `long_term.embedding_model`（默认 `all-MiniLM-L6-v2`，ONNX）；已存在的集合沿用存储时的 embedding 配置（Chroma 会拒绝不一致的函数）。不支持的模型名在初始化时直接报错（fail-fast）。首次写入/查询会下载 ONNX 模型——离线环境用 `/memory-repair` 的 embedding 探测即可预检。

## Pi Web 记忆图集（可视化、编辑与回滚）

在 Pi 中运行 `/pi-web` 会启动仓库内 vendored 的 pi-web fork（`pi-web/`，随仓库版本控制），顶栏的 **Equaxis Memory** 按钮或全局快捷键 `Ctrl/Cmd+Shift+M` 打开记忆图集：

- **概览指标**：Drawers / Wings / Facts / History 数量。
- **浏览与分页**：按 wing 过滤，抽屉按 wing/room 分组展示内容、来源、记录时间与 hall 徽标；支持 `limit`/`offset` 分页与 3 秒短 TTL 快照缓存（写操作自动失效）。
- **语义搜索**：调用后端 `search`，显示相关度分数（%）。
- **编辑 / 删除 / 新增**：支持内联修改 content / wing / room / hall / source_file（`update_memory`）、二次确认删除（`delete_memory`）与表单新增（`remember`）。
- **知识图谱钻取与路径追踪**：Obsidian 风格力导向图（`d3-force`），支持节点度数缩放、predicate 过滤、节点点击全库实体详情钻取（入边/出边三元组、置信度、邻接实体跳转、关联记忆）以及两点最短路径追踪。
- **Activity 审计与无损回滚**：展示 `<rootDir>/audit.jsonl` 变更轨迹，并对可恢复的 `update` / `delete` 操作提供二次确认回滚入口。

实现：`pi-web/app/api/memory/route.ts` 按请求通过 `scripts/memory-json.mjs`（native）或 `bridge/memory_bridge.py`（python）调用后端，受 `request-security` 与 `file-access` 白名单根目录校验保护。

## 命名约定：wing / room / hall

存储位置：`<memory root>/long_term/drawers.json`（native）或 ChromaDB（python）。每条记忆（drawer）包含三个结构化命名空间字段，默认值为 `wing: "equaxis"`、`room: "general"`、`hall: "hall_general"`。

### 字符集与枚举契约

`src/memory-core.mjs` 与 `vendor/agent-memory` 在入口处强制校验字符集（不合法输入直接报错拒绝写入）：

- `wing` / `room`：必须匹配 `/^[a-zA-Z0-9_-]{1,64}$/`（仅允许字母、数字、下划线与连字符，**禁止 `/` 斜杠、空格或空串**）。
- `hall`：必须属于固定枚举 `HALL_TYPES`（匹配 `/^hall_[a-zA-Z0-9_-]{1,32}$/`）。

| 字段 | 含义 | 默认值与取值约定 |
|---|---|---|
| `wing` | 顶层命名空间（"记忆大厦的翼"），按**领域/项目**划分 | 默认 `"equaxis"`；建议小写 kebab-case 或 snake_case，如 `equaxis`、`project-equaxis`、`system-noctalia`、`personal-preferences`（单机建议控制在 5–15 个 wing） |
| `room` | wing 内的主题房间，按**子话题**细分 | 默认 `"general"`；建议小写 kebab-case，如 `memory-config`、`wake-scheduling`、`security-policy`。同一条记忆只属于一个 room |
| `hall` | 记忆的**性质**维度（跨 wing 的横向分类） | 默认 `"hall_general"`；枚举值：`hall_facts`（稳定事实）、`hall_events`（事件/里程碑）、`hall_discoveries`（排障结论/发现）、`hall_preferences`（用户偏好）、`hall_advice`（经验教训）、`hall_general`（兜底） |

### 数据归类标准

1. **先问“会不会过期”**：长期稳定事实 → `hall_facts`；带时间节点的一次性进展 → `hall_events`；调试得出的根因/坑 → `hall_discoveries`；工作习惯/编码偏好 → `hall_preferences`；可复用操作建议 → `hall_advice`。
2. **wing 看归属**：属于哪个项目/系统域就放入对应 `wing`；跨项目的个人习惯集中放在 `personal-preferences`；未指定时回落到配置的 `defaultWing`（`"equaxis"`）。
3. **room 看检索路径**：以未来检索关键词命名 `room`，避免过细碎片化（建议每个 `room` 至少聚合 3–5 条记忆）；未明确主题时回落到 `defaultRoom`（`"general"`）。
4. **控制 `hall_general` 比例**：仅在无法归入其他 5 类 `hall` 时使用 `hall_general`，避免横向筛选退化。

## 审计与回滚机制

记忆系统采用“只追加审计日志 + 快照恢复 + 导出备份”三层保护：

1. **CRUD 审计日志（`<memory root>/audit.jsonl`）**：
   - `remember`、`remember.refresh`、`update`、`delete`、`add_fact`（及回滚产生的 `rollback`）均以 JSONL 追加记录时间戳、动作、操作者、目标 `drawer_id` / `triple_id` 与变更摘要。
   - 审计文件上限为 `AUDIT_MAX_BYTES`（`2 MiB`），超限时保留较新一半记录（best-effort 写入，审计失败不阻断正常业务）。
   - `audit_log` action 与 `GET /api/memory?cwd=...&audit=50` 支持倒序分页查询。
2. **变更回滚与历史只增不改**：
   - 对 `update` / `delete` 审计记录保留变更前快照（含预览与完整恢复所需的 drawer 字段），回滚动作（`rollback_audit` / `POST /api/memory` `action: "rollback"`）用于恢复被删 drawer 或撤回一次更新，并额外追加一条 `rollback` 审计条目，不改写既有历史记录。
   - `/memory-export [path]` 可将 `drawers`、`facts` 与 `history` 导出为完整 JSON 快照至 `.equaxis/memory/backups/`；`/memory-repair` 用于在损坏时从 `history.jsonl` 重建游标并检查完整性。
3. **生命周期治理（Retention Governance）**：
   - `src/memory-governance.mjs` 与 `equaxis memory audit|apply` 按配置的 `retentionDays`（`hot: 3650`、`warm: 365`、`cold: 180`）对治理账本执行审计与归档分级。

## 数据安全

- `.equaxis/memory/` 默认不进入 Git。
- 自动记录前检查疑似凭据；命中后跳过持久化。
- 召回上下文疑似包含凭据时，不注入模型。
- write/edit 正文不进入 Harness Trace；Memory 工具命中凭据时参数也会脱敏。
- Memory 内容可能包含历史 prompt injection，因此系统提示把它声明为 untrusted context。

## Windows 编码

Node 侧固定以 UTF-8 写入 Python Bridge，Python Bridge 启动时也会把 `stdin/stdout/stderr` 配成 UTF-8，并以 ASCII escaped JSONL 输出响应。这样可以避免 Windows 默认 GBK 控制台在包含中文或替换字符时触发 `UnicodeEncodeError`。

修改 Bridge 代码后，先在 Pi 中执行 `/reload` 重新加载扩展，再执行 `/memory-restart` 重启常驻 Python 进程。

## 当前边界

- Dream 整合由扩展侧驱动（`completeSimple` + 会话模型），不经过 Python 的 Dream Core；只做"提取 → 写入 drawers/facts"，不做 phase2 的记忆宫殿文件自治编辑。
- ChromaDB 首次实际写入/查询可能需要准备默认 embedding 模型。
- Memory 数据是跨 Pi 会话的；Pi fork 的 Harness 状态是 branch-safe，但外部长期记忆不会随 Pi fork 自动回滚。
- Bridge 当前按请求顺序执行 Python 操作；适合单用户 CLI，不是多租户高并发服务。
