# Equaxis 30 秒快速上手指南

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0`

> 关联文档：[INSTALL.md](INSTALL.md) · [CLI_REFERENCE.md](CLI_REFERENCE.md) · [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md) · [DESKTOP_GUIDE.md](DESKTOP_GUIDE.md)

完成安装后（见 [INSTALL.md](INSTALL.md)），按本指南即可在 30 秒内完成环境体检、配置模型供应商并启动 CLI / TUI 2.0、Desktop 或 Hub Daemon。

---

## 1. 环境体检与引导初始化

在仓库目录或任意项目目录执行：

```bash
# 全局包方式
equaxis doctor
equaxis setup

# 或从源码仓运行
npm run doctor
npm run setup
```

`equaxis doctor` 会并行检查 Node 版本（`>= 22.19.0`）、对齐的 Pi `1.8.0` 依赖、扩展契约与四级信任审计（`extension-trust`）、沙箱可用性探针（Windows AppContainer / Linux `bwrap` / macOS Seatbelt / Docker）以及凭据解析状态；输出支持 `--json` 以便 CI 或排障复用。

---

## 2. 配置模型供应商与凭据（Provider & `auth.json`）

Equaxis 复用并扩展 Pi 的凭据发现机制，所有认证配置优先级顺序如下（详见 [PROVIDER.md](PROVIDER.md) 与 [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md)）：

1. 环境变量（如 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY` 等）或自定义 `EQUAXIS_AGENT_DIR` / `PI_CODING_AGENT_DIR`；
2. 用户级 `~/.equaxis/agent/auth.json`（自动兼容迁移历史 `~/.pi/agent/auth.json`）与 `~/.equaxis/config.json`；
3. 项目级 `.equaxis/equaxis.json`（向下兼容 `.pi/equaxis.json`）与模型槽位设置。

### 首次登录与切换模型

进入交互式会话后，使用以下内置斜杠命令：

- `/login`：配置或绑定 OAuth / API Key 凭据（写入本地受限权限凭据文件）；
- `/models` 或命令面板快捷键 `Ctrl+K`：在已配置的 5 组功能模型槽位（`main` / `dream` / `advisor` / `planner` / `worker`）或具体 Provider 模型之间切换；
- `equaxis model list`：在终端直接查看当前槽位路由与模型列表。

---

## 3. 启动 CLI / TUI 2.0 交互工作台

```bash
# 默认以 full Profile 启动（全量扩展配合专科工具按需懒加载）
equaxis

# 按需切换运行 Profile（raw / minimal / full）
equaxis --profile minimal
equaxis --profile full
EQUAXIS_PROFILE=raw equaxis
```

### TUI 2.0 常用命令与快捷键

| 操作 / 命令 | 作用说明 |
| --- | --- |
| `Ctrl+K` | 打开命令面板（快速跳转模型、工作区文件、主题与面板操作） |
| `/mode` 或 `/equaxis-mode` | 在 `default` / `acceptEdits` / `plan` / `auto` / `dontAsk` / `bypass` 六档权限模式间热切换 |
| `/approval-rules` | 查看或管理当前会话已放行的审批规则指纹 |
| `/tasks` | 打开统一任务图面板，查看 `blockedBy` 依赖、进度与负责人 |
| `/sandbox` | 实时查看当前沙箱 tier 与平台内核隔离探针状态 |
| `/export` | 将当前会话脱敏导出为 HTML / Markdown / JSON |
| `/settings` | 打开 `.equaxis/equaxis.json` 可视化设置面板 |

> 注意：`! <命令>` 与 `!! <命令>` 是操作者在交互终端亲自执行的本地 Shell 指令，不经过智能体策略审批链（详见 [POLICY.md](POLICY.md)）。

---

## 4. 启动 Equaxis Desktop 与 Hub Daemon

- **桌面端**：运行 `npm run desktop`（源码仓）或打开安装后的 **Equaxis Desktop** 应用。支持 **Chat / Cowork / Code** 三模式视图、多窗口并排协作、`equaxis://` 深链接唤起与内嵌多模型评测对比，详情见 [DESKTOP_GUIDE.md](DESKTOP_GUIDE.md)。
- **后台守护进程（Hub Daemon）**：若需要在关窗或 CLI 断开后继续保持运行态与待处理任务，可使用：
  ```bash
  equaxis hub start
  equaxis hub status --json
  ```
  完整控制面路由与容器自托管见 [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md)。

---

## 5. 下一步阅读建议

- 需要修改工作区权限、预算熔断或保护路径 -> [POLICY.md](POLICY.md) & [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md)
- 需要调度 Multi-Agent 并行开发或 DAG 任务树 -> [SWARM_AND_TODOS.md](SWARM_AND_TODOS.md)
- 需要接入 Hooks 脚本或 MCP 服务器 -> [HOOKS_AND_MCP.md](HOOKS_AND_MCP.md)
- 需要编写、打包并发布自定义扩展 -> [EXTENSION_DEV_GUIDE.md](EXTENSION_DEV_GUIDE.md)
