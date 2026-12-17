# Equaxis 1.5 发布工程与签名更新指南

> 关联文档：[SANDBOX.md](./SANDBOX.md) · [POLICY.md](./POLICY.md) · [ARCHITECTURE.md](./ARCHITECTURE.md) · [WINDOWS_REGRESSION_MATRIX.md](./WINDOWS_REGRESSION_MATRIX.md)
> 工作流配置：[`.github/workflows/release.yml`](../.github/workflows/release.yml) · [`.github/workflows/verify.yml`](../.github/workflows/verify.yml) · [`.github/workflows/bump-pi.yml`](../.github/workflows/bump-pi.yml)

本文档定义 Equaxis Desktop 与 CLI/Native 引擎面向 `v1.5.0+` 的三端多架构版本协同、构建矩阵、代码签名与 Apple 公证 Secret 配置、macOS Universal 合成流水线、CycloneDX 1.5 SBOM 与 SLSA 构建来源证明（Provenance）、客户端增量自动更新校验机制以及发布门禁与故障回滚流程。

---

## 一、三端版本同步与 Pi 内核协同

1. **三端版本号与锁文件统一递增（`scripts/bump-version.mjs`）**：
   - 使用 `npm run release:bump -- <version> [--date YYYY-MM-DD] [--dry-run]` 同步更新 6 处版本清单与锁文件：根目录 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml`，以及 `package-lock.json`、`desktop/package-lock.json`、`crates/equaxis-native/Cargo.lock`，并校验或补齐 `CHANGELOG.md` 对应版本日期标题。
   - `scripts/check-pi-versions.mjs`（纳入 `npm run check`）强制校验 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui` 与 `package-lock.json` 严格锁定一致（当前 `1.8.0`）。
2. **Pi 内核协同升级（`scripts/bump-pi.mjs`）**：
   - 支持本地运行 `npm run bump:pi -- --check --json` 或 `npm run bump:pi -- --to <version>`；
   - [`.github/workflows/bump-pi.yml`](../.github/workflows/bump-pi.yml) 每周定时探测上游 npm 发布，自动执行 `npm run check`、`npm test`、`npm run test:protocols` 与 Desktop `typecheck` + `test` 并开启 PR。

---

## 二、三端多架构构建矩阵与产物清单

每次推送 `v*.*.*` Tag 或手动触发 `workflow_dispatch`（支持可选 `tag` 与预发布演练专用 `skip_macos` 开关；正式稳定 Tag 严禁跳过 macOS）时，[`.github/workflows/release.yml`](../.github/workflows/release.yml) 按以下四阶段执行：

1. **`verify-and-pack`**（`ubuntu-latest`）：
   - 核验根仓 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml` 三端版本号完全一致，且与发布 Tag 匹配（对于 `vX.Y.Z-rc.N` 等预发布 Tag，自动剥离 `-prerelease` 后核验核心语义版本与三端清单一致）；
   - 运行 `npm run check`、`npm test`、`npm run eval:bench -- --json`、`npm run test:protocols` 与 `node desktop/scripts/verify-release-signing.mjs --mode static [--tag <tag>]`；
   - 打包 npm tarball（`equaxis-agent-<version>.tgz`），并调用 `node scripts/generate-sbom.mjs --target npm --out-dir release-assets` 生成 npm CycloneDX 1.5 SBOM（`equaxis-agent-<version>.cdx.json`）且经 `--verify` 校核后一并上传至 `release-npm-tarball` artifact。
2. **`build-native`**（5 路并行矩阵）：

| 平台 | 构建机 | Rust Target | 产出二进制名称 | 说明 |
|---|---|---|---|---|
| Linux `x64` | `ubuntu-latest` | `x86_64-unknown-linux-gnu` | `equaxis-native-linux-x64` | 跑全量 `cargo test` 后 release 构建 |
| Linux `arm64` | `ubuntu-24.04-arm` | `aarch64-unknown-linux-gnu` | `equaxis-native-linux-arm64` | 在 ARM 构建机上运行 `cargo test` 并构建 |
| Windows `x64` | `windows-latest` | `x86_64-pc-windows-msvc` | `equaxis-native-windows-x64.exe` | 跑全量 `cargo test` 后 release 构建 |
| Windows `arm64` | `windows-11-arm` | `aarch64-pc-windows-msvc` | `equaxis-native-windows-arm64.exe` | 在 ARM 构建机上运行 `cargo test` 并构建 |
| macOS `universal` | `macos-latest` | `aarch64-apple-darwin` + `x86_64-apple-darwin` | `equaxis-native-macos-universal` | 双架构分别编译并用 `lipo -create` 合并 |

3. **`build-desktop`**（5 路并行打包矩阵，配置源位于 [`desktop/package.json`](../desktop/package.json)）：
   - 打包前由 `desktop/scripts/stage-package.mjs` 按 `--target-arch` 与 `--target-platform` 裁剪冗余原生 prebuilds，并执行 PE/Mach-O/ELF 二进制头防错配校验；
   - 打包后，Windows 运行 `Get-AuthenticodeSignature` 核验所有 `*-setup.exe` 签名状态（正式稳定 Tag 或已配签名凭据时 `Status == Valid`）；macOS 运行 `codesign --verify --deep --strict`、`spctl --assess --type exec` 与 `xcrun stapler validate *.dmg` 核验签名与公证装订；
   - 调用 `node scripts/generate-sbom.mjs --target desktop --out-dir desktop/release` 确定性生成并 `--verify` 校核桌面聚合 CycloneDX 1.5 SBOM（`equaxis-desktop-<version>.cdx.json`，汇聚 Desktop npm、内嵌运行时及 `equaxis-native` Cargo 依赖），随安装器与更新元数据一并上传。

| 平台/架构 | NPM 脚本 | 生成安装器与分发包 | 自动更新元数据与差分块 |
|---|---|---|---|
| Windows `x64` | `dist:win:x64` | `Equaxis-Desktop-<ver>-win-x64-setup.exe`、`Equaxis-Desktop-<ver>-win-x64.zip` | `latest.yml`、`*.exe.blockmap` |
| Windows `arm64` | `dist:win:arm64` | `Equaxis-Desktop-<ver>-win-arm64-setup.exe`、`Equaxis-Desktop-<ver>-win-arm64.zip` | `latest.yml`、`*.exe.blockmap` |
| macOS `universal` | `dist:mac` | `Equaxis-Desktop-<ver>-mac-universal.dmg`、`Equaxis-Desktop-<ver>-mac-universal.zip` | `latest-mac.yml`、`*.zip.blockmap` |
| Linux `x64` | `dist:linux:x64` | `Equaxis-Desktop-<ver>-linux-x64` 的 `.AppImage`、`.deb`、`.rpm` | `latest-linux.yml`（AppImage 内嵌 blockmap） |
| Linux `arm64` | `dist:linux:arm64` | `Equaxis-Desktop-<ver>-linux-arm64` 的 `.AppImage`、`.deb`、`.rpm` | `latest-linux-arm64.yml`（AppImage 内嵌 blockmap） |

4. **`publish-release` & `publish-npm`**：
   - `release.yml` **顶层严格保持 `permissions: { contents: read }` 最小权限**，仅在发布 job 级授予必需写权限：`publish-release` 声明 `contents: write`、`id-token: write`、`attestations: write`；`publish-npm` 声明 `contents: read`、`id-token: write`；
   - 将各平台工件下载至独立子目录避免 Windows `x64`/`arm64` 的 `latest.yml` 相互覆盖，并在发布前自动合并为统一的多架构 `latest.yml`，同时核验各矩阵产出的 `.cdx.json` SBOM 字节级完全一致；
   - 通过 `verifyChangelogForTag` 强校验 `CHANGELOG.md`：正式稳定 Tag 必须存在带合法日期的 `## [X.Y.Z] - YYYY-MM-DD` 章节且正文非空；预发布 Tag（如 `1.5.0-rc.1`）若未单列小节则仅允许回退匹配当前周期核心版本 `## [1.5.0]`，严禁静默回退旧版本发布说明；
   - 对全部发布资产（tarball、5 路 native 二进制、安装器、`.blockmap`、`latest*.yml`、全部 `.cdx.json` SBOM）生成全量 `SHA256SUMS.txt`；
   - 执行 `node desktop/scripts/verify-release-signing.mjs --mode release --dir release-assets --tag "$TAG"`（正式稳定 Tag 自动附加 `--require-signed`；演练如跳过 macOS 则附加 `--skip-macos`）发布态门禁后，调用 `actions/attest-build-provenance@v2` 签发 GitHub SLSA Build Provenance 来源证明，随后上传至 GitHub Releases（若目标 Tag 已存在且含同名资产，拒绝覆盖保护报错退出，避免隐式 `--clobber` 篡改）；当 Tag 包含 `-`（如 `v1.5.0-rc.1`、`v1.5.0-beta.1`）时自动附加 `--prerelease` 标记；
   - `publish-npm` 仅在正式稳定 Tag（不包含 `-`）运行，优先使用 **npm OIDC Trusted Publishing**（`id-token: write`，无需静态密钥），在显式配置 `NPM_TOKEN` 时亦兼容回退，统一执行 `npm publish --provenance --access public`。

---

## 三、代码签名与 Apple 公证 Secret 配置

### 1. 发布环境与签名凭据

在仓库 `Settings → Environments` 创建 `release`，设置审批人并限制允许发布的引用。把下列凭据仅保存在该环境中，移除仓库级同名副本。npm Trusted Publisher 配置需与工作流 `release.yml` 和环境名 `release` 一致。

推送版本标签或手动指定标签时，`build-desktop`、`publish-release`、`publish-npm` 和 `publish-docker-hub` 均使用 `release`。手动指定标签只会检出 `refs/tags/` 下的对应版本。预发布版本跳过 npm。无标签演练请从分支启动且留空 `tag`，桌面打包使用无凭据的 `release-rehearsal` 环境，所有发布任务跳过。

| Secret 名称 | 适用平台 | 稳定 Tag 强制性 | 用途说明 |
|---|---|---|---|
| `WIN_CSC_LINK` | Windows (`x64`/`arm64`) | **强制**（或企业凭据） | Authenticode 代码签名证书（`.pfx`/`.p12` Base64 或安全 URL） |
| `WIN_CSC_KEY_PASSWORD` | Windows (`x64`/`arm64`) | **强制**（与 `WIN_CSC_LINK` 成对） | Windows 代码签名证书密码 |
| `AZURE_*` / `SM_*` | Windows (`x64`/`arm64`) | 企业签名替代方案 | Azure Trusted Signing 或 DigiCert KeyLocker 企业凭据 |
| `CSC_LINK` | macOS (`universal`) | **强制** | Apple Developer ID Application 证书（`.p12` Base64） |
| `CSC_KEY_PASSWORD` | macOS (`universal`) | **强制**（与 `CSC_LINK` 成对） | `CSC_LINK` 证书密码 |
| `APPLE_API_KEY` | macOS 公证（推荐） | **二选一强制**（与 `APPLE_ID` 组互斥） | App Store Connect API `.p8` 私钥内容或路径（需配合 Key ID 与 Issuer） |
| `APPLE_API_KEY_ID` | macOS 公证（推荐） | 与 `APPLE_API_KEY` 配套 | App Store Connect API Key ID |
| `APPLE_API_ISSUER` | macOS 公证（推荐） | 与 `APPLE_API_KEY` 配套 | App Store Connect Issuer UUID |
| `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | macOS 公证（备选） | **二选一强制**（三项必须同时齐全） | Apple ID 账户与 App 专用密码方式公证（`notarytool`） |
| `NPM_TOKEN` | npm 发布 | 可选 | 优先通过 OIDC Trusted Publishing 免密发布，亦可按需注入兼容 Token |

> [!IMPORTANT]
> **稳定 Tag 前强制签署 Secret 核对清单（`v1.5.0` 正式发版闸门）**：
> - Windows 的 `WIN_CSC_LINK` 与 `WIN_CSC_KEY_PASSWORD`（或完整 Azure Trusted Signing / DigiCert KeyLocker 企业凭据）均已写入 `release` 环境且非空。禁止复用 macOS `CSC_LINK` 替代 `WIN_CSC_LINK`。
> - macOS：`CSC_LINK` + `CSC_KEY_PASSWORD`（Developer ID Application）已写入，且公证凭据（`APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`，或 `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`）完整就绪。
> - 本地/预检验证：注入临时测试环境变量后执行 `node desktop/scripts/verify-release-signing.mjs --mode signing-gate --tag v1.5.0 --platform Windows` 与 `--platform macOS` 均返回 `OK`。

### 2. 稳定 Tag 硬门禁与预发布 / 演练分流策略

- `desktop/package.json` 已开启：
  - `build.win.verifyUpdateCodeSignature: true`：正式签名构建时将签名主体写入 `app-update.yml` 的 `publisherName`，Windows 客户端安装更新前强制校验证书签名。
  - `build.mac.hardenedRuntime: true` 与 `gatekeeperAssess: false`，并移除硬编码的 `identity: null`，确保注入 `CSC_LINK` 时即可启用 Developer ID 签名与 `@electron/notarize` 公证。
- `release.yml` 的 `build-desktop` 在执行 `electron-builder` 前强制调用 `node desktop/scripts/verify-release-signing.mjs --mode signing-gate --tag "$RELEASE_TAG" --platform "${{ runner.os }}"`，由 `isStableReleaseTag` 与 `evaluateSigningGate` 执行严格分流：
  1. **正式稳定 Tag（`vX.Y.Z`，无 `-prerelease` 后缀）—— Fail-Closed 硬门禁**：
     - Windows 缺少 `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD`（或对应企业签名凭据）立即报错终止构建；
     - macOS 缺少 `CSC_LINK` + `CSC_KEY_PASSWORD` 或缺少完整 Apple 公证凭据立即报错终止构建，绝不产出未签名或未公证的正式版安装包；
     - Linux AppImage 依赖全量 `SHA256SUMS.txt` 与 `latest-linux.yml` SHA-512 强校验放行。
  2. **预发布 Tag（`vX.Y.Z-rc.N` / `vX.Y.Z-beta.N`）与无 Tag `workflow_dispatch` 演练 —— 安全降级**：
     - 若检测到对应平台完整签名/公证 Secret，自动启用正式签名与公证；
     - 若尚未配置 Secret，打印 `::warning::[signing-audit]` 审计告警，在当前步骤壳环境动态导出 `CSC_IDENTITY_AUTO_DISCOVERY="false"` 并隔离未匹配平台的证书变量后降级为 `unsigned` 构建，同时保留完整的 `SHA256SUMS.txt` 与 `latest*.yml` SHA-512 校验链。

---

## 四、macOS Universal 合成与跨架构 Native 暂存

1. **Rust Fat Binary 合成**：
   - `macos-latest` 依次编译 `aarch64-apple-darwin` 与 `x86_64-apple-darwin` 两个 slice；
   - 使用 `lipo -create ... -output crates/equaxis-native/target/release/equaxis-native` 合并为通用 Mach-O 二进制，并通过 `lipo -info` 验证双架构均已嵌入。
2. **Electron Universal 合并机制**：
   - `desktop/scripts/stage-package.mjs` 将 `equaxis-native-macos-universal` 暂存至 `desktop/build-resources/native/equaxis-native`；
   - `electron-builder` 调用 `@electron/universal` 分别打包 `x64` 与 `arm64` `.app` 时，会检测 `Contents/Resources/native/equaxis-native` 的 Mach-O 头，确认其已同时包含 `x86_64` 与 `arm64`（`isUniversalMachO`）后无损保留并生成统一通用 `.app`、`.dmg` 与 `.zip`。
3. **跨架构二进制防错配与 Prebuild 瘦身门禁（`desktop/scripts/stage-package.mjs`）**：
   - 支持 `--target-arch <x64|arm64|universal>`、`--target-platform <win32|darwin|linux>` 与 `--native-bin <path>`（及环境变量 `EQUAXIS_TARGET_ARCH` / `EQUAXIS_NATIVE_BIN`），默认无参调用与既有本地开发流程 100% 向后兼容；
   - 内置轻量 PE/COFF（`0x8664` vs `0xAA64`）、Mach-O（单架构与 `0xCAFEBABE` Fat Header）及 ELF（`62` vs `183`）头校验，严禁将 `x64` 原生二进制误打入 `arm64` 或 `universal` 安装包，并按目标平台与架构清理无关原生 prebuilds 减小包体。

---

## 五、客户端增量自动更新校验、验签与安装闭环

客户端核心逻辑拆分为四个高内聚模块协同完成检查、验签与一键安装升级：

- [`desktop/src/main/auto-updater.ts`](../desktop/src/main/auto-updater.ts)：核心 SemVer 校验、可信源防 SSRF 与 `.blockmap` 增量下载重组；
- [`desktop/src/main/updater-channel.ts`](../desktop/src/main/updater-channel.ts)：`stable` / `beta` 发布通道解析与无正式版回退控制（`buildNoReleaseUpdateCheckResult`）；
- [`desktop/src/main/updater-signature.ts`](../desktop/src/main/updater-signature.ts)：支持 Ed25519 / Minisign 清单验签及基于 OS 的安装器代码签名校验（Windows Authenticode 证书指纹/主体约束、macOS Developer Team ID 校验）；
- [`desktop/src/main/updater-installer.ts`](../desktop/src/main/updater-installer.ts)：执行 `verifyStagedUpdateFile` + `verifyInstallerCodeSignature` 双重门禁后生成脱离进程安装计划（Windows NSIS 静默/向导升级、macOS `.zip`/`.dmg` 替换、Linux AppImage 原子替换）并安全退出重启（`executeStagedUpdateInstall`）。

核心安全设计要点：

1. **发布通道解析（`stable` / `beta`）**：
   - `stable` 通道读取 `latest.yml` / `latest-mac.yml` / `latest-linux.yml`，严格拒绝任何带 prerelease 后缀（如 `-beta.1`、`-rc.1`）的版本；当仓库尚未发布正式版时优雅返回无可用更新而不是向用户抛出 404；
   - `beta` 通道读取 `beta.yml` / `beta-mac.yml` / `beta-linux.yml`（按需回退预发布 Tag 列表），放行正式版与 `-beta.*` / `-rc.*` 预发布版本。
2. **严格 SemVer 2.0.0 与防降级门禁**：
   - `parseStrictSemVer` 拒绝前导零、控制字符及路径穿越字符串；
   - `assertNoDowngrade` 严格按 SemVer 2.0.0 优先级比较，任何低于当前运行版本的远程元数据直接抛出 `ERR_DOWNGRADE_BLOCKED` 阻断，防范回滚降级攻击（Rollback Attack）。
3. **可信源与逐跳抗 SSRF（`validateTrustedUpdateUrl` + `fetchTrustedResource`）**：
   - 仅允许 `https:` 协议（标准端口 443），禁止嵌入用户名/密码、禁止 IP 字面量及 `.local`/`.internal`/`localhost`；
   - 仅放行 `github.com/6Riemann9/equaxis-agent/releases/...`、`api.github.com/repos/6Riemann9/equaxis-agent/releases...` 与 GitHub 官方 CDN（`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`github-releases.githubusercontent.com`）；
   - 每次连接及每个 HTTP 30x 重定向跳均执行 `redirect: "manual"` 拦截与 `assertPublicDnsResolution` 公网 IP 校验（拦截 `10/8`、`127/8`、`169.254/16`、`172.16/12`、`192.168/16`、`::1`、`fc00::/7`、`::ffff:<private>` 等内网与云元数据地址）。
4. **双摘要、签名校验与分块增量 Diff**：
   - 解析 `latest*.yml` 时拦截 `url`/`path` 中的目录穿越并校验 `sha512` 格式；
   - 若本地存在基线安装包与 `.blockmap`，通过 `parseBlockmap` 与 `planDifferentialBlocks` 比对块级指纹，仅通过 HTTP `Range` 拉取发生变更的字节区间；
   - 每一个下载分块必须先通过 `computeBlockChecksum` 块校验（否则抛出 `ERR_DELTA_BLOCK_MISMATCH`），重组完成后再对整包执行 `crypto.timingSafeEqual` 的 **SHA-512（`latest*.yml`）+ SHA-256（`SHA256SUMS.txt`）+ 文件字节大小** 三重核验，并在安装前由 `updater-signature.ts` 验证代码签名/发布者身份，未全部通过前绝不落盘覆盖或拉起安装。

---

## 六、发布门禁与故障回滚机制

### 1. 三阶段发布门禁（`desktop/scripts/verify-release-signing.mjs`）

- **静态门禁（本地与 PR / Tag 验证期运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode static [--tag v1.5.0]
  ```
  动态读取 `desktop/package.json` 版本号并检查三端版本对齐（及可选 `--tag` 核心语义版本对齐）、`CHANGELOG.md` 规范日期条目（`verifyChangelogForTag`）、`desktop/package.json` 的 Win `x64`/`arm64`、`verifyUpdateCodeSignature`、macOS `universal` + `hardenedRuntime`、Linux `AppImage`、GitHub `publish` 通道，以及 `.github/workflows/release.yml` 顶层只读权限、签名分流硬门禁、CycloneDX SBOM 生成、`actions/attest-build-provenance@v2` 与 `npm publish --provenance` 配置。
- **签名分流门禁（`build-desktop` 打包前运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode signing-gate --tag "$RELEASE_TAG" --platform "$RUNNER_OS"
  ```
  对 `vX.Y.Z` 正式稳定 Tag 执行 fail-closed 凭据核验（缺失即退出码 `1` 中止构建）；对 `vX.Y.Z-rc.N` 或无 Tag 演练输出 `[signing-audit]` 审计告警并放行降级打包。
- **发布态门禁（`publish-release` 上传 GitHub Release 前运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode release --dir release-assets --tag v1.5.0 --require-signed
  ```
  核验三端全量安装包、5 路 native 二进制、npm tarball、`equaxis-agent-<ver>.cdx.json` 与 `equaxis-desktop-<ver>.cdx.json` 规范 CycloneDX 1.5 SBOM、`latest*.yml`（含 Windows 和 Linux 双架构校验）、`*.blockmap` 与 `SHA256SUMS.txt` 的一致性，任一文件缺失或 1 字节被篡改立即中止发布。

### 2. 故障回滚流程

- **客户端侧防降级与回退**：客户端自动更新器不允许远程 `latest*.yml` 静默降级至旧版本号；若当前已启动版本发生异常，本地保留 `lastKnownGoodVersion` 状态记录，由用户或运维通过官方已校验安装包显式回装，或等待新版本递增补丁推送。
- **服务端发布撤回与热修补**：
  1. 若某一正式 Release 发现严重缺陷，首先在 GitHub Releases 将该版本标记为 `Pre-release` 或撤回 `latest*.yml` 指向（防止 `stable` 通道继续拉取），同时保留原 Tag 审计记录；
  2. 基于 `main` 修复问题后使用 `npm run release:bump -- <next-patch>` 递增 SemVer（如 `1.5.1`），确保版本号严格大于已发布问题版本；
  3. 推送新 Tag 触发完整 `release.yml` 门禁重新构建、签名、生成新 `latest*.yml` 与 `SHA256SUMS.txt`，客户端即可通过递增 SemVer 安全完成自动修复升级。

---

## 七、`v1.5.0` 发版预检 SOP 与三端实测检查表

> 在签发或复验 `v1.5.0`（或后续 `v1.5.x` / 预发布演练 `v1.5.x-rc.1`）Tag 前，按下列流程完成全链路本地门禁与三端安装升级实测。

### 1. 发版前置条件（Pre-flight）

1. 确认 `main` 已对齐三端版本号（`package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml` 及其锁文件均为目标版本 `1.5.0`），`.pi/settings.json` 不含个人默认 `defaultProvider` / `defaultModel`，且 `CHANGELOG.md` 顶部已包含带日期的 `## [1.5.0] - 2026-12-06` 小节。
2. 在本地基线验证全部门禁通过：
   ```bash
   npm run check
   npm test
   npm run eval:bench -- --json
   npm run test:protocols
   node --test tests/ci-workflows.test.mjs tests/bump-version.test.mjs
   node desktop/scripts/verify-release-signing.mjs --mode static --tag v1.5.0
   npm run desktop:test
   ```
3. 确认 `scripts/equaxis.mjs` 在 Git 索引中的权限模式为 `100755`（`git ls-files --stage scripts/equaxis.mjs`）。

### 2. 发版执行步骤（SOP）

1. **阶段 A：预发布演练（如 `v1.5.0-rc.1`）**
   - 基于目标 `main` commit 打附注 Tag 并推送：`git tag -a v1.5.0-rc.1 -m "release: v1.5.0-rc.1" && git push origin v1.5.0-rc.1`（或通过 `workflow_dispatch` 触发并按需勾选 `skip_macos`）。
   - 观察 `release.yml` 完成：`verify-and-pack` 校核核心版本一致；未注入证书时 `build-desktop` 输出 `::warning::[signing-audit]` 降级为 unsigned 资产；`publish-release` 自动创建带 **Pre-release** 标记的 Release，`publish-npm` 自动跳过。
2. **阶段 B：三端安装、首次启动与完整性复核**
   - 在 Windows `x64`、Windows `arm64`、macOS `universal`（Apple Silicon + Intel）与 Linux `x64` 测试机下载资产，先离线核验 `SHA256SUMS.txt` 全量一致，再执行安装与首次启动检查（见下表）。
3. **阶段 C：正式签名 Secret 就绪与 `v1.5.0` 正式发版**
   - 在 GitHub 的 `release` 环境完整配置第三节所列的 Windows 证书、macOS 证书与 Apple 公证凭据。
   - 推送正式稳定 Tag `v1.5.0`，验证：
     - `build-desktop` 硬门禁通过，Windows `Get-AuthenticodeSignature` 与 macOS `codesign`/`spctl`/`stapler` 均绿灯通过（无 `[signing-audit]` 降级告警）；
     - `publish-release` 携带 `--require-signed` 通过门禁并发布非 Pre-release 的 GitHub Release `v1.5.0`；
     - `publish-npm` 通过 npm OIDC Trusted Publishing（或 `NPM_TOKEN`）发布 `equaxis-agent@1.5.0`（含 `--provenance`）；
     - 在桌面端验证通过更新通道升级、签名核验及重启无缝接管（参考 [WINDOWS_REGRESSION_MATRIX.md](./WINDOWS_REGRESSION_MATRIX.md) 完成 Windows 专项核对）。

### 3. 三端安装包实测检查表（`1.5.0`）

| 平台与目标产物 | 安装与签名/公证核验 | 首次启动与核心能力实测 | 增量更新与防降级实测 |
|---|---|---|---|
| **Windows `x64`**<br>`Equaxis-Desktop-1.5.0-win-x64-setup.exe`<br>`Equaxis-Desktop-1.5.0-win-x64.zip` | - `SHA256SUMS.txt` 校验通过<br>- NSIS 向导自定义目录安装无报错<br>- 正式 Tag 通过 `Get-AuthenticodeSignature` | - 首次冷启动进入工作台无白屏/报错<br>- `equaxis-native.exe` 识别为 `x64`（PE `0x8664`）<br>- 文件索引、Git Diff、终端 PTY 与 AppContainer 零网络沙箱正常 | - `latest.yml` 含 `x64` 与 `arm64` 双条目<br>- `.blockmap` 增量下载与 SHA-256/SHA-512 校验通过<br>- `verifyUpdateCodeSignature` 与 `updater-signature.ts` 发布者匹配 |
| **Windows `arm64`**<br>`Equaxis-Desktop-1.5.0-win-arm64-setup.exe`<br>`Equaxis-Desktop-1.5.0-win-arm64.zip` | - `SHA256SUMS.txt` 校验通过<br>- ARM64 原生设备安装无 x64 模拟报错<br>- 正式 Tag 通过 Authenticode 签名 | - 首次启动正常，进程架构为 `ARM64`<br>- `equaxis-native.exe` 识别为 `arm64`（PE `0xAA64`）<br>- Windows AppContainer / Restricted Token 沙箱执行正常 | - 自动更新精确选中 `-win-arm64-setup.exe`（未误拉 x64）<br>- 差分重构与应用内重启更新生效正常 |
| **macOS `universal`**<br>`Equaxis-Desktop-1.5.0-mac-universal.dmg`<br>`Equaxis-Desktop-1.5.0-mac-universal.zip` | - `SHA256SUMS.txt` 校验通过<br>- DMG 拖拽至 `/Applications` 启动正常<br>- 正式 Tag 通过 `codesign --verify --deep --strict`、`spctl` 与 `stapler` | - `lipo -archs` 确认主程序与 `equaxis-native` 均含 `x86_64 arm64`<br>- Apple Silicon 与 Intel 均可无 Rosetta 原生启动<br>- Seatbelt 沙箱与终端 PTY 正常 | - `latest-mac.yml` 指向 `-mac-universal.zip`<br>- 增量更新、Team ID 校验与重启替换 `.app` 成功<br>- 降级回退至旧版本被 `ERR_DOWNGRADE_BLOCKED` 阻断 |
| **Linux `x64`**<br>`Equaxis-Desktop-1.5.0-linux-x64.AppImage` | - `SHA256SUMS.txt` 校验通过<br>- `chmod +x` 后可直接运行（含 FUSE / `--appimage-extract` 兼容检查） | - 首次启动主窗口与本地 Bridge 正常<br>- `equaxis-native` 识别为 `x86_64` ELF<br>- `bwrap` 沙箱与 `scripts/equaxis.mjs`（`100755`）CLI 正常 | - `latest-linux.yml` 校验通过<br>- 更新下载、SHA-256/SHA-512 校验与 AppImage 替换重启正常 |

---

## 八、CycloneDX 1.5 SBOM 生成、校核与 SLSA 来源证明核验

Equaxis 为每个发行版本同时产生物料清单（CycloneDX 1.5 JSON SBOM）与基于 GitHub OIDC / Sigstore 的构建来源证明（SLSA Build Provenance），确保二进制安装器与 npm 分发包的成分和构建来源均可独立密码学核验。

### 1. 本地生成与防篡改校验 CycloneDX 1.5 SBOM（`scripts/generate-sbom.mjs`）

`scripts/generate-sbom.mjs` 为零外部依赖纯 Node ESM 实现，先核对根仓 `package.json`、`desktop/package.json` 与 `crates/equaxis-native/Cargo.toml`（含对应锁文件）三端版本号对齐，再确定性生成合规 CycloneDX 1.5 JSON SBOM 并扫描拦截任何本机绝对路径或凭据片段：

- **`equaxis-agent-<version>.cdx.json`（`--target npm`）**：基于根 `package.json` 与 `package-lock.json`，覆盖 `equaxis-agent` 全量 `pkg:npm/...` 组件（scoped 包规范编码为 `%40`）、SHA-512 摘要与完整依赖边图。
- **`equaxis-desktop-<version>.cdx.json`（`--target desktop`）**：桌面聚合 SBOM，汇聚 `desktop/package.json` + `desktop/package-lock.json`（`pkg:npm/...`）、内嵌 `equaxis-agent` 生产运行时依赖，以及 `crates/equaxis-native/Cargo.toml` + `Cargo.lock` 全量 Rust 依赖树（`pkg:cargo/...` PURL 与 SHA-256 checksum，保留多版本 crate 无 `bom-ref` 冲突）。

常用命令：

```bash
# 1. 在指定目录确定性生成 npm 与 desktop 两份 CycloneDX 1.5 SBOM
node scripts/generate-sbom.mjs --target all --out-dir release-assets --json

# 2. 单独生成 npm 或 desktop 聚合 SBOM
node scripts/generate-sbom.mjs --target npm --out-dir release-assets
node scripts/generate-sbom.mjs --target desktop --out-dir desktop/release

# 3. 对照当前仓库锁文件执行完整性、防泄漏与防篡改校核（任意字节篡改立即非零退出）
node scripts/generate-sbom.mjs --verify release-assets/equaxis-agent-1.5.0.cdx.json --json
node scripts/generate-sbom.mjs --verify release-assets/equaxis-desktop-1.5.0.cdx.json --json
```

### 2. GitHub Releases 构建来源证明核验（`gh attestation verify`）

`publish-release` 阶段会在 `SHA256SUMS.txt` 与 `--mode release` 门禁通过后，使用 `actions/attest-build-provenance@v2` 为桌面安装包、Native 二进制、npm tarball 与 `.cdx.json` SBOM 签发 GitHub Build Provenance。下载发布资产后，推荐按以下顺序执行完整验证：

```bash
# 步骤 1：先离线校验全量 SHA-256 摘要（含 .cdx.json SBOM）
sha256sum -c SHA256SUMS.txt

# 步骤 2：使用 GitHub CLI 核验构建来源证明确实由本仓库官方 release workflow 签发
gh attestation verify Equaxis-Desktop-1.5.0-win-x64-setup.exe -R 6Riemann9/equaxis-agent
gh attestation verify Equaxis-Desktop-1.5.0-mac-universal.dmg -R 6Riemann9/equaxis-agent
gh attestation verify Equaxis-Desktop-1.5.0-linux-x64.AppImage -R 6Riemann9/equaxis-agent
gh attestation verify equaxis-agent-1.5.0.tgz -R 6Riemann9/equaxis-agent
gh attestation verify equaxis-agent-1.5.0.cdx.json -R 6Riemann9/equaxis-agent
gh attestation verify equaxis-desktop-1.5.0.cdx.json -R 6Riemann9/equaxis-agent

# 离线环境可预先拉取 attestation bundle（*.jsonl）后通过 --bundle 离线验签
gh attestation verify Equaxis-Desktop-1.5.0-linux-x64.AppImage -R 6Riemann9/equaxis-agent --bundle provenance.jsonl
```

### 3. npm 分发包来源证明与注册表签名核验（`npm audit signatures`）

正式稳定 Tag 发布时，`publish-npm` 作业通过 job 级 OIDC 权限 `id-token: write` 执行 `npm publish release-assets/equaxis-agent-*.tgz --provenance --access public`：

```bash
# 在安装了 equaxis-agent 的项目目录下核验 npm 注册表签名与 SLSA Provenance 证明
npm audit signatures

# 查看已发布包的 dist.attestations 元数据
npm view equaxis-agent@1.5.0 dist.attestations --json
```

> [!NOTE]
> `publish-npm` 默认使用 npm OIDC Trusted Publishing（由 GitHub Actions `id-token: write` 自动换取短期凭据），也可在配置仓库 Secret `NPM_TOKEN` 后兼容执行；两种路径均强制附带 `--provenance` 生成构建来源证明。

---

## 九、依赖安全审计、分发范围与兼容边界

为避免将研发/打包工具链告警与最终用户安装产物的真实运行时暴露面混淆，Equaxis 将依赖审计按**实际分发载体**分层核验（由 [`.github/workflows/security.yml`](../.github/workflows/security.yml) 定期执行高危阻断审计，本地发版核对同步覆盖全量严重度）：

### 1. 分发载体与运行时依赖边界

| 审计作用域 | 实际分发产物 / 运行时 | `audit` 全量 / `--omit=dev` 结果 | 处置结论与约束原因 |
|---|---|---|---|
| **根仓 `equaxis-agent`**（`package.json` / `package-lock.json`） | npm tarball（`npm pack --dry-run`: 1,085 文件，仅静态源码与 `.pi/extensions/`，不含 `node_modules/`）及安装时生产依赖；亦作为 Desktop `extraResources/runtime` 的 `npm ci --omit=dev` 依赖树 | 全量 **3**（1 low, 2 moderate, 0 high, 0 critical）；`--omit=dev` 同为 **3**（157 prod + 2 dev） | **暂不强制改写上游精确锁**：`minimatch@11.0.9`（`GHSA-3924-r96c-gp9w`, low）与 `semver@7.8.5`（`GHSA-rfgr-cjwv-66j6`, moderate, range ReDoS）均由 `@earendil-works/pi-coding-agent@1.8.0` 上游精确固定；`npm audit fix --force` 会回退至 `1.7.0`，违反 `check-pi-versions.mjs --strict-lockfile`（强制 `1.8.0`）。待上游 Pi 新版升级后通过 `bump-pi` 协同消解；当前运行时不将未校验远端网络输入直接传入 `semver.Range` |
| **桌面端 `@equaxis/desktop`**（`desktop/package.json` / `desktop/package-lock.json`） | Electron `app.asar` 仅打入编译产物 `dist/**/*` 与 `package.json`（见 `desktop/scripts/stage-package.mjs`），不包含 `desktop/node_modules` 中的构建工具 | 全量 **12**（12 moderate, 0 high, 0 critical）；**`--omit=dev` 为 0 漏洞**（129 生产依赖全绿） | **仅研发/打包期依赖，不入终包**：12 条告警全部来自 `devDependencies` 中的 `electron-builder@^26.18.1` 构建链（`app-builder-lib`、`@electron/asar`、`@electron/universal`、`dmg-builder`、`electron-winstaller`、`glob`、`minimatch`、`rimraf`、`semver@7.7.4`、`temp`）；`npm audit fix --force` 会降级至 `electron-builder@25.1.0` 并破坏 Electron 45 / Universal 构建，故禁止降级 |
| **桌面原生引擎 `equaxis-native`**（`crates/equaxis-native/Cargo.lock`） | 5 路矩阵编译的独立二进制 `equaxis-native(.exe)` | `Cargo.lock` 锁定 64 个 crate（由 `security.yml` 执行 `cargo audit` 与 `cargo deny`） | 本地无 `cargo-audit`/`cargo-deny` 二进制时由 CI `security.yml` 强制门禁；打包布局通过 `verify-packaged-layout.mjs --skip-dist` 与 `verify-release-signing.mjs --mode static` 校核 |
| **内置上游参考目录 `.pi/extensions/vendor/my-pi-setup/`** | 仅作为参考扩展源码随根仓保存，运行时由根仓 `node_modules`（Pi `1.8.0`）托管执行 | 独立 `package-lock.json` 含 19 条历史锁定告警（含 2 critical, 11 high） | 该子目录自带锁文件**不参与**根仓 `npm ci`、`extraResources/runtime` 安装或 Electron `app.asar` 打包；运行兼容扩展时实际解析根仓 `@earendil-works/pi-coding-agent@1.8.0` |

### 2. CycloneDX 1.5 SBOM 成分范围校核

- **`equaxis-agent-<version>.cdx.json`（`--target npm`）**：覆盖根 `package-lock.json` 共 **157** 组件（其中 `155` 运行时/生产组件，`2` 研发工具组件如 `typescript`、`typescript-language-server` 已通过属性 `equaxis:npm:dev=true` 显式标出）。
- **`equaxis-desktop-<version>.cdx.json`（`--target desktop`）**：聚合 **880** 组件（`816` npm + `64` Cargo；含 `npm-runtime` 纯生产树与 `cargo-lock` 共 `344` 运行时组件，以及 `536` 标记为 `equaxis:npm:dev=true` 的桌面端构建/测试工具依赖，确保审计工具与合规检查可按 `equaxis:npm:dev` 与 `equaxis:origin` 精确剔除构建期噪音）。
- 本地发版前核验命令：

```bash
npm audit --omit=dev --audit-level=high
npm --prefix desktop audit --omit=dev
node scripts/generate-sbom.mjs --target all --out-dir release-assets --json
node desktop/scripts/verify-packaged-layout.mjs --skip-dist
node desktop/scripts/verify-release-signing.mjs --mode static --tag v1.5.0
```
