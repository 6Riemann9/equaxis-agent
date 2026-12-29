# Equaxis 本地状态存储、端口、环境变量与控制标签地图

> 权威路径解析源码：`packages/protocol/equaxis-paths.mjs`、`desktop/src/main/settings/shared.ts`、`src/hub-daemon/`、`src/pa-relay/config.mjs`。
> 配套文档：[GLOSSARY.md](../../GLOSSARY.md) · [DEV_PITFALLS.md](./DEV_PITFALLS.md) · [PROTOCOLS_MAP.md](./PROTOCOLS_MAP.md)

Equaxis 把所有运行态与用户级数据收敛到用户主目录 `~/.equaxis/`，让外部业务 Git 仓库保持干净。新增文件、端口、环境变量或内部控制标签前，先查这张总表，不要重复造名或跨进程裸写共享文件。

---

## 一、本地目录与持久化文件清单

### 1. 用户级根目录（`~/.equaxis/`，可通过 `EQUAXIS_HOME` 覆写）

| 路径 | 职责与内容 | 主写者 | 并发与写盘护栏 |
| --- | --- | --- | --- |
| `~/.equaxis/agent/settings.json` | 主会话默认模型（`defaultProvider` / `defaultModel`）与个人 `reviewRoutes`（`critic` / `challenge`） | CLI (`equaxis model`) / Desktop `model-config-service` | 原子写盘；首次运行从 `~/.pi/agent/` 无损迁移不覆盖已有目标 |
| `~/.equaxis/agent/auth.json` | 模型服务商凭据；Desktop 开启 Vault 时仅存 `${EQUAXIS_VAULT_KEY_<PROVIDER>}` 占位符 | `/login` / Desktop `credential-vault.ts` | `0o600`（POSIX）；严禁提交到业务仓库 |
| `~/.equaxis/agent/models.json` & `models-store.json` | 自定义网关与用户扩展模型目录 | 用户 / Desktop `model-config-service` | 原子写盘 |
| `~/.equaxis/agent/sessions/*.jsonl` | 完整对话树原文、Thinking 与工具 I/O（数据面） | Pi `SessionManager` / Desktop `session-rewind-fork.ts` | 本机 `0o600` 权限，不做破坏性脱敏以保恢复；Rewind 先写 `.bak` 再原子截断 |
| `~/.equaxis/agent/{skills,themes,extensions,prompts}/` | 用户全局技能、主题、自定义扩展与提示词模板 | 用户 / `skill-install.mjs` | 受 `skill-lifecycle` 门禁管理 |
| `~/.equaxis/magpie.json` | 独立 Magpie 网关配置（`baseUrl`、`apiKey` 或 Vault 占位符、`thinkingLevelMap`） | Desktop `model-config-service` / `provider.ts` | 启用 Vault 时禁写明文 Key；编辑对应 Provider 时与 `models.json` 同步回写 |
| `~/.equaxis/desktop-settings.json` | 桌面端外观、快捷键、工作区、语音、自动更新、Hub 托管等设置 | Desktop 主进程 `desktop-settings` | 前端 `updateSettings` 串行队列 + 主进程原子写盘 |
| `~/.equaxis/desktop-pending-queues.json` | 桌面端跨重启待发消息队列（`restored` / `interrupted` / `moved` / `denied`） | Desktop `pending-queues.ts` | `version: 1` Schema 校验；未能确认移除时不自动续发 |
| `~/.equaxis/hooks.json` | 全局五阶段生命周期 Hooks 规则 | Desktop `settings/hooks.ts` / 用户 | 与项目 `.equaxis/hooks.json` 合并，最多 `200` 条规则 |
| `~/.equaxis/trust.json` | 工作区信任清单（主仓受信任时派生 Worktree 自动继承） | `workspace-trust-service.ts` / `src/workspace-trust.mjs` | 原子写盘 + Windows 文件锁重试 |
| `~/.equaxis/session-index.sqlite` | M14 SQLite FTS5 `trigram` 全文会话索引（受限时降级 `.json`） | Desktop `SessionIndexStore` + `worker_threads` | 单例 Worker 建库 + `500ms` 防抖 `fs.watch`，单条上限 `64 KB` |
| `~/.equaxis/hub/{hub.pid,hub.lock,hub.state.json,hub.token,hub.log}` | Hub Daemon 进程状态、排他锁、64 位 hex Token 与轮转日志（`1 MiB × 3`） | `src/hub-daemon/` | `hub.lock` `wx` 原子锁 + 僵死 PID 回收；`hub.token` `0o600` / Windows `icacls`；日志写前脱敏，遇 `EBUSY` 退回原地截断 |
| `~/.equaxis/pa-node.json` & `pa-desktop.json` | PA 远控节点中继凭据、配对设备与桌面自连开关 | `src/pa-relay/config.mjs` / `desktop/src/main/pa-fleet/` | 原子写盘；设置页必须把“配置存在”与“真实在线”拆开显示 |
| `~/.equaxis/personal/{profile.json,todos.json,reminders.json,inbox.json,standing-grants.json,memory/,workspace/}` | Personal Home 个人身份、主节点角色、跨会话待办、独立零 LLM 提醒、PA 收件箱、常驻授权与非 Git 个人工作区 | `src/personal/` / `src/hub-daemon/reminder-dispatcher.mjs` | `file-lease` 跨进程锁 + `0o600` 原子写盘；首版单主节点写权威，禁止混入 `fleet_state` 全局广播 |

### 2. 项目隔离目录（`~/.equaxis/projects/<repo-slug>-<hash12>/`）

| 子目录 / 文件 | 职责与内容 | 并发与容量护栏 |
| --- | --- | --- |
| `runtime/events.jsonl`（`.1`–`.4`） | 控制面遥测流（Metadata-Only：延迟、Token、成本、Prefix、精确 `entryId` 指针） | 默认 `5 MiB × 5`（25 MiB 上限）；严禁默认内联大段正文 |
| `runtime/l1-decisions.jsonl` | 策略审批审计账本（含人工放行、拒批、超时、取消） | 仅追加审计，写前脱敏 |
| `runtime/hooks-log.jsonl` | Hooks 执行记录（`ok` / `blocked` / `warn` / `error` / `timeout`） | 单条输出截断 `16 KiB`，保留 `200` 条 |
| `runtime/approvals/` | 异步审批文件队列目录 | 受 `protectPaths` 封堵，禁止工具读写 |
| `runtime/tasks/<sessionId>.json` | 会话级 DAG 任务图与长任务验收证据 | 拓扑防环 + 单 `owner` 单 `in_progress` |
| `runtime/swarms/<swarmId>/{roster.json,board.jsonl}` | 按会话隔离的 Swarm 花名册与消息板 | 统一锚定主仓库路径防 Worktree 脑裂；`add` 失败事务回滚 |
| `runtime/eval-snapshots/<caseId>.json` | 从 Trace 一键转存的回归用例冻结快照 | Copy-on-Save + 写前 `redactWithStats("full")`，解耦原会话删除/Rewind |
| `memory/{MEMORY.md,notes/,wiki/,transcripts/,.dream-state.json,.dream.lock}` | 纯 Node 四层文件记忆与 Dreaming 状态 | `.dream.lock` 原子租约锁 + `lstatSync` 路径牢笼 + 写前凭据脱敏 |
| `companion/{workspaces/,home/,artifacts/,feed.jsonl}` | Companion 持久队友隔离工作区、队列、产出快照与动态流 | `CompanionStore.sync()` 按 `mtime+size` 跨进程同步 + File Lease / 唯一临时文件 |

### 3. 项目仓库内允许出现的文件（仅配置，不落瞬态运行文件）

- `.equaxis/equaxis.json`（本仓自举模板在 `.pi/equaxis.json`，外部项目兼容回退 `.pi/equaxis.json`）：项目级策略、模型槽位、沙箱网络、Hooks 开关。
- `.equaxis/hooks.json`（兼容 `.pi/hooks.json`）：项目级生命周期钩子（需工作区已受信任）。
- `.worktreeinclude`：隔离 Worktree 复制受控未跟踪资产的清单。
- Equaxis 自动在项目 `.git/info/exclude` 维护 `# >>> equaxis-managed >>>` 区块，排除 `.equaxis/{runtime,companion,auth.json,sessions,tmp}` 与对应 `.pi/` 旧路径，避免污染 `git status`。

### 4. 桌面渲染层 `localStorage` 键空间

渲染层轻量偏好持久化在 `localStorage`，**严禁写入任何 API Key 或 Token**：
- 主题与排版：`equaxis.desktop.theme`、`equaxis.desktop.brandTheme`、`equaxis.desktop.locale`、`equaxis.desktop.zoomFactor`、`equaxis.desktop.verbosity`
- 布局与面板：`equaxis.desktop.paneLayout.v1`、`equaxis.desktop.layoutPresets.v1`、`equaxis.desktop.minimizedPanes.v1`、`equaxis.desktop.miniRailState.v1`、`equaxis.desktop.filesEditorPrefs.v1`、`equaxis.desktop.terminalPrefs.v1`
- 会话与侧栏：`equaxis.desktop.lastSessionState.v1`、`equaxis.desktop.sessionGroupBy.v1`、`equaxis.desktop.sessionSortBy.v1`、`equaxis.desktop.sessionManualOrder.v1`、`equaxis.desktop.sessionModes.v1`、`equaxis.sidebar.collapsedGroups.v1`、`equaxis.pinned-models.v1`、`equaxis.text-queue.v1`、`equaxis.workflow.history.v1`

---

## 二、本地与联调端口分配表

| 端口 | 归属服务 | 监听地址 | 冲突策略与覆盖变量 |
| --- | --- | --- | --- |
| `30142` | Desktop Bridge HTTP/WS（也是容器/systemd 模板中 Hub 的默认端口） | `127.0.0.1` | 可由 `EQUAXIS_DESKTOP_PORT` 覆盖；带随机启动 Token 与 `Host` 校验 |
| `30143` | 本地 Detached Hub Daemon（刻意与 Desktop Bridge 错开） | `127.0.0.1` | 未显式指定 `--port` / `EQUAXIS_HUB_PORT` 时冲突自动回落临时端口 `--port 0` 并记入 `hub.state.json` |
| `3425` | 本机 Magpie 多协议模型网关（外部约定） | `127.0.0.1` | 通过 `~/.equaxis/magpie.json` 或 `EQUAXIS_MAGPIE_CONFIG` 配置 |
| `7890` | `companion serve` 可选本地 Webhook / 队友看板 | 默认回环，可指定 `--listen` | 通过 `--port` 覆盖 |

---

## 三、核心环境变量分组目录

> **工具/适配器子进程环境变量统一约定（单一事实源 `#sandbox`）**：
> - 所有工具执行器与非 Agent 子进程入口（`bash` / `powershell` 沙箱与宿主通道、Hooks、`browser-runtime` 托管 Chromium、`protocol-transport` / LSP / AST 工具、`desktop` `NativeClient` 与 Rust 原生 PTY）统一经过 `sanitizeToolSubprocessEnv` / `buildToolSubprocessEnv`（Rust `pty_engine` 同步执行同构映射与剥离）：
>   1. 按大小写无关原则将 `INTERNAL_PI_TOOL_ENV_MAP`（`PI_CODING_AGENT_DIR` → `EQUAXIS_AGENT_DIR`、`PI_SESSION_FILE` → `EQUAXIS_SESSION_FILE`、`PI_SESSION_ID` → `EQUAXIS_SESSION_ID`、`PI_PROVIDER` → `EQUAXIS_PROVIDER`、`PI_MODEL` → `EQUAXIS_MODEL`、`PI_REASONING_LEVEL` → `EQUAXIS_REASONING_LEVEL`）映射为对应 `EQUAXIS_*` 元数据（不覆盖显式非空值），且无论 `sandbox.enabled` 为 `true` 或 `false` 均保留上述非高敏上下文键；
>   2. 大小写无关剥离全部 `PI_*` 变量（含未列举与混合大小写键，绝不误删 `PIP_*` 等非 `PI_` 前缀变量），绝不修改主进程 `process.env`；
>   3. Hooks、`os-sandbox` 与托管 Chromium（`scrubSecrets: true`）同时剥离宿主机高敏 API Key / Token / Vault 凭据；而 Agent/Pi 运行时派生（如 `subagent-executor`、`companion-worker`）保留 `PI_CODING_AGENT_DIR` 等 Pi 运行态变量。

### 1. 目录与隔离覆写（测试与多实例最易撞车）
- `EQUAXIS_HOME`：覆写用户主目录（影响 `~/.equaxis/` 全部路径解析；优先级高于 `HOME`/`USERPROFILE`）。
- `EQUAXIS_E2E_HOME`：自动化 E2E 隔离主目录（与 `EQUAXIS_HOME` 同源归一化，传入 `.equaxis/agent` 或 `.pi/agent` 会自动回剥至 `<home>` 防双层嵌套）。
- `EQUAXIS_AGENT_DIR`（兼容 `PI_CODING_AGENT_DIR`）：覆写 Agent 目录（默认 `~/.equaxis/agent`）。
- `EQUAXIS_MAGPIE_CONFIG`：覆写 `magpie.json` 路径。
- `EQUAXIS_HUB_STATE_DIR` / `EQUAXIS_TELEPORT_DIR` / `EQUAXIS_NATIVE_BIN` / `EQUAXIS_EXTENSIONS_DIR`：覆写 Hub 状态目录、Teleport 交换目录、Rust 原生二进制路径、扩展目录。

### 2. 运行模式、权限与超时预算
- `EQUAXIS_PROFILE`：`raw` / `minimal` / `full`（优先级低于 CLI `--profile`，高于配置文件）。
- `EQUAXIS_DESKTOP_PERMISSION_MODE` / `EQUAXIS_DESKTOP_EXECUTION_ENV` / `EQUAXIS_DESKTOP_SSH_HOST`：桌面端向受管后端透传当前权限模式与执行环境。
- `EQUAXIS_PI_RPC_READY_TIMEOUT_MS` / `EQUAXIS_PI_RPC_REQUEST_TIMEOUT_MS`：Pi RPC 冷启动握手与单次请求超时覆写。
- `EQUAXIS_LLM_TTFT_TIMEOUT_MS` / `EQUAXIS_STREAM_IDLE_TIMEOUT_MS` / `EQUAXIS_PROMPT_DEDUP_MS`：流式首字超时、空闲假死超时与重复提交去重窗口。
- `EQUAXIS_REPAIR_REVIEW`：设为 `0` 关闭常规修复后的额外独立审查模型调用（保留本地测试核验）。
- `EQUAXIS_MAX_SESSION_COST_USD` / `EQUAXIS_HARD_ABORT_ON_BUDGET`：定时任务向子进程透传的会话单次预算硬封顶（不可被会话级 override 调高绕过）与触发预算熔断时立即 `ctx.abort()` 开关。
- `EQUAXIS_NETWORK_PROFILE` / `EQUAXIS_SIDECHAT_OFFLINE`：离线模式与旁路侧聊降级控制。

### 3. 沙箱、Shell 与安全
- `EQUAXIS_SANDBOXED` / `EQUAXIS_SANDBOX_BACKEND` / `EQUAXIS_SANDBOX_TIER` / `EQUAXIS_SANDBOX_NETWORK` / `EQUAXIS_SANDBOX_ALLOW_LOOPBACK` / `EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP` / `EQUAXIS_SANDBOX_UDS_BRIDGE` / `EQUAXIS_SANDBOX_WRITABLE_PATHS` / `EQUAXIS_WEB_BLOCK_TUN_FAKE_IP`：沙箱运行时状态注入与网络策略覆写。
- `EQUAXIS_BASH_PATH`：Windows 下显式指定 Git Bash 路径。
- `EQUAXIS_VAULT_KEY_<PROVIDER>`：Electron 主进程在内存中临时展开的密文凭据占位变量，不落盘。
- `EQUAXIS_ALLOW_SKILL_MCP_COMMANDS`：受控开放技能安装 MCP 命令门禁（默认收紧）。

### 4. 可观测性、OTLP 与开发调试
- `OTEL_EXPORTER_OTLP_ENDPOINT`（及 `_TRACES_` / `_METRICS_` / `_LOGS_` 细分变量）：OTLP 导出端点。
- `EQUAXIS_OTLP_CAPTURE_PROMPTS` / `EQUAXIS_OTLP_CAPTURE_RESPONSES` / `EQUAXIS_OTLP_CAPTURE_THINKING` / `EQUAXIS_OTLP_CAPTURE_TOOLS` / `EQUAXIS_OTLP_CONTENT_MAX_BYTES` & `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`：远端 OTLP 正文分层 Opt-In 开关（默认全关）。
- `EQUAXIS_TELEMETRY_PERSIST_MIN_LEVEL`：控制落盘遥测的最低级别（默认过滤 `debug`）。
- `EQUAXIS_DEV_SUPERVISOR` / `EQUAXIS_DEV_URL` / `EQUAXIS_DEV_UI_INSPECT` / `EQUAXIS_ALLOW_DEV_ORIGIN` / `EQUAXIS_DISABLE_PA_AUTOSTART` / `EQUAXIS_E2E_DISABLE_TRAY`：开发热重启与隔离 E2E 开关。
- `EQUAXIS_ASCII` / `EQUAXIS_NO_BANNER` / `EQUAXIS_NO_BUILTIN_TUI` / `EQUAXIS_THEME`：CLI/TUI 终端渲染与主题覆盖。

### 5. Companion 通知与 Webhook
- `COMPANION_WEBHOOK_URL` / `COMPANION_WEBHOOK_SECRET` / `COMPANION_WEBHOOK_RETRIES` / `COMPANION_WEBHOOK_RETRY_MS` / `COMPANION_TELEGRAM_TOKEN` / `COMPANION_TELEGRAM_CHAT_ID` / `COMPANION_NTFY_URL` / `COMPANION_NOTIFY_MIN_SEVERITY` / `COMPANION_NOTIFY_QUIET` / `COMPANION_NOTIFY_BYPASS`。

---

## 四、内部 `<equaxis_*>` 控制标签清单

以下 XML 风格控制标签由 Equaxis 运行时和扩展按约定注入或剥离；新增同类标签必须同步检查 `desktop/src/shared/session-naming.ts` 剥离正则，避免污染会话自动命名与 `mission.objective`：

| 标签 | 来源与用途 |
| --- | --- |
| `<equaxis_active_tasks>` | `task-todos` 在压缩或会话恢复时注入尾段的防偏航任务背诵块 |
| `<equaxis_active_goal>` | `goal-state` 注入的当前长程目标状态 |
| `<equaxis_todo_reminder>` | 任务状态更新提醒 |
| `<equaxis_plan_mode>` | Plan Mode 规划约束块（Pi/Hub 路径通过后端控制面传递，不硬拼进用户消息正文） |
| `<equaxis_command_instruction>` | 斜杠命令与自定义指令展开包装块 |
| `<equaxis_quote>` | 聊天划词引用与文件选区引用卡片载荷 |
| `<equaxis_pinned_context>` | `context-hygiene` 钉选的关键决策上下文 |
| `<equaxis_working_state_capsule>` | 压缩后保留的工作态摘要胶囊 |
| `<equaxis_handoff_packet>` | `handoff-packet.mjs` 生成的跨代理/跨会话无损交接包 |
| `<equaxis_discarded_branches>` | 会话树切分支或回溯后记录的已弃分支提示 |
| `<equaxis_user_preferences>` | 长期记忆中的用户偏好摘要（放尾段，不写入静态 `systemPrompt` 前缀） |
