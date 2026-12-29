<!-- deai-scan: off -->
# Equaxis 领域术语表（GLOSSARY）

本术语表定义 `equaxis-agent` 仓库的唯一权威命名与概念边界。不同子系统、桌面端、CLI、Rust 原生底座、PA 远控与扩展开发共用这份词表；写代码、提 PR、写文档或新增配置项时，若概念已在此定义，统一采用粗体主词，不要混用 `_Avoid_` 列出的旧称或近义词。

---

## 高频易混概念对照（先看这里，别再打架）

| 容易混用的几组词 | 权威分工与边界 |
| --- | --- |
| **Swarm** vs **Subagent Engine** vs **Companion** vs **Cowork** | **Swarm** 是单任务内带共享消息板和隔离 Worktree 的多代理协作编排；**Subagent Engine** 是会话内无消息板的一次性受控子代理执行器（带预算、证据核验与禁止重放）；**Companion** 是跨会话持久化 AI 队友运行时（独立工作区、Inbox、Routine、委托闭环）；**Cowork** 仅指桌面端已通过 `COWORK_ENABLED` 停用的旧侧栏视图，不要把它和 Companion 或 Swarm 混为一谈。 |
| **Hub Daemon** vs **Desktop Bridge** vs **PA Relay** vs **Equaxis Native** | **Hub Daemon** 是本地常驻控制面守护进程（默认端口 `30143`），负责关窗保活（Detach/Reattach）、托管 Pi RPC、审批与 Swarm；**Desktop Bridge** 是桌面端本地 HTTP/WS 服务（默认端口 `30142`）；**PA Relay** 是手机/网页与电脑之间的广域网/本地中继（`relay/` Cloudflare Worker 或 `src/pa-relay/local-relay.mjs`）；**Equaxis Native**（`equaxis-native`）是走 stdio NDJSON-RPC 的 Rust 原生辅助进程，不监听网络端口。 |
| **Runtime Profile** vs **Permission Mode** vs **Isolation Tier** vs **Reliability Mode** | 四条轴完全正交：**Runtime Profile**（3 档：`raw` / `minimal` / `full`）只管加载哪些扩展；**Permission Mode**（7 档：`default` / `acceptEdits` / `plan` / `auto` / `dontAsk` / `bypass` / `zen`）管操作授权策略；**Isolation Tier**（5 层：`host` / `worktree` / `os-sandbox` / `container` / `ssh`）管物理/内核隔离层级；**Reliability Mode**（3 档：`enforce` / `audit` / `off`）管策略引擎是否阻断执行。 |
| **HITL Approval** vs **`ask_user`** vs **Workspace Trust** | **HITL Approval** 是工具触发风控或沙箱提权后的安全审批；**`ask_user`** 是模型向用户征询业务决策的普通问答卡片，绝不能复用审批队列或被残留 `stagedApproval` 拦截；**Workspace Trust** 是打开项目目录前的信任门禁（控制项目配置、Hooks、扩展与网络放宽）。 |
| **Shadow Git Checkpoint** vs **Session Rewind** vs **Session Fork** | **Shadow Git Checkpoint** 是独立影子 Git 仓库里的文件快照与回滚，不碰用户 `.git`；**Session Rewind** 是带 `.bak` 备份把会话 JSONL 截断回退到历史节点并修复 `parentId` 链；**Session Fork** 是从历史节点分叉出独立新会话树，不破坏原会话。 |
| **`~/.equaxis/`** vs **`.equaxis/`** vs **`.pi/`** | **`~/.equaxis/`** 是用户级全局目录（`~/.equaxis/agent/` 存模型、认证与会话，`~/.equaxis/projects/<slug>-<hash>/` 存按项目隔离的 runtime、memory、companion 状态）；**`.equaxis/`** 是外部项目内提交的项目级配置（仅配置，不落瞬态运行文件）；**`.pi/`** 是本仓库自举模板与历史兼容回退目录，新代码严禁向外部工作区写入 `.pi/runtime/` 等瞬态目录。 |
| **`events.jsonl`** vs **`sessions/*.jsonl`** vs **Eval Snapshot** | **`events.jsonl`** 是控制面遥测日志（5 MB × 5 轮转，严格 Metadata-Only，严禁内联大段 Prompt 或源码）；**`sessions/*.jsonl`** 是数据面完整对话树（本机 `0o600` 权限，不做破坏性脱敏以保证多轮恢复）；**Eval Snapshot** 是转存回归用例时 Copy-on-Save 生成的已脱敏独立冻结快照。 |
| **`agent_end`** vs **`agent_settled`** | **`agent_end`** 是单次模型回合推理结束事件；**`agent_settled`** 才是桌面端与 Hub 确认本轮全部收尾（含流刷完、工具结算与中断清理）后的权威空闲终态。 |
| **`kernel-none` / `kernel-allowlist`** vs **`proxy-env`** | 前者代表内核态强制执行网络边界（`networkEnforcedByKernel: true`，如 Linux `bwrap --unshare-net` + UDS 网桥、Windows AppContainer `network="none"`）；后者代表仅靠代理环境变量过滤（`networkEnforcedByKernel: false`，如当前 Windows `allowlist` / `loopback`），探针与 UI 必须如实标注，严禁虚报内核隔离。 |
| **Model Slot** vs **Provider** vs **Magpie** | **Provider** 是模型服务商与接口协议（如 Anthropic、DeepSeek、自定义网关）；**Model Slot** 是 Equaxis 内部按职责划分的 7 个功能模型槽位（`main` / `dream` / `advisor` / `planner` / `worker` / `critic` / `challenge`）；**Magpie** 是本地多协议路由网关适配层，通过 `provider.ts` 动态注册为自定义 Provider（含 `openai-inprior` 等）。 |

---

## 1. 运行时底座、仓库分层与存储目录

**Equaxis（`equaxis-agent`）**:
基于上游 Pi 内核构建的受治理、可观测、带内核沙箱的本地编码智能体运行时，覆盖 CLI、TUI 2.0、Electron 桌面端（`@equaxis/desktop`）、Rust 原生引擎（`equaxis-native`）、PA 中继与 Flutter 移动端。
_Avoid_: `@equaxis/agent`（错误包名，CI 门禁会拦截）、Pi Fork（Equaxis 不分叉上游源码）

**Pi Kernel（Pi 内核）**:
上游模型对话与工具循环内核三件套：`@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui`（当前锁对齐 `1.8.0`），通过公开启动器与 Extension API 集成。
_Avoid_: 旧包名 `@mariozechner/pi-coding-agent`

**Pi Kernel Adapter（Pi 内核防腐适配层）**:
`src/pi-kernel-adapter.mjs` 提供的上游 Pi 契约隔离原语（涵盖 `applySystemPromptOptionsPatch`、`extractTurnEndAnchors`、`extractAgentEndLifecycle`、`normalizeCompactionFileOps`、`createBoundedAbortSignal` 与 `probePiKernelContract`），用于隔离上游事件字段与生命周期怪癖并由 `runtime-doctor` 的 `pi-kernel-contract` 探针监控。
_Avoid_: 在业务扩展里直接散落手写 `event.systemPromptOptions` / `fileOps` / `ctx.signal` 等内部兼容补丁

**Microkernel Packages（四包微内核）**:
`packages/` 下零循环依赖的 4 个纯 Node ESM 内核包，通过 `package.json#imports` 暴露子路径别名：`#protocol`（零内部依赖共享契约）、`#sandbox`（隔离与受管派生）、`#memory`（四层文件记忆）、`#observability`（遥测与诊断）。外围代码严禁使用相对路径直引 `packages/*`。
_Avoid_: `core/`、`common/`、`shared/`（特指桌面端 `desktop/src/shared/` 时应写全称）

**Runtime Profile（运行档位）**:
`src/runtime-profiles.mjs` 定义的 3 档扩展装载策略：`raw`（0 扩展纯 Pi 基线）、`minimal`（仅 `fatal` 核心与极简面板）、`full`（默认生产档位，装载全部契约扩展并将专科工具设为默认未激活按需懒加载）。
_Avoid_: `standard`（已于 PR `#198` 废弃收敛）、Mode（易与权限模式混淆）

**Extension Contract（扩展契约注册表）**:
`.pi/extensions/contracts.json` 清单文件（当前共 31 项），声明每个扩展的 `id`、`entry`、`piRange`、`failureMode`（`fatal` 仅 2 项：`provider` 与 `reliability`；其余 29 项为 `degrade`）、`services`、`requires`、`provides` 与 `promptImpact`。未登记的扩展不会加载。
_Avoid_: Plugin Manifest（与外部插件市场清单区分）

**Equaxis Home（`~/.equaxis`）**:
用户级统一存储根目录，包含 `~/.equaxis/agent/`（模型、凭据、会话、技能、设置）、`~/.equaxis/hub/`（Hub 状态与 Token）、`~/.equaxis/projects/<repo-slug>-<hash12>/`（按项目隔离的 `runtime/`、`memory/`、`companion/`）及 `~/.equaxis/session-index.sqlite`。首次运行从旧版 `~/.pi/agent` 幂等无损迁移。
_Avoid_: 直接把运行期日志、审批队列、记忆或任务状态写进外部业务项目的 `.pi/` 目录

**Project Runtime Root（项目隔离运行态目录）**:
位于 `~/.equaxis/projects/<repo-slug>-<hash12>/runtime/` 的项目专属运行态目录，集中存放审批队列、`events.jsonl`、`l1-decisions.jsonl`、`hooks-log.jsonl`、任务图与 Swarm 状态，确保外部 Git 仓库保持干净。
_Avoid_: `.pi/runtime/`（旧默认路径，仅作兼容或仓库自举配置）、`.pi/reliability.json`（旧版废弃配置文件，仅限迁移兼容说明）

**Managed Spawn（受管进程派生）**:
`#sandbox/spawn-managed` 暴露的 `spawnManaged` / `spawnSyncManaged`，统一封装 Windows `.cmd`/`.bat` 路由、`windowsHide: true`、`shell: false`、无全局 Node 时的 `ELECTRON_RUN_AS_NODE=1` 以及进程树清理。生产代码禁止裸调 `child_process.spawn("node" | "npm" | "npx")`。
_Avoid_: 裸 `spawn` / `execFile` / `execSync`

**Lazy Lifecycle（惰性生命周期）**:
`src/lazy-lifecycle.mjs` 的 `createLazyService` 单飞状态机（`idle -> initializing -> ready | degraded`），用于扩展在注册期零重模块加载、失败降级与可恢复。
_Avoid_: 顶层同步静态导入重依赖（如 `typescript`）

---

## 2. 会话控制面、传输协议与交互形态

**Pi RPC**:
Pi 内核的 `--mode rpc` 标准流 JSON-RPC 交互模式，由桌面端 `ManagedPiRpcClient` 或 Hub Daemon `PiRpcSessionBackend` 托管，必须完成就绪握手（`waitForPiRpcReady`）后才允许下发 `set_model` 或 `prompt`。
_Avoid_: JSON Mode（`--mode json` 是单次非交互流式输出模式）

**Hub Daemon**:
`src/hub-daemon.mjs` 与 `src/hub-daemon/` 实现的可选常驻本地控制面服务（默认监听 `127.0.0.1:30143`，容器/systemd 模板端口 `30142`），提供 `X-Equaxis-Token` 鉴权、`/sessions*`、`/approvals*`、`/swarms*`、`/events` 单调游标缓冲与客户端关窗保活。
_Avoid_: Bridge Server（桌面端桥接服务，端口 `30142`）、PA Relay（广域网中继）

**Desktop Bridge（桌面桥接服务）**:
`desktop/src/main/bridge-server.ts` 在桌面主进程启动的本地 HTTP/WebSocket 服务（默认 `127.0.0.1:30142`），带随机启动 Token 鉴权、WS 单调游标增量重连与防 DNS Rebinding 校验，供桌面渲染层与开发态 Web 预览连接。
_Avoid_: Hub Daemon（独立常驻进程，支持退出桌面后 Detach 继续运行）

**Detach / Reattach（断连保活与重连认领）**:
桌面端或 CLI 退出时保持后台 Pi RPC 会话在 Hub Daemon 中继续运行（`detachOnQuit: true`），重新打开客户端时通过 `/attach` 与游标拉取恢复会话与挂起审批。
_Avoid_: Pause / Resume（会话在 Detach 期间并未暂停，而是在后台继续执行）

**AgentBackend（后端抽象接口）**:
`desktop/src/main/agent-backend.ts` 抽象的统一会话后端契约，屏蔽底层直连 `PiRpcAdapter`、托管 `HubDaemonClient` 与双向 `AcpAdapter` 的传输差异。
_Avoid_: 在渲染层或业务 Slice 中硬编码区分直连 Pi 与 Hub 细节

**ACP（Agent Client Protocol）**:
跨编辑器/客户端的双向智能体通信协议，由 `src/acp/acp-server.mjs`（服务端）与 `desktop/src/main/acp-adapter.ts`（桌面适配器）实现，接入与主链一致的路径守卫、权限与进程树清理。
_Avoid_: MCP（MCP 是工具与资源上下文协议，ACP 是宿主与智能体之间的会话协议）

**Teleport（跨端接力）**:
`src/session-teleport.mjs` 与 `desktop/src/main/teleport-service.ts` 实现的跨端会话移交机制（CLI ↔ Desktop ↔ Companion），通过独占事务锁、`seq` 乐观并发校验（`TELEPORT_SEQ_CONFLICT` / `TELEPORT_LOCK_HELD`）与凭据清洗防双写。
_Avoid_: Session Sync / Session Export（Export 是只读导出，Teleport 是带所有权移交的运行态接力）

**Pending Queue & Steer / Queue Policy（待发队列与插话/排队策略）**:
会话运行期间用户继续输入时的两种策略：`steer`（运行中插话纠偏，中途注入引导）与 `queue`（落盘至 `~/.equaxis/desktop-pending-queues.json`，等当前轮到达 `agent_settled` 后自动出队，并明确区分 `restored` / `interrupted` / `moved` / `denied` 状态）。
_Avoid_: Prompt Buffer（未区分落盘确认与自动续发护栏）

**SideChat（`/btw` 旁路侧聊）**:
不污染主会话上下文树的轻量只读问答抽屉，通过 `/btw` 或 `Ctrl+;` 唤起，在瞬时 CLI 超时时必须显式给出降级标记而非静默伪装成功。
_Avoid_: Subagent（SideChat 是面向用户的只读侧栏问答，不执行工具变更）

**Session Rewind / Session Fork（会话回溯与分叉）**:
`desktop/src/main/agent-bridge/session-rewind-fork.ts` 的两种历史操作：Rewind 先停运行态、生成 `.bak` 备份、按目标 `entryId` 截断 JSONL 并修复 `parentId` 链与未来条目（含 `compaction` / `model_change`）；Fork 从任意节点派生独立新会话文件。
_Avoid_: Undo（容易与编辑器撤销或 Shadow Git 文件回滚混淆）

---

## 3. 安全治理、权限模式与五层沙箱

**Permission Mode（七档权限模式）**:
`packages/protocol/permission.mjs` 定义的唯一权威 7 档运行授权模式：`default`（默认审批）、`acceptEdits`（自动放行工作区编辑）、`plan`（强制只读规划）、`auto`（受确定性策略与隔离沙箱保护的受控自治，**绝不自动放行 `high`/`blocked`**）、`dontAsk`（无头静默拒批）、`bypass`（仅限隔离沙箱内跳过交互审批，宿主机禁止）、`zen`（无限制全放行，需显式二次风险确认，受组织策略 `disableZen` 管控且禁止跨重启静默延续）。
_Avoid_: 6 档模式（旧文档表述）、`delegate`（早期历史名称，已不在 `PERMISSION_MODES` 枚举中）、Profile

**Risk Tier（四级风险评级）**:
`#protocol/permission` 定义的工具调用风险闭集：`low`、`medium`、`high`、`blocked`（另在 Descriptor 校验中保留 `unknown`）。`blocked` 永远不可进入审批或提权队列。
_Avoid_: Severity（Severity 用于提示词注入检测或缺陷分级，不用于工具风险）

**Tool Contract（五阶段单通工具管道）**:
`src/tool-contract.mjs`（`TOOL_CONTRACT_VERSION = 1`）的单一权威工具执行契约：Descriptor → Invocation → Execute（`singlePass: true`，禁止重放）→ ResultContract → Outcome。
_Avoid_: 在扩展中绕过统一管道直接写盘或二次调用工具

**Isolation Tier（五层正交沙箱）**:
`#protocol/sandbox-spec` 定义的 5 层执行隔离：`host`、`worktree`、`os-sandbox`、`container`、`ssh`。其中具备真实内核或容器边界的后端归入 `ISOLATED_SANDBOX_BACKENDS`。
_Avoid_: Sandbox Mode（易与网络策略 `none/loopback/allowlist/full` 混淆）

**Sandbox-first Escalation（沙箱首发与单次提权闭环）**:
工具命令默认先在最强允许沙箱内执行；失败后由 `denial-classifier.mjs` 区分普通代码错与沙箱边界拒绝；仅确认沙箱拒绝时生成结构化提权请求，经人工审批后单次放宽重试，绝不静默永久降级整轮会话。
_Avoid_: Fallback to Host（静默回退宿主机属于 P0 安全违规）

**Windows AppContainer / Restricted Token / Low IL / Job Object**:
`crates/equaxis-native/src/windows_sandbox/` 组合的 Windows 原生沙箱底座：`network="none"` 走零网络能力 AppContainer 实现内核断网（`kernel-none`）；文件与进程隔离采用 Restricted Token + Low Integrity Level（带并发引用计数防互毁）+ RAII NTFS ACL + Job Object（句柄加锁防 CloseHandle UAF 误杀）。
_Avoid_: 宣称 Windows `allowlist` / `loopback` 为内核级网络拦截（当前 WFP 探针保持 `wfp_rules_active = false`，走 `proxy-env` 诚实降级）

**Linux `bwrap` UDS Proxy Bridge（Linux 内核态代理网桥）**:
Linux 下 Bubblewrap（`bwrap --unshare-net`）配合宿主机 `0o600` 权限 Unix Domain Socket 过滤代理的内核级白名单网络方案（`kernel-allowlist` / `kernel-loopback`），在不给沙箱开放直连网卡的前提下完成域名过滤。
_Avoid_: 把 `proxy-env` 环境变量代理称为内核隔离

**Network Filter Proxy & DNS Pinning（过滤代理与连接层 DNS 钉选）**:
`packages/sandbox/network-proxy.mjs` 与 `src/web-crawler/pinned-fetch.mjs` 的双防线：拦截 RFC 1918、回环、链路本地、IPv6 ULA 及 4in6/NAT64/6to4/Teredo 过渡地址 SSRF，并将校验后的公网 IP 直接绑定到 socket 建连层且每跳重定向重验，封堵 DNS Rebinding TOCTOU。
_Avoid_: 仅在 `fetch` 前做一次 `dns.lookup` 而不钉选连接 IP

**TUN Fake-IP（虚拟网卡保留段 `198.18.0.0/15`）**:
本地代理客户端（如 Clash/Mihomo TUN 模式）分配给域名的基准测试保留段地址。`sandbox.network.allowTunFakeIp`（默认 `dns` 策略）允许合法域名在代理环境下解析至 Fake-IP 而不被误杀为内网 SSRF。
_Avoid_: 把 `198.18.0.0/15` 简单当成公网直放（仍须校验原始域名与白名单）

**Shell AST Policy（Fail-Closed 抽象语法树策略）**:
`src/shell-ast.mjs` 与 `src/shell-allowlist.mjs` 对 Bash 与 PowerShell 命令执行词法与语法树拆解（识别管道、命令替换、`>|` 重定向、引号逃逸、PowerShell 方法调用与括号表达式）。遇到无法无歧义解析的结构一律 Fail-Closed 升级风险或拒绝。
_Avoid_: 用简单字符串正则判断 Shell 命令是否只读

**Workspace Trust（工作区信任门禁）**:
`src/workspace-trust.mjs` 与桌面端 `workspace-trust-service.ts` 维护的项目级信任清单。未受信任工作区默认禁止自动加载项目扩展、Hooks 与放宽策略；受信任主仓派生的 Git Worktree 自动继承信任。
_Avoid_: 把 Trust 与 Permission Mode 混为一谈（未信任目录即使切 `auto` 也不能绕过项目边界）

**`protectPaths`（受保护敏感路径）**:
策略层与沙箱层共同封堵的敏感文件/目录模式（如 `.env`、`.git/`、`*.pem`、`*.key`、`~/.equaxis/agent/**`、`.equaxis/auth.json`、审批队列目录；显式豁免 `.env.example`/`.sample`/`.template`）。命中写或越权读时直接标为 `blocked`。
_Avoid_: 只在策略层拦截而不在沙箱层（`/dev/null` 掩码或 ACL）兜底

**StaleEditGuard（陈旧编辑守卫）**:
`packages/sandbox/workspace-guard.mjs` 的乐观并发写保护，比对文件读取时的快照特征，若底层文件在读取后被外部修改则拒绝覆盖写回。必须在策略与 `externalEditPolicy` 判定之后按正确顺序生效。
_Avoid_: 文件锁（File Lease 是进程间原子锁，StaleEditGuard 是防覆盖读后变更的快照校验）

**File Lease（文件租约锁）**:
`packages/protocol/file-lease.mjs` 基于 `fs.linkSync` 原子发布的跨进程排他锁，支持同进程可重入、PID 存活检测与过期 TTL 回收，用于保护共享状态文件并发写。
_Avoid_: 固定 `${file}.tmp` 覆盖写或无锁轮转

**Connector Policy（连接器四级策略）**:
`src/policy/connector.mjs` 对外部 MCP/连接器工具实施的裁决规则，按精确工具（`tool`）> 服务级（`server`）> 通配符（`wildcard`）> 分类（`category`）4 级优先级输出 `allow` / `ask` / `block`，并统一归一化 `mcp__s__t`、`mcp_s_t`、`s:t`、`s/t` 四种命名。
_Avoid_: 把外部 MCP 工具当普通内置工具放行

**Team Policy Pack（签名团队策略包）**:
`src/team-policy-pack.mjs` 定义的可签名、仅允许向更严格方向收紧（`STRICTNESS_RANKS`）的组织级治理基线，可禁用 `zen`/`bypass` 模式或限定允许权限模式集合。
_Avoid_: 允许项目仓库配置静默覆写降低个人/组织安全基线

**Prompt Injection Guard（间接提示词注入防线）**:
`packages/protocol/prompt-injection.mjs` 对网页、浏览器、MCP 等外部不可信工具输出剥离 Unicode Tag 隐写与 BiDi/零宽混淆，按 `off` / `audit` / `warn` / `quarantine` / `block` 策略拦截。
_Avoid_: 只对用户输入做校验而忽略 `tool_result` 里的间接注入

**`equaxis.event:v1:`（结构化协议事件前缀）**:
`#protocol/approval-events` 与 `#protocol/workspace-events` 共用的单一事实源状态事件信封前缀，承载 `approval.request`、`sandbox.escalation`、`approval.resolved`、`todo.snapshot`、`swarm.update`、`swarm.board_message`、`checkpoint.created`、`notification.dispatch`。TUI 与聊天正文必须过滤屏蔽该原始协议行。
_Avoid_: 用自然语言正则从 stdout/status 文本反推审批状态

**`denyRephrase`（反改写重申门禁）**:
用户在当前回合拒绝某高危意图后，阻止模型仅换措辞或微调参数再次发起等价违规审批弹窗的机制。
_Avoid_: 允许模型死循环反复弹审批框

**Cost Brake & Loop Guard（费用熔断与循环刹车）**:
`src/harness/budget-guard.mjs` 与 `src/harness/loop-guard.mjs` 执行的硬限制：累计会话费用达 `warnAtFraction`（0.8）预警、达 `maxSessionCostUsd`（默认 `2.0` USD，本仓基线 `20` USD）硬熔断；单回合最多 `30` 次工具调用、`3` 次高风险调用、同报错最多 `2` 次修复、同指纹连续 `3` 次重复调用拦截。
_Avoid_: 依赖 Prompt 软约束控制花费或死循环

---

## 4. 多代理协同、任务图与定时/持久队友

**Swarm（多代理协同团队）**:
`src/swarm/swarm-manager.mjs` 与 `.pi/extensions/swarm.ts` 驱动的会话级多代理编排，由 `coordinator` 与若干具名 `worker`（状态闭集：`working` / `waiting` / `stopped` / `killed`）通过共享公告板（`post_message` / `read_board` / `swarm_wait`）协作，写作者用隔离 Git Worktree，审查者继承工作区。默认 `swarmId` 必须按会话隔离。
_Avoid_: Agent Team（容易和 Companion 混用）、把 Swarm Worker 混入侧边栏主项目列表

**Subagent Engine（受控子代理执行器）**:
`src/subagent-executor.mjs` 与 `.pi/extensions/subagent-engine.ts` 实现的一次性受控子任务执行器，具备每模型并发桶、阶段级失败归因（MARC 风格）、机检完成证据验证与 **No-Replay（禁止自动重放可能已产生副作用的派发失败）** 铁律。
_Avoid_: 与 Swarm 混用，或对已派发子任务做盲目自动重试

**Companion（持久 AI 队友）**:
`src/companion-*.mjs` 与 `.pi/extensions/companion.ts` 驱动的跨会话持久队友系统，每个 Teammate 拥有独立工作区、独立 `HOME`、任务队列、Inbox、定时 Routine、预算上限，以及 `DELEGATE`（带 CJK 双字切词自动路由与无损交接，最大跳数 `MAX_DELEGATION_DEPTH = 3`）和 `HIRE`（上限 `MAX_TEAMMATES = 8`）协作指令。
_Avoid_: Cowork（桌面旧视图，已通过 `COWORK_ENABLED` 关闭）

**Todos / Task Graph（统一任务树与防偏航背诵）**:
`src/task-store.mjs` 与 `.pi/extensions/task-todos.ts` 实现的 DAG 任务图（`todo_write` / `task_update` / `task_list`），强制拓扑防环、单 `owner` 仅允许 1 个 `in_progress` 任务，持久化至项目隔离运行态目录，并在上下文压缩或恢复时在末尾注入 `<equaxis_active_tasks>` 背诵块防止遗忘。
_Avoid_: 仅靠 Markdown 列表写在聊天正文里跟踪长任务

**Task Acceptance（长任务证据验收）**:
`src/task-acceptance.mjs` 对任务项记录 `criteria`、`files`、`verify` 命令、`ruledOut`（已排除假设）与 `blocker`；文件元数据变化后自动失效旧测试证据并暂停直接依赖项，禁止空口手写通过。
_Avoid_: 把模型自述的 `evidence` 文本当成已验证通过的测试记录

**Scheduled Tasks（定时治理任务）**:
`desktop/src/main/schedule-runner.ts` 与 `src/scheduled-tasks-store.mjs` 实现的 5 段式 Cron 定时任务系统，强制在独立 `git worktree` 运行，附带单次与日预算 USD 熔断、历史 Patch 与账单留痕。
_Avoid_: Companion Routine（Routine 隶属 Companion Teammate 队列，Scheduled Tasks 隶属项目工作树定时治理）

**Handoff Packet（交接包）**:
`src/handoff-packet.mjs` 定义的跨代理/跨会话结构化任务交接载荷，打包目标、当前进展、已产文件与约束，避免下游只凭一句话盲干。
_Avoid_: 把整段原始对话历史直接硬拼进子代理 Prompt

**Orchestration Router（统一多代理选型路由）**:
`src/agent-orchestration-router.mjs` 定义的多代理生命周期选型单一事实源（`ORCHESTRATION_MODES` 与 `routeOrchestrationMode`），将 `subagent`（`ephemeral` 单会话子任务）、`swarm`（`collaborative` 共享板多代理协作）与 `companion`（`persistent` 跨会话持久队友）的触发边界收口到统一模型，并与桌面 `launchWorkflowPipeline` -> `SessionTaskGraph` 联动。
_Avoid_: 在扩展或 UI 中各写一套互相矛盾的多代理触发说明

---

## 5. 记忆系统、上下文卫生与模型体系

**4-Layer File Memory（纯 Node 四层文件记忆）**:
`packages/memory/` 实现的零 Python、零外部向量库本地记忆栈，按项目存储在 `~/.equaxis/projects/<slug>-<hash12>/memory/`，分为 4 层：`MEMORY.md`（入口索引）、`notes/`（分类笔记）、`wiki/`（双向链接概念图谱）、`transcripts/`（对话转录）。
_Avoid_: Python `bridge/`、`vendor/agent-memory/`、`memory.backend: "native"`（均已彻底移除废弃）

**Closed-Set Memory Types（四类闭集记忆）**:
`#protocol/memory-port` 规定的持久化长期记忆类型：`user`、`feedback`、`project`、`reference`；通过兼容 `memory_20250818` 的 6 命令（`view` / `create` / `str_replace` / `insert` / `delete` / `rename`）操作。
_Avoid_: 随意新增自定义顶层记忆分类目录

**Dreaming（三门禁四阶段记忆巩固）**:
`packages/memory/dreamer.mjs` 的离线自整理流程：先过时间间隔、新增会话量、`.dream.lock` 并发锁三重门禁，再执行 Collect → Consolidate → Prune → Refresh 四阶段更新笔记与反向链接。
_Avoid_: 在主对话每轮热路径里直接同步全量重写记忆库

**`sideQuery` JIT Recall（按需即时记忆召回）**:
`packages/memory/retriever.mjs` 结合中英双语词法/BM25 检索与相关度门控，仅按当前任务即时召回少量相关笔记注入尾段上下文，附带 `memoryAge` 新鲜度提示，不把整库塞进静态系统提示词。
_Avoid_: 把易变的 `MEMORY.md` 或动态召回块直接拼进 `systemPrompt` 前缀（会击穿 KV Cache）

**Unified Knowledge Search（跨源统一知识检索）**:
`src/unified-knowledge-search.mjs` 提供的统一知识查寻入口（`searchUnifiedKnowledge`），同时检索 `#memory` 四层文件记忆与项目 `DocWiki` 索引，执行中文 bigram 匹配、跨源去重排序并坚守外部工作区零 `.equaxis/` 瞬态污染红线。
_Avoid_: 让用户在记忆 Wiki 与文档 Wiki 之间分别手工查询且重复维护索引

**M14 Session Index（SQLite FTS5 `trigram` 会话全文索引）**:
桌面主进程维护的 `~/.equaxis/session-index.sqlite`（基于 `node:sqlite`，不可用时降级 `.json`），后台 `worker_threads` 盘扫 + `500ms` 防抖 `fs.watch`；单条索引文本上限 `64 KB`，查询 `>= 3` 字符走 FTS5 `trigram` + BM25，`< 3` 字符自动退回 `LIKE` 精确子串以兼容短中文和短标识符。
_Avoid_: 直接在线性扫磁盘 JSONL 里做桌面全局搜索，或引入需要 node-gyp 编译的第三方 SQLite 原生插件

**KV Prefix Cache & Prefix Stability（前缀缓存稳定度）**:
大模型推理对不变 `systemPrompt` 与工具 Schema 前缀的缓存命中能力。由 `src/prefix-stability.mjs` 追踪 `stableRatio`；所有每轮易变内容（记忆召回、任务背诵、时间/状态）必须放尾段或消息槽位，禁止改写稳定前缀。
_Avoid_: 在对话中途频繁抖动工具列表或往 `systemPrompt` 头部插入动态时间戳/计数器

**Deferred Tools & `tool_search`（专科工具懒加载）**:
在默认 `full` profile 下，低频专科工具保持 `defaultActive: false` 不占初始工具 Schema，模型按需通过 `tool_search` 激活，以控制冷启动上下文体积并守住 KV Prefix Cache。
_Avoid_: 未经评估就把所有专科扩展工具设为默认常驻激活，或在系统提示词中引用未暴露的延迟工具名

**Context Hygiene（上下文卫生）**:
`.pi/extensions/context-hygiene.ts` 与 `src/context-hygiene-state.mjs` 负责的超长工具输出头尾截断溢写（`headLines` / `tailLines`）、CJK Token 估算、关键决策上下文钉选（Pin）以及与修复审查的协同。
_Avoid_: 把几十 KB 原始日志原样塞进对话上下文

**Model Slots（七个功能模型槽位）**:
`src/model-slots.mjs` 统一管理的 7 个 LLM 消费位置：`main`（主会话默认模型，无回退）、`dream`（记忆巩固）、`advisor`（高风险建议）、`planner`（Plan Mode 规划）、`worker`（Swarm 并发执行）、`critic`（独立补丁审查）、`challenge`（反例设计）。后 6 项留空时自动跟随当前会话模型；`critic`/`challenge` 属于个人配置（`reviewRoutes`），项目配置严禁覆写，且支持按变更文件数或增删行数开启显式动态路由。
_Avoid_: 在某个子模块里另起一套模型选择配置键，或让仓库配置篡改用户的个人审查路由

**Magpie Adapter（Magpie 多协议适配层）**:
面向本地多协议大模型路由网关（如 `http://127.0.0.1:3425/v1`）的运行时集成，由 `.pi/extensions/provider.ts` 动态注册（含 `openai-inprior` 协议与 `thinkingLevelMap` 档位钳制），配置落盘于用户目录 `models.json` 与 `magpie.json`。调用 Pi 瞬时 CLI 执行评测或 `/btw` 时不能盲目加 `--no-extensions` 否则丢失 `magpie` Provider。
_Avoid_: 绕过 `provider.ts` 硬编码 OpenAI 协议去调 Magpie

**Credential Vault & Sync Vault（本地密文凭据库与跨机同步包）**:
**Credential Vault**（`desktop/src/main/credential-vault.ts`）使用 Electron `safeStorage` 加密本机 API Key，磁盘 `auth.json` 仅存 `${EQUAXIS_VAULT_KEY_<PROVIDER>}` 占位符，主进程在内存中按需注入子进程；**Sync Vault**（`src/sync-vault.mjs`）是带 `scrypt`/`PBKDF2` 派生与严格密钥清洗的加密配置同步包格式（`equaxis-sync-vault`）。
_Avoid_: 把明文密钥写进项目 `.equaxis/auth.json` 或诊断/同步包

---

## 6. 检查点、独立审查与评测体系

**Shadow Git Checkpoint（影子 Git 检查点）**:
`packages/sandbox/shadow-checkpoint.mjs` 与 Rust `checkpoint_engine` 在独立于用户 `.git` 的隔离仓库中创建的整仓原子快照（每 50 次触发 GC，单文件 `50 MiB` 上限，diff 截断 `1 MiB` / `8 MiB`）；非 Git 或受限环境自动降级至 `checkpoint-fallback.mjs`（`workspace-guard` 快照）。
_Avoid_: 在用户仓库自身 `.git` 里创建临时 commit 或 stash 污染提交历史

**Repair Review（常规修复独立审查）**:
`src/repair-review.mjs` 与 `src/repair-context.mjs` 在检测到代码修复请求准备收尾时，并发发起无工具的独立审查方（看补丁）与测试方（只看需求和改前片段）交叉挑刺，并要求主会话在终端运行带该轮独有 `EQX_CHECK_` 标记的验证命令。可通过 `EQUAXIS_REPAIR_REVIEW=0` 关闭。
_Avoid_: 把主会话自己口头“已修复”当成独立审查通过

**Double-Blind Verification（双盲验证）**:
`src/double-blind.mjs` 配合 `test-catalog` 的 `locked-test` 冻结执行机制：在独立审查通过且生成反例后，再由看不到候选补丁的复核方重算预期并做 SHA-256 内容锁定与内存执行（当前支持 Node 原生测试与 Python `unittest`）。任何改写断言、漏测、跳过或模型解析失败均不得标为 `equaxis-double-blind-passed`。
_Avoid_: 夸大单次双盲通过为“证明需求 100% 无缺陷”

**TaskBench（桌面隔离任务评测）**:
`docs/verification/TASK_BENCH.md` 定义的单函数（Python 3.12 `solve`）多模型隔离评测工作台：在空临时目录禁用工具/MCP/记忆运行模型，在断网只读本地镜像容器（`python:3.12-slim`）内由宿主独立判分，区分首次运行与已见回归集，导出代号化（`M1`/`M2`）脱敏报告。
_Avoid_: 把 TaskBench 混同于仓库级 SWE-bench 补丁评测或 `eval:bench`

**`eval:bench`（治理契约离线基准评测）**:
`scripts/eval-benchmark.mjs` 运行的本地确定性策略、权限、协议与轨迹离线基准套件（`benchmarkKind: "governance-contract"`），用于治理规则与协议回归门禁，不依赖外网模型，不能替代真实端到端 Agent 智商评测。
_Avoid_: `harbor_eval`（已彻底移除的历史评测目录）、把离线治理规则 100% 通过当成真实 LLM 端到端能力证明

**Live Agent Benchmark（真实端到端智能体评测 `eval:live`）**:
`scripts/live-bench-tasks.mjs`（30 道跨编码/通用文档/研究综合/长程恢复真实沙盒任务与确定性机器打分器）与 `scripts/live-agent-bench.mjs` 组成的真评测框架，支持零 API Key 双边防假绿验证（`npm run eval:live:dry`：空解必 0/30 FAIL、参考解必 30/30 PASS）及带隔离 `EQUAXIS_HOME` 的 `raw` vs `full` 实时 A/B 对照（自动触发负优化与 Token 膨胀预警）。
_Avoid_: 用无真实解题过程的静态规则单测充当 Agent 端到端效果评测

**ModelEvalWorkbench（模型横向对比面板）**:
桌面端 `models:compare` 多模型并行输出对比工作台，对比时必须先判断各目标是否执行失败，绝不能把两个都报错的空输出标为「100% 一致」。
_Avoid_: 用 `--no-extensions` 跑对比导致 Magpie 等动态 Provider 100% 失败

---

## 7. PA 异地远控与多机舰队

**PA（Personal Assistant / 异地远控与多机舰队）**:
Equaxis 的手机/网页远程操控本地多台电脑的体系（协议 v2：`src/pa-relay/protocol.mjs`），覆盖电脑端节点（Desktop `PaFleetManager` 或 CLI `uplink.mjs`）、中继（本地 `local-relay.mjs` 或 `relay/` Cloudflare Worker + Durable Objects）、浏览器 PWA（`/app.js` + `/sw.js`）与独立 Android 客户端（`mobile/` Flutter）。
_Avoid_: Companion PWA（Companion 是本地队友网页，PA 是远程多机节点控制面）

**Fleet / Node / Uplink / Node Downlink（舰队与节点上下行）**:
同一用户授权接入的多台受控电脑组成 **Fleet（舰队）**；每台电脑以 `nodeId` 作为 **Node** 主动出站连向中继的 `/ws/node`（CLI 侧称 **Uplink**，桌面端接收并执行远控命令的模块称 **Node Downlink**）。
_Avoid_: 在局域网暴露未认证入站控制端口替代出站连接

**One-Time Pairing & `deviceToken`（一次性扫码/6 位码配对与单设备凭据）**:
通过 `pair_create` 生成 5 分钟有效（错 5 次作废）的 6 位数字 `pairCode` 与不含长期密钥的 `#pair=<pairId>` 链接，新设备 `pair_claim` 后由已授权端核对 4 位核验码批准（`pair_approve`），中继签发绑定单个 `deviceId` 的独立 `deviceToken`，支持 `device_revoke` 单设备即刻吊销。
_Avoid_: 把全局共享 `RELAY_TOKEN` 直接塞进二维码或 URL Query 分发

**Dispatch Idempotency（派单幂等三段式：`cmdId` / `dispatch_ack` / `turn_bound`）**:
手机先本地落盘带唯一 `cmdId` 的 Outbox 记录；中继持久化后回 `dispatch_ack(queued)`；电脑登记 24h `DispatchDedupLedger` 后在启动模型前立刻回 `dispatch_ack(received)` 与 `turn_bound(sessionId, turnId)`，把新对话气泡与真实会话提前绑定并允许首段非空正文直接刷新（`immediateFirstText`），载荷冲突直接拦截。
_Avoid_: 等 `cmd_result` 回来才显示首字，或在节点回执前就从离线队列删掉指令

**Stream Sequence & Resume（流序号与断点补帧）**:
电脑端 `SessionStreamRingBuffer` 为每个会话运行实例分配 `streamId` 与单调递增 `seq`；客户端锁屏或切网重连后发 `resume_session(sessionId, streamId, afterSeq)` 增量补齐漏帧，超出窗口则返回 `snapshot_required` 拉取最新快照。
_Avoid_: 断线重连后只刷新会话列表而不按 `seq` 补帧

**Desktop Prewarm Pool（桌面真实候选预热池）**:
`desktop/src/main/pa-fleet/desktop-prewarm.ts` 维护的单机单槽位受控空会话预热池，提前准备已授权项目的真实运行时，首次派单时认领并如实上报 `warmHit`，未认领空会话在列表中隐藏。
_Avoid_: 仅校验目录就返回 `skipped: "direct-rpc"` 并在网页伪装显示「直连就绪」

**WebRTC DataChannel Direct（可选认证直连通道）**:
经已认证中继定向交换 `rtc_signal` 建立的辅助加速通道：桌面端由 Electron 渲染进程懒加载 `pa-rtc-host.ts` 承载原生 `RTCPeerConnection` 并经受信任 IPC 桥接主进程 `PaRtcBridge`；打洞超时 `> 2.5s` 静默回退 WSS；以 `connGen` + `seq` 去重，且**强制禁止 `resolve_approval` / `approve_action` 走 WebRTC 直连**（审批必须走带 HMAC-SHA256 签名的 WSS 链路）。
_Avoid_: 在 Node 主进程引入原生 C++ WebRTC 绑定，或向 WSS 与 WebRTC 两条通路同时双发同一条指令

---

## 8. 可观测性、桌面架构与 CI 工程门禁

**TelemetryHub & Metadata-Only `events.jsonl`（遥测总线与控制面日志）**:
`packages/observability/` 提供的结构化事件总线与轮转落盘（默认 `5 MiB × 5`，总计 `25 MiB`），遵循「控制面与数据面分离」：主遥测流只记录延迟、Token、成本、错误、Prefix 稳定率与精确 `entryId` 指针，绝不默认内联大段 Prompt 或源码。
_Avoid_: 把完整思维链和工具原始输出塞进 `events.jsonl`

**Observability Center & Trace Regression（观测中心与轨迹回归）**:
桌面端 `ObservabilityView.tsx` 与 `observability-service.ts` 聚合的 Traces、Span 时间线、OTel/OTLP、Memory 与 Harness 视图，支持按不可变 `runId`（`${traceId}@${anchor}`，兼容旧版 `traceId#N` 序号展示）拆轮排查、联查对话原文与保存回归用例。
_Avoid_: 仅凭 `±6s` 时间窗猜测对齐事件与原文，或在 Pi `message_end` 里读 `getLeafId()`（存在 Off-by-One 错位，必须锚定 `turn_end` 原生 `messageEntryId`）

**OTLP Exporter（远端遥测导出器）**:
`packages/observability/otlp.mjs` 的零第三方依赖 OTLP/HTTP JSON 导出器：默认强制剥离源码正文并执行 `full` 级别脱敏（`stripSourceBodyAndRedact`），`enforceOtlpRedactionMode()` 会阻止 `"disabled"` 绕过并强制升级为 `"full"`（显式指定 `"preview"` 时保留预览清洗级别），且对 `span.name` 与 `events[].name` 兜底清洗，默认关闭远端上报。
_Avoid_: 允许配置 `redactionMode: "disabled"` 绕过外发脱敏，或在默认 OTLP Span 名称中直接拼接未脱敏任务正文

**Doctor Registry（健康探针注册表）**:
`#observability/doctor` 与 `src/runtime-doctor.mjs` 驱动的自检系统（`equaxis doctor [--json]`），检查 Node 版本（`>= 22.19.0`）、Pi 锁文件对齐、扩展信任、沙箱后端、模型槽位与凭据状态；可选缺失标为 `WARN`，仅阻断项导致失败。
_Avoid_: 把未安装的可选协议工具（如 `debugpy`）标为硬性 `FAIL`

**Equaxis Native（`equaxis-native` Rust 辅助底座）**:
`crates/equaxis-native/` 编译的独立原生二进制，通过 stdio NDJSON-RPC 提供文件搜索索引（`fs_engine`）、Git 操作（`git_engine`）、PTY 终端（`pty_engine`）、路径守卫（`path_guard`）、Shadow Git 检查点（`checkpoint_engine`）与 Windows 沙箱（`windows_sandbox`）。内置有界线程池（`24 workers / 256 queue`）以及对 `health.ping`、`pty.write`、`pty.resize`、`sandbox.kill` 的独立快路径。
_Avoid_: 在主分发线程同步阻塞 `pty.write`

**Declarative RPC Registry（声明式单源 RPC 注册表）**:
`desktop/src/shared/rpc/registry.ts` 与 `domains/*.ts`（14 个领域）组成的桌面端 IPC/HTTP RPC 单一事实源，统一驱动 `main`、`preload`、`client`、`protocol` 与运行期 `isDesktopRpcMethod()` 校验。
_Avoid_: 在 main、preload、client 三处各自手工抄写方法名和类型

**Store Slices & Session Retention LRU（领域状态切片与有界内存淘汰）**:
`desktop/src/renderer/store/slices/` 按领域拆分的 Zustand 状态管理（`session` / `workspace` / `layout` / `governance` / `todos` / `pa` 等），配合 `session-retention.ts` 的 LRU 上限（默认 `12` 会话、`400` 条消息、`200` 张工具卡）和 `sessionsReadRange` 滑动窗口分页控制内存。
_Avoid_: 新增会话级缓存 Map 却忘记在 `pruneSessionCaches` 与 `deleteSession` 里同步清理

**`equaxis-sandbox://`（MCP App 独立沙箱协议）**:
`desktop/src/main/mcp-sandbox-protocol.ts` 注册的自定义协议，用于隔离渲染 MCP `ui://` 资源（`sandbox="allow-scripts"`、严格 CSP、`512 KB` 体积上限、随机 `nonce` `postMessage` 校验与 HTML 实体/标签清洗）。
_Avoid_: 用无隔离 `srcDoc` 或裸 `<webview>` 渲染外部 MCP UI

**Hooks 5-Stage Lifecycle（五阶段生命周期钩子）**:
`src/hooks-engine.mjs` 与 `#protocol/hooks-schema` 驱动的确定性钩子引擎：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`SessionShutdown`，合并 `~/.equaxis/hooks.json` 与 `.equaxis/hooks.json`，强制 `shell: false`、环境密钥剥离与 `500–60000ms` 超时进程树强杀。
_Avoid_: 在高频钩子热路径里未缓存地同步调用 `spawnSync("git")`

**CI Static Gates & Ratchets（十项静态门禁与棘轮）**:
`npm run check` 串行执行的 10 项门禁：`check-types`、`check-arch-deps`（四包 DAG 与桌面白名单）、`check-spawn-hygiene`、`check-pi-versions --strict-lockfile`、`check-error-visibility`（TS AST 禁止未注释空 `catch`，合法忽略必须写 `// catch-ok: <原因>`）、`check-file-size`（1500 行非阻断告警与基线棘轮）、`check-extension-commands`、`check-i18n-ratchet --strict`、`check-a11y-icon-buttons`、`check-docs-drift`。
_Avoid_: 靠裸空 `catch {}` 吞错、删测试或绕过门禁强行合入

**Workspace UI Profile（工作区渐进式 UI 形态）**:
`desktop/src/renderer/lib/workspace-profile.ts` 依据当前目录是否为 Git 仓库派生的界面形态（`git_repo` vs `general_folder`），在非 Git 通用目录自动隐藏分支/Diff 噪音控件并展示克制「通用目录」胶囊，配合三层渐进权限菜单降低非代码用户心智负担。
_Avoid_: 在纯文档或通用目录中强行铺满不可用的 Git 分支与 Diff 按钮

**Desktop Transport Policy（桌面传输单栈策略）**:
`src/runtime-transport-policy.mjs` 定义的桌面运行态后端偏好事实源（`resolvePreferredDesktopTransport` / `auditDesktopBypassDrift`），收敛 Direct Pi RPC 与 Hub Daemon 双栈决策并在 `config-signature.ts` 输出非破坏性传输诊断，便于演进至单栈架构。
_Avoid_: 在主进程多处各写一套互不对齐的 Direct/Hub 选择分支

**Release Readiness Gate（发布就绪门禁 `check:release`）**:
`scripts/check-release-readiness.mjs` 执行的跨包版本对齐（4 处版本源）、Desktop `globals.css` 与 PA `pwa-styles.mjs` 三套主题主强调色比对、npm 分发文件白名单卫生及公开渠道滞后审计；默认模式输出告警，`--strict` / `--strict-theme-sync` 遇漂移直接硬阻断（exit 1）。
_Avoid_: 仅口头核对版本号或漏检跨端视觉主题漂移即直接发版

---

## 9. 人机协同 RSI 与通用 Agent 能力

**Human-in-the-Loop RSI（人机协同递归自进化）**:
由 `#observability/friction`（8 类脱敏摩擦信号提取、确定性聚类与前后对照窗口归因）、`src/rsi-engine.mjs`（跨遥测、策略热点、模型路由纯建议、记忆漂移与技能候选的统一巡检）、`src/refine-store.mjs`（含 `skill` 白名单、人类协同编辑、写前校验、带批注驳回与冲突保护回滚的提案账本）及桌面端 `RefineTab.tsx` 构成的受控自进化闭环。任何改进仅在人类显式审核（`approvedBy: "human"` / `editedBy: "human"`）后生效，安全策略内核严禁自改，模型选择严守“模型由用户决定”仅输出建议。
_Avoid_: 无人值守自动改写系统提示词/安全策略，或缺乏前后对照样本校验即宣称“效果提升”

**Document Tools（零重依赖通用文档与结构化数据工具）**:
`src/document-parser.mjs` 与惰性扩展 `.pi/extensions/document-tools.ts`（`document_inspect` / `document_query`，`defaultActive: false`）提供的纯 Node 文档解析能力：基于内置 `zlib` 安全解压 ZIP 中央目录（含条数与解压体积炸弹防护）解析 XLSX/DOCX/PPTX，同时支持 CSV/TSV/JSON/JSONL/HTML/PDF 文本提取与结构化过滤分组聚合；严格拦截越界路径与 `.env`/私钥等高敏凭证文件，输出保持受间接提示词注入防线守护。
_Avoid_: 在主运行时引入重型二进制解析器或将外源文档工具列入 `TRUSTED_LOCAL_TOOLS` 免检清单

**Personal Home（个人顶层空间 `~/.equaxis/personal/`）**:
脱离 Git 项目仓库的跨会话个人管家空间（由 `#protocol/equaxis-paths` 与 `#protocol/personal-space` 定义，主存储归 `src/personal/`），集中存放个人档案与主节点角色（`profile.json`，首版单主节点 `primary` 持唯一写权威，执行节点 `executor` 默认 `memoryVisibility: "none"`）、跨会话稳定个人待办与持续跟进（`todos.json`）、独立零 LLM 提醒（`reminders.json`）、PA 统一收件箱（`inbox.json`）、作用域化常驻授权（`standing-grants.json`）及个人默认工作区（`workspace/`）。
_Avoid_: 把个人待办绑定到单会话 `sessionId`、把个人状态混入 `fleet_state` 全局广播或向外部业务仓库写入个人瞬态文件

**ReminderDispatcher（独立零 LLM 提醒派发轨）**:
`src/hub-daemon/reminder-dispatcher.mjs` 实现的独立调度执行轨，与 `AgentTaskQueue`（`schedule-loop.mjs`）共用 `#protocol/schedule-spec` 时间表达式但物理隔离文件锁与执行循环；到期时 0 LLM 调用、0 预算门槛，直接落盘 PA Inbox 并按 `deliveryMode`（`interrupt_now` / `digest_later` / `silent_log`）投递，确保长耗时 Agent 任务或模型故障绝不阻塞准点提醒。
_Avoid_: 把普通喝水/会议提醒塞进拉起 CLI 子进程的 `AgentTaskQueue` 串行队列

**Standing Grants（作用域化常驻自动化授权）**:
`src/personal/standing-grants.mjs` 与 `#protocol/personal-space` 定义的最小权限自动化授权记录：首期仅绑定用户显式批准的单条定时任务或 Watcher，限定无通配符的工具白名单、单次与累计 USD 硬预算及有效期，并以任务 `prompt` / 工具集 / 数据源 / `cwd` 的 SHA-256 指纹锁死；任一变更立即失效并要求人工重审，支持桌面端一键吊销。
_Avoid_: 使用通配符 `*`、脱离具体任务的全局免审规则，或在未验证运行期预算硬熔断前放开长期自动化执行

