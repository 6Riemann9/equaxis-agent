# Changelog

All notable changes to Equaxis are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/), versions follow [SemVer](https://semver.org/).

## [1.5.0] - 2026-12-06 — 可用性稳定化：CLI 凭据与子命令治理、审批/权限硬化、Windows 进程/沙箱与更新可靠性

### 全项目深度评审与安全/架构硬化（2026-12-20，5 组独立 PR）
- **桌面端运行态、编辑器与 CSP / 更新签名修复**：修复 `TerminalPane` xterm `dimensions` 崩溃、`equaxis:openPath` 相对路径按活跃工作区解析、外部 IDE 自动探测误选系统终端与动作失败静默吞错、Diff Hunk 哈希碰撞及只读文件切换防丢草稿；收敛 `DESKTOP_CSP`、延长退出超时并接入默认更新签名策略，清零桌面端 8 条 CodeQL 告警。
- **核心策略/沙箱 Fail-Closed 与运行时收口**：修复连接器策略损坏与 Swarm 预算配置损坏的 Fail-Open 缺陷；统一容器沙箱非 root `--user` 与只读挂载校验；补齐实时切模失败可观测性与 Worktree 残留告警；收口 Pi 1.8.0 私有耦合至 `src/pi-adapter/index.mjs`；将 `.pi/extensions/` 纳入空 `catch` 门禁并根治 Windows `debugpy` 端口冲突，清零后端 2 条 CodeQL 告警。
- **PA Relay 云/本地双边安全硬化与 Flutter 移动端升级**：云端与本地中继同步落实 `nodeId === auth.deviceId` 绑定、节点角色防越权管理、`claimSecret` 轮询鉴权、按 `deviceId` 限流防连坐、RFC 6455 掩码与分片字节上限、本地回环默认监听与 `0o600` 权限落盘，清零 PA 侧 4 条 CodeQL 告警；Flutter 端加固 `AndroidManifest.xml`，并于 PR #277 移除未接入原生实现的移动端 WebRTC 空壳，专注加密 WSS 中继（含 `StreamSeqDeduplicator` 断线流序号去重与重连加固）以及只读远程文件树/预览（`FilesScreen`）与未暂存/已暂存 Diff 审查（`DiffScreen`）。
- **Rust 原生引擎 `--oneshot` / 按需线程池与历史 Vendor 清理**：`equaxis-native` 新增 `--oneshot` 直通路径与按需 `LazyRpcPool`，完善 Windows AppContainer 回退诊断日志；将 `ask-user` 迁为一等扩展并清理 `.pi/extensions/vendor/my-pi-setup/` 历史死代码与依赖告警。
- **桌面连接器单一事实源、轻量扩展瘦身预设与文档对齐**：`CustomizeView` 与 `ConnectorsTab` 统一复用 `buildCoreConnectorCatalog` / `defaultDecisionForConnector`；在保持 `ADR-0007` 三档 Profile（`raw` / `minimal` / `full`）不变前提下新增 `EQUAXIS_SLIM_EXTENSIONS=1` 轻量瘦身开关；清理 `ACCEPTANCE_TEST_PLAN.md` 个人路径与过期引用并沉淀 `DEV_PITFALLS.md` 防回归红线。

### CLI 凭据对齐、本地子命令与一键更新/初始化
- **统一 CLI 与桌面端的用户目录**。默认使用 `~/.equaxis/agent`，从旧版 `~/.pi/agent` 自动迁移，保留源文件且不覆盖目标中已有的配置。显式指定的 `EQUAXIS_AGENT_DIR` 或 `PI_CODING_AGENT_DIR` 仍然生效。
- **凭据检测与启动诊断**。按首选模型的服务商检查 `/login` 保存的 `auth.json`、`models.json` 和环境变量。请将密钥保存在用户目录，避免把项目 `.equaxis/auth.json` 提交到仓库。`--doctor` 将缺失凭据、不可用的可选协议适配器和扩展信任提示标记为 `WARN`，仅阻断性错误使检查失败。
- **无 `--` 本地子命令与拼写防误发防护（`src/cli-subcommands.mjs`、`scripts/equaxis.mjs`）**：新增 `KNOWN_SUBCOMMANDS`、`levenshteinDistance`、`suggestSimilarSubcommand` 与 `inspectCliSubcommandArgv`，直接本地执行 `equaxis doctor [--json]`、`equaxis setup [--json]` 与 `equaxis diagnostics [--json]`；对拼写相近单 token（编辑距离 `<= 2`，如 `doctr`/`modle`/`setp`/`teleprot`/`diagnotics`）拦截并给出 `--prompt` / 多词提示（退出码 `2`），避免误发给模型。
- **真实更新流与初始化闭环（`src/productization.mjs`、`scripts/setup.mjs`、`README.md`、`README.zh-CN.md`）**：`update:equaxis` 按是否为 Git 仓库分别执行 `git pull --ff-only` 或 `npm update`、再执行 `npm install` 及 Desktop 依赖同步 + `npm run desktop:build`，并在报告中返回 `beforeVersion`/`afterVersion`/`versionChanged`；`scripts/setup.mjs` 自动检测并补装缺失的 `desktop` 依赖（`react`/`esbuild`），使用 Windows `.cmd` 受控调用并在失败时仍打印完整 Doctor 报告；修正 README `--approve` 为仅对本次运行生效的准确说明。

### 运行时审批、权限模式与 Windows 平台/进程稳定性（M0–M2）
- **审批/权限链硬化（`src/harness/approval-flow.mjs`、`packages/protocol/permission.mjs`、`desktop/src/main/permission-modes.ts`）**：统一 CLI/TUI 与 Desktop 权限模式契约、会话审批规则与结构化审批事件解析，补强 `policy.mjs` / `shell-allowlist.mjs` / `shell-ast.mjs` 命令分析。
- **Windows 无黑窗进程管理与 PTY/沙箱稳健化（`packages/sandbox/spawn-managed.mjs`、`scripts/check-spawn-hygiene.mjs`、`crates/equaxis-native/`）**：统一 `resolveWindowsCmdInvocation` / `spawnManaged` / `spawnSyncManaged`（`windowsHide: true` + `npm-cli.js`/`cmd.exe` 安全调用）消除 Windows Node 24 `EINVAL` 与弹窗闪烁，并纳入 `npm run check` 静态门禁；强化 Rust `pty_engine` / `windows_sandbox` 与 Desktop `pi-rpc-transport` / `window-bounds`。

### M5 工程护栏、Playwright 恢复测试与单一事实源收敛（G1–G5）
- **错误可见性 AST 棘轮与核心清零（`scripts/check-error-visibility.mjs`、`scripts/error-visibility-baseline.json`）**：接入基于 `typescript` AST 的空 `catch` 棘轮校验（支持带原因 `// catch-ok: <reason>` 显式豁免），清理 `src/acp/`、`src/harness/`、`src/hooks-engine.mjs`、`src/approval-queue.mjs`、`src/cli-subcommands.mjs`、`scripts/equaxis.mjs`、`desktop/src/main/{pi-rpc-adapter,index,bridge-server}.ts` 全部存量未豁免空 `catch`。
- **Windows 回归矩阵、打包态 ASAR 校验与进程零泄漏（`docs/WINDOWS_REGRESSION_MATRIX.md`、`desktop/scripts/verify-packaged-layout.mjs`、`scripts/smoke-desktop.mjs`、`.github/workflows/verify.yml`）**：补齐 Windows 多 DPI / 多终端 / 中文与空格路径回归矩阵，在 CI Windows 流水线接入 `verify-packaged-layout.mjs --stage-check`，并为 `smoke-desktop.mjs` 增加子孙进程退出零泄漏断言。
- **Playwright 真实 Electron 7 大稳定性场景（`desktop/tests/e2e/electron-resilience-m5.spec.ts`、`desktop/tests/e2e/mock-agent-cli.mjs`）**：新增断流恢复、后端崩溃（Exit 17 + stderr 可见）、中止失败不锁死 UI、快速切会话隔离、中途切换权限模式、IME 回车防误发与退出清理零残留端到端测试；同步修复 `AgentBridge` 传入 `loadPiModule` 绕过 `ManagedPiRpcClient` 的回归与 `selectSession`/`setSplitSessionId` 用空磁盘结果覆写内存对话的缺陷。
- **超大文件模块化拆分与行数棘轮（`scripts/check-file-size.mjs`、`scripts/file-size-baseline.json`）**：将 `src/hub-daemon.mjs`（3729→338 行）、`desktop/src/main/agent-bridge.ts`（2476→698 行）与 `desktop/src/main/desktop-runtime.ts`（2349→701 行）拆分为内聚子模块并保持导出兼容与全仓行数棘轮约束。
- **协议单一事实源构建期打包（`desktop/scripts/protocol-alias.mjs`、`desktop/src/main/{teleport-service,settings/hooks}.ts`）**：通过 esbuild alias 与 `.d.ts` 类型声明将 `#protocol/teleport` 与 `#protocol/hooks-schema` 直接静态编译内联，彻底移除 `FALLBACK_SECRET_RULES`、`createRequire`/`importRepoModule` 动态探测及手工校验兜底副本，并在 `npm run check` 全量启用 `--strict-lockfile`、错误可见性与文件行数棘轮门禁。

### Multi-Agent Swarm、CLI/TUI 2.0、Desktop 沙箱重构与发版工程闭环
- **Multi-Agent Swarm 与持久化任务清单（PR #121 / Todos & Swarm）**：新增 Swarm 协作消息板、工作树隔离/Diff/合并与桌面端 `swarm*` / `tasks*` RPC 领域面板，支撑多智能体协作编排与状态持久化。
- **Pi 运行时升级至 `1.8.0` 与版本协同机制（PR #128, #130）**：锁定对齐 `@earendil-works/pi-{coding-agent,ai,tui}` 至 `1.8.0`，新增 `scripts/bump-pi.mjs` 半自动升级与契约区间校验工具。
- **CLI / TUI 2.0 界面与 Windows Terminal 标题守卫（`src/tui/equaxis-terminal-title.mjs`、`src/tui/equaxis-tui-view.mjs`、`src/cli-{banner,help,terminal}.mjs`、`scripts/equaxis.mjs`）**：焕新 CLI/TUI 2.0 品牌、6 套内置配色主题（`equaxis-{celadon,nord,obsidian,paper,tokyo,twilight}`）及 TUI 2.0 工作台面板（`models-center.mjs`、`settings-center.mjs`、`swarm-panel.mjs`、`memory-panel.mjs`、`command-palette.mjs`），根治 Windows Terminal 标签页显示 `pi` 问题并修复跨目录查找项目根误命中宿主配置的边界。
- **Equaxis Desktop 独立沙箱协议、模型槽位统一与交互体验打磨**：新增 `desktop/src/main/mcp-sandbox-protocol.ts`（`equaxis-sandbox://` 协议）彻底清零 MCP App 沙箱 CSP 控制台报错；`src/model-slots.mjs` 扩展为 5 组功能槽位（`main` / `dream` / `advisor` / `planner` / `worker`）并与 `model-config-service.ts` 同步多端配置与连通性探测；上线四时段自适应欢迎语与防连撞轮换（`welcome-copy.ts`、`useDayPeriod.ts`）以及完整自动更新通道/安装重启闭环（`updater-channel.ts`、`updater-installer.ts`、`systemInstallUpdate`）。
- **发版工程化、三端版本对齐与签名门禁加固**：新增统一版本递增工具 `scripts/bump-version.mjs`（`npm run release:bump`）对齐根包、桌面端与 Rust 核心至 `1.5.0`；收紧 `CHANGELOG.md` / Tag 强一致门禁（`verifyChangelogForTag`），按平台与架构裁剪 macOS universal 冗余原生 prebuild，并在 `.github/workflows/release.yml` 补全产物级签名/公证校验、`--require-signed`、npm OIDC 发布与防 `--clobber` 覆盖保护。

### M14 会话全文检索、持久化 Checkpoint 回滚/分叉、长会话分页与稳定性（PR #169）
- **SQLite FTS5 trigram 会话全文检索（`session-index-fts.ts`、`session-index-service.ts`、`session-index-worker.ts`）**：引入 `SESSION_INDEX_SCHEMA_VERSION = 1` 与 `PRAGMA user_version` 平滑迁移、`64 KB` 全文保留截断（`DEFAULT_MAX_SEARCH_TEXT_LENGTH`）、`worker_threads` 后台盘扫与 500ms 防抖 `fs.watch` 增量同步，并打通 `sessionsSearch` RPC 与 `CommandPalette.tsx` 实时检索。
- **持久化 Checkpoint 回滚与会话分叉（`session-rewind-fork.ts`、`CheckpointRestoreDialog.tsx`）**：新增持久化 `sessionRewind`（带 `.bak` 原子安全回滚）与 `sessionFork` RPC，联动 `ChangesPane.tsx` / `CheckpointTimelineBar.tsx` 与 dry-run 恢复预览确认对话框。
- **长会话滑动窗口分页与主/渲染层稳定性护栏**：新增 `sessionsReadRange` RPC 与 `LoadOlderMessagesBanner.tsx`（`computeAnchoredScrollTop` 滚动锚点保持）；落地单会话 O(1) 环形事件缓冲、Hub 自适应轮询退避、LRU 运行时淘汰、`PaneErrorBoundary.tsx` 局部容错边界与 Web Bridge 原生动作降级提示；`scripts/check-file-size.mjs` 收敛为 `1500` 行非阻断提示。

### M13 纵深安全硬化、Electron `45.6.1` 与内核级沙箱增强（PR #109, #144）
- **Desktop 纵深安全硬化与 Electron `45.6.1`**：将 Desktop 升级至 Electron `45.6.1`（覆盖安全更新与 `.github/dependabot.yml` 仅安全更新策略），新增工作区信任门禁（`workspace-trust-service.ts` / `WorkspaceTrustModal.tsx`）、主进程受信任源与 IPC 校验（`security-hardening.ts`）、基于 Electron `safeStorage` 的密文凭据库（`credential-vault.ts`，磁盘仅存 `${EQUAXIS_VAULT_KEY_*}` 占位符）及更新包 Ed25519/Minisign 与安装器代码签名验证（`updater-signature.ts`）。
- **Windows AppContainer 零网络隔离与 Linux `netns` 代理桥接**：在 `crates/equaxis-native/src/windows_sandbox.rs` 与 `packages/sandbox/{network-proxy,os-backends,probe,session,windows-sandbox}.mjs` 中完善 Windows 零网络能力 AppContainer 与 WFP 诚实探测评估，并落地 Linux `bwrap --unshare-net` UDS 代理桥接。

### 实测基线状态（`v1.5.0`）
- **自动化测试通过**：全仓共通过 `1,310` 项自动化测试（主仓 `npm test` `967` 项：`963 pass / 0 fail / 4 skipped`；桌面 `npm --prefix desktop test` `343` 项：`343 pass / 0 fail`），并由 `npm run check`、`npm run test:protocols`、`npm run eval:bench -- --json` 与 `npm --prefix desktop run typecheck` 共同护航。

## [1.0.0] — 三端版本统一、桌面工作台全栈演进、Windows AppContainer 断网与 1.0 发行工程化

> 覆盖基线：自 `v0.6.0` 至 `main` @ `7f77dfb` 期间合并的 **PR #27–#78** 核心交付与 `v1.0.0` 全端版本号统一（根目录 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml`）。

### Equaxis Desktop 工作台与 Rust 原生核心（PR #27, #31, #32, #36, #38, #43–#45, #52, #53, #77）
- **声明式单源 RPC 与领域 Slice 状态重构（PR #43, #44）**：建立 `desktop/src/shared/rpc/registry.ts` 与 11 个领域模块（`domains/*.ts`），以单一事实源驱动 `main` / `preload` / `client` / `protocol` 及 `isDesktopRpcMethod()` 运行期校验；将 `useDesktopStore` 拆分为 `session` / `workspace` / `layout` / `governance` 领域 Slice，并引入基于 LRU 的 `session-retention.ts` 有界会话内存淘汰（豁免当前活跃与流式会话）。
- **Shadow Git 原子 Checkpoint 引擎（PR #45）**：新增 `crates/equaxis-native/src/checkpoint_engine.rs` 与 `packages/sandbox/shadow-checkpoint.mjs`，在独立 Shadow Git 仓库中管理整仓原子快照、Diff 与回滚，避免干扰或锁定用户仓库自身的 `.git` 索引与工作区。
- **Worktree 退出向导与并行稳定修复（PR #27, #38）**：新增会话级 Worktree 退出闭环向导（`WorktreeExitModal.tsx` / `worktree-exit.ts`）并验证 5 并发会话隔离；串行化 Rust 原生 `git worktree` 增删消除并发竞态；引入 `scroll-follow.ts` 修复流式思考折叠（`ThinkingSection` / `ThinkingFold`）与虚拟消息流滚动跟随卡死问题。
- **预览、语法高亮、SQLite 索引与定时治理（PR #36, #52, #53）**：`preview-manager.ts` 支持本地 HTML 与自由地址预览，对话路径胶囊（`ChatFileLinkPill.tsx`）点击默认联动预览，`FilesEditorPane` 集成 Shiki 语法高亮；`session-index.ts` 基于 `node:sqlite`（支持 JSON 降级）提供只读会话元数据缓存；`schedule-runner.ts` / `schedule-history.ts` 强制 Scheduled Tasks 运行于独立 `git worktree`，支持单次/日 USD 预算上限熔断与历史 Patch/账单持久化追溯。
- **语音听写 STT、布局预设、快捷键速查与品牌统一（PR #31, #32, #77）**：内置 5 套工作区布局预设及按项目默认绑定（`layout-presets.ts` / `layout-slice.ts`）；新增 `ShortcutCheatsheetModal.tsx`（`Mod+/`）分组检索与一键跳转自定义；接入可配置三模式语音听写（`voice-stt-service.ts`：`browser-speech`、`local-whisper` 参数化进程执行、`openai-compatible` 含 HTTPS/loopback SSRF 校验，`Mod+Shift+M`）；接入 Hooks 设置中心读写闭环 RPC（`hooksGet` / `hooksSave`）与 Equaxis A6 三主题自适应品牌标识/README 头图。

### 协议桥接、生态治理与跨端运行态（PR #28, #30, #54, #59–#62, #67–#70）
- **双向 ACP 协议与 AgentBackend 抽象（PR #54）**：抽离 `desktop/src/main/agent-backend.ts` 与 `pi-rpc-adapter.ts`，新增双向 ACP 服务端（`src/acp/acp-server.mjs`）与桌面适配器（`acp-adapter.ts`），并将协议调用统一接入 `#protocol/path-safety`、`#protocol/permission` 与 `#sandbox/process-tree`。
- **CLI/TUI 权限对齐与 App Preview 自修闭环（PR #28, #30, #59）**：同步 CLI/TUI 6 档权限 `/mode` 切换（`default` / `acceptEdits` / `plan` / `bypass` / `dontAsk` / `delegate`）与 Plan Mode 确认交互（`src/harness/permission-cli.mjs`）；打通 App Preview + CDP 前端控制台/页面异常观测自检与端到端自修验收（`src/preview-inspect.mjs`、`tests/preview-self-heal-e2e.test.mjs`）。
- **Connectors 按工具策略、MCP Apps 沙箱渲染与 Hooks 引擎（PR #62, #68, #69）**：
  - `src/policy.mjs`、`src/tool-catalog.mjs` 与 `CustomizeTabs.tsx` 支持按精确工具（`server:tool`）> Server 级（`server`）> 通配符（`server:*`）> 类别映射 4 层优先级裁决 `Allow / Ask / Block` 策略；
  - `McpAppSandboxView.tsx` 与 `desktop/src/renderer/lib/mcp-apps.ts` 为 `ui://` 资源提供最小权限 `sandbox="allow-scripts"` `<iframe>` 渲染、严格 CSP 注入、512 KB 体积上限及随机 `nonce` `postMessage` 通信校验，接入 `AppPreviewPane`；
  - `src/hooks-engine.mjs` 与 `HooksOrchestratorPanel.tsx` 实现 `SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `SessionShutdown` 五大生命周期受控执行引擎（`shell: false`、500–60,000ms 超时与进程树强杀、环境变量敏感键值剥离与 Fail-Closed 阻断）。
- **PR 生命周期自动修复、SSH 远端工作区、自托管 Hub 与跨端 Teleport（PR #60, #61, #67, #70）**：
  - 新增顶栏 PR 生命周期面板（`TopNavBar.tsx` / `pr-service.ts`）与 `/autofix-pr` 引擎（`src/pr-autofix.mjs`：Worktree 隔离、修复轮次与成本熔断、四重检查门禁受控 Auto-Merge）；
  - `src/ssh-remote-workspace.mjs` 实现 SSH 远端运行态引导与强制 `127.0.0.1` loopback 隧道映射，拒绝 `-` 选项注入与非 loopback 绑定；
  - `src/hub-daemon.mjs`、`scripts/hub-daemon.mjs` 与 `deploy/{Dockerfile.hub,docker-compose.yml,equaxis-hub.service}` 提供可选 Detached 本地 Hub Daemon（默认 `127.0.0.1`、SHA-256 `timingSafeEqual` Token 鉴权与非 root 容器/systemd 加固）；
  - `src/session-teleport.mjs` 与 `desktop/src/main/teleport-service.ts` 实现 `equaxis teleport` 跨端接力，基于独占锁/事务锁、`seq` 乐观并发防双写（`TELEPORT_SEQ_CONFLICT` / `TELEPORT_LOCK_HELD`）与凭据自动清洗。

### 安全纵深防线与 Windows 内核级断网（PR #35, #46, #51, #78）
- **Windows 原生沙箱性能根治与 AppContainer 零网络内核隔离（PR #35, #78）**：将大仓库 NTFS ACL 设定升级为 `O(1)` 非递归 `SetKernelObjectSecurity` 并自动路由 MSYS2/Git Bash 至 PowerShell；在 `crates/equaxis-native/src/windows_sandbox.rs` 通过纯 Win32 FFI（`CreateAppContainerProfile` + `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`）构建零网络能力 AppContainer SID，在 `network = "none"` 模式下实现 Windows 内核级出网阻断，并在跨端探针（`packages/sandbox/{probe,os-backends,windows-sandbox}.mjs`、`packages/protocol/sandbox-spec.mjs`）诚实区分 `windows-appcontainer`（`networkEnforcedByKernel: true`）与受限令牌路径。
- **连接层 DNS Pinning 下沉（PR #46）**：`src/web-crawler.mjs` 通过 `resolveAndPinUrl` + `createPinnedLookup` 将经公网校验的 IP 直接绑定至 `http.request` / `https.request` 建连层，禁用连接池复用并对每跳重定向重新解析校验，关闭此前 `fetch` 层的 DNS Rebinding 微秒级 TOCTOU 窗口。
- **Indirect Prompt Injection 防线（PR #51）**：新增 `packages/protocol/prompt-injection.mjs` 并接入 `.pi/extensions/reliability-harness.ts` `tool_result` 钩子，对外部网页、浏览器与 MCP 工具输出剥离 Unicode Tag 隐写、BiDi/零宽字符混淆，支持 `warn` / `audit` / `block` / `off` 四档策略并自动脱敏拦截输出。

### 发行工程化、CI 门禁与增量自动更新（PR #29, #34, #75, #76）
- **CI 流水线并行化、路径分流与验证矩阵强化（PR #29, #34, #76）**：`verify.yml` 拆分为 `changes` / `core` / `native` / `desktop` / `verify-summary` 五阶段流水线，接入 `.github/scripts/classify-changes.mjs` 路径分流、`debugpy-site` 与精确 Rust 原生二进制缓存及 `scripts/equaxis.mjs` `100755` 模式门禁；强化离线基准 `scripts/eval-benchmark.mjs`，新增跨平台审批调度 E2E 矩阵（`tests/e2e-approval-schedule-matrix.test.mjs`、`desktop/tests/approval-schedule-e2e.test.mjs`），并根治 `preview-manager` 测试清理 `EPERM` 竞态。
- **三端代码签名、增量自动更新与 v1.0 安全复审（PR #75）**：
  - 完善 `.github/workflows/release.yml`、`desktop/package.json`、`desktop/scripts/stage-package.mjs` 与 `desktop/scripts/verify-release-signing.mjs`，支持 Windows `x64`/`arm64`（NSIS + ZIP + `.blockmap`）、macOS `universal`（`lipo -create` + DMG/ZIP + 条件代码签名/Apple 公证）与 Linux `x64` `AppImage`，内置 PE/Mach-O/ELF 架构校验、双架构 `latest.yml` 合并与全量 `SHA256SUMS.txt` 发布态门禁；
  - 新增 `desktop/src/main/auto-updater.ts`，实现可信 GitHub HTTPS 源与每跳公网 DNS 校验、严格 SemVer 防降级（`ERR_DOWNGRADE_BLOCKED`）、`stable`/`beta` 通道隔离、`.blockmap` 逐块校验与 `SHA-512` + `SHA-256` 双摘要原子落盘；
  - 新增 [RELEASE_ENGINEERING.md](docs/RELEASE_ENGINEERING.md) 并更新 `docs/SECURITY_AUDIT_REPORT.md`（v1.0 复审定稿）；同步完成全仓三端版本号、锁文件与运行时 fallback 至 `1.0.0`。

## [0.6.0] — 四包微内核重构、Equaxis Desktop 原生工作台与全栈安全收敛

### 架构与微内核拆分（`packages/*` + `scripts/check-arch-deps.mjs`）
- **四包微内核体系**：收敛核心基础设施为职责正交的四包 ESM 微内核——`#protocol`（零内部依赖共享契约与原语：`sandbox-spec`、`memory-port`、`telemetry`、`permission`、`secrets`、`path-safety`）、`#sandbox`（5 层隔离与出网代理）、`#memory`（纯 Node 文件记忆栈）与 `#observability`（内存/JSONL 遥测总线、脱敏统计、OTLP HTTP 导出、诊断包与健康探针注册表）。
- **架构与类型双重门禁**：`scripts/check-arch-deps.mjs` 校验四包有向无环图，并覆盖 `src/`、`.pi/extensions/`（排除 `vendor/`）与 `desktop/src/`：强制外围通过 `package.json#imports` 声明的 `#*` 别名导入内核、禁止外围相对路径越界直引 `packages/*`、禁止 `desktop/src/` 静态导入 `src/` 或 `.pi/`，并对 `desktop/src/` 的 `importRepoModule(...)` 实施白名单审计（含 `src/companion-store.mjs`）。`scripts/check-types.mjs` 统一校验 `tsconfig.extensions.json` 与 `tsconfig.json`。
- **Runtime Profile 收敛与 CLI 覆盖**：`.pi/equaxis.json` 默认 `runtime.profile` 由 `"full"` 收敛为 `"standard"`；`scripts/equaxis.mjs` 支持 `--profile <raw|minimal|standard|full>` / `--profile=<name>` 与 `EQUAXIS_PROFILE`（优先级 `--profile` > `EQUAXIS_PROFILE` > 配置，非法或缺参 fail-closed 退出），并在 TTY 启动 banner 与 `--doctor --json` 中输出有效 profile；新增 `equaxis:minimal`、`equaxis:full` 与 `eval:bench` 脚本，三端版本号统一对齐 `0.6.0`（根目录 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml`）。

### Equaxis Desktop + Rust 原生核心引擎（`desktop/` + `crates/equaxis-native/`）
- **取代 `pi-web` 的独立桌面工作台**：基于 Electron 35 + Vite 6 + React 19 + TypeScript 打造独立桌面应用与本地 HTTP/WebSocket Bridge（`bridge-server.ts` / `desktop-runtime.ts` / `agent-bridge.ts` / `equaxis-services.ts` / `permission-modes.ts`）。
- **Rust 原生引擎（`crates/equaxis-native/`）**：通过 stdio NDJSON-RPC 提供文件搜索与索引（`fs_engine.rs`）、Git 状态/Diff 加速（`git_engine.rs`）、多终端 PTY（`pty_engine.rs`）、路径安全守卫（`path_guard.rs`）与 Windows 原生内核沙箱执行器（`windows_sandbox.rs`）。
- **端到端工作台闭环**：打通工作区授权边界、6 种桌面权限模式（`default` / `acceptEdits` / `plan` / `bypass` / `dontAsk` / `delegate`）与工具内联审批、定时任务执行与 Companion / Connector 治理链路。

### 5 层正交沙箱与 SSRF 深度防护（`packages/sandbox/*`）
- **5 层隔离后端**：统一由 `#protocol/sandbox-spec` 编译驱动 `host`、`worktree`（支持 `.worktreeinclude`）、`os-sandbox`（Windows `CreateRestrictedToken` + Capability SID + NTFS ACL + Low IL + `PrivateDesktop` + Job Object；Linux Bubblewrap `bwrap`；macOS Seatbelt `sandbox-exec`）、无特权 `container`（`docker`/`podman` 只读根文件系统与 `--cap-drop=ALL`）及 `ssh`（严拒 `-` 选项注入）。
- **本地过滤代理与权限统一**：`packages/sandbox/network-proxy.mjs` 提供本地 HTTP + HTTPS `CONNECT` 过滤代理，覆盖 IPv4 多进制与 IPv6 过渡隧道（4in6/NAT64/6to4/Teredo/ULA/link-local）SSRF 阻断与 DNS pinning；`#protocol/permission` 与 `#protocol/secrets`、`#protocol/path-safety` 消除多端策略/脱敏/路径校验规则分裂，阻断悬空 symlink / junction 越界、NTFS ADS、Windows 保留设备名与尾部点空格绕过。

### 纯 Node 文件记忆栈与可观测性体系（`packages/memory/*` + `packages/observability/*`）
- **纯 Node 文件记忆栈**：彻底移除 Python `bridge/`、`vendor/agent-memory/` 与 `scripts/setup-python.mjs`；以 `~/.equaxis/projects/<repo-slug>-<hash12>/memory/` 为项目全局默认根（`MEMORY.md` + `notes/*.md` + `wiki/*.md` + `transcripts/*.jsonl` + `.dream-state.json` + `.dream.lock`），通过 Anthropic `memory` 6 命令统一交互、中英双语词法/BM25 检索与三门禁四阶段离线 Dreaming 整合，避免破坏 `systemPrompt` KV Prefix Cache。
- **可观测性与离线评测**：`TelemetryHub` + 轮转 `events.jsonl` + OTLP HTTP JSON 导出 + `openProjectTelemetryReadOnly`（零磁盘副作用只读打开）+ 统一脱敏统计；移除已删除的 `harbor_eval/` 与 `docs/EVALUATION_ARCHITECTURE.md`，新增零外部依赖离线评测入口 `npm run eval:bench`（`scripts/eval-benchmark.mjs`）。

## [0.5.0] — Equaxis v0.5 究极优化与功能升级

### Companion M20+（持久 AI 队友实时化、预算与拓扑）
- **SSE 实时事件流**：新增 `GET /events` 全局流与 `GET /progress/<taskId>/stream` 单任务流（15s 心跳、连接上限保护、`close()` 主动销毁与终态竞态防泄漏）；PWA 改为 `fetch` + `ReadableStream` 携带 `Authorization: Bearer` 消费（失败自动降级 1.2s 轮询）。
- **预算熔断、协作拓扑与上下文桥接**：`CompanionStore` 新增 `budgetUsd` / `teamBudgetUsd`、`hiredBy`、`parentTaskId`、`delegatedFrom`（显式持久化防重启与 `undefined` 覆写清零），`buildCollaborationTopology()` 汇总雇佣/委派/消息图谱与消费，新增 `GET /topology`、`GET /budget`、`POST /budget`；任务运行前触发预算超限熔断并记录 `budget_exceeded`；新增有界 fail-open 的 `contextEnricher` 桥接 `memory-core.mjs` / `code-index.mjs`；清理 `buildTeammatePrompt` 重复指令文案并统一 `MESSAGE` 捕获拒绝日志。
- **In-Session 与 CLI 对齐**：`.pi/extensions/companion.ts` 新增 `companion_patch`、`companion_revert`、`companion_topology`（同步 `contracts.json` 全部 15 个工具）与 `/companion patch|revert|topology|budget`；`scripts/companion.mjs` 新增 `topology`、`budget` 与 `create --budget`。
- **跨平台通知与零构建 PWA 模块化**：`src/companion-notify.mjs` 支持 Linux `notify-send`、macOS `osascript`、Windows PowerShell 转义通知与 `COMPANION_WEBHOOK_URL`；`src/companion-pwa.mjs` 拆分为 `src/companion-pwa/{styles,html,client,sw}.mjs` 并新增 SVG 拓扑与预算 UI。
- **安全与 Windows 修复**：`authenticate()` 改用 SHA-256 + `crypto.timingSafeEqual`；`companion-artifacts.mjs` 加固 `fs.realpathSync` 符号链接与 UNC/盘符边界；修复 Windows 下 `companion-m1/m2/m6/m10/m19` 15 项基线兼容性问题。

### 架构减负收官与巨石文件拆分
- **统一惰性生命周期（`src/lazy-lifecycle.mjs`）**：`createLazyService` 实现 `idle -> initializing -> ready | degraded` 状态机与单飞并发去重，将 `web-crawler.ts`、`tool-catalog.ts`、`tool-scheduler.ts`、`protocol-tools.ts` 改造为注册期零重模块加载、失败自动降级与可恢复。
- **P4 统一工具执行契约**：增强 `src/tool-contract.mjs`（`validateToolDescriptor/Invocation/Outcome`、`normalizeToolError`、`wrapToolExecution`）并接入 `tool-executor.mjs`、`result-middleware.mjs`、`protocol-adapters.mjs`，保证单次调用仅经过单一权威管线。
- **巨石文件拆分（100% 向后兼容）**：`.pi/extensions/reliability-harness.ts`（1087 → 338 行）拆分为 `src/harness/{approval-flow,budget-guard,loop-guard,trace-recorder,session-state}.mjs`；`src/equaxis-config.mjs`（731 → 95 行）拆分为 `src/config/{defaults,merge,validate}.mjs` 重导出门面。
- **基线修复与减负报告**：修复 `tests/runtime-root.test.mjs` 目录名硬编码问题；新增 `tests/architecture-reduction-baseline.test.mjs`；勾选完成 `docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md` 全部清单并输出 `docs/ARCHITECTURE_REDUCTION_REPORT.md`。

### Memory / Knowledge Graph & `pi-web` 升级
- **测试基线清零**：修复 Windows 下 `jiti` 模块键差异导致的 `I18nProvider` 报错与 `directory-browser.test.mjs` symlink `EPERM`，`pi-web` 单测由 26 项失败清零为 `555 pass / 0 fail / 3 skipped`。
- **路径安全边界**：`pi-web/lib/path-security.ts` 等拦截 UNC/设备路径、驱动器相对路径（`C:foo`）、ADS（`::$DATA`）、控制字符与尾部点/空格欺骗。
- **全库图谱钻取、路径追踪与无损回滚**：`src/memory-core.mjs` `#audit` 为变更记录保留唯一 `id` 与有界 `before_full` 快照，新增 `entity_detail`、`graph_path`（全库 BFS 最短路径）与 `rollback_audit`（只增不改审计历史）；打通 `/api/memory`、`KnowledgeGraph.tsx`、`MemoryDashboard.tsx` 与 `AppShell.tsx`（`Ctrl/Cmd+Shift+M` 与空 `cwd` 引导）。
- **Smoke 链路修复**：修复 `scripts/smoke-piweb.mjs` 的 `os.homedir()`、JSON 判定优先级、进程树清理与审计探测并新增 `tests/pi-web-smoke.test.mjs`（12/12 PASS）。

### 全仓安全审计、构建修复、CI 门禁与文档对齐
- **Windows / TypeScript 构建修复**：`scripts/check-types.mjs` 改由 `node` 直接执行 `typescript/bin/tsc` 消除 Windows Node 24 `EINVAL`；`.pi/extensions/memory.ts` 兼容双版本 `@earendil-works/pi-ai` 类型分裂。
- **安全深度加固**：加固 `src/web-crawler.mjs`（多形态 IPv4/128-bit IPv6 SSRF 解析与重定向每跳 DNS 复检）、`src/policy.mjs` & `src/shell-allowlist.mjs`（引号状态机识别无空格与 `>|` noclobber 重定向、`$()`/反引号、PowerShell 编码/`iex`/`Start-Process`、CMD 链式写入与 Windows 路径规范化）、`src/skill-install.mjs`（`-` 参数注入、穿越、仅 `raw.githubusercontent.com` 且禁用自动重定向）、`src/process-cleanup.mjs`（PID<=1/自身保护与超时隔离）；新增 `tests/security-hardening.test.mjs` 并输出 `docs/SECURITY_AUDIT_REPORT.md`。
- **CI 与文档**：`.github/workflows/verify.yml` 新增 `scripts/equaxis.mjs` `100755` 校验与 `pi-web` `ci`/`tsc`/`test` 门禁；全面同步 `README.md`、`README.zh-CN.md`（Pi `1.3.0`、Companion M0–M20+、4 Profile、KG 钻取/回滚、安全护栏）、`docs/COMPANION.md`、`docs/MEMORY.md` 与 `docs/EQUAXIS_OPTIMIZATION_PLAN.md`。

### 实测全量验证结果（Windows 11 · Node v24.21.0 · Python 3.12.10）
- `npm run verify:full`：退出码 `0`（`check` 0 错误；`npm test` 726 项：723 pass / 0 fail / 3 skipped；`test:protocols` 38/38 pass；`test:memory` 150 passed；`test:eval` 9/9 OK）
- `npm run doctor`：`READY`（23/23 PASS）
- `pi-web`：`tsc --noEmit` 0 错误；`npm --prefix pi-web test` 558 项（555 pass / 0 fail / 3 skipped）；`npm --prefix pi-web run build` 成功；`npm run smoke:web` 12/12 PASS

### [0.5.0-dev] — companion/grok-bot-m0 (M17: Claude-style visual design)

### Changed (M17: the look)
- **Rebuilt the visual language** of the web app on a warm paper palette instead of the dark neon console: `#faf9f5` paper, `#f0eee6` sidebar, warm ink `#1f1e1d`, Claude coral `#c96442` as the single accent, serif for the brand and pane titles, generous line height and spacing, and a full warm **dark mode** via `prefers-color-scheme`.
- **Assistant turns are no longer bubbles**: they render as plain text on the page with a small uppercase author line, a hairline rule for reasoning, and quiet tool lines — the user's message is the only bubble, right-aligned on a soft sunken surface. The composer became one rounded card with the send button inside it.
- Manifest theme/background and the icon were re-cut for the light palette.

### Fixed
- `#chatpane` / `#sidebar` used `display: flex`, which silently overrode the `hidden` attribute — the desktop layout would show an empty conversation pane before any teammate was selected. A global `[hidden] { display: none !important; }` rule now wins.

### Verified without a browser
No headless browser exists on this host, so the design was checked mechanically instead of by eye: every `var(--x)` is defined (22/22), the stylesheet's braces balance, and each text/background pair meets WCAG AA in both themes (body 15.8:1 light / 13.7:1 dark, muted 4.97:1 / 5.94:1, accent links 5.54:1 / 6.53:1, white-on-accent 3.90:1 / 3.12:1).

Total 285 tests.

### [0.5.0-dev] — companion/grok-bot-m0 (M19: review, apply, undo)

### Added (M19: a change you can take or take back)
- **`companion patch <task-id> [--out f]`** (`GET /patch/<taskId>`): the task's whole change as a **real unified diff**, generated by `git diff --no-index` — the same engine that consumes it — so creates are `--- /dev/null`, deletes are `+++ /dev/null`, and distant edits become separate hunks. Verified by applying the served patch with `git apply` to a fresh repo and comparing against the teammate's workspace, byte for byte.
- **`companion revert <task-id> [--force]`** (`POST /revert/<taskId>`): restores modified files from the baseline, deletes what the task added, recreates what it deleted. It **refuses with 409** when a later task touched the same paths (newer work is never discarded silently); `force` overrides on purpose. Anything it cannot undo is reported per file.
- The dashboard's files panel gained a `patch` download link and a `revert task` button.
- Files that are not captured as text are reported in `skipped`/`x-exequaxis-skipped`, so a patch never quietly omits something the caller trusts.

### Fixed
- **The artifact manifest could miss an edit**: detection compared size and mtime, so a same-length change written within the same millisecond was invisible. Small text files now also carry a content hash (they are read for the baseline anyway).

`tests/companion-m19.test.mjs` — 11 tests, including a real `git apply --check`/`apply` round trip, multi-hunk patches, the revert-conflict guard, and the HTTP surface. Total 680.

### [0.5.0-dev] — companion/grok-bot-m0 (M18b: the team grows itself)

### Added (M18b: hiring)
- **`HIRE @name: persona`** — a teammate that finds nobody suitable grows the
  team instead of coming back to the human. Bounded in the *worker*, not merely
  asked for in the prompt: kebab-case name, a persona of real length,
  `MAX_TEAMMATES` (8), persona length cap. The hire inherits the hirer's model
  (so it behaves like the teammate that created it), gets a briefing in its
  inbox, and lands in the feed as `teammate_hired` — an agent grows the team, it
  does not grow it invisibly.
- A reply that hires and delegates in the same turn works: hires are applied
  first, so `DELEGATE @designer: ...` can target the teammate hired a line above.
- Refusals carry the reason (`not a kebab-case name`, `at least a few words`,
  `already exists — delegate to them instead`, `the team is at its ceiling`), so
  the hirer adapts next turn instead of silently losing the work.

### Fixed
- Directive parsing captured names with a strict kebab-case regex, so
  `HIRE @Bad Name: ...` matched nothing and vanished. Names are now captured
  loosely and validated with a reason — the same for `DELEGATE @Bad Name: ...`,
  which now reports a rejected delegation instead of dropping it.

Found while testing: three of my own tests ran the worker with an empty queue and
hung, because the worker is a daemon (empty queue → poll). The worker was right;
the tests had to supply work. Worth knowing when writing worker tests.

Total 669 tests; live-verified: @researcher hired @designer with a persona it
wrote, the feed recorded it, and the new teammate's inbox held the briefing.

### [0.5.0-dev] — companion/grok-bot-m0 (M18: teammates that organise themselves)

### Added (M18: collaboration without a declared pipeline)
The human should not have to author the workflow. Three things were missing for
that, and all three now exist (`src/companion-team.mjs`):

- **Auto-routing** — `DELEGATE: instruction` (no name) asks the worker to choose.
  It scores the instruction against each other teammate's persona, takes the
  best match, and logs the reason plus the runner-up. Tokenization splits CJK
  into overlapping bigrams, because Chinese has no spaces and a whole sentence
  otherwise arrives as one token that can never match (found by running it with
  a Chinese instruction). A sole available candidate is taken even without a
  lexical match; with several candidates and no match the decision is handed
  *back* to the delegator — which can read the roster in its prompt — instead of
  being dropped.
- **Lossless handoff** — a delegated task carries the delegator's task, its
  result so far and the files it produced, rendered into the delegatee's prompt.
  Verified live: the delegatee's answer referenced the delegator's conclusion.
- **A closed loop** — when a delegated task completes *or fails*, the result goes
  to the delegator's inbox and an integration turn is queued for it, so a
  delegation is a conversation. `MAX_DELEGATION_DEPTH` (3) caps hops so two
  teammates cannot ping-pong; human-initiated tasks report to nobody.
- Every teammate's prompt now lists the rest of the team (name + persona), and
  the protocol text explains routing, handoff and the automatic report-back.

`tests/companion-m18.test.mjs` — 15 tests (routing incl. CJK and the
sole-candidate fallback, handoff rendering and persistence, the roster prompt,
the loop, failure reporting, the depth cap). Total 663.

### [0.5.0-dev] — companion/grok-bot-m0 (M16: the app)

### Added (M16: a chat application, not a dashboard)
- **New web app** (`src/companion-pwa.mjs`, rewritten): sidebar of teammates with live status and spend, a conversation pane with bubbles, a composer, and slide-over panels for approvals, routines, connection and the raw log. Mobile layout is single-column with a back button. Still zero-build.
- **Live progress**: `GET /progress/<taskId>` turns the teammate's own stream log into `{ text, thinking, tools, settled }` (`src/companion-stream.mjs`), so the chat shows what it is thinking, writing and running *while* it runs (polled at 1.2 s) instead of a silent wait.
- Cancel from the chat (pending turns) and stop a running task from its live bubble; both go through `POST /cancel/<id>` and report `cancelling` honestly.

### Fixed (found by running the app against a live server)
- **A long-running `serve` never saw work queued by the CLI.** Each process kept its own in-memory copy of the state files, so `companion task` from a terminal sat invisible (and would have been overwritten by the server's next flush). `CompanionStore.sync()` now re-validates teammates/queue/messages/routines against each file's mtime+size on every public read and mutation, marking stamps after our own writes so there is no churn. Verified: a task queued from the CLI is claimed, run and completed by a `serve` that was already running.
- The rewrite dropped the cancel affordance; pending and running turns now both expose it (caught by the M4 test, not by eye).

`tests/companion-m11.test.mjs` gained three cross-process tests. Total 285.

### [0.5.0-dev] — companion/grok-bot-m0 (M15: in-session surface)

### Added (M15: the session sees what the CLI can do)
- **Seven new session tools**: `companion_logs` (task stream, works while running), `companion_artifacts` (changed files and a file's diff), `companion_routines` (add/list/remove schedules), `companion_credentials` (issue/rotate/revoke/list with expiry warnings), `companion_approvals` (list and decide parked high-risk requests), `companion_backends` (what this host supports), `companion_template` (export/import). The extension had stayed at the M0 five-tool surface while M1–M14 landed.
- **`/companion` grew matching subcommands**: `logs`, `files`, `routines`, `creds`, `approvals`, `backends`, `export`, `reset`.
- The tools import the same modules the CLI uses, so queueing/rotation/approval semantics cannot drift between surfaces; `tests/companion-m15.test.mjs` pins the tool list, the schemas, the subcommands and the approval gate (a decision always requires an explicit id).

### Fixed
- Two tools initially returned inconsistent `details` shapes across branches, which the extension type contract rejects; detail shapes are now built by small factories.

Total 282 tests; `equaxis doctor` READY.

### [0.5.0-dev] — companion/grok-bot-m0 (M14: artifacts)

### Added (M14: the deliverable, not just the claim)
- **Workspace artifacts**: the worker snapshots the teammate workspace before each run and compares afterwards, so a task reports `{added, modified, deleted}` with sizes. Small text files (≤64 KB) are copied into `.pi/companion/artifacts/<taskId>/before/`, which makes diffs real rather than reconstructed. Failed and cancelled tasks capture their partial change too (`partial: true`).
- **HTTP surface**: `GET /artifacts/<taskId>` (manifest), `GET /artifact/<taskId>/diff?path=` (line hunks from a dependency-free LCS, added files diff against empty), `GET /artifact/<taskId>/raw?path=` (download with `content-disposition`).
- **Dashboard**: a turn that changed files shows "files: N added, M modified"; opening it lists each path with a per-file diff and a download link.
- Bounded by design: `.git`/`node_modules`/`dist`/`build`/`__pycache__`/`.venv` ignored, 2000 files per snapshot, 200 entries per list, binaries and files over 256 KB listed but not diffed, downloads capped at 4 MB.
- Safe by construction: reads are confined to the manifest's recorded workspace **and** to the files it lists — `../`, absolute paths, unlisted names are all 404 (the manifest's workspace wins over a caller-derived one, which is what a stale config would otherwise get wrong).
- `tests/companion-m14.test.mjs` — 11 tests: snapshot filtering, add/modify/delete detection, unchanged workspace, binary/oversize handling, LCS hunks, diff modes, path confinement, a real worker run recording what it changed, the HTTP surface (manifest/diff/raw/auth/traversal), thread wiring, dashboard wiring. Total 277.

### [0.5.0-dev] — companion/grok-bot-m0 (M13: approval bridge)

### Added (M13: approve high-risk teammate actions from the phone)
- **Approval bridge**: `GET /approvals` lists the requests the Reliability Harness parked for a headless teammate (`toolName`, policy `reason`, `summary`, `ageMs`, plus recent history), and `POST /approval/<requestId>` writes the decision the harness polls for. The dashboard shows them above the teammates with Approve/Deny, and hides the section when there is nothing to decide.
- **Admin-only, and self-approval is impossible**: a scoped teammate credential gets 403 on both routes, so a teammate can never approve its own high-risk call. Deciding an id the harness never parked is 404; a decision other than approve/deny is 400; nothing is approved by default (an unanswered request is a denial).
- `companion serve` now passes the project root and the configured `reliability.traceDir` to the webhook, so the queue it reads is the one the harness writes (a `unifiedConfig` reference would have crashed serve — caught by starting it, not by reading it).
- `tests/companion-m13.test.mjs` — 7 tests: listing with age, empty queue, approve/deny durability through `readApprovalDecision`, unknown/bad-decision/foreign-origin refusals, admin-only enforcement with a scoped credential, dashboard wiring. Total 266.

### [0.5.0-dev] — companion/grok-bot-m0 (M12: continuity + conversation)

### Added (M12: a teammate that remembers, and a thread to talk in)
- **Session continuity** (`--context per-teammate`, the default): each teammate gets one stable `--session-id` allocated lazily and persisted with its profile, so a task resumes that teammate's own conversation instead of starting cold. The session lives in the teammate's private HOME, so two teammates never share a thread. `--context per-task` restores the old cold-start behaviour; `companion reset <name>` forgets the conversation on demand. Verified live: asked to remember `ORANGE-FALCON`, the *next* task (a fresh subprocess) recalled it.
- **Conversation view**: `GET /thread/<teammate>?n=` returns the recent turns (instruction, result, status, usage) plus whether the thread is continuous; the dashboard gained a **chat** button that renders those turns as bubbles with a compose box. Sending a message reuses `POST /task/<name>`, so there is one code path and one audit trail.
- Teammate profiles now surface continuity and spend in `companion list` / `show`.

### Note
`sessionId` and the usage counters are persisted fields: they are explicitly listed in `sanitizeTeammate` because the load path rebuilds records field by field (the M11 restart-reset bug is exactly that mistake). Tests cover the reload path for both.

`tests/companion-m12.test.mjs` — 6 tests (stable/lazy session ids, reset, thread ordering and usage, continuity flag, 404/403/clamping, dashboard wiring + compiled JS). Total 259.

### [0.5.0-dev] — companion/grok-bot-m0 (M11: usable worker)

### Added (M11: parallel worker, live logs, cancellation, cost accounting)
- **Concurrency** (`--concurrency N`, default 2): the loop claims up to N tasks and runs them in parallel; each task gets its own AbortController. `--once` still means exactly one task and `--maxTasks` caps a batch — quotas count *claimed* work, so a wide pool cannot overshoot (the first attempt had exactly that bug and the test caught it).
- **Per-task live logs**: the executor gained an `onOutput` hook; the worker appends the JSON-mode stream to `.pi/companion/logs/<task-id>.log`. New `companion logs <task-id> [--lines]`, `GET /log/<task-id>?lines=n` and a per-running-task "log" button in the dashboard.
- **Real cancellation**: `cancelling` is a new task status. Cancelling a running task records the request (route returns `state: "cancelling"`); the worker aborts the process tree and finalizes `cancelled` with `cancelled while running`. Pending tasks still cancel immediately. A cancellation counts as neither success nor failure.
- **Cost accounting**: `parsePiUsage` sums `turn_end.message.usage` (tokens, cache read/write, `cost.total`, model/provider), recorded per task even when the task is cancelled or fails, and rolled into teammate totals (`stats.totalTokens/totalCostUsd`) shown by `companion status` and in the dashboard.

### Fixed (found by running the thing for real)
- **A teammate's `model` setting never reached the subprocess** — it was only printed into the prompt, so a configured model silently did nothing. Now validated against the catalog at `create` time and passed as `--provider/--model`; ambiguous or unknown ids are refused with suggestions.
- **Counters reset on every restart**: `load()` sanitizes records without an `existing` argument, so `stats.completed/failed` (and the new usage totals) were read only from `existing` and came back as 0. Same class of bug dropped `task.usage` and `cancelRequestedAt`; all are now explicitly preserved.
- **`"[object Object]"` as a task result** (seen in real feed data): a transport wrapper leaking an object was stringified at every hop. `replyText()` now serializes objects and returns `""` for null/undefined.
- The dashboard's JS is compiled in a test (`vm.Script`) after a template-literal escape (`"\n"` written as `"\n"`) produced invalid browser JS that no other test would have caught.

Verified live: one real task completed (workspace cwd + private `$HOME`), two tasks ran in parallel, a third was cancelled from the HTTP route while running (worker aborted it, status `cancelled`, usage still recorded: 3972 tokens / $0.000655), and its log was tailed mid-run. `tests/companion-m11.test.mjs` — 13 tests. Total 253.

### [0.5.0-dev] — companion/grok-bot-m0 (M8/M9/M10)

### Added (M8: credential rotation and expiry)
- `credentials issue … --ttl 30d` bounds a credential's lifetime; expiry is **enforced on use** (`resolveCredential` fails closed), so an expired integration is a 401 even if nobody ran the CLI. `credentials rotate <id-prefix> [--ttl]` revokes and reissues, keeping teammate, label and lifetime policy (an explicit `--ttl` overrides the inherited one); rotating an already-revoked credential is refused with guidance. `credentials list` shows expiry and warns about anything expired or expiring within 7 days (`expiringCredentials`).

### Added (M9: portable teammate templates)
- `companion export <name>… [--all] [--out file]` writes a versioned, **secret-free** template (name, persona, workspace, model — no ids, stats, queue, inbox or credentials, so importing can never resurrect old authority). `companion import <file> [--rename name] [--overwrite] [--dry-run]` creates, stamps a copy under a new name (with its own workspace, so variants never overwrite each other's files) or updates in place. A bare JSON array is accepted; unknown template versions, unknown fields (usually a typo meant to do something), bad names and empty teammate lists are refused rather than silently dropped. `src/companion-templates.mjs`.

### Changed (M10: microVM runner)
- The microvm tier now has a real runner: `buildMicrovmArgs` produces qemu (virtfs/9p, no helper process) or cloud-hypervisor (requires a virtiofsd socket) argv, sharing the workspace and private HOME under fixed tags and carrying the command as base64 `equaxis.cmd=` in the kernel cmdline, with the guest-side contract documented (init reads the param, mounts the tags, runs the command, console to stdout).
- Availability got **stricter, not looser**: the tier reports available only with a hypervisor binary *plus* `/dev/kvm` *plus* a bootable kernel and rootfs image; otherwise it names the missing piece (and `--microvm-kernel/--microvm-rootfs/--microvm-runtime/--microvm-virtiofs-socket` convey them from the CLI). On this host it correctly stays unavailable.
- `tests/companion-m8.test.mjs` (8), `tests/companion-m9.test.mjs` (9), `tests/companion-m10.test.mjs` (8); M6's two microvm assertions retargeted from "no runner" to "no bootable images". Total 238. Verified live: issue --ttl → rotate → old value stops resolving / new resolves; export → dry-run import → `--rename` copy with its own workspace; `companion backends` still reports microvm as unavailable with the reason.

### [0.5.0-dev] — companion/grok-bot-m0 (M7)

### Added (M7: routines from the dashboard)
- **Schedule and unschedule teammates from the phone**: a Routines section in the PWA — `POST /routine` (`{teammate, every: "30m"|"2h"|"1d", instruction}`, or a numeric `everyMs`; the store's one-minute floor is enforced) and `POST /routine/<id>/remove`. `/status` gained `routineDetails` (id, teammate, instruction, `everyMs`, enabled, `lastRunAt`, computed `nextRunAt`; a never-run routine reports "due now").
- Routines are **admin-only** on both routes — they change what will run unattended, so a scoped teammate credential gets 403 even for its own teammate, unlike task queueing.
- Rejected schedules are 400 (missing fields, unparsable interval, unknown teammate, below the floor) and create nothing; malformed JSON is 400.
- `tests/companion-m7.test.mjs` — 8 tests: creation from a duration and from `everyMs`, the reject matrix, admin-only enforcement, `routineDetails`/`nextRunAt`, removal and 404s, scoped-credential refusal, and asset wiring (every interval offered in the UI is at or above the store floor). Total 213. Verified live against a real `serve`: create → visible in `/status` → 403 for a scoped credential → 400 for a 1s interval → remove → gone.

### [0.5.0-dev] — companion/grok-bot-m0 (M6)

### Added (M6: pluggable execution backends)
- **`src/companion-backends.mjs`**: four-tier registry (weakest → strongest) — `directory` (no isolation), `bwrap` (namespaces), `container` (docker/podman), `microvm`. Each tier declares how it is detected, so a requested-but-unavailable backend is an error with the reason instead of a silent downgrade; only `auto` may fall back, and it reports which tier it chose and what it skipped. `--sandbox-ceiling` (default `bwrap`) keeps `auto` from starting a container unasked.
- **Container tier argv**: read-only rootfs, `--cap-drop ALL`, `no-new-privileges`, `--user <uid>:<gid>`, project tree mounted ro with the teammate workspace re-mounted rw on top, private HOME rw with only `auth.json`/`models.json`/`settings.json` seeded ro (same discipline as the bwrap tier), nothing published.
- **microvm is reported honestly**: detection looks for `cloud-hypervisor`/`firecracker`/`qemu-system-x86_64` and `/dev/kvm`, then reports *unavailable* because no runner is implemented — it never presents a container as a VM.
- **`companion backends`** lists tiers, availability and the `auto` choice; **`npm run companion:backends`** (`scripts/companion-backend-smoke.mjs`) proves each tier for real: the child starts, cwd is the workspace, a write inside the workspace succeeds, and a write into the read-only project root is refused. Verified live here: bwrap answers `EROFS` for the outside write, `directory` allows it (documented as isolation-free), `microvm` reports the missing hypervisor and does not fail the run.
- `tests/companion-m6.test.mjs` — 16 tests: detection matrices (missing binary / unreachable daemon / hypervisor-without-runner), explicit-vs-auto resolution, ceiling semantics, container argv lockdown, credential seeding, spawn wrappers per tier. Total 205.

### [0.5.0-dev] — companion/grok-bot-m0 (M5)

### Added (M5: per-teammate scoped credentials)
- **Scoped credentials** (`companion credentials issue <name> [--label …] | list | revoke <id-prefix>`). The global webhook token stays the admin key; a scoped credential may only `POST /task/<own-name>` (labeled `runSource: credential:<name>`), while `/status`, `/feed` and `/cancel` answer 403 for it. Only a SHA-256 digest is persisted (`.pi/companion/credentials.json`); the value is shown once at issuance. Revocation is prefix-matched and refused when ambiguous; deleting a teammate kills its credentials.
- **Cross-process freshness**: the store now revalidates its credential cache against the file's mtime+size on every read, so a `companion credentials revoke` in another process takes effect in a running `companion serve` on the next request. This was a live-E2E catch — the first implementation kept serving a revoked credential (202) because the running server had cached it.
- Fixed `sendJson` returning nothing, which made the `requireAdmin` guard fall through and double-write response headers (`ERR_HTTP_HEADERS_SENT`); the guard now short-circuits cleanly (the test harness surfaced it as asynchronous activity after the test ended).
- `tests/companion-m5.test.mjs` — 10 tests: issuance/digest-only storage, resolve accept/reject matrix, prefix revocation, teammate deletion, scope enforcement on every route, revocation and admin continuity, Origin guard, and cross-process revoke/issue freshness. Total 189.

### [0.5.0-dev] — companion/grok-bot-m0 (M4)

### Added (M4: dashboard write actions)
- **Queue tasks from the phone.** Each teammate card gets a "＋ task" inline form → `POST /task/<name>`; same-origin dashboard requests are labeled `runSource: dashboard` in the audit trail (requests without an Origin header stay `webhook`). The submit button disables while in flight and surfaces server errors inline.
- **Cancel pending tasks from the phone.** `POST /cancel/<taskId>` cancels a pending task (`error: "cancelled from the dashboard"`); running/done/failed tasks refuse with 409 — a running task's subprocess is owned by the worker, and marking it cancelled would mislead (the run continues and stores its real outcome). `/status` `teammateDetails` now includes `pendingTasks` (ids + instructions, capped at 5, oldest first) to power the ✕ buttons.
- `tests/companion-m4.test.mjs` — 5 tests: runSource labeling, cancel happy path + auth, 404/409 refusals with FIFO claim semantics, `pendingTasks` shape/cap, asset wiring checks (encodeURIComponent on URLs, SW never intercepts non-GET, still no embedded credentials).

### [0.5.0-dev] — model slots（功能模型统一配置 + dream 回落）

### Added (feature model slots: one CLI for every LLM Equaxis consumes)
- **`equaxis model` 命令组**（`src/model-slots.mjs` + `scripts/equaxis.mjs`）：`model list|set|unset|main`，统一配置主模型（`.pi/settings.json` `defaultProvider/defaultModel`）、dream（`memory.dream.provider/model`）、advisor（`advisor.provider/model`）三个槽位，写入前对照目录校验。
- **目录校验**：pi-ai 内置 provider（`dist/providers/data/*.json`，靠目录向上遍历定位——pi-ai 的 `exports` 字段挡住了 `require.resolve`）叠加 `~/.pi/agent/models.json` + `models-store.json`；未知 provider / 错误模型 id 拒绝并列出可用项；pi-ai 不可解析时降级为仅用户目录（标记 unverified 不拦截）。
- **dream 自动回落**（`.pi/extensions/memory.ts`）：配置的模型在注册表找不到或凭据不可用时不再硬报错，自动回落当前会话/主模型并写 `memory_dream_model_fallback` trace。
- `tests/model-slots.test.mjs` — 11 tests（目录合并/降级、校验语义、list 状态、set/unset 往返、未知槽位拒绝）。总测试 177。

### [0.5.0-dev] — companion/grok-bot-m0 (M3)

### Added (M3: mobile dashboard)
- **Read-only PWA dashboard** served by `companion serve` (`src/companion-pwa.mjs`, zero build step, assets embedded in the module so the npm package ships them): `GET /` returns a mobile-first dark dashboard — teammate cards (persona, model, done/failed, current/last task) and the recent feed, polling every 10 s while visible. The token is entered once on the phone and kept in localStorage; static assets carry no secrets. The service worker is best-effort (browsers refuse SW registration over plain-HTTP LAN, and the dashboard must still work there).
- **New API routes**: `GET /feed?n=<1..200>` (auth; recent feed entries, clamped server-side) and `GET /status` now also returns `teammateDetails` (per-teammate stats, pending count, running task, last finished task) while keeping the M2 field shape for existing clients.
- **LAN access for phones**: `companion serve --listen 0.0.0.0` (or a specific address) auto-extends the Host/Origin allowlist with the machine's own interface addresses; `--allow-host mybox.local:7890[,…]` declares mDNS/named hosts (bare `host` = any port). Default remains loopback-only, every route still requires the bearer credential, and DNS-rebinding hostnames never match the allowlist. `--no-pwa` disables the dashboard.
- Origin policy refined: same-origin requests (the dashboard's own fetches) now pass; foreign origins are still refused before auth even with a valid credential (message wording updated; M2 test assertion adjusted to match).
- `tests/companion-m3.test.mjs` — 8 tests: asset map integrity (valid manifest, no embedded credentials), shell serving without auth, exact-match static routes (no traversal), `servePwa:false`, `/feed` auth + clamping, `teammateDetails` shape + backward compatibility, same-origin vs foreign-origin, Host allowlist (bare-host wildcard, pinned `host:port`, rebinding refusal).

### [0.5.0-dev] — companion/grok-bot-m0 (M2)

### Added (M2: isolated HOME, webhook ingress, serve)
- **Per-teammate HOME (`--home isolated`, default when sandboxed).** Each teammate's Pi subprocess gets a private writable HOME (`.pi/companion/home/<name>`) seeded with only the three credential/config files (`auth.json`, `models.json`, `settings.json`) re-bound read-only; the real HOME is invisible inside the sandbox. Sessions/settings are per-teammate. `--home shared` keeps the M1 behavior (real HOME ro except `~/.pi`). Found and fixed live: (1) Pi needs `<HOME>/.pi/agent/sessions/` pre-created (non-recursive mkdir); (2) bwrap bind order — the project-root ro-bind must precede the deeper homeDir/workspace binds or it shadows them; both regressions are now unit-tested.
- **Webhook ingress** (`src/companion-webhook.mjs`): loopback HTTP listener — `POST /task/<teammate>` (JSON body, 32 KB cap) queues a task with `runSource: webhook`, `GET /status` summarizes the queue, `GET /healthz` is the only unauthenticated route. Every state-changing route requires the bearer credential from `.pi/companion/webhook-token` (0600, `wx`-issued once, refuse-to-overwrite); requests carrying an `Origin` header or a foreign `Host` are refused before auth (CSRF/DNS-rebinding guard).
- **`companion serve`**: webhook ingress + worker loop in one long-running process (default port 7890), the deployment unit for the systemd example now documented in `docs/COMPANION.md`.
- `tests/companion-m2.test.mjs` — 8 tests: isolated/shared bind matrices with ordering assertions, teammateHome paths, credential issue-once semantics, webhook enqueue/status/auth/CSRF/bad-payload behavior (raw HTTP client for the Host-header case; fetch/undici drops it).

### [0.5.0-dev] — companion/grok-bot-m0 (M1)

### Added (M1: collaboration, sandbox, routines, ntfy)
- **Inter-teammate messaging and delegation.** Teammates have inbox messages (`companion message <name> "<text>"` CLI, `companion_send_message` session tool); unread messages are drained into the teammate's next task prompt exactly once. Teammate replies can carry single-line collaboration directives — `DELEGATE @<name>: <instruction>` (queued as a task with `runSource: delegated:<name>`) and `MESSAGE @<name>: <text>` — parsed by the worker after each turn; unknown recipients are rejected without failing the task.
- **Scheduled routines.** `companion routine add <name> --every 30m "<instruction>"` stores interval-scheduled recurring tasks (floor: once per minute); the worker enqueues due routines before each claim and stamps `lastRunAt` on enqueue to prevent re-enqueue storms.
- **Bubblewrap sandbox (`--sandbox auto|bwrap|off`, default auto).** Each teammate's Pi subprocess runs under bwrap: system/HOME/project read-only, the teammate's workspace and a private tmpfs `/tmp` writable, `--die-with-parent` + new session. Pi's own state dir (`~/.pi`) stays writable — required for settings lock files and provider auth to load at all; full read-isolation (per-teammate HOME, network namespace) is deferred to M2. Found and fixed live: an initial HOME-fully-ro design broke provider auth with `EROFS … settings.json.lock`.
- **ntfy notification channel**: `COMPANION_NTFY_URL` posts the message body to a topic, alongside the existing local feed / Telegram / desktop channels.
- `src/duration.mjs` (`parseDurationMs`), `tests/companion-m1.test.mjs` (16 tests).

### [0.5.0-dev] — companion/grok-bot-m0

### Added
- **Companion: persistent AI teammates (M0 of the Grok Bot-style product track).** A new data plane + headless worker, built on the existing subagent executor infrastructure:
  - `src/companion-store.mjs` — teammate profiles (persona / workspace / model) and a crash-safe FIFO task queue (atomic tmp+rename writes; on load, tasks left `running` by a crashed worker are requeued under a 3-attempt cap or failed with the reason). State lives in the gitignored `.pi/companion/`.
  - `src/companion-notify.mjs` — notification fan-out: local append-only feed (always), Telegram Bot API (optional, both env vars required), `notify-send` desktop (optional). Every channel is best-effort and can never fail a task.
  - `src/companion-runtime.mjs` — the worker loop (claim → prompt → execute → record → notify) with an injectable executor, `once`/`maxTasks`/abort-signal controls, plus `buildTeammatePrompt` / `extractResult` (RESULT: section contract) and `parsePiJsonReply` (final assistant reply from a Pi JSON-mode JSONL stream).
  - `scripts/companion.mjs` (`npm run companion`) — CLI: `create` / `list` / `show` / `task` / `status` / `feed` / `worker [--once]`. The worker runs each task as an isolated Pi JSON subprocess in the teammate's own workspace directory.
  - `.pi/extensions/companion.ts` — in-session client tools (`companion_create_teammate`, `companion_list_teammates`, `companion_submit_task`, `companion_task_status`) + `/companion` command; execution stays in the headless worker.
  - `tests/companion.test.mjs` — 18 tests: persistence/reload, kebab-case and duplicate guards, FIFO order, stats, crash recovery to the attempt cap, teammate-id stability across reloads, feed corruption tolerance, notifier channel matrix, prompt/RESULT extraction, JSONL reply parsing, worker drain/failure/once/abort.

### Fixed
- **`extension.integration.test.mjs` hard-coded the extension count (19).** The count is now derived from `.pi/extensions/contracts.json` (non-vendored entries), so a contracted extension that fails to load fails the test by name, and a new extension cannot silently skip loading.

### Changed
- `contracts.json` registers the `companion` extension (degrade failure mode, 4 tools + 1 command). Doctor now reports 27 contracts.

## [0.4.10] - 2026-10-20

### Fixed
- **`npm run check` type-checked nothing.** The script was a bare `tsc --noEmit`, but the package root has no `tsconfig.json` (only `tsconfig.extensions.json`), so tsc printed its help and exited 0 — meaning `npm run verify` (`check && test`) had been passing without type-checking a single extension. Replaced with `scripts/check-types.mjs`, which points tsc at the real project file (19 extension sources) and reports an explicit skip when the config is not part of an install, instead of a silent success. Verified by injecting a scratch type error (caught, TS2322, exit 2) and removing it.
- **`npm run test:protocols` referenced four files that never existed** (`tests/lsp-client.test.mjs`, `dap-client.test.mjs`, `ast-tools.test.mjs`, `extension.integration.test.mjs`), so the gate — and therefore `npm run release:equaxis`' `verify:full` step — could never pass. `runProtocolRegression` is now existence-aware: it runs only the protocol tests that are present, and when none are present it reports `Protocol regression SKIPPED (not a pass)` with the unwritten filenames, instead of spawning a doomed `node --test`. Partial suites run and pass while listing the not-yet-written files. 5 new unit tests in `tests/protocol-regression.test.mjs`.

### Added
- **Missing high-priority test suites** (`docs/FILE_ARCHITECTURE.md` listed an aspirational suite that mostly did not exist):
  - `tests/policy.test.mjs` — 27 tests: `policyRuleVersion` stability, `classifyBash` risk tiers, protected-path matching, workspace/configured-root guards, `validateToolInput` (URLs, AST-rename hashes, advisor/protocol enums, payload bounds), credential detection, `classifyToolCall` across every tool family, and the per-turn/high-risk limits.
  - `tests/extension.integration.test.mjs` — 8 tests that load the **real** extension files through Pi's own `discoverAndLoadExtensions` (all 19 load with zero errors) and drive the reliability harness' live `tool_call` handler: protected-path block, malformed-input block, credential block, allowed in-workspace write with checkpoint, high-risk approve/deny, and the risk-classified trace stream.
  - `tests/ast-tools.test.mjs` — 11 tests: `inspectAst` symbol/definition resolution (file + workspace scope), workspace/extension/missing-target guards, rename preview → fresh-hash apply, cross-file apply, and the injected post-apply `verify: tsc` hook.
  - `tests/lsp-client.test.mjs` (8) and `tests/dap-client.test.mjs` (11) — the in-memory transports (`createMemoryLspTransport` / `createMemoryDapTransport`) drive request/response correlation, out-of-order replies, error and timeout rejection, diagnostics caching, and the full DAP session state machine (initialize → threads → stopped/continued → output → exited/terminated, breakpoint/stack/scope/variable caches).
  All four protocol files now exist, so `npm run test:protocols` reports **Protocol regression passed** with no missing-file note (previously it named four files that had never been written).
- **`npm run setup:python`** (`scripts/setup-python.mjs`): creates a repo-local `.venv` and installs pytest, pytest-asyncio and the vendored `agent-memory` package — required on PEP 668 "externally managed" distributions where `pip install` into the system interpreter is refused.

### Changed
- **`npm run test:memory`** now runs through `scripts/memory-tests.mjs`, which prefers the repo-local `.venv` interpreter and prints an actionable setup hint instead of a bare `ModuleNotFoundError: No module named 'pytest'`. Note: the first test that touches the long-term store makes chromadb download its default `all-MiniLM-L6-v2` ONNX model from HuggingFace, so `verify:full` also needs reachability of that CDN — on a host that blocks it the suite blocks in that test even with a correct environment.
- **`Builtin tool-search` doctor check**: records which side of the expected Pi replaceable-extension overlap is active, so the `builtin:tool-search was not loaded` startup warning is not mistaken for a failure.
- **Rejected disabling `builtin:tool-search` by default.** Although `"extensions": ["-builtin:tool-search"]` silences the startup warning, Pi has no per-session settings, so the disable also strips plain `pi`'s built-in `tool_search` (visible via `-t tool_search` / `defaultTools`). Equaxis keeps the warning and keeps plain `pi`'s capability; the trade-off is documented for users who only run `equaxis`.

### Documented
- `docs/UNIFIED_RUNTIME.md` **Known Warnings** section: (1) the benign `builtin:tool-search` replacement warning and the suppress-vs-capability trade-off; (2) the vendored `effect` advisory **GHSA-38f7-945m-qr2g / CVE-2026-32887** (`effect < 3.20.0`, needs `@effect/rpc` + concurrent load), why equaxis is not exploitable, and why the fix is a future vendored `my-pi-setup` refresh rather than an in-place effect 2→3 upgrade.

## [0.4.9] - 2026-10-19

### Added
- **Memory entry discovery** (optimization plan #7): persistent sidebar footer "Memory" button (next to Models/Skills/Plugins), global **Alt+M** shortcut to open the Equaxis Memory dashboard from anywhere (suppressed while typing in inputs/textareas), and the top-bar memory button now explains *why* it is disabled ("open a project to browse its memory") instead of a bare disabled state. Titles show the shortcut hint. i18n keys added for en/zh-CN.
- **pi-web smoke chain** (optimization plan #10): `npm run smoke:web` → `scripts/smoke-piweb.mjs` launches pi-web on a free ephemeral port, probes `/`, `/api/home`, sessions / memory / harness / skills APIs (cwd-scoped), then shuts down. 9 checks, exit code reflects pass/fail; no browser or Docker needed. First run: **9/9 PASS**.

### Documented
- **Memory naming conventions** (plan #6): `docs/MEMORY.md` gains a wing/room/hall conventions section — wing = domain/project namespace, room = topic subdivision, hall = nature-of-memory enum (facts/events/discoveries/preferences/advice/general), plus 5 concrete classification rules.
- **pi-web runtime artifact precedence** (plan #8): `docs/UNIFIED_RUNTIME.md` documents the launcher priority chain (override → repo `pi-web/` → source-cache → global), why repo-source-without-build errors instead of silently falling back, and the build → restart → verify order for "changed code but nothing happened" debugging.

## [0.4.8] - 2026-10-19

### Added
- **Knowledge graph entity drill-down** (optimization plan #5): predicate filter chips (per-predicate counts, toggle to focus the graph), path tracing (select an entity, "trace path", click a target — BFS shortest path highlighted and listed with hop count), and a related-memories section in the entity detail panel (drawers mentioning the entity, wing/room + preview). The simulation, filtering, and tracing all consume the same visible-fact set.

### Fixed
- pi-web test baseline: **549/549 green** (was 7 failing). Root cause was a single CRLF/LF mismatch — source files are CRLF (Windows-authored fork) while the source-regex tests anchor on `\n`; the two affected test files now normalize line endings at read time. No product code changed.
- Build artifacts no longer tracked in git (`pi-web/.next`, `tsconfig.tsbuildinfo` untracked + ignored).

## [0.4.7] - 2026-10-19

### Added
- **Linux wake scheduling** (previously Windows-only): `scheduledTaskCommand` is now platform-aware — on Linux/macOS it emits a copy-pasteable systemd user timer registration snippet (oneshot service + `OnCalendar=*:0/N` timer written to `~/.config/systemd/user/`, `systemctl --user enable --now`, no root needed), with verify/remove instructions. Unit names are derived from the task name; interval is clamped to ≥1 minute; unit bodies are printf-escaped into single-quoted shell strings. `/equaxis-goal schedule` shows the platform-appropriate hint. Windows schtasks output is unchanged.

## [0.4.6] - 2026-10-19

### Added
- **Skill-embedded MCP** (oh-my-opencode borrowing, previously blocked on the Pi kernel): a skill can declare the MCP servers it needs in SKILL.md frontmatter (`mcp: <json-array>` with name/command/args or url, exposure, description). When the skill becomes active — via auto-injection or skill_search — the skills extension registers those servers with `pi.registerMcpServer` (Pi 1.3.0 dynamic MCP), defaulting to `deferred` exposure so the system-prompt budget stays flat. Registration is idempotent per name, dual-kernel guarded (no-op on Pi < 1.x), mcp.json entries take precedence, and a broken declaration degrades to a trace line. `skill_learn` accepts the `mcp` parameter; `skill_list` shows declared servers; round-trip serialization is covered by tests.
- `tool_search` now discovers and activates live MCP tools: matched `mcp__server__tool` candidates (from `pi.getAllTools()`) are merged ahead of static catalog hits and activated additively via `setActiveTools` (deferred-load semantics, mirroring the built-in tool_search that this extension replaces). Previously deferred MCP tools were invisible to search, defeating the deferred exposure model.
- Verified end to end with a temporary echo-testing skill + stdio echo MCP server: skill injection → server registration (trace `skill_mcp_registered`) → tool_search discovery → `mcp__equaxis_echo__echo` call returning `echo: hello-equaxis`.

## [0.4.5] - 2026-10-19

### Added
- **Local benchmark runner** (`npm run eval:local`, scripts/benchmark-local.mjs): runs the deterministic 20-task Harbor suite against the installed Equaxis and raw Pi control using the local gateway — no Docker/harbor CLI needed. Produces `harbor_eval/jobs/budget-v2-report.json` (equaxis/pi_control/gain) that the Harness dashboard Harbor tab and runtime gates consume. Resumable per-(arm,task) results store, 4s inter-session cooldown, raw session logs under `harbor_eval/jobs/raw/`, 0-token provider hiccups are classified as `throttled` and not persisted (retried on the next invocation), and token accounting includes cacheRead/cacheWrite (the billable surface).
- Node test suite now ships in the npm package (`tests/` added to `files`) so `npm test` works from an installed package.

### Findings (first full local run, 2026-10-19)
- equaxis pass@1=0.90 (18/20), avg 64.6s/task, 251k input+output tokens; pi_control pass@1=0.95 (19/20), avg 132.1s/task, 612k tokens. Harness halves latency and token spend at a one-task pass difference (within 20-task sampling noise). Both arms failed `mask-email` (real agent-behavior failure).
- Token totals for this run predate the cache-accounting fix: the equaxis figure understates consumption on cache-friendly routing.

## [0.4.4] - 2026-10-19

### Added
- scripts/test-protocols-live.mjs (`npm run test:protocols:live`): fixture-free live probe of the configured LSP/DAP adapters — real initialize/hover for LSP and a full initialize→launch→configurationDone→output lifecycle for DAP. Ships the two sequencing lessons: debugpy answers `launch` only after `configurationDone` (keep the launch request pending), and typescript-language-server requires a TypeScript 5.x installation (TypeScript 7's restructured package layout is not recognized).

## [0.4.3] - 2026-10-19

### Fixed
- **Data-only project roots no longer shadow the runtime.** A workspace whose `.pi/equaxis.json` exists without runtime artifacts (e.g. `~/.pi/equaxis.json` in the user's home) previously became the project root for EVERYTHING: the launcher looked for extensions/settings in the workspace and sessions failed to start, and doctor reported missing runtime files. Now the launcher, doctor, pi-web API routes and harness-snapshot distinguish PROJECT root (config + state) from RUNTIME root (`.pi/extensions` + `scripts/`, resolved via `src/runtime-root.mjs`: project when it carries markers, otherwise the installed package). Doctor reports the split as `Project: <root> (data-only; runtime from package)`.
- Config layering gains the bundled package config as an explicit layer: defaults → bundled (package `.pi/equaxis.json`) → global → project. Installation defaults such as `runtime.profile=full` no longer drop out when a workspace supplies its own project config.

### Added
- tests/runtime-root.test.mjs: coverage for runtime markers, runtime resolution, and the four-layer config merge.

## [0.4.2] - 2026-10-19

### Fixed
- pi-web API routes resolve the Equaxis RUNTIME (scripts/, bridge/) separately from the project root via the new `findEquaxisRuntime` (env EQUAXIS_RUNTIME_HOME → project-with-runtime → package-of-launcher). Global installs serving a data-only workspace (e.g. ~) previously failed with `Cannot find module <workspace>/scripts/memory-json.mjs` on every memory/harness API call. The /pi-web launcher sets EQUAXIS_RUNTIME_HOME from its own module location.

## [0.4.1] - 2026-10-19

### Added
- pi-web developer override: `PI_WEB_HOME` env or `piWeb.home` in the global config points at a full built pi-web checkout, so web dashboard iterations go live with `npm run build` alone — no rebuild inside the protected global install (where Next.js cannot compile anyway: its SWC loader excludes everything under node_modules).

## [0.4.0] - 2026-10-19

### Changed
- **Pi kernel upgrade 0.83.0 → 1.3.0.** The pinned dependency and all 26 extension contracts move to the new kernel. The nested-dependency advisories carried by pi 0.83 (brace-expansion, undici: 2 high + 1 moderate) are resolved by the upgrade.
- Extension contracts now accept union Pi ranges (`a b || c d`): `satisfiesVersion` evaluates `||` alternatives, and manifest validation uses the new `isValidVersionRange`. Contracts currently admit `>=0.83.0 <0.84.0 || >=1.3.0 <2.0.0` so the same build runs on both kernels during rollout and rollback.
- `before_agent_start` handlers migrate to the Pi 1.2+ union event via the new dual-compatible `src/pi-event-utils.mjs` (`beforeAgentStartText` / `isBeforeAgentStartUserRun`): user runs behave exactly as before; custom-message runs (pi.sendMessage with triggerTurn) are normalized for display/intent/skills/mission and excluded from memory recall/recording. The helpers also understand 0.83 events (no messageType), so extensions stay compatible with both kernels.
- Pre-existing type bug fixed: doc-wiki `const docs = []` inferred `never[]`.

### Added
- tsconfig.extensions.json + tests/pi-upgrade.test.mjs: the extension tree now type-checks against the Pi 1.3.0 API surface in CI (`npx tsc -p tsconfig.extensions.json`, 0 errors), with unit coverage for union version ranges and the dual-kernel event helpers.

### Security
- One advisory remains, newly surfaced and documented: `effect <3.20.0` (GHSA-38f7-945m-qr2g, AsyncLocalStorage contamination inside Effect fibers under concurrent RPC load). It only affects the vendored my-pi-setup extensions, which run local processes rather than RPC workloads; bumping the pinned effect 2.x is deferred until the vendored code is refreshed.

## [0.3.8] - 2026-10-19

### Added
- Memory CRUD audit trail: every remember/update/delete/add_fact appends a JSONL entry (actor, before/after previews, timestamp) to `<memoryRoot>/audit.jsonl`, bounded at 2MB by newest-half truncation. Auditing is best-effort and never breaks memory operations. New `audit_log` bridge action with pagination.
- pi-web Memory dashboard "Activity" view showing recent memory changes (update diffs struck-through, actor and timestamp per entry).
- Memory visualize pagination: `visualize({limit, offset})` pages drawers and facts (SQL OFFSET), reports `page.{limit,offset,total_drawers,total_facts}` and honest `truncated` flags for both collections; room counts now summarize the whole store.
- pi-web memory API: `offset`/`limit` pass-through, 3s in-process snapshot cache (mutation-invalidated, `x-equaxis-cache` header), `?audit=` endpoint.
- pi-web Memory dashboard "Load more" paging for stores beyond one page.
- pi-web startup health: explicit "source found but not built" error naming the build command (no more silent fallback to stale artifacts), foreign-process port-occupancy detection, and a post-start `/api/memory` probe with classified failure reasons (bridge timeout / dependency missing / unreachable).

### Changed
- Memory visualize clamps: non-positive or non-numeric limit/offset fall back to the first full-size page.

## [0.3.7] - 2026-10-19

### Fixed
- Policy: read-only shell commands with stderr/stdout redirects (`cat pkg.json 2>/dev/null`) no longer trigger `shell write targets protected path` blocks. Redirection analysis now inspects actual file targets (skipping fd duplication and /dev/null) instead of treating any `>` in the command plus any protected path mention as a write. Mutating commands (cp/mv/tee/sed -i/find -delete/...) keep the conservative whole-command scan.
- Doctor Memory store: resolves `memory.rootDir` against the session cwd (matching the runtime extension) instead of the package root, reports the probed path, and checks backend-appropriate store layout (native drawers.json vs legacy python palace).
- Doctor Python memory: only probes the Python import when `memory.backend === "python"`; native backend reports an honest skip instead of FAILing on a missing chromadb.
- Doctor Provider credential: detects pi `auth.json` / `models.json` providers (incl. loopback providers with placeholder keys), dedupes symlinked agent-dir roots, and never prints key material.

### Added
- tests/policy-shell-write.test.mjs and tests/doctor.test.mjs: node:test coverage for the redirect-target policy analysis and the doctor checks above.

## [0.3.6] - 2026-08-16

### Added
- Native Node memory backend (memory.backend: "native", default): pure-JS memory core (src/memory-core.mjs) with transformers.js embeddings (all-MiniLM-L6-v2), JSON drawer store and node:sqlite knowledge graph — no Python/chromadb dependency, Linux/Arch out of the box.
- scripts/memory-json.mjs: protocol-compatible JSONL bridge over the native core; pi-web memory route and harness probe select the process by backend.
- /memory-migrate: one-command migration of legacy Python-backend memory (export → import; history and graph reused in place, idempotent).

### Changed
- No vendor-pinned default model ships with the package: the bundled .pi/equaxis.json no longer sets memory.dream.provider/model (previously deepseek/deepseek-v4-flash), so dream consolidation uses the current session model, and an empty provider/model string is treated as "unset" instead of erroring.
- Auto-wake (goalState.autoWake) no longer silently falls back to deepseek/deepseek-v4-flash: when enabled without an explicit provider/model it reports a config error and does not spawn, so users are never charged on a provider they did not choose.

### Review round (4-way parallel review: governance / memory / subagents / extensions)
- Native memory backend now answers `associative_search` and `graph_search` (the memory_recall --associative and memory_graph_search tools previously threw "Unknown memory action"); associative recall keeps anchors first and appends same-source neighbors.
- Knowledge-graph facts are (s,p,o)-idempotent (deterministic triple id, ON CONFLICT DO NOTHING): at-least-once dream retries can no longer mint duplicates. Dream cursor is monotonic and prompt recording no longer depends on autoRecall, so dream consolidation always has the user-side history.
- Memory governance never deletes records it cannot date: numeric/missing timestamps were previously parsed to NaN → age Infinity → instant deletion.
- Governance: interpreters (node/python/npx/bun/tsc/sed/awk/…) are no longer allowlisted as read-only, so `node -e "fs.rmSync(...)"` can no longer bypass HITL/protectPaths; `rm -r` (recursion without force), split flags (`rm -r -f`) and `rmdir /s` now classify HIGH (previously MEDIUM, no approval). protectPaths / externalEditRoots / extraCommands union-merge instead of silently dropping defaults when a user lists one extra path. Subagent/adapters spawn detached on POSIX so process-tree cleanup reaches grandchildren.
- Subagents: schema failures and non-zero subprocess exits are no longer retried (they were "unclassified" → retried, re-applying side effects after the subagent had run); subagent ids are sanitized in artifact paths and rejected by subagent_spawn (path traversal); a hung reviewer is aborted on timeout instead of leaking an orphan Pi subprocess.
- Config/schema alignment: advisor.mode schema enum now matches the validator; dream.provider/model no longer demand minLength 1 ('' is a valid "use the session model" value); reliability.checkpoints.enabled is now a real configurable key (was always-on and unconfigurable).

## [0.3.5] - 2026-08-16

### Added
- Layered settings model: defaults → global (~/.equaxis/config.json) → project (.pi/equaxis.json), exposed via loadEquaxisConfigLayers and scripts/config-edit.mjs (view/set/unset with per-layer validation).
- pi-web Harness Settings tab: section tree with per-key effective value, layer provenance badge (default/global/project), inline editing and reset.

## [0.3.4] - 2026-08-16

### Changed
- Out-of-box provider selection: the shipped settings no longer pin a default provider/model or restrict enabledModels, so the model picker shows the full provider catalog and the user chooses in-session (/login or the pi-web Models panel) instead of setting env vars.
- The CLI only forwards explicitly configured defaults (no hardcoded openai-inprior fallback) and prints a hint when no provider key is found.
- Provider credential check is now a diagnostic in `equaxis --doctor`, not a startup gate — a fresh install can launch and pick a provider.

## [0.3.3] - 2026-08-16

### Changed
- Global CLI: the `equaxis` command resolves the active project config by walking up from the working directory (`.pi/equaxis.json`), falling back to the bundled template — usable from any project directory after `npm install -g equaxis-agent`.
- Pi entry point resolves through the package dependency graph (createRequire), fixing global installs; doctor accepts an explicit piEntry.

## [0.3.2] - 2026-08-14

### Added
- Restricted shell allowlist (reliability.commandAllowlist): bash calls are LOW only for known read-only commands (ls/cat/grep/git status/…); unrecognized executables and command chains default to MEDIUM so they are audited instead of silently passing as read-only. Configurable via extraCommands.
- Worktree sandbox for subagents (subagents.isolation.worktree): when enabled, subagents run in a detached git worktree under .pi/runtime/worktrees and it is force-removed afterwards; falls back to the normal cwd when not a git repository.
- AST rename post-apply verification: ast_rename accepts verify:"tsc" to run a type check after applying and report the result.
- Real adapter regression tests (tests/protocol-regression.real.test.mjs): debugpy (DAP over TCP) and typescript-language-server (LSP over stdio) are exercised against real processes; the transport gained connectProtocolSocket for TCP adapters. typescript-language-server added as a devDependency.
- (Security note) npm audit: 2 high + 1 moderate advisories remain, all inside the pinned @earendil-works/pi-coding-agent@0.83.0 nested deps (brace-expansion, undici). Fixing them requires the 0.84.x upgrade, which is deliberately deferred to keep the extension contract pin (<0.84.0); revisit during the Pi upgrade.


### Added
- Unified process cleanup protocol (`src/process-cleanup.mjs`): platform-aware process-tree kill (taskkill /T /F on Windows, process-group SIGKILL elsewhere), a registry of spawned children swept on session shutdown (`process_cleanup_swept` trace), and tracked spawning wired into subagents, protocol adapters (LSP/DAP process mode) and the Python memory bridge. Doctor reports the cleanup strategy.
- Runtime cost brake: session cost summed at turn end; warns at `reliability.costBrake.warnAtFraction` and blocks high-risk calls at `maxSessionCostUsd` until `/equaxis-budget reset` (default 2.0 USD).
- Structured high-risk approvals: approve / deny / deny-and-rephrase / approve-all-remaining-this-turn (`reliability.approval.denyRephrase`, `batchPerTurn`).
- Loop stop condition: consecutive identical tool calls within a turn are blocked (`limits.maxRepeatedCalls`, default 3).
- `/equaxis-mission` command: objective/status/turns/last-outcome persisted across turns and forks.
- Unified tool contract foundation (`src/tool-contract.mjs`): versioned ToolDescriptor/Invocation/Outcome shapes recorded in tool_result traces.
- Subagent failure spill: full output written to `.pi/runtime/subagents/artifacts/<id>-attempt<N>.out`; error carries stderr tail + path.
- pi-web harness dashboard visual refresh (cards, risk pills, eval rate colors, pulses, transitions).

### Changed
- Subagent budgets default to 60s timeout / 1 retry; timeouts are terminal (never auto-retried).
- Subagent result schema validation now uses TypeBox (nested objects, arrays, enums, unions).
- Web approvals are event-driven (`fs.watch`) with bounded poll fallback.
- Evaluation fully off the runtime path: the harness writes only trace facts; offline consumers rebuild history from the trace stream.
- Audit mode counts invalid calls toward the per-turn limit.
- README: removed the Default Provider section.

## [0.3.1] - 2026-08-13

### Changed
- README: removed the Default Provider section (provider configuration lives in .pi/settings.json, .pi/extensions/provider.ts and docs/PROVIDER.md).
- Subagent budgets now default to a 60s timeout and 1 retry (subagents.budgets); a timeout is terminal and is never auto-retried, retries are reserved for transient executor failures.
- Subagent result schema validation now uses TypeBox (typebox/value) instead of the flat type/required checks — nested objects, arrays (items), enums and unions are validated with readable errors.
- Web approvals are event-driven: the harness watches the decisions directory (fs.watch) and wakes immediately on a decision, with bounded polling only as a fallback.
- New /equaxis-mission command: tracks the current objective, status, turns and last outcome across turns and forks (persisted with the session; secret-like prompts are never recorded).
- Harness now reports and drops tool calls that never delivered a tool_result before turn end (tool_pending_dropped), instead of leaking them in the pending map.
- High-risk approvals are now structured dialogs: approve / deny / deny-and-rephrase (the model is told what to avoid) / approve-all-high-risk-calls-this-turn (approval.batchPerTurn, opt-in per turn). Config: reliability.approval.denyRephrase, reliability.approval.batchPerTurn.
- Loop stop condition: the same tool call repeated consecutively within a turn is blocked (limits.maxRepeatedCalls, default 3) with a loop_stop_triggered trace event.
- Failed subagent output is spilled to .pi/runtime/subagents/artifacts/<id>-attempt<N>.out; the failure message carries the stderr tail and the artifact path for diagnosis.
- Runtime cost brake: session cost is summed from assistant usage at turn end; at reliability.costBrake.warnAtFraction the harness warns once, and at maxSessionCostUsd high-risk calls are blocked until /equaxis-budget reset. Config: reliability.costBrake (default 2.0 USD, warn at 80%).
- Audit mode now counts invalid tool calls toward the per-turn limit so repeated invalid calls cannot spin forever.
- Unified tool contract foundation (src/tool-contract.mjs): versioned ToolDescriptor / ToolInvocation / ToolOutcome shapes and policy-risk mapping; the harness builds invocations through the contract and records outcomeContract + riskMetadata in tool_result traces.

## [0.3.0] - 2026-08-13

### Added
- Web approval queue: high-risk calls in headless sessions (pi-web, subagents, `--mode json`) now wait for a decision from the pi-web Approvals panel instead of being blocked; TUI approval flow unchanged. Config: `reliability.approval.webQueue`.
- Cost aggregation: session token/cost usage (per provider/model + per session) shown in the harness dashboard Overview.
- Memory bridge self-healing: unexpected Python process exits trigger automatic restart with exponential backoff (5 attempts).
- npm package slimming: `files` allowlist; publishable at `equaxis-agent@0.3.0`.

### Changed
- Vendored pi-web fork moved into the repo (`pi-web/`) so all web dashboards survive fresh clones; `npm run setup` installs and builds it.

## [0.2.1] — 历史归档（原 Unreleased）

### Added
- Release gate: release runs npm pack --dry-run --json and fails when the tarball is missing .pi/equaxis.json, .pi/extensions/contracts.json or .pi/settings.json, or when harbor_eval/jobs/ or harbor_eval/reports/ runtime data leaks into the package.
- setup installs the vendored extension tree (.pi/extensions/vendor/my-pi-setup) dependencies when missing.
- Vendored extension tree is tracked in git (nested .git/node_modules removed); npm files now ship the .pi/ runtime files (config, schema, settings, extensions).
- Productization: MIT license, npm pack-able package manifest, CI workflow, one-command setup script.

### Changed
- Memory starts lazily: the Python bridge is no longer spawned at session start; it starts on first memory tool use, an explicit /memory command, or when autoRecall is enabled at agent start. Dream consolidation on shutdown defaults to off (memory.dream.onShutdown).
- Evaluation is fully off the runtime path: the reliability harness no longer imports or persists an EvalLoop; tool outcomes are written to the trace stream only (eval_outcome_recorded). Offline consumers (equaxis eval snapshot/export-harbor, runtime dashboard, harness snapshot) rebuild full history from the trace stream (including rotated archives) merged with the offline ledger, deduped by traceId.
- Runtime profiles are now real: runtime.profile (raw/minimal/standard/full) selects which extensions load; standard (default) = governance core + local engineering tools; memory/skills/subagents/web-crawler/pi-web/vendor extensions require full or an explicit extensions.enabled entry. Profile is recorded in the session_start trace, and reported by doctor and the runtime dashboard.
- Memory reliability: `/memory-export` and `/memory-repair` commands, doctor checks for memory store integrity and embedding readiness.
- Explicit embedding model wiring (Chroma `embedding_function` derived from `long_term.embedding_model`).
- Subagent engine integration test exercising the DAG runtime + persistence end to end.
- pi-web fork: memory atlas with editing, harness dashboard (overview/events/failures/files/eval/harbor), Obsidian-style knowledge graph.
- pi-web harness dashboard visual refresh: rounded panel with blurred backdrop and accent top bar, card-style metrics with hover lift and status dots, risk-level pill badges, health progress bar, color-coded eval success rates (ok/warn/bad pills), risk-bordered event rows, tab count badges, pulsing pending-approval indicator, spinner loading states, sticky eval table header with zebra rows, and subtle transitions throughout.

### Fixed
- pi-web launch on Windows: the `/pi-web` command wrapped the server in `cmd /c "set ... && ..."`, whose nested quotes Node escapes as `\"` and cmd misparses — the server never started and the command timed out with "did not become ready". `launchPiWeb` now spawns the launcher directly with the agent/session dirs passed through the spawn `env` option (works on every platform, no shell quoting).
- Eval telemetry disconnect: reliability harness now persists `EvalLoop` events; dashboards derive full history from the trace stream (`eval_outcome_recorded`).
- `EvalLoop.decision()` records now survive restarts (`decisions` restored from the event log).
- `snapshot()` exposes `unknowns` so `successes + failures + unknowns === attempts`.
- Harbor export tolerates malformed lines and numbers attempts per logical task (pass@N correctness).
- Subagent snapshots restore non-terminal tasks as `failed` with a reason instead of dropping them (no orphaned dependents).
- `selectRelevantSkills` now honors `requiredNames`; doctor requires `skills.ts` and `subagent-engine.ts`.
- Windows `fs.readdirSync` returning empty for user-profile dirs: session listing uses `fs.promises.readdir`.
- Portable config: `externalEditRoots` supports the `<workspace>` token; LSP command no longer carries a machine-specific path.
- Memory `.cursor` corruption is repaired and `_read_int`/`_next_cursor` self-heal.

## [0.2.0] - 2026-08-13

Initial public-shaped release of the governed agent runtime: reliability harness, unified config, memory system with dream consolidation, eval loop, subagent DAG, pi-web dashboards, extension contract system.
