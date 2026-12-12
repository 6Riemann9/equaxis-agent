# Equaxis 升级与配置迁移指南

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0` · 配置 Schema `v1`

> 关联文档：[INSTALL.md](INSTALL.md) · [CONFIG_REFERENCE.md](CONFIG_REFERENCE.md) · [EXTENSION_COMPATIBILITY.md](EXTENSION_COMPATIBILITY.md) · [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md)

本文档说明如何从早期版本平滑升级 Equaxis CLI、迁移配置文件 Schema、同步上游 Pi 内核版本以及安全更新 Desktop 工作台。

---

## 一、配置 Schema 迁移（`equaxis config migrate`）

在早先架构收敛阶段（参见 [history/README.md](history/README.md)），Equaxis 移除了重型 Python 记忆桥接层及零散旧配置入口，统一以项目级 **`.equaxis/equaxis.json`**（Schema `v1`，向下兼容 `.pi/equaxis.json`）及用户级 **`~/.equaxis/equaxis.json`** 作为分层配置规范：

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
- **手动覆盖安装升级**：从 GitHub Releases 下载新版本安装器后，按 [INSTALL.md](INSTALL.md) 核验 `SHA256SUMS.txt` 与 `gh attestation verify` 后覆盖安装；用户级 `~/.equaxis/agent/auth.json`（首次升级自动无损迁移历史 `~/.pi/agent/`）、`~/.equaxis/equaxis.json` 与桌面安全存储凭据库跨版本自动保留。
