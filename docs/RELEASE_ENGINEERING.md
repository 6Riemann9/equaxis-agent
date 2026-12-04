# Equaxis 1.0 发布工程与签名更新指南

> 关联文档：[SECURITY_AUDIT_REPORT.md](./SECURITY_AUDIT_REPORT.md) · [SANDBOX.md](./SANDBOX.md) · 工作流配置：[`.github/workflows/release.yml`](../.github/workflows/release.yml)

本文档定义 Equaxis Desktop 与 CLI/Native 引擎面向 v1.0 的三端多架构构建矩阵、代码签名与 Apple 公证 Secret 配置、macOS Universal 合成流水线、GitHub Releases 增量自动更新校验机制以及发布门禁与故障回滚流程。

---

## 一、三端多架构构建矩阵与产物清单

每次推送 `v*.*.*` Tag 或手动触发 `workflow_dispatch` 时，[`.github/workflows/release.yml`](../.github/workflows/release.yml) 按以下四阶段执行：

1. **`verify-and-pack`**（`ubuntu-latest`）：
   - 核验根仓 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml` 三端版本号完全一致，且与发布 Tag 匹配；
   - 运行 `npm run check`、`npm test`、`npm run eval:bench -- --json`、`npm run test:protocols` 与 `node desktop/scripts/verify-release-signing.mjs --mode static`；
   - 打包 npm tarball（`equaxis-agent-<version>.tgz`）。
2. **`build-native`**（4 路并行矩阵）：

| 平台 | 构建机 | Rust Target | 产出二进制名称 | 说明 |
|---|---|---|---|---|
| Linux `x64` | `ubuntu-latest` | `x86_64-unknown-linux-gnu` | `equaxis-native-linux-x64` | 跑全量 `cargo test` 后 release 构建 |
| Windows `x64` | `windows-latest` | `x86_64-pc-windows-msvc` | `equaxis-native-windows-x64.exe` | 跑全量 `cargo test` 后 release 构建 |
| Windows `arm64` | `windows-latest` | `aarch64-pc-windows-msvc` | `equaxis-native-windows-arm64.exe` | 执行 `cargo check --tests` 校验编译后交叉构建 |
| macOS `universal` | `macos-latest` | `aarch64-apple-darwin` + `x86_64-apple-darwin` | `equaxis-native-macos-universal` | 双架构分别编译并用 `lipo -create` 合并 |

3. **`build-desktop`**（4 路并行打包矩阵，配置源位于 [`desktop/package.json`](../desktop/package.json)）：

| 平台/架构 | NPM 脚本 | 生成安装器与分发包 | 自动更新元数据与差分块 |
|---|---|---|---|
| Windows `x64` | `dist:win:x64` | `Equaxis-Desktop-<ver>-win-x64-setup.exe`、`Equaxis-Desktop-<ver>-win-x64.zip` | `latest.yml`、`*.exe.blockmap` |
| Windows `arm64` | `dist:win:arm64` | `Equaxis-Desktop-<ver>-win-arm64-setup.exe`、`Equaxis-Desktop-<ver>-win-arm64.zip` | `latest.yml`、`*.exe.blockmap` |
| macOS `universal` | `dist:mac` | `Equaxis-Desktop-<ver>-mac-universal.dmg`、`Equaxis-Desktop-<ver>-mac-universal.zip` | `latest-mac.yml`、`*.zip.blockmap` |
| Linux `x64` | `dist:linux` | `Equaxis-Desktop-<ver>-linux-x64.AppImage` | `latest-linux.yml`（blockmap 内嵌于 AppImage） |

4. **`publish-release` & `publish-npm`**：
   - 将各平台工件下载至独立子目录避免 Windows `x64`/`arm64` 的 `latest.yml` 相互覆盖，并在发布前自动合并为统一的多架构 `latest.yml`；
   - 对全部发布资产（tarball、4 路 native 二进制、安装器、`.blockmap`、`latest*.yml`）生成全量 `SHA256SUMS.txt`；
   - 执行 `node desktop/scripts/verify-release-signing.mjs --mode release --dir release-assets --version <ver>` 发布态门禁后再上传至 GitHub Releases；
   - 若配置了 `NPM_TOKEN`，`publish-npm` 以 `--provenance --access public` 推送 npm 包。

---

## 二、代码签名与 Apple 公证 Secret 配置

### 1. Repository Secrets 清单

在 GitHub 仓库 `Settings -> Secrets and variables -> Actions` 按平台按需配置：

| Secret 名称 | 适用平台 | 用途说明 |
|---|---|---|
| `WIN_CSC_LINK` | Windows | Authenticode 代码签名证书（`.pfx`/`.p12` Base64 或安全 URL） |
| `WIN_CSC_KEY_PASSWORD` | Windows | Windows 代码签名证书密码 |
| `CSC_LINK` | macOS（或通用） | Apple Developer ID Application 证书（`.p12` Base64）；Windows 缺省 `WIN_CSC_LINK` 时也可复用 |
| `CSC_KEY_PASSWORD` | macOS（或通用） | `CSC_LINK` 证书密码 |
| `APPLE_API_KEY` | macOS 公证（推荐） | App Store Connect API `.p8` 私钥内容或路径 |
| `APPLE_API_KEY_ID` | macOS 公证（推荐） | App Store Connect API Key ID |
| `APPLE_API_ISSUER` | macOS 公证（推荐） | App Store Connect Issuer UUID |
| `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | macOS 公证（备选） | Apple ID 账户与 App 专用密码方式公证 |
| `NPM_TOKEN` | npm 发布 | 配置后自动触发 `npm publish --provenance` |

### 2. 条件式签名与安全降级策略

- `desktop/package.json` 已开启：
  - `build.win.verifyUpdateCodeSignature: true`：正式签名构建时将签名主体写入 `app-update.yml` 的 `publisherName`，Windows 客户端安装更新前强制校验证书签名。
  - `build.mac.hardenedRuntime: true` 与 `gatekeeperAssess: false`，并移除硬编码的 `identity: null`，确保注入 `CSC_LINK` 时即可启用 Developer ID 签名与 `@electron/notarize` 公证。
- `release.yml` 已移除无条件写死的 `CSC_IDENTITY_AUTO_DISCOVERY: "false"`：
  - 检测到对应平台签名 Secret 时自动启用正式代码签名与 Apple 公证，并打印 `[signing-audit]` 启用日志；
  - 未配置 Secret（如 Fork PR 或开源预览构建）时安全降级，仅在当前步骤壳环境动态导出 `CSC_IDENTITY_AUTO_DISCOVERY="false"`，并输出 `::warning::[signing-audit] ...` 审计告警，同时仍保留完整的 `SHA256SUMS.txt` 与 `latest*.yml` SHA-512 完整性校验链。

---

## 三、macOS Universal 合成与跨架构 Native 暂存

1. **Rust Fat Binary 合成**：
   - `macos-latest` 依次编译 `aarch64-apple-darwin` 与 `x86_64-apple-darwin` 两个 slice；
   - 使用 `lipo -create ... -output crates/equaxis-native/target/release/equaxis-native` 合并为通用 Mach-O 二进制，并通过 `lipo -info` 验证双架构均已嵌入。
2. **Electron Universal 合并机制**：
   - `desktop/scripts/stage-package.mjs` 将 `equaxis-native-macos-universal` 暂存至 `desktop/build-resources/native/equaxis-native`；
   - `electron-builder` 调用 `@electron/universal` 分别打包 `x64` 与 `arm64` `.app` 时，会检测 `Contents/Resources/native/equaxis-native` 的 Mach-O 头，确认其已同时包含 `x86_64` 与 `arm64`（`isUniversalMachO`）后无损保留并生成统一通用 `.app`、`.dmg` 与 `.zip`。
3. **跨架构二进制防错配门禁（`desktop/scripts/stage-package.mjs`）**：
   - 支持 `--target-arch <x64|arm64|universal>` 与 `--native-bin <path>`（及环境变量 `EQUAXIS_TARGET_ARCH` / `EQUAXIS_NATIVE_BIN`），默认无参调用与既有本地开发流程 100% 向后兼容；
   - 内置轻量 PE/COFF（`0x8664` vs `0xAA64`）、Mach-O（单架构与 `0xCAFEBABE` Fat Header）及 ELF（`62` vs `183`）头校验，严禁将 `x64` 原生二进制误打入 `arm64` 或 `universal` 安装包。

---

## 四、增量自动更新校验与防降级设计

客户端核心逻辑实现在独立自包含模块 [`desktop/src/main/auto-updater.ts`](../desktop/src/main/auto-updater.ts)：

1. **发布通道解析（`stable` / `beta`）**：
   - `stable` 通道读取 `latest.yml` / `latest-mac.yml` / `latest-linux.yml`，严格拒绝任何带 prerelease 后缀（如 `-beta.1`、`-alpha.1`）的版本；
   - `beta` 通道读取 `beta.yml` / `beta-mac.yml` / `beta-linux.yml`，放行正式版与 `-beta.*` / `-rc.*` 预发布版本。
2. **严格 SemVer 2.0.0 与防降级门禁**：
   - `parseStrictSemVer` 拒绝前导零、控制字符及路径穿越字符串；
   - `assertNoDowngrade` 严格按 SemVer 2.0.0 优先级比较，任何低于当前运行版本的远程元数据直接抛出 `ERR_DOWNGRADE_BLOCKED` 阻断，防范回滚降级攻击（Rollback Attack）。
3. **可信源与逐跳抗 SSRF（`validateTrustedUpdateUrl` + `fetchTrustedResource`）**：
   - 仅允许 `https:` 协议（标准端口 443），禁止嵌入用户名/密码、禁止 IP 字面量及 `.local`/`.internal`/`localhost`；
   - 仅放行 `github.com/6Riemann9/equaxis-agent/releases/...`、`api.github.com/repos/6Riemann9/equaxis-agent/releases...` 与 GitHub 官方 CDN（`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`github-releases.githubusercontent.com`）；
   - 每次连接及每个 HTTP 30x 重定向跳均执行 `redirect: "manual"` 拦截与 `assertPublicDnsResolution` 公网 IP 校验（拦截 `10/8`、`127/8`、`169.254/16`、`172.16/12`、`192.168/16`、`::1`、`fc00::/7`、`::ffff:<private>` 等内网与云元数据地址）。
4. **双摘要与分块增量 Diff 校验**：
   - 解析 `latest*.yml` 时拦截 `url`/`path` 中的目录穿越并校验 `sha512` 格式；
   - 若本地存在基线安装包与 `.blockmap`，通过 `parseBlockmap` 与 `planDifferentialBlocks` 比对块级指纹，仅通过 HTTP `Range` 拉取发生变更的字节区间；
   - 每一个下载分块必须先通过 `computeBlockChecksum` 块校验（否则抛出 `ERR_DELTA_BLOCK_MISMATCH`），重组完成后再对整包执行 `crypto.timingSafeEqual` 的 **SHA-512（`latest*.yml`）+ SHA-256（`SHA256SUMS.txt`）+ 文件字节大小** 三重核验，未全部通过前绝不落盘覆盖正式文件。

---

## 五、发布门禁与故障回滚机制

### 1. 双阶段发布门禁（`desktop/scripts/verify-release-signing.mjs`）

- **静态门禁（本地与 PR/Tag 构建期运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode static
  ```
  检查三端版本对齐、`desktop/package.json` 的 Win `x64`/`arm64`、`verifyUpdateCodeSignature`、macOS `universal` + `hardenedRuntime`、Linux `AppImage`、GitHub `publish` 通道以及 `.github/workflows/release.yml` 条件签名与全量产物流配置。
- **发布态门禁（`publish-release` 上传 GitHub Release 前运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode release --dir release-assets --version 0.6.0
  ```
  核验三端全量安装包、4 路 native 二进制、npm tarball、`latest*.yml`（含 Windows `x64`+`arm64` 双架构校验）、`*.blockmap` 与 `SHA256SUMS.txt` 的 100% 一致性，任一文件缺失或 1 字节被篡改立即中止发布。

### 2. 故障回滚流程

- **客户端侧防降级与回退**：客户端自动更新器不允许远程 `latest*.yml` 静默降级至旧版本号；若当前已启动版本发生异常，本地保留 `lastKnownGoodVersion` 状态记录，由用户或运维通过官方已校验安装包显式回装，或等待新版本递增补丁推送。
- **服务端发布撤回与热修补**：
  1. 若某一正式 Release 发现严重缺陷，首先在 GitHub Releases 将该版本标记为 `Pre-release` 或撤回 `latest*.yml` 指向（防止 `stable` 通道继续拉取），同时保留原 Tag 审计记录；
  2. 基于 `main` 修复问题后递增 SemVer（如 `v1.0.1`），确保版本号严格大于已发布问题版本；
  3. 推送新 Tag 触发完整 `release.yml` 门禁重新构建、签名、生成新 `latest*.yml` 与 `SHA256SUMS.txt`，客户端即可通过递增 SemVer 安全完成自动修复升级。
