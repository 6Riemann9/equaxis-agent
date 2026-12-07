# Equaxis 扩展兼容性矩阵与运行时契约规范

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0` · 契约清单 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json)（`schemaVersion: 1`，`manifestVersion: 1`）

> 关联文档：[EXTENSION_PACKAGING.md](EXTENSION_PACKAGING.md) · [EXTENSION_DEV_GUIDE.md](EXTENSION_DEV_GUIDE.md) · [UPGRADING.md](UPGRADING.md)

本文档定义 Equaxis 与上游 Pi 扩展生态之间的版本兼容区间、运行时能力契约验证、命令与快捷键防冲突门禁，以及第三方扩展的四级信任审计规则，对应核心实现为 [src/extension-compat.mjs](../src/extension-compat.mjs)、[src/runtime-doctor.mjs](../src/runtime-doctor.mjs) 与 [scripts/check-extension-commands.mjs](../scripts/check-extension-commands.mjs)。

---

## 1. Pi 内核与 SemVer 兼容矩阵

Equaxis 仓库根 [package.json](../package.json) 通过精确锁定的对齐三件套与上游 Pi 保持同步，同时在 [.pi/extensions/contracts.json](../.pi/extensions/contracts.json) 中通过联合区间（Union Range）声明向后兼容范围：

| 组件 / 清单 | 当前锁定 / 范围值 | 说明与来源 |
| --- | --- | --- |
| `@earendil-works/pi-coding-agent` | `1.8.0` | 核心运行时依赖（`dependencies`） |
| `@earendil-works/pi-ai` / `@earendil-works/pi-tui` | `1.8.0` | 同源对齐开发/渲染子包（`devDependencies`），由 `npm run check:pi`（`--strict-lockfile`）校验 |
| `contracts.json#piRange` | `>=0.83.0 <0.84.0 \|\| >=1.3.0 <2.0.0` | [src/extension-compat.mjs](../src/extension-compat.mjs) 使用 `satisfiesVersion` 与 `isValidVersionRange` 解析联合 SemVer 范围 |
| 第三方扩展默认兼容声明 | `compatiblePi`（例如 `>=1.3.0 <2.0.0`） | 由 `equaxis ext init` 生成并在 [src/cli-ext.mjs](../src/cli-ext.mjs) 中写入包清单 |

### 升级与兼容区间扩展

执行 `npm run bump:pi`（[scripts/bump-pi.mjs](../scripts/bump-pi.mjs)）对齐新版上游 Pi 时，脚本会先核验目标版本是否满足 `contracts.json#piRange` 与全部 `fatal` 扩展各自的 `piRange`：
- 若仍在允许区间内（如 `1.x` 小版本升级），仅升级锁文件与文档中的版本号断言；
- 若目标 Pi 版本跨越现有上限，需显式传递 `--allow-out-of-range`，由 `expandPiRangeForVersion` 安全扩展 SemVer 上界并重新验证全部扩展契约。

---

## 2. 扩展契约与运行期校验流程（`src/extension-compat.mjs`）

Equaxis 将全部 **35** 个内置及封装扩展登记于 `.pi/extensions/contracts.json`（详细列表与 Profile 分布见 [EXTENSION_PACKAGING.md](EXTENSION_PACKAGING.md)），并在启动与自检阶段依次执行以下校验：

1. **静态清单校验（`validateExtensionManifest`）**：
   - 核验 `schemaVersion`、`manifestVersion` 与有效 `piRange` 语法；
   - 核验每条扩展声明的 `id` 唯一、`entry` 为安全相对路径（禁止绝对路径与 `..` 越级）、`failureMode` 仅限 `"fatal"` 或 `"degrade"`、`contractVersion` 为正整数；
   - 校验 `services` 仅引用已声明的统一运行时服务（`"config"` / `"diagnostics"` / `"trace"` / `"status"`）；
   - 检测 `requires` 与 `provides` 依赖图，拦截重复提供声明与循环依赖。
2. **宿主版本契约校验（`checkExtensionContracts`）**：
   - 将当前安装的 `@earendil-works/pi-coding-agent` 版本与清单全局 `piRange` 及逐扩展 `piRange` 比对；
   - `fatal` 扩展不兼容直接产生 `error` 阻断安全运行，`degrade` 扩展不兼容降级为 `warning`。
3. **运行期装载核查（`inspectLoadedExtensions`）**：
   - 检查每个契约扩展是否已加载并实际注册声明的运行时能力（匹配前缀 `tool:` / `command:` / `flag:` / `event:` / `provider:` / `shortcut:`）；
   - 非上述前缀的逻辑能力标签（如 `core:policy`、`wiki:index`、`goal-state:store`）作为状态能力直接纳入能力集合供下游 `requires` 校验；
   - **第三方无契约 Pi 扩展一等公民原则**：未在 `.pi/extensions/contracts.json` 登记的第三方 Pi 扩展按原生 Pi 发现机制正常加载，仅记录为 `note` 提示，**绝不会**被判定为契约失败。

---

## 3. 命令与快捷键防冲突门禁（`check-extension-commands`）

[scripts/check-extension-commands.mjs](../scripts/check-extension-commands.mjs) 在 `npm run check` 中静态扫描 `.pi/extensions/`、根目录扩展声明及封装目录中通过 `registerCommand` 与 `registerShortcut` 注册的标识符，确保不意外劫持上游 Pi 内置命令或系统快捷键：

- 任何与 Pi 内置斜杠命令或内置快捷键重名的注册均直接报错拦截；
- 仅保留最小显式白名单：
  - `ALLOWED_BUILTIN_COMMAND_OVERRIDES`：`export`（由 TUI 2.0 接管扩展并增强为含脱敏与多格式导出的 `/export`）；
  - `ALLOWED_BUILTIN_SHORTCUT_OVERRIDES`：`ctrl+k`（绑定命令面板与快捷调度入口）。
- 第三方与新增扩展应避免复用上游 Pi 保留命令名，建议为命令加上专属前缀或在开发阶段运行 `equaxis ext validate` 与 `npm run check` 提前验重。

---

## 4. 四级信任审计与第三方扩展分级（`extension-trust`）

`equaxis doctor` 内置的 `extension-trust` 探针（实现于 [src/runtime-doctor.mjs](../src/runtime-doctor.mjs) 的 `auditExtensionTrust`）在运行期对加载或发现的扩展实施四级信任分类：

| 信任等级 | 判定条件 | 运行期行为与安全提示 |
| --- | --- | --- |
| `core-contracted` | 在 `.pi/extensions/contracts.json` 中登记的第一方扩展 | 完整受契约与运行时服务治理，免额外信任警告 |
| `signed-third-party` | 第三方扩展包含可校验签名或完整性摘要清单 | 按声明能力与权限边界运行，通过基础信任核验 |
| `unsigned-third-party` | 第三方扩展通过 `equaxis ext pack` 或本地加载，但缺乏签名 | 在 `equaxis doctor` 中标记提示，仍受 `POLICY.md` 策略与工具沙箱约束 |
| `third-party-uncontracted` | 直接由 Pi 原生路径发现且既无 Equaxis 契约又无签名清单的外部扩展 | 正常作为 Pi 生态扩展运行，但会向操作者显式提示未纳入 Equaxis 静态审计 |

使用 `equaxis ext validate` 打包或发布前，还会基于 Acorn AST 执行 `fs`、`network`、`shell` 与 `hooks` 权限扫描及 `800` 行体积门禁；完整开发与打包工作流请阅读 [EXTENSION_DEV_GUIDE.md](EXTENSION_DEV_GUIDE.md) 与 [EXTENSION_PACKAGING.md](EXTENSION_PACKAGING.md)。

---

## 5. Runtime Profile 与双向互通摘要

- **按 Profile 自动裁剪**（[src/runtime-profiles.mjs](../src/runtime-profiles.mjs)）：`raw`（`0` 扩展，等价于纯 Pi `1.8.0` 基线）、`minimal`（2 个 `fatal` 核心 + `harness-panel` / `dashboard-command`）、`standard`（默认 12 项核心日用扩展）、`full`（全量 35 项清单扩展）。非 `raw` 模式下 `fatal` 扩展不可被 `.pi/equaxis.json` 中的 `extensions.disabled` 关闭。
- **向原生 Pi 暴露 Equaxis 扩展包**：根目录 `package.json` 的 `"pi": { "extensions": ["./.pi/extensions"] }` 允许标准 Pi 宿主直接挂载 Equaxis 扩展，所有 `degrade` 扩展在缺少 Equaxis 专属底座服务时按契约平稳降级。
