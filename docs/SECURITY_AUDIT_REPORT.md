# Equaxis 全仓安全审计与加固报告（v1.0 复审定稿）

> 审计范围：`packages/protocol/{secrets,path-safety,permission,sandbox-spec,prompt-injection}.mjs`、`packages/sandbox/*`、`packages/memory/{paths,secrets,store,dreamer}.mjs`、`src/{policy,shell-allowlist,web-crawler,skill-install,advisor,hooks-engine,session-teleport,ssh-remote-workspace,hub-daemon,pr-autofix}.mjs`、`src/{harness,acp}/*`、`.pi/extensions/{reliability-harness,sandbox,memory,skills}.ts`、`desktop/src/main/{bridge-server,desktop-runtime,agent-bridge,permission-modes,preview-manager,desktop-extras,schedule-runner,session-index,acp-adapter,pr-service,teleport-service,auto-updater}.ts`、`desktop/src/renderer/{lib/mcp-apps,components/McpAppSandboxView,store/session-retention}.*`、`desktop/scripts/{stage-package,verify-release-signing}.mjs`、`crates/equaxis-native/src/{path_guard,windows_sandbox,checkpoint_engine}.rs`、`deploy/*` 及门禁脚本 `scripts/check-arch-deps.mjs`。
>
> 关联安全与工程文档：[SANDBOX.md](./SANDBOX.md) · [POLICY.md](./POLICY.md) · [MEMORY.md](./MEMORY.md) · [SELF_HOSTED_HUB.md](./SELF_HOSTED_HUB.md) · [RELEASE_ENGINEERING.md](./RELEASE_ENGINEERING.md)

---

## 一、v1.0 审计综述

自 v0.6.0 落地四包微内核架构与 5 层正交沙箱执行器以来，Equaxis 在通往 v1.0 的连续演进中（PR #43–#70 及 v1.0 收官批次）完成了多条纵深安全防线的补全与收敛：

1. **网络层 TOCTOU 收口**：`src/web-crawler.mjs` 已将 DNS Pinning 下沉至 `http.request`/`https.request` 建连期，消除此前高并发下的 DNS Rebinding 窗口；
2. **输入/输出与生态治理防线**：新增工具输出 Indirect Prompt Injection 检测防线（`#protocol/prompt-injection`）、Connectors（MCP）4 层精细按工具策略、MCP Apps（`ui://`）沙箱化渲染与严格 CSP、Hooks 五大生命周期进程树超时强杀隔离、定时任务与 `/autofix-pr` 预算/Worktree/四重门禁；
3. **跨端接力与自托管持久化边界**：新增跨端 Teleport 独占锁与乐观并发 `seq` 防双写、SSH 远端引导注入防护与 `127.0.0.1` 强制 Loopback 隧道、可选非 root 自托管 Hub Daemon；
4. **内核断网与 1.0 发行链防线**：纳入 Windows 原生 AppContainer 零网络能力内核断网演进（Issue #71 基线）、三端多架构条件代码签名与 Apple 公证、以及客户端 HTTPS+GitHub 可信源、严格 SemVer 防降级与分块/整包双摘要增量更新校验（Issue #73）。

同时，本报告延续“**按真实强制力诚实分级、绝不虚标软约束**”原则，明确标注各隔离后端、词法解析、未注入签名证书场景与同机并发的信任边界。

---

## 二、已关闭的核心风险与纵深加固实现

### 1. 共享安全原语与 Indirect Prompt Injection 防线（`#protocol`）

- **凭据识别与脱敏统一（`packages/protocol/secrets.mjs`）**：收拢高置信度凭据规则（PEM 私钥、含密码 URI、AWS `AKIA`/`ASIA`、`sk-ant-`/`github_pat_`/`xox`/`AIza`、JWT、Bearer 及常见 `key=value`），供 `src/policy.mjs`、`src/advisor.mjs`、`packages/memory/secrets.mjs` 与 `packages/observability/redact.mjs` 统一复用；消除全局 `RegExp` `lastIndex` 状态污染，保留 `old_str` / `oldText` 清理豁免与 `STRUCTURAL_METADATA_KEYS` 非敏感元数据兼容。
- **路径逃逸与特殊文件名拦截（`packages/protocol/path-safety.mjs`）**：统一拦截 NUL 空字节、盘符相对路径（`C:foo`）、NTFS 备用数据流（ADS `:`）、Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1-9`、`LPT1-9` 含扩展名形态如 `CON.txt`）、段尾点/空格绕过，并通过逐段 `lstatSync` + 递归 `readlinkSync`（上限 40 层）捕获指向沙箱/工作区外部的**悬空 symlink 与 Windows junction**，消除原先 `realpath` 遇到未创建末端或断裂链接时回退导致的 fail-open 风险。
- **权限模式与沙箱契约对齐（`packages/protocol/{permission,sandbox-spec}.mjs`）**：以 `ISOLATED_SANDBOX_BACKENDS` 作为跨端判定单一事实源，严禁在未受内核隔离环境或伪造环境变量下启用 `bypass` 模式（`ssh` 与 `host` 明确排除）。
- **Indirect Prompt Injection 检测与边界隔离（PR #51：`packages/protocol/prompt-injection.mjs`、`.pi/extensions/reliability-harness.ts`）**：
  - `shouldScanToolOutput` 对已知本地代码/内部状态工具（`read`、`grep`、`bash`、`companion_*` 等）豁免以避免源码测试文本误报，同时对 `web_fetch`、`web_crawl`、`browser_action`、`mcp_*`/`mcp__*` 及一切未知外部工具强制执行扫描；
  - `scanPromptInjection` 支持线性剥离与解码 Unicode Tag 隐写（`U+E0000–U+E007F`）、BiDi 双向控制符与异常零宽字符混淆（防止插字绕过），并检出中英文指令覆盖、角色劫持、边界标记伪造（`<|im_start|>`、`<<SYS>>` 等）、HTML 注释隐藏指令、Markdown 图片参数外带及远端管道执行诱导；
  - `evaluateToolResultPromptInjection` 在 `tool_result` 钩子提供 `warn` / `audit` / `block` / `off` 四档处置策略，拦截消息（`buildPromptInjectionBlockedMessage`）与警告头（`buildPromptInjectionWarningBanner`）均自动清洗隐写码位并脱敏凭据片段，防止二次回显泄露。

### 2. 出网过滤代理、连接层 DNS Pinning 下沉与 SSRF 防御（`packages/sandbox/network-proxy.mjs`、`src/web-crawler.mjs`）

- **多形态 IPv4 / 128-bit IPv6 / 隧道地址拦截**：规范解析单整数、八进制、十六进制及简写 IPv4，以及完整 8 组 16-bit IPv6（含 `%` Zone ID 拒绝、`::ffff:<ipv4>` 4in6 映射、NAT64 `64:ff9b::/96`、6to4 `2002::/16`、Teredo `2001:0000::/32`、ULA、link-local 与云元数据 `169.254.169.254` / `100.100.100.200` / `fd00:ec2::254`）。
- **代理请求解析与单调隔离**：`network-proxy.mjs` 校验 `[ipv6]:port` 目标匹配与端口范围，拒绝 `https://` 绝对代理 URI，阻断私网/IP 直连 SSRF 提权（`escalatable: false`），并按单调 `denialId` 隔离并发与单次授权代理实例。
- **连接层 DNS Pinning 下沉（PR #46：`src/web-crawler.mjs`）**：
  - 通过 `resolveAndPinUrl` 预解析并逐条校验全部 A/AAAA 记录，`createPinnedLookup` 将经验证的公网 IP 直接绑定至 `http.request` / `https.request` 的 `lookup` 回调；
  - `dispatchPinnedHop` 强制设置 `agent: false` 禁用空闲 Socket 连接池复用，避免历史连接绕过校验，并在 HTTPS 场景保留原始域名 `servername`（SNI）与 `rejectUnauthorized: true` 证书校验；
  - 禁用隐式重定向（`redirectMode` 手动控制），每跳 `Location` 均重新经过 `resolveAndPinUrl` 全量校验与 Pinning，配合 `createPinnedBodyStream` 限制响应与解压字节膨胀（`DEFAULT_MAX_RESPONSE_BYTES`、`rawLimit`），彻底关闭先前 `fetch` 层的微秒级 DNS Rebinding 竞态窗口。

### 3. 5 层沙箱、Shadow Git Checkpoint 与 Windows AppContainer 无网演进

- **诚实环境探测（`packages/sandbox/probe.mjs`）**：`detectCurrentSandbox` 不轻信可伪造的裸环境变量，Linux 仅认可以 `/.dockerenv`、`/run/.containerenv`、Kubernetes service account token 或 `/run/systemd/container` 等系统标记，Windows 与 SSH 按真实能力如实上报隔离级别。
- **Linux / macOS / OCI 容器边界（`packages/sandbox/{os-backends,container-session}.mjs`）**：Linux `bwrap` 启用 `--unshare-pid`、遮蔽 `.env*`/`*.pem`/`*.key`、`network=none` 下启用 `--unshare-net`；macOS Seatbelt 规范化路径，并在无代理端口时禁止隐式放开 `127.0.0.1:*` 回退（`network=none` 启用 `(deny network*)`）；OCI 容器严格剥离命令行内嵌密钥并通过环境变量与 `spawnEnv` 传递，强制 `--read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory`。
- **Windows 原生内核沙箱与 AppContainer 无网机制（`crates/equaxis-native/src/windows_sandbox.rs`、`packages/sandbox/windows-sandbox.mjs`、Issue #71）**：
  - **既有文件系统与进程隔离基线**：采用 `CreateRestrictedToken`（`DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED`）+ 随机 Capability SID + 句柄级非重解析 NTFS ACL 更新（阻断 reparse/junction 竞态，对 `protectedPaths` 递归写入显式 `DENY_ACCESS` 并在退出时 RAII 清理）+ Low IL + `PrivateDesktop` + Win32 Job Object（`KILL_ON_JOB_CLOSE` 与进程/内存配额），所有子进程由 `#sandbox/process-tree` 统一收尾强杀。
  - **v1.0 AppContainer 无网隔离机制（对应 Milestone 5 / Issue #71 基线）**：通过纯 Win32 FFI（`CreateAppContainerProfile` / `DeriveAppContainerSidFromAppContainerName` / `DeleteAppContainerProfile` 与 `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`）构建零网络能力 AppContainer SID，在 `network = "none"` 模式下结合上述 NTFS ACL / Job Object / 私有桌面实现 Windows 内核级出网阻断，并在 `SandboxProbeResult` / `SandboxExecResult` 中按实际执行引擎诚实区分 `windows-appcontainer`（`networkEnforcedByKernel: true`）与受限令牌路径，同步对齐 `#protocol/permission` 与跨端探针元数据。
- **独立 Shadow Git 原子 Checkpoint（PR #45：`crates/equaxis-native/src/checkpoint_engine.rs`、`packages/sandbox/shadow-checkpoint.mjs`）**：使用与工作区解耦的独立 Shadow Git 目录存储整仓快照与 Diff/回滚记录，避免篡改或锁定用户自身的 `.git` 索引、Hooks 与暂存区。
- **Worktree 与 SSH（`packages/sandbox/{worktree,ssh-backend}.mjs`）**：拒绝 `-` 开头分支参数注入，`.worktreeinclude` 同步屏蔽 symlink 越界；SSH 后端拦截 `-` 选项注入，控制套接字目录收紧为 `0700` 且明确标记 `kernelIsolated: false`。

### 4. 命令策略、MCP 按工具权限、Hooks 超时隔离与自动化治理

- **命令识别与白名单收紧（`src/policy.mjs`、`src/shell-allowlist.mjs`）**：基于引号状态机的重定向目标提取（含无空格、反斜杠转义及 `curl`/`wget`/`tar`/`unzip`/`awk` 等写入场景），阻断 `Invoke-Expression`/`iex`、`Start-Process -Verb RunAs` 与缩写变体 `-EncodedCommand`；`shell-allowlist.mjs` 拦截 `rg --pre`/`--pre-glob` 与变更型 `git branch`/`git tag`。
- **Connectors（MCP）按工具级权限策略（PR #62：`src/policy.mjs`、`src/tool-catalog.mjs`、`src/harness/loop-guard.mjs`、`desktop/src/main/desktop-extras.ts`）**：
  - `parseConnectorToolTarget` 与 `resolveConnectorToolPolicy` 统一解析 `mcp__<server>__<tool>`、`mcp_<server>_<tool>`、`<server>:<tool>`、`<server>/<tool>` 多形态工具名；
  - 严格执行 **精确工具级（`server:tool`）> Server 级（`server`）> 通配符（`server:*`）> 类别映射** 4 层优先级裁决 `Allow / Ask / Block`，且显式保留 `protectedPaths`、高风险 Bash 审批与裸密钥拦截不可被工具白名单覆盖；
  - `desktop-extras.ts` 通过 `isValidConnectorPolicyKey` 校验持久化规则键（仅允许 `<=140` 字符安全两级键，拒绝 `..`、空白、控制字符与非法策略值）。
- **Hooks 五大生命周期受控超时隔离（PR #69：`src/hooks-engine.mjs`）**：
  - 覆盖 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`SessionShutdown` 生命周期；
  - `validateHooksConfig` 严格校验 Schema 白名单字段、Rule ID 与 `matcher` 语法；执行器使用 `spawn(command, args, { shell: false })` 参数化调用杜绝命令拼接注入；
  - `clampHookTimeout` 将 `timeoutMs` 严格夹紧至 `[500, 60000]` 毫秒，超时自动调用 `killProcessTree` 强杀整个 Hook 进程树；
  - 经 `buildSanitizedEnv` 与 `ENV_SECRET_KEY_RE` 剥离敏感凭据，向 stdin 传入脱敏上下文，限制 stdout/stderr 缓存上限（`16 KiB`）防 OOM；`PreToolUse` 规则失败或超时且 `onFailure === "block"` 时执行 Fail-Closed 阻断，日志写入受限环形队列与脱敏 `.pi/runtime/hooks-log.jsonl`。
- **远程技能、记忆栈、定时任务隔离与受控 PR 修复**：
  - `src/skill-install.mjs` 仅允许 `https://raw.githubusercontent.com` 且禁用自动重定向（`redirect: "manual"`），安装落盘严格校验处于工作区 `skillsDir` 内部；
  - `packages/memory/*` 保护 `.dream*` 及顶级目录，`.dream.lock` 使用随机持有者 Token 实现原子抢占与所有权核对释放；
  - `desktop/src/main/schedule-runner.ts` 与 `schedule-history.ts`（PR #52）强制定时任务在独立 `git worktree` 中隔离执行，接入单次/日 USD 成本上限熔断（`budget_exceeded`）及历史 Patch/账单持久化追溯；
  - `src/pr-autofix.mjs` 与 `desktop/src/main/pr-service.ts`（PR #61）强校验 PR 编号（正整数）与分支名（拒 `-` 前缀与 Shell 元字符）、使用 `shell: false` 执行 `gh`、强制 Worktree 隔离、修复轮数夹紧 `[1, 5]` 与成本熔断，并要求四重检查全部通过才允许受控 Auto-Merge。

### 5. Desktop 工作台、MCP Apps `ui://` CSP、Teleport 锁、`ssh` 隧道与非 root Hub 守护

- **单源 RPC、有界会话淘汰、SQLite 只读索引与 ACP 桥接（PR #43、PR #44、PR #53、PR #54）**：
  - `desktop/src/shared/rpc/registry.ts` 建立单源声明式 RPC 契约与 `isDesktopRpcMethod()` 运行期校验，消除 main/preload/client/runtime 方法漂移；
  - `desktop/src/renderer/store/session-retention.ts` 对非活跃会话实行有界 LRU 淘汰（豁免 `activeSessionId` 与 streaming 会话）防止内存耗尽；
  - `desktop/src/main/session-index.ts` 使用内置 `node:sqlite`（降级 JSON）只读缓存 Pi 会话元数据，扫描范围严格限定在授权 Pi `sessions` 根目录；
  - `src/acp/acp-server.mjs` 与 `desktop/src/main/acp-adapter.ts` 将双向 ACP 协议接入 `#protocol/path-safety`、`#protocol/permission` 与 `#sandbox/process-tree`。
- **Bridge 认证与审批权限边界（`bridge-server.ts`、`desktop-runtime.ts`、`permission-modes.ts`）**：
  - `/api/*`（除 `/api/health`）与 `/ws` 均强制通过 `timingSafeEqual` 校验高熵 `authToken`（`X-Equaxis-Token` / `/ws?token=...`），`Host` 头严格限定 loopback，收窄 `Origin` 白名单，强制 `POST /api/rpc` `application/json`（415）与 WS 背压限制；
  - `assertAuthorizedWorkspace` 强制收口全量工作区 RPC 边界；审批请求区分 `[approval:<toolCallId>]` 与 `[sandbox-escalation]`，`auto` 模式严禁自动放行沙箱逃逸。
- **MCP Apps（`ui://`）沙箱化安全渲染与严格 CSP（PR #68：`desktop/src/renderer/lib/mcp-apps.ts`、`McpAppSandboxView.tsx`）**：
  - 资源准入强制要求 `ui://` 协议（拒绝 `http`/`https`/`file`/`javascript`/`data`、控制字符、`userinfo` 与 `..` 路径穿越）、HTML MIME 白名单及 UTF-8 体积上限 `512 KB`；
  - 隔离 `<iframe>` 仅授予最小权限 `sandbox="allow-scripts"`（显式禁用 `allow-same-origin`、`allow-top-navigation`、`allow-popups`、`allow-forms`），并在 `<head>` 首部强注入 `MCP_APP_STRICT_CSP`（`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`）；
  - 宿主与 `<iframe>` 的 `postMessage` 通信强制校验 `event.source === iframe.contentWindow` 与每次挂载新生成的随机 `nonce`，并对 `mcp:resize` 高度实施 `[80, 2400]` 像素夹紧。
- **跨端会话接力（Teleport）锁与 `seq` 防双写（PR #70：`src/session-teleport.mjs`、`desktop/src/main/teleport-service.ts`）**：
  - `validateSessionId` / `validateTeleportSessionId` 阻断路径穿越、`-` 参数注入、控制字符及 Windows 保留设备名；`scrubTeleportText` 剥离明文凭据（含 Companion `eqc1_` 令牌），确保密钥绝不落盘进锁文件或 `equaxis teleport` 命令文本；
  - 状态目录 `~/.equaxis/teleport` 在 POSIX 下收紧为 `0o700`，围绕 `.lock` + 事务锁 `.tx.lock` 维护单调递增 `seq` 与租约 TTL；跨端写入不匹配 `expectedSeq` 时返回 `TELEPORT_SEQ_CONFLICT`、桌面端在锁被其它端持有时返回 `TELEPORT_LOCK_HELD` 阻断双写，同时支持基于死 PID 与租约超时的安全僵死锁回收。
- **SSH 远端运行态引导与强制 Loopback 隧道（PR #67：`src/ssh-remote-workspace.mjs`）**：
  - `validateSshHostAlias`、`validateRemoteWorkspacePath`、`validateNpmPackageSpec` 严格拒绝 `-` 前导 SSH 选项注入（如 `-oProxyCommand=...`）、控制字符、`..` 穿越与 Shell 元字符；
  - `createSshTunnelManager` 对所有远端端口转发强制注入 `-N`、`-o BatchMode=yes`、`-o ExitOnForwardFailure=yes` 与 `-L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`，拒绝 `0.0.0.0`、`::` 或任何非 loopback 绑定，并执行本地端口冲突校验与 `#sandbox/process-tree` 统一清理。
- **自托管 Hub Daemon 非 root 守护（PR #60：`src/hub-daemon.mjs`、`scripts/hub-daemon.mjs`、`deploy/{Dockerfile.hub,docker-compose.yml,equaxis-hub.service}`）**：
  - 默认严格绑定 `127.0.0.1:30142`（未经显式 `allowNonLoopback` 或容器标记验证拒绝监听 `0.0.0.0`），全控制面校验 loopback `Host` 头与 `Origin` / `Sec-Fetch-Site` 防 DNS Rebinding 与跨站 CSRF；
  - `hub.token` 生成 32 字节（64 hex）高熵随机令牌并收紧 POSIX 权限至 `0o600`，仅接受 `X-Equaxis-Token` 请求头并通过 SHA-256 定长摘要 + `timingSafeEqual` 比对（显式拒绝 `?token=` URL query 传参），Token 永不写入 `hub.state.json` 或自动轮转的 `hub.log`；
  - 容器镜像 `Dockerfile.hub` 以非 root 系统用户 `equaxis` 运行，`docker-compose.yml` 配置 `127.0.0.1` 宿主机端口绑定、`read_only: true`、`cap_drop: [ALL]` 与 `no-new-privileges:true`；`equaxis-hub.service` 启用 `NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=true`、`PrivateTmp=true`、`CapabilityBoundingSet=` 与 `UMask=0077`。

### 6. 1.0 发行签名门禁与 SHA-256 增量自动更新防线（Issue #73，本批）

- **三端多架构构建与条件式代码签名（`desktop/package.json`、`.github/workflows/release.yml`、`desktop/scripts/stage-package.mjs`）**：
  - Windows `x64` + `arm64`（NSIS/ZIP + `verifyUpdateCodeSignature: true` + `aarch64-pc-windows-msvc` 交叉编译）、macOS `universal`（`lipo -create` 合成通用原生二进制 + `hardenedRuntime: true`、`gatekeeperAssess: false`）、Linux `x64` `AppImage` 与 GitHub Releases `publish` 通道；
  - 移除静态写死的 `CSC_IDENTITY_AUTO_DISCOVERY: "false"`，按 `WIN_CSC_LINK` / `CSC_LINK` / `APPLE_ID` / `APPLE_API_KEY` 注入状态自动启用正式代码签名与 Apple 公证；未配置 Secret 时安全降级并输出 `[signing-audit]` 审计告警；
  - `stage-package.mjs` 内置 PE（`0x8664` / `0xAA64`）、Mach-O（Fat Universal / 单架构）及 ELF 头识别，防止交叉打包期原生二进制架构错配；
  - `publish-release` 独立下载各端工件合并生成覆盖双架构的 Windows `latest.yml`，计算全量 `SHA256SUMS.txt` 并经 `desktop/scripts/verify-release-signing.mjs --mode release` 门禁验证后方可发布。
- **增量自动更新客户端防线（`desktop/src/main/auto-updater.ts`）**：
  - **可信源与抗 SSRF**：强制 HTTPS（443 端口），仅放行 `github.com/6Riemann9/equaxis-agent/releases/...`、`api.github.com/repos/6Riemann9/equaxis-agent/releases...` 及 GitHub Releases 官方 CDN 域名，禁止 IP 字面量与内网域名，每跳重定向强制手动校验并通过 `assertPublicDnsResolution` 阻断内网/云元数据 IP；
  - **严格 SemVer 防降级与通道隔离**：`stable` 通道拒绝所有 prerelease 版本，`beta` 通道放行 `-beta.*`/`-rc.*`，`assertNoDowngrade` 按 SemVer 2.0.0 优先级严格拦截任意降级企图（`ERR_DOWNGRADE_BLOCKED`）；
  - **差分块校验与双摘要验证**：解析 `latest*.yml` 拒绝文件名路径穿越；支持结合 `.blockmap` 分块增量 `Range` 下载并在写入前逐块比对 `computeBlockChecksum`（拦截块篡改 `ERR_DELTA_BLOCK_MISMATCH`）；重组/下载完成后必须通过 `crypto.timingSafeEqual` 的 **SHA-512（`latest*.yml`）+ SHA-256（`SHA256SUMS.txt`）+ 文件大小** 全部核验才原子落盘，否则即刻销毁临时文件。

---

## 三、诚实信任边界与平台差异声明

> **核心原则：不同隔离后端与发布流水线配置提供的系统级强制力存在本质差异，Equaxis 按真实能力如实上报，绝不将应用层/软约束或未签名产物虚标为强隔离或已公证信任。**

1. **跨平台内核网络隔离边界**：
   - **真内核级断网（`network = "none"`）**：在 Linux `bwrap --unshare-net`、macOS Seatbelt `(deny network*)`、OCI `--network=none` 下由操作系统内核阻断一切外联 TCP/UDP/Socket；在 Windows 上，需启用基于 **AppContainer 零网络能力 SID** 的 `windows-appcontainer` 后端（Issue #71 基线）方具备内核级断网能力，原有纯 `windows-restricted-token`（Restricted Token + Low IL + NTFS ACL + Job Object）仅隔离文件系统、桌面与进程资源。
   - **应用/环境变量软约束（`allowlist` / `loopback`）**：依赖注入 `HTTP_PROXY` / `HTTPS_PROXY` 指向本地过滤代理。不尊重代理变量的进程或直连原始 Socket 调用不会受该环境变量限制（除非配合外部容器网络策略/宿主防火墙）。
   - **`host` / `worktree` / `ssh`**：`host` 与 `worktree` 无文件系统内核隔离；`ssh` 执行与文件边界依赖远端主机权限模型与 SSH 账户最小权限配置。
2. **Web Crawler 与本地服务 DNS Rebinding 边界（v1.0 更新）**：
   - `packages/sandbox/network-proxy.mjs` 与 `src/web-crawler.mjs`（PR #46 起）均已完成 **DNS 解析校验 + Socket/Request 建连期 IP Pinning**，原 v0.6.0 报告记录的 `web-crawler` `fetch` 层微秒级 TOCTOU 窗口已关闭；`desktop/src/main/auto-updater.ts` 同样执行每次与每跳重定向的公网 DNS 校验。
3. **代码签名与 Apple 公证 Secret 依赖边界**：
   - 当仓库尚未配置 `WIN_CSC_LINK`、`CSC_LINK`、`APPLE_API_KEY` / `APPLE_ID` 时，CI 发布流水线会输出 `::warning::[signing-audit]` 告警并降级生成 unsigned 安装包，Windows/macOS 终端首次运行可能触发 SmartScreen 或 Gatekeeper 拦截，且 `verifyUpdateCodeSignature` 无法绑定商业代码签名主体；此时跨传输完整性仍受 `SHA256SUMS.txt` 与 `latest*.yml` SHA-512 校验保护，正式公开分发前需注入完整签名与公证 Secret。
4. **Shell 词法规则解析边界**：
   - `src/policy.mjs` 与 `src/shell-allowlist.mjs` 采用引号状态机与确定性规则匹配，而非完整 POSIX Bash / PowerShell / CMD AST 解释器；深层动态拼接或运行时解码执行仍需依赖人工审批或高隔离 `os-sandbox` / `container` 后端兜底。
   - 用户在 Pi TUI 中手动输入的 `!` / `!!` 直通 Shell 不经过 LLM `tool_call` 策略钩子。
5. **同机恶意并发文件 TOCTOU**：
   - `resolveSafeRealPath` 等路径守卫可有效拦截既有及悬空符号链接/junction 逃逸，但无法替代跨进程恶意篡改目录时的内核目录只读权限或 `O_NOFOLLOW` 原语；对高风险/不可信负载应启用 `os-sandbox` 或 `container` 后端。
