# Equaxis Memory 架构（文件式记忆栈）

Equaxis `packages/memory/` 基于 Anthropic Engineering *《The components of agent memory》* 设计原则构建，采用纯 Node.js 原生 ESM 与本地 Markdown 文件系统：零 Python、零 ONNX、零向量数据库、零独立图数据库。

## 四层文件系统记忆栈

默认存储位置按仓全局隔离并锚定 Git 公共根（所有 worktree 自动共享，不污染工作区）：

```text
~/.equaxis/projects/<repo-slug>-<hash12>/memory/
├── MEMORY.md              # Layer 4: 导航索引（Session 启动加载，硬限 200 行 / 25 KB）
├── notes/*.md             # Layer 2: 任务期间沉淀的结构化笔记（YAML frontmatter 闭集 4 分类）
├── wiki/*.md              # Layer 3: Dreaming 编译产出的交叉引用 Markdown Wiki（[[wikilink]] / .md 链接）
├── transcripts/*.jsonl    # Layer 1: 按会话仅追加、自动凭据脱敏的交互 Ground Truth
├── .dream-state.json      # 离线 Dreaming 状态账本（上次运行时间、周期与统计）
└── .dream.lock            # 原子排他锁（O_EXCL + PID 存活 / 超时自愈）
```

> 可通过 `.pi/equaxis.json` 的 `memory.storage: "workspace"`（或显式 `memory.rootDir`）切换至工作区内目录。

## 闭集 4 类记忆（YAML Frontmatter）

所有笔记顶部 `<= 30` 行使用精简 YAML frontmatter 声明元数据：

| `type` | 语义 | 适用内容 |
|---|---|---|
| `user` | 用户画像与偏好 | 编码风格、响应语言、常用工作流偏好 |
| `feedback` | 纠正与行为规范 | 用户指出的避免事项、已验证有效的工作法 |
| `project` | 项目上下文与决策 | 进行中的重构目标、模块边界、发布约束 |
| `reference` | 外部资源指引 | 文档地址、外部追踪面板、共享仓库位置 |

## 单一模型工具：`memory`（`memory_20250818` 六命令）

`.pi/extensions/memory.ts` 收口为单一 `memory` 工具，直接映射 Anthropic 标准文件记忆命令：

| 命令 | 风险级别 | 说明 |
|---|---|---|
| `view` | `low`（Plan Mode 允许） | 查看目录两层列表，或带行号读取指定文件（支持 `view_range`；超 1 天附加陈旧提醒） |
| `create` | `medium` | 创建新笔记或 Wiki 页（内置路径牢笼与明文凭据拒写） |
| `str_replace` | `medium` | 唯一匹配原文替换（0 命中或多命中均拒绝并标出行号） |
| `insert` | `medium` | 在指定行号处插入文本 |
| `delete` | `medium` | 删除指定笔记或子目录（禁止删除根目录） |
| `rename` | `medium` | 重命名或跨子目录移动记忆文件 |

## Just-in-Time 检索与 `memoryAge` 新鲜度规则

1. **启动轻量索引**：`before_agent_start` 仅在已存在索引或笔记时注入 `<equaxis_memory>`，强制附带一条提示——*记忆只是过往线索而非实时真相，依赖前需核对当前代码与 Git 状态*。
2. **零 Embedding 检索**：`searchMemories` 对 `name`、`description`、`tags` 与正文执行中英双语词法/BM25 排序；`findRelevantMemories` 支持轻量 `sideQuery` 仅浏览标题摘要挑选最多 **5** 篇关联笔记，未配置或异常时自动降级为确定性词法检索。
3. **相对鲜度标签（`memoryAge`）**：超过 1 天的记忆自动标注 `N days ago` 与陈旧校验警告。

## 三门禁 · 四阶段离线 Dreaming

- **三道自动门禁**：距上次整合 `>= 24h`（`minIntervalHours`）且累积新会话 `>= 5` 个（`minNewSessions`），并成功获取原子 `.dream.lock` 后才在后台触发；亦可由用户运行 `/memory-dream` 立即触发（`/memory-dream --if-due` 按门禁触发）。
- **四个阶段**：
  1. **Orient**：盘点 `MEMORY.md`、笔记数量与 Wiki 断链。
  2. **Gather**：自 `transcripts/*.jsonl` 提取近期新增会话作为事实基准（Ground Truth）。
  3. **Consolidate**：执行可选轻量模型整合与确定性去重（完全重复笔记仅留最新一份，标记未锚定具体日历的相对日期表述）；整合期间严格禁止写入代码工作区。
  4. **Prune & Index**：按 `User / Feedback / Project / Reference / Wiki` 分组重建 `MEMORY.md`（保留 `<!-- equaxis:pinned:start -->` 置顶段），严格保证 `<= 200` 行与 `<= 25 KB`。

## 运维命令

| 命令 | 用途 |
|---|---|
| `/memory` | 查看记忆目录、笔记/Wiki 统计、索引占满度与健康探针 |
| `/memory-search <query>` | 执行本地中英双语词法检索 |
| `/memory-dream [--if-due]` | 立即或按门禁运行 4 阶段整理并重建 `MEMORY.md` |

## 安全护栏

- **严格路径牢笼**：`assertMemoryPathInside` 阻断 `..` 穿越、NUL 字节、盘符/UNC、NTFS ADS 流（`:`）、段尾点/空格以及符号链接/Junction 逃逸；`view`、状态统计、检索与图谱构建在目录未初始化时保持零磁盘写入副作用。
- **凭据硬阻断**：`src/policy.mjs` 与 `packages/memory/secrets.mjs` 双层拦截裸 API Key / Token / 私钥写入，并在记录 `transcripts/*.jsonl` 前自动脱敏。
- **Plan Mode 只读边界**：`desktop/src/main/permission-modes.ts` 仅放行 `memory` 工具的 `view` 命令，阻止所有变更命令。
