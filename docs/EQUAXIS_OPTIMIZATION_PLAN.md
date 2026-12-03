# Equaxis 优化演进与架构状态（v0.6.0）

本文档记录 Equaxis v0.6.0 架构收敛后的实际基线、已完成的核心演进项以及后续迭代方向。

---

## 一、v0.6.0 当前现实基线

Equaxis 已从早期松耦合 `src/` 脚本 + Python `bridge/` + `pi-web/` 演进为统一四包微内核 + Electron Desktop + Rust 原生引擎架构：

- **四包微内核（`packages/*`）**：
  - `#protocol`（`packages/protocol/*`）：零内部依赖契约层，集中维护 `SandboxSpec` / `EscalationRequest`、`MemoryPort`、`EventEnvelope` / `TelemetrySink`、`PERMISSION_MODES` / `RISK` / `evaluateDesktopPermissionMode`、凭据识别脱敏 `secrets.mjs` 与路径边界 `path-safety.mjs`。
  - `#sandbox`（`packages/sandbox/*`）：5 层隔离执行器（`host` / `worktree` / `os-sandbox` / `container` / `ssh`）、本地过滤代理 `network-proxy.mjs`、原生加速器探测与进程树清理 `process-tree.mjs`。
  - `#memory`（`packages/memory/*`）：纯 Node.js 四层文件系统记忆栈（`MEMORY.md`、`notes/*.md`、`wiki/*.md`、`transcripts/*.jsonl`、`.dream.lock`），零 Python / ONNX / 向量数据库依赖，提供双语词法/BM25 检索与三门禁四阶段 Dreaming。
  - `#observability`（`packages/observability/*`）：`TelemetryHub` 事件总线、轮转 JSONL 存储、只读遥测视图 `openProjectTelemetryReadOnly`、脱敏统计 `redactWithStats`、OTLP HTTP 导出与 `createDoctorRegistry` / `createDiagnosticBundle`。
- **Equaxis Desktop 与 Rust 原生核心**：
  - `desktop/`（Electron 35 + Vite 6 + React 19 + Zustand）与 `crates/equaxis-native/`（`fs_engine.rs`、`git_engine.rs`、`pty_engine.rs`、`path_guard.rs`、`windows_sandbox.rs`）已全面取代已下线的 `pi-web/`。
- **扩展与运行时收敛**：
  - `.pi/equaxis.json` 默认 `runtime.profile` 收敛为 `"standard"`，并支持 `equaxis --profile <raw|minimal|standard|full>` 及 `EQUAXIS_PROFILE` 动态切换。
  - 已物理移除历史遗留的 `pi-web/`、`bridge/`、`vendor/agent-memory/`、`harbor_eval/`、`scripts/setup-python.mjs` 及过时的 `docs/EVALUATION_ARCHITECTURE.md`。

---

## 二、已完成的架构收敛与工程化加固

1. ✅ **跨端安全与契约单源化（Single Source of Truth）**：
   - 将密钥脱敏规则、路径安全校验（含悬空 symlink / junction、NTFS ADS、Windows 保留设备名、尾部点空格）、桌面权限模式裁决及 Windows 沙箱模式归一化统一收口至 `#protocol`，消除了 `src/`、`packages/` 与 `desktop/` 间的规则漂移。
2. ✅ **全仓架构依赖与类型门禁（`npm run check`）**：
   - `scripts/check-arch-deps.mjs` 从仅检查 `packages/` 扩展至扫描 `src/`、`.pi/extensions/`（排除 `vendor/`）与 `desktop/src/`，拦截未声明 `#*` 子路径导入、外围相对路径越界导入内核包、以及未在 `DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST` 备案的 `importRepoModule(...)` 跨仓调用。
   - `scripts/check-types.mjs` 同时覆核 `tsconfig.extensions.json` 与 `tsconfig.json`。
3. ✅ **Prompt KV Prefix Cache 保护与惰性扩展生命周期**：
   - `.pi/extensions/memory.ts`、`.pi/extensions/skills.ts`、`.pi/extensions/intent-gate.ts` 与 `.pi/extensions/prefix-stability.ts` 在 `contracts.json` 按确定性顺序编排，动态上下文通过非 `systemPrompt` 消息槽位注入以维持多轮 KV 前缀稳定；重型扩展（`web-crawler`、`tool-catalog`、`tool-scheduler`、`protocol-tools`）保持 `createLazyService` 惰性激活。
4. ✅ **配置、Schema、迁移与初始化对齐**：
   - `src/config/{defaults,merge,validate}.mjs`、`.pi/equaxis.schema.json`、`src/config-sections.mjs`、`src/config-migration.mjs` 已完成去 Python 化字段清洗（自动识别并移除已废弃的 `pythonCommand`/`defaultWing`/`defaultRoom`/`requestTimeoutMs` 及 `memory.backend="native"` 迁移），补齐 `desktop.home`、嵌套字段校验及安全自定义 `memory.rootDir` 路径支持。
5. ✅ **零外部依赖离线评测基线（`npm run eval:bench`）**：
   - 以纯 Node 确定性离线基准 `scripts/eval-benchmark.mjs` 替代已删除的 `harbor_eval`，覆盖策略/命令白名单、沙箱/路径安全、纯文件记忆栈、Prefix 稳定性与只读可观测指标。

---

## 三、后续演进方向

1. **沙箱网络隔离增强**：在已有的 Linux `bwrap --unshare-net`、macOS Seatbelt `(deny network*)` 与 OCI 容器 `--network=none` 内核断网基础上，研究 Windows 平台下结合 Windows Filtering Platform (WFP) 或 AppContainer 网络能力的内核级出网阻断，缩小与 POSIX 内核隔离的差距。
2. **原生 Fetch 连接层 DNS Pinning**：将 `packages/sandbox/network-proxy.mjs` 的按 IP 直连固定策略进一步下沉至 `src/web-crawler.mjs` 底层请求分派器，进一步收敛 DNS Rebinding 极小窗口。
3. **Desktop 打包签名与增量分发**：完善 Electron 安装包与 `equaxis-native` 原生二进制在不同桌面架构（Windows x64 / arm64、macOS universal、Linux AppImage）的自动化发布流水线与更新校验。
4. **CI 门禁与基线覆盖率持续强化**：将 `npm run eval:bench` 离线基准与桌面端 E2E 审批/调度回归稳定纳入跨平台自动化门禁，确保后续重构零回归。
