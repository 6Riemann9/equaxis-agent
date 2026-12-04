# Equaxis 1.0 发布工程与签名更新指南

> 关联文档：[SECURITY_AUDIT_REPORT.md](./SECURITY_AUDIT_REPORT.md) · [SANDBOX.md](./SANDBOX.md) · 工作流配置：[`.github/workflows/release.yml`](../.github/workflows/release.yml)

本文档定义 Equaxis Desktop 与 CLI/Native 引擎面向 v1.0+ 的三端多架构构建矩阵、代码签名与 Apple 公证 Secret 配置、macOS Universal 合成流水线、CycloneDX 1.5 SBOM 与 SLSA 构建来源证明（Provenance）、GitHub Releases 增量自动更新校验机制以及发布门禁与故障回滚流程。

---

## 一、三端多架构构建矩阵与产物清单

每次推送 `v*.*.*` Tag 或手动触发 `workflow_dispatch` 时，[`.github/workflows/release.yml`](../.github/workflows/release.yml) 按以下四阶段执行：

1. **`verify-and-pack`**（`ubuntu-latest`）：
   - 核验根仓 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml` 三端版本号完全一致，且与发布 Tag 匹配（对于 `vX.Y.Z-rc.N` 等预发布 Tag，自动剥离 `-prerelease` 后核验核心语义版本与三端清单一致）；
   - 运行 `npm run check`、`npm test`、`npm run eval:bench -- --json`、`npm run test:protocols` 与 `node desktop/scripts/verify-release-signing.mjs --mode static [--tag <tag>]`；
   - 打包 npm tarball（`equaxis-agent-<version>.tgz`），并调用 `node scripts/generate-sbom.mjs --target npm --out-dir release-assets` 生成 npm CycloneDX 1.5 SBOM（`equaxis-agent-<version>.cdx.json`）且经 `--verify` 校核后一并上传至 `release-npm-tarball` artifact。
2. **`build-native`**（4 路并行矩阵）：

| 平台 | 构建机 | Rust Target | 产出二进制名称 | 说明 |
|---|---|---|---|---|
| Linux `x64` | `ubuntu-latest` | `x86_64-unknown-linux-gnu` | `equaxis-native-linux-x64` | 跑全量 `cargo test` 后 release 构建 |
| Windows `x64` | `windows-latest` | `x86_64-pc-windows-msvc` | `equaxis-native-windows-x64.exe` | 跑全量 `cargo test` 后 release 构建 |
| Windows `arm64` | `windows-latest` | `aarch64-pc-windows-msvc` | `equaxis-native-windows-arm64.exe` | 执行 `cargo check --tests` 校验编译后交叉构建 |
| macOS `universal` | `macos-latest` | `aarch64-apple-darwin` + `x86_64-apple-darwin` | `equaxis-native-macos-universal` | 双架构分别编译并用 `lipo -create` 合并 |

3. **`build-desktop`**（4 路并行打包矩阵，配置源位于 [`desktop/package.json`](../desktop/package.json)）：
   - 在各平台完成安装包构建后，调用 `node scripts/generate-sbom.mjs --target desktop --out-dir desktop/release` 确定性生成并 `--verify` 校核桌面聚合 CycloneDX 1.5 SBOM（`equaxis-desktop-<version>.cdx.json`，汇聚 Desktop npm、内嵌运行时及 `equaxis-native` Cargo 依赖），随安装器与更新元数据一并上传。

| 平台/架构 | NPM 脚本 | 生成安装器与分发包 | 自动更新元数据与差分块 |
|---|---|---|---|
| Windows `x64` | `dist:win:x64` | `Equaxis-Desktop-<ver>-win-x64-setup.exe`、`Equaxis-Desktop-<ver>-win-x64.zip` | `latest.yml`、`*.exe.blockmap` |
| Windows `arm64` | `dist:win:arm64` | `Equaxis-Desktop-<ver>-win-arm64-setup.exe`、`Equaxis-Desktop-<ver>-win-arm64.zip` | `latest.yml`、`*.exe.blockmap` |
| macOS `universal` | `dist:mac` | `Equaxis-Desktop-<ver>-mac-universal.dmg`、`Equaxis-Desktop-<ver>-mac-universal.zip` | `latest-mac.yml`、`*.zip.blockmap` |
| Linux `x64` | `dist:linux` | `Equaxis-Desktop-<ver>-linux-x64.AppImage` | `latest-linux.yml`（blockmap 内嵌于 AppImage） |

4. **`publish-release` & `publish-npm`**：
   - `release.yml` **顶层严格保持 `permissions: { contents: read }` 最小权限**，仅在发布 job 级授予必需写权限：`publish-release` 声明 `contents: write`、`id-token: write`、`attestations: write`；`publish-npm` 声明 `contents: read`、`id-token: write`；
   - 将各平台工件下载至独立子目录避免 Windows `x64`/`arm64` 的 `latest.yml` 相互覆盖，并在发布前自动合并为统一的多架构 `latest.yml`，同时核验各矩阵产出的 `.cdx.json` SBOM 字节级完全一致；
   - 提取 `CHANGELOG.md` 发布说明时优先匹配 `## [<tag_ver>]`，若预发布 Tag（如 `1.0.0-rc.1`）未单列小节则自动回退提取核心版 `## [1.0.0]`；
   - 对全部发布资产（tarball、4 路 native 二进制、安装器、`.blockmap`、`latest*.yml`、全部 `.cdx.json` SBOM）生成全量 `SHA256SUMS.txt`；
   - 执行 `node desktop/scripts/verify-release-signing.mjs --mode release --dir release-assets --tag "$TAG"` 发布态门禁（含 `.cdx.json` SBOM 与 `SHA256SUMS.txt` 完整核验）后，调用 `actions/attest-build-provenance@v2` 对桌面安装包、4 路原生二进制、npm tarball 及 SBOM 签发 GitHub SLSA Build Provenance 来源证明，随后上传至 GitHub Releases；当 Tag 包含 `-`（如 `v1.0.0-rc.1`、`v1.0.0-beta.1`）时自动附加 `--prerelease` 标记；
   - `publish-npm` 仅在正式稳定 Tag（不包含 `-`）且配置了 `NPM_TOKEN` 时以 `--provenance --access public` 推送 npm 包，避免预发布 `-rc` 提前占用正式版本号。

---

## 二、代码签名与 Apple 公证 Secret 配置

### 1. Repository Secrets 清单

在 GitHub 仓库 `Settings -> Secrets and variables -> Actions` 按平台配置（正式稳定 Tag `vX.Y.Z` 发布前必须完整就绪）：

| Secret 名称 | 适用平台 | 稳定 Tag 强制性 | 用途说明 |
|---|---|---|---|
| `WIN_CSC_LINK` | Windows (`x64`/`arm64`) | **强制**（或企业凭据） | Authenticode 代码签名证书（`.pfx`/`.p12` Base64 或安全 URL） |
| `WIN_CSC_KEY_PASSWORD` | Windows (`x64`/`arm64`) | **强制**（与 `WIN_CSC_LINK` 成对） | Windows 代码签名证书密码 |
| `CSC_LINK` | macOS (`universal`) | **强制** | Apple Developer ID Application 证书（`.p12` Base64） |
| `CSC_KEY_PASSWORD` | macOS (`universal`) | **强制**（与 `CSC_LINK` 成对） | `CSC_LINK` 证书密码 |
| `APPLE_API_KEY` | macOS 公证（推荐） | **二选一强制**（与 `APPLE_ID` 组互斥） | App Store Connect API `.p8` 私钥内容或路径（需配合 Key ID 与 Issuer） |
| `APPLE_API_KEY_ID` | macOS 公证（推荐） | 与 `APPLE_API_KEY` 配套 | App Store Connect API Key ID |
| `APPLE_API_ISSUER` | macOS 公证（推荐） | 与 `APPLE_API_KEY` 配套 | App Store Connect Issuer UUID |
| `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | macOS 公证（备选） | **二选一强制**（三项必须同时齐全） | Apple ID 账户与 App 专用密码方式公证（`notarytool`） |
| `NPM_TOKEN` | npm 发布 | 可选 | 仅正式稳定 Tag 配置后自动触发 `npm publish --provenance` |

> [!IMPORTANT]
> **稳定 Tag 前强制签署 Secret 核对清单（`v1.0.0` 正式发版闸门）**：
> - Windows：`WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD`（或完整 Azure Trusted Signing / DigiCert KeyLocker 企业凭据）均已写入仓库 Secrets 且非空；禁止复用 macOS `CSC_LINK` 替代 `WIN_CSC_LINK`。
> - macOS：`CSC_LINK` + `CSC_KEY_PASSWORD`（Developer ID Application）已写入，且公证凭据（`APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`，或 `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`）完整就绪。
> - 本地/预检验证：注入临时测试环境变量后执行 `node desktop/scripts/verify-release-signing.mjs --mode signing-gate --tag v1.0.0 --platform Windows` 与 `--platform macOS` 均返回 `OK`。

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

### 1. 三阶段发布门禁（`desktop/scripts/verify-release-signing.mjs`）

- **静态门禁（本地与 PR / Tag 验证期运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode static [--tag v1.0.0-rc.1]
  ```
  动态读取 `desktop/package.json` 版本号并检查三端版本对齐（及可选 `--tag` 核心语义版本对齐）、`desktop/package.json` 的 Win `x64`/`arm64`、`verifyUpdateCodeSignature`、macOS `universal` + `hardenedRuntime`、Linux `AppImage`、GitHub `publish` 通道，以及 `.github/workflows/release.yml` 顶层只读权限、签名分流硬门禁、CycloneDX SBOM 生成、`actions/attest-build-provenance@v2` 与 `npm publish --provenance` 配置。
- **签名分流门禁（`build-desktop` 打包前运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode signing-gate --tag "$RELEASE_TAG" --platform "$RUNNER_OS"
  ```
  对 `vX.Y.Z` 正式稳定 Tag 执行 fail-closed 凭据核验（缺失即退出码 `1` 中止构建）；对 `vX.Y.Z-rc.N` 或无 Tag 演练输出 `[signing-audit]` 审计告警并放行降级打包。
- **发布态门禁（`publish-release` 上传 GitHub Release 前运行）**：
  ```bash
  node desktop/scripts/verify-release-signing.mjs --mode release --dir release-assets --tag v1.0.0-rc.1
  ```
  核验三端全量安装包、4 路 native 二进制、npm tarball、`equaxis-agent-<ver>.cdx.json` 与 `equaxis-desktop-<ver>.cdx.json` 规范 CycloneDX 1.5 SBOM、`latest*.yml`（含 Windows `x64`+`arm64` 双架构校验）、`*.blockmap` 与 `SHA256SUMS.txt` 的 100% 一致性，任一文件缺失或 1 字节被篡改立即中止发布。

### 2. 故障回滚流程

- **客户端侧防降级与回退**：客户端自动更新器不允许远程 `latest*.yml` 静默降级至旧版本号；若当前已启动版本发生异常，本地保留 `lastKnownGoodVersion` 状态记录，由用户或运维通过官方已校验安装包显式回装，或等待新版本递增补丁推送。
- **服务端发布撤回与热修补**：
  1. 若某一正式 Release 发现严重缺陷，首先在 GitHub Releases 将该版本标记为 `Pre-release` 或撤回 `latest*.yml` 指向（防止 `stable` 通道继续拉取），同时保留原 Tag 审计记录；
  2. 基于 `main` 修复问题后递增 SemVer（如 `v1.0.1`），确保版本号严格大于已发布问题版本；
  3. 推送新 Tag 触发完整 `release.yml` 门禁重新构建、签名、生成新 `latest*.yml` 与 `SHA256SUMS.txt`，客户端即可通过递增 SemVer 安全完成自动修复升级。

---

## 六、`v1.0.0-rc.1` → `v1.0.0-rc.2` 真实发版演练 SOP 与实测检查表

> 本节对应 Milestone 7（Issue #79 / #81）：在正式签发 `v1.0.0` 稳定 Tag 前，必须通过 `v1.0.0-rc.1` → `v1.0.0-rc.2` 预发布演练完整跑通打包、安装、首次启动与增量更新链路，并逐项记录实测结论。

### 1. 演练前置条件（Pre-flight）

1. 确认 `main` 已合并版本号统一 PR（`package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml` 均为 `1.0.0`）且 `CHANGELOG.md` 顶部已包含 `## [1.0.0]` 小节。
2. 在本地基线验证全部门禁通过：
   ```bash
   npm run check
   npm test
   node --test tests/ci-workflows.test.mjs
   node desktop/scripts/verify-release-signing.mjs --mode static --tag v1.0.0-rc.1
   npm --prefix desktop run typecheck
   npm --prefix desktop test
   ```
3. 确认 `scripts/equaxis.mjs` 在 Git 索引中的权限模式为 `100755`（`git ls-files --stage scripts/equaxis.mjs`）。

### 2. 演练执行步骤（SOP）

1. **阶段 A：签发并验证 `v1.0.0-rc.1` 预发布**
   - 基于目标 `main` commit 打附注 Tag 并推送：`git tag -a v1.0.0-rc.1 -m "release: v1.0.0-rc.1 预发布演练" && git push origin v1.0.0-rc.1`。
   - 观察 GitHub Actions `release.yml` 全绿完成：
     - `verify-and-pack` 通过 `1.0.0` 核心语义版本对齐校验；
     - `build-desktop` 若尚未注入签名证书，应打印 `::warning::[signing-audit]` 告警并降级产出 unsigned 安装包（不得阻塞 `-rc.1`）；
     - `publish-release` 回退提取 `CHANGELOG.md` 的 `## [1.0.0]` 说明，通过 `SHA256SUMS.txt` 与 `--mode release` 门禁后，创建带 **Pre-release** 标记的 GitHub Release `v1.0.0-rc.1`；
     - `publish-npm` 自动跳过（不向 npm 发布 `1.0.0`）。
2. **阶段 B：三端安装、首次启动与完整性复核**
   - 在 Windows `x64`、Windows `arm64`、macOS `universal`（Apple Silicon + Intel）与 Linux `x64` 测试机下载 `v1.0.0-rc.1` 资产，先离线核验 `SHA256SUMS.txt` 全量一致，再执行安装与首次启动检查（见下节检查表）。
3. **阶段 C：签发 `v1.0.0-rc.2` 并实测增量更新**
   - 在 `main` 合入演练修复或验证提交后推送 `v1.0.0-rc.2`（同样生成 GitHub Pre-release）。
   - 若部署或本地模拟 `beta` 通道元数据（`beta.yml` / `beta-mac.yml` / `beta-linux.yml` 指向 `1.0.0-rc.2` 及其 `.blockmap`），在已安装 `v1.0.0-rc.1` 的桌面端触发自动更新检查：
     - 验证 `beta` 通道正确识别 `1.0.0-rc.1 < 1.0.0-rc.2` 并触发 `.blockmap` HTTP `Range` 增量下载（仅拉取变更块）；
     - 验证 `stable` 通道拒收 `-rc.2`（`ERR_CHANNEL_MISMATCH`），且切回低版本时被 `ERR_DOWNGRADE_BLOCKED` 拦截；
     - 重启桌面端确认版本更新至新构建且历史会话/工作区配置无损保留。
4. **阶段 D：正式签名 Secret 就绪与 `v1.0.0` 正式发版**
   - 在 GitHub Repository Secrets 完整配置第二节所列的 Windows 证书与 macOS 证书 + Apple 公证凭据；
   - 执行签名硬门禁预检（或确认工作流不再输出降级告警）：
     - `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` 已注入；
     - `CSC_LINK` + `CSC_KEY_PASSWORD` + (`APPLE_API_KEY` 或 `APPLE_ID`+`APPLE_APP_SPECIFIC_PASSWORD`+`APPLE_TEAM_ID`) 已注入；
   - 推送正式稳定 Tag `v1.0.0`，验证：
     - `build-desktop` 硬门禁通过并生成已签名/已公证安装包（无 `[signing-audit]` 降级告警）；
     - GitHub Release `v1.0.0` 非 Pre-release，`publish-npm` 按需发布 `equaxis-agent@1.0.0`；
     - 在已安装 `v1.0.0-rc.2` 的设备通过 `stable` / `beta` 通道平滑升级到正式 `v1.0.0`。

### 3. 三端安装包实测检查表

| 平台与目标产物 | 安装与签名/公证核验 | 首次启动与核心能力实测 | `rc.1 → rc.2` 增量更新与防降级实测 | 实测结论 / 记录人 |
|---|---|---|---|---|
| **Windows `x64`**<br>`Equaxis-Desktop-1.0.0-win-x64-setup.exe`<br>`Equaxis-Desktop-1.0.0-win-x64.zip` | - [ ] `SHA256SUMS.txt` 校验通过<br>- [ ] NSIS 向导自定义目录安装无报错<br>- [ ] 正式 Tag 验证 Authenticode 签名与 SmartScreen 信任（rc 未签需记录预期提示） | - [ ] 首次冷启动进入工作台无白屏/报错<br>- [ ] `equaxis-native.exe` 识别为 `x64`（PE `0x8664`）<br>- [ ] 文件索引、Git Diff、终端 PTY 与 Windows 沙箱探针正常 | - [ ] `latest.yml` 含 `x64` 与 `arm64` 双条目<br>- [ ] `rc.1 → rc.2` 命中 `.blockmap` 增量下载与 SHA-256/SHA-512 校验<br>- [ ] 签名版验证 `verifyUpdateCodeSignature` 发布者匹配 | 待实测填写 |
| **Windows `arm64`**<br>`Equaxis-Desktop-1.0.0-win-arm64-setup.exe`<br>`Equaxis-Desktop-1.0.0-win-arm64.zip` | - [ ] `SHA256SUMS.txt` 校验通过<br>- [ ] ARM64 原生设备安装无 x64 模拟兼容报错<br>- [ ] 正式 Tag 验证 Authenticode 签名 | - [ ] 首次启动正常，进程架构为 `ARM64`<br>- [ ] `equaxis-native.exe` 识别为 `arm64`（PE `0xAA64`）<br>- [ ] Windows AppContainer / Restricted Token 沙箱执行正常 | - [ ] 自动更新精确选中 `-win-arm64-setup.exe`（未误拉 x64）<br>- [ ] `rc.1 → rc.2` 差分重构与重启生效正常 | 待实测填写 |
| **macOS `universal`**<br>`Equaxis-Desktop-1.0.0-mac-universal.dmg`<br>`Equaxis-Desktop-1.0.0-mac-universal.zip` | - [ ] `SHA256SUMS.txt` 校验通过<br>- [ ] DMG 拖拽至 `/Applications` 启动正常<br>- [ ] 正式 Tag 验证 `codesign --verify --deep --strict` 与 `spctl -a -vv` 公证通过 | - [ ] `lipo -archs` 确认主程序与 `equaxis-native` 均含 `x86_64 arm64`<br>- [ ] Apple Silicon 与 Intel 均可无 Rosetta 原生启动<br>- [ ] Seatbelt 沙箱与终端 PTY 正常 | - [ ] `latest-mac.yml` 指向 `-mac-universal.zip`<br>- [ ] `rc.1 → rc.2` 增量更新与重启替换 `.app` 成功<br>- [ ] 降级回退至旧版本被明确阻断 | 待实测填写 |
| **Linux `x64`**<br>`Equaxis-Desktop-1.0.0-linux-x64.AppImage` | - [ ] `SHA256SUMS.txt` 校验通过<br>- [ ] `chmod +x` 后可直接运行（含 FUSE / `--appimage-extract` 兼容检查） | - [ ] 首次启动主窗口与本地 Bridge 正常<br>- [ ] `equaxis-native` 识别为 `x86_64` ELF<br>- [ ] `bwrap` 沙箱与 `scripts/equaxis.mjs`（`100755`）CLI 正常 | - [ ] `latest-linux.yml` 校验通过<br>- [ ] `rc.1 → rc.2` 更新下载、SHA-256/SHA-512 校验与版本切换正常 | 待实测填写 |

---

## 七、CycloneDX 1.5 SBOM 生成、校核与 SLSA 来源证明核验

> 对应 Milestone 11（Issue #106）：Equaxis 为每个发行版本同时产生物料清单（CycloneDX 1.5 JSON SBOM）与基于 GitHub OIDC / Sigstore 的构建来源证明（SLSA Build Provenance），确保二进制安装器与 npm 分发包的成分和构建来源均可独立密码学核验。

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
node scripts/generate-sbom.mjs --verify release-assets/equaxis-agent-1.0.0.cdx.json --json
node scripts/generate-sbom.mjs --verify release-assets/equaxis-desktop-1.0.0.cdx.json --json
```

### 2. GitHub Releases 构建来源证明核验（`gh attestation verify`）

`publish-release` 阶段会在 `SHA256SUMS.txt` 与 `--mode release` 门禁通过后，使用 `actions/attest-build-provenance@v2` 为桌面安装包、Native 二进制、npm tarball 与 `.cdx.json` SBOM 签发 GitHub Build Provenance。下载发布资产后，推荐按以下顺序执行完整验证：

```bash
# 步骤 1：先离线校验全量 SHA-256 摘要（含 .cdx.json SBOM）
sha256sum -c SHA256SUMS.txt

# 步骤 2：使用 GitHub CLI 核验构建来源证明确实由本仓库官方 release workflow 签发
gh attestation verify Equaxis-Desktop-1.0.0-win-x64-setup.exe -R 6Riemann9/equaxis-agent
gh attestation verify Equaxis-Desktop-1.0.0-mac-universal.dmg -R 6Riemann9/equaxis-agent
gh attestation verify Equaxis-Desktop-1.0.0-linux-x64.AppImage -R 6Riemann9/equaxis-agent
gh attestation verify equaxis-agent-1.0.0.tgz -R 6Riemann9/equaxis-agent
gh attestation verify equaxis-agent-1.0.0.cdx.json -R 6Riemann9/equaxis-agent
gh attestation verify equaxis-desktop-1.0.0.cdx.json -R 6Riemann9/equaxis-agent

# 离线环境可预先拉取 attestation bundle（*.jsonl）后通过 --bundle 离线验签
gh attestation verify Equaxis-Desktop-1.0.0-linux-x64.AppImage -R 6Riemann9/equaxis-agent --bundle provenance.jsonl
```

### 3. npm 分发包来源证明与注册表签名核验（`npm audit signatures`）

正式稳定 Tag 发布时，`publish-npm` 作业通过 job 级 OIDC 权限 `id-token: write` 执行 `npm publish release-assets/equaxis-agent-*.tgz --provenance --access public`：

```bash
# 在安装了 equaxis-agent 的项目目录下核验 npm 注册表签名与 SLSA Provenance 证明
npm audit signatures

# 查看已发布包的 dist.attestations 元数据
npm view equaxis-agent@1.0.0 dist.attestations --json
```

> [!NOTE]
> 执行 `npm publish --provenance` 前需确保 GitHub Repository Secret `NPM_TOKEN` 已配置且根 `package.json` 的 `repository` 字段指向本仓库官方地址；若未配置 `NPM_TOKEN`，`publish-npm` 会干净跳过而不影响 GitHub Releases 资产与 `gh attestation` 来源证明发布。
