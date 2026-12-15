# Equaxis 治理与策略引擎

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0` · 策略引擎 `src/policy.mjs` + `#protocol/permission`

Equaxis 的所有工具调用、Shell 命令、文件系统写入、外部连接器访问及预算限制均由集中式策略引擎 [src/policy.mjs](../src/policy.mjs) 与可靠运行扩展 [.pi/extensions/reliability-harness.ts](../.pi/extensions/reliability-harness.ts) 联合治理，并与 [tool-contract.mjs](../src/tool-contract.mjs) 的 5 阶段单通管道及 [SANDBOX.md](SANDBOX.md) 深度联动。

---

## 1. 分层配置与策略版本（`policyRuleVersion`）

治理配置由内置默认树 [src/config/defaults.mjs](../src/config/defaults.mjs)（`DEFAULT_EQUAXIS_CONFIG.reliability`）与项目配置 `.equaxis/equaxis.json`（本仓自举模板见 [.pi/equaxis.json](../.pi/equaxis.json)，校验清单 [.pi/equaxis.schema.json](../.pi/equaxis.schema.json)，外部项目兼容回退 `.pi/equaxis.json`）合并加载：

| 配置项 | `DEFAULT_EQUAXIS_CONFIG.reliability` 基线 | 项目配置默认覆写 | 语义说明 |
| --- | --- | --- | --- |
| `mode` | `"enforce"` | `"enforce"` | 支持 `enforce`（强制拦截与审批）/ `audit`（仅记录不阻断）/ `off`（关闭） |
| `traceDir` | `".equaxis/runtime"` | `".equaxis/runtime"` | 工具轨迹、预算状态与审批队列目录（默认重定向至 `~/.equaxis/projects/<slug>-<hash>/runtime`，不污染外部工作区） |
| `protectPaths` | `[".env", ".git/", "node_modules/", "*.pem", "*.key", ".equaxis/runtime/approvals/", ".pi/runtime/approvals/"]` | 继承/扩展 | 受保护敏感路径清单（`matchesProtectedPath` 对 `.env.example`、`.env.sample`、`.env.template` 显式豁免） |
| `approval` | `{ highRiskBash: true, writesOutsideWorkspace: true }` | 继承 | 触发人工审批门禁的核心高危类别 |
| `externalEditPolicy` | `"prompt"` | `"auto"`（配合 `externalEditRoots: ["<workspace>"]`） | 工作区外编辑策略（支持 `prompt` / `auto` / `deny`） |
| `timeoutMs` | `120_000` | 继承 | 单次审批与受管执行默认超时上限 |
| `webQueue` | `{ enabled: true, timeoutMs: 60000 }` | 继承 | 桌面端/异步审批队列投递通道与超时 |
| `denyRephrase` | `true` | `true` | 禁止模型被拒后仅改写措辞再次发起等价违规动作 |
| `batchPerTurn` | `true` | `true` | 同回合内将多个待批动作聚合为批量审批 |
| `limits` | `{ maxToolCallsPerTurn: 30, maxHighRiskCallsPerTurn: 3, maxRepairAttemptsPerError: 2, maxRepeatedCalls: 3 }` | 继承 | 单回合调用次数、高风险上限与循环刹车 |
| `costBrake` | `{ enabled: true, maxSessionCostUsd: 2.0, warnAtFraction: 0.8 }` | `maxSessionCostUsd: 20` | 会话累计花费告警阈值与硬熔断预算 |
| `promptInjection` | `{ enabled: true, mode: "block", minSeverity: "high" }` | 继承 | 外部输出/网页内容的提示词注入防御 |

`src/policy.mjs` 导出 `policyRuleVersion` 标识当前规则代次，用于跨运行端（CLI / 桌面端 / 回合轨迹）的一致性核验。

---

## 2. 风险评级（`RISK`）与七档权限模式（`PERMISSION_MODES`）

### 2.1 四级风险判定

工具调用通过 `classifyToolCall` 与注册表 `TOOL_CLASSIFIER_REGISTRY`（`src/policy.mjs`）映射至 4 级风险判定（见 [packages/protocol/permission.mjs](../packages/protocol/permission.mjs) `RISK`）：

- **`low`**：工作区内的纯只读检索、文件查看、状态查询或安全只读命令，在非阻断模式下自动执行。
- **`medium`**：工作区内部常规文件修改、非破坏性测试运行或受限构建命令，依当前权限模式决定自动放行或确认。
- **`high`**：高风险 Shell 指令（`classifyBash` 识别到的网络外联、全局安装、系统配置改写、删除大范围文件等）、向工作区之外写入（`isOutsideWorkspace`）或需沙箱升级的操作，在 `enforce` 模式下要求人工审批（HITL）或强制约束在强隔离后端中。
- **`blocked`**：明确危害宿主机安全或绕过保护边界的指令（如直接读写或外泄 `.env` / 私钥 / `~/.equaxis/agent/**` / `.equaxis/runtime/approvals/` 等命中 `matchesProtectedPath` 的受保护路径、格式化磁盘、强制提权破坏命令），**无条件拒绝且禁止进入提权/审批队列**。

### 2.2 七档运行权限模式

`packages/protocol/permission.mjs` 定义了 7 种 `PERMISSION_MODES`，并通过 `projectReliabilityConfigForMode` 与 `evaluateDesktopPermissionMode`（联动环境变量 `EQUAXIS_DESKTOP_PERMISSION_MODE`）统一映射 CLI 与桌面端的执行策略；同时可通过 [src/team-policy-pack.mjs](../src/team-policy-pack.mjs) 的签名组织策略包（`allowedPermissionModes` / `disableZen` / `disableBypass`）向更严格方向单向收紧：

| 权限模式 | 行为与守卫特性 |
| --- | --- |
| `default` | 遵循标准 `enforce` 规则：工作区读安全放行，文件写入与高风险动作受相应审批/范围约束 |
| `acceptEdits` | 自动放行工作区范围内的常规文件编辑，但高风险 Shell 与越界写入仍受审批守卫 |
| `plan` | 强制只读规划模式：依据 `PLAN_READ_ONLY_TOOLS` 白名单与 `hasMutatingShellSyntaxForPlan` 拦截任何文件修改与写入型/变更型 Shell 语法 |
| `auto` | 自动护栏模式：借助 `ISOLATED_SANDBOX_BACKENDS` 约束，要求自动放行的命令必须落于真实隔离沙箱（`os-sandbox` / `container` 等）之中，**绝不自动放行 `high` 或 `blocked`** |
| `dontAsk` | 静默非交互模式：禁止弹出阻塞式交互询问，未获预授权的需审批动作直接按拒绝处理，适合 CI 与非交互脚本 |
| `bypass` | 调试/受控全放行模式：跳过常规交互门禁，仅限隔离沙箱（`bwrap`/`container`/`os-sandbox`）内允许启用，宿主机强制禁止 |
| `zen` | 无限制全放行模式：跳过审批、受保护路径、明文密钥拦截、连接器限制与沙箱约束；需显式二次风险确认、禁止跨重启自动沿用，并受组织策略 `disableZen` 封禁管控 |

---

## 3. Shell AST 解析与 `connectorPolicies` 优先级

### 3.1 Fail-Closed Shell 抽象语法树分析

Equaxis 不依赖脆弱的单层正则匹配命令字符串，而是通过 [src/shell-ast.mjs](../src/shell-ast.mjs) 与 [src/shell-allowlist.mjs](../src/shell-allowlist.mjs) 对 Bash 与 PowerShell 脚本执行 AST 级语法解析：

- 递归拆解多条语句、管道（`|`）、逻辑连接（`&&` / `||` / `;`）、命令替换（`$(...)` / 反引号）、子 Shell 与 I/O 重定向目标；
- 对每段拆分出的原子命令分别检索安全只读白名单与敏感路径重定向；
- **失败封闭（Fail-Closed）原则**：若脚本包含无法无歧义解析的动态混淆结构、未闭合引用或超深嵌套语法，解析器直接拒绝静默降级为 `low`，一律升级风险或触发拦截。

### 3.2 `validateToolInput` 与 `connectorPolicies`

在进入执行前，`validateToolInput`（`src/policy.mjs`）检查参数结构与路径合法性；对于外部连接器及扩展工具，`resolveConnectorToolPolicy`（[src/policy/connector.mjs](../src/policy/connector.mjs)）支持按工具、服务或分类配置 `connectorPolicies`，并严格遵循四级优先级 **`tool` > `server` > `wildcard` > `category`**（裁决结果 `allow` / `ask` / `block`），同时识别 `mcp__<server>__<tool>`、`mcp_<server>_<tool>`、`<server>:<tool>` 与 `<server>/<tool>` 等多种连接器命名规范，确保第三方连接器无法借模糊命名冒充只读工具。连接器与 Hook 策略完整配置见 [HOOKS_AND_MCP.md](HOOKS_AND_MCP.md)。

---

## 4. 审批门禁（HITL）、规则持久化与队列机制

由 [src/harness/approval-flow.mjs](../src/harness/approval-flow.mjs)、[src/approval-queue.mjs](../src/approval-queue.mjs) 与 [src/harness/permission-cli.mjs](../src/harness/permission-cli.mjs) 协同实现：

- **交互式多端审批通道**：
  - **CLI / TUI 2.0**：通过 `ctx.ui.select` 弹出高危确认，提供“本次允许（一次性放行）”“加入会话允许规则”或“拒绝并附原因”等选项；
  - **桌面端 / 异步通道**：当启用 `webQueue` 时，审批请求持久化写入用户隔离运行态目录 `~/.equaxis/projects/<slug>-<hash>/runtime/approvals/` 队列目录（默认等待 `timeoutMs: 60000`），由 `@equaxis/desktop` 前端弹出结构化卡片供用户确认。
- **规则查询与持久化管理**：会话内提供 `/mode`、`/equaxis-mode` 与 `/approval-rules` 命令，支持在运行期切换权限模式、查看当前已授信命令指纹以及清理/持久化会话审批放行规则；当配置 `batchPerTurn: true` 时，多个并发高危动作会被打包合并，减少交互打断。
- **反绕过（`denyRephrase`）**：当用户拒绝某项高危操作时，`denyRephrase: true` 会将等价意图标记在当前回合状态中，阻止智能体通过微调参数或换个说法反复试探审批弹窗。
- **关于 `--approve` 参数的说明**：Equaxis 主启动器（[scripts/equaxis.mjs](../scripts/equaxis.mjs)）并不把 `--approve` 作为会话自动放行开关；`--approve` / `--no-approve` 是上游 Pi `1.8.0` 包管理 CLI（`install` / `remove` / `update` / `list` / `config`）中用于显式信任项目本地扩展包的标志。Equaxis 运行期的人工审批统一由上述 Harness 队列、`ctx.ui.select` 与 `/approval-rules` 控制。

---

## 5. 回合限流（Budgets）、成本熔断与循环检测

为防止智能体陷入死循环或失控消耗 Token，[src/harness/budget-guard.mjs](../src/harness/budget-guard.mjs)、[src/harness/loop-guard.mjs](../src/harness/loop-guard.mjs)、[src/harness/session-state.mjs](../src/harness/session-state.mjs) 与 `shouldBlockForLimits`（`src/policy.mjs`）共同执行以下硬限制：

- **单回合预算上限（`limits`）**：
  - `maxToolCallsPerTurn: 30`（单回合最多工具调用次数）
  - `maxHighRiskCallsPerTurn: 3`（单回合最多高风险工具调用次数）
  - `maxRepairAttemptsPerError: 2`（同一失败报错的最大自动修复尝试次数）
  - `maxRepeatedCalls: 3`（相同指纹工具调用的连续重复检测阈值，`loop-guard` 触发中断）
- **会话成本制动（`costBrake`）**：按模型定价与实际使用量累计估算会话费用；当达到 `warnAtFraction`（`0.8`）时向用户发出预算预警；一旦达到 `maxSessionCostUsd`（默认 `2.0` USD，仓库 `.pi/equaxis.json` 配置为 `20` USD）立即触发硬熔断，停止继续派发收费请求。

---

## 6. 契约一致性、`StaleEditGuard`、回滚保障与提示注入防护

- **单一工具契约防旁路**：借助 [src/tool-contract.mjs](../src/tool-contract.mjs) 的 `wrapToolExecution`（`singlePass: true`），策略审批后的入参无法在执行途中被隐式替换或二次重放。
- **防陈旧覆写（`StaleEditGuard`）**：[packages/sandbox/workspace-guard.mjs](../packages/sandbox/workspace-guard.mjs) 中的 `StaleEditGuard` 跟踪智能体读取文件时的快照特征，若底层文件在读取后被外部或并发进程修改，拒绝直接按过期认知覆盖写回。
- **写入前 Checkpoint 与一键回滚**：在任何文件变更发生前，[src/checkpoint-manager.mjs](../src/checkpoint-manager.mjs) 自动落盘回合快照（`shadow-git` 主后端 + `workspace-guard` 回退，每 `SHADOW_GC_INTERVAL = 50` 触发维护）；桌面端还支持通过 `sessionRewindOperation` 停止活跃运行态、`.bak` 备份并基于 `parentId` 链精准回退历史分支。
- **提示注入守卫（`promptInjection`）**：依据 [prompt-injection.mjs](../packages/protocol/prompt-injection.mjs) 与默认策略（`enabled: true, mode: "block", minSeverity: "high"`），对进入模型上下文的不可信文本实施高危注入检测与阻断。

---

## 7. 模式差异与已知边界

| 运行模式 | 策略评估 | 高风险阻断与审批 | 迹线留存 |
| --- | --- | --- | --- |
| `enforce`（默认） | 启用 | 严格强制拦截与 HITL 审批 | 记录到 `~/.equaxis/projects/<slug>-<hash>/runtime` |
| `audit` | 启用 | 仅标记告警，不阻断实际执行 | 完整留存命中轨迹 |
| `off` | 停用 | 不做策略拦截（保留底层沙箱基础边界） | 最小化状态记录 |

**真实安全边界说明**：当操作者在交互式终端内亲自输入 `! <命令>` 或 `!! <命令>` 直接调用本地 Shell 时，该操作属于用户本人在本地终端的主动执行，而非智能体模型发起的工具调用，因此不经过 Equaxis 策略与审批闭环。

如需查阅全量 CLI 控制指令与 `.equaxis/equaxis.json` 策略配置键值，请参阅 [CLI_REFERENCE.md](CLI_REFERENCE.md) 与 [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md)。
