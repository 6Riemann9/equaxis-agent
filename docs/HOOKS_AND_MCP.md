# Equaxis Hooks 生命周期与 MCP 集成指南

**适用版本**：Equaxis `1.5.0` · Hooks Schema `v1` · MCP 协议 `2024-11-05`

> 关联文档：[POLICY.md](POLICY.md) · [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md) · [SANDBOX.md](SANDBOX.md)

Equaxis 提供确定性的 **五阶段生命周期 Hooks 引擎** 与零重型依赖的 **MCP（Model Context Protocol）Stdio 服务端/策略连接器控制面**，用于在工具执行前后注入定制脚本校验，并对外部 MCP 工具实施细粒度权限治理。

---

## 一、Hooks 生命周期引擎（`src/hooks-engine.mjs`）

配置 Schema 与单源校验器位于 [packages/protocol/hooks-schema.mjs](../packages/protocol/hooks-schema.mjs)，引擎执行实现位于 [src/hooks-engine.mjs](../src/hooks-engine.mjs)。

### 1. 五大生命周期事件

| 事件名 | 触发时机 | 常见用途 |
| --- | --- | --- |
| `SessionStart` | 会话启动、Hooks 引擎加载就绪后 | 环境预检、打印上下文提示或校验工作区锁状态 |
| `UserPromptSubmit` | 用户提交输入提示词进入模型推理前 | 关键字门禁、自动补充审计标签或规范化检查 |
| `PreToolUse` | 模型发起具体工具调用、实际落盘/执行前 | 拦截特定工具参数、自定义合规规则或拒绝危险命令 |
| `PostToolUse` | 工具执行完成后 | 触发快速增量 lint / 测试、记录外部变更通知 |
| `SessionShutdown` | 会话结束退出前 | 资源清理、归档摘要或触发收尾脚本 |

### 2. 配置文件路径与规则结构

Equaxis 会同时合并 **用户全局配置**（`~/.equaxis/hooks.json`，`scope: "global"`）与 **项目级配置**（`.equaxis/hooks.json`，向下兼容 `.pi/hooks.json`，`scope: "project"`）：

- 顶层白名单键（`HOOK_ALLOWED_ROOT_KEYS`）：`version`、`schemaVersion`（`1`）、`hooks`（最多 `MAX_HOOK_RULES = 200` 条规则）。
- 单条规则白名单键（`HOOK_ALLOWED_RULE_KEYS`）：
  `id`、`name`、`event`、`enabled`、`matcher`、`command`、`args`、`timeoutMs`、`onFailure`、`description`、`scope`。

```json
{
  "schemaVersion": 1,
  "hooks": [
    {
      "id": "pre-tool-lint-guard",
      "event": "PreToolUse",
      "enabled": true,
      "matcher": "write_*",
      "command": "node",
      "args": ["scripts/custom-guard.mjs"],
      "timeoutMs": 5000,
      "onFailure": "block",
      "description": "Block disallowed file writes before execution"
    }
  ]
}
```

### 3. `matcher`、失败策略与执行安全护栏

| 字段 / 机制 | 支持范围与默认值 | 说明 |
| --- | --- | --- |
| `matcher` | `"*"` / 精确工具名 / `"prefix*"` | 按事件上下文（如工具名称）匹配触发，默认全量匹配 `"*"` |
| `onFailure` | `"block"` / `"warn"` / `"ignore"` | 决定 Hook 返回非零退出码或超时时是否阻断主链路（`"block"` 仅在支持阻断的前置钩子中生效） |
| `timeoutMs` | `500` – `60000` ms（默认 `5000`） | 由引擎强行钳位至安全区间，防止脚本永久挂死会话 |
| 子进程环境净化 | 仅传入最小安全环境变量集 | 自动剥离宿主机高敏凭据（API Key / Token），防止第三方项目 `.equaxis/hooks.json` 窃取本地密钥 |
| 输出与审计日志 | 单次输出上限 `16 KiB`，日志保留 `200` 条 | 执行记录持久化至 `~/.equaxis/projects/<slug>-<hash>/runtime/hooks-log.jsonl`，记录 `ok` / `blocked` / `warn` / `error` / `timeout` 状态 |

---

## 二、MCP 协议实现与评测服务端

### 1. 纯 Node Stdio MCP 服务端（`src/mcp-server.mjs`）

[src/mcp-server.mjs](../src/mcp-server.mjs) 实现基于标准输入输出的 JSON-RPC 2.0 MCP 传输层（`PROTOCOL_VERSION = "2024-11-05"`）：

- 对外暴露 `createMcpServer` 与 `attachStdio`；
- 支持标准握手与发现方法：`initialize`、`ping`、`tools/list`、`tools/call`（以及 `notifications/initialized` / `notifications/cancelled` 通知处理）；
- 在完成 `initialize` 前拒绝工具枚举与调用（返回 JSON-RPC `-32002`）。

### 2. 内置评测 MCP 服务示例（`scripts/mcp-eval-server.mjs`）

仓库附带确定性评测助手 MCP Server，可直接通过 stdio 接入支持 MCP 的客户端：

```bash
npm run mcp:eval
```

该服务注册名为 `equaxis-eval-server`，暴露 `score_trace` 工具，对输出文本与期望关键词列表计算结构化匹配分值。

---

## 三、外部 MCP 连接器策略控制面（`connectorPolicies`）

所有外部连接器及 MCP 工具进入执行前均须经过 [src/policy/connector.mjs](../src/policy/connector.mjs) 的 `resolveConnectorToolPolicy` 策略裁决，防止外部服务器借工具命名模糊性绕过本地读写保护：

### 1. 多格式工具标识符归一化

策略引擎自动解析并归一化以下常见连接器工具命名形式，提取出 `server` 与 `tool`：

- `mcp__<server>__<tool>`
- `mcp_<server>_<tool>`
- `<server>:<tool>`
- `<server>/<tool>`

### 2. 四级优先级与三态裁决

在 `.equaxis/equaxis.json`（兼容旧版 `.pi/equaxis.json`）的策略配置中，按 **从高到低 4 级优先级** 命中第一条规则即裁决：

1. **`tool` 级精确规则**（精确命中 `<server>` + `<tool>`）
2. **`server` 级服务规则**（命中整台 MCP 服务 `<server>`）
3. **`wildcard` 通配符规则**（如服务器或工具前缀通配匹配）
4. **`category` 分类兜底规则**（按读/写/网络等工具分类）

每条规则支持三种裁决结果：
- **`allow`**：按低/中风险策略放行（仍受全局工作区守卫、成本熔断与提示注入拦截约束）；
- **`ask`**：强制升级为 `high` 风险并触发 HITL 人工审批确认（默认未显式归类的外部写/网络工具应保持审慎）；
- **`block`**：无条件拦截该外部工具调用，不允许通过审批弹窗放行。
