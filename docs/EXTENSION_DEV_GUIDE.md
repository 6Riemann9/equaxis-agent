# Equaxis 扩展开发与打包指南

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0` · 工具链实现：[src/cli-ext.mjs](../src/cli-ext.mjs)

> 关联文档：[EXTENSION_COMPATIBILITY.md](EXTENSION_COMPATIBILITY.md) · [EXTENSION_PACKAGING.md](EXTENSION_PACKAGING.md) · [CLI_REFERENCE.md](CLI_REFERENCE.md)

Equaxis 提供零额外脚手架依赖的 **`equaxis ext`** 开发者工具链，帮助开发者快速创建与上游 Pi `1.8.0` 双向兼容的扩展模块，并在发布前通过静态 AST 权限审计、命令防冲突与行数阈值门禁。

---

## 一、核心开发命令工作流

### 1. 初始化脚手架（`equaxis ext init`）

```bash
equaxis ext init my-tool --dir ./extensions
```

命令会在目标目录生成三件套骨架文件：
- `<name>.ts`：遵循 Pi Extension API 的扩展源码入口；
- `<name>.contract.json`：声明 `id`、`entry`、`failureMode`、`compatiblePi`（例如 `>=1.3.0 <2.0.0`）与权限/能力摘要的契约元数据；
- `<name>.test.mjs`：基于 `node:test` 的单元测试起步模板。

如需覆盖既有同名目录骨架，可追加 `--force`（或通过 `--json` 获取结构化结果）。

### 2. 静态校验与安全审计（`equaxis ext validate`）

```bash
equaxis ext validate ./extensions/my-tool --json
```

`equaxis ext validate` 会执行以下 Fail-Closed 门禁检查（可在有宿主仓库时附加 `--host-root <dir>`，或指定目标内核 `--pi-version <ver>`）：

1. **契约清单结构校验**：核对必需字段、`id` 规范、安全相对路径及 `compatiblePi` 区间语法；
2. **源码体积门禁（`<= 800` 行）**：单个第三方扩展入口源码不得超过 **800** 行，鼓励按单一职责拆分，拒绝臃肿单文件；
3. **AST 权限静态审计**：使用 Acorn 解析扩展代码 AST，扫描并记录对敏感能力的引用特征，涵盖四类权限维度：
   - **`fs`**（`node:fs`、`fs/promises` 等文件系统访问）
   - **`network`**（`fetch`、`node:http`、`https`、`net`、`WebSocket` 等外联）
   - **`shell`**（`child_process`、`exec`/`spawn` 派生）
   - **`hooks`**（动态修改钩子或运行时注入事件）
4. **命令与快捷键防冲突门禁**：调用防碰撞校验逻辑检查是否与 Pi 内置或宿主已注册斜杠命令 / 快捷键冲突（详见 [EXTENSION_COMPATIBILITY.md](EXTENSION_COMPATIBILITY.md)）；
5. **Pi 版本兼容性检查**：验证扩展声明的 `compatiblePi` 与当前目标 Pi 版本匹配。

### 3. 确定性打包归档（`equaxis ext pack`）

```bash
equaxis ext pack ./extensions/my-tool --out-dir ./dist --json
```

`equaxis ext pack` 在打包前**强制再次执行完整 `validate`**；任何校验失败直接阻止产出包体（Fail-Closed）。通过后输出确定性的 gzip 归档文件：

- 输出文件名：`<id>-<version>.equaxis-ext.json.gz`
- 内容保证：内含扩展清单、规范化源码负载与 **SHA-256 摘要**，重复构建产生一致指纹，便于审计与复核。

---

## 二、权限最小化与双向兼容开发准则

1. **工具统一受策略闭环治理**：扩展通过 Pi Extension API 注册的工具在 Equaxis 中会自动收敛至 [src/tool-contract.mjs](../src/tool-contract.mjs) 单通执行管道与 [POLICY.md](POLICY.md) 风险评级，严禁在扩展内绕过框架自行派生隐藏 Shell 子进程。
2. **明确声明能力与降级行为**：
   - 若扩展仅在特定运行服务就绪时增强体验（如读取 `config`、`diagnostics`、`trace`、`status`），请按 `degrade` 模式编写回退路径，使其既能运行在完整 Equaxis 环境，也可在标准 Pi `1.8.0` 宿主中优雅降级；
   - 第一方核心与封装扩展在入库时需同步登记到 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json) 并通过 `npm run check`（包含 `check-types`、`check-arch-deps`、`check-error-visibility` 与 `check-extension-commands`）。
3. **信任审计自检**：将扩展安装到工作区或用户扩展路径后，运行 `equaxis doctor --json` 检查 `extension-trust` 探针分类（`core-contracted` / `signed-third-party` / `unsigned-third-party` / `third-party-uncontracted`），详细机制见 [EXTENSION_COMPATIBILITY.md](EXTENSION_COMPATIBILITY.md)。
