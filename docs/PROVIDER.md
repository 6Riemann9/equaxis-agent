# Equaxis 模型 Provider 与功能槽位配置

Equaxis 复用 Pi（`@earendil-works/pi-ai` / `pi-coding-agent` `1.8.0`）的 Provider 系统，模型来源有三类：

1. **Pi 内置 Provider**（自带模型目录与价格）：`deepseek`、`openai`、`anthropic`、`google` 等。只要凭据可用，模型列表自动出现。
2. **Extension 注册 Provider**：`.pi/extensions/provider.ts` 通过 `pi.registerProvider()` 注册（如 `openai-inprior`）。
3. **`models.json` 自定义 Provider**：优先在 `$EQUAXIS_AGENT_DIR/models.json` / `~/.equaxis/agent/models.json`（兼容 `$PI_CODING_AGENT_DIR/models.json` 及自动迁入的历史 `~/.pi/agent/models.json`）的 `providers` 里声明（也支持项目级 `.equaxis/models.json` / `.pi/models.json` 覆盖，代理、网关等）。

---

## 一、五组功能模型槽位（`equaxis model`）

所有消耗 LLM 的 Equaxis 能力均通过统一模型槽位管理（`src/model-slots.mjs`），在 CLI（`equaxis model`）、TUI 2.0 模型中心（`src/tui/models-center.mjs`）与 Equaxis Desktop 设置面板间保持一致，并在写入前对照本地目录校验：

```bash
equaxis model list                                  # 查看主模型 + 全部槽位与解析状态
equaxis model main deepseek deepseek-v4-flash       # 设置默认主会话模型
equaxis model set dream deepseek deepseek-v4-flash  # 设置 Memory Dreaming 槽位
equaxis model set advisor deepseek deepseek-v4-pro  # 设置 Advisor 槽位
equaxis model set planner anthropic claude-sonnet-4-5 # 设置 Plan Mode 只读规划槽位
equaxis model set worker openai gpt-4.1             # 设置 Swarm Worker 默认执行槽位
equaxis model unset dream                           # 清除槽位 → 自动跟随会话/主模型
```

| 槽位 | 配置位置 | 回落策略 |
|---|---|---|
| `main` | 默认写入用户级 `~/.equaxis/agent/settings.json`（优先 `$EQUAXIS_AGENT_DIR` / `$PI_CODING_AGENT_DIR`）；项目 `<cwd>/.equaxis/settings.json`（兼容 `.pi/settings.json`）可显式覆盖 `defaultProvider/defaultModel` | 无（它就是兜底回落目标） |
| `dream` | `.equaxis/equaxis.json` `memory.dream.provider/model` | 未配置或凭据不可用时自动回落会话/主模型 |
| `advisor` | `.equaxis/equaxis.json` `advisor.provider/model` | 同上 |
| `planner` | `.equaxis/equaxis.json` `plan.planner.provider/model` | 同上 |
| `worker` | `.equaxis/equaxis.json` `swarm.worker.provider/model` | 同上 |

校验目录 = 内置 provider 目录叠加 `~/.equaxis/agent/models.json`（或 `$EQUAXIS_AGENT_DIR/models.json`）+ `models-store.json`。未知 provider / 已知 provider 下不存在的模型会被拒绝并列出可用项；内置目录不可解析时降级为仅用户目录（未知 provider 标记 `unverified` 而非拒绝）。

**自动回落**：`dream`（`/memory-dream` 或 shutdown 触发）、`advisor`、`planner`、`worker` 运行时若配置的模型在注册表找不到或凭据不可用，不会报错中断，而是回落到当前会话或 `main` 模型（如 Dreaming 写入 `memory_dream_model_fallback` trace）。

---

## 二、凭据优先级、Desktop SafeStorage 加密库与环境变量

CLI（`/login`、`scripts/equaxis.mjs`、`src/cli-subcommands.mjs`）与 Equaxis Desktop 共享同一用户级代理目录语义：优先尊重环境变量 `EQUAXIS_AGENT_DIR` / `PI_CODING_AGENT_DIR`，未设定时默认 `~/.equaxis/agent`（首次运行自动从历史 `~/.pi/agent` 非破坏性镜像迁移）。

- **用户级 `auth.json`（CLI 与 Desktop 共享凭据）**：`~/.equaxis/agent/auth.json`（或 `$EQUAXIS_AGENT_DIR/auth.json`）为默认首选凭据来源，`/login` OAuth 登录态与 Desktop Models 面板保存的 API Key 均写入此处。
- **Desktop `safeStorage` 密文凭据库（`desktop/src/main/credential-vault.ts`）**：Equaxis Desktop 保存 API Key 时优先调用 Electron `safeStorage`（Windows DPAPI / macOS Keychain / Linux libsecret）将密文存入 `auth.json`（标记 `storage: "equaxis-safe-storage"`），并在 `key` 字段存放 `${EQUAXIS_VAULT_KEY_<PROVIDER>}` 环境变量占位符；启动子进程时仅在内存中按环境变量展开供运行时读取，确保磁盘零明文。
- **项目级覆盖 `.equaxis/auth.json`（兼容 `.pi/auth.json`）**：可在特定工作区 `<cwd>/.equaxis/auth.json` 覆盖或补充该项目的 Provider 凭据（激活外部 Git 仓库时会自动加入 `.git/info/exclude` 局部隔离，严禁提交）。
- **环境变量 / `models.json`**：支持 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`OPENROUTER_API_KEY` 等主流 Provider 环境变量（见 `src/cli-subcommands.mjs` `PROVIDER_ENV_VARS`）及 `models.json` 内联配置。

标准 `auth.json` 示例（写入 `~/.equaxis/agent/auth.json` 或项目 `.equaxis/auth.json`）：

```json
{
  "deepseek": {
    "type": "api_key",
    "key": "sk-..."
  }
}
```

严禁将 `.equaxis/auth.json` / `.pi/auth.json` 提交到版本库。

常用内置 DeepSeek 模型（Pi 自带目录）：

| Provider | Model | Context | Max Out | Thinking |
|---|---|---|---|---|
| `deepseek` | `deepseek-v4-flash` | 1M | 384K | yes |
| `deepseek` | `deepseek-v4-pro` | 1M | 384K | yes |

验证注册（不发起推理）：

```bash
npm run equaxis -- --approve --offline --list-models deepseek
```

---

## 三、启用、白名单与模型切换

`main` 槽位解析遵循「项目 `<cwd>/.equaxis/settings.json`（兼容 `.pi/settings.json`）显式覆盖优先，用户级 `~/.equaxis/agent/settings.json`（优先 `$EQUAXIS_AGENT_DIR` / `$PI_CODING_AGENT_DIR`）兜底」，且不回退读取包运行时目录 `settings.json`（打包/仓库 `.pi/settings.json` 严禁包含 `defaultProvider`/`defaultModel`）：

- `equaxis model main <provider> <model>` 默认写入用户级 `~/.equaxis/agent/settings.json`（优先 `$EQUAXIS_AGENT_DIR` / `$PI_CODING_AGENT_DIR`），避免污染项目仓库；
- `defaultProvider` / `defaultModel`：CLI、TUI 2.0 与 Equaxis Desktop 读取这两个字段作为主默认模型（未配置时不硬编码模型）；
- `defaultThinkingLevel`：默认思考档位（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）；
- `enabledModels`：模型名单白名单。**不在名单里的模型不会出现在模型列表/切换中**。新增自定义 Provider 时若启用了白名单，需把目标模型加入其中。

切换到 DeepSeek 示例：

```json
{
  "defaultProvider": "deepseek",
  "defaultModel": "deepseek-v4-flash",
  "defaultThinkingLevel": "high",
  "enabledModels": [
    "deepseek/deepseek-v4-flash",
    "deepseek/deepseek-v4-pro"
  ]
}
```

单次运行也可用 CLI 参数覆盖：`npm run equaxis -- --provider deepseek --model deepseek-v4-flash --thinking high`。

---

## 四、自定义 Provider（`models.json`）与连通性探测

在 `~/.equaxis/agent/models.json`（或 `$EQUAXIS_AGENT_DIR/models.json`）声明自定义 OpenAI/Anthropic 兼容网关；也可通过 TUI 2.0 模型中心（`ModelsCenter`）或 Desktop Settings → Models 界面图形化新增并执行连通性探测（`probeProviderConnection` / `testModelProviderConnection`）：

```json
{
  "providers": {
    "my-gateway": {
      "api": "openai-completions",
      "baseUrl": "https://gateway.example.com/v1",
      "models": [{ "id": "model-a" }, { "id": "model-b" }]
    }
  }
}
```

注意：不要把 API Key 直接写进会被提交的文件。优先写入用户级 `~/.equaxis/agent/auth.json`（或 Desktop SafeStorage Vault）或通过环境变量注入；`models.json` 只放无凭据的协议与模型声明。

---

## 五、`openai-inprior`（Extension 注册示例）

可提交的 Provider 扩展模板位于 `.pi/extensions/provider.ts`，通过 `pi.registerProvider("openai-inprior", ...)` 声明（当前内置 `gpt-5.5` 与 `gpt-5.6-sol`），凭据不保存在扩展源码中。

### 凭据读取顺序

1. 当前进程的 `OPENAI_API_KEY` 环境变量；
2. `.equaxis/credentials/openai.key` 本地纯文本密钥文件。

`scripts/read-provider-key.mjs` 只把凭据写到标准输出供 Pi 的 Provider resolver 捕获，不写入 Harness Trace。`.equaxis/` 已在 `.gitignore` 中。设置本地文件时，只保存 Key 本身，不要加入 JSON、引号或变量名。

### 参数映射

| 输入配置 | Pi / Equaxis 配置 |
|---|---|
| `model_provider = "OpenAI"` | Provider ID `openai-inprior` |
| `model = "gpt-5.5"` / `"gpt-5.6-sol"` | `defaultModel: "gpt-5.5"`（或 `"gpt-5.6-sol"`） |
| `model_reasoning_effort = "xhigh"` | `defaultThinkingLevel: "xhigh"`（`gpt-5.6-sol` 亦支持 `"max"`） |
| `wire_api = "responses"` | `api: "openai-responses"` |
| `disable_response_storage = true` | OpenAI Responses 请求发送 `store: false`（`compat.supportsStore: false`） |
| `model_context_window` | `gpt-5.5` 为 `1_000_000`；`gpt-5.6-sol` 为 `272_000` |
| `maxTokens` | `gpt-5.5` 为 `100_000`；`gpt-5.6-sol` 为 `128_000` |

### 离线注册验证

```bash
npm run equaxis -- --approve --offline --list-models gpt-5.5
```

预期显示 `openai-inprior / gpt-5.5 / 1M / 100K / thinking yes`（以及 `gpt-5.6-sol / 272K / 128K`）。
