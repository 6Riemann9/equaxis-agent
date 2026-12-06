# Equaxis 记忆系统与 M14 会话全文检索

**适用版本**：Equaxis `1.5.0` · 纯 Node.js 实现（无任何 Python 依赖或外部进程桥接）

Equaxis 采用完全基于 Node.js 的本地双轨记忆与检索架构：由微内核包 `#memory`（[packages/memory/index.mjs](../packages/memory/index.mjs)）承担结构化长期记忆管理，并与桌面端 M14 引擎的 **SQLite FTS5 `trigram` 会话全文检索**协同工作，确保知识持久化、可溯源且严格隔离在本地隐私边界内。

---

## 1. 纯 Node.js 四层文件记忆架构（`#memory`）

长期记忆存储完全基于本地文件系统与纯 Node.js ESM 模块构建，核心规范由契约层 [memory-port.mjs](../packages/protocol/memory-port.mjs) 定义，并按以下 4 个层次组织：

| 层次 | 存储位置 / 载体 | 负责模块 | 核心职责 |
| --- | --- | --- | --- |
| **第 1 层：入口索引** | `MEMORY.md` | [store.mjs](../packages/memory/store.mjs) | 轻量级记忆总目录，保存核心指针、最近归纳摘要与主题导航 |
| **第 2 层：分类笔记** | `notes/` | [store.mjs](../packages/memory/store.mjs) | 按闭集类型落盘的结构化长期知识条目（支持增删改查与增量合并） |
| **第 3 层：概念图谱** | `wiki/` | [wiki-graph.mjs](../packages/memory/wiki-graph.mjs) | 维护实体关系、双向链接与跨话题概念交叉索引 |
| **第 4 层：对话转录** | `transcripts/` | [transcripts.mjs](../packages/memory/transcripts.mjs) | 保存历史回合压缩转录与原始事实溯源记录 |

### 闭集记忆类型与工具接口（`memory_20250818`）

在 `#protocol/memory-port` 中，所有持久化长期记忆严格限定在以下 4 种闭集类型（`MEMORY_TYPES`）：

- `user`：用户偏好、习惯、称谓与长期协作规范；
- `feedback`：用户明确给出的行为纠偏、风格指令或禁令；
- `project`：当前仓库架构、分支约束、环境条件与关键设计决策；
- `reference`：常用外部文档路径、命令规范与可复用技术参考。

扩展 `.pi/extensions/memory.ts` 通过 `validateMemoryCommandInput` 与 `assertMemoryPort` 对模型暴露兼容 `memory_20250818` 规范的 6 项原子命令（`MEMORY_COMMANDS`）：`view`、`create`、`str_replace`、`insert`、`delete`、`rename`，并受到 `MEMORY_LIMITS` 长度与配额约束。

---

## 2. 检索召回与后台 Dreaming 巩固

### 2.1 双语 BM25 + `sideQuery` JIT 召回

[retriever.mjs](../packages/memory/retriever.mjs) 实现纯本地零矢量库依赖的高效检索：

- **中英双语分词与 BM25 排序**：结合英文词干与中文切词对 `notes/`、`wiki/` 与 `MEMORY.md` 执行相关性评分；
- **`sideQuery` JIT 即时注入**：在每回合上下文组装阶段按当前任务相关性即时召回最匹配记忆片段（避免将整个历史记忆库全量塞入提示词）；
- **新鲜度感知（`memoryAge`）**：评估记忆条目的修改时间与陈旧度，提示模型核验早年项目记忆是否仍与当前代码一致。

### 2.2 三重门禁、四阶段 Dreaming 记忆巩固

[dreamer.mjs](../packages/memory/dreamer.mjs) 基于 `DREAM_DEFAULTS` 实现受控的记忆自整理（Dreaming）机制：

1. **三重触发门禁**：依次校验距上次整理的时间间隔、新增对话/事件积累阈值以及并发锁状态，防止高频重复梳理或并发写冲突；
2. **四阶段整理流程**：
   - **收集（Collect）**：扫描近期新增 `transcripts/` 与待归档笔记；
   - **归并（Consolidate）**：提取跨回合重复事实与纠正指令并入对应 `notes/`；
   - **剪枝（Prune）**：清理过时、冲突或被新事实替代的冗余记录；
   - **重建（Refresh）**：同步更新 `wiki/` 概念图谱与 `MEMORY.md` 入口索引。

---

## 3. M14 会话全文检索层（SQLite FTS5）

除长期项目记忆外，Equaxis v1.5.0 在桌面端引入了高性能 M14 会话全文检索层（[session-index.ts](../desktop/src/main/session-index.ts)、[session-index-fts.ts](../desktop/src/main/session-index-fts.ts) 与 [session-index-service.ts](../desktop/src/main/session-index-service.ts)），用于毫秒级检索海量历史对话与工具输出：

- **索引存储路径与零原生编译加载**：
  - 主索引库落盘于用户主目录 `~/.equaxis/session-index.sqlite`；
  - 通过 `loadNodeSqliteModule()` 动态调用 `createRequire("node:sqlite")` 使用 Node.js 内置 SQLite 引擎，无需外部编译模块；若极端受限环境中内置模块不可用，自动降级为同目录下的 `.json` 回退索引。
- **FTS5 `trigram` 架构与自动同步触发器**：
  - 在 `session-index-fts.ts` 中定义基于 SQLite **FTS5 `trigram`** 分词器的虚拟表及 `INSERT` / `UPDATE` / `DELETE` 自动同步触发器；
  - 单条会话提取的索引文本上限扩展至 `MAX_SEARCH_TEXT_LENGTH = 65_536`（64 KB），覆盖长对话与复杂代码块上下文。
- **`>= 3` / `< 3` 混合查询与 BM25 加权摘要**：
  - `buildFtsTrigramQuery` 根据查询串长度自动切换策略：长度 **`>= 3`** 字符时使用 FTS5 `trigram` `MATCH` 匹配并结合列权重执行 BM25 排序与 Snippet 上下文摘录；长度 **`< 3`** 字符（如 1–2 个汉字或短变量名）时自动回退至 SQL `LIKE` 精确子串检索，保证短词与代码片段 100% 可召回。
- **后台线程构建与增量监听**：
  - 单例 `SessionIndexStore` 通过 Node `worker_threads` 卸载启动 `session-index-worker.mjs` 在独立线程内完成会话 JSONL 扫描与入库；
  - 主进程对会话目录挂载 **`500ms` 防抖**的 `fs.watch` 监听器，会话写入、Rewind 回溯或 Fork 分叉后自动增量重建索引，全程不阻塞 Electron UI。

---

## 4. 隐私安全与存储隔离边界

- **路径越狱守卫（Path Jail）**：[paths.mjs](../packages/memory/paths.mjs) 与 [scanner.mjs](../packages/memory/scanner.mjs) 校验所有记忆文件的读写路径，严格锁定在目标项目/用户记忆根目录内，拦截 `..` 遍历与符号链接越狱。
- **自动凭据脱敏（Secret Redaction）**：[secrets.mjs](../packages/memory/secrets.mjs) 复用 `#protocol` 共享正则与规则集（[packages/protocol/secrets.mjs](../packages/protocol/secrets.mjs)），在任何内容写入长期记忆或转录前自动识别并脱敏 API Token、密钥串及连接凭据。
- **检索与持久化的隐私隔离**：M14 会话全文索引固定隔离保存在用户本地 `~/.equaxis/` 目录下，永不上传任何远端索引服务；未经过显式归纳的敏感工具原始输出不会自动污染项目长期 `MEMORY.md` / `notes/`。
