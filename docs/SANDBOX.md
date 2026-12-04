# Equaxis Sandbox 隔离架构

Equaxis Sandbox 采用 5 层正交隔离契约（`#protocol/sandbox-spec`）：

- `host`：宿主机直跑，执行环境变量脱敏与进程树追踪清理。
- `worktree`：基于独立 `git worktree` 的代码目录隔离（支持 `.worktreeinclude`）。
- `os-sandbox`：各平台原生内核隔离：
  - **Windows** (`crates/equaxis-native/src/windows_sandbox.rs`)：双引擎内核隔离：
    - **`network === "none"` 时优先启用零网络能力 AppContainer**（`engine: "windows-appcontainer"`）：通过 `userenv.dll`（`CreateAppContainerProfile` / `DeriveAppContainerSidFromAppContainerName` / `DeleteAppContainerProfile`）与 `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`（`CapabilityCount = 0, Capabilities = null`）为单次运行创建临时无网络能力 AppContainer；由 Windows 内核直接阻断出网与回环 Socket（`networkEnforcedByKernel: true`、`networkIsolationMode: "kernel-none"`），并结合 `writablePaths` / `isolatedTempDir` / 只读运行路径的 AppContainer SID NTFS ACL 授权、`protectedPaths` 显式 `DENY_ACCESS` ACE、私有桌面与 Job Object 限额，退出时通过 RAII 彻底撤销 ACE 并删除临时 Profile。
    - **其余网络策略或环境受限回退 Restricted Token**（`engine: "windows-restricted-token"`）：`CreateRestrictedToken`（`DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED`）+ 每工作区随机 Capability SID + NTFS ACL 精准授权 + `PrivateDesktop` + Win32 Job Object（`KILL_ON_JOB_CLOSE` 与进程数/内存上限）；诚实上报 `networkEnforcedByKernel: false`（`allowlist`/`loopback` 配合本地代理为 `proxy-env`，其余为 `unrestricted`）。
  - **Linux**：Bubblewrap (`bwrap`)，工作区 `--bind`、项目其余路径 `--ro-bind`、`protectedPaths` `--ro-bind-try` 覆盖只读、`network=none` 触发 `--unshare-net`（`kernel-none`）。
  - **macOS**：Seatbelt (`sandbox-exec`)，默认全拒绝、`writablePaths` 显式放开、`protectedPaths` 追加 `(deny file-write* ...)`、`network=none` 阻断全部网络（`kernel-none`）、`allowlist` 收紧至本地代理端口（`proxy-env`）。
- `container`：无特权 OCI 容器（`docker` / `podman`），默认会话级复用（`docker run -d` + `docker exec` + `docker rm -f`），强制 `--read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory`。
- `ssh`：基于本机 OpenSSH 与 `~/.ssh/config` 解析的远端执行后端，严格拦截选项注入（`-` 前缀拒绝）与 POSIX Shell 参数安全转义。

## 出网域名白名单与 SSRF 防护

`packages/sandbox/network-proxy.mjs` 在宿主机启动零外部依赖的本地 HTTP + HTTPS `CONNECT` 过滤代理（`127.0.0.1:0`）：
- 按 `network`（`none | loopback | allowlist | full`）与 `allowedHosts`（精确域名、带端口、通配子域）过滤出网请求；
- DNS 解析全部 A/AAAA 后校验证书与 IP，强制拦截私网/回环/云元数据（如 `169.254.169.254`、`10/8`、`172.16/12`、`192.168/16`、`::1`、`fc00::/7`、`::ffff:<private>`）并通过 DNS Pinning 直连已校验 IP 防 Rebinding；
- 被拒域名产生结构化阻断事件直供 `classifySandboxDenial`，触发 **Sandbox-first → Escalate → Approval → Single Retry** 审批重试；命中私网 SSRF 与 `protectedPaths` 的写入阻断不可提权（`escalatable: false`）。

## Pi 主扩展与可选提权账号

- `.pi/extensions/sandbox.ts` 通过 Pi 1.3.0 原生 `createBashToolDefinition` / `createPowerShellToolDefinition`（Windows 按需激活）将所有交互工具终端调用无缝纳入 `SandboxSession`；
- 提供 `/sandbox status | probe | tier <t> | network <n> | allow-host <h> | win-setup` 管理指令；
- 若需在 Windows 上运行进一步账号隔离的专用低权本地账号，可运行 `/sandbox win-setup` 生成可审阅的管理员 PowerShell 脚本创建 `equaxis-sandbox`。
