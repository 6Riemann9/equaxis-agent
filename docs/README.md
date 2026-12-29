# Equaxis 文档索引

本目录按用途将 `equaxis-agent` 文档分为 **根目录稳定入口** 与 **6 个专题子目录**。用户手册与代码或测试直接引用的文档保留在 `docs/` 根目录，其余工程规范、决策记录、PA 远控、验收评测、路线图与历史归档按目录分放。

> 仓库根入口：[README.md](../README.md) · [README.zh-CN.md](../README.zh-CN.md) · [AGENTS.md](../AGENTS.md) · [GLOSSARY.md](../GLOSSARY.md) · [CONTRIBUTING.md](../CONTRIBUTING.md) · [CHANGELOG.md](../CHANGELOG.md)

## 1. 工程规范与架构决策（动手改代码前先看）

编码 Agent 自动加载入口见仓库根 [AGENTS.md](../AGENTS.md) 与 [GLOSSARY.md](../GLOSSARY.md)。

| 文档 | 内容 |
|---|---|
| [engineering/DEV_PITFALLS.md](engineering/DEV_PITFALLS.md) | 历史踩坑根因、12 条防回归红线、当前已知缺口与定向回归命令表 |
| [engineering/CHANGE_PLAYBOOK.md](engineering/CHANGE_PLAYBOOK.md) | 新增配置、扩展、工具、Desktop RPC、设置 Tab、`<equaxis_*>` 标签及升级 Pi 的多文件接线清单 |
| [engineering/DESIGN_SYSTEM.md](engineering/DESIGN_SYSTEM.md) | 跨端前端设计语言：三套主题令牌（`obsidian` / `celadon` / `atelier`）、圆角、字体栈、动效、Z-Index 与原语门禁 |
| [engineering/RUNTIME_STATE_AND_ENV.md](engineering/RUNTIME_STATE_AND_ENV.md) | `~/.equaxis/` 与项目内状态目录、监听端口、环境变量清单与 `<equaxis_*>` 控制标签 |
| [engineering/PROTOCOLS_MAP.md](engineering/PROTOCOLS_MAP.md) | Pi RPC、Desktop IPC、Hub Daemon、Native NDJSON-RPC、PA Relay / WebRTC、ACP、MCP 与 DAP 通信协议与超时预算 |

### 架构决策记录（`docs/adr/`）

| ADR | 决策结论 |
|---|---|
| [adr/0001-upstream-pi-without-fork.md](adr/0001-upstream-pi-without-fork.md) | 通过公开扩展契约集成上游 Pi 内核，不分叉源码 |
| [adr/0002-pure-node-memory-and-sqlite-fts5.md](adr/0002-pure-node-memory-and-sqlite-fts5.md) | 纯 Node 四层文件记忆与内置 SQLite FTS5，移除 Python 与向量库依赖 |
| [adr/0003-telemetry-control-data-plane-split.md](adr/0003-telemetry-control-data-plane-split.md) | 遥测控制面与对话数据面物理分离，脱敏边界设在跨界导出时刻 |
| [adr/0004-windows-sandbox-honest-wfp-downgrade.md](adr/0004-windows-sandbox-honest-wfp-downgrade.md) | Windows 沙箱网络隔离诚实探测，仅无网模式声明内核强制 |
| [adr/0005-pa-wss-primary-and-renderer-webrtc.md](adr/0005-pa-wss-primary-and-renderer-webrtc.md) | PA 远控以认证 WSS 中继为主通道，渲染层承载可选 WebRTC 且审批强禁直连 |
| [adr/0006-shadow-git-isolated-checkpoints.md](adr/0006-shadow-git-isolated-checkpoints.md) | 使用独立 Shadow Git 仓库管理回合 Checkpoint，不触碰用户 `.git` |
| [adr/0007-three-profiles-and-multi-agent-boundaries.md](adr/0007-three-profiles-and-multi-agent-boundaries.md) | 收敛为三档 Profile 与懒加载工具目录，划清 Swarm / Subagent / Companion 边界 |

## 2. 安装、上手与用户手册（根目录路径锁定）

下列文档由 `scripts/check-docs-drift.mjs` 校验存在性与文档索引链接，路径固定在 `docs/` 根目录。

| 文档 | 内容 |
|---|---|
| [INSTALL.md](INSTALL.md) | 安装方式、前置依赖与产物完整性校验 |
| [QUICKSTART.md](QUICKSTART.md) | 30 秒快速上手与常用命令 |
| [DESKTOP_GUIDE.md](DESKTOP_GUIDE.md) | Equaxis Desktop 桌面工作台功能与操作指南 |
| [CLI_REFERENCE.md](CLI_REFERENCE.md) | CLI 子命令与参数参考（由 `npm run docs:gen` 自动生成，勿手改） |
| [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md) | 全量配置项与默认值参考（由 `npm run docs:gen` 自动生成，勿手改） |
| [UPGRADING.md](UPGRADING.md) | 版本升级与配置迁移步骤 |
| [TROUBLESHOOTING.md](TROUBLESHOOTING.md) | 常见故障排查与 `equaxis doctor` 诊断 |

## 3. 核心架构、安全隔离、扩展与发布（根目录稳定路径）

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | 分层微内核依赖 DAG、运行时拓扑与模块职责 |
| [SANDBOX.md](SANDBOX.md) | 5 层隔离模型（Host / Worktree / OS Sandbox / Container / SSH）与网络过滤代理 |
| [POLICY.md](POLICY.md) | 策略评估、风险分级、7 档权限模式、Shell AST 守卫、成本熔断与审批门禁 |
| [MEMORY.md](MEMORY.md) | 纯 Node 四层文件记忆、离线 Dreaming 与 SQLite FTS5 会话全文检索 |
| [SWARM_AND_TODOS.md](SWARM_AND_TODOS.md) | Swarm 多代理协作看板与统一任务树（Todos） |
| [COMPANION.md](COMPANION.md) | Companion 持久队友架构与使用说明 |
| [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md) | 自托管 Hub Daemon 部署、鉴权与远程同步 |
| [HOOKS_AND_MCP.md](HOOKS_AND_MCP.md) | 生命周期 Hooks 与 MCP 服务器集成、工具策略与防注入 |
| [PROVIDER.md](PROVIDER.md) | 模型 Provider 接入、Magpie 与功能槽位配置 |
| [EXTENSION_COMPATIBILITY.md](EXTENSION_COMPATIBILITY.md) | 扩展兼容性矩阵与运行时契约规范 |
| [EXTENSION_DEV_GUIDE.md](EXTENSION_DEV_GUIDE.md) | 扩展编写、测试与发布步骤 |
| [EXTENSION_PACKAGING.md](EXTENSION_PACKAGING.md) | 扩展契约注册表（`contracts.json`）、Profile 路由与打包规范 |
| [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md) | 质量门禁、SBOM、签名更新与发版流程 |
| [WINDOWS_REGRESSION_MATRIX.md](WINDOWS_REGRESSION_MATRIX.md) | Windows 路径、Shell、AppContainer 沙箱与 NSIS 安装包签收矩阵 |

## 4. PA 异地远控与移动端（`docs/pa/`）

| 文档 | 内容 |
|---|---|
| [pa/PA_LATENCY_RESEARCH.md](pa/PA_LATENCY_RESEARCH.md) | 异地操控分段延迟实测、热池问题定位与复现方法 |
| [pa/PA_MOBILE_DEVELOPMENT.md](pa/PA_MOBILE_DEVELOPMENT.md) | Android Flutter 端、PA Web 与 Relay 协议扩展开发方案 |
| [pa/PA_ACCEPTANCE_REPORT.md](pa/PA_ACCEPTANCE_REPORT.md) | 移动端与多机舰队升级验收报告与剩余真机签收项 |

## 5. 独立审查、长任务验收与评测（`docs/verification/`）

| 文档 | 内容 |
|---|---|
| [verification/FULL_TEST_CATALOG.md](verification/FULL_TEST_CATALOG.md) | 维护期全量测试入口，含真实模型、工具副作用、前端体验、跨端故障与发行验收 |
| [verification/TEST_RUN_TEMPLATE.csv](verification/TEST_RUN_TEMPLATE.csv) | 按用例复制填写的执行表，记录环境、重试、实际结果和证据 |
| [verification/ACCEPTANCE_TEST_PLAN.md](verification/ACCEPTANCE_TEST_PLAN.md) | 全栈测试门禁、自动化套件与发版验收执行手册 |
| [verification/REPAIR_REVIEW.md](verification/REPAIR_REVIEW.md) | 修复任务双模型独立审查、角色分工、动态规则与双盲检查 |
| [verification/TASK_ACCEPTANCE.md](verification/TASK_ACCEPTANCE.md) | 长任务结构化验收清单、依赖暂停与文件变更失效重测 |
| [verification/TASK_BENCH.md](verification/TASK_BENCH.md) | 桌面单函数隔离任务评测（TaskBench）运行规范与脱敏报告 |

## 6. 路线图、发布检查与历史归档（`docs/planning/` · `docs/history/`）

| 文档 | 内容 |
|---|---|
| [planning/ROADMAP_M24_M29.md](planning/ROADMAP_M24_M29.md) | M24–M29 产品路线图与各阶段落地状态 |
| [planning/PA_EXPANSION_PLAN.md](planning/PA_EXPANSION_PLAN.md) | M30–M33 个人助手（PA）拓展架构、隐私边界与分阶段验收计划 |
| [planning/M24_RELEASE_CHECK.md](planning/M24_RELEASE_CHECK.md) | M24 本地发布检查、离线换包与回退验证记录 |
| [history/README.md](history/README.md) | 已归档历史设计稿与旧里程碑索引（不纳入现行文档漂移门禁） |

## 目录维护约定

- **勿移动根目录锁定文档**：第 2 节 7 份手册、第 3 节的 `SWARM_AND_TODOS.md` / `HOOKS_AND_MCP.md` / `EXTENSION_DEV_GUIDE.md` / `EXTENSION_COMPATIBILITY.md`（共 11 份）与 `history/README.md` 由 `scripts/check-docs-drift.mjs` 锁定；第 3 节的 `ARCHITECTURE.md`、`MEMORY.md`、`PROVIDER.md`、`EXTENSION_PACKAGING.md`、`SELF_HOSTED_HUB.md`、`RELEASE_ENGINEERING.md`、`WINDOWS_REGRESSION_MATRIX.md` 被测试、脚本或 `CODEOWNERS` 直接按路径引用。
- **新文档按专题归位**：工程红线/协议/状态规范放 `docs/engineering/`，单主题硬取舍放 `docs/adr/`，PA 远控放 `docs/pa/`，验收与评测放 `docs/verification/`，阶段规划与发布检查放 `docs/planning/`，并同步补入本索引。
- **自动生成文档不手改**：修改 CLI 子命令或配置默认值后运行 `npm run docs:gen` 重新生成 `CLI_REFERENCE.md` 与 `CONFIG_REFERENCE.md`。
