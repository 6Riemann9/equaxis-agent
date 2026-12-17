# Equaxis 升级与配置迁移指南

**适用版本**：源码基线 `1.5.0`（npm 已发布 `0.3.6` / GitHub 预发布 `v1.0.0-rc.1`） · Pi 内核 `1.8.0` · 配置 Schema `v1`

> 关联文档：[INSTALL.md](INSTALL.md) · [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md) · [EXTENSION_COMPATIBILITY.md](EXTENSION_COMPATIBILITY.md) · [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md)

本文档说明如何从早期版本平滑升级 Equaxis CLI、迁移配置文件 Schema、同步上游 Pi 内核版本以及安全更新 Desktop 工作台。

---

## 首次启动前检查用户目录

先退出正在运行的客户端，分别备份 `~/.pi/agent` 和 `~/.equaxis/agent` 中已有的数据。备份含登录凭据与会话正文，请留在本机受限目录。Windows 中的 `~` 指当前用户主目录。

| 启动前 | 第一次启动 | 第二次启动后检查 |
| --- | --- | --- |
| 全新安装 | 按需创建 `~/.equaxis/agent`，配置模型或登录 | 配置仍可读取，无需旧版迁移标记 |
| 只有旧目录 | 复制已有的配置、凭据、会话至 `~/.equaxis/agent`，将旧用户技能（`~/.pi/agent/skills`、`~/.pi/skills`）迁至 `~/.equaxis/skills`，并将项目注册表（`desktop-projects.json`）无覆盖迁至 `~/.equaxis/desktop-projects.json`，保留旧目录 | 查看新目录中的 `.equaxis-migrated.json`，确认会话、技能与项目列表未重复或遗漏 |
| 两个目录并存 | 仅补齐缺失文件，同路径的新文件优先 | 在模型设置、技能面板、项目列表和历史会话里核对自己的改动仍保留 |

显式指定自定义 `EQUAXIS_AGENT_DIR` 或 `PI_CODING_AGENT_DIR`（`EQUAXIS_AGENT_DIR` 优先）时，先检查实际配置目录。默认迁移不会写入第三方自定义目录。可运行 `equaxis --doctor` 核对凭据来源。

如果迁移中断，先修复目录权限、同名文件占位或空间不足，再重启；迁移失败时系统会输出含源/目标路径和错误摘要的脱敏告警，且缺少完成标记或标记损坏时会自动重试。已有有效标记但需要补回遗漏文件时，退出所有客户端，把新目录下的 `.equaxis-migrated.json` 改名备份，再启动一次。重试只补缺失文件。需要恢复旧配置时，先把当前目录改名留存，再把升级前的备份复制回原位置。

### 待发队列

桌面端默认开启重启后恢复纯文本队列（`recoverTextQueueOnReload: true`），在设置里搜索“重启后恢复纯文本队列”可按需开关本机暂存。桌面端使用 `~/.equaxis/desktop-pending-queues.json`，保存纯文本最多 24 小时。含附件、批注、额外指令或检测到凭据的队列只保留在内存中。请等到“已保存在本机”再退出。重启后核对工作目录和消息内容，点击“继续发送”。关闭此选项会清除已保存的队列。

## 一、配置 Schema 迁移（`equaxis config migrate`）

在早先架构收敛阶段（参见 [history/README.md](history/README.md)），Equaxis 移除了重型 Python 记忆桥接层及零散旧配置入口，统一以项目级 **`.equaxis/equaxis.json`**（Schema `v1`，向下兼容 `.pi/equaxis.json`）及用户级 **`~/.equaxis/config.json`** 作为分层配置规范：

- 遗留旧版 `.pi/reliability.json`、`.pi/memory.json` 与早期的 Python 桥接字段均已废弃，迁移后统一归并至 `.equaxis/equaxis.json`。
- 内置迁移引擎 [src/config-migration.mjs](../src/config-migration.mjs) 会自动执行以下清理与转换：
  1. 清理已移除的 Python 记忆桥接键：`memory.pythonCommand`、`memory.defaultWing`、`memory.defaultRoom`、`memory.requestTimeoutMs`；
  2. 将遗留 `"memory.backend": "native"` 自动迁移为纯 Node.js 四层记忆后端 `"file"`；
  3. 清理过时的 `reliability.eval`（如 `cohort`、`versionId`）；
  4. 补全并规范化 Schema `v1` 缺失默认值。

### 预览与落盘命令

```bash
# 1. 干跑预览迁移差异与将被移除的废弃键（不会修改磁盘文件）
equaxis config migrate --json

# 2. 确认无误后写回 .equaxis/equaxis.json
equaxis config migrate --write

# 3. 校验最终合并视图
equaxis config view --json
```

---

## 二、CLI 升级与上游 Pi 内核对齐

### 1. 全局 npm 用户升级

> 渠道提示：npm 注册表当前最新已发布版本为 **`0.3.6`**（`1.5.0` 将随 `v1.5.0` 正式发布标签同步推至 npm）；如需升级至仓库主干 `1.5.0`，请从源码构建或参见 [INSTALL.md](INSTALL.md)。

```bash
npm install -g equaxis-agent@latest
equaxis --version
equaxis doctor
```

### 2. 源码仓维护者升级（Pi 内核与三端版本同步）

Equaxis 通过锁文件强校验保证 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai` 与 `@earendil-works/pi-tui` 版本严格对齐（当前锁定 **`1.8.0`**）：

```bash
# 1. 检查当前 Pi 内核与上游最新对齐版本
npm run bump:pi -- --check --json

# 2. 同步升级 Pi 依赖、锁文件、扩展契约与文档版本徽章
npm run bump:pi -- --to <version>
# 若目标版本跨出 .pi/extensions/contracts.json 现有 piRange 上界，可显式追加 --allow-out-of-range

# 3. 若同步了三端版本发布，使用统一版本递增脚本
npm run release:bump -- <new-equaxis-version>
```

升级后务必运行以下闭环检查确认零漂移：

```bash
npm run check
npm run verify
```

`npm run check` 会依次验证类型检查、微内核无环依赖、派生进程卫生、严格锁文件对齐（`node scripts/check-pi-versions.mjs --strict-lockfile`）、错误可见性、文件大小基线、命令防冲突与文档防漂移（`check-docs-drift.mjs`）。

---

## 三、Equaxis Desktop 桌面端升级

- **在线差分增量更新**：桌面端内置更新器读取 `latest*.yml` 与 `.blockmap` 实施轻量差分更新，Windows 启用 Authenticode 发布主体签名校验（`verifyUpdateCodeSignature: true`），且内置防降级保护，拒绝回退至低于当前版本的包体。
- **手动覆盖安装升级**：从 GitHub Releases 下载新版本安装器后，按 [INSTALL.md](INSTALL.md) 核验 `SHA256SUMS.txt` 与 `gh attestation verify` 后覆盖安装；用户级 `~/.equaxis/agent/auth.json`（首次升级自动无损迁移历史 `~/.pi/agent/`、用户技能 `~/.equaxis/skills` 与 `~/.equaxis/desktop-projects.json`）、`~/.equaxis/config.json` 与桌面安全存储凭据库跨版本自动保留。
