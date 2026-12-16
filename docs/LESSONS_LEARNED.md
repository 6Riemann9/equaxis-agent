# Equaxis 全项目踩坑与错误经验指南

> 本文档系统梳理 Equaxis 代码库从早期 `.pi/` 运行态演进至四包微内核 + Electron Desktop + Rust Native + Hub Daemon + Swarm + PA 多机中继期间，在架构设计、Windows 沙箱、Electron 安全隔离、扩展与 Swarm 协作、前端体积门禁以及运行时配置方面踩过的典型大坑与血泪经验。
> 每条均经仓库源码、提交历史与自动化回归用例核实，统一采用 **【症状现象】→【真实根因】→【正确解法】→【对应门禁/测试防线】** 结构沉淀，供团队日常开发与 Code Review 对照查避。

---

## 快速索引：全仓高频红线一览

| 架构域 | 最高频致命坑 | 核心门禁 / 回归防线 |
| :--- | :--- | :--- |
| **Windows 沙箱与壳层** | Restricted Token 下 Git Bash 无法启动；8.3 短路径误判越界；ConPTY `^V` 与 DSR/CPR 残留；开发态品牌二进制 `app.isPackaged` 误判与退出码被吞 | `scripts/check-spawn-hygiene.mjs`、`tests/sandbox-win-fixes.test.mjs`、`tests/protocol-and-arch-deps.test.mjs`、`desktop/tests/terminal-win-helpers.test.mjs`、`desktop/tests/windows-desktop-shell.test.mjs` |
| **Electron 安全、IPC 与环回服务** | `sandbox: true` + 漏配 `clipboard-read` 且空 `catch` 静音吞错；IPC 未登记单源契约测试；重启残留 `EQUAXIS_DEV_URL` 黑屏与端口占坑；`updateConfig` 阻塞等待外部 WS 握手卡死“保存中”；TTS 默认直连 `127.0.0.1:8881` 无熔断狂刷 `ERR_CONNECTION_REFUSED` | `desktop/tests/security-hardening.test.mjs`、`desktop/tests/rpc-registry.test.mjs`、`desktop/tests/bridge-server.test.mjs`、`desktop/tests/pa-fleet-manager.test.mjs`、`desktop/tests/voice-tts.test.mjs` |
| **扩展加载与 Swarm** | `full` 档位下非空 `extensions.enabled` 反客为主成排他白名单；Worker 缺 `swarm` 扩展用 `curl` 野路子写板；缺 `callerSessionId` 卡片不可见；主会话回合结束“灭灯”；测试被宿主 `zen` 环境变量污染 | `tests/runtime-profiles.test.mjs`、`tests/swarm-lifecycle.test.mjs`、`desktop/tests/swarm-ui.test.mjs`、`tests/extension.integration.test.mjs` |
| **前端渲染、门禁与热键** | 静态导入 `tts-player` 等污染主包；`manualChunks` 切共享文件导致 `modulepreload` 反注；`SessionSidebar < 800` / `desktop-runtime <= 854` / `hub-daemon-client < 1500` / `reliability-harness <= 350` 行数棘轮；`SettingsModal` 锚点漏写；`isZh ?` 与缺 `aria-label`；JSX `className` 词序正则契约碰撞；`isEditable` 一刀切截断 `Shift+Tab` | `desktop/tests/bundle-size.test.mjs`、`desktop/tests/swarm-ui.test.mjs`、`desktop/tests/swarm-task-tree-and-eval.test.mjs`、`desktop/tests/models-tab-layout.test.mjs`、`desktop/tests/mini-pane-layout.test.mjs`、`scripts/check-i18n-ratchet.mjs --strict`、`scripts/check-a11y-icon-buttons.mjs` |
| **模型、Trace 与运行时隔离** | `ModelsTab` 导入覆盖 `reasoning: false`；多进程共用 PA `nodeId` 互踢；空 `catch {}` 隐瞒故障；`~/.pi` 迁移兼容与夹具漏设 `EQUAXIS_HOME`/`EQUAXIS_E2E_HOME` 污染 3,266 个目录；`EQUAXIS_SPAN_ID` 键名断链、`abort_requested` 双写、`equaxis-reliability-state` 膨胀 26.87%；`DiagnosticsBundle` 日志路径脱节 | `desktop/tests/models-tab-layout.test.mjs`、`tests/pa-relay-and-warm-pool.test.mjs`、`scripts/check-error-visibility.mjs`、`tests/equaxis-paths-and-migration.test.mjs`、`tests/observability-kernel.test.mjs`、`tests/trace-observability-eval-regression.test.mjs`、`desktop/tests/diagnostics-bundle.test.mjs` |

---

## 第一章：Windows 沙箱、Shell 与进程/路径陷阱

### 1.1 Restricted Token 下 MSYS2 Git Bash 无法启动，必须切至 PowerShell 7（严禁 `&&`/`||`/`/dev/null`）

- **【症状现象】**
  在 Windows 启用 `os-sandbox`（Restricted Token + Low IL + PrivateDesktop + Job Object）后，若用户或工具链路配置了 Git Bash（`bash.exe`），子进程直接无法初始化、超时卡死或静默失败；切回 PowerShell 后，模型习惯性输出 `cmd1 && cmd2 2>/dev/null` 或 `cmd1 || true`，触发 PowerShell `ParserError` 或意外创建名为 `null` 的文件，且测试或脚本容易误撞 WSL 占位符 `C:\Windows\System32\bash.exe`。
- **【真实根因】**
  1. MSYS2 / Cygwin 运行时依赖特殊的共享内存段与 Cygwin/POSIX 进程令牌语义，在 Windows `CreateRestrictedToken` + Low Integrity Level + 隔离桌面下无法完成初始化；
  2. Windows 自带的 PowerShell 5.1 不支持 bash 的 `&&` / `||` 连接符（仅 PowerShell 7+ 支持管道链）且不识别 `/dev/null` 设备路径；
  3. Windows 若未严格过滤 `System32\bash.exe`，`resolveDefaultBashShell` 会命中未安装分发版的 WSL stub 并挂起。
- **【正确解法】**
  1. 在 `packages/sandbox/session.mjs` 中判定 `platform === "win32" && spec.tier === "os-sandbox" && isMsysBashShell(shellCfg)` 时，自动将执行壳层路由到 **PowerShell 7（`pwsh.exe`）**（缺失时回退 Windows PowerShell 5.1），并在返回信息附带明确提示：`MSYS2 Git Bash cannot start under Windows Restricted Token; retry with PowerShell syntax`；
  2. `resolveDefaultBashShell` 显式过滤 `System32\bash.exe` WSL stub；
  3. 跨平台或 Windows 专属命令一律避免依赖 `&&` / `||` / `/dev/null`（在 PowerShell 中改用 `;`、`if ($LASTEXITCODE -ne 0)` 与 `$null`，并优先使用 `adaptCommandForWindowsPowerShell` 包装 UTF-8 无 BOM 编码输出）。
- **【对应门禁/测试防线】**
  - [tests/sandbox-windows-shell.test.mjs](../tests/sandbox-windows-shell.test.mjs)
  - [tests/sandbox-win-fixes.test.mjs](../tests/sandbox-win-fixes.test.mjs)（`BUG-010`、`BUG-008 + BUG-003`）
  - [tests/policy-shell-write.test.mjs](../tests/policy-shell-write.test.mjs)
  - [docs/WINDOWS_REGRESSION_MATRIX.md](./WINDOWS_REGRESSION_MATRIX.md)

### 1.2 Windows 8.3 短路径别名与符号链接越界误判

- **【症状现象】**
  在 GitHub Actions Windows runner（常见 `C:\Users\RUNNER~1\...`）或含空格用户名环境下，调用 `resolveSafeRealPath` 或 Rust `path_guard` 校验工作区内合法路径时，频繁误报 `Symlink escapes sandbox root` 拒绝读写。
- **【真实根因】**
  `os.tmpdir()`、环境变量或外部工具传入的路径可能包含 Windows 8.3 短路径（`RUNNER~1`），而 `fs.realpathSync.native(rootAbs)` 返回展开后的长路径（`runneradmin`）并可能带有 `\\?\` 扩展前缀。此前 `resolveInsideRealRoot` 仅直接比对字符串或 `path.relative(realRoot, candidateAbs)`，一旦一方是 8.3 短路径、另一方是真实长路径，前缀匹配失败即被当作“逃逸出沙箱根目录”拦截。
- **【正确解法】**
  1. 在 `packages/protocol/path-safety.mjs` 的 `mapAliasIntoRealRoot` 中，当原始字符串未直接命中 `realRoot` 时，逐级向下对存在且**非符号链接/非 junction**（`!st.isSymbolicLink()`）的目录段调用 `fs.realpathSync.native`，将其规范化后与 `realRoot` 比对并重映射到真实根目录；同时保持对 sibling-alias symlink/junction 的严格阻断，不降低安全水位；
  2. 统一通过 `stripWinExtendedPrefix`（JS）与 `strip_windows_verbatim`（`crates/equaxis-native/src/path_guard.rs`）剥离 `\\?\` 和 `\\?\UNC\` 前缀再做平台大小写无关对比。
- **【对应门禁/测试防线】**
  - Commit `e5bc923`（#213）
  - [packages/protocol/path-safety.mjs](../packages/protocol/path-safety.mjs)
  - [tests/protocol-and-arch-deps.test.mjs](../tests/protocol-and-arch-deps.test.mjs)
  - [crates/equaxis-native/src/path_guard.rs](../crates/equaxis-native/src/path_guard.rs)

### 1.3 ConPTY 粘贴输出 `^V`、双倍粘贴与 DSR/CPR 控制序列残留

- **【症状现象】**
  1. Windows 集成终端内按 `Ctrl+V` 时，终端里直接打印字面量 `^V` 而不是粘贴文本；修复快捷键后若浏览器原生 `paste` 事件未拦截，又出现粘贴一次输入两份相同文本的双倍粘贴；
  2. 按 `Ctrl+C` 时若无选区本应发送 `SIGINT`，若与复制快捷键混用会导致误杀运行中进程；
  3. 终端缩小悬停再展开或回放历史输出时，屏幕开头残留 `\x1b[6n`（DSR）或 `\x1b[1;1R` / `\x1b[24;80R`（CPR）控制序列乱码；
  4. 长时间输出使 `recentOutput` 达固定字符上限后，按字符串长度估算增量游标会在最小化/切页恢复后停滞甚至丢失后续输出；同时若保护窗口整帧丢弃判定为重绘的输出，还会把夹带真实报错的混合帧一起丢掉。
- **【真实根因】**
  1. Windows ConPTY 将未经前端拦截的 `Ctrl+V` 原始键码按控制字符 `\x16` 送入 PTY（显示 `^V`）；
  2. 同时在 xterm.js 表面绑定 `attachCustomKeyEventHandler` 与 DOM `paste` 事件监听器时，自定义剪贴板读取与浏览器原生粘贴会在 400ms 窗口内先后触发两次 `term.paste()`；
  3. Windows ConPTY 启动握手阶段会向输出流写入 DSR/CPR 游标查询与回包序列，直接把 `recentOutput` 原样喂给新 `Terminal` 实例就会在回放中重现乱码；
  4. 固定长度尾截断后 `recentOutput.length` 不再递增，依赖字符串下标差分的回放逻辑无法追踪真实增量偏移，且未经精细区分的恢复期整帧过滤会误伤混合报错帧、同行 `\r` 覆盖与同 row 光标重绘序列。
- **【正确解法】**
  1. 在 `desktop/src/renderer/lib/terminal-helpers.ts` 通过 `classifyTerminalKey` 分平台精确分发：`win32` 下 `Ctrl+C` 有选区走 `"copy"`、无选区 `"passthrough"`（透传 `^C`）；`Ctrl+Shift+C` 无选区返回 `"noop"` 防止误杀；`Ctrl+V` / `Ctrl+Shift+V` / `Shift+Insert` 返回 `"paste"` 并 `ev.preventDefault()`；
  2. 在 `desktop/src/renderer/components/TerminalPane.tsx` 捕获阶段挂载 `handleNativePaste`，配合 `pasteInFlight` 与 `suppressNativePasteUntil`（400ms 抑制窗）拦截并抑制双倍粘贴；
  3. 引入单调递增的 `TerminalTabItem.outputCursor` 并提升尾缓冲上限至 `MAX_TERMINAL_RECENT_OUTPUT = 12_000`；实时侧 `filterConptyReplayFrame` 与 `collapseSameRowConptyRedraw` 先剥行内 DSR/CPR（兼容 ESC `[` 与 C1 `\x9b`）执行同行重绘消重，再保留混合报错帧；`markCrossRowCursorJumps` 采用线性 CSI 行状态机（换行递增 `currentRow`，覆盖 `H/f/d`、`[23]J` 及默认步长为 1 的 `A/B/E/F` 相对移动）为跨物理行跳转建立 `\u0002` 行边界并在 `applyCursorJumpLineBoundaries` 内剥离 `\u0002` 前孤立 `\r`、约束其不跨行擦错与粘连，且仅在 `win32` 显式启用 `windowsPty: { backend: "conpty" }`（当前由本机单测覆盖，真实 ConPTY 宿主会话待实机签收）。
- **【对应门禁/测试防线】**
  - [desktop/tests/terminal-win-helpers.test.mjs](../desktop/tests/terminal-win-helpers.test.mjs)
  - [desktop/src/renderer/lib/terminal-helpers.ts](../desktop/src/renderer/lib/terminal-helpers.ts)
  - [desktop/src/renderer/components/TerminalPane.tsx](../desktop/src/renderer/components/TerminalPane.tsx)

### 1.4 开发态品牌化二进制（`desktop/node_modules/electron/dist/equaxis-desktop.exe`）导致 `app.isPackaged` 误判与退出码/退出链踩坑

- **【症状现象】**
  1. Windows 开发态使用品牌化进程副本 `desktop/node_modules/electron/dist/equaxis-desktop.exe` 启动后，任务管理器和图标显示正常了，但主进程却认为自己是“已打包生产态”，直接忽略 `EQUAXIS_DEV_URL`（Vite `http://127.0.0.1:5173`）去加载本地过期的 `equaxis://app/index.html`，甚至走错仓库根目录与资源解析分支；
  2. 从托盘退出、关闭到托盘、或主进程触发热重启（`systemReload`）时，出现“清理函数 `cleanup()` 被跳过导致子进程残留”、“触发重启却以退出码 `0` 退出把 Vite 开发守护进程一起带走”、“或 `app.relaunch()` 后因单实例锁未释放导致新进程秒退”。
- **【真实根因】**
  1. Electron 内部判断 `app.isPackaged` 的底层实现是检查可执行文件名是否等于 `electron.exe`——一旦将 `desktop/node_modules/electron/dist/electron.exe` 复制改名为 `equaxis-desktop.exe` 并注入 PE 资源，Electron 立即把 `app.isPackaged` 判定为 `true`；
  2. `createQuitLifecycleState` 若把 `allowWindowClose` 和 `cleanupStarted` 混为一个布尔位，托盘退出跳过关窗拦截的同时也会把 `before-quit` 的异步清理短路掉；
  3. `before-quit` 异步清理结束后固定调用 `handlers.onExitApp(0)`，若不引入 `pendingExitCodeOverride` 与 `DEV_SUPERVISOR_RESTART_EXIT_CODE = 75` 覆盖通道，开发守护脚本 `desktop/scripts/dev.mjs` 无法区分“用户关闭”与“主进程源码变更热重启”；若在 `supervisor-exit` 模式下同时调用 `app.relaunch()`，又会与 `dev.mjs` 各自拉起一个实例互相抢占单实例锁。
- **【正确解法】**
  1. 在 `desktop/src/main/security-hardening.ts` 提供 `resolveIsTrulyPackaged()`（Fail-Closed，不受环境变量欺骗）：当可执行路径位于 `/node_modules/electron/dist/` 下，或资源目录仅存在 `default_app.asar` 且无 `app.asar` / `app/package.json` 时，强制判定为未打包开发态（`false`）；
  2. 将退出状态机拆分为 `allowWindowClose`（仅放行窗口 `close` 不隐藏托盘）与 `cleanupStarted`（确保 `before-quit` 严格执行一次带 3 秒超时的 `cleanup()`）；
  3. `onExitApp` 读取 `pendingExitCodeOverride ?? code`，在 `EQUAXIS_DEV_SUPERVISOR === "1"` 时先调用 `app.releaseSingleInstanceLock?.()` 并以退出码 `75` 退出交由 `dev.mjs` 重拉主进程与 Bridge（保留 Vite 热更服务）；仅在 `self-relaunch` 分支清空 `pendingExitCodeOverride` 并执行 `app.relaunch()`。
- **【对应门禁/测试防线】**
  - Commit `0ab0ab6`（#229）、Commit `01d5174`
  - [desktop/tests/windows-desktop-shell.test.mjs](../desktop/tests/windows-desktop-shell.test.mjs)（`W2`、`W10`）
  - [tests/e2e-workflow.test.mjs](../tests/e2e-workflow.test.mjs)（校验 `main/index.ts` 使用 `resolveIsTrulyPackaged`）

### 1.5 Windows Node 24 裸调 `node`/`npx`/`.cmd` 触发 `EINVAL`、黑框闪烁与混合编码流乱码

- **【症状现象】**
  在 Windows + Node 24 环境下，调用 `spawn("npx", ...)`、`spawn("npm.cmd", ...)` 或无 `windowsHide: true` 的 `child_process.spawn` 时直接抛出 `EINVAL` 或闪烁黑色控制台窗口；在无全局 Node 的纯净 Windows 宿主机上打包态启动 `node` 直接报 `ENOENT`；Windows 命令行中文报错经过 UTF-8 解码后出现大片 ``（`U+FFFD`）。
- **【真实根因】**
  Node.js 24 安全收紧禁止直接不带 `shell` 执行 `.cmd`/`.bat` 批处理（抛出 `EINVAL`）；Electron 打包态进程在无系统全局 `node.exe` 时无法依赖 `PATH` 中的 `node`；而 Windows PowerShell / `cmd` 报错与脚本输出可能是 CP936/GBK 与 UTF-8 混合且跨 `data` chunk 截断多字节序列。
- **【正确解法】**
  1. 所有子进程统一走 `#sandbox/spawn-managed`（`resolveNodeInvocation`、`resolveWindowsCmdInvocation`、`spawnManaged`）：优先用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`（对 `npm`/`npx` 直接定位 `npm-cli.js`/`npx-cli.js`）或 `cmd.exe /d /s /c` 安全转义，并强制传递 `windowsHide: true` 与 `shell: false`；
  2. 所有标准输出/错误流使用 `createManagedStreamDecoder` 处理跨 chunk 多字节边界与 UTF-8/GBK 自适应解码。
- **【对应门禁/测试防线】**
  - [scripts/check-spawn-hygiene.mjs](../scripts/check-spawn-hygiene.mjs)（`npm run check` 必跑门禁，禁止裸 `node`/`npx`/`npm.cmd`/`npx.cmd` 及漏写 `windowsHide`）
  - [tests/spawn-managed.test.mjs](../tests/spawn-managed.test.mjs)
  - [tests/sandbox-win-fixes.test.mjs](../tests/sandbox-win-fixes.test.mjs)（`BUG-003`、`BUG-008`、`BUG-011`）

---

## 第二章：Electron 安全隔离与主渲染割裂陷阱

### 2.1 `sandbox: true` 下 preload 隔离与 `security-hardening.ts` 只放写不放 `clipboard-read` 且渲染器空 `catch` 静音吞错

- **【症状现象】**
  桌面端集成终端粘贴无反应或右键复制失败，控制台却既没有提示也没有报错，排查极难定位。
- **【真实根因】**
  三处叠加放大：
  1. `desktop/src/main/index.ts` 主窗口开启了 `sandbox: true`（`contextIsolation: true, nodeIntegration: false, sandbox: true`），导致 `preload/index.ts` 处于受限沙箱 preload 环境，无法直接调用主进程才能访问的 `electron.clipboard`；
  2. 退回到渲染器 Web API `navigator.clipboard.readText()` 时，`desktop/src/main/security-hardening.ts` 的 `ALLOWED_MAIN_ORIGIN_PERMISSIONS` 早期仅放行了 `"notifications"` 和 `"clipboard-sanitized-write"`（只放写、漏放读 `"clipboard-read"`），导致读取剪切板被 Electron 权限拦截器直接静默拒绝；
  3. 渲染器 `TerminalPane.tsx` 早期使用 `.catch(() => undefined)` / 空 `catch` 吞掉了拒绝异常，用户与开发者均看不到任何故障信号。
- **【正确解法】**
  1. 在 `desktop/src/main/security-hardening.ts` 的 `ALLOWED_MAIN_ORIGIN_PERMISSIONS` 补充 `"clipboard-read"`，并由 `installSessionPermissionHandlers` 严格守卫 **仅对可信主源且 `isMainFrame !== false`** 放行，对预览页（`localhost`）、MCP 沙箱源（`equaxis-sandbox://`）、外域与子 iframe 100% 拒绝；
  2. 在 `desktop/src/main/index.ts` 通过 `handleTrusted` 注册主进程受信任剪贴板通道 `equaxis:clipboardReadText` 与 `equaxis:clipboardWriteText`（校验 string 入参），在 `preload/index.ts` 暴露给渲染层（Web Bridge 模式在 `client.ts` 回退 `navigator.clipboard`）；
  3. `TerminalPane.tsx` 实现 `readTerminalClipboardText` / `writeTerminalClipboardText` 双路闭环（优先 IPC、失败回退 `navigator.clipboard`），同时补齐复制成功微反馈与带理由的 `// catch-ok:` 注释。
- **【对应门禁/测试防线】**
  - [desktop/tests/security-hardening.test.mjs](../desktop/tests/security-hardening.test.mjs)（主源放行 `clipboard-read` 与预览/沙箱/子帧全拒断言，及 `equaxis:clipboard*` trusted sender 校验）
  - [desktop/tests/terminal-win-helpers.test.mjs](../desktop/tests/terminal-win-helpers.test.mjs)
  - [scripts/check-error-visibility.mjs](../scripts/check-error-visibility.mjs)

### 2.2 `desktop-runtime` / 主进程 IPC 暴露未同步更新 `rpc-registry.test.mjs` 契约清单

- **【症状现象】**
  在 `desktop/src/main/index.ts` 新增 `handleTrusted("equaxis:...", ...)` 或在 `desktop/src/main/desktop-runtime.ts` / `preload/index.ts` 暴露新能力后，手工运行功能正常，但桌面测试 `rpc-registry.test.mjs` 报 `registeredHandlers` 与 `expectedChannels` 不匹配、或 `DesktopRuntime.rpcHandlers` 与 `DESKTOP_RPC_METHODS` 不一致而失败。
- **【真实根因】**
  Equaxis 桌面端采用声明式单源 RPC 注册表（`desktop/src/shared/rpc/registry.ts` + `domains/*.ts`）统一驱动 `main`、`preload`、`client`、`protocol` 与运行期校验 `isDesktopRpcMethod()`；同时 `preload/index.ts` 因 Electron `contextBridge` 限制禁止使用 `Proxy` 包装，必须静态列出非 RPC 原生 API 成员。`rpc-registry.test.mjs` 对所有已注册 IPC 通道和 Preload 暴露属性做 **1:1 双向精确集合对比**，任何单边遗漏都会立即破契约。
- **【正确解法】**
  1. 凡属业务调用的方法，一律先加入 `desktop/src/shared/rpc/domains/<domain>.ts`，在 `DesktopRuntime.rpcHandlers` 实现对应强类型处理器，并在 `shared/protocol` 声明类型；若是全新领域，还需同步更新 `rpc-registry.test.mjs` 的 `EXPECTED_DOMAINS`；
  2. 仅当通道强依赖 Electron 原生壳层能力（如 `equaxis:clipboardReadText`、`equaxis:systemReload`、`equaxis:windowAction`）而不走 `DesktopRuntime.invokeRpc` 时，才在 `main/index.ts` 用 `handleTrusted` 注册，并**必须同步**将该通道名与成员名填入 `desktop/tests/rpc-registry.test.mjs` 的 `ELECTRON_LOCAL_CHANNELS` 和 `NON_RPC_API_MEMBERS`；
  3. 严禁在 `preload/index.ts` 对 `contextBridge.exposeInMainWorld` 暴露对象使用 `Proxy`。
- **【对应门禁/测试防线】**
  - [desktop/tests/rpc-registry.test.mjs](../desktop/tests/rpc-registry.test.mjs)
  - [desktop/src/shared/rpc/registry.ts](../desktop/src/shared/rpc/registry.ts)

### 2.3 重连/重启黑屏（`EQUAXIS_DEV_URL` 透传失效 / 缓存）与端口占坑（`30142` / `30143` / `5173` / `hub.lock`）

- **【症状现象】**
  1. 桌面端点击重载/自重启或开发态热重启后，窗口一片黑屏/白屏（`ERR_CONNECTION_REFUSED (-102)` 加载 `http://127.0.0.1:5173/`）；
  2. 开发热重启或测试并发运行时频繁遇到 `EADDRINUSE`：Bridge 默认端口 `30142`、Vite 开发端口 `5173` 或 Hub Daemon 端口 `30143` 被旧进程或并发进程占坑导致拉起即崩溃；
  3. Hub 异常崩溃后，`~/.equaxis/hub/hub.lock` 或 `hub.pid` 残留导致后续拉起误判服务仍在运行或直接锁死。
- **【真实根因】**
  1. 主进程 `app.relaunch()` 默认继承当前 `process.env`：如果进程最初带了 `EQUAXIS_DEV_URL=http://127.0.0.1:5173` 启动，而随后 Vite 已经关闭或端口变动，新拉起的 Electron 进程仍尝试连死链导致黑屏；同时 `equaxis://app/index.html` 若未返回 `Cache-Control: no-store`，重载时会读到旧 HTML 引用已失效的 hash 资源文件；
  2. `desktop/vite.config.ts` 配置了 `strictPort: true`（固定 `5173`），而 `bridge-server` 默认监听 `30142`、Hub 默认监听 `30143`：Windows 上异步 `taskkill` 后端口存在短暂释放延迟，若未先销毁旧进程树并等待退出再启动新进程，就会立刻撞上 `EADDRINUSE`；部分测试未设 `port: 0` / `EQUAXIS_HUB_PORT="0"` 也会与本地正在运行の開発桌面端互抢端口。
- **【正确解法】**
  1. `desktop/src/main/index.ts` 执行 `app.relaunch()` 前显式 `delete process.env.EQUAXIS_DEV_URL; delete process.env.VITE_DEV_SERVER_URL;`；`equaxis://` 协议响应 `.html` 强制加 `Cache-Control: no-store`；`WindowManager` 加载主入口失败时自动降级到 `fallbackEntryUrl`（`equaxis://app/index.html`）；
  2. `desktop/scripts/dev.mjs` 在 `restartRuntimeProcs()` 先并发 `killChildTree` 销毁旧 Electron 与 Bridge 进程树并短暂等待套接字释放，再重新拉起；
  3. Hub Daemon 在 `start()` 时通过 `isPidAlive` 探测旧锁持有人存活状态，死锁安全回收；非显式指定端口且被 `30143` 占用时允许回退临时回环端口；所有单测与冒烟脚本启动 Bridge/Hub 必须使用 `port: 0` 或 `EQUAXIS_HUB_PORT="0"` 隔离，严禁影响宿主机运行中的进程。
- **【对应门禁/测试防线】**
  - [desktop/tests/windows-desktop-shell.test.mjs](../desktop/tests/windows-desktop-shell.test.mjs)（`W10` `ERR_CONNECTION_REFUSED` 自动降级）
  - [desktop/tests/bridge-server.test.mjs](../desktop/tests/bridge-server.test.mjs)
  - [tests/hub-daemon.test.mjs](../tests/hub-daemon.test.mjs)
  - [scripts/smoke-desktop.mjs](../scripts/smoke-desktop.mjs)

### 2.4 保存配置 IPC 同步等待外部 WebSocket 握手，导致 UI 长期卡死在“保存中...”

- **【症状现象】**
  用户在设置或 PA 节点面板填写了一个不可达或握手缓慢的 Relay 地址后点击保存，按钮状态长期卡在“保存中...”且无响应，直到外部连接超时才结束。
- **【真实根因】**
  `desktop/src/main/pa-fleet-manager.ts` 的 `updateConfig()` 过去在原子写入 `pa-node.json` 与 `pa-desktop.json` 后，同步 `await this.startNodeConnection(...)` 与 `await this.startClientConnection(...)` 等待远端 WebSocket 握手完成；面对黑洞 IP、未开启的服务或慢网段时，单次连接等待超时会把原本几十毫秒的本地落盘 IPC 拖死数秒甚至数十秒。此外，若缺乏连接代际号校验，快速连续改配或 `disconnect` 后，延迟到达的旧连接协程还可能反向覆盖新状态。
- **【正确解法】**
  1. 配置变更类 IPC 必须遵循**“落盘即返回、建连后台化”**：`PaFleetManager.updateConfig()` 原子落盘并刷新内存状态（先将 `nodeConnecting` / `clientConnecting` 设为 `true`）后立即返回快照给渲染层（单测硬性要求 `< 1000ms`）；
  2. 将 `startNodeConnection` / `startClientConnection` 放到后台异步启动，通过 `.catch(...)` 捕获失败写入脱敏后的 `lastError` 并调用 `emitStateChanged()` 推送 UI；
  3. 引入单调递增的 `nodeConnectEpoch` / `clientConnectEpoch`、`nodeOpSeq`/`clientOpSeq` 断连-建连互斥、`snapshotBuildSeq` 单调序提交与 `configUpdateSeq` 乱序保护，以及不可变 `NodeSocketTarget`（`{ ws, epoch, nodeId, relayUrl, token, approvalSecret }`）：**仅 Node 侧**（`startNodeConnection` / `scheduleNodeReconnect` / 断连清理）直接调用 `rtcBridge.closeAll("reconnecting")`（Client 侧重连仅递进 `clientConnectEpoch` 并关闭旧 Client WS，由 Node 侧统一清场 RTC 会话），同时实施双令牌错误脱敏、将 `autoStartIfConfigured` / `pairClaim` 纳入 `nodeOpSeq`/`clientOpSeq` 互斥、向 `PaRtcBridge` 透传 `(relayEpoch, nodeId)` 实施帧级世代校验、冻结异步 `handleDownlinkCommand`/`pushSnapshotNow` 目标并用 `readRegisteredProjectsCached({ allowStaleIfInflight: true })` 消除 `emitStateChanged()` 与在途慢 `projectsList()` 互相死锁。
- **【对应门禁/测试防线】**
  - [desktop/src/main/pa-fleet-manager.ts](../desktop/src/main/pa-fleet-manager.ts) & [desktop/src/main/pa-fleet/socket-connect.ts](../desktop/src/main/pa-fleet/socket-connect.ts)
  - [desktop/tests/pa-fleet-manager.test.mjs](../desktop/tests/pa-fleet-manager.test.mjs)（`PaFleetManager.updateConfig 原子写盘后立即返回...` & `P1-5: 连接世代保护阻断旧连接...`）

### 2.5 默认自动探测本地环回服务缺少熔断退避（TTS 连 `127.0.0.1:8881` 狂刷 49 次 `ERR_CONNECTION_REFUSED`）

- **【症状现象】**
  用户未运行本地 TTS 服务时，只需正常启用应用并多轮流式对话，渲染进程控制台与网络面板就会反复狂刷几十次（实战复测曾录得 49 次）`POST http://127.0.0.1:8881/v1/audio/speech net::ERR_CONNECTION_REFUSED` 连接拒绝报错。
- **【真实根因】**
  1. `desktop/src/main/settings/tts.ts` 的 `createDefaultTtsSettings()` 默认开箱配置为 `{ enabled: true, autoRead: true, endpoint: "http://127.0.0.1:8881" }`；
  2. `DesktopTtsPlayer` 早期在流式 `handleStreamDelta` 每遇到句末标点就不断入队发送 `fetch`，遇到网络拒绝（`TypeError` / `ECONNREFUSED` / `ERR_CONNECTION_REFUSED`）后没有针对 `endpoint` 记入冷却熔断窗口，也没有清空同轮排队队列，甚至连 `stop(true)` 还会补发 `POST /v1/audio/stop` 继续撞击不可达端口，导致每句、每轮持续高频报错刷屏。
- **【正确解法】**
  1. 对任何默认自动请求本地环回地址的功能必须内置**端点级熔断冷却与静默降级**：`DesktopTtsPlayer` 在捕获 `isTtsNetworkUnavailableError(err)`（注意排除主动取消 `AbortError`）后，立即调用 `markEndpointUnavailable(endpoint)` 进入 **`TTS_UNAVAILABLE_COOLDOWN_MS = 90_000`（90 秒）** 熔断窗口；
  2. 熔断触发时立即清除同端点待播队列与 `streamBuffers`，自动朗读场景静默置 `lastError: null` 避免弹窗/红字轰炸，且 `stop(notifyServer)` 仅在 `!this.isEndpointUnavailable(stopEndpoint)` 时才请求 `/v1/audio/stop`；
  3. 冷却期内 `handleStreamDelta`、`flushStream`、`enqueueStreamSentences` 一律短路跳过网络请求，仅在**用户主动手动试听/点击朗读（`speakText`）**、**切换新 `endpoint`**、**重新打开自动朗读**或**超过 90 秒冷却期**时才重置熔断并重试。
- **【对应门禁/测试防线】**
  - [desktop/src/main/settings/tts.ts](../desktop/src/main/settings/tts.ts)
  - [desktop/src/renderer/lib/tts-player.ts](../desktop/src/renderer/lib/tts-player.ts)
  - [desktop/tests/voice-tts.test.mjs](../desktop/tests/voice-tts.test.mjs)（`DesktopTtsPlayer 连接拒绝触发 90s 熔断冷却，跳过流式重连并支持手动播报/换端点重置`）

---

## 第三章：扩展加载机制与 Swarm 多智能体协作陷阱

### 3.1 `full` profile 下 `extensions.enabled` 非空时反客为主成排他白名单，导致 `swarm` 等扩展全军覆没

- **【症状现象】**
  用户配置文件里明明设置了 `runtime.profile: "full"`，但打开会话后发现 `swarm`、`memory`、`code-intelligence` 等大量内置扩展全部消失，只剩下某几个（如 `browser` 或 `skills`）扩展可用。
- **【真实根因】**
  1. 历史实现中 `profileExtensionSelection("full", selection)` 的分支写成 `return { enabled: [...extra].filter(...) }`。当用户的 `config.json` / `equaxis.json` 没有任何残留时 `extra` 为空，`enabled: []` 被下游正确解释为“加载契约清单内全部扩展”；但一旦 `extensions.enabled` 数组非空（比如历史在 UI 开关某个扩展时写入了 `["browser"]`），下游就会将非空 `enabled` 视为**排他白名单**，直接丢弃清单中其余所有扩展！
  2. 同时 `full` 分支过去丢弃了 `disabled` 字段，且 `desktop/src/main/settings/extensions.ts` 在 `full` 模式下开启扩展时会错误向 `extensions.enabled` 写入条目，形成自污染闭环。
- **【正确解法】**
  1. 在 `src/runtime-profiles.mjs` 的 `profileExtensionSelection` 中，只要 `definition.extensionIds === null`（即 `full` 模式），彻底忽略历史残留的 `selection.enabled`，固定返回 `{ enabled: [] }`（仅当 `excluded.size > 0` 时附带 `disabled: [...excluded]`）；
  2. 同步修正 `desktop/src/main/settings/extensions.ts`、`src/tui/customize-center.mjs` 与 `desktop/src/main/equaxis-services.ts`：在 `full` 模式下“启用某扩展”只需将其从 `extensions.disabled` 移除，绝不再向 `extensions.enabled` 追加任何内容。
- **【对应门禁/测试防线】**
  - [src/runtime-profiles.mjs](../src/runtime-profiles.mjs)
  - [tests/runtime-profiles.test.mjs](../tests/runtime-profiles.test.mjs)
  - [desktop/tests/standard-profile-desktop.test.mjs](../desktop/tests/standard-profile-desktop.test.mjs)
  - [desktop/tests/desktop-settings.test.mjs](../desktop/tests/desktop-settings.test.mjs)

### 3.2 Swarm Worker 未必带 `swarm` 扩展导致用 `bash curl` 野路子写板，以及缺失 `callerSessionId` 导致卡片不可见

- **【症状现象】**
  1. 派发 Swarm Worker 后，Worker 上下文里没有 `post_message`、`read_board`、`swarm_wait` 工具，模型只好用 `bash` 调 `curl` 去探 Hub 端口或直接手写 JSONL 文件，经常因缺少鉴权头、端口未知或触发权限/沙箱拦截而失败；或者 worktree 隔离的 Worker 把消息写进 worktree 子目录造成公告板脑裂；
  2. 协调者明明已经用 `swarm(action: "add")` 创建了 Worker 并写入公告板，但在桌面端当前会话的 Swarm 侧栏/概览面板里却看不到任何 Worker 卡片（或串台显示到另一个会话）。
- **【真实根因】**
  1. 若用户当前运行在 `minimal` profile，或在配置中误将 `swarm` 列入 `extensions.disabled`，Worker 子进程启动后不会加载 `.pi/extensions/swarm.ts`；若未向 Worker 注入 `EQUAXIS_SWARM_PROJECT_ROOT` 指向主仓库根路径，worktree 模式下的 Worker 还会把 `.equaxis` 状态路径解析到临时 worktree 目录导致公告板分裂；
  2. 早期或手工调用 `swarm` 工具/HTTP 接口时未透传协调者的 `callerSessionId`（或默认全部写入 `"default"` 桶），而桌面端在支持多会话并行后（#228）通过 `doesSwarmBelongToSession` 严格按会话隔离 Swarm 视图——缺失 `swarm.sessionId` 且 `swarmId` 非 `s-<12位sessionId>` 推导格式时，卡片直接被当前会话过滤掉。
- **【正确解法】**
  1. 在 `src/swarm/swarm-manager.mjs` 的 `buildWorkerEnv` 中强制注入 `EQUAXIS_REQUIRED_EXTENSIONS: "swarm"`、`EQUAXIS_SWARM_AGENT` 与 `EQUAXIS_SWARM_PROJECT_ROOT: resolvedRoot`；
  2. 在 `src/runtime-profiles.mjs` 新增 `resolveRequiredExtensionsFromEnv`（解析 `EQUAXIS_REQUIRED_EXTENSIONS` 及存在 `EQUAXIS_SWARM_AGENT` 时自动加入 `"swarm"`），并在 `src/extension-compat.mjs` 的 `extensionPaths` 支持 `required` 列表——只要在 `required` 或 `fatal` 中，即使处于 `minimal` 或用户误禁用了 `swarm`，也强制加载（`raw` 除外）；
  3. `.pi/extensions/swarm.ts` 在 `add` 时读取 `ctx.sessionManager?.getSessionId?.()` 传入 `callerSessionId`，协调者缺省 `swarmId` 按 `s-<12位sessionId>` 生成，由 `SwarmManager` 绑定 `roster.sessionId` 并在协调者退出时自动回收未完成 Worker 与挂起 waiter。
- **【对应门禁/测试防线】**
  - Commit `c8556ad`（#200）、Commit `e37ec58`（#228）
  - [tests/swarm-lifecycle.test.mjs](../tests/swarm-lifecycle.test.mjs)
  - [tests/extension-compat.test.mjs](../tests/extension-compat.test.mjs)
  - [tests/sandbox-multiroot-and-prefix.test.mjs](../tests/sandbox-multiroot-and-prefix.test.mjs)（`BUG-024`）

### 3.3 主会话回合结束即“灭灯”，让用户误以为后台 Swarm 已死或卡死

- **【症状现象】**
  用户发起任务后，主会话派发若干 Swarm Worker 并结束当前回复回合（进入后台等待 Worker 结果）。此时左侧会话栏该主会话行上的呼吸脉冲运行灯立即熄灭，用户以为任务已经结束或卡死，从而误操作关闭窗口、重复催促或新建会话。
- **【真实根因】**
  `SessionSidebar.tsx` 此前仅根据主会话自身 Pi RPC 进程的 `session.isRunning` 判断是否显示脉冲运行圆点。Swarm Worker 运行在独立托管会话中，主会话回合一结束 `session.isRunning` 就变为 `false`，渲染层完全没有聚合其名下 Swarm 的后台 `working` Worker 状态。
- **【正确解法】**
  1. 在 `desktop/src/renderer/lib/swarm-sessions.ts` 实现纯函数 `collectActiveSwarmInfoBySession(swarmsById, sessions)`，统计 `workers.filter(w => w.state === "working").length > 0` 的活跃 Swarm，按 `swarm.sessionId` → `s-<12位sessionId>` → 唯一项目 `default` Swarm 且非临时标题三级保守归属到主会话；
  2. 在 `SessionSidebar.tsx` 同时检查 `session.isRunning || swarmInfo` 点亮脉冲圆点，并在旁侧渲染紧凑计数徽章（`Swarm · N`）与悬浮提示；当所有 Worker 均退出 `working` 进入 `waiting`/`stopped`/`killed` 后自动熄灭。
- **【对应门禁/测试防线】**
  - [desktop/tests/swarm-ui.test.mjs](../desktop/tests/swarm-ui.test.mjs)（`collectActiveSwarmInfoBySession` 与 `SessionSidebar` 脉冲灯/徽章及 `waiting` 态熄灭断言）

### 3.4 测试继承宿主环境变量 `EQUAXIS_DESKTOP_PERMISSION_MODE=zen` 及读取真实 `~/.equaxis/config.json`

- **【症状现象】**
  在 Equaxis Desktop 启用了 `zen` 模式后，从应用内嵌终端或受控环境运行 `npm test`，原本全部通过的策略拦截、审批流、集成测试突然大面积失败（高危操作被自动放行）；或者开发机个人 `~/.equaxis/config.json` 改了默认 profile/技能开关后，在 CI 绿色的测试在本地却莫名失败，甚至向真实 `~/.equaxis/projects/` 写入成百上千个残留测试目录。
- **【真实根因】**
  1. `.pi/extensions/reliability-harness.ts` 与 `src/harness/permission-cli.mjs` 的 `readDesktopPermissionMode()` 会直接读取 `process.env.EQUAXIS_DESKTOP_PERMISSION_MODE`（最高优先级覆盖配置文件模式），如果测试文件没有在入口清理该环境变量，就会继承宿主进程的 `"zen"` 模式；
  2. `loadEquaxisConfigLayers(cwd)` 默认会读取 `~/.equaxis/config.json`；且 Node 的 `os.homedir()` 在 Windows 读 `USERPROFILE`、在 POSIX 读 `$HOME` 并按进程缓存，测试里仅改写其中一个环境变量或未显式传 `{ globalConfigPath }` / `EQUAXIS_HOME` 都会击穿到宿主机真实用户目录。
- **【正确解法】**
  1. 凡涉及策略、权限、扩展或集成的测试文件，必须在文件顶层（加载扩展前）保存并 `delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE`，并在 `after` / `t.after` 钩子原样恢复；
  2. 测试读取配置层必须显式注入临时 `globalConfigPath`（例如 `loadEquaxisConfigLayers(root, { globalConfigPath })`），并通过完整隔离夹具 `withIsolatedHome` 同步接管 `EQUAXIS_HOME`、`EQUAXIS_E2E_HOME`、`HOME`、`USERPROFILE` 等全部主目录与端口变量（详细分析见 [5.5 测试夹具遗漏 `EQUAXIS_HOME` / `EQUAXIS_E2E_HOME` 与遥测路径解析分裂](#55-测试夹具遗漏-equaxis_home--equaxis_e2e_home-与遥测路径解析分裂污染宿主机-equaxisprojects)）；
  3. 严禁测试直接用默认路径向 `os.homedir()` 写运行态产物，务必使用 `os.tmpdir()` 并在 `t.after` 递归清理。
- **【对应门禁/测试防线】**
  - [tests/extension.integration.test.mjs](../tests/extension.integration.test.mjs)
  - [tests/config-layers.test.mjs](../tests/config-layers.test.mjs)
  - [tests/cli-slimming.test.mjs](../tests/cli-slimming.test.mjs)
  - [tests/equaxis-tui-cards-and-plugins.test.mjs](../tests/equaxis-tui-cards-and-plugins.test.mjs)
  - [tests/terminal-title.test.mjs](../tests/terminal-title.test.mjs)

---

## 第四章：前端渲染架构与打包体积/代码门禁陷阱

### 4.1 Vite 首屏 `< 1MB` / `< 80 chunks` / 主包 gzip `< 250KB` 红线与静态导入重型模块（如 `tts-player`）污染主包

- **【症状现象】**
  在 `session-agent-actions.ts`、`App.tsx` 或聊天组件里随手 `import { desktopTtsPlayer } from ".../tts-player"` 或静态导入新面板后，`npm --prefix desktop run build` 看似正常，但 `desktop/tests/bundle-size.test.mjs` 立刻红灯告警：`入口与预加载 JS 总计 > 1,000,000 B` 或 `入口主包 gzip >= 250 KB` 或 `JS chunk 总数 >= 80`。
- **【真实根因】**
  1. 首屏 Store（`useDesktopStore` -> `session-agent-actions.ts`）是入口 `index-*.js` 的同步依赖树组成部分。静态导入 `tts-player` / `tts-text-splitter`、`ModelEvalWorkbench`、`McpAppSandboxView`、Shiki 或设置 Tab 会将其全部代码及递归依赖打入首屏同步加载；
  2. 另一方面，如果对每个小图标组件、弹窗或每种 Shiki 语法文件都毫无节制地拆出独立 `React.lazy`，JS chunk 总数很容易突破 `< 80` 红线（比如 Shiki 30+ 语言包 + 各懒加载 UI chunk）。
- **【正确解法】**
  1. 非首屏即刻渲染的重型能力（如 `tts-player` 朗读、`SettingsModal` 及其 20+ Tab、`CodeWorkspace`、`AppPreviewPane`、`TerminalPane`、`McpAppSandboxView`、PA 远控模块 `pa-remote-runtime.ts`）必须改为按需 `import()` / `React.lazy`（参见 `session-agent-actions.ts` 中的 `withLoadedTts` 缓存惰性加载模式）；
  2. 将关系紧密、触发时机相近的弹窗/菜单合并在少量按需入口模块中（如 `SessionRowMenus`、`AppOverlays`、`pa/lazy-chrome.ts`），以及在 `vite.config.ts` 中合并 `shiki-themes` 与高频 `shiki-langs-extra`，同时使用纯 JS 正则版 Shiki（彻底消除 `.wasm` 与 `shiki-wasm-*.js`）并用 `compressCppGrammars` 在构建期压缩巨型 C++ TextMate 语法。
- **【对应门禁/测试防线】**
  - [desktop/tests/bundle-size.test.mjs](../desktop/tests/bundle-size.test.mjs)（`MAX_INITIAL_JS_BYTES = 1_000_000`、`MAX_ENTRY_GZIP_BYTES = 250 * 1024`、`MAX_JS_CHUNKS = 80`、`MAX_JS_FILE_BYTES = 500_000`、`MAX_SETTINGS_MODAL_RAW_BYTES = 120 * 1024`）

### 4.2 Rollup `manualChunks` 切共享业务文件反向导致 `index.html` 注入 `<link rel="modulepreload">` 拖垮首屏

- **【症状现象】**
  开发者在 `desktop/vite.config.ts` 的 `manualChunks` 中手动把某些共享业务模块或运行时辅助代码拆进独立 chunk 后，产物体积不仅没降，反而出现 `index.html` 自动注入 `<link rel="modulepreload" href="./assets/shiki-xxx.js">`（或其他惰性 chunk），首屏把本来懒加载的 chunk 一并拉了下来，直接触发 `bundle-size.test.mjs` 失败。
- **【真实根因】**
  Rollup 在执行代码分割时，如果某个通用辅助模块（尤其是 `vite/preload-helper`、`commonjsHelpers` 或被主入口与惰性路由共同导入的共享业务文件）被 `manualChunks` 归入了某个惰性 chunk（如 `shiki`），主入口为了拿到那个 helper 的导出，就会生成一条指向该惰性 chunk 的静态 `import`。Vite 构建 HTML 插件检测到入口静态依赖了该 chunk，便会自动在 `index.html` 注入 `<link rel="modulepreload">` 预加载，造成整个惰性模块在首屏被强制下载执行。
- **【正确解法】**
  1. 在 `desktop/vite.config.ts` 的 `resolveManualChunk` 中，显式将 `vite/preload-helper` 与 `commonjsHelpers` 锁定归入首屏 `vendor` chunk，防止 Rollup 将其误分配到 `shiki` 等惰性 chunk；
  2. `manualChunks` 原则上只按明确边界拆分稳定的第三方库（`vendor`、`vendor-icons`、`vendor-markdown`、`vendor-xterm`、`shiki`）与极少数纯首屏词库（`translations`）；严禁将同时被主包和懒加载路由引用的业务文件强行塞入某个懒加载 chunk；
  3. 修改任何分包策略后必跑 `bundle-size.test.mjs`，核验 `index.html` 中不存在指向惰性 chunk 的 `modulepreload`。
- **【对应门禁/测试防线】**
  - [desktop/vite.config.ts](../desktop/vite.config.ts)
  - [desktop/tests/bundle-size.test.mjs](../desktop/tests/bundle-size.test.mjs)（`index.html 不得在首屏 modulepreload 惰性 chunk` 与 `eager` 总字节校验）

### 4.3 `SessionSidebar.tsx < 800` 行与 `desktop-runtime.ts <= 854` 行等单测精密棘轮

- **【症状现象】**
  全局 `npm run check`（`check-file-size.mjs`）已放宽到 `1500` 行软上限且全部通过，但在跑 `desktop` 单测时依然直接失败：`SessionSidebar.tsx (810) 必须严格 < 800 行` 或 `desktop-runtime.ts 行数超限 (<= 854)`。
- **【真实根因】**
  早期全仓巨石文件拆分（`hub-daemon.mjs` 3729→338 行、`agent-bridge.ts`、`desktop-runtime.ts`、`ComposerBox.tsx`、`SessionSidebar.tsx`）完成后，各个领域的桌面单测中保留了比全局 1500 行更严格的**局部硬棘轮**，防止核心调度器与侧边栏在后续迭代中再次腐化膨胀。
- **【正确解法】**
  1. 修改核心入口文件前，先查明是否存在局部行数断言：
     - `desktop/src/renderer/components/SessionSidebar.tsx` **必须 `< 800` 行**（`swarm-ui.test.mjs`）；
     - `desktop/src/main/desktop-runtime.ts` **必须 `<= 854` 行**（`swarm-task-tree-and-eval.test.mjs`）；
     - `desktop/src/renderer/components/settings/ModelsTab.tsx` **必须 `<= 1433` 行**（`swarm-task-tree-and-eval.test.mjs`）；
     - `desktop/src/main/hub-daemon-client.ts` **必须 `< 1500` 行**（`scripts/check-file-size.mjs` 全局软上限，且 `swarm-ui.test.mjs` 会直接调用 `checkFileSizes` 校验全仓基线棘轮，极易在追加 Hub 方法时一不小心突破 `1500`）；
     - `.pi/extensions/reliability-harness.ts` **必须 `<= 350` 行**（`tests/architecture-reduction-baseline.test.mjs` 与 `tests/permission-cli.test.mjs`，核心逻辑必须下沉至 `src/harness/*.mjs`）；
     - `desktop/src/renderer/components/ComposerBox.tsx` 及 `composer/*.tsx`、`desktop/src/main/settings/*.ts`、`desktop/src/main/native-client.ts`、`src/model-slots.mjs`、`scripts/equaxis.mjs` 等均 **必须 `<= 800` 行**；
  2. 新增任何领域逻辑一律抽离为独立子模块（如 `desktop-runtime/pa-ops.ts`、`components/sidebar/*`、`lib/swarm-sessions.ts`），主文件仅保留单行转发或组合骨架。
- **【对应门禁/测试防线】**
  - [desktop/tests/swarm-ui.test.mjs](../desktop/tests/swarm-ui.test.mjs)
  - [desktop/tests/swarm-task-tree-and-eval.test.mjs](../desktop/tests/swarm-task-tree-and-eval.test.mjs)
  - [desktop/tests/composer-split.test.mjs](../desktop/tests/composer-split.test.mjs)
  - [desktop/tests/settings-split.test.mjs](../desktop/tests/settings-split.test.mjs)
  - [scripts/check-file-size.mjs](../scripts/check-file-size.mjs)

### 4.4 `SettingsModal` Search Index 锚点漏写

- **【症状现象】**
  在设置中心按 `Ctrl+F` 搜索新功能（例如输入“远程控制 / PA”）能搜到结果条目，但点击条目后仅切换到了对应 Tab，页面既不滚动定位到目标区域，也不聚焦提示，随后在 `models-tab-layout.test.mjs` 直接报错失败。
- **【真实根因】**
  `SettingsModal.tsx` 中的 `SETTINGS_SEARCH_INDEX` 登记了 `{ id: "<anchorId>", tab: "...", titleKey: "..." }`，而 `selectMatch` 跳转时通过 `panel.querySelector("#" + jumpTarget)` 配合 `MutationObserver` 等待懒加载面板挂载完成再 `focus()` + `scrollIntoView()`。如果开发新设置面板时只在索引里加了 `id`，却忘了在 `desktop/src/renderer/components/settings/**/*.tsx` 对应 `<section>` / 容器上写 `id="<anchorId>"`（或者写在了条件渲染未挂载的子元素上），跳转就会静默落空。
- **【正确解法】**
  1. 每次在 `SETTINGS_SEARCH_INDEX` 新增条目时，必须在目标设置面板组件可见容器上添加同名的 `id="..."`（推荐附带 `scroll-mt-20` 避免被粘性顶栏遮挡）；
  2. 注意 `SettingsModal` 里的 `id` 必须全局唯一且可被 `models-tab-layout.test.mjs` 的源码扫描匹配（JSX 中显式写作 `id="xxx"` 或传入 `SettingSection id="xxx"`）。
- **【对应门禁/测试防线】**
  - [desktop/tests/models-tab-layout.test.mjs](../desktop/tests/models-tab-layout.test.mjs)（`设置搜索结果必须指向实际面板中的元素`）

### 4.5 硬编码 `isZh ? ... : ...` 与纯图标按钮缺少 `aria-label` 检查

- **【症状现象】**
  前端 PR 本地预览与功能测试全绿，运行 `npm run check` 却被两道 AST 静态门禁当场拦截：`[i18n-ratchet] ... 'isZh ?' occurrence(s)` 或 `[a11y-icon-buttons] 阻断缺失 ...`。
- **【真实根因】**
  1. 过去桌面端存在大量分散的 `isZh ? "中文" : "English"` 内联三元硬编码，经过专项清理后，`scripts/i18n-ratchet-baseline.json` 已经清零（`totalHits: 0`），`npm run check` 以 `--strict` 模式运行，**零容忍任何新增 `isZh ?` 条件表达式**；
  2. `scripts/check-a11y-icon-buttons.mjs` 使用 TypeScript Compiler API 解析全量 TSX 的原生 `<button>` 节点，只要按钮内部仅含 `<Icon />` / `<svg>` 而没有可读文本节点，且未提供非空 `aria-label` 或 `aria-labelledby`（注意：只写 `title="..."` 不算无障碍名称！），立即报错阻断。
- **【正确解法】**
  1. 桌面渲染层所有 UI 文案统一在 `desktop/src/renderer/lib/locales/{zh,en}/*.ts` 成对定义，组件通过 `useT()` / `translate()` 读取（必要时用 `selectByLocale` 处理数据结构选择），并通过 `desktop/tests/i18n-parity.test.mjs` 验证中英文 key 100% 对称；
  2. 每一个仅含图标的 `<button>` 都必须显式传入 `aria-label={t("...")}`（可同时保留 `title` 作为鼠标悬浮提示），且不得使用 `undefined`/`""` 占位。
- **【对应门禁/测试防线】**
  - [scripts/check-i18n-ratchet.mjs](../scripts/check-i18n-ratchet.mjs)（`--strict` 模式）
  - [scripts/check-a11y-icon-buttons.mjs](../scripts/check-a11y-icon-buttons.mjs)
  - [desktop/tests/i18n-parity.test.mjs](../desktop/tests/i18n-parity.test.mjs)

### 4.6 UI 源码正则契约门禁碰撞：`mini-pane-layout.test.mjs` 对 JSX `className` 前缀严格按词序匹配

- **【症状现象】**
  开发者在修复窄分屏或工具栏溢出问题时，仅在 JSX 的 `className="..."` 开头顺手插入一个布局类名（例如把 `min-w-0` 插到 `flex` 与 `shrink-0` 之间），渲染效果完全正确且通过 TypeScript/ESLint，但跑桌面测试时却在 `desktop/tests/mini-pane-layout.test.mjs` 直接失败。
- **【真实根因】**
  为在不启动完整浏览器的情况下守住布局防回归约束，多个桌面端 UI 测试（如 `mini-pane-layout.test.mjs`、`models-tab-layout.test.mjs`、`scroll-follow.test.mjs`、`welcome-copy.test.mjs`）会直接读取 `.tsx` 源码，用字面子串或严格词序正则做契约校验——例如 `mini-pane-layout.test.mjs` 对 `AppPreviewPane.tsx` 断言精确前缀：
  - `/className="@container flex h-full flex-col overflow-hidden/`
  - `/className="flex shrink-0 flex-wrap items-center/`
  - `order-3 flex h-7 w-full min-w-0 basis-full items-center gap-1\.5 overflow-hidden`
  一旦调整 Tailwind 类名时把前缀中的词序往后拆或重排顺序，即使最终计算样式等价，也会立即踩断源码正则门禁。
- **【正确解法】**
  1. 修改受布局契约测试保护的 `.tsx` 组件前，先检索 `desktop/tests/*.test.mjs` 中对该组件 `className` 的断言；
  2. 追加辅助样式类（如 `min-w-0`、`flex-1`）时，**严格保持原有受断言前缀的词序不变**，将新增类名追加在断言前缀之后；确需重构类名顺序或结构时，须同步审查并更新对应的契约测试正则，确保表达真实布局不变量而非脆弱的中间位置绑定。
- **【对应门禁/测试防线】**
  - [desktop/tests/mini-pane-layout.test.mjs](../desktop/tests/mini-pane-layout.test.mjs) & [desktop/src/renderer/components/AppPreviewPane.tsx](../desktop/src/renderer/components/AppPreviewPane.tsx)
  - [desktop/tests/models-tab-layout.test.mjs](../desktop/tests/models-tab-layout.test.mjs)
  - [desktop/tests/scroll-follow.test.mjs](../desktop/tests/scroll-follow.test.mjs) & [desktop/tests/welcome-copy.test.mjs](../desktop/tests/welcome-copy.test.mjs)

### 4.7 输入框内 `Shift+Tab` 等无 `Ctrl/Meta/Alt` 快捷键被 `isEditable` 全局热键守卫一刀切截断

- **【症状现象】**
  用户在主输入框（`composer-textarea`）聚焦编辑时按 `Shift+Tab` 切换权限模式（`shortcuts.cyclePermissionMode`），按键完全无反应，必须先点击空白处移出焦点才能生效。
- **【真实根因】**
  `desktop/src/renderer/App.tsx` 的全局 `window` `keydown` 监听器早期使用一条粗粒度早退：`if (isEditable && !e.metaKey && !e.ctrlKey && !e.altKey) return;`。因为 `Shift+Tab` 只带 `shiftKey` 而不包含 `Ctrl` / `Meta` / `Alt`，且焦点落在 `<textarea>`（`isEditable === true`）内，所以事件在尚未匹配 `shortcuts.cyclePermissionMode` 之前就被 `isEditable` 守卫一刀切吞掉放空。
- **【正确解法】**
  1. 在 `if (isEditable)` 分支内、执行通用修饰键早退**之前**，优先单独判定允许穿透编辑态的全局快捷键（如 `matchesShortcutEvent(shortcuts.cyclePermissionMode, e)`）；
  2. 放行同时必须保持三道安全隔离门：无阻塞弹窗/覆盖层（`!trustPromptOpenRef.current && !commandPaletteOpen && !shortcutCheatsheetOpen && !settingsOpen && !hasVisibleBlockingOverlay(document, '[role="dialog"]')`）、未处于快捷键录制器（`[data-shortcut-recorder="true"]`）与 IME 组词期（`e.isComposing || e.keyCode === 229`），且**排除终端焦点**（`!targetEl?.closest?.(".xterm")`），避免抢走终端内 TUI 应用自己的 `Shift+Tab`。
- **【对应门禁/测试防线】**
  - [desktop/src/renderer/App.tsx](../desktop/src/renderer/App.tsx)
  - [desktop/tests/notifications-shortcuts-system.test.mjs](../desktop/tests/notifications-shortcuts-system.test.mjs)

---

## 第五章：模型配置、多机 PA 与运行时状态/迁移陷阱

### 5.1 `ModelsTab` 导入覆盖推理能力变成 `reasoning: false` 及缺失 `thinkingLevelMap`

- **【症状现象】**
  在「设置 → 模型」中从服务商/网关发现列表导入或手动添加现代推理模型（如 `deepseek-flash`、`deepseek/deepseek-flash`、`deepseek-v4`、`qwen3`、`kimi-k3`、`gemini-2.5`）后，聊天界面的思考强度滑块突然消失或无法开启思考；或者在 `models.json` 配置了 `reasoning: true` 却只有一个 `off` 档位可选。
- **【真实根因】**
  1. 此前 `ModelsTab.tsx` 导入模型时直接硬编码一条过窄的正则 `/reason|r1|o1|o3|o4|thinking|sonnet|opus|pro|gpt-5/i.test(id)` 计算 `reasoning`，完全没有先查询已有的内置目录 `availableModels`，导致 `deepseek-flash` 等新命名模型直接被覆写为 `reasoning: false`（连带丢失内置 `contextWindow`）；
  2. 主进程 `desktop/src/main/model-config-service.ts` 读取用户 `models.json` 自定义条目时，未自动从 `@earendil-works/pi-ai` 内置 provider JSON 继承同名模型的 `thinkingLevelMap` 与 `contextWindow`。
- **【正确解法】**
  1. 使用 `buildImportedModelEntry(modelId, providerId, availableModels)` 统一处理导入与手动新增：先按同 provider、去掉分组前缀（如 `deepseek/`）与裸 ID 匹配内置目录继承真实的 `reasoning` 与 `contextWindow`，未命中再匹配覆盖现代推理模型家族的 `REASONING_MODEL_FALLBACK_RE`；
  2. `model-config-service.ts` 在 `readUserDefinedModels` / `buildUserModelDescriptor` 中加载 `@earendil-works/pi-ai` 内置目录映射，当用户条目未显式指定 `thinkingLevelMap` 时自动继承内置思考档位映射（同时尊重用户显式填写的 `reasoning: false` 或自定义 `thinkingLevelMap`）。
- **【对应门禁/测试防线】**
  - [desktop/tests/models-tab-layout.test.mjs](../desktop/tests/models-tab-layout.test.mjs)（`buildImportedModelEntry` 与 `model-config-service` 继承测试）
  - [desktop/tests/model-config.test.mjs](../desktop/tests/model-config.test.mjs)
  - [desktop/tests/thinking-levels.test.mjs](../desktop/tests/thinking-levels.test.mjs)

### 5.2 本地/远端多进程共用 PA `nodeId` 互踢重连循环

- **【症状现象】**
  同一台开发机同时开启 Equaxis Desktop（PA 自动上线）与 CLI `equaxis pa connect` / `equaxis pa up`，或者另一台机器/容器拷贝了同一份 `~/.equaxis/pa-node.json` 接入同一个 PA Relay 时，移动端与桌面端 PA 面板显示该节点频繁在“在线 ↔ 离线”之间疯狂闪烁，命令派发偶发中断或丢失。
- **【真实根因】**
  1. Desktop 的 `PaFleetManager`（`pa-desktop.json` 默认 `autoConnectNode: true`）与 CLI 的 `src/pa-relay/uplink.mjs` 读取同一份 `~/.equaxis/pa-node.json` 中的 `nodeId` 连向同一个 Relay 的 `/ws/node?nodeId=<id>`；
  2. 服务端 `src/pa-relay/local-relay.mjs` 按 `nodeId` 维护唯一活跃 socket：新连接到达时直接执行 `prev.close(1000, "Replaced by new connection")` 踢掉旧连接；
  3. `PaFleetManager` 与 `uplink.mjs` 的 `ws.on("close")` 监听器均无条件触发指数退避自动重连（`scheduleNodeReconnect` / `scheduleReconnect`），于是 A 踢掉 B 后 B 立即重连踢掉 A，形成死循环震荡。
- **【正确解法】**
  1. 严格坚持**一个 `nodeId` 在同一 Relay 上只能由一个活跃宿主进程持有**：同一台机器若使用桌面端内置 `PaFleetManager` 管理节点，CLI 仅用作独立调试或在 `pa-desktop.json` 关闭 `autoConnectNode` 后切由 CLI 托管；
  2. 跨机器或多进程部署（包括测试与容器）务必各自生成/配置唯一 `nodeId` 与隔离的 `EQUAXIS_HOME`，严禁跨主机复制 `~/.equaxis/pa-node.json`；
  3. 排查 PA 断连闪烁时，优先检查 Relay 日志或是否本机同时运行了多套 Equaxis 进程（开发态 + 打包态 + CLI）复用同一主目录配置。
- **【对应门禁/测试防线】**
  - [src/pa-relay/local-relay.mjs](../src/pa-relay/local-relay.mjs)
  - [desktop/src/main/pa-fleet-manager.ts](../desktop/src/main/pa-fleet-manager.ts)
  - [tests/pa-relay-and-warm-pool.test.mjs](../tests/pa-relay-and-warm-pool.test.mjs)
  - [desktop/tests/pa-fleet-manager.test.mjs](../desktop/tests/pa-fleet-manager.test.mjs)

### 5.3 空 `catch {}` 隐瞒真实故障与审计盲区

- **【症状现象】**
  功能看似“没有报错崩掉”，但实际完全不工作（如剪贴板无响应、配置改完未保存、Hooks 未执行、热更新静默失败），且桌面日志与控制台一片空白，导致缺陷潜伏极久。
- **【真实根因】**
  早期代码在异步回调或磁盘读写处大量编写 `catch {}` / `.catch(() => {})` 直接吞掉错误，既不打日志也不上报降级状态；更糟的是，合法的良性降级（如清理已删除的临时目录）和偷懒吞错混在一起，难以靠人工审查清零。
- **【正确解法】**
  1. 对主业务路径、IPC、网络与配置落盘，严禁空 `catch`——必须记录脱敏诊断日志（注意先经 `#protocol/secrets` 脱敏）、更新错误可见态或向调用方抛出可读错误；
  2. 仅当确实属于**已知且无害的防御性降级**（如可选缓存文件尚未创建、进程已提前退出）时，允许保留空 `catch`，但**必须**在紧邻注释写明可读原因：`// catch-ok: <具体理由>`（不可仅写无意义的标点或空白）；
  3. 存量历史豁免受 `scripts/error-visibility-baseline.json`（77 处基线）棘轮管控，只减不增。
- **【对应门禁/测试防线】**
  - [scripts/check-error-visibility.mjs](../scripts/check-error-visibility.mjs)（TypeScript Compiler API 扫描全仓 `src`、`packages`、`scripts`、`desktop/src`）
  - [scripts/error-visibility-baseline.json](../scripts/error-visibility-baseline.json)

### 5.4 `.pi/` 迁移 `~/.equaxis/` 残留路径兼容、外部仓库污染与环境变量串扰

- **【症状现象】**
  1. 老用户升级后原有 `auth.json`、`models.json`、`skills` 与历史会话看似“丢失”；或者相反，用户在 `~/.equaxis/agent/` 修改的新配置被旧 `~/.pi/agent/` 回写覆盖；
  2. 在外部业务 Git 仓库运行 Equaxis 后，`git status` 多出 `.pi/` 或被篡改了 `.gitignore`；
  3. 工具子进程继承了宿主的 `PI_SESSION_ID` / `PI_CODING_AGENT_DIR` 等内部环境变量，误判嵌套运行上下文。
- **【真实根因】**
  全局存储与项目运行态目录从早期 `~/.pi/agent` 与工作区内 `.pi/runtime` 迁移至 `~/.equaxis/agent` 与 `~/.equaxis/projects/<slug>-<hash12>/` 后，若各模块各自拼路径，极易出现双轨写乱、破坏性迁移或遗漏旧版只读回退；而沙箱派生子进程时未清洗 `PI_*` 变量会导致内部状态泄漏。
- **【正确解法】**
  1. 全仓统一使用 `#protocol/equaxis-paths` 提供的路径解析与 `migrateLegacyPiAgentDirIfNeeded()`：严格执行**非破坏性、不覆盖目标已有文件、带 `.equaxis-migrated.json` 标记的幂等迁移**，旧 `~/.pi/agent` 保持原样只读兼容；显式传入 `EQUAXIS_AGENT_DIR` 或 `PI_CODING_AGENT_DIR` 时跳过自动迁移；
  2. 项目运行态产物（Swarm、Telemetry、Approvals、Worktrees）统一写入 `~/.equaxis/projects/<slug>-<hash12>/runtime/`，外部 Git 仓仅幂等维护 `.git/info/exclude`（自动适配 linked worktree 的 commonDir），绝不篡改 `.gitignore` 或在外部仓生成 `.pi/`；
  3. `.pi/extensions/sandbox.ts` 等工具执行器向子进程派生前剥离内部 `PI_*` 变量并映射为干净的 `EQUAXIS_*` 元数据；
  4. 文档中提及旧版配置或旧路径迁移时，必须明确注明“旧版/废弃/迁移”，且严禁出现非法包名或过时版本号断言。
- **【对应门禁/测试防线】**
  - [tests/equaxis-paths-and-migration.test.mjs](../tests/equaxis-paths-and-migration.test.mjs)
  - [scripts/check-docs-drift.mjs](../scripts/check-docs-drift.mjs)

### 5.5 测试夹具遗漏 `EQUAXIS_HOME` / `EQUAXIS_E2E_HOME` 与遥测路径解析分裂，污染宿主机 `~/.equaxis/projects/`

- **【症状现象】**
  每运行一轮 `npm test`、桌面单测或安全评估脚本，宿主机真实 `~/.equaxis/projects/` 目录就会无声多出几十甚至上百个临时项目目录（实战审查时曾累计出现 **3,266 个**测试残留垃圾目录，几乎占满整个 `projects/` 目录）。
- **【真实根因】**
  两处设计缺陷叠加导致测试环境与真实环境路径发生分裂与击穿：
  1. **路径解析分裂**：`packages/observability/paths.mjs` 的 `resolveTelemetryRoot()` 过去没有统一复用 `#protocol/equaxis-paths` 的 `resolveEquaxisHomeDir()`，而是手写 `homeDir || env?.EQUAXIS_HOME || os.homedir()`，完全忽略 `EQUAXIS_E2E_HOME`、`HOME` 与 `USERPROFILE`，也不做 `.equaxis/agent` / `.pi/agent` 末尾剥离归一。当测试只改写了 `HOME` / `USERPROFILE` 或设了 `EQUAXIS_E2E_HOME` 时，Windows 上 `os.homedir()` 依然直指宿主机用户目录，直接把遥测与项目目录写进了真实 `~/.equaxis/projects/`；
  2. **测试夹具遗漏**：`tests/helpers/isolated-home.mjs` 的 `withIsolatedHome` 早期只覆盖 `HOME`、`USERPROFILE`、`PI_CODING_AGENT_DIR`、`EQUAXIS_HUB_STATE_DIR` 与 `EQUAXIS_HUB_PORT`，遗漏设置 `EQUAXIS_HOME`、`EQUAXIS_E2E_HOME` 与清理 `EQUAXIS_AGENT_DIR`；而不少旧测试与评估脚本（如 `scripts/eval-suites/schedule-approval.mjs`）调用 `discoverAndLoadExtensions` / `getWorkspaceTelemetryHub` 时根本未启用隔离夹具。
- **【正确解法】**
  1. **单一权威路径源**：`packages/observability/paths.mjs` 的 `resolveTelemetryRoot` 改由 `#protocol/equaxis-paths` 的 `resolveEquaxisHomeDir(homeDir, env)` 统一解析（优先级：显式 `homeDir` → `EQUAXIS_HOME` / `EQUAXIS_E2E_HOME` → 平台感知 `HOME` / `USERPROFILE` → `os.homedir()`）；
  2. **全环境变量隔离夹具**：`tests/helpers/isolated-home.mjs` 统一接管 `HOME`、`USERPROFILE`、`EQUAXIS_HOME`、`EQUAXIS_E2E_HOME`、`PI_CODING_AGENT_DIR`、`EQUAXIS_HUB_STATE_DIR`、`EQUAXIS_HUB_PORT="0"` 并清理 `EQUAXIS_AGENT_DIR`（结束时精确还原并带重试删临时目录）；所有涉及配置、扩展加载、评估与遥测落盘的测试/评估套件必须接入隔离环境，验收标准为运行前/后宿主机 `~/.equaxis/projects/` 目录数**增量严格为 `0`**。
- **【对应门禁/测试防线】**
  - [packages/observability/paths.mjs](../packages/observability/paths.mjs) & [packages/protocol/equaxis-paths.mjs](../packages/protocol/equaxis-paths.mjs)
  - [tests/helpers/isolated-home.mjs](../tests/helpers/isolated-home.mjs) & [scripts/eval-suites/schedule-approval.mjs](../scripts/eval-suites/schedule-approval.mjs)
  - [tests/observability-kernel.test.mjs](../tests/observability-kernel.test.mjs) & [tests/equaxis-paths-and-migration.test.mjs](../tests/equaxis-paths-and-migration.test.mjs)

### 5.6 Trace 链路断链与埋点陷阱：`EQUAXIS_SPAN_ID` 键名不一致、`abort_requested` 双写与 `equaxis-reliability-state` 膨胀（26.87% 行数 / 4.42% 字节）

- **【症状现象】**
  1. Desktop → Hub → Pi CLI → Swarm / Subagent 多级调用下，常驻或预热认领的 Pi 进程后续轮次以及子智能体/Swarm Worker 产生的 Span 无法串联回当前轮次的父 Trace/Span（`parentSpanId` 断链）；或子代理遥测事件名出现畸形的 `subagent_subagent_spawn` 双重前缀；
  2. 用户或信号触发中止时，遥测流中连续出现两条 `abort_requested` 事件；
  3. 长会话的 `.jsonl` 会话文件行数膨胀，其中 `equaxis-reliability-state` 自定义条目在历史样本实测占到全部行数的 **26.87%**（字节占比 **4.42%**），而加入节流控制器后若 `agent_end` 仅改内存对象且复用旧 `dirty` 标志，会导致最终 JSONL 中遗留过期 `active` 状态。
- **【真实根因】**
  1. **Trace 环境变量与常驻进程逐轮传播断点**：Hub Daemon（`control-plane.mjs` → `pi-rpc-backend.mjs`）冷启动子进程时注入了 `EQUAXIS_TRACE_ID` 与 **`EQUAXIS_PARENT_SPAN_ID`**，但早期向常驻进程发送 `prompt` RPC（或 `warmPool.claim` 认领复用）时未更新运行中扩展/Hub 上下文；同时 `.pi/extensions/swarm.ts` 与早期 `swarm-manager.mjs` 误读不存在的 `EQUAXIS_SPAN_ID`，`.pi/extensions/subagent-engine.ts` 无条件拼接 `"subagent_"` 前缀；
  2. **生命周期重置过早**：`.pi/extensions/reliability-harness.ts` 早期在 `agent_end` 末尾立刻调用了 `resetRun()`，清除了 `runCtl.hasRecordedAbort()` 状态标志；随后 Pi 框架在同一次中止收尾中紧接着触发 `agent_settled({ aborted: true })`，看到 `!runCtl.hasRecordedAbort()` 为真，于是再记录一次 `abort_requested`；
  3. **无条件快照与活引用共享缺陷**：`turn_end` 原本每次无条件 `appendEntry` 导致行数刷屏；引入 `createStatePersistController` 节流后，若 `persistedHarnessState()` 直接返回活引用（如 `mission` 对象）且 `flushIfDirty` 只认布尔 `dirty` 而不重新核对完整持久化 JSON，一旦 `turn_end` 写盘清零 `dirty` 后再改 `mission.status = "completed"/"aborted"`，终态就会丢落盘（且若测试 mock `appendEntry` 只存引用不作 `JSON.parse(JSON.stringify(...))` 会掩盖此缺陷）。
- **【正确解法】**
  1. 全链路统一 `traceContext`：HTTP 请求头 `x-equaxis-trace-id` / `x-equaxis-parent-span-id` → 子进程启动环境变量 `EQUAXIS_TRACE_ID` / **`EQUAXIS_PARENT_SPAN_ID`** + 常驻/预热（`warmPool.claim`）Pi RPC 经 `src/hub-daemon/rpc-trace-coordinator.mjs`（由 `rpc-helpers.mjs` 拆出并再导出）与 `src/harness/trace-router.mjs` 联动，在空闲同步 `/equaxis-trace context`/`clear`（并同步清空进程 `EQUAXIS_TRACE_ID`/`EQUAXIS_PARENT_SPAN_ID`）、运行中前置 `/equaxis-trace queue <behavior> <msgHash> <traceId|none>`（`drop`/`clear-queue`，`get_commands` 与转发严格校验 `c?.source === "extension"` 与 `resp?.data?.disposition === "handled"` 且不固化超时否定缓存，且 `enqueueRemote`/`dropRemote` 只要发出命令即无条件置脏 `remoteTraceDirty = true`，若回执超时/失败再标记 `remoteQueueUncertain = true` 并在后续空闲同步 `syncIdleTrace` 强制发送 `/equaxis-trace clear-queue` 后重新校准，空文本统一走 `computeTraceMsgHash("")`），并在真实 Pi 1.8.0 `turn_start -> message_start(user)`（跳过 `system` 工具声明消息）按 `steer > followUp` + `msgHash` 原地 `rebindActiveSpanTrace("active-turn")`；`subagent-engine.ts` 先判定 `startsWith("subagent_")` 再补前缀；
  2. `reliability-harness.ts` 改用 `agentRunEnded` 标记将 `resetRun()` 推迟到 `agent_settled` 判重之后，配合 `updateMissionFromPrompt`（含密钥首任务经 `redactSensitiveValue`/兜底 `"[redacted task]"` 脱敏激活）、`reactivateMissionForRun`、`settleMissionOnAgentSettled` 与 `resolveEffectiveSettledAborted`（结合 `isAssistantEntryOmittedInBranch` 检查 `context_edit(replacement: null)` 及 `session_compact_failed`），使自动重试/续跑保持 `completed`、退避 `abortRetry()` 收敛 `aborted`、重试耗尽与 compaction 失败维持 `failed`，杜绝重复 `abort_requested`；
  3. 通过 `src/harness/session-state.mjs` 实现：`persistedHarnessState()` 对 `mission` 和 `costWarnedThresholds` 浅拷贝消除活引用共享；扩展启动时 `statePersist.reset(state)` 建立首轮基线（未初始化跳过仅严格匹配精确异常消息）；`flushIfDirty()` 在 `agent_end`/`agent_settled`/`session_shutdown` 重新比较 `JSON.stringify(persistedHarnessState(state)) !== lastFullJson` 保障终态落盘（测试中以 `JSON.parse(JSON.stringify(...))` 序列化快照验证）；同时 `snapshotToolCheckpoint` `catch` 记录脱敏错误，高噪声启动事件降为 `level: "debug"`，`l1-decisions.jsonl` 接入 `createRotatingJsonlStore`。
- **【对应门禁/测试防线】**
  - [.pi/extensions/swarm.ts](../.pi/extensions/swarm.ts) & [src/swarm/swarm-manager.mjs](../src/swarm/swarm-manager.mjs) & [packages/observability/span.mjs](../packages/observability/span.mjs)
  - [src/hub-daemon/control-plane.mjs](../src/hub-daemon/control-plane.mjs) & [src/hub-daemon/pi-rpc-backend.mjs](../src/hub-daemon/pi-rpc-backend.mjs) & [src/hub-daemon/managed-sessions.mjs](../src/hub-daemon/managed-sessions.mjs)
  - [.pi/extensions/reliability-harness.ts](../.pi/extensions/reliability-harness.ts) & [src/harness/session-state.mjs](../src/harness/session-state.mjs) & [.pi/extensions/subagent-engine.ts](../.pi/extensions/subagent-engine.ts)
  - [tests/trace-observability-eval-regression.test.mjs](../tests/trace-observability-eval-regression.test.mjs)（含终态序列化回归）& [tests/hub-lifecycle-wave3.test.mjs](../tests/hub-lifecycle-wave3.test.mjs)（双轮热同步 + 预热认领）& [tests/observability-kernel.test.mjs](../tests/observability-kernel.test.mjs)

### 5.7 `DiagnosticsBundle` 日志采集路径与实际 `~/.equaxis` 布局脱节及 JSON 引号凭据漏脱敏

- **【症状现象】**
  用户从桌面端导出“诊断包（Diagnostics Bundle）”提交排查，压缩包 `recent-logs.txt` 里既找不到 Hub / PA Hub / Launcher 核心进程日志，也找不到当前项目的 `telemetry/events.jsonl`，甚至仅显示 `[diagnostics] No desktop log files found.`；同时若日志内包含 JSON 格式的 `"apiKey": "..."` 字段，存在脱敏漏网风险。
- **【真实根因】**
  1. `desktop/src/main/diagnostics-bundle.ts` 的 `collectRecentLogs(homeDir, ...)` 早期只扫描虚设的 `<equaxisHome>/logs` 和 `<equaxisHome>/telemetry`，而 Hub 真实日志分别位于 **`hub/hub.log`**、**`pa-hub/hub.log`**、**`launcher/launcher.log`**，项目级遥测则位于 **`~/.equaxis/projects/<slug>-<hash12>/telemetry/events.jsonl`**（且 `homeDir` 传入的可能是 `~/.equaxis` 也可能是隔离测试根路径，须区分 `userHome` 与 `equaxisHome`）；此外早期 `fs.readFileSync` 全量读大日志文件存在内存膨胀风险；
  2. `scrubLogText()` 仅用 `redactSecretText` 和不带 JSON 引号键正则 `key[:=]\s*val` 扫描文本，遇到 `"apiKey": "ghp_..."` 这类带双引号与空格的 JSON 行时，键名正则因冒号前被引号隔开而无法命中。
- **【正确解法】**
  1. `collectRecentLogs` 改为对 `<equaxisHome>/hub/hub.log`、`pa-hub/hub.log`、`launcher/launcher.log` 使用有界尾读 `readHubLogTailSafe(..., 150)`（总大小上限 `256 KiB`），并通过 `resolveProjectTelemetryFiles` 调用 `packages/observability/index.mjs` 的 `listTelemetryCandidateDirs`（打包态回退到 `resolveDesktopProjectDataDir`）精准定位当前项目 `telemetry/events.jsonl`；
  2. `scrubLogText` 在通用键值脱敏前优先匹配 JSON 引号键值正则 `("(?:api[-_]?key|apikey|token|secret|password|passwd|authorization)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")` 替换为 `$1[REDACTED]$3`，覆盖标准 JSON/JSONL 敏感键值字段脱敏且通过 ESLint 正则转义检查。
- **【对应门禁/测试防线】**
  - [desktop/src/main/diagnostics-bundle.ts](../desktop/src/main/diagnostics-bundle.ts)
  - [desktop/tests/diagnostics-bundle.test.mjs](../desktop/tests/diagnostics-bundle.test.mjs)

---

## 第六章：其他高频工程门禁与架构红线速查

### 6.1 Pi 核心三件套锁版本漂移与 `package-lock.json` 不一致

- **【症状现象】**
  本地能跑但 CI 报错 `Pi version check failed` 或出现 `@earendil-works/pi-ai` 类型分裂导致 `.pi/extensions/` 扩展运行期与编译期行为不一致。
- **【真实根因】**
  `package.json` 中 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui` 三个包若使用了 `^` / `~` 范围前缀或版本号不同步，或者 `npm install` 后锁文件与 `node_modules` 磁盘版本漂移，会引发 API 签名错位。
- **【正确解法】**
  三件套必须保持完全一致的精确 SemVer（禁止范围符号），升级统一使用 `npm run bump:pi`（`scripts/bump-pi.mjs`），并在提交前验证锁文件与磁盘一致性。
- **【对应门禁/测试防线】**
  - `node scripts/check-pi-versions.mjs --strict-lockfile`（Commit `a836d50`）

### 6.2 跨包依赖方向越界与 Desktop 静态导入 `src/`

- **【症状现象】**
  打包后的桌面端运行报错 `Cannot find module '../../src/...'`，或架构门禁 `check-arch-deps` 阻断通过。
- **【真实根因】**
  `packages/{protocol,sandbox,memory,observability}` 构成单向无环微内核（`protocol` 零内部依赖）。外围 `desktop/src/` 在生产打包后运行在 `app.asar` + `resources/runtime` 下，静态相对路径导入根仓 `src/` 或私自导入 `packages/*` 内部文件会在打包态彻底失效或破坏微内核边界。
- **【正确解法】**
  内核间严格通过 `#protocol/*`、`#sandbox/*` 等 `package.json#imports` 别名引用；`desktop/src/main` 如需动态加载根仓能力，必须通过 `importRepoModule(...)` 且其入口必须在 `scripts/check-arch-deps.mjs` 的 `DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST` 中注册（共享协议契约建议直接通过 `desktop/scripts/protocol-alias.mjs` 与 `vite.config.ts` 静态编译内联）。
- **【对应门禁/测试防线】**
  - `node scripts/check-arch-deps.mjs`
  - `node scripts/check-types.mjs`（同时检查 `tsconfig.extensions.json` 与 `tsconfig.json`）

### 6.3 扩展注册命令/快捷键与 Pi 内置定义静默冲突

- **【症状现象】**
  新增扩展 `/command` 或快捷键后不生效、覆盖了 Pi 原生行为或引发扩展加载互相覆盖。
- **【真实根因】**
  扩展注册斜杠命令或快捷键时未对照 `@earendil-works/pi-coding-agent` 内置注册表核验，也未将允许的安全覆写登记到白名单。
- **【正确解法】**
  避免使用已被 Pi 内置占用的斜杠命令与快捷键；确需安全增强（如 Equaxis 脱敏版 `/export`），必须在 `scripts/check-extension-commands.mjs` 的白名单显式声明理由。
- **【对应门禁/测试防线】**
  - `node scripts/check-extension-commands.mjs`

### 6.4 主动中止后“晚到事件”复活状态，以及 `ask_user` 混入审批队列

- **【症状现象】**
  1. 用户点击“停止”中止生成后，界面短暂切回空闲，几百毫秒后又被流末尾晚到的 `delta`/`status` 事件重新切回“正在生成”；
  2. 审批栏出现 `ask_user` 弹窗选项，或模型提问与高危命令审批互相劫持。
- **【真实根因】**
  1. 渲染器未维护 `inFlightAborts` / `manuallyAbortedSessions` 守卫窗口，且旧轮次流结束事件与新发送状态竞争；
  2. `ask_user` 与安全权限审批共用底层扩展 UI 通道，若不按交互类型严格分流并在 `approval.resolved` 清理，高危审批规则或队列容易互相串台（`P0-07`、`BUG-011`）。
- **【正确解法】**
  严格通过 `abort-state.ts` 隔离主动中止窗口并在发送新消息时等待在途 abort 完成；在 `hub-daemon` 与 `pi-rpc-adapter` 明确区分 `isAskUserInteraction` 与安全审批队列，`auto` 模式下严禁自动放行 `[sandbox-escalation]`（`P0-02`）。
- **【对应门禁/测试防线】**
  - [desktop/tests/composer-abort-and-approval-ui.test.mjs](../desktop/tests/composer-abort-and-approval-ui.test.mjs)（`BUG-011`、`BUG-004`、`P0-07`）
  - [tests/hub-daemon-modules.test.mjs](../tests/hub-daemon-modules.test.mjs)（`P0-02`、`P0-07`）
  - [desktop/tests/pi-rpc-structured-approval.test.mjs](../desktop/tests/pi-rpc-structured-approval.test.mjs)

---

## 第七章：开发与提交前复用核对清单（Checklist）

> **每次修改代码或提交 PR 前，按所属领域逐项核对以下条目并执行验证命令：**

### A. 通用编码与环境变量隔离清单
- [ ] **禁止空 `catch {}`**：所有异常捕获均有日志/处理/回退，确需忽略时必须带可读理由 `// catch-ok: <原因>`。
- [ ] **禁止裸 `spawn`**：`src/`、`packages/`、`desktop/src/main/` 下不直接裸调 `node`/`npx`/`npm.cmd`/`npx.cmd`，所有 `child_process.spawn` 必带 `windowsHide: true` 或走 `#sandbox/spawn-managed`。
- [ ] **测试环境变量与磁盘隔离**：涉及配置、权限、Swarm、评估或遥测的测试文件，已在初始化清理 `EQUAXIS_DESKTOP_PERMISSION_MODE` 并通过 `withIsolatedHome` / `globalConfigPath` / `port: 0` 完全隔离 `EQUAXIS_HOME`、`EQUAXIS_E2E_HOME`、`HOME`、`USERPROFILE` 与端口；临时目录放在 `os.tmpdir()` 并在 `t.after` 销毁，确保宿主机 `~/.equaxis/projects/` 增量为 `0`。
- [ ] **禁止硬编码工作区 `.pi/`**：外部仓库仅可幂等维护 `.git/info/exclude`，所有运行态数据写入 `~/.equaxis/projects/<slug>-<hash12>/runtime/`，路径解析统一复用 `#protocol/equaxis-paths` 的 `resolveEquaxisHomeDir`。
- [ ] **Trace 与埋点纪律**：父子 span 传递统一使用 `EQUAXIS_PARENT_SPAN_ID`（及 HTTP 头 `x-equaxis-trace-id` / `x-equaxis-parent-span-id` 与 `/equaxis-trace context|clear|queue|drop|clear-queue` + `rebindActiveSpanTrace`）；Trace 轮次标识仅读 `items[0]` 生成 `${traceId}@${anchor}` 并经 `legacyRunIds` / 严格精确 ID 寻址（禁用 `#N` 与裸 `traceId` 多轮歧义）；共享遥测目录按 `projectCwd` 过滤并阻断跨项目写删/快照读；周期状态落盘在终态做完整 JSON 比对（禁共享活引用）；回归用例、诊断包与 OTLP（含 `equaxis.source`/`equaxis.session.id`）导出经 `#protocol/secrets` 脱敏。

### B. Electron / IPC / Windows 桌面端清单
- [ ] **主渲染安全边界**：所有浏览器能力调用确认是否受 `sandbox: true` 或 `security-hardening.ts` 权限白名单限制；新增权限只对可信主源主帧放行。
- [ ] **非阻塞 IPC 与环回熔断**：配置保存类 IPC 在本地落盘后立即返回，后台异步建立 WebSocket/网络连线并带 epoch 代际保护；默认探测本地环回端口（如 TTS `127.0.0.1:8881`）的功能必须具备端点级冷却熔断与静默降级。
- [ ] **RPC 与 IPC 契约 1:1 同步**：新增业务方法走 `desktop/src/shared/rpc/domains/*.ts`；新增 Electron 原生 `handleTrusted("equaxis:...")` 通道同步登记至 `desktop/tests/rpc-registry.test.mjs` 的 `ELECTRON_LOCAL_CHANNELS` 与 `NON_RPC_API_MEMBERS`。
- [ ] **打包态判定与退出链**：涉及打包态分支一律用 `resolveIsTrulyPackaged()`（不直接信 `app.isPackaged`）；涉及重启/退出链路确保不跳过 `before-quit` 异步清理、清理失效 `EQUAXIS_DEV_URL` 并尊重 `DEV_SUPERVISOR_RESTART_EXIT_CODE (75)`。
- [ ] **Windows Shell 兼容**：受管沙箱命令不依赖 MSYS2 Git Bash，PowerShell 命令不使用 `&&`/`||`/`/dev/null`。

### C. 前端 UI、包体积与 i18n / a11y 清单
- [ ] **严控首屏包体积与懒加载**：不向 `App.tsx`、Store Slice（如 `session-agent-actions.ts`）或 `SettingsModal.tsx` 静态导入重型模块/Tab/视图；`vite.config.ts` 中 `manualChunks` 不切入共享业务文件，确认 `index.html` 不出现惰性 chunk 的 `<link rel="modulepreload">`。
- [ ] **局部行数棘轮**：`SessionSidebar.tsx < 800`、`desktop-runtime.ts <= 854`、`ModelsTab.tsx <= 1433`、`hub-daemon-client.ts < 1500`、`reliability-harness.ts <= 350`、`ComposerBox.tsx <= 800`、`scripts/equaxis.mjs <= 800`，且全仓文件 `< 1500` 行。
- [ ] **UI 源码正则契约与快捷键**：调整布局类 `.tsx` 的 `className` 时保持 `mini-pane-layout.test.mjs` / `models-tab-layout.test.mjs` 断言前缀词序不被打乱；需要穿透编辑框的快捷键（如 `Shift+Tab`）在 `isEditable` 内显式放行并排除 `.xterm` 与遮罩弹窗。
- [ ] **设置搜索锚点对齐**：新增 `SETTINGS_SEARCH_INDEX` 项必在对应 `settings/**/*.tsx` 元素挂载同名 `id="..."`。
- [ ] **零 `isZh ?` 与无障碍标签**：所有文案进入 `locales/{zh,en}/*.ts`；所有纯图标 `<button>` 均具非空 `aria-label`。
- [ ] **Swarm & 模型细节**：Swarm 协调派单必传 `callerSessionId`，Worker 必含 `EQUAXIS_REQUIRED_EXTENSIONS: "swarm"`；导入模型走 `buildImportedModelEntry` 优先继承内置目录推理与上下文能力；使用 PA 时确认同一 `nodeId` 不同时被本机 CLI 与 Desktop 双重抢连。

### D. 一键验收命令矩阵

```powershell
# 1. 全仓静态门禁（类型、包依赖、spawn 卫生、Pi 锁版本、空 catch、行数、命令冲突、i18n 棘轮、a11y 图标、文档漂移）
npm run check

# 2. 桌面端类型、Lint 与构建
npm --prefix desktop run typecheck
npm --prefix desktop run lint
npm --prefix desktop run build

# 3. 核心全量测试与桌面关键门禁回归（建议设置隔离端口）
npm test
node --test tests/trace-observability-eval-regression.test.mjs tests/observability-kernel.test.mjs tests/equaxis-paths-and-migration.test.mjs
node --test desktop/tests/bundle-size.test.mjs desktop/tests/rpc-registry.test.mjs desktop/tests/models-tab-layout.test.mjs desktop/tests/mini-pane-layout.test.mjs desktop/tests/swarm-ui.test.mjs desktop/tests/swarm-task-tree-and-eval.test.mjs desktop/tests/security-hardening.test.mjs desktop/tests/terminal-win-helpers.test.mjs desktop/tests/windows-desktop-shell.test.mjs desktop/tests/pa-fleet-manager.test.mjs desktop/tests/voice-tts.test.mjs desktop/tests/diagnostics-bundle.test.mjs
```
