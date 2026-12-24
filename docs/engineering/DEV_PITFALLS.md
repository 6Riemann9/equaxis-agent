# Equaxis 开发踩坑全记录与防回归红线

> 适用基线：2026-07-23 至 2026-12-15（覆盖 v0.1–v1.5+ 全量 310 次提交、2026-12-03 架构设计评审、2026-12-07 手工验收台账 `BUG-001`–`BUG-026`、2026-12-08 E2E+白盒审计 89 项去重缺陷与 PR `#180`–`#229`、2026-12-14 PA 远控实测、2026-12-15 Trace I/O 审计与 Agent 全链路生命周期 88 项深度审计）。
>
> 配套词表见根目录 [GLOSSARY.md](../../GLOSSARY.md)；面向终端用户的运行排查见 [TROUBLESHOOTING.md](../TROUBLESHOOTING.md)。

这份文档专给后续开发者和编码 Agent 看。记录的不是功能流水账，而是 Equaxis 开发过程中真实撞过的墙、根因、不可破坏的不变量，以及截至 2026-12-15 仍未修完的明确缺口。

---

## 动手前先看：19 条防打架红线

1. **进程派生一律走 `#sandbox/spawn-managed`**。Windows + Node 24 对 `.cmd`/`.bat` 裸调 `execFile`/`spawn` 会直接报 `EINVAL` 或弹黑窗；打包态无全局 Node 时必须用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`。
2. **微内核边界不能抄近路**。`#protocol` 零内部依赖；`#sandbox`、`#memory`、`#observability` 互相禁止横向导入；外围代码只能用 `#*` 子路径别名；桌面端走构建期静态别名或白名单 `importRepoModule`。
3. **三端权限与审批不能各写一套**。所有模式定义都在 `#protocol/permission`（当前 7 档含 `zen`）；`auto` 模式严禁自动批准 `high` 或 `blocked`；`ask_user` 与审批队列必须彻底隔离。
4. **不要把任何易变文本塞进 `systemPrompt` 前缀**。动态记忆、`ageLabel`、任务清单、频繁抖动的工具列表放进前缀会让 KV Prefix Cache 失效（实测激活 Swarm 曾把命中率拉低到 `0.0004`）。
5. **外部工作区零瞬态污染**。运行日志、审批队列、记忆、Swarm、任务图、Companion 状态默认写 `~/.equaxis/projects/<slug>-<hash12>/`，禁止把 `.pi/runtime/` 写进外部项目目录。
6. **空 `catch` 必须写原因，不能吞错**。`check-error-visibility.mjs` 用 TS AST 扫描空 `catch`，合理忽略必须加 `// catch-ok: <具体原因>`。
7. **`events.jsonl` 严禁默认内联大段正文**。主遥测流是 `5 MiB × 5` 轮转预算，重度编码单任务正文可达 `1–1.5 MB`，5 个 Swarm Worker 并发半小时就会冲穿归档。正文留在本机 `sessions/*.jsonl`，需要固化评测时走 Copy-on-Save 脱敏快照。
8. **Pi 事件锚点别读 `getLeafId()`**。Pi `agent-session.js` 先派发扩展事件后写 `sessionManager.appendMessage()`，在 `message_end` 里读 `getLeafId()` 必然拿到上一条消息（Off-by-One）；精确指针必须取 `turn_end` 原生 `event.messageEntryId` 和 `toolResultEntryIds`。
9. **桌面弹窗与浮层别放进 `overflow-hidden` 或 `will-change: transform` 祖先内部**。`ComposerPlusMenu` 和 `CheckpointRestoreDialog` 都踩过被父容器裁成 0% 可见或囚禁在窄分屏里的坑，必须用 Portal 挂载并处理滚动脱锚与焦点陷阱。
10. **所有路径删除/回滚操作禁止跟随叶节点符号链接**。Rust `git.discard` 与 `checkpoint.restore` 曾因 `canonical_path` 解引用叶链接，把符号链接指向的真实源码目录直接删光。
11. **会话结束态认 `agent_settled` 且必须尊重 `agent_end.willRetry`**。Pi 在 429/502/503 自动重试、溢出压缩或 `agent_before_settle` 续跑时会先发 `agent_end({ willRetry: true })`；全链路（Hub / Bridge / Renderer / Replay / 定时任务）遇 `willRetry: true` 严禁判空闲、严禁触发 `flushNextQueuedPrompt` 或弹错/完成矛盾通知；同时向前端透传 `compaction_start/end` 与 `auto_retry_start/end` 避免黑盒假死。
12. **PA 远控审批严禁走 WebRTC 直连，且新对话必须先回 `dispatch_ack` 与 `turn_bound`**。审批强制走带 HMAC-SHA256 签名的 WSS 链路；新对话不能等 `cmd_result` 才关联会话并吐首字。
13. **严禁在 `before_agent_start` 返回旧版 `{ systemPrompt }`，且 `context` 钩子仅作单次临时投影**。Pi 1.8.0 会把 `{ systemPrompt }` 映射为 `forceSystemPrompt`，每次 `tool_search` 激活延迟工具都会拍扁增量 `system` 并 100% 击穿 KV-Cache——必须就地改 `event.systemPromptOptions`；`context` 钩子操作的是单次 `structuredClone(messages)` 临时视图，mid-turn 复诵不得在首次调用即清零 flag，也不得在其中写脏持久化闭包（如 `loadedMemoryPaths`）。
14. **扩展钩子顺序与 Pi 真实生命周期语义不可凭记忆假设**。`.pi/extensions/contracts.json` 中 `sandbox` 必须早于 `reliability`（否则 `equaxisExecution` 恒为 `undefined`），`context-hygiene` 必须早于 `task-todos`（否则 `equaxisTestVerdict`/`spilledOutputPath` 恒为 `undefined`）；`agent_before_settle` 触发时 Pi 已清空 `activeRun` 致 `ctx.signal` 恒为 `undefined`，钩子内异步 LLM 审查必须自带内部超时并在 `agent_settled` 清理 `frozen`；Pi 的 `fileOps` 字段名为 `read/written/edited`（没有 `modified`）。
15. **上下文压缩与防爆必须同时盯紧“Token 窗”与“HTTP 请求体字节（MB）”**。1M 窗口模型遇 ~4 MB 网关反代上限时，纯按 Token 压缩永远来不及；必须在 `context` 钩子按轮次+字节预算淘汰旧 `toolResult` 图片、在 `session_before_compact` 裁剪旧图与巨型 `assistant` `toolCall.arguments`（Pi 序列化默认不裁 `toolCall` 入参），并避免摘要任务继承 `thinkingLevel: max` 卡死。
16. **Windows 必须按一等公民设计：透明 Shell、MSYS 路径与先杀进程树**。`os-sandbox` 路由 PowerShell 时必须透传真实 `shellUsed`、覆盖中英文 heredoc 提示并按 PowerShell 语义评估高危命令；路径校验与凭据护栏统一规范化 MSYS `/c/Users/...` 与盘符大小写；停止带子/孙进程（`equaxis.mjs -> pi-coding-agent`）的 RPC 时必须**先 `killProcessTree(pid)` 再清理句柄**，严禁先单杀父 PID 导致 `taskkill /T` 漏杀孙进程；容器卷挂载在 Windows 下映射到容器内 POSIX 路径（如 `/workspace`）。
17. **异步锁重入走 `AsyncLocalStorage`，多进程日志轮转必须加文件锁**。同进程并发异步操作共享进程级 `Map` 会互相穿透互斥锁；多进程/Swarm 并发写同一 `events.jsonl` 时 `rotateIfNeeded` 无锁会删毁整代 5 MiB 归档，Windows 写入与重命名必须带 `EPERM/EBUSY` 重试。
18. **主线修一处生命周期，必须横扫 4 条旁路并按会话记住审批模式**。凡改启动、中止、权限模式、模型/凭据环境、代理/离线策略或事件收口，必须同步核对 **Direct `PiRpcAdapter` / `Hub Daemon`（含 `Warm Pool`） / `Desktop 定时任务` / `侧聊 Side Chat`**；审批模式按单会话持久化记住（含 `zen`，重载/重连不强降回 `default`，仅在策略禁用时拦截，且新建会话与 Warm Pool 自动补热仍走安全默认）。
19. **拒绝空心 Mock 假绿：测试必须优先覆盖真实运行态与极端边界条件**。AI 协作开发下，只 mock 上下游、只测单文件 Happy Path 的单元测试几乎没有防护价值（本轮审计里 `contracts.json` 顺序倒置、`agent_before_settle` 的 `ctx.signal === undefined`、多进程并发轮转毁档、Windows PowerShell 中文报错、4 MB 多模态请求体爆包全都是在全绿 mock 单测眼皮底下漏网的）。新增/修复任何核心能力时：① 优先跑真实集成与运行态链路（按 `contracts.json` 真实组装扩展、真实子进程/文件锁/IPC/JSONL/SQLite、真实 Windows 路径与沙箱语义），只隔离外部付费 LLM 网络本身；② 强制覆盖关键边界条件（空/超大体积、多模态大字节、并发竞态与乱序分片、中途 `abort`/`error`/`willRetry`/超时、进程崩溃与断线重连、跨盘符/大小写/symlink/MSYS 路径、脏配置与异常回退）。

---

## 一、Windows 平台、进程派生、编码与打包

### 1. Node 24 派生 `.cmd`/`.bat` 报 `EINVAL` 与弹窗闪烁
- **现象**：Windows 下调用 `tsc`、`npm`、`npx`、Hook 脚本触发 `EINVAL`，或桌面端后台拉起子进程反复闪烁黑色控制台窗口。
- **根因**：Node 24 收紧了 Windows 下对 `.cmd`/`.bat` 禁用 `shell` 时的校验；直接开 `shell: true` 又容易引入参数注入并弹出窗口。
- **解法与红线**：`packages/sandbox/spawn-managed.mjs` 统一收口 `resolveWindowsCmdInvocation` 与 `resolveNodeInvocation`，对 `npm`/`npx` 直接推导 `npm-cli.js`/`npx-cli.js` 用 `process.execPath` 启动，其余 `.cmd`/`.bat` 走 `cmd.exe /d /s /c` + `escapeWindowsCmdArg` + `windowsHide: true` + `shell: false`。由 `scripts/check-spawn-hygiene.mjs` 作为 CI 门禁守护（提交 `ab894fe`、`0aa1b39`）。

### 2. Windows 默认 `os-sandbox` 内 `npm test` / `node --test` 子进程报 `spawn EPERM`（P0）
- **现象**：验收台账 `BUG-008`。在 Windows 默认 `os-sandbox` 里执行测试命令，主进程能起来，派生子进程直接报 `Error: spawn EPERM`。
- **根因**：受限令牌、Job Object 与工作目录权限配置在子进程创建链路缺少必要权限或环境变量继承，且 `createPiBashOperations` 一度遮蔽外层 `options` 丢失 `baseEnv`/`existsSyncImpl`。
- **解法与红线**：PR `#189`（`b8cb024`）修通 Windows 原生沙箱子进程创建边界与 `options` 继承；所有修改 `windows_sandbox` 后必须跑通 `tests/sandbox-kernel.test.mjs` 中的 `Windows live native` 实测用例。

### 3. Windows PowerShell 5.1 实时流中文乱码与非 CP936 行内误切 UTF-8
- **现象**：`BUG-003` 中 PowerShell 5.1 语法报错（`ParserError`）在实时卡片里全变 ``；随后 `#212` 修复又引入非 CP936 环境下行内误切 UTF-8。
- **根因**：PowerShell 5.1 语法解析错误发生在首行 `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)` 执行之前，stderr 输出的是系统 OEM/CP936 字节流。Rust `stdio.rs` 只在结束汇总时转码，实时推送直接 `BASE64.encode(slice)` 发了原始 GBK 字节。
- **解法与红线**：PR `#189` 与 `#213`（`e5bc923`）在 Rust `stdio.rs` 和 Node 回退执行器里实现了跨 8KB chunk 的流式 UTF-8 检测与按需 OEM/CP936 增量解码。以后改流输出，绝不能假设 Windows stderr 在首行前已经是 UTF-8，也不能在单字节边界硬切多字节字符。

### 4. Windows 原生沙箱并发 UAF、Low IL 互毁、大仓库 `EACCES` 与伪隔离降级
- **现象**：2026-12-03 架构评审 `P0-4` + 2026-12-08 审计 `P0-05`。
- **根因**：
  1. `SandboxManager::kill()` 释放锁后拿着裸 `job_isize` 调 `TerminateJobObject`，与退出线程 `CloseHandle` 竞争，可能误杀系统复用的句柄（UAF）。
  2. 同工作区并发两个 `sandbox.exec` 时，先退出方直接 `clear_mandatory_label` 恢复 Medium IL，把仍在跑的另一个沙箱打成 `ERROR_ACCESS_DENIED`。
  3. 递归写 NTFS ACL 在大仓库会卡死，改成限制 `max_entries=1500` / `max_depth=6` 后又造成深层目录写入 `EACCES`。
  4. `protectPaths` 命中符号链接时直接中止整次沙箱执行。
- **解法与红线**：PR `#35` 升级 `O(1)` 非递归 `SetKernelObjectSecurity`；PR `#78` 通过纯 Win32 FFI 引入零网络能力 AppContainer；PR `#207`（`9ac9530`）修补 Job 句柄锁、并发 Low IL 引用计数、大仓库深度覆盖与受保护符号链接跳过；WFP 探针在未真正下发内核规则前必须显式保持 `wfp_rules_active = false` 与 `networkEnforcedByKernel: false`（PR `#109`）。

### 5. Windows 短路径（8.3）、盘符大小写、文件锁与 WSL `bash.exe` Stub
- **现象**：
  - `#212` 合入后在 Windows Runner（如 `RUNNER~1`）触发短路径误判（`#213`）。
  - 盘符 `C:\` vs `c:\` 用 `!==` 比较导致 `PreviewManager` 泄漏子进程、Hub 会话匹配失败、编辑器状态错乱（`#124`、`#204`、`#206`）。
  - Windows 文件锁导致 `hub.log` 轮转、临时目录清理（`preview-manager`）、会话写盘频发 `EBUSY`/`EPERM`（`#76`、`#124`、`#207`）。
  - 找 Git Bash 时误命中 `C:\Windows\System32\bash.exe`（WSL 空壳 stub）。
- **解法与红线**：路径比对在 `win32` 一律先规范化并大小写无关（见 `packages/protocol/equaxis-paths.mjs`）；日志轮转遇 `EBUSY/EPERM` 退回原地截断；文件替换与删除带短重试；Git Bash 探测严格过滤 `System32\bash.exe`。

### 6. `npm run test:coverage` 在 Windows + Node 24 静默退出码 `1`
- **现象**：`BUG-001`。跑 `node scripts/check-coverage.mjs` 约 85 秒后空报错退出码 `1`。
- **根因**：仅传 `--test-reporter=lcov --test-reporter-destination=<file>` 不挂控制台 reporter 时，Windows + Node `v24.21.0` 收尾会静默返回 `1`。
- **解法与红线**：PR `#190`（`23ef058`）同时挂载控制台 reporter（`--test-reporter=spec --test-reporter-destination=stdout`）。单测脚本尽量避免 `80ms` 这类固定 `setTimeout` 硬等待（`BUG-002`，改为带上限的条件轮询）。

### 7. Windows 桌面壳：DPI 钳制、最小化负坐标、托盘图标、AUMID 与打包态
- **踩过的坑**：
  - 最小化窗口返回 `(-32000, -32000)` 写进 `window-bounds.json`，下次打开窗口飞出屏幕；`1920×1080 @ 150%` 下 `workArea` 仅 `1280×672`，固定 `minHeight` 卡死缩放。
  - Windows 托盘用 SVG 渲染空白，必须走 `app.asar.unpacked/dist/main/assets/icon.ico` 多帧资源（`#113`）。
  - Windows 开始菜单残留 `Electron.lnk` 会劫持任务栏图标和通知 AUMID（`#118`、`#228`）。
  - 开发态任务管理器显示 `Electron` 而非品牌名，且简单判断 `app.isPackaged` 会和开发态混淆（`#229` 引入 `isTrulyPackagedApp`）。
  - Windows 中文输入法按 `Enter`/`Esc` 时 `isComposing` 偶发漏报，必须同时检查 `e.nativeEvent.keyCode === 229`（`#205`、`#206`）。
  - 打包命名、Windows x64/arm64 混打、macOS universal 残留冗余原生 prebuild（`#111`、`#144`），现由 `desktop/scripts/verify-packaged-layout.mjs` 强制守门。

---

## 二、权限策略、审批流、沙箱隔离与安全纵深

### 1. 三端策略分裂与 `auto` 模式静默放行高危/阻断命令（P0）
- **现象**：架构评审 `P0-1` 与审计 `P0-02` 两次复现同一类架构病：Desktop、CLI、Hub Daemon 各自复制了一份权限判定逻辑，结果 `Hub Daemon` 在 `auto` 模式下仅判断 `!meta.isEscalation && permissionMode === "auto"`，漏掉 `meta.risk !== "high" && meta.risk !== "blocked"`，导致 `rm -rf` 和越界写入直接静默执行。
- **解法与红线**：所有权限模式与风险枚举收敛到 `#protocol/permission`（PR `#124`、`#207`、`#225`）；`auto` 模式永远不得静默批准 `high` 与 `blocked`；`bypass` 只能在 `ISOLATED_SANDBOX_BACKENDS` 内启用；`zen` 模式必须按单会话显式确认并记住该会话选择（重载/重连不强降为 `default`，但新建会话、Warm Pool 补热与组织策略 `disableZen: true` 下绝不隐式继承，且仅在权限校验通过后才写入 `workspaceAuth.zenSessionIds`，删会话必须清理）。

### 2. `StaleEditGuard` 抢跑架空 `externalEditPolicy` 与多根目录沙箱割裂
- **现象**：架构评审 `P0-7` + `BUG-020`。`StaleEditGuard` 在策略判定前硬拦工作区外写入，导致用户配置的 `externalEditPolicy` 实际失效；且 `SandboxSpec` 只认单 `cwd`，用户在项目里配置了 `externalEditRoots` 后策略放行但沙箱仍拦截。
- **解法与红线**：先过策略与 `externalEditRoots` 校验再做快照并发检查；`SandboxSpec` 同步接收多工作根目录元数据（PR `#187`、`#191`）。

### 3. 审批流竞态：`stagedApproval` 劫持 `ask_user`、`sar_` vs `sar-` 错配与文件队列抢跑 404
- **现象**：
  - `P0-07`（`AUDIT-16-05`）：前一次未消费的 `stagedApproval`（60s TTL 内）在 `staged.shift()` 时把紧随其后的真实 `ask_user` 对话框当成过期审批直接取消。
  - 桌面 UI 撤销会话审批规则生成 `sar_<ts36>_<hex4>`，Harness 侧用 `sar-<uuid8>`，导致撤权失效；Code 模式 `ChatApprovalsBar` 曾无视 `rememberForSession === false` 仍显示「允许本会话」且倒计时冻结（`P0-07`）。
  - 审批裁决同时写文件队列和走 RPC，产生抢跑 404 和会话记住失效（`#225`）。
  - 审批记录曾经中英混杂、命令重复输出且倒挂在工具卡片下方（`BUG-004`，PR `#186` 修复）。
- **解法与红线**：`ask_user` 与安全审批走独立事件类型与状态队列，绝不混用 `stagedApproval`；撤权统一按规则签名同步（PR `#207`）；裁决优先走 RPC/Hub 通道（PR `#225`）。

### 4. `policy.mjs` 漏注册工具、宿主机凭据防读漏洞与 Shell AST 绕过
- **踩过的坑**：
  - `BUG-012`：`read` / `ls` / `grep` / `find` / `tool_search` / `settings_panel` 漏注册在 `TOOL_CLASSIFIER_REGISTRY`，全部被误判为未注册中危。
  - `BUG-025`：Auto 模式 + Windows `os-sandbox` 下，`bash` 仍可读取 `$env:USERPROFILE\.pi\agent\auth.json` 等宿主机凭据目录。
  - 早期正则版白名单被 `>|` noclobber 重定向、反斜杠路径 `.e\nv`、`rg --pre <cmd>` 任意命令执行、`git branch`/`tag` 写引用穿透（`7c55de2`、`42de0d8`、评审 `P1-14`）。
  - 切到 AST 引擎（PR `#102`）后，又因未完整覆盖 PowerShell 方法调用、条件括号、变量括号赋值和链式成员访问，误报合法脚本语法错（`#225` 修复）。
  - `KV_SECRET_RULE` 一度把普通代码里的赋值表达式误报成密钥（`#225` 收紧后缀判定）。
- **解法与红线**：新增内置工具必须同步登记 `TOOL_CLASSIFIER_REGISTRY`；`~/.equaxis/agent/**` 与 `.equaxis/auth.json` 在策略和沙箱两层同时封堵；Shell 策略坚持 Fail-Closed AST 解析，不回退正则。

### 5. SSRF、DNS Rebinding TOCTOU 与 TUN Fake-IP（`198.18.0.0/15`）误杀
- **现象**：
  - 早期 `web-crawler.mjs` 在 `fetch` 前做 `dns.lookup` 校验，建连时重新解析存在微秒级 DNS Rebinding TOCTOU 窗口；`network-proxy.mjs` 漏防 IPv6 过渡地址（4in6/NAT64/6to4/Teredo/ULA）。
  - `BUG-009`：在开启代理 TUN 模式的 Windows 开发机上，域名解析到 `198.18.0.0/15`，被代理误杀且 `PRIVATE_IP_BLOCKED` 抢占劫持了真实报错归因。
- **解法与红线**：PR `#46`（`c79b18f`）将 DNS Pinning 下沉到 socket `lookup` 建连层，禁用连接复用且每跳重定向复检；PR `#189` 与 `#225` 把 `sandbox.network.allowTunFakeIp`（默认 `dns` 策略）从配置接到代理校验，并在受信任工作区默认放开公网同时保底 SSRF 代理防护。

### 6. Rust `git.discard` / `checkpoint.restore` 跟随叶符号链接误删真实目录（P0）
- **现象**：`P0-03`（`AUDIT-16-04`）。工作区内有一个未跟踪符号链接指向真实源码目录 `protected_src`，点击 Discard 后真实文件 `protected_src/important.ts` 被直接删掉，符号链接却留在原地。
- **根因**：`path_guard.rs` 的 `resolve_sandboxed_path_allow_missing` 对存在的叶节点调了 `canonical_path`，穿透解引用了链接本身。
- **解法与红线**：PR `#207`（`9ac9530`）改为只规范化父目录、对叶节点用 `symlink_metadata` 检测并直接移除链接本身，绝不穿透删除链接目标。

### 7. Desktop 本地攻击面、MCP 沙箱绕过与导出脱敏缺口（P0）
- **现象**：架构评审 `P0-2` + 审计 `P0-06` + PR `#212`。
  1. 早期 `bridge-server.ts` 缺少启动随机 Token、`Host` 校验和 `Content-Type` 检查，形成本地 CSRF 执行面。
  2. `diagnosticsExportBundle({ outputDir })` 曾未校验目标目录允许写任意路径，且查旧包名 `@mariozechner/pi-coding-agent` 致 `piVersion` 恒为 `null`。
  3. `formatSessionExport` 曾只给 `html` 脱敏，`json`/`markdown` 分支直出明文。
  4. `mcp-sandbox-protocol.ts` 下发 `Referrer-Policy: no-referrer`，导致 `window.open` 处理器在 `referrer` 为空时直接放行 `shell.openExternal()`。
  5. `html-sanitize.ts` 未解码 HTML 实体（`&#114;efresh` 穿透）且只匹配 `</script\s*>`，被 `<script></script/x>` 绕过；同时 `McpAppSandboxView` 漏传 `allowOpaqueOrigin` 导致合法 Action Bridge 被 `CROSS_ORIGIN_BLOCKED` 全拒。
  6. `workspace-trust-service.ts` 内置扩展白名单严重滞后（仅收录 8/28 个），打开含官方扩展的项目就误报 20 项不可信风险（`P2-42`）。
- **解法与红线**：上述全部缺口已在 PR `#144`、`#204`、`#207`、`#212` 封堵并配有 E2E/单测防线。涉及外部 HTML 清洗一律多轮循环清洗+解码实体；`window.open` 对空来源默认 Fail-Closed；所有新增官方扩展必须同步更新信任白名单源。

---

## 三、会话控制面、Pi RPC、Hub Daemon 与并发状态机

### 1. Pi RPC 冷启动无握手、Hub 超时倒挂与扩展首次补装 504
- **现象**：
  - `BUG-026`：新会话启动未等就绪握手就发 `set_model`，触发超时并把原始 `stderr` 泄露给用户，叠加发送卡顿在 `2 ms` 内重复投递两条相同 `input`。
  - `#225`：桌面端 `HubDaemonClient` 调 `/sessions/ensure` 超时只有 `10_000 ms`，低于服务端 `PiRpcSessionBackend` 的 `15_000 ms` 握手预算，客户端提前断连并在服务端留下孤儿会话。
  - 2026-12-14 实测：迁移至 `~/.equaxis/agent` 后，配置含 8 个 `npm:` 扩展包，后台安装 220+ 依赖耗时超过 `45_000 ms` 导致 `POST /sessions/ensure` 报 `504 ETIMEOUT`（装完后实测握手 `7536 ms`）。
- **解法与红线**：服务端 `waitForPiRpcReady` 统一调到 `45_000 ms`，客户端预算升至 `60_000 ms` 并透传脱敏 `publicMessage`（PR `#191`、`#225`）；新会话先握完手再发指令；冷启动扩展补装需通过 `preparing_runtime` 向前端透出进度。

### 2. HTTP 200 后 0-token 假死与 Stream Stall 30s 伪造用户消息
- **现象**：
  - `BUG-024`：100 次模型请求中出现 3 次 HTTP 200 后长时间 0-token 假死（`43.1s` / `106.5s` / `197.3s`），默认 `httpIdleTimeoutMs=300s` 无 TTFT 超时保护且 Trace 误报 `ok`。
  - `P1-24`：早期 `pi-rpc-adapter.ts` 的 30s Stream Stall 自愈机制直接往持久 JSONL 写入一条伪造用户消息，污染会话历史；同时前端 Watchdog 遗漏结算 `tool.status === "running"`，阻碍 LRU 内存回收。
- **解法与红线**：PR `#191`、`#200`、`#204`、`#209` 改为非破坏性流假死探测与状态收敛，严禁后台 Watchdog 往用户 JSONL 里伪造用户消息；超时或中止结算时必须同步终结挂起的工具运行态。

### 3. `agent_end` vs `agent_settled` 竞态、停止后复活与队列死锁
- **现象**：
  - `BUG-007` + `BUG-011` + `E2E-BUG-03` + `P1-04` + `P1-25`：
    1. 点击「停止」后子进程未同步强杀，迟到事件或 `steer` 响应把 `isRunning` 重新翻回 `true`（复活中止态），且中止后仍触发 `PostToolUse` Hook。
    2. 快速回合结束 `1500ms` 内重发相同文本命中后端去重但未复位前端，会话永久卡死。
    3. `reduceAgentEvent` 收到 `agent_end` 时未及时同步运行态或与延迟 `status(false)` 竞态，导致 `flushNextQueuedPrompt` 误判仍忙、排队消息永不出队。
    4. `alreadySettled` 重复状态竞态与 `clear_queue` 定时器未 `unref()` 拖慢退出。
- **解法与红线**：PR `#186`、`#196`（`c5b5c16`）、`#209`（`8772d3a`）建立了乐观清空防双发、`agent_settled` 权威终态、中止防复活守卫、队列出队同步与去重失败复位机制。以后改事件归约，必须同时跑 `desktop/tests/e2e/electron-resilience-m5.spec.ts` 与中止/排队单测。

### 4. 重启复活僵尸 `ask_user`、分屏次级审批丢弃与重复短文本误回滚
- **现象**：
  - `#228`：会话重启后复活旧的僵尸 `ask_user` 卡片，点取消还报 404 无法消除。
  - `P1-01`（`AUDIT-11-03`）：分屏右侧次级会话触发高危审批时，前端因 `sessionId !== activeSessionId` 直接丢弃，右侧 Agent 永久挂起。
  - `P1-02`（`AUDIT-11-02`）：连续发两条「继续」，编辑或重试第 2 条时前端按 `findIndex` 正向首匹配到第 1 条，直接把中间里程碑消息整段抹除；纯附件重发因 `!text.trim()` 无响应且丢附件。
  - `P1-25`：Session Rewind 截断 JSONL 时漏清目标节点之后的 `compaction`/`model_change` 未来条目。
- **解法与红线**：审批按 `sessionId` 独立存储、不得按 `activeSessionId` 丢弃（`#209`）；重发/编辑/分叉/回溯一律以精确 `entryId` 锚定而非文本 `findIndex`（`#209`）；Rewind 必须连带清理未来元条目并保留 `.bak`。

### 5. 多会话/多设置并发覆写、缓存泄漏与 `piAgentHomeDir` 双层路径分裂
- **现象**：
  - `P1-26` + `P2-39` + `P2-40`：`sessionsList()` 并发返回抹掉内存中正在流式输出的运行态；`updateSettings` 缺序列化队列致并发回滚覆写已保存项；`pruneSessionCaches` 和 `deleteSession` 漏清 `composerDraftsBySession` / `composerAttachmentsBySession` / `taskGraphsBySession`。
  - `P1-21` + `P1-22`：`EQUAXIS_E2E_HOME` 与 `piAgentHomeDir` 语义分裂，拼出 `...\home\.pi\agent\.pi\agent\models.json` 双层路径；`UsageTab` 在隔离环境下漏读宿主 `~/.pi/agent/sessions`（显示宿主 `24.4M tokens`）。
  - `#124`：`node_modules` 里实际安装的 Pi 版本与 `package.json` 发生磁盘漂移却没被拦住。
- **解法与红线**：`packages/protocol/equaxis-paths.mjs` 统一归一化用户根路径（误传 `.equaxis/agent` 或 `.pi/agent` 自动归一化回 `<home>`，`01d5174` + `#204`）；`UsageTab` 严守隔离 `EQUAXIS_AGENT_DIR`/`PI_CODING_AGENT_DIR`；`check-pi-versions.mjs --strict-lockfile` 同时校验锁文件与磁盘实际 `node_modules`。

---

## 四、多代理协同（Swarm / Subagent / Companion / Worktree）

### 1. 四套多代理实现历史割裂
- **现象**：2026-12-03 架构评审 `P1-8`。`subagent-engine`、`companion`、`vendor/my-pi-setup`（`workflows`/`subagents`/`background-terminals`）、`wake-scheduler` 各自为政，桌面端又叠了一层 `CoworkModeView`，极易互相冲突。
- **解法与红线**：明确划清职责边界（见 [GLOSSARY.md](../../GLOSSARY.md) 顶部对照表）：单任务团队协作归 **Swarm**，单会话受控子任务归 **Subagent Engine**，跨会话持久队友归 **Companion**；桌面旧 `Cowork` 视图已通过 `COWORK_ENABLED` 关闭（PR `#210`）并阻止 Companion 会话劫持侧边栏项目列表。

### 2. Swarm 派工幽灵 Worker、Worktree 公告板脑裂与信任继承失败（P0）
- **现象**：
  - `BUG-023`：`swarm add` 启动隔离 worktree Worker 后在 `session_start` 静默 `code=0` 退出，Hub 把真实报错吞成 `Internal server error`，且未回滚 `roster.json`，UI 留下永不消散的幽灵「已休眠」Worker。
  - PR `#200`（`c8556ad`）：Worktree 里的 Worker 把公告板写进了 worktree 自己的项目路径，和主仓库 Coordinator 发生公告板脑裂；且新派生 Git Worktree 未继承主仓库 Workspace Trust 被拦截。
  - `P1-16`（`AUDIT-14-03`）+ `#228`：切到没有 Swarm 的干净仓库后 `SwarmOverviewPane` 永久残留上一项目数据；同一仓库下多会话共用默认 `swarmId` 串台；Coordinator 退出后 Worker 变成孤儿进程。
  - `P1-09`（`AUDIT-12-01`）：`SidebarSwarmBucket` 写完从未挂载，Swarm Worker 隐身，侧栏搜索命中后留下计数 `0` 的空分组，`Mod+Alt+1..9` 还能错切进隐藏 Worker 对话。
- **解法与红线**：PR `#191`、`#194`、`#200`、`#206`、`#228` 落地了事务化 `add` 失败回滚、主仓规范化公告板根路径、Worktree 信任继承、按会话隔离默认 `swarmId`、Coordinator 退出自动回收 Worker、Hub 事件流白名单透传 `todo`/`swarm` 更新以及侧栏 Swarm 折叠桶挂载。

### 3. Subagent 失败重放副作用、固化 `process.cwd()` 与删 Worktree 竞态
- **现象**：早期 `subagent-executor` 对已派发后失败的子任务做过自动重放，导致重复写入/副作用（`3fe6234`）；扩展里固化 `process.cwd()` 造成跨工作区越界（评审 `P0-10`）；取消时先删 worktree 再杀进程引发竞态（`3c7d0b5`）。
- **解法与红线**：严格坚持 **No-Replay Subagent** 原则（可能已产生副作用的尝试绝不自动重放）；必须始终读取运行时 `ctx.cwd`；清理顺序永远是先 `kill` 整棵进程树、确认退出后再删 worktree。

### 4. Companion 跨进程状态失步、中文路由失效与同毫秒 Artifact 漏检
- **踩过的坑**（记录于 v0.5 `CHANGELOG.md` 与 `2ad238c`）：
  - 常驻 `companion serve` 缓存了内存副本，看不到 CLI 新入队的任务并在下次 flush 时覆盖掉（解法：`CompanionStore.sync()` 按文件 `mtime+size` 校验同步）。
  - 临时写盘曾用固定 `${file}.tmp` 导致多进程并发覆盖（解法：改 PID+随机 nonce 临时文件与 File Lease）。
  - `HIRE`/`DELEGATE` 用严格 kebab-case 正则捕获，遇非法名直接静默丢弃（解法：宽松捕获后给出显式拒绝原因）。
  - 中文指令无空格，整个句子被当成一个 token 导致自动路由匹配失败（解法：CJK 字符切分为重叠 bigram）。
  - Artifact 变更检测最初只比 `size + mtime`，同毫秒等长改写直接漏检（解法：小文本文件附带内容 hash）。
  - `companion worker` 在空队列下默认常驻轮询，单测不给任务就会挂死（单测必须传 `--once` 或预置任务）。

---

## 五、提示词、KV Prefix Cache、记忆与上下文卫生

### 1. 动态内容注入 `systemPrompt` 与工具表抖动导致 KV Prefix Cache 失效
- **现象**：
  - 架构评审 `P1-11`：`memory.ts` 在 `before_agent_start` 把含易变 `ageLabel` 的动态 `MEMORY.md` 和召回笔记直接拼进 `systemPrompt`，位于其后的 `skills`、`intent-gate`、`prefix-stability` 前缀缓存随之失效；无 `--no-extensions` 时扩展加载顺序退化为字母序。
  - `BUG-024` + `#225`：激活 Swarm、宽泛 `tool_search` 盘点或加载缺凭据的 Firecrawl 工具都会动态改写工具列表，导致长对话 KV Cache 崩塌（实测最低 `stableRatio = 0.0004`）。
  - `BUG-016`：27 个全局无关 Skill 把冷启动 Prompt 撑到 `16.2 KB`，且系统提示词还引用了未激活且不在 deferred 列表里的 `tool_schedule`。
  - `BUG-013`：首轮 `prefix_stability` 写入 `stableRatio: 0`，把 100% 稳定会话的聚合平均值拉歪成 `0.7273`。
- **解法与红线**：PR `#188`、`#190`、`#225` 把每轮易变内容移出 `systemPrompt` 静态前缀，收紧 `tool_search` 自动激活阈值，屏蔽缺凭据工具并稳定高频工具顺序，首轮不再写伪 `0` 值。改提示词或工具注册前，先确认是否破坏跨轮字节级前缀一致。

### 2. Plan Mode 模板污染用户 Prompt 与 `mission.objective`
- **现象**：`BUG-018`。桌面端直接把 `<equaxis_plan_mode>` 大段模板拼进用户消息正文，导致 `mission.objective` 前 160 字全是模板头（丢失真实需求），同时把模板噪音写进了记忆 Transcript 和会话标题。
- **解法与红线**：PR `#187` / `#188` 区分后端类型，Pi/Hub 路径不再把控制模板硬拼进用户消息正文；会话自动命名模块（`shared/session-naming.ts`）统一剥离 `<equaxis_*>` 控制块并识别 `Session (<branch>)` 占位名（`BUG-022`）。

### 3. 记忆系统踩坑：200 篇截断失忆、Transcript 逆序截取、重复膨胀与并发锁
- **踩过的坑**：
  - `scanner.mjs` 曾先按 `mtimeMs` 截断前 200 篇再检索/建图，导致早期架构笔记和 Wiki 永久失忆（评审 `P1-12`）。
  - `transcripts.mjs` 曾用 `.slice(0, maxCharsPerSession)` 从头截取，长会话 Dreaming 看不到最新几轮。
  - `MEMORY.md` 和用户偏好每轮重复追加膨胀，BM25 缺中文停用词导致闲聊和跨话题误召回（PR `#225` 修复）。
  - `.dream.lock` 并发竞态与路径牢笼悬空 symlink 逃逸（评审 `P0-12`，统一改 `lstatSync` fail-closed 与原子租约锁）。
  - `memory` 删除或重命名笔记后遗留 `wiki/` 悬空反向链接（PR `#225` 闭环维护）。

### 4. M14 SQLite FTS5 `trigram` 检索边界陷阱
- **踩过的坑**：
  - FTS5 `trigram` 分词器天生要求查询串 `>= 3` 字符，搜 1–2 个汉字或短标识符（如 `PA`、`UI`）直接返回空（解法：`buildFtsTrigramQuery` 对 `< 3` 字符自动退回 `LIKE` 精确子串）。
  - `P1-21`（`AUDIT-16-03`）：查询含 NUL 字节（`"\u0000"`）或未闭合引号时 FTS5 `MATCH` 直接抛 `Error: unterminated string` 导致 RPC 崩溃（PR `#204` 清洗控制字符并降级回退）。
  - `P2-43`：`ftsOnly` 阶段按 `rowid DESC` 提前截断 150–1000 条，导致高相关性或刚更新的早期会话被提前丢弃（PR `#204` 修正排序与召回逻辑）。

---

## 六、模型适配（Magpie / 槽位 / 独立审查 / 评测）

### 1. `ModelEvalWorkbench` 对 Magpie 100% 失败却误报「输出完全一致」（P0）
- **现象**：`P0-04`（`MAGPIE-07`）。对比两个 Magpie 模型全部失败，卡片裸露 ANSI 码 `[31mError: Unknown provider "magpie"`，顶部差异条却显示 `word 100% · line 100% · 输出完全一致`。
- **根因**：`runPiCliCompareTarget` 传了 `--no-extensions`（跳过了注册 `magpie` Provider 的 `.pi/extensions/provider.ts`）且硬编码 `--thinking off`（而 `magpie.json` 中 `thinkingLevelMap.off = null`）；同时前端没先检查目标是否报错就把两段报错/空输出做了一致度对比。此外 `AUDIT-15-05` 发现清空候选后新增自定义模型会被 `useEffect` 重置覆盖，且超 24 项被 `slice(0, 24)` 截断。
- **解法与红线**：PR `#204`（`99070d5`）改为显式挂载 `provider` 扩展、按模型 `thinkingLevelMap` 合法钳制思考档位、剥离 ANSI 码并在任一目标失败时禁止展示一致度绿条。

### 2. `/btw` 侧聊瞬时 CLI 超时与 Magpie 配置双文件分裂
- **现象**：`P1-07`（`MAGPIE-06`）中真模型 `/btw` 等待 `15s` 后降级为本地静态摘要；`P1-27` 中 Magpie Provider 的读取/删改在 `models.json` 与 `magpie.json` 间分裂，且无工作区（`!cwd`）时 `ModelsTab` 整页失效、快照过期后静默切回 `"deepseek"`；`P2-42` 中 `thinkingLevel` 钳制与 `thinking_level_changed` 事件不同步。
- **解法与红线**：PR `#204`、`#208`、`#212` 统一同步 `magpie.json` 与 `models.json`、支持无工作区配置全局模型、同步钳制后的思考等级并修正 `/btw` 旁路超时与协议挂载。

### 3. 双盲修复与独立审查的已知实测局限
- **实测发现**（2026-12-13 M25/M27 7 次真实 Magpie 流程，见 [ROADMAP_M24_M29.md](../planning/ROADMAP_M24_M29.md)）：
  - 7 次中 3 次通过、2 次要求修改、1 次反例格式无效、1 次反例预期算错；而且通过的 3 个候选里，模型都没完整保留 JavaScript 正负零（`-0` vs `+0`）区别。
  - **结论与红线**：单次双盲通过只代表覆盖了当次差异和那批反例，绝不能宣传为「数学证明无 bug」；必须保留反例独立复核（看不到候选补丁重算预期），且任何改写断言、漏测、跳过或模型解析失败都必须停在待验证态，不得静默换模型。

---

## 七、桌面端 UI、布局叠层、焦点与渲染性能

### 1. 弹层裁切、Portal 囚禁、焦点穿透与快捷键叠开
- **高频 UI 坑集合**（审计 `P0-01`、`P1-15`、`P1-17`、`P1-18`、`P2-01`、`P2-02`、`P2-06`）：
  - `ComposerPlusMenu` 曾放在 `overflow-hidden` 的 `composer-card` 里向上弹出，E2E 实测可见面积 `0.0%`。
  - `CheckpointRestoreDialog` 被祖先 `.eq-pane-enter` 的 `will-change: transform` 建立新包含块，整张全屏遮罩和弹窗被锁死在右侧窄窗格内。
  - `EquaxisSelect` 在 `SettingsModal` 内滚动后 Portal 浮层脱锚悬停在窗口顶部，并与 `useFocusTrap` 抢焦点。
  - `WorkspaceTrustModal` 缺焦点陷阱且被全局 `Ctrl+,` 穿透叠开 `SettingsModal`；打开 `CommandPalette` 时按 `Ctrl+,` 同样叠开 `SettingsModal`。
  - `MiniPaneRail`（`z-30`）遮挡右侧面板布局菜单；空匹配 `/`、`@` 及底部 `perm`/`model` 弹层缺 `Esc`/外点关闭。
- **解法与红线**：PR `#205`（`a77f097`）与 `#206`（`2a36aa9`）统一改造为顶层 Portal、视口边界钳制、滚动关闭/重定位、模态框统一焦点陷阱并过滤 `inert`/隐藏浮层、禁止模态层叠加快捷键穿透。新写弹层组件禁止直接放进带 `overflow-hidden` 或 `transform`/`will-change` 的容器。

### 2. 分屏工作台死胡同、终端假死与编辑器/Diff 同步缺陷
- **踩过的坑**（`P1-03`、`P1-05`、`P1-06`、`P1-10`–`P1-14`、`P2-14`）：
  - Code 模式关掉主 `chat` 窗格后，「重置布局」也恢复不了 Chat（死胡同）；Chat 分屏关主窗再拖第 3 个会话引发幽灵复活；删除已最大化窗格留下鬼影全屏。
  - Chat 模式按 `Ctrl+;` 打开侧聊把用户强行踢回 Code 模式；`ChatModeView` 漏挂 `TodoProgressDock`；悬浮「回到底部」按钮盖住 6 行输入框。
  - `Ctrl+F` 页内高亮破坏了行内 `` `README.md` `` 文件胶囊，直接渲染出 `[object Object]`。
  - `TerminalPane` 退出后点重启永久卡在黄色闪烁 `connecting`；无终端时点代码块「运行」一次双开两个标签。
  - `ChangesPane` 切 Side-by-Side 隐藏已有上下文行评论，且逐行 `<pre overflow-x-auto>` 造成左右行高错位；`FilesEditorPane` 在 Changes 丢弃修改后残留脏内容、切工作区静默丢未保存草稿、开 Word Wrap 后左侧固定单行行号错位。
- **解法与红线**：上述全部在 PR `#205`、`#206` 修复。以后改工作台布局必须守住「至少保留可恢复 Chat 入口」「删除会话同步清理最大化/分屏引用」「切项目必须清理上一个项目的 Checkpoint/Swarm/PR/预览异步回调」。

### 3. 空壳设置项、跨项目误删与渲染包体积膨胀
- **踩过的坑**：
  - `P1-23` + 评审 `P1-4`：两次审计都抓出「只写 JSON 毫无运行消费」的空壳开关（如 `parallelWorkflows`、`keepAwakeOnBattery`、`promptSuggestions`、`worktreeLocation`、`autoSwitchModels`、`redactDiagnostics`、`localTelemetryEnabled`），其中 `redactDiagnostics` 是高危误导。**红线：没有后端真实消费的设置项严禁上线到 UI，必须先隐藏或同步接通（PR `#208` 已清理）**。
  - `P1-19`：`SessionsGovernanceTab` 搜索筛选下批量删除会把被过滤隐藏的已勾选项一并删掉（PR `#208` 改为仅操作当前可见选中项并同步清理活跃视图）。
  - `P1-20`：`ScheduledTasksView` 曾放行非法 Cron 字符串、删除编辑中任务不关表单且跨项目错用 `cwd`（PR `#208` 补齐前后端 5 段 Cron 校验与 `task.cwd` 隔离）。
  - `E2E-BUG-01` + M15a：渲染主包曾因静态导入 Shiki WASM、20 个 Settings Tab 与内置 MCP Demo 模板涨破 `250 KB` gzip 门禁。解法：切换纯 JS Shiki 引擎（20 种高频语言）、20 个 Settings Tab 改 `React.lazy`、抽离 `mcp-app-samples.ts` 与 `remote-control-i18n.ts`，由 `desktop/tests/bundle-size.test.mjs` 强制守门（当前 `index` gzip `118.75 kB < 250 kB`，首屏预加载 JS `< 1 MB`，JS chunk `< 80`）。
  - 虚拟列表切忌传内联箭头函数破坏 `React.memo`；向顶部加载旧消息必须走 `computeAnchoredScrollTop` + `useLayoutEffect` 锁定视口防跳动；原生 `<select>` 已被静态门禁禁止，一律用 `EquaxisSelect`。

---

## 八、PA 异地远控、多机舰队、中继与 WebRTC

### 1. 桌面假预热与通用热池 0/3 命中
- **现象**：2026-12-14 调研（[PA_LATENCY_RESEARCH.md](../pa/PA_LATENCY_RESEARCH.md)）发现，桌面 PA 收到 `prewarm` 只校验了目录就返回 `skipped: "direct-rpc"`，`warmHit` 恒为 `false`，网页却误显示「直连就绪」；而现有通用热池明确拒绝带会话文件路径或额外环境参数的桌面请求，实测命中率 `0/3`（冷启动 `3.6–5.8s`，命中热池仅 `6–11ms`）。
- **解法与红线**：提交 `cc42320` 落地 `DesktopPrewarmManager` 真实单槽位空会话预热池，未认领空会话从列表隐藏、首次派单真实认领并上报 `warmHit`。绝不允许再用假状态文案掩盖未预热。

### 2. 新对话首字苦等 `cmd_result` 与空会话报错被静默吞掉
- **现象**：旧版 PWA 等 `agentSend` 返回 `cmd_result` 后才切换 `aSid` 渲染流式正文，导致首段正文早就到达手机却不可见；一旦新对话（`aSid === ""`）派单失败，错误写入 `__node__`，`aTh()` 返回 `null`，整条报错被吞掉并退回空白欢迎页。
- **解法与红线**：提交 `a1c86f6`、`e5e5564`、`cc42320` 落地 `dispatch_ack` + `turn_bound` 提前关联、`immediateFirstText` 首段非空正文直发（思考事件不消耗该机会，后续按 `35ms` 合并）、空会话失败就地保留用户气泡与重试入口。

### 3. 离线队列早删丢单、重复派单与全局 `RELAY_TOKEN` 无法吊销
- **现象**：模拟节点实测同一 `cmdId` 提交两次触发两次下发；本地和云端中继在收到电脑业务回执前就删掉了离线项；旧版扫码链接把全局 `RELAY_TOKEN` 直接塞进 URL，丢一台手机只能全舰队换密钥；设置页混用「存在本地 `pa-node.json`」和「节点真实在线」，手机 `localStorage["eq.pa.node"]` 还会锁死在离线旧节点。
- **解法与红线**：落地 24h `DispatchDedupLedger`（载荷冲突拒绝）、离线队列「待投递 → 投递中 → 电脑已持久接收」确认后才删、一次性 `#pair=` / 5 分钟 6 位配对码 + 4 位核验签发单设备 `deviceToken` 与 `device_revoke` 即刻断连（`a1c86f6`、`e5e5564`）、离线旧节点自动切在线节点。

### 4. WebRTC 选型与安全边界
- **踩过的认知坑**：Node 主进程没有原生 `RTCPeerConnection`，引入跨平台 C++ 绑定会严重拖累 Windows/macOS/Linux 构建与打包；此外对称 NAT 和企业网下打洞很容易失败。
- **解法与红线**：提交 `10df110` 采用 Electron 渲染进程懒加载 `pa-rtc-host.ts` 经受信任 IPC 桥接主进程 `PaRtcBridge`；始终以 WSS 中继立即可用为主通路，后台探测 WebRTC 超过 `2.5s` 静默回退；跨通道以 `connGen` + `seq` 去重；**严禁审批（`resolve_approval` / `approve_action`）走 WebRTC 直连**。

---

## 九、可观测性、Telemetry、Hooks 与 Trace 回归

### 1. 脱敏器 `WeakSet` 误杀共享对象、遥测 93.8% 冗余与并行批耗时失真 `131×`
- **现象**（`BUG-014`、`BUG-015`、`BUG-019`、`BUG-021`、`#192`）：
  1. `redact.mjs` 用 `WeakSet` 检测循环引用但递归返回时未 `delete` 回溯，把同一个共享子对象误杀成 `"[CIRCULAR]"`（单次审计命中 48 次）。
  2. `events.jsonl` 存在 `93.8%` 双重冗余与 `54.8%` `debug` 噪声；剥离顶层 `kind` 时还一度引起 `permission-cli` 断言回归（`#192`）。
  3. `l1-decisions.jsonl` 漏记人工拒批/超时/取消，且拒批被 `metrics` 误算为 `toolErrors`。
  4. 并行工具批中一个 `bash` 等人工审批阻塞了同批 `grep` 结算，且在 `tool_call` 过早起表，把 `67 ms` 的 `grep` 算成 `8771 ms`（失真 `131×`）。
- **解法与红线**：PR `#190`、`#192` 改为栈路径回溯防误判循环引用、过滤 `debug` 落盘、区分 `queueWaitMs` 与 `execDurationMs`、补全人工拒批审计并从 `toolErrors` 剔除。

### 2. Hooks 热路径每次同步调用 3 次 `spawnSync("git")` 阻塞 ~400ms
- **现象**：`BUG-017`。只要项目存在 `.pi/hooks.json`，每次 `UserPromptSubmit` / `PreToolUse` / `PostToolUse` 都会无缓存地同步调用 3 次 `spawnSync("git")`，每个工具调用硬卡主事件循环约 `400 ms`，直接拖慢 Abort/Steer 响应。
- **解法与红线**：PR `#188`（`e8ed72b`）为 Trust 与 Hooks 元数据补齐缓存。任何 `PreToolUse`/`PostToolUse` 热路径严禁无缓存同步派生外部子进程。

### 3. Trace 联查的架构陷阱：严禁内联正文 + Pi `getLeafId()` Off-by-One
- **发现时间**：2026-12-15 深度调研（`Equaxis Trace Regression Center`）。
- **两条硬红线**：
  1. **不能把用户输入/Thinking/工具输出直接内联进 `events.jsonl`**：默认 `thinking.defaultLevel = "high"`（16,384 tokens/轮 ≈ 48–64 KB），重度任务单次可达 `1.0–1.5 MB`，`5 MiB × 5` 轮转预算会被 5 个 Swarm Worker 在半小时内打穿，且 `packages/observability/store.mjs` 的 `rotateIfNeeded` 无跨进程锁。
  2. **不要在 `before_agent_start` / `message_end` / `tool_result` 钩子里读 `sessionManager.getLeafId()`**：Pi `agent-session.js` 先 `await _emitExtensionEvent(event)` 后调 `appendMessage()`，此时读到的永远是上一条消息的旧 ID。精确指针必须锚定在 `turn_end`（原生提供 `event.messageEntryId`、`event.toolResultEntryIds`）与 `session_compact`。
  3. **当前时间窗联查的结构性局限**：Session Rewind 会原地截断覆写 `.jsonl`，失败轮次一回滚就查无原文；线性扫描也不处理 `parentId` 树分叉与 `context_edit`；`--no-session` 子任务天然无会话文件。后续须演进为「`turn_end` 精确指针 + 回归用例 Copy-on-Save 脱敏冻结快照」。

---

## 十、Rust 原生底座、微内核边界与 CI 工程门禁

### 1. Rust 原生进程：`pty.write` 阻塞分发、`git.diff > 8 MiB` `BrokenPipe` 与 Monorepo 双重拼接
- **踩过的坑**：
  - 架构评审 `P0-3` / `P1-7`：早期 `pty.write` 在主分发循环阻塞且全链路无背压，托盘退出跳过清理遗留孤儿进程；`pty_engine` 退出只 `sleep 20ms` 截断尾部输出；`git status` 未用 `-z` 遇中文/引号路径错乱。
  - 审计 `P2-24`：`git.diff` 超过 `8 MiB` 上限时提前关闭子进程 stdout 管道，触发 `BrokenPipe` 硬报错；Monorepo 子目录里 `git.discard`/`git.diff` 拼接路径时重复拼了子目录前缀。
  - `native-client.ts` 早期 stdout 缓冲区无上限保护（`P2-41`）。
- **解法与红线**：`equaxis-native` 维护 `24 workers / 256 queue` 有界线程池 + 独立快路径（`health.ping` / `pty.write` / `pty.resize` / `sandbox.kill`），PR `#207` 修复 >8 MiB 截断不报错与 Monorepo 路径规范化；`smoke-desktop.mjs` 强制追踪子孙 PID 并断言退出零残留（且不误杀宿主机独立实例）。

### 2. 协议复制漂移、巨石文件失控、文档漂移与 CodeQL 告警
- **踩过的坑**：
  - 早期 `desktop/src/main/` 复制了 `FALLBACK_SECRET_RULES`、`#protocol/permission` 与 `hooks-schema`，改一边漏另一边，反复打架（PR `#119` 改由 esbuild `protocol-alias.mjs` 构建期静态内联单一事实源）。
  - `desktop/src/shared/rpc` 早期在 `main`/`preload`/`client`/`protocol` 四处手工同步，极易漏接（PR `#43` 建成声明式单源 RPC 注册表）。
  - `hub-daemon.mjs`（3729 行）、`desktop-settings.ts`（3115 行）、`agent-bridge.ts`（2476 行）、`desktop-runtime.ts`（2349 行）膨胀成巨石，多人/多 Agent 并行修改必冲突（PR `#107`、`#119` 按领域拆分为内聚子模块，并用 `check-file-size.mjs` 1500 行软门禁与基线棘轮护航）。
  - 早期 `npm run check` 只验了部分 tsconfig 掩盖主工程编译失败（评审 `P0-8`）；文档长期残留已删组件（`pi-web`、`harbor_eval`、Python `bridge`）和旧版本声明（评审 `P1-15`）；CodeQL 在 M15b–M19 合并时一次检出 26 处路径注入/URL 子串/HTML 清洗告警（PR `#179`、`#225` 清零）。
- **解法与红线**：提交前必须跑过 `npm run check`（10 项全绿），新增/修改配置项或 CLI 子命令后跑 `npm run docs:gen` 避免 `check-docs-drift` 报警；URL 主机名校验一律用精确解析或 `Set.has`，禁用子串 `.includes()`；`scripts/equaxis.mjs` 在 Git 中保持 `100755` 可执行位。

---

## 十一、当前已知未决隐患、已闭环归档与刻意保留的边界（截至 2026-12-15）

下面先列出已解决闭环的历史隐患及本次 PR 二次核对固化的防回归红线，再列出尚待产品拍板的边界与刻意保留的平台特性，后续接手时请先核对，不要误判或盲目推翻设计前提。

### 阶段性闭环与核验边界记录（2026-12-15 PR 审查整改）

1. **`packages/observability/otlp.mjs` 外发脱敏与 Span 名称清洗**：`enforceOtlpRedactionMode()` 保留显式 `"preview"`，并将 `"disabled"` 及非法值强制提升为 `"full"`；显式正文采集字段（`OTLP_CAPTURED_CONTENT_KEYS`）始终执行 `"full"` 脱敏；Desktop `exportOtlpTraces` 在开启任意正文采集时将整个导出请求提升为 `"full"` 脱敏。`spanToOtlpJson` 对 `span.name`、`events[].name`、`equaxis.source` 与 `equaxis.session.id` 经 `stripSourceBodyAndRedact` 兜底脱敏；`exportOtlpTraces` 对指定未命中 `traceId` 或 `push` 无有效 Trace 返回 `ok: false, spanCount: 0`（拒发 `sample_span`），Desktop 根 Span 固定低基数名称 `"equaxis.task"`，由 `tests/observability-kernel.test.mjs` 与 `desktop/tests/observability-center.test.mjs` 本机 HTTP Collector 定向测试覆盖（注：部分名称安全断言含可控 `fetchImpl` 测试分支）。
2. **`desktop/src/main/observability/transcript.ts` 兼容 `workspace` 与 `project-global` 两种 `memory/transcripts` 存储布局**：按存储模式分别寻址 `.equaxis/memory/transcripts` 与 `<telemetry父目录>/memory/transcripts`。
3. **`OtlpAdapterPanel.tsx`、`TraceRegressionPanel.tsx` 与 `TraceReplayFormCard.tsx` 状态与异步竞态隔离**：Transcript 可用且含有效用户输入时优先取完整 `transcript.userPrompt` 预填重跑/保存表单；无活跃 Trace 时仍可打开独立重跑表单；切换工作区 `cwd` 时，经 `tracesReqSeqRef`（视图层）、`OtlpAdapterPanel`（重置 `selectedTraceId` 与导出结果并作废在途请求）及 `TraceRegressionPanel`（按 `activeCwdRef` 与各独立 `reqSeqRef` 作废在途重跑/保存/删除/快照/Bench 请求并重置 `replayModelKey` 与选中态），阻断旧项目异步回调回填（由 React Hooks 状态调度与 `TraceSavedCasesAndBenchSection` SSR 异常字段测试验证；完整 Electron 客户端实机交互待实机签收）。
4. **Trace 回归用例脱敏、严格归属隔离与白名单清洗（含 Git Worktree / 共享 `rootDir` 目录）**：公共归属判定与白名单清洗位于 `desktop/src/main/observability/shared.ts`；`detectSharedTelemetryDirectory` 识别 Worktree、外部共享 `rootDir` 及含异项目事件/索引/快照的共享目录并在其中严禁放行无来源事件（含尾读与轮转丢首事件场景）、无来源回归或无来源冻结快照；`saveTraceRegressionCase` 要求来源 Trace 唯一属于当前项目（缺失、未知或跨项目即抛出拒绝），写盘按归一化 `ownerCwd` 分桶各自保留上限 `MAX_REGRESSION_CASES` 条；`deleteTraceRegressionCase` 在写索引前独立校验全部物理快照归属；`getTraceRegressionSnapshot` 严格拦截跨项目与共享目录无来源快照；`sanitizeRegressionCaseRecord` 采用严格白名单类型构造并清理历史非字符串字段；`allProjects` 仅保留已注册项目集合的遥测数据。
5. **Harness 终态持久化收敛（`flushIfDirty` + 含密钥首任务 + `abortRetry()` 收敛）**：`persistedHarnessState()` 对 `mission` 和 `costWarnedThresholds` 隔离活引用；`createStatePersistController` 构造后 `reset(state)` 建立首轮基线，`flushIfDirty()` 比对完整序列化 JSON 保证终态落盘；`updateMissionFromPrompt` 对含密钥首任务经 `redactSensitiveValue`（兜底 `"[redacted task]"`）脱敏激活而不滞留 `idle`；`reactivateMissionForRun`、`settleMissionOnAgentSettled` 与 `resolveEffectiveSettledAborted` 结合 `isAssistantEntryOmittedInBranch`（`context_edit(replacement: null)`）及 `session_compact_failed` 将退避 `abortRetry()` 精确收敛为 `aborted`，同时保持重试耗尽与 compaction 失败为 `failed`。
6. **首事件锚点指纹固定 & Pi 1.8.0 排队 Trace 缓存失效路由**：`deriveStableRunAnchor` 仅读物理首事件 `items[0]`，非 `h:` 锚点主 `runId` 固定附加首事件 6 位内容指纹 `~<6hex>`（防止碰撞轮次被日志轮转淘汰后后续轮次接管其主锚点），并将历史无指纹 `@s:`/`@e:` 与 `h:` 轮次首个执行 `spanId` 写入 `legacyRunIds`；截断 `MAX_TRACES_RETURNED` 前记录 `hasSiblingRuns`，在 `desktop/src/shared/observability-id.ts` 中禁止 `#N`、未知 `@` 与带兄弟轮次的裸 `traceId` 误命中；Hub 侧 `src/hub-daemon/rpc-trace-coordinator.mjs`（严格要求 `source === "extension"` 与 `disposition === "handled"`）与 `src/harness/trace-router.mjs` 统一空文本 SHA-256 摘要匹配，且在远端排队/消费后通过 `remoteTraceDirty` 失效本地同步缓存，确保后续空闲请求重发 `/equaxis-trace context` 或 `/equaxis-trace clear`（已在受控 LLM 流的真实 `@earendil-works/pi-agent-core` `runAgentLoop` 多轮测试验证）。
7. **终端 ConPTY 跨行状态机、分屏 586px 临界锁定与 PA 重连世代/互斥隔离（本地单测验证，真机待签收）**：终端回放与实时过滤通过单调 `outputCursor`、`collapseSameRowConptyRedraw`、线性状态机 `markCrossRowCursorJumps`（换行递增物理行号不清空、覆盖 `H/f/d`、`[23]J` 及含缺省 1 参数的垂直相对移动 `A/B/E/F`）与 `applyCursorJumpLineBoundaries`（清理前置 `\r` 防跨行擦错与粘连），以上均基于本机单元测试与构造帧验证，尚未在真实 ConPTY 会话下全量录制签收；分屏 `clampSplitRatioForSize` 与 `computeSplitAriaBounds` 在 586px 临界区及折叠视角锁定等比（`59..59`）且保留 1190/920 全展开断言；`PaFleetManager`（`pa-fleet/pairing.ts`、`config-helpers.ts`）以不可变 `NodeSocketTarget` 绑定 `(ws, epoch, nodeId)`、`scheduleNodeReconnect`/`scheduleClientReconnect` 递进新世代并 `rtcBridge.closeAll("reconnecting")` 清场、冻结下行命令快照回调防跨 Socket 触发、并将 `autoStartIfConfigured`/`pairClaim`/`disconnectNode`/`disconnectFleet` 纳入 `nodeOpSeq`/`clientOpSeq` 互斥；真实公网 Relay 与 Android 真机压测仍属待签收项。

### 已结案归档：2026-12-16 第五轮 Codex 复核清单（F01–F10）

基线 `a629242` 下第五轮只读 Codex 复核定位的 **F01–F10** 缺陷及跨平台 CI 修复已于 2026-12-16 全部完成并合入 `main`，原清单已归档至 [PENDING_BUGS_20261216.md](../history/PENDING_BUGS_20261216.md)：

- **PR `#236`（`66803c9`）**：观测数据同源校验、`traces-and-otlp.ts` 拆分与核心隔离修复（F01 / F02 / F03 / F06 / F08）。
- **PR `#237`（`86fa651`）**：Hub trace 队列脏态、ConPTY 过滤、分屏 ARIA 边界及文档/测试修复（F07 / F09 / F10）。
- **PR `#238`（`9ce1f9b`）**：PA 凭据跨配对/密钥环隔离与配置写盘竞态修复（F04 / F05 / F10 PA 项）。
- **PR `#239`（`c5bcb5c`）**：核心与桌面端全矩阵跨平台 CI 修复收口（`main` CI 全绿）。

### 阶段性闭环与防回归红线（2026-12-20 全项目深度评审与 5 PR 收口）

1. **xterm.js WebGL 渲染器生命周期守卫（`TerminalPane`）**：面板最小化、隐藏或销毁期间，若 WebGL addon 卸载晚于 `terminal.dispose()` 或残留 rAF/ResizeObserver 回调访问已销毁的 `_renderService`，将直接抛出 `Cannot read properties of undefined (reading 'dimensions')`。任何 `fit()` / `refresh()` / 字体切换前必须过 `isXtermRendererAlive` 守卫，卸载序须先释放 addon、取消 rAF、再 `terminal.dispose()`。
2. **CodeQL `js/tainted-format-string` 静态首参红线**：在 Node / Electron / Relay 中调用 `console.warn` / `console.error` 时，第一参数禁止使用包含路径、用户输入或运行态变量的模板字符串（会被识别为可控格式串注入），必须写成纯静态字面量，并将路径或错误对象放入第二参数的结构化载荷中。
3. **Windows 8.3 短路径断言必须用 `fs.realpathSync.native()`**：GitHub Actions Windows runner 的 `os.tmpdir()` 常返回 `C:\Users\RUNNER~1\...`，而 `fs.realpathSync()` 在 Windows 上不会展开 8.3 短文件名，与生产代码使用的 `fs.realpathSync.native()` 产生不一致；跨平台路径相等断言须统一调用 `fs.realpathSync.native()`。
4. **PA Relay 云端与本地双边安全契约对称**：云端 `relay/src/{index,pairing}.ts` 与本地 `src/pa-relay/{local-relay,pairing-store,ws-server}.mjs` 必须同步保持四条不变量：`/ws/node` 强校验 `nodeId === auth.deviceId`、管理端接口与控制帧拒绝 `role === "node"`、`claim` 签发一次性高熵 `claimSecret` 供 `/api/pair/status` 鉴权且按 `deviceId` 限流防连坐、以及本地 `ws-server` 强制 RFC 6455 客户端掩码校验（`1002`）与分片累计字节上限（`1009`）。注：当前验证覆盖本地自动化测试与类型检查，公网 Cloudflare Worker 真实部署与 Android 真机弱网切换仍待实机签收。
5. **桌面连接器单一事实源与目录型一等扩展加载**：`CustomizeView` 与设置页 `ConnectorsTab` 统一消费 `connector-policy-helpers.ts` 的 `buildCoreConnectorCatalog` 与 `defaultDecisionForConnector`，严禁再次各自复制连接器清单或默认策略表；此外目录型一等扩展（如 `.pi/extensions/ask-user/index.ts`）由 Pi 加载器解析至 `index.ts`，集成测试核对 `contracts.json` 清单时须按相对扩展目录归一化匹配而非仅取 `path.basename`。

### 阶段性闭环与防回归红线（2026-12-21 全仓 Swarm 缺陷排查与双波收口）

1. **符号链接与路径牢笼禁止在 `readlink`/`..` 之前做词法折叠**：`#protocol/path-safety` 必须在展开符号链接目标时逐段校验 `..` 并共享深度预算，且 `memory/store.mjs` 与 `worktree.mjs` 删除/修改前须同步校验 `realRelPath` 与叶节点 `lstatSync`（`delete` 对叶链接只调 `unlinkSync`，禁调 `rmSync(realPath)`）；`#protocol/equaxis-paths` 严禁在校验 MSYS 或 macOS 别名根前用 `path.resolve` 破坏路径语义。
2. **Shell AST 与 `git` 策略必须封堵嵌套替换、包装器穿透与可选参数吞 flag**：Bash `$((cmd); cmd2)`（`parenDepth` 中途跌回 `1`）与花括号 `{$(cmd),x}`/`a=($(cmd))` 均须按真实命令替换解析（且不得被 `isWordBoundaryTerminator("{")` 屏蔽）；`env`/包装器递归语义与 `find -exec` 写入目标须完整展开；`git grep --open-files-in-pager`/`-O` 与 `git branch`/`tag` 的 `=only` 可选参数（`--color`/`--column`/`--abbrev`）严禁吞掉后续写操作 flag。
3. **未受信任项目层与运行时组织策略强闭环**：`sanitizeUntrustedProjectLayer`、`resolveDefaultPermissionModeOperation`、`readProjectRuntimeOverrides` 与 `readSideChatProjectEnv` 必须拦截未信任仓库注入 `desktop.*`、`observability.{otlp,redactionMode,captureLocalLlmIo}`、代理/TLS/`*_BASE_URL` 环境变量及降低沙箱等级；`zen` 禁止作为全局或项目默认持久化（仅限单会话显式确认，Fork 不得隐式继承），且 `.pi/extensions/{reliability-harness,sandbox,tool-catalog}.ts` 必须消费 `permissionModeConstraints`；`BUILTIN_EXTENSION_NAMES` 仅在 Equaxis 自身包根 `.pi/` 内豁免。
4. **原生底座 `--oneshot` 可取消派发与 Windows 跨进程 ACL 互斥**：`equaxis-native --oneshot` 对 `sandbox.exec`/`fs.grep`/`fs.grepBatch` 不得在 stdin 主线程同步阻塞，否则死锁 `sandbox.kill` 泄漏 ACL/Low IL；Windows NTFS DACL 改写与 Low IL 引用计数须采用跨进程具名互斥锁与 PID 租约文件；`git_engine`/`shadow_git` 强制 `-c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false`；Unix `pty_engine` 退出须强杀 `-pgid` 与同 session 残留子进程防止 `pty-read` 永久阻塞。
5. **PA Relay 双向信令角色隔离与全端 `willRetry`/`streamId` 契约对称**：`local-relay` 与云端 `relay/src/index.ts` 均须限制 `/ws/node` 不得发 `offer` 或连向另一 `/ws/node`（封堵经 WebRTC DataChannel 绕过 `/ws/client` 角色隔离）、管理接口与 `pair_pending` 广播排除 `role === "node"`、`settleOfflineByAck` 按 `(nodeId, cmdId)` 作用域结算；`uplink` 的 `assertAuthorizedCwd` 须以 canonical 包含为准；PA Web/PWA/Mobile 统一遵守 `agent_end.willRetry`、`streamId` 轮换重置 `lastSeq` 及 `resolve_approval` 严禁走 WebRTC；桌面端超过 200 KiB 的 `rtc_outbound_frame` 自动回退 WSS。
6. **编辑器外部同步、Scoped Diff 与 `deleteSession`/工作区切换竞态防护**：`EquaxisCodeEditor` 外部 `value` 同步须打注解跳过 `onDirtyTransition`，`useFilesEditorController` 自动保存与重载/覆盖前均须 `flushDraft()` 并清理 `localDirtyPath`；`ChangesPane` 在 `unstaged` 分区缺失匹配缓存时禁止回退混合 `HEAD..worktree`；`pendingPtySpawns` 按 `${tabId}:${restartEpoch}` 建键；`deleteSession` 与 `emptyWorkspaceScopedCaches` 须完整回收审批、规则、通知定时器与工作区缓存，所有跨 `await` 回调必须核验 `storeEpochs.workspace` 或请求序号。
7. **Wave 3 收口四项隐藏运行时坑**：
   - **`NativeClient` O(N²) `stdoutBuffer` 拼接 DoS**：用单字符串重复 `+=` 与 `.slice()` 在 16 MiB 无换行脏帧下触发 `O(N²)` 扫描/复制，远超 RPC 超时；已改为分块数组 `stdoutChunks` + `stdoutBufferedLength` 且仅在当前 `chunk` 内查找 `\n`。
   - **被 `await` 的有限时长收尾/启动定时器严禁 `.unref()`**：`NativeClient.ensureStarted/dispose`、`AcpAdapter.stop`、`forceCleanupRpcClient`、`CompanionWorkerManager` 曾对已 `clearTimeout` 的有限等待定时器调 `.unref?.()`，导致 Node 事件循环提前排空并报 `Promise resolution is still pending` 跳过 `killProcessTreeSafe`；同时 `forceCleanupRpcClient` 须同时监听 `close` 与 `exit`。
   - **`ResidentNativeSearchClient.stopChild()` 僵尸进程竞态**：仅 `await killProcessTree(proc.pid)` 未等子进程 `exit`/`close` 回收，立即探活会在 Linux 上命中 Zombie；须同时关闭 stdio 并 `await` 带超时上限的 `exit`/`close`。
   - **`npm 12+` `npm pack --json` 格式变化**：`npm 12` 输出对象 `{ "<pkg>": { filename, files } }` 而非数组 `[{ ... }]`，`src/productization.mjs#packFilePaths` 与打包测试须兼容数组、直出对象与包名映射对象三种形态。
   - **LRU 排队豁免与孤立编辑草稿对齐**：`collectQueueExemptSessionIds` 按 `queuedPromptsBySession` 与活跃 `queueHolds` 豁免，避免无队列无 Hold 的孤立 `queueEditDraftsBySession` 永远逃避 LRU 淘汰。

### 阶段性闭环与防回归红线（2026-12-22 记忆血缘、Dream 防失真与 Swarm 冲突闭环）

1. **只读记忆 API 与未初始化 `memoryRoot` 同步钩子必须保持零磁盘副作用**：`readBranchLineage`、`computeBranchVisibility`、`listDreamHistory`、`rewindTranscriptTurns`、`forkTranscriptTurns` 以及 `syncSessionMemoryRewind` / `syncSessionMemoryFork` 在 `memoryRoot` 或目标文件不存在时严禁创建目录或写入任何状态文件。
2. **分支可见性永不自动隐藏历史遗留、已晋升或 Dream 笔记**：`computeBranchVisibility` 仅屏蔽被 Rewind 隔离（`quarantinedByRewind: true`）、兄弟/后代未晋升或同会话已弃用 `branchEntryIds` 产生的笔记；无 `sourceSession` 的存量笔记、`promoted: true` 笔记及 `sourceKind: dream` 笔记必须始终保持可见。
3. **Dreaming 强校验 `relatedFiles`、保护 `pinned`/人工笔记并保留运行前快照回滚**：`dream-guard.mjs` 拦截虚构 `relatedFiles`/`sourceSessions`、空正文、直写 `MEMORY.md` 或点路径及删改 `pinned: true`/`sourceKind: human` 笔记（未验证笔记标记 `dreamVerified: false` 并在召回附 `[dream-unverified]` 提示）；快照备份与回滚全链路走 `lstatSync` 防符号链接穿透，仅删除当轮新建且不在快照清单中的文件。
4. **Swarm 冲突检查与冲突态同步绝不改写主分支或遗留半 rebase 脏工作树**：`inspectMergeConflicts` 只读调用 `git merge-tree` 与临时目录 `git merge-file` 并对 hunk 片段全量脱敏；`syncWorktreeBranch` 与 `mergeWorktreeBranch` 在预检冲突或脏树拒批时严禁落盘修改，仅通过 `conflictReport` / `notifyOnConflict` 引导对应 Worker 在隔离工作树内解决。
5. **Rust `fs_write` 词法条带锁前置与 macOS Clippy `cfg` 分支隔离**：`fs_write` 必须在调用 `resolve_sandboxed` / `ensure_target_exists` **前**先持有 `fs_write_stripe_mutex(lexical_stripe)`，遇到内部符号链接别名时按升序 `(min, max)` 双条带锁升级复核（最多 3 次，失稳 fail-closed），避免 Windows NTFS `MoveFileExW` 覆盖与并发 `canonicalize` 竞态误报 `broken or unreadable symlink` 或 `resolves outside workspace root`；同时 `#[cfg(unix)]` 函数内若含 `#[cfg(target_os = "linux")]` 早返回分支，必须拆出独立的 `#[cfg(not(target_os = "linux"))]` 实现，防止 macOS 剥离 Linux 代码后触发 `clippy::needless_bool`（PR 跳过 `macos-verify`，易在合入 `main` 后暴露）。此外 macOS `/bin/sh` 实为交互式 Bash 3.2（默认开启 `set -H` 历史展开与 `set -m` 作业控制），PTY 测试严禁在双引号内直接写 `"$!"`（需先赋值为 `gpid=$!`），且 `unix_pgid::kill_process_group` 在 macOS 上必须经 `proc_listallpids` + `getsid` 清理同 session 残留后台子进程。

### 阶段性闭环与防回归红线（2026-12-24 人机协同 RSI 与通用 Agent 能力闭环）

1. **人机协同 RSI 目标白名单与人类审批门禁不可绕过**：`src/refine-store.mjs` 的 `kind: "prompt"` 仅允许命中 `AGENTS.md` / `CLAUDE.md` / `EQUAXIS.md` / `.equaxis/instructions.md` / `docs/**/*.md`，`kind: "skill"` 严格限定 `.equaxis/skills/<slug>/SKILL.md` 且禁止声明 `mcp:`；`editProposal` 强制校验 `editedBy === "human"`，`approveAndApplyProposal`/`rejectProposal`/`rollbackProposal` 强制校验 `approvedBy === "human"`；前端（如 Trace 诊断转提案）生成技能提案时须落入白名单路径而非自定义子目录。
2. **技能自动提炼禁止固定 slug 撞名或绕过候选池直激活**：`.pi/extensions/skills.ts` 在 `agent_start` 清空跨轮步骤（不得在 `turn_start` 提前丢弃排错轨迹），`agent_end` 按真实脱敏报错签名生成唯一语义 slug `recover-<tool>-<hash6>`（消灭旧版固定 `reliability-tool-error` 相互覆盖），且仅写入 `VersionStore` 待审候选池，严禁自动激活 `SKILL.md`。
3. **`doc-wiki` 必须保持外部工作区零污染与中文安全分词/双链**：`src/doc-index.mjs` 与 `.pi/extensions/doc-wiki.ts` 的索引路径须经 `resolveProjectRuntimeDir` 落盘 `~/.equaxis/projects/<slug>-<hash12>/runtime/wiki/index.json`（不得在外部目录新建 `.equaxis/wiki/`）；`slugify` 须保留 Unicode/CJK 字符防止中文标题全撞 `page-2`，查询采用 CJK bigram 分词并默认仅对明确 opt-in 的 `fallbackToWorkspaceRoot: true` 回退扫描根目录。
4. **`document_inspect`/`document_query` 坚持纯 Node 防炸弹与敏感文件拦截**：`src/document-parser.mjs` 须校验路径边界与敏感凭证黑名单（`.env`/私钥/`auth.json`），ZIP 解压受条数与解压总字节上限约束，且不得将外源文档解析工具放入 `TRUSTED_LOCAL_TOOLS` 免检清单。
5. **外部目录自动唤醒脚本定位与非代码写作任务隔离**：`src/wake-scheduler.mjs` 面向真实存在的外部非 Equaxis 仓库时须自动指向 Equaxis 包内 `scripts/equaxis-wake.mjs` 并附加 `--cwd`（仅在目录真实存在且无本地脚本时回退，保留虚拟路径单元测试兼容性）；`src/repair-context.mjs` 的 `isRepairTask` 须排除纯写作/润色/翻译任务误触发代码 Repair Review。

### 阶段性闭环与防回归红线（2026-12-24 五大病灶架构收敛与真评测攻坚）

1. **上游 Pi 1.8.0 契约统一收口至防腐适配层**：`src/pi-kernel-adapter.mjs` 封装 `applySystemPromptOptionsPatch`、`extractTurnEndAnchors`、`extractAgentEndLifecycle`、`normalizeCompactionFileOps`、`createBoundedAbortSignal` 与 `probePiKernelContract` 六类原语，`.pi/extensions/{intent-gate,goal-state,context-hygiene}.ts` 已完成迁移并由 `src/runtime-doctor.mjs` 新增非阻断 `pi-kernel-contract` 探针监控；后续新增或升级 Pi 扩展严禁再直接耦合上游易变内部字段。
2. **治理契约回归（`eval:bench`）与真实端到端评测（`eval:live`）严格分离**：`scripts/eval-benchmark.mjs` 显式标注 `benchmarkKind: "governance-contract"`；真实 Agent 端到端能力评测由 `scripts/live-bench-tasks.mjs`（30 题沙盒 + 确定性打分器）与 `scripts/live-agent-bench.mjs` 承接，支持 `npm run eval:live:dry` 双边防假绿校验（未解题 0/30 FAIL、参考解 30/30 PASS）以及隔离 `EQUAXIS_HOME` 的 `--compare raw,full` A/B 负优化告警（注：本地已通过真实 CLI 桩完成 `live` 子进程全链实测，带真实付费模型 API Key 的 30 题实时 LLM 对照待用户实跑）。
3. **多代理选型、双源知识检索与工作流任务图单一事实源**：`src/agent-orchestration-router.mjs` 明确划清 `subagent` / `swarm` / `companion` 三种生命周期边界；`src/unified-knowledge-search.mjs` 统一查询 `#memory` 与 `DocWiki`（保留中文 bigram 与外部工作区零 `.equaxis/` 污染不变量）；桌面 `workflow-engine.ts` 的 `launchWorkflowPipeline` 自动写入带 `blockedBy` DAG 的 `SessionTaskGraph` 与 `TodoProgressDock` 联动。
4. **非 Git 通用目录渐进降噪与桌面单栈传输收敛**：`desktop/src/renderer/lib/workspace-profile.ts` 区分 `git_repo` 与 `general_folder`，在非 Git 目录隐藏无效 Git 控件；`ComposerPermissionMenu.tsx` 保持 `permission-defaults.ts` 向后兼容并按「日常推荐 / 高危直通 / 折叠高级策略」三层呈现；`src/runtime-transport-policy.mjs` 收敛 Direct/Hub 传输策略并向 `config-signature.ts` 注入 `transportDiagnostic`（不改变既有配置签名哈希）。
5. **发布就绪门禁实证检出跨端色板漂移（待后续独立对齐）**：`npm run check:release`（`scripts/check-release-readiness.mjs`）动态核对 4 处版本号、npm 分发卫生及三套主题主强调色对齐；当前仓实测默认模式如实告警、`--strict` 模式硬阻断 3 项真实漂移——`desktop/src/renderer/styles/globals.css` 已切换新 OKLCH 色板（obsidian `#7BD1BE` / celadon `#286383` / atelier `#9D4219`），而 `src/pa-relay/pwa-styles.mjs` 仍停留在旧色板（`#7DCFB6` / `#2E6485` / `#A8411D`）；且源码已推进至 `1.5.0` 而 `README.md` / 公开渠道需随正式发版同步。

---

### 待拍板产品边界（Observations）

- **`OBS-001`（工作区外只读探查）**：当前默认策略对工作区外只读命令（如 `read ../...`、`Get-ChildItem -Path ..`）免审批放行（受保护凭据目录仍拦截）。后续是否对 `../` 只读探查加审批或提示，需按产品定位决策。
- **`OBS-002`（Plan Mode 纯只读问答 — 已落地单源区分，边界实证记录）**：已通过零依赖 `#protocol/plan-mode`（`buildPlanModeSystemConstraint` + `shouldRequestPlanConfirmation`）统一接入 CLI `handlePlanModeAgentEnd`、Desktop Direct Pi RPC `handlePiRpcEvent`、Desktop ACP `AcpAdapter` 与 Hub Daemon `buildMessageEndEventPayload` 四条出口。对纯只读问答/代码解释/状态查询且未产出 `todo_write` 清单或实施计划结构的回复不再触发确认卡片/菜单；对包含 `todo_write`、结构化实施计划或明确改动规划意图的回复仍保持确认闭环（已覆盖本地单元测试与集成测试；含糊极短提示词仍按启发式边界保守判定，且完整 Electron 桌面端交互待实机签收）。

### 刻意保留的平台与工程边界（不要私自“修掉”）

- **Windows `allowlist` / `loopback` 的 `wfp_rules_active = false`**：目前是有意诚实降级为 `proxy-env`，只对 `network = "none"` 声明 `networkEnforcedByKernel: true`。未完成真内核 WFP 驱动规则前，绝不能把标志位改成 `true`。
- **本地 `sessions/*.jsonl` 不做破坏性脱敏**：与 Claude Code / Codex CLI / Cursor 一致，本机原始会话靠 `0o600` 文件权限隔离，否则多轮编码上下文无法恢复；脱敏边界设在跨界导出（诊断包、回归快照、OTLP 外发、Teleport、长期记忆写入）。
- **PA 真机蜂窝网与线上 Worker 实测待补**：截至 2026-12-14，`feat/pa-desktop-mobile-fleet` 已完成全套离线自动化与 Android Debug APK 构建，但线上 `relay/` 部署与 Android 真机 Wi-Fi/4G/5G 切换压测仍待实机签收（见 [PA_ACCEPTANCE_REPORT.md](../pa/PA_ACCEPTANCE_REPORT.md) §4）。

---

## 十二、改完代码后按域跑定向回归

不要盲目只靠肉眼看，也不必每次改一行都跑完全部慢测，更**禁止用空心 mock 测试替代真实运行态与边界验证**（优先验证真实扩展加载链、真实子进程/文件锁/磁盘持久化、异常中止/重试/并发/平台路径等边界场景）。按改动范围选最小闭环：

| 改动域 | 必跑命令 |
| --- | --- |
| 全仓门禁（每次提交前必跑） | `npm run check` |
| 协议 / 策略 / 沙箱 / 记忆 / 观测内核 | `npm test` + `npm run test:protocols` |
| Windows 沙箱、路径与 Shell | `node --test tests/sandbox-kernel.test.mjs tests/sandbox-windows-shell.test.mjs tests/permission-matrix-windows.test.mjs tests/spawn-managed.test.mjs tests/windows-regression-matrix.test.mjs` |
| 桌面主进程、RPC、Store、UI 与包体积 | `npm --prefix desktop run typecheck` + `npm --prefix desktop run lint` + `npm --prefix desktop test` + `node --test desktop/tests/bundle-size.test.mjs` |
| Rust 原生底座 | `cargo test --manifest-path crates/equaxis-native/Cargo.toml` |
| 桌面端冒烟与进程零残留 | `npm run smoke:desktop` |
| PA 远控 / 中继 / 移动端 | `node --test tests/pa-pairing-and-protocol-v1.test.mjs tests/pa-relay-and-warm-pool.test.mjs tests/pa-relay-security-hardening.test.mjs tests/pa-relay-security-kernel.test.mjs desktop/tests/pa-fleet-manager.test.mjs desktop/tests/pa-remote-files.test.mjs desktop/tests/pa-relay-web-client.test.mjs` + `npm --prefix relay run typecheck`（改动 Android 时在 `mobile/` 跑 `flutter analyze` 与 `flutter test`） |
| 文档与配置默认项变更 | `npm run docs:gen` + `node scripts/check-docs-drift.mjs` |
