# Equaxis 安装与完整性校验指南

**适用版本**：源码仓库 `1.5.0` · npm 已发布 CLI `0.3.6` · GitHub 公开预发布 `v1.0.0-rc.1` · Pi 内核 `1.8.0` · 运行时要求 `Node.js >= 22.19.0`

> 关联文档：[QUICKSTART.md](QUICKSTART.md) · [DESKTOP_GUIDE.md](DESKTOP_GUIDE.md) · [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md) · [UPGRADING.md](UPGRADING.md)

| 分发渠道 | 当前版本 | 适用人群与说明 |
| --- | --- | --- |
| **源码仓库（`main`）** | **`1.5.0`** | 根仓 `package.json`、`desktop/package.json` 与 `crates/equaxis-native/Cargo.toml` 同步版本，含全部最新 CLI / Desktop / Rust Native 源码 |
| **npm 公开注册表** | **`0.3.6`** | `npm install -g equaxis-agent` 当前实际拉取的已发布 CLI 版本（待 `v1.5.0` 正式 Tag 发布时由 `release.yml` 同步推新） |
| **GitHub Releases 预发布** | **`v1.0.0-rc.1`** | 当前公开可见的桌面端预发布构建（unsigned `-rc` 产物；下方 `1.5.0` 文件名与签名为 `v1.5.0` 正式发布后的模板） |

Equaxis 以纯 Node.js（ESM）为主体，提供 **CLI / TUI 2.0**、**Electron Desktop 工作台**（含可选 Rust 原生沙箱与文件系统/PTY/检查点辅助底座 `equaxis-native`）以及 **自托管 Hub Daemon** 三种形态。

---

## 1. 环境前置条件

| 组件 | 最低要求 | 说明 |
| --- | --- | --- |
| Node.js | `>= 22.19.0`（推荐 `24.x` LTS） | `package.json#engines` 硬约束，CLI 与四包微内核零 Python 依赖 |
| npm | 随 Node.js 22+ 附带 | 执行 `--strict-lockfile` 依赖对齐与 `npm run equaxis` |
| Git | `>= 2.30` | Worktree 隔离、Shadow Git Checkpoint 与 Swarm 分支合入所需 |
| Rust toolchain *(可选)* | 稳定版 `cargo` / `rustc` | 仅从源码编译 `crates/equaxis-native`（AppContainer / PathGuard / PTY / Shadow Git Checkpoint）时需要；预打包桌面发行版已内嵌对应架构原生二进制 |

---

## 2. 方式一：通过 npm 全局安装 CLI（当前已发布 `0.3.6`）

```bash
# 全局安装命令行入口 equaxis（当前 npm 注册表版本为 0.3.6；需 1.5.0 请见第 4 节从源码构建）
npm install -g equaxis-agent

# 检查运行环境、Pi 契约与沙箱可用性
equaxis doctor
```

> 包名提醒：唯一官方 npm 包名为 **`equaxis-agent`**，全局可执行命令为 **`equaxis`**。

---

## 3. 方式二：下载预编译 Equaxis Desktop 安装包

前往仓库 [GitHub Releases](https://github.com/6Riemann9/equaxis-agent/releases) 下载对应平台安装产物（当前公开预发布为 **`v1.0.0-rc.1`** 无证书签名预演产物；下表展示 `v1.5.0` 正式发布流水线的产物命名规范）：

| 平台与架构 | 安装产物示例 | 自动更新元数据 |
| --- | --- | --- |
| Windows `x64` | `Equaxis-Desktop-1.5.0-win-x64-setup.exe` / `.zip` | `latest.yml` + `*.blockmap` |
| Windows `arm64` | `Equaxis-Desktop-1.5.0-win-arm64-setup.exe` / `.zip` | `latest.yml` + `*.blockmap` |
| macOS `universal`（Apple Silicon + Intel） | `Equaxis-Desktop-1.5.0-mac-universal.dmg` / `.zip` | `latest-mac.yml` + `*.blockmap` |
| Linux `x64` | `Equaxis-Desktop-1.5.0-linux-x64.AppImage` | `latest-linux.yml` |

### 3.1 验证安装包 SHA-256 校验和与 SLSA 来源证明

每次正式发布均附带全量 `SHA256SUMS.txt`、CycloneDX 1.5 SBOM（`*.cdx.json`）以及由 `actions/attest-build-provenance@v2` 签发的 GitHub SLSA 构建来源证明。安装前建议执行以下核验：

```bash
# 1. 下载 SHA256SUMS.txt 后核验安装器哈希（macOS / Linux / Git Bash）
sha256sum --ignore-missing -c SHA256SUMS.txt
```

```powershell
# Windows PowerShell 5.1 核验单个安装器 SHA-256
Get-FileHash .\Equaxis-Desktop-1.5.0-win-x64-setup.exe -Algorithm SHA256
Select-String -Path .\SHA256SUMS.txt -Pattern "Equaxis-Desktop-1.5.0-win-x64-setup.exe"
```

```bash
# 2. 使用 GitHub CLI 验证 SLSA Build Provenance 来源证明（防中间人篡改）
gh attestation verify ./Equaxis-Desktop-1.5.0-win-x64-setup.exe \
  --repo 6Riemann9/equaxis-agent
```

Windows 正式版安装器同时具备 Authenticode 代码签名（可在文件属性“数字签名”或 `Get-AuthenticodeSignature` 中验证 `Status == Valid`）；macOS 正式版已配置 Developer ID 签名与 Apple 公证。各平台签名与 SBOM 流水线详情见 [RELEASE_ENGINEERING.md](RELEASE_ENGINEERING.md)。

---

## 4. 方式三：从源码克隆构建（CLI + Desktop + Native）

```bash
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent

# 1. 安装根仓依赖并对齐 Pi 1.8.0
npm ci

# 2. 运行首次环境诊断与交互引导（可选）
npm run doctor
npm run setup

# 3. 单独启动 CLI（等价于 node scripts/equaxis.mjs）
npm run equaxis
```

### 4.1 构建与运行桌面端（`desktop/`）

```bash
# 安装 desktop 依赖并依次完成 native 可选构建 + Vite/TypeScript 编译
npm run desktop:install
npm run desktop:build

# 启动 Electron 桌面工作台
npm run desktop

# 仅运行纯浏览器开发预览前端
npm run desktop:web
```

如本机需要从源码打包特定平台安装包，可进入 `desktop` 目录或使用脚本触发：
`dist:dir`、`dist:win`（`dist:win:x64` + `dist:win:arm64`）、`dist:mac`、`dist:linux`（均会自动前置运行 `npm run build`）。

---

## 5. 自托管后端与容器部署

若需脱离本地桌面窗口持久保持后台会话、统一审批或 Swarm 消息板，可通过 Docker Compose 或 Linux systemd 运行 **Hub Daemon**，具体部署步骤、端口规划（默认本地 `127.0.0.1:30143` / 容器 `30142`）与安全基线见 [SELF_HOSTED_HUB.md](SELF_HOSTED_HUB.md)。
