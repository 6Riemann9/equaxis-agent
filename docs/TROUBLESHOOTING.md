# Equaxis 故障排查与运行诊断指南

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0`

> 关联文档：[INSTALL.md](INSTALL.md) · [POLICY.md](POLICY.md) · [SANDBOX.md](SANDBOX.md) · [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md)

遇到 CLI 报错、模型认证失败、Windows 沙箱降级、Hub 端口冲突或审批阻塞时，建议按以下分层流程快速定位与采集诊断信息。

---

## 待发送消息没有继续

| 状态 | 建议操作 |
| --- | --- |
| `restored` 已恢复 | 重启不会自动发送。先核对上次回复，再决定继续、编辑或移除消息。 |
| `interrupted` 连接中断 | 重新连接，检查会话记录和实际文件，确认上一条是否已经执行。 |
| `moved` 工作目录已变化 | 核对队列上方的路径。确认后点击“绑定到当前目录”，再手动继续。若任务已经过期，可选“丢弃全部”。 |
| `denied` 审批被拒绝 | 查看拒绝原因和待发消息的前置条件。恢复队列不会追认已经拒绝的操作。 |
| 暂存失败 | 复制未发出的消息，关闭其他编辑该会话的窗口，重新加载核对。未能确认从磁盘移除消息时，发送会暂停。 |

若配置无法解析，按报错日志中的完整路径检查 `~/.equaxis/config.json`、项目 `.equaxis/equaxis.json`、`~/.equaxis/agent/models.json`、`~/.equaxis/agent/auth.json`、`~/.equaxis/agent/settings.json`、`~/.equaxis/desktop-settings.json` 或 `~/.equaxis/desktop-projects.json`（更新桌面设置时若检测到损坏的 `desktop-settings.json`，会先将其同目录备份为 `desktop-settings.json.corrupt-<timestamp>` 避免丢失）。队列文件为 `~/.equaxis/desktop-pending-queues.json`。请先退出所有窗口，保留原件，再用本地 JSON 编辑器定位语法问题。队列文件损坏时可将其改名移出原位置，重启后手动核对需要补发的文字。诊断反馈只提供文件名和错误位置，避免上传会话正文、配置或密钥。

## 一、第一步：生成自检与脱敏诊断包

1. **终端实时诊断**：
   ```bash
   equaxis doctor
   equaxis doctor --json
   equaxis status --json
   ```
   检查 Node 版本（需 `>= 22.19.0`）、Pi 三件套锁对齐状态、`extension-trust` 扩展信任级别、各平台沙箱探针与默认模型槽位可用性。

2. **导出脱敏诊断归档（CLI 与 Desktop）**：
   - **CLI**：运行 `equaxis diagnostics --json > diag.json` 导出脱敏健康报告与状态摘要。
   - **Desktop**：触发诊断包导出（`diagnosticsExportBundle`），生成一个包含环境状态、窗口状态、Hub 状态与日志摘要的纯 Node PKZIP（`.zip`）包。所有敏感键名（匹配 `SENSITIVE_KEY_RE`）与凭据文本（`redactSecretText`）均会自动掩码脱敏，可放心附带到 Issue 中。

---

## 二、常见故障与排查方案

### 1. 模型凭据找不到或提示未认证

- **现象**：切换模型报错或 `equaxis doctor` 显示 Provider 未就绪。
- **排查点**：
  1. 运行 `equaxis model list` 查看 `main` 与各功能槽位当前解析到的模型及凭据来源；
  2. 核对凭据查找顺序：环境变量（`OPENAI_API_KEY` 等）-> 项目级 `.equaxis/auth.json`（兼容 `.pi/auth.json`）-> `$EQUAXIS_AGENT_DIR/auth.json`（优先于 `$PI_CODING_AGENT_DIR/auth.json`，默认 `~/.equaxis/agent/auth.json`；未设置自定义目录时兼容 `~/.pi/agent/auth.json`）-> `~/.equaxis/magpie.json`（或 `$EQUAXIS_MAGPIE_CONFIG`）；
  3. 若在 **Equaxis Desktop** 保存过密钥，检查 `auth.json` 中是否写入了 `storage: "equaxis-safe-storage"` 与 `${EQUAXIS_VAULT_KEY_<PROVIDER>}` 占位符——桌面主进程会在内存中将其展开注入子进程；直接在纯外部终端运行 CLI 时请确保通过 `/login` 或环境变量提供明文可用凭据；
  4. 确认自定义网关声明已正确放置在 `~/.equaxis/agent/models.json` 或 `.equaxis/models.json`（见 [PROVIDER.md](PROVIDER.md)）。

### 2. Windows 平台特有问题（PowerShell / AppContainer / Spawn / Junction）

- **PowerShell 5.1 命令串联报错**：Windows 默认 PowerShell 5.1 不支持 `&&` / `||` 连接符；应使用 `;` 分隔命令并检查 `$LASTEXITCODE`。Equaxis 内置 `adaptCommandForWindowsPowerShell` 会在受管执行时辅助处理编码与壳适配，但手写脚本或 Hook 仍需遵循 PowerShell 5.1 语法。
- **AppContainer 与 WFP 探针显示 `networkEnforcedByKernel: false`**：
  - 当 `network === "none"` 时，Windows AppContainer 走零能力无网内核隔离（`networkIsolationMode: "kernel-none"`, `networkEnforcedByKernel: true`）；
  - 当选择 `allowlist` 或 `loopback` 时，当前 `equaxis-native` 保持 `wfp_rules_active = false`，自动切换为 `proxy-env` 代理过滤并**诚实标注** `networkEnforcedByKernel: false`，属于正常按设计降级而非损坏。若需绝对内核断网请使用 `none` 或 Linux `bwrap` UDS 网桥。
- **子进程触发 `EINVAL` 或弹窗闪烁**：在自定义代码或扩展中派生子进程务必使用 `#sandbox/spawn-managed`，避免直接对 `.cmd` / `.bat` 裸调用 `execFile` 或遗漏 `windowsHide: true`。
- **路径越狱拦截或工作树链接异常**：切勿手工复制或删除工作区内的 `node_modules` / `target` NTFS Junction；若触发 `PathGuard` 越界拒绝，请用 `equaxis doctor` 检查项目真实根路径（`realpath` 解析结果）。

### 3. Hub Daemon 启动失败、端口占用或 `400` / `401` 拒绝

- **端口冲突**：默认管理端口为 `30143`（桌面端桥接为 `30142`）。若显式传入 `--port` 与现有进程冲突会直接报错；不传固定非零端口时 `30143` 被占用会自动回落临时回环端口并记录到 `~/.equaxis/hub/hub.state.json`。
- **僵死锁 `hub.lock`**：上次进程异常崩掉时，`hub-daemon` 会在下次 `start` 时检测旧 PID 存活并安全回收过期锁；若确认已无残留进程仍提示异常，可执行 `equaxis hub stop --json` 后检查 `~/.equaxis/hub/hub.pid`。
- **`400` / `401` 鉴权报错**：
  - 控制面必须监听回环 `127.0.0.1` 并通过 `X-Equaxis-Token` 请求头传递 `~/.equaxis/hub/hub.token` 内容；
  - 严禁通过 `?token=...` Query 参数传参（服务端会主动返回 `400` 拒绝）；
  - 跨站或非 `127.0.0.1` / `localhost` / `[::1]` 的 `Host` 头会被 DNS Rebinding 防护拦截。

### 4. `StaleEditGuard`、循环刹车与费用熔断阻断执行

- **`StaleEditGuard` 拒绝写入**：智能体读取文件后，底层文件被你或外部 IDE/格式化工具修改过。让智能体重新 `read` 该文件获取最新快照后再试，不会造成静默覆盖丢代码。
- **`costBrake` 会话预算触发熔断**：单次会话达到 `.equaxis/equaxis.json`（或兼容旧配置 `.pi/equaxis.json`）中的 `reliability.costBrake.maxSessionCostUsd`（默认 `2.0` USD，仓库基线 `20` USD）。可开启新会话继续，或在明确确认成本后调整项目配置预算上限。
- **命中 `loop-guard` / `limits` 限制**：触发单回合 30 次工具调用、3 次高风险上限或连续 3 次同指纹重复调用拦截。建议拆小任务、查看 `~/.equaxis/projects/<project>/runtime` 轨迹或使用 `todo_write` 理清阻塞步骤。

### 5. `extension-trust` 审计告警与扩展降级

- 运行 `equaxis doctor --json` 查看未纳入契约或未签名的第三方扩展提示；
- 通过 `equaxis ext validate <target>` 检查是否存在与内置命令/快捷键冲突或超出 `800` 行上限问题。
