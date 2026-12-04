# Equaxis 优化演进与架构状态（v1.0.0）

本文档记录 Equaxis v1.0.0（基线 `main` @ `7f77dfb`，PR #27–#78 收敛完成）的实际架构基线、已完成的核心演进项以及由 [Issue #79](https://github.com/6Riemann9/equaxis-agent/issues/79) 确立的后续 `v1.0.0 → v1.4` 演进路线图。

---

## 一、v1.0.0 当前现实基线

Equaxis 已从早期松耦合 `src/` 脚本 + Python `bridge/` + `pi-web/` 演进为统一四包微内核 + Electron Desktop + Rust 原生引擎架构，并完成三端（根包、`desktop/`、`crates/equaxis-native/`）版本号 `1.0.0` 对齐：

- **四包微内核（`packages/*`）**：
  - `#protocol`（`packages/protocol/*`）：零内部依赖契约层，集中维护 `SandboxSpec` / `EscalationRequest`、`MemoryPort`、`EventEnvelope` / `TelemetrySink`、`PERMISSION_MODES` / `RISK` / `evaluateDesktopPermissionMode`、凭据识别脱敏 `secrets.mjs`、路径边界 `path-safety.mjs` 与 Indirect Prompt Injection 检测原语 `prompt-injection.mjs`。
  - `#sandbox`（`packages/sandbox/*`）：5 层隔离执行器（`host` / `worktree` / `os-sandbox` / `container` / `ssh`）、本地过滤代理 `network-proxy.mjs`、独立 Shadow Git 原子快照桥接 `shadow-checkpoint.mjs`、Windows AppContainer / Restricted Token 原生探测与进程树清理 `process-tree.mjs`。
  - `#memory`（`packages/memory/*`）：纯 Node.js 四层文件系统记忆栈（`MEMORY.md`、`notes/*.md`、`wiki/*.md`、`transcripts/*.jsonl`、`.dream.lock`），零 Python / ONNX / 向量数据库依赖，提供双语词法/BM25 检索与三门禁四阶段 Dreaming。
  - `#observability`（`packages/observability/*`）：`TelemetryHub` 事件总线、轮转 JSONL 存储、只读遥测视图 `openProjectTelemetryReadOnly`、脱敏统计 `redactWithStats`、OTLP HTTP 导出与 `createDoctorRegistry` / `createDiagnosticBundle`。
- **Equaxis Desktop 与 Rust 原生核心**：
  - `desktop/`（Electron 35 + Vite 6 + React 19 + Zustand 领域 Slice）以声明式单源 RPC 注册表（`desktop/src/shared/rpc/*`）统一前后端接口，集成 `AgentBackend`（Pi RPC / 双向 ACP）、`node:sqlite` 只读会话索引、工作区布局预设、快捷键速查、STT 语音听写、Worktree 退出闭环向导、App Preview + MCP Apps（`ui://`）沙箱渲染、PR 生命周期面板、Scheduled Tasks 预算/Worktree 治理与 `.blockmap` 增量自动更新器（`auto-updater.ts`）。
  - `crates/equaxis-native/`（`fs_engine.rs`、`git_engine.rs`、`pty_engine.rs`、`path_guard.rs`、`windows_sandbox.rs`、`checkpoint_engine.rs`）通过 stdio NDJSON-RPC 提供文件/Git/PTY 加速、独立 Shadow Git Checkpoint 以及 Windows AppContainer 零网络内核沙箱执行器。
- **扩展、运行时与生态工具链**：
  - `.pi/equaxis.json` 默认 `runtime.profile` 为 `"standard"`，支持 `--profile <raw|minimal|standard|full>` 及 `EQUAXIS_PROFILE` 动态切换；CLI/TUI 同步 6 档权限 `/mode` 切换与 Plan Mode 确认交互。
  - 新增双向 ACP 服务端（`src/acp/acp-server.mjs`）、可选非 root 自托管 Hub Daemon（`src/hub-daemon.mjs` + `deploy/*`）、SSH 远端运行态引导与强制 loopback 隧道（`src/ssh-remote-workspace.mjs`）、Hooks 五大生命周期受控引擎（`src/hooks-engine.mjs`）、`/autofix-pr` 自动修复引擎（`src/pr-autofix.mjs`）及跨端会话接力 `equaxis teleport`（`src/session-teleport.mjs`）。
- **CI/CD 与发行工程体系**：
  - `.github/workflows/verify.yml` 实现 `changes` 路径分流 + `core` / `native` / `desktop` 双平台并行验证与精确缓存；`.github/workflows/release.yml` 覆盖 Windows `x64`/`arm64`、macOS `universal` 与 Linux `x64` 构建、条件签名/公证与 `SHA256SUMS.txt` 发布态门禁（详见 [RELEASE_ENGINEERING.md](./RELEASE_ENGINEERING.md) 与 [SECURITY_AUDIT_REPORT.md](./SECURITY_AUDIT_REPORT.md)）。

---

## 二、已完成的架构收敛与工程化加固

1. ✅ **跨端安全与契约单源化（Single Source of Truth）**：
   - 将密钥脱敏规则、路径安全校验（含悬空 symlink / junction、NTFS ADS、Windows 保留设备名、尾部点空格）、桌面权限模式裁决、Windows 沙箱模式归一化以及 Indirect Prompt Injection 检测统一收口至 `#protocol`；`src/policy.mjs` 等已支持 MCP Connectors 4 层精确到工具的 `Allow / Ask / Block` 权限策略。
2. ✅ **全仓架构依赖、类型与单源 RPC 门禁（`npm run check`）**：
   - `scripts/check-arch-deps.mjs` 扫描 `packages/`、`src/`、`.pi/extensions/`（排除 `vendor/`）与 `desktop/src/`，拦截越界相对路径导入与未备案的 `importRepoModule(...)`；`desktop/src/shared/rpc/registry.ts` 消除桌面多端 RPC 样板漂移，`useDesktopStore` 已拆分为领域 Slice 并具备有界会话内存淘汰。
3. ✅ **Prompt KV Prefix Cache 保护与惰性扩展生命周期**：
   - `.pi/extensions/{memory,skills,intent-gate,prefix-stability}.ts` 在 `contracts.json` 按确定性顺序编排，动态上下文通过非 `systemPrompt` 消息槽位注入以维持多轮 KV 前缀稳定；重型扩展保持 `createLazyService` 惰性激活。
4. ✅ **配置、Schema、迁移与无 Python 化对齐**：
   - `src/config/{defaults,merge,validate}.mjs`、`.pi/equaxis.schema.json` 与 `src/config-migration.mjs` 已完成去 Python 化字段清洗，补齐 `desktop.home`、Prompt Injection 策略校验及安全自定义 `memory.rootDir` 路径支持，物理移除遗留 `pi-web/`、`bridge/`、`harbor_eval/` 与 `scripts/setup-python.mjs`。
5. ✅ **连接层 DNS Pinning 与 Web/更新 SSRF 防护（PR #46, #75）**：
   - `src/web-crawler.mjs` 将 DNS 预解析校验与 IP Pinning 下沉至 `http.request`/`https.request` 建连期并禁用空闲连接复用，关闭 `fetch` 层 DNS Rebinding 窗口；`auto-updater.ts` 对每跳重定向强制公网 DNS 校验。
6. ✅ **Windows AppContainer 零网络内核隔离与 Shadow Git Checkpoint（PR #45, #78）**：
   - Windows `network = "none"` 通过纯 Win32 FFI AppContainer SID 实现内核级断网并在探针中诚实区分 `windows-appcontainer`（`networkEnforcedByKernel: true`）与受限令牌路径；整仓 Checkpoint 基于独立 Shadow Git 运行，与宿主 `.git` 彻底解耦。
7. ✅ **三端多架构打包签名与增量自动更新基线（PR #75）**：
   - 打通 Windows `x64`/`arm64`（NSIS+ZIP+`.blockmap`）、macOS `universal`（DMG+ZIP+Hardened Runtime）与 Linux `AppImage` 条件签名/公证发布流水线及客户端 `SHA-512` + `SHA-256` 双摘要防降级增量更新器。
8. ✅ **零外部依赖离线评测基线与跨平台 E2E 门禁（PR #34, #76）**：
   - `scripts/eval-benchmark.mjs`（`npm run eval:bench`）、跨平台审批/调度 E2E 矩阵与 `verify.yml` 双平台矩阵已稳定纳入自动化 CI 门禁。

---

## 三、后续演进方向（Issue #79：v1.0.0 → v1.4 路线图）

自 `v1.0.0` 起，后续演进由 **[Issue #79 · Equaxis v1.x：发版、常驻运行时与生态闭环路线图](https://github.com/6Riemann9/equaxis-agent/issues/79)** 统一牵引，遵循 **“先发版再加功能、接线优先于新造、单一事实源、延续诚实上报”** 四项原则，分阶段补齐 `7f77dfb` 实测核查识别的现实缺口：

1. **Milestone 7（v1.0.0）正式发版与发布链路落地**：
   - 统一三端版本至 `1.0.0` 并补齐 `CHANGELOG [1.0.0]` 与路线文档对齐（Issue #80）；
   - 落地仓库 Windows 代码签名证书与 Apple 公证凭据 Secret，升级 `.github/workflows/release.yml` 使正式稳定 `vX.Y.Z` tag 强制签名（`-rc` 预发布允许降级演练），完成 `v1.0.0-rc.1` → `v1.0.0-rc.2` 三端真实安装、启动与增量更新演练并沉淀至 [RELEASE_ENGINEERING.md](./RELEASE_ENGINEERING.md)（Issue #81）。
2. **Milestone 8（v1.1）生态能力真正接线（对应缺口 G3、G4、G7）**：
   - **Hooks 接入 Agent 主循环**：在 `.pi/extensions/` 运行时链路按生命周期调用 `createHooksEngine`，将执行记录实时写入 `.pi/runtime/hooks-log.jsonl` 并保持 `--mode rpc` 零 banner 与系统提示词字节稳定；
   - **MCP Apps 会话流内联渲染**：工具结果出现 `ui://` 资源时在 `ChatThreadPane` 内联渲染 `McpAppSandboxView` 并支持在预览窗格展开；
   - **协议单一事实源**：新增 `packages/protocol/teleport.mjs` 与 `packages/protocol/hooks-schema.mjs`，消除 CLI 与桌面端对 Teleport 锁/`seq` 与 Hooks Schema 的双份重复实现。
3. **Milestone 9（v1.2）常驻运行时与结构化协议（对应缺口 G5、G6）**：
   - **桌面端接入 Hub Daemon**：为 `agent-bridge.ts` 增加托管模式（由 `src/hub-daemon.mjs` 持有会话进程），支持 Electron 关窗默认 `detach` 及断线后按单调游标增量重连（`reattach`）；
   - **结构化审批事件**：在 `#protocol` 定义结构化 `approval.request` / `sandbox.escalation` 事件，逐步替换 `pi-rpc-adapter.ts` 的 `parseApprovalMeta` 字符串标题解析，并在托盘与侧栏提供后台运行态与离窗审批视图。
4. **Milestone 10（v1.3）桌面层第三轮减负与真实 UI 回归（对应缺口 G8、G9）**：
   - **拆分超大模块与渲染层分包**：按领域拆分 `desktop-settings.ts`、`ComposerBox.tsx` 与 `desktop-runtime.ts`（建议单文件上限 800 行并加入 CI 非阻断统计告警）；推进 Shiki、设置中心、预览与 MCP Apps 按需 `import()` 分包（目标主包 gzip < 250 KB）；
   - **Electron 点击级端到端回归**：引入 Playwright for Electron 覆盖新建会话、审批决定、Worktree 退出向导、Teleport 接力、Hooks 保存生效与语音按钮降级提示等 6 条主路径。
5. **Milestone 11（v1.4）安全纵深第二阶段与供应链（对应缺口 G10）**：
   - **内核级网络白名单与 AST 策略评估**：研究 Linux 网络命名空间内及 Windows WFP 按 AppContainer SID 仅放通本地过滤代理端口的内核级白名单；评估以语法树解析补强/替代当前词法 Shell 策略并用 `eval:bench` 量化对比；
   - **SBOM、构建来源证明与安全复审**：发布流水线为 npm 与桌面安装包附带 SBOM 与 provenance，并在 v1.4 收官时同步复审更新 [SECURITY_AUDIT_REPORT.md](./SECURITY_AUDIT_REPORT.md)。

> 详细拆解、候选新功能池（子智能体可视化、远端托管、扩展市场、多模型评测面板）及显式非目标（不 fork Pi 内核、不牺牲 `minimal` / `--mode rpc` 启动速度、不虚标软约束）以 [Issue #79](https://github.com/6Riemann9/equaxis-agent/issues/79) 实时勾选状态为准。
