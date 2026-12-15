# Equaxis Agent 开发指引

本仓库是 `equaxis-agent`（覆盖微内核 `packages/*`、运行时 `src/`、Pi 扩展 `.pi/extensions/`、Electron 桌面端 `desktop/`、Rust 原生底座 `crates/equaxis-native/`、PA 中继 `relay/` 与 Flutter 移动端 `mobile/`）。

## 动手前必读（按改动域加载权威规范）

在设计方案、写代码或修改配置前，先读取对应规范文件，确保命名、架构边界、防回归不变量与视觉令牌全仓统一：

1. **[GLOSSARY.md](GLOSSARY.md)** — **任何任务先读**。统一领域术语与模块边界（`Swarm` / `Subagent Engine` / `Companion`、`Hub Daemon` / `Desktop Bridge` / `PA Relay` / `Equaxis Native`、3 档 Profile、7 档 Permission Mode、5 层 Isolation Tier、`~/.equaxis/` 存储路径、控制面 `events.jsonl` vs 数据面 `sessions/*.jsonl`）。新增标识符、配置键、RPC、文档时沿用粗体主词，避开 `_Avoid_` 旧称。
2. **[docs/engineering/DEV_PITFALLS.md](docs/engineering/DEV_PITFALLS.md)** — **改动核心运行时、沙箱、权限、会话状态机、多代理、记忆/KV Cache、Magpie、PA/WebRTC、可观测性或 Rust 代码前必读**。开篇 19 条防打架红线与按域归档的历史根因不可破坏，第 11 节列出当前已知未决缺口与刻意保留的边界。
3. **[docs/engineering/CHANGE_PLAYBOOK.md](docs/engineering/CHANGE_PLAYBOOK.md)** — **新增配置项、Pi 扩展、内置工具、Desktop RPC、会话级缓存、设置 Tab、`<equaxis_*>` 标签或升级 Pi / 发版前必读**。按清单逐项接线，防止漏改信任白名单、策略表或 LRU 清理。
4. **[docs/engineering/DESIGN_SYSTEM.md](docs/engineering/DESIGN_SYSTEM.md)** — **改动任何前端 UI、CSS、主题、图标、弹窗、PA Web、Flutter Mobile 或 TUI 主题前必读**。锁定三套品牌主题令牌（`obsidian` / `celadon` / `atelier`）、双圆角（控件 `6px` / 卡片 `10px`）、离线三字体栈、Z-Index 叠层契约、`EquaxisSelect` 与 `SettingsPrimitives` 原语。
5. **[docs/engineering/RUNTIME_STATE_AND_ENV.md](docs/engineering/RUNTIME_STATE_AND_ENV.md)** 与 **[docs/engineering/PROTOCOLS_MAP.md](docs/engineering/PROTOCOLS_MAP.md)** — **涉及 `~/.equaxis/` 持久化写盘、端口、环境变量、`<equaxis_*>` 控制标签或跨进程通信/超时预算时按需查阅**。
6. **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**、**`docs/adr/`** 与 **[docs/README.md](docs/README.md)** — **调整目录结构、跨包边界、查阅专题文档或质疑某个“反直觉”核心设计前查阅**（7 份精简 ADR 记录了不分叉 Pi、纯 Node 记忆、控制面/数据面分离、Windows WFP 诚实降级、渲染层 WebRTC、Shadow Git 与三档 Profile 的硬取舍）。

## 常驻工程纪律

- **微内核单向依赖**：外围代码通过 `#protocol` / `#sandbox` / `#memory` / `#observability` 子路径导入内核；`#protocol` 零内部依赖，`#sandbox` / `#memory` / `#observability` 互不横向导入。
- **受管派生与路径隔离**：子进程一律走 `#sandbox/spawn-managed`（兼容 Windows Node 24 与无全局 Node 打包态）；项目运行态写入 `~/.equaxis/projects/<slug>-<hash12>/`，保持外部工作区零瞬态污染。
- **单一事实源**：权限/风险枚举归 `#protocol/permission`，桌面 RPC 归 `desktop/src/shared/rpc/registry.ts`，模型槽位归 `src/model-slots.mjs`，前端下拉框统一用 `EquaxisSelect`。
- **错误可见性**：合法忽略的空 `catch` 必须写明 `// catch-ok: <具体原因>`；所有 UI 纯图标 `<button>` 必须带 `aria-label` 或 `aria-labelledby`。
- **拒绝空心 Mock，重运行态与边界测试**：测试优先覆盖真实运行态链路（真实 `contracts.json` 扩展加载序、真实子进程/文件锁/JSONL 落盘/IPC、真实平台路径与沙箱语义，仅隔离外部网络请求），并系统覆盖边界条件（超大/多模态载荷、并发竞态与乱序、中途 `abort`/`willRetry`/超时、进程异常退出、断连重连、异常配置与 Windows 路径/锁特性），严禁用自说自话的 mock 凑假绿。
- **文档随代码演进**：引入新核心概念、踩出新根因坑或调整 UI 令牌时，同步更新 `GLOSSARY.md`、`docs/engineering/DEV_PITFALLS.md` 或 `docs/engineering/DESIGN_SYSTEM.md`；改动 CLI 子命令或配置默认值后运行 `npm run docs:gen`。

## 交付验收标准

每次代码改动交付前，至少跑通以下检查并确认无新增回归：

1. 全仓静态门禁：`npm run check`（类型、架构边界、spawn 卫生、Pi 锁版本、错误可见性、文件行数、扩展命令、i18n 严格对称、a11y 图标按钮、文档漂移）。
2. 受影响域的定向回归测试（见 [docs/engineering/DEV_PITFALLS.md](docs/engineering/DEV_PITFALLS.md) 第 12 节命令表）。
