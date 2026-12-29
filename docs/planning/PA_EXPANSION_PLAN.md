# Equaxis PA 拓展架构与验收计划（M30–M33 · v2）

> **代码基线**：`origin/main` `@ c08bce55`（PR #299），接续 [ROADMAP_M24_M29.md](./ROADMAP_M24_M29.md) 中的 M24–M29。
>
> **产品定位**：将 Equaxis 演进为 **「拥有专业编程能力的受治理通用个人助手（Coding-capable Governed Personal Assistant）」**——日常能够接管信息、日程、邮件、文件与持续跟进事务，遇到复杂需求时可随时调用自身工程底座（内核沙箱、代码、脚本、自动化）闭环解决。
>
> **首期目标生态偏好**：主力 IM 首选 **飞书（官方 WebSocket 长连接 + 交互卡片，零公网暴露）**；主力邮箱首选 **QQ 邮箱（标准 IMAP/SMTP + 授权码密文托管于 `Credential Vault`）**；日历与个人笔记优先开放零锁定方案（本地 Markdown / Obsidian 兼容 Vault + 标准 CalDAV / 飞书日历按需扩展）。

---

## 1. 不可动摇的 7 条架构共识

以下 7 条约束为 M30–M33 全阶段硬红线，所有 PR 必须严格遵守：

1. **M31 同期解决锁屏触达闭环**：M31 同时交付 PA-First 自有客户端（Mobile / PWA）、Android 本地闹钟提醒与**单渠道轻量通知兜底（飞书 Webhook/Bot 单向通知优先）**，不把锁屏触达推迟到 M32。
2. **单主节点唯一写权威 + Relay 隐私隔离**：首版仅 1 台主节点（Single Primary Personal Node）持有 `~/.equaxis/personal/` 唯一写入权威；Cloudflare Relay 增加**按设备授权的加密个人快照（`personal_sync`）**，**严禁将任何个人数据混入现有 `fleet_state` 全局 `broadcastClients`**（见 `relay/src/index.ts`）。
3. **离线队列风险封顶**：离线 Outbox 仅承载低风险个人操作（记待办、新建提醒、发送普通对话、标记已读）与幂等同步；**高危审批严禁离线积压后自动执行**，必须在在线核验后实时裁决。
4. **三轨同钟、独立队列**：`Reminder`、`Watcher`、`Agent Task` 共用时间表达式与调度时钟基建（`#protocol/schedule-spec`），但**执行队列严格相互独立**——避免长耗时 Agent 早报阻塞准点提醒（解决 `src/hub-daemon/schedule-loop.mjs` 原先的串行阻塞）。
5. **原地复用与最小行为治理**：直接复用现有任务与记忆底座，为个人待办建立**跨会话稳定身份**（不绑定单会话 `sessionId`），沿用 `packages/memory/store.mjs` 已有结构化 `provenance`（`sourceSession` / `sourceEntryId` / `sourceKind` / `promoted`），原地扩充来源性质与过期治理，避免冲突字段与过度设计。
6. **Standing Grants 最小化 + 运行时预算硬限制前置**：常驻自动化授权首期仅绑定用户显式批准的具体单条任务，任务内容/工具集/数据源变更即自动失效并要求重新授权；开放长期自动化前，**必须先修复 `schedule-loop.mjs` 未将单次预算透传至 CLI 执行器的缺口**，并实测执行期超限硬停生效。
7. **诚实的三态能力降级边界**：架构、文档与 UI 清晰区分 **离线可用**（主节点休眠）、**在线执行**（主节点开机联网）与 **全天候执行**（常开主机 / NAS / 自托管 Hub 容器），不虚报云端执行能力。

---

## 2. 总体架构与多设备数据归属

### 2.1 三层数据归属与隐私边界矩阵

| 数据类别 | 主节点（Primary Node） | 云端 Relay DO（`personal_sync`） | 手机（Mobile / PWA） | 受委托执行节点（如办公电脑） |
| --- | --- | --- | --- | --- |
| **个人记忆原文** | 完整权威存储 | **默认不保存** | 按需在线读取 | 按 `memoryVisibility` 控制（默认 `none`，可选 `preferences_only`） |
| **全局待办与提醒** | 权威状态（唯一写源） | 仅授权设备可读的**加密快照** | 本地缓存 + 本地闹钟副本 | 不持有（按需单条查询） |
| **PA Inbox（简报/提醒/动态）** | 完整记录 | 授权范围内的**加密摘要** | 本地缓存 | 不持有 |
| **离线操作（记事/建待办/勾选）** | 上线后最终合并确认 | 加密暂存（幂等 `opId`） | 本地 Outbox 队列 | 不参与 |
| **高危审批（外发/删除/提权）** | 最终裁决与 CAS 消费 | 仅在线实时转发，**禁止离线积压** | 仅在线确认 | 仅处理归属本节点的审批 |
| **IM / 邮箱 / OAuth 凭据** | `Credential Vault` 密文托管 | **绝不保存** | **绝不保存** | **绝不保存** |

### 2.2 主节点三态能力边界

| 运行形态 | 典型部署 | 可用能力 | 明确暂停的能力 |
| --- | --- | --- | --- |
| **离线可用** | 主节点笔记本合盖 / 断网 | 手机查看加密缓存待办与最近简报；离线记事/增改待办入 Outbox；触发已同步的 **Android 本地闹钟** | 依赖主节点运行的本机 Agent 任务、Watcher 抓取、高危审批与实时记忆检索（UI 明确标注“主节点离线，待恢复同步”） |
| **在线执行** | 主节点桌面开机联网 | 全部个人/工程对话、本机文件/连接器调用、即时审批、云端加密快照增量同步 | 主节点休眠期间的后台巡检 |
| **全天候执行** | 家用小主机 / NAS / 自托管常驻 Hub 容器 | 7×24 完整运行 Reminder、Watcher、早晚简报、双向飞书响应与多节点调度 | 仅受离线执行节点自身开机状态限制的远端代码仓任务 |

---

## 3. 核心架构设计要点

### 3.1 三轨独立调度引擎与运行时预算硬限制

1. **三轨队列解耦（共享 `#protocol/schedule-spec`）**：
   - **`ReminderDispatcher`（0 LLM · 独立无阻塞轨）**：独立定时器与持久化状态机（`pending -> fired -> acked | snoozed`），**0 LLM 调用、0 预算门槛**；模型网关不可用或余额为 0 时仍保证准点落 Inbox 并触发推送。
   - **`WatcherPool`（有界并发探测轨）**：独立并发池，纯 Node 抓取（复用 SSRF DNS Pinning）或目录比对 + SHA-256 diff；无变化 0 LLM，有实质变化后按配置纯推送或派发受控摘要任务。
   - **`AgentTaskQueue`（受控推理轨）**：支持 `scope: "personal"`（免 Worktree）与 `scope: "project"`（可选 Worktree），修复预算透传缺口。
2. **运行时预算硬上限透传**：
   - `schedule-loop.mjs` 将 `before.limit` 通过受控环境变量（`EQUAXIS_MAX_SESSION_COST_USD`）透传至 CLI 运行时的 `budget-guard.mjs`，在多轮工具调用触达上限时立即熔断中止后续模型请求，避免事后超支。

### 3.2 Opaque Action Token 审批协议（多端并发 CAS + 跨 IM 长度兼容）

- 为兼容 Telegram 64 字节 `callback_data` 硬上限、飞书交互卡片及钉钉/Discord 按钮，审批回调不再携带 64 字节 hex 全量签名，改由 Hub 签发短期加密随机不透明令牌 `ap:<12B base64url>`（~19 字节）。
- Hub 在 `~/.equaxis/hub/approval-tokens.json`（`0o600` + `file-lease`）持久化映射 `{ tokenHash, approvalId, sessionId, decision, allowedActorId, channel, expiresAt, consumedAt, consumedBy }`。
- 回调验真执行 **发送者白名单 + TTL + 原子 CAS 消费**（全程不经由 LLM），防止桌面/手机/飞书多端同时点击产生竞态，并回刷各端卡片状态。

### 3.3 最小化四项 PA 行为治理

依托既有 `workspace-profile.ts`（`general_folder`）与 M29 `TaskCenterView.tsx` 原地扩展，不造第二套平行中心：

| 行为能力 | 复用底座 | 最小增量设计 |
| --- | --- | --- |
| **跨会话个人待办与持续跟进** | 复用 `src/task-store.mjs` 规则，落盘 `~/.equaxis/personal/todos.json`（稳定 `todoId`，不绑定 `sessionId`） | 仅增 `lifecycle`（`open` / `waiting_for_user` / `waiting_for_condition` / `done` / `cancelled`）、`followUpAt`、`waitCondition`、`sourceRef` |
| **主动性分级（Attention Budget）** | 扩展 `src/user-notifier.mjs`（已有 `quietHours` / `dedupKey` / `rate_limit`） | 新增 `deliveryMode: "interrupt_now" \| "digest_later" \| "silent_log"` 三档路由 |
| **个人记忆治理** | 沿用 `packages/memory/store.mjs` 既有 `provenance`（`sourceSession` / `sourceEntryId` / `sourceKind` / `promoted`）与 `MemoryAtlasPanel` | 原地扩展 `assertionKind: "user_explicit" \| "model_inferred"`、`expiresAt` 与 `pinned`；支持查看来源、纠偏、置顶与一键遗忘 |
| **作用域化常驻授权（Standing Grants）** | 扩展 `scheduled-tasks-store.mjs` 与 `policy/connector.mjs` | 首期仅绑定单条显式批准的定时任务/Watcher（只读或本地草稿白名单 + 硬预算 + 有效期）；任务 prompt/工具/数据源哈希任一变更即失效重签，支持一键吊销 |

### 3.4 安全默认值与 OWASP LLM01 读写隔离

| 能力 / 场景 | 硬性安全策略 |
| --- | --- |
| **读取剪贴板** | 默认 `ask`（防泄露密码/验证码/Token），允许按会话或显式指令单次授权 |
| **截屏与窗口感知** | 默认 `ask`，显式授权并限定目标窗口范围，不静默长期留盘 |
| **外部输入防注入（邮件/网页/日历/IM）** | 遵循 OWASP LLM01：测试集检出率可量化回归，运行时依赖**读写能力分离**兜底——读取不可信外部内容后，外发邮件/消息、删改云端数据、高危 Shell 仍强依赖确定性审批 |
| **`zen` 模式隔离** | 远程渠道（IM / Mobile / PWA）与后台无头任务严禁继承 `zen` 免审批 |
| **非 Git 目录文件整理** | 定位为**可恢复事务（Recoverable Transaction）**：`plan` 预览 → `apply` 写 `undo-log.jsonl`（含 `sha256` / `mtime`）→ `undo` 检测目标修改/同名冲突/权限错误，冲突项显式跳过并报告，不静默覆写新文件 |

---

## 4. M30–M33 阶段规划与验收设计

各阶段均按独立可验收的小步 PR 推进，不强行凑整数 PR，保持每个 PR 单主题聚焦并通过全量静态与运行态门禁。

### M30（P0）· Personal Home、单主节点、独立提醒引擎与最小行为治理

- **核心交付**：
  1. **协议与路径底座**：`packages/protocol/equaxis-paths.mjs` 新增 `~/.equaxis/personal/` 路径解析与保护；`packages/protocol/schedule-spec.mjs` 支持一次性 `at <ISO>` / `in <N>m|h|d`；`packages/protocol/personal-space.mjs` 定义个人画像、主节点角色（`primary` / `executor`、`memoryVisibility`）、主动性分级与 Standing Grant 契约。
  2. **三轨调度解耦 + 运行时预算硬限制**：`src/hub-daemon/reminder-dispatcher.mjs` 独立无阻塞派发 `Reminder`（0 LLM / 0 预算）；`src/hub-daemon/schedule-loop.mjs` 修复单次预算向下游 CLI `budget-guard.mjs` 透传，支持 `scope: "personal"` 免 Worktree 调度与一次性任务执行后自动归档。
  3. **个人存储、记忆治理与惰性工具**：`src/personal/`（`profile-store`、`todo-store`、`reminder-store`、`inbox-store`、`standing-grants`）；扩展 `packages/memory/store.mjs` 保留已有 `provenance` 并增 `assertionKind` / `expiresAt`；扩展 `src/user-notifier.mjs` 三档投递路由；新增惰性扩展 `.pi/extensions/personal-assistant.ts`（`defaultActive: false`）并按 `CHANGE_PLAYBOOK.md` 同步登记契约、策略、信任白名单与图标映射。
  4. **桌面 Personal Home 集成**：扩展 `desktop/src/shared/rpc/domains/pa.ts` 与主进程 handler；复用既有 `workspace-profile.ts`（`general_folder`）与 M29 `TaskCenterView.tsx` 挂载固定「个人管家」入口、待办/提醒/收件箱面板与记忆/授权治理。
- **真实运行态验收**：
  - 零 Git 目录冷启动进入 Personal Home，创建个人偏好、跨会话待办与 1 分钟提醒，重启后状态完整保留且零外部目录污染；
  - 模拟 2 分钟长耗时 Agent 调度运行时，中途到期提醒 `< 2 s` 内独立触发；模型故障或余额为 0 时提醒照常准点触发；
  - 真实子进程测试验证 `Agent Task` 在运行中触达预算上限即立刻硬熔断；修改任务 prompt/工具后对应 `Standing Grant` 自动失效。

### M31（P0）· Mobile / PWA PA-First、Android 本地闹钟、加密同步与单渠道通知兜底

- **核心交付**：
  1. **Relay 隐私隔离通道（`personal_sync`）**：独立于 `fleet_state` 的设备授权加密快照与低风险离线 Outbox 同步，严禁进入 `broadcastClients`；高危审批禁止离线积压。
  2. **Mobile & PWA PA-First 重塑**：三主 Tab（默认首屏个人对话流 / PA 收件箱 / 工程工作区），顶部上下文胶囊支持在个人管家与电脑项目间切换，明确标示主节点在线/离线状态。
  3. **Android 本地闹钟 + 语音 + Share Intent**：`mobile/` 接入本地通知/系统闹钟（Doze 下独立响应已同步提醒）、系统语音输入与 Android `ACTION_SEND` 分享投喂（链接/图片/PDF）。
  4. **单渠道轻量通知兜底（飞书优先）**：加固 `user-notifier.mjs` 接入飞书单向 Bot/Webhook 通知通道（支持高危审批直达深链 `equaxis://`），兜底手机杀后台时的实时触达。
- **真实运行态验收**：
  - 未获个人授权的开发端连上 Relay 后零字节收到 `personal_sync` 数据；
  - 主节点离线时手机可读加密缓存待办、离线入队 Outbox、本地闹钟准点响铃，主节点上线后幂等收敛；离线高危审批被硬拒绝；
  - Android 真机验证锁屏闹钟、飞书通知唤醒审批与浏览器分享文章投喂。

### M32（P1）· 飞书双向 IM 网关、QQ 邮箱与连接器套件、Watcher 与早晚简报

- **核心交付**：
  1. **Channel Gateway 与飞书双向适配器**：`packages/protocol/channel-gateway.mjs`、Hub `channel-bridge.mjs` 与 Opaque Action Token 持久化审批（防并发重复点击、Hub 重启保留未过期令牌）；首发 **飞书官方 WebSocket 长连接适配器**（免公网 IP、交互卡片审批、文本/图片/文件/语音转写与 6 位码发送者白名单绑定）。
  2. **QQ 邮箱与开放个人连接器**：扩展 `src/policy/connector.mjs` 增加 `personal-safe` 读写分离策略预设；落地轻量标准 **IMAP/SMTP 连接器（首选 QQ 邮箱 + 授权码存 `Credential Vault`，读/摘要 `low`、写草稿 `medium`、真发邮件/删除 `high` 强制审批）**、原生本地 Markdown / Obsidian 兼容 Vault 读写，以及标准 CalDAV / 飞书日历与 MCP 预设。
  3. **零 LLM Watcher 引擎与早晚简报**：落地 `WatcherPool`（网页/RSS/目录变更检测，纯 Node 哈希前置无变化 0 LLM，全链路 SSRF DNS Pinning）；基于 `Standing Grants` 落地每日晨报/晚间复盘（QQ 邮箱关键邮件 + 待办 + 提醒 + Watcher 变更），推送至 Inbox 与飞书。
- **真实运行态验收**：
  - 环回飞书长连接集成测试：未绑定用户静默丢弃、卡片按钮 Opaque Token 验签、手机与飞书并发点击审批仅生效一次、篡改/重放 100% 拒绝；
  - QQ 邮箱/本地 IMAP 回环测试：恶意注入邮件基准集量化回归 + 读写隔离强制审批拦截外发；
  - Watcher 靶场测试：内容未变 10 轮严格 0 LLM 调用，内容变更仅触发 1 次摘要。

### M33（P1）· 可恢复文件整理、受控桌面感知、更多渠道与全天候常驻增强

- **核心交付**：
  1. **可恢复本机文件整理器**：`src/personal/file-organizer.mjs`（`plan` → `apply` 写 `undo-log.jsonl` → `undo` 校验 `sha256`/冲突报告并安全还原）。
  2. **受控轻量桌面感知**：`.pi/extensions/desktop-sense.ts`（剪贴板与限定窗口截屏，默认全 `ask`，不静默留盘），协同既有 `browser.ts`。
  3. **多渠道扩展**：复用 `ChannelAdapter` 契约按需扩展 Telegram（严格遵守 64 字节 `callback_data` 规范）、钉钉 Stream、Discord Gateway。
  4. **全天候常驻 Hub 与多设备增强**：完善 `deploy/` 下自托管常驻 Primary Hub（Docker / systemd / Windows 服务）部署方案、按节点 `memoryVisibility` 隐私控制与加密主节点迁移备份包。
- **真实运行态验收**：
  - Windows 临时目录批量整理 + 目标被改与原位重名冲突下 `undo` 逐项验证；
  - 剪贴板/截屏未授权 100% 触发审批，远程/后台上下文尝试继承 `zen` 100% 阻断；
  - 常驻 Hub 重启后提醒、Watcher、Standing Grants 与加密快照无损恢复且不重复派发。

---

## 5. 全阶段验证与质量门禁

每个 PR 合并前须通过以下对应校验（拒绝空心 Mock 假绿）：

- **仓级静态门禁**：`npm run check`（10 项静态门禁全绿：类型、微内核 DAG、`spawn` 卫生、Pi 锁版本、错误可见性、文件行数、扩展命令、i18n 严格对称、a11y 图标按钮、文档漂移）。
- **核心与桌面测试**：`npm test`、`npm run desktop:test`、`npm run eval:bench`。
- **新增 PA 专项回归套件**：
  - `eval:bench` 逐步增补：`pa-reminder-nonblocking`、`pa-schedule-budget-hard-stop`、`pa-relay-personal-isolation`、`pa-opaque-approval-cas`、`pa-watcher-ssrf-zero-llm`、`pa-mail-injection-boundary`、`pa-file-organizer-conflict-undo`。
  - `eval:live` 扩充个人多步真实沙盒任务（跨会话待办跟进、邮件与日程汇总、可恢复整理）。
- **跨端门禁**：涉及中继必跑 `npm --prefix relay run typecheck` + 环回集成测试；涉及移动端必跑 `flutter analyze`、`flutter test` 与 APK 构建校验。
