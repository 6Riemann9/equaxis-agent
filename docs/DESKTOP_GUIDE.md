# Equaxis Desktop 桌面工作台使用指南

**适用版本**：Equaxis `1.5.0` · Electron Desktop 工作台（`desktop/`）

> 关联文档：[INSTALL.md](INSTALL.md) · [QUICKSTART.md](QUICKSTART.md) · [SWARM_AND_TODOS.md](SWARM_AND_TODOS.md) · [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md)

Equaxis Desktop 是面向本地工作区、多会话并行与可审计人机协作（HITL）的 Electron 桌面客户端，内置 **SQLite FTS5 本地全文检索索引**（M14+）、**多窗口与深链接调度**（M17）、**诊断包与脱敏导出**、以及**多模型并行对比与安全基准面板**。

---

## 1. 三种核心工作区视图模式

桌面工作台支持按任务形态在顶部切换三类视图：

| 视图模式 | 定位与典型场景 | 核心界面能力 |
| --- | --- | --- |
| **Chat** | 轻量问答、代码评审、单文件分析与快速调研 | 流式对话卡片、Markdown/代码高亮、多图灯箱与内联查找 |
| **Cowork** | 跨角色长程任务协作、多代理审批协同与 Companion 同伴联动 | 集中式 HITL 审批卡片、Swarm 消息板追踪、计划与进度同步 |
| **Code** | 沉浸式软件工程与仓库改造 | 项目目录/文件树、Git Diff（文本 + 图片对比）、终端回放与多模型横向评测 |

---

## 2. M17 多窗口工作流与 `equaxis://` 深链接

### 2.1 多窗口协同（WindowManager）

由桌面主进程 [window-manager.ts](../desktop/src/main/window-manager.ts) 管理窗口生命周期与各自位置尺寸持久化：

- **从侧栏拆分会话窗口**：在左侧会话列表右键或点击“**在新窗口打开（Open in new window）**”，为指定会话打开紧凑独立副窗口，实现左屏看主开发流、右屏盯后台任务。
- **Swarm 独立窗口入口**：可直接在独立窗口内挂载 Swarm 协作板与关联工作树状态。
- **窗口列表管理**：主进程暴露 `windowList` RPC 与焦点路由，在重新唤起同一会话时优先聚焦既有窗口而非重复创建冗余窗口。

### 2.2 `equaxis://` 自定义协议深链接

桌面客户端注册并解析 `equaxis://` 协议（[deep-link.ts](../desktop/src/main/deep-link.ts)），支持从终端、浏览器或本地脚本直达指定上下文：

| 深链接格式 | 解析行为 |
| --- | --- |
| `equaxis://open?session=<id>&project=<path>&compact=1` | 打开或聚焦指定会话与工程目录；传入 `compact=1` 时以紧凑副窗口弹出 |
| `equaxis://project?path=<path>` | 在工作台中打开或切换至目标项目根目录 |
| `equaxis://teleport?session=<id>&code=<code>` | 从远端/CLI 交接码恢复对应会话上下文 |

---

## 3. 媒体查看、会话搜索与脱敏导出

1. **会话内实时搜索（`Ctrl+F` / `Cmd+F`）**：
   - 在聊天区按下 `Ctrl+F`（macOS 为 `Cmd+F`）呼出 `chat-find-bar`，直接联动虚拟滚动列表定位命中消息并高亮导航。
2. **图片灯箱与图片 Diff 滑块（`gitImageDiff`）**：
   - 点击消息或评审结果中的图片可打开全屏灯箱缩放审阅；
   - 在 Git 变更中查看 UI 截图或静态资源图片改动时，通过 `gitImageDiff` 滑块对比变更前后像素差异。
3. **跨会话本地全文检索（SQLite FTS5）**：
   - 会话历史自动建索引，支持按关键词毫秒级筛选历史对话并定位至消息锚点。
4. **脱敏多格式导出（`sessionsExport` & `/export`）**：
   - 支持导出 `html`、`md` 与 `json` 三种格式；导出管道在落盘前统一经过高置信凭据扫描脱敏，防止本地 API Key 或内部 Token 随分享报告泄露。

---

## 4. 一键诊断包导出与脱敏保证

当需要排查复杂运行异常或向维护者提交问题报告时，可在桌面端触发 `diagnosticsExportBundle`（实现见 [diagnostics-bundle.ts](../desktop/src/main/diagnostics-bundle.ts)）：

- **纯 Node.js PKZIP 打包**：零外部压缩 CLI 依赖，直接生成标准 `.zip` 诊断归档；
- **强制隐私脱敏**：对所有匹配 `SENSITIVE_KEY_RE` 的字段键名及 `redactSecretText` 命中模式执行自动脱敏掩码后才写入压缩包，涵盖环境自检快照、Hub 状态、窗口状态与脱敏日志摘要。

---

## 5. 多模型并发对比与离线基准评测面板

桌面端内置两个面向模型选型与运行面自检的工程化面板（[model-eval-service.ts](../desktop/src/main/model-eval-service.ts)）：

1. **多模型对比（`modelsCompare`）**：
   - 对同一组 Prompt 并发调度多个目标模型；
   - 自动采集 **TTFT（首 Token 延迟）**、**总耗时（`totalMs`）**、**输出 Token 数（`outputTokens`）** 与 **估算花费（`estimatedUsd`）**；
   - 基于结构化分词提供两两 **Jaccard 词/行重叠度对比** 与 `firstDiffSnippet` 差异摘要，方便在真实编码提示下权衡速度、质量与成本。
2. **安全与可靠性基准快照（`evalBenchSnapshot`）**：
   - 在工作台内直接呈现与 CLI `npm run eval:bench -- --json` 同源的 **8 个评测套件**结果（涵盖 `policy-allowlist`、`sandbox-path-safety`、`memory-stack`、`prefix-stability`、`observability-metrics`、`prompt-injection-detection`、`mcp-tool-policy-matrix` 与 `schedule-approval-safety`），快速确认本地隔离与策略门禁处于健康基线。

---

## 6. 增量自动更新与防降级校验

- 桌面客户端通过 [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md) 生成的 `latest*.yml` 与 `.blockmap` 实施差分增量更新；
- Windows 启用 `verifyUpdateCodeSignature: true` 校验发布主体证书；
- 更新引擎内置版本单调校验（防降级保护），不会静默安装低于当前已装版本的包体；离线或无网络环境中可随时通过手动核验 `SHA256SUMS.txt` 与 `gh attestation verify` 完成人工升级。
