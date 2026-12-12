# Equaxis Desktop Windows 回归矩阵与 NSIS 真机签收规范

> 本文档定义 Equaxis Desktop 在 Windows 平台（x64 / ARM64）发版与日常回归的完整验证矩阵、自动化测试映射、ASAR 打包态与进程无泄漏门禁，以及发版前 NSIS 真机人工验证签收清单。

---

## 1. 矩阵正交维度总览

| 维度 | 取值集合 | 核心风险与重点关注 |
| :--- | :--- | :--- |
| **操作系统版本** | `Windows 10 (19045+)` / `Windows 11 (22H2/23H2/24H2)` | ConPTY 序列兼容性、Toast 通知与 `AppUserModelId`（AUMID）注册、Restricted Token + Job Object 沙箱行为、`Get-CimInstance` 进程探测（不依赖已废弃的 `wmic`） |
| **显示器 DPI 缩放** | `100%` / `125%` / `150%` / `200%` | 1920×1080 @ 150%（`workArea = 1280×672`）与高分屏 200% 下 `1440×920` 默认尺寸和 `1024×680` 最小尺寸动态钳制、多屏负坐标副屏边界、`display-metrics-changed` 实时重钳制 |
| **用户名与工作区路径** | `ASCII 标准路径` / `中文路径` / `带空格路径`（如 `C:\Users\中文 用户\My Workspace`） | Electron `app.asar.unpacked` 图标路径与 `reg.exe` AUMID 写入、Rust `equaxis-native.exe` UTF-8 路径扫描、`.cmd`/`.bat` 参数转义、Staging/Unpacked 布局校验 |
| **终端与沙箱 Shell** | `pwsh 7` / `Windows PowerShell 5.1` / `cmd` / `Git Bash` | 集成终端快捷键（有选区 `Ctrl+C` 复制 / 无选区透传 `^C`、`Ctrl+V` 粘贴）、ConPTY DSR/CPR 残留清理、PowerShell UTF-8 无 BOM 编码与 `& "path"` 调用适配、WSL `System32\bash.exe` stub 过滤、AST 权限分级 |
| **安装与运行态** | `打包 NSIS 安装态` / `打包便携态（zip / win-unpacked）` / `源码开发态（dev / bridge-server）` | `app.asar` + `app.asar.unpacked/dist/main/assets/*` 物理磁盘映射、`resources/native/equaxis-native.exe` 与 `resources/runtime` 自包含加载、NSIS 卸载脚本清理注册表 |
| **系统全局 Node** | `有系统全局 Node（PATH 含 node.exe/npm）` / `无系统全局 Node（纯净 Windows 宿主机）` | 无全局 `node` 时强制使用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 拉起 Pi RPC / Hub Daemon / ACP / Hooks / `runtime/scripts/equaxis.mjs`，禁止裸 `spawn("node" \| "npx" \| "npm.cmd")` |

---

## 2. 分维度回归矩阵与自动化覆盖映射

### 2.1 矩阵 A：Windows 10 / 11 × DPI 100% / 125% / 150% / 200% × 运行态

| 矩阵格子（OS × DPI × 运行态） | 验证内容与边界断言 | 自动化测试覆盖文件 | 真机签收关联项 |
| :--- | :--- | :--- | :--- |
| **Win 10/11 × 100% × 源码开发态** | `1440×920` 默认窗口居中、最小化 `(-32000, -32000)` 不污染 `window-bounds.json`、`desktop/build/icon.ico` 多帧渲染 | `desktop/tests/windows-desktop-shell.test.mjs`<br>`desktop/tests/app-icons.test.mjs`<br>`desktop/tests/e2e/electron-6-paths.spec.ts` | checklist §5.2, §5.3 |
| **Win 10/11 × 125% × 源码开发态 / 便携态** | 小屏高分 `workArea`（如 1080p@125% `1536×824`）下窗口不越界任务栏、字体/布局无裁切 | `desktop/tests/windows-desktop-shell.test.mjs` (`clampWindowBoundsToWorkArea`)<br>`desktop/tests/bundle-size.test.mjs` | checklist §5.3 |
| **Win 10/11 × 150% × 打包 NSIS / 便携态** | 1920×1080 @ 150%（`workArea = 1280×672`）下自动缩减 `minHeight` 至 `672` 并钳制窗口；`display-metrics-changed` 从 100% 切 150% 实时重钳制 | `desktop/tests/windows-desktop-shell.test.mjs` (W6)<br>`desktop/scripts/verify-packaged-layout.mjs` | checklist §5.3 |
| **Win 10/11 × 200% × 打包 NSIS / 便携态** | 4K @ 200% / 副屏负坐标（`x: -1920`）下 `resolveWorkAreaForBounds` 与 `createTrayIcon`（优先加载 `app.asar.unpacked/dist/main/assets/icon.ico` 多帧资源）不模糊 | `desktop/tests/windows-desktop-shell.test.mjs` (W5, W6)<br>`desktop/tests/app-icons.test.mjs` | checklist §5.2, §5.3 |

### 2.2 矩阵 B：中文 / 带空格用户名与工作区路径 × 安装与运行态

| 矩阵格子（路径形态 × 运行态） | 验证内容与边界断言 | 自动化测试覆盖文件 | 真机签收关联项 |
| :--- | :--- | :--- | :--- |
| **中文用户名 + 带空格安装目录 × 打包 NSIS 安装态** | 如 `C:\Users\张三 李四\AppData\Local\Programs\Equaxis Desktop\`：验证 `resources/app.asar`、`resources/app.asar.unpacked/dist/main/assets/{icon.ico,icon-256.png,tray-icon-16.png,tray-icon-32.png}` 与 `resources/native/equaxis-native.exe` 定位、AUMID `reg.exe` 无 shell 注入转义 | `tests/windows-regression-matrix.test.mjs`<br>`desktop/scripts/verify-packaged-layout.mjs`<br>`desktop/tests/app-icons.test.mjs` (`buildWindowsAumidRegistryCommands`)<br>`desktop/tests/windows-desktop-shell.test.mjs` (W5, W8) | checklist §5.1, §5.2 |
| **中文 / 带空格暂存与解包目录 × 打包便携态（zip / win-unpacked）** | `stageDesktopResources` 与 `verifyStagedPackageLayout` / `verifyUnpackedAppLayout` 在含中文与空格路径下正确复制与校验 `native/equaxis-native.exe`、`runtime/package.json` 及图标资产，临时目录清理彻底 | `tests/windows-regression-matrix.test.mjs`<br>`desktop/scripts/stage-package.mjs`<br>`desktop/scripts/verify-packaged-layout.mjs`<br>`tests/stage-hygiene.test.mjs` | checklist §5.1 |
| **中文 / 带空格工作区路径 × 源码开发态 & Native 引擎** | `bridge-server.mjs` + `equaxis-native.exe` 执行 `/api/git/status`、`/api/fs/search`；`.cmd`/`.bat` 钩子与引号路径参数安全转义；跨 chunk 多字节 UTF-8 中文输出零 `U+FFFD` 乱码 | `scripts/smoke-desktop.mjs`<br>`tests/spawn-managed.test.mjs` (`escapeWindowsCmdArg`, `createManagedStreamDecoder`)<br>`tests/sandbox-windows-shell.test.mjs` (`adaptCommandForWindowsPowerShell`) | checklist §5.4 |

### 2.3 矩阵 C：Windows 四大 Shell（`pwsh 7` / `Windows PowerShell 5.1` / `cmd` / `Git Bash`）

| Shell 类型 | 终端集成与执行路径验证内容 | 自动化测试覆盖文件 | 真机签收关联项 |
| :--- | :--- | :--- | :--- |
| **`pwsh 7` (`pwsh.exe`)** | `TERMINAL_SHELL_OPTIONS` 可选 `"pwsh"`；`resolveDefaultPowerShell` 优先命中 `pwsh`；UTF-8 无 BOM 编码注入；AST 权限分类覆盖 `pwsh` 危险/写入/只读 cmdlet | `desktop/tests/terminal-win-helpers.test.mjs`<br>`tests/sandbox-windows-shell.test.mjs`<br>`tests/permission-matrix-windows.test.mjs` (A4, A5, A6)<br>`tests/sandbox-kernel.test.mjs` | checklist §5.4 |
| **`Windows PowerShell 5.1` (`powershell.exe`)** | 缺失 `pwsh` 时安全回退至 `System32\WindowsPowerShell\v1.0\powershell.exe`；`& "path"` 引号可执行路径适配；`[Console]::OutputEncoding` 避免无参 `Encoding::UTF8`；`&&` 等 bash 语法触发 `ParserError` 时输出诊断提示；`Windows live native` 沙箱实测 | `desktop/tests/terminal-win-helpers.test.mjs`<br>`tests/sandbox-windows-shell.test.mjs`<br>`tests/permission-matrix-windows.test.mjs`<br>`tests/sandbox-kernel.test.mjs` (`Windows live native`) | checklist §5.4 |
| **`cmd` (`cmd.exe`)** | 终端 `defaultShell: "cmd"` 与 `Ctrl+V` 拦截防 `^V` 控制符；`resolveWindowsCmdInvocation` 将 `.cmd`/`.bat` 统一转为 `cmd.exe /d /s /c` + `windowsHide: true` + `shell: false`；未注册 `cmd` 工具在权限分类器 fail-closed 为 `HIGH` | `desktop/tests/terminal-win-helpers.test.mjs` (`classifyWindowsTerminalKey`, `sanitizeTerminalReplayOutput`)<br>`tests/spawn-managed.test.mjs`<br>`tests/permission-matrix-windows.test.mjs` (A4)<br>`scripts/check-spawn-hygiene.mjs` | checklist §5.4 |
| **`Git Bash` (`bash.exe`)** | `TERMINAL_SHELL_OPTIONS` 可选 `"git-bash"`；`resolveDefaultBashShell` 从 PATH / Scoop / `mingw64` / `LOCALAPPDATA\Programs\Git` 推导 `bash.exe` 并严格过滤 `System32\bash.exe`（WSL stub）；`classifyBash` AST 白名单与 `plan` 拦截 | `desktop/tests/terminal-win-helpers.test.mjs`<br>`tests/sandbox-windows-shell.test.mjs` (`resolveDefaultBashShell`)<br>`tests/permission-matrix-windows.test.mjs`<br>`tests/sandbox-kernel.test.mjs` | checklist §5.4 |

### 2.4 矩阵 D：安装/运行形态 × 有/无系统全局 Node

| 运行态 × 全局 Node 组合 | 核心机制与验证断言 | 自动化测试覆盖文件 | 真机签收关联项 |
| :--- | :--- | :--- | :--- |
| **打包 NSIS / 便携态 × 无系统全局 Node** | 宿主机 `PATH` 不含 `node.exe` / `npm`：主进程通过 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` + `windowsHide: true` + `shell: false` 拉起 Pi RPC、ACP、Hub Daemon 及 `resources/runtime`；`npm`/`npx` 自动推导 `npm-cli.js`/`npx-cli.js` 并以 `process.execPath` 驱动；`resolveRepoRoot` 优先命中 `resources/runtime`；`protocol` 与 `hooks-schema` 构建期静态打包无源码仓依赖 | `tests/spawn-managed.test.mjs` (`resolveNodeInvocation`, `resolveWindowsCmdInvocation`)<br>`scripts/check-spawn-hygiene.mjs`<br>`desktop/tests/pi-rpc-transport-contract.test.mjs`<br>`desktop/tests/acp-adapter.test.mjs`<br>`desktop/tests/hub-managed-bridge.test.mjs`<br>`desktop/tests/native-client.test.mjs` (`resolveRepoRoot`)<br>`desktop/tests/protocol-ssot-desktop.test.mjs` | checklist §5.5 |
| **打包 NSIS / 便携态 × 有系统全局 Node** | 即使系统已安装不同版本全局 Node，桌面内置运行时仍优先锁定 `process.execPath` + `resources/runtime` 与 `resources/native/equaxis-native.exe`，不污染也不误调宿主机全局不兼容 Node 或 `.pi/settings.json` 个人配置 | `desktop/scripts/verify-packaged-layout.mjs` (`verifyStagedPackageLayout`, `verifyUnpackedAppLayout`)<br>`tests/stage-hygiene.test.mjs`<br>`tests/windows-regression-matrix.test.mjs` | checklist §5.5 |
| **源码开发态 × 有/无可选 Rust Toolchain** | `npm run desktop:build` 自动通过 `ensure-desktop-deps.mjs` + `build-native-optional.mjs`（有 Cargo 编译 release，无 Cargo 降级提示 Windows `rustup.rs` + `VS C++ Build Tools`）；`smoke-desktop.mjs` 优先尊重 `EQUAXIS_NATIVE_BIN` 覆盖 | `tests/build-deps-and-packaging.test.mjs` (I1, I2, I3, I8, I9, I10)<br>`tests/desktop-smoke.test.mjs`<br>`scripts/smoke-desktop.mjs` | — |

### 2.5 矩阵 E：单架构打包隔离、进程无泄漏断言与宿主机隔离

| 验证项 | 核心断言与门禁规则 | 自动化测试覆盖文件 |
| :--- | :--- | :--- |
| **Windows x64 / arm64 单架构隔离打包** | `desktop/package.json` 的 `build.asar === true`、`asarUnpack` 含 `dist/main/assets/**/*`、`extraResources` 映射 `native` 与 `runtime`、`nsis.include === "build/installer.nsh"`、`dist:win:x64` 与 `dist:win:arm64` 前置 `npm run build` 且单架构隔离不混打 | `desktop/scripts/verify-packaged-layout.mjs` (`verifyDesktopPackagedConfig`)<br>`desktop/scripts/package-arch.mjs`<br>`desktop/scripts/verify-release-signing.mjs`<br>`tests/windows-regression-matrix.test.mjs` |
| **进程树退出无泄漏与宿主机隔离** | `smoke-desktop.mjs` 仅追踪精确启动的 `child.pid`（`bridge-server.mjs`）及其进程树下生成的子 PID（`equaxis-native.exe`），关闭进程树后通过 `assertProcessesExited` 轮询验证所有受追踪 PID 退出；超时未退出强制抛错退出码 1；**绝不干扰宿主机已独立运行的 `EquaxisDesktop.exe` 或宿主机 Hub** | `scripts/smoke-desktop.mjs` (`collectDescendantPids`, `findDescendantPids`)<br>`desktop/scripts/verify-packaged-layout.mjs` (`assertProcessesExited`)<br>`tests/windows-regression-matrix.test.mjs`<br>`tests/desktop-smoke.test.mjs` |
| **CI Windows 流水线集成** | `.github/workflows/verify.yml` 保持 `changes` / `core` / `native` / `desktop` / `verify-summary` 拓扑；`desktop` job 在 `windows-latest` 执行 `Windows live native`、桌面单测、构建、`Desktop packaged layout smoke`（`--stage-check`）、`npm run smoke:desktop` 与 Windows Playwright E2E | `.github/workflows/verify.yml`<br>`tests/ci-workflows.test.mjs`<br>`tests/stage-hygiene.test.mjs` |

---

## 3. 本地与 CI 标准回归命令清单

```powershell
# 1. 基础架构门禁、类型检查与 spawn 卫生（不依赖 Rust）
npm run check

# 2. 桌面端构建（若在 worktree 验证，可使用现有 native 二进制与隔离 Hub 端口）
npm --prefix desktop run build

# 3. 打包态 ASAR / staging 布局隔离烟测（在 os.tmpdir() 暂存并在 finally 清理，不留文件在 desktop/build-resources/）
$env:EQUAXIS_NATIVE_BIN = "<path-to-equaxis-native.exe>"
node desktop/scripts/verify-packaged-layout.mjs --stage-check

# 4. 已解包桌面目录（如 desktop/release/win-unpacked）校验
node desktop/scripts/verify-packaged-layout.mjs --unpacked-dir "desktop/release/win-unpacked"

# 5. 桌面端 HTTP/WS 冒烟与子进程树退出无泄漏断言
$env:EQUAXIS_HUB_PORT = "0"
npm run smoke:desktop

# 6. Windows 回归矩阵、CI 工作流与打包卫生测试
node --test tests/windows-regression-matrix.test.mjs tests/ci-workflows.test.mjs tests/build-deps-and-packaging.test.mjs tests/desktop-smoke.test.mjs tests/stage-hygiene.test.mjs
```

---

## 4. NSIS 真机人工验证签收清单（Release Sign-off Checklist）

> 发版前须至少在一台 **Windows 10** 与一台 **Windows 11** 真机上完成下列勾选签收；推荐优先使用 **无系统全局 Node** 且 **用户名含中文与空格** 的标准测试账户。

### 4.1 测试环境元信息

| 字段 | Windows 10 真机记录 | Windows 11 真机记录 |
| :--- | :--- | :--- |
| 系统版本 / Build | | |
| 架构（x64 / arm64） | | |
| 测试账户与安装路径 | | |
| 显示器分辨率与 DPI 缩放 | | |
| 系统全局 Node 是否存在 | `[ ] 有  [ ] 无` | `[ ] 有  [ ] 无` |
| 安装包文件名与 SHA-256 | | |
| 签收人 / 日期 | | |

### 4.2 逐项签收检查表

#### 5.1 安装目录、中文/空格路径与 NSIS 交互
- [ ] 运行 `Equaxis-Desktop-<version>-win-<arch>-setup.exe`，安装向导图标正常显示，未触发无故崩溃或乱码。
- [ ] 选择**含中文与空格的自定义安装路径**（例如 `D:\软件 测试\Equaxis Desktop`）安装成功。
- [ ] 核对安装目录内存在 `resources\app.asar`、`resources\app.asar.unpacked\dist\main\assets\{icon.ico,icon-256.png,tray-icon-16.png,tray-icon-32.png}`、`resources\native\equaxis-native.exe` 与 `resources\runtime\package.json`。
- [ ] 在含中文与空格的工作区路径（例如 `C:\Users\测试 用户\My Project`）打开仓库，Git 状态、文件搜索与文件读写均正常且无路径乱码。

#### 5.2 品牌图标、任务栏 Jump List 与通知 AUMID
- [ ] 桌面快捷方式、开始菜单快捷方式、任务栏窗口图标与系统托盘图标均显示高清 Equaxis 图标，无 Electron 默认白板/齿轮图标。
- [ ] 触发一次桌面通知（如任务完成/审批提醒），Windows Toast 通知正常显示应用名称 `Equaxis Desktop` 与 `icon-256.png` 图标。
- [ ] 右键任务栏图标显示 Jump List，点击「固定到任务栏」并重新启动可正常拉起。

#### 5.3 多 DPI 缩放与多屏适配（100% / 125% / 150% / 200%）
- [ ] 在 `100%` / `125%` / `150%` / `200%` 下首次启动窗口完整落入可用 `workArea` 内，底部输入框与状态栏不被 Windows 任务栏遮挡。
- [ ] 1920×1080 @ `150%` 下可正常缩小窗口，不因固定最小高度被卡死。
- [ ] 运行期间在 Windows「显示设置」动态切换缩放比（如 `100% -> 150%`）或插拔副屏后，窗口自动重钳制至可视工作区内。

#### 5.4 四大终端 Shell 与快捷键行为
- [ ] 集成终端切换并启动 **`pwsh 7`**（若已安装）：中文输入输出正常，无残留 `\x1b[6n` / `\x1b[1;1R` 序列。
- [ ] 集成终端切换并启动 **`Windows PowerShell 5.1`**：可执行命令且 UTF-8 中文不乱码。
- [ ] 集成终端切换并启动 **`cmd`**：有选区 `Ctrl+C` 复制文本，无选区 `Ctrl+C` 发送中断信号；`Ctrl+V` 正常粘贴而不输出 `^V`。
- [ ] 集成终端切换并启动 **`Git Bash`**：正常进入 Git Bash（而非误启动 WSL `System32\bash.exe`），常用 `git` / `ls` 输出正常。

#### 5.5 无系统全局 Node 与自启/退出/卸载清理
- [ ] 在 **未安装全局 Node（`where node` 找不到）** 的机器上：Agent 对话、内置运行时、Hooks 与扩展均正常运行，无额外黑色控制台窗口闪现。
- [ ] 开启「开机自启（静默托盘启动）」并验证 `--hidden` 启动时主窗口保持隐藏且不抢占焦点，点击托盘图标可恢复最大化/正常窗口位置。
- [ ] 从托盘菜单执行「退出 Equaxis Desktop」后，在任务管理器 / `Get-Process` 中确认 `EquaxisDesktop.exe`、`equaxis-native.exe` 与关联子进程全部退出无残留。
- [ ] 通过「设置 -> 应用 -> 卸载」执行 NSIS 卸载：安装目录清除干净，且注册表 `HKCU\Software\Classes\AppUserModelId\dev.equaxis.desktop`、`dev.equaxis.desktop.dev` 与 `dev.equaxis.desktop.live` 已被卸载脚本清理。
