# Equaxis 全仓安全审计与加固报告（v0.6.0）

> 审计范围：`packages/protocol/{secrets,path-safety,permission,sandbox-spec}.mjs`、`packages/sandbox/*`、`packages/memory/{paths,secrets,store,dreamer}.mjs`、`src/{policy,shell-allowlist,web-crawler,skill-install,advisor}.mjs`、`src/harness/*`、`.pi/extensions/{reliability-harness,sandbox,memory,skills}.ts`、`desktop/src/main/{bridge-server,desktop-runtime,agent-bridge,permission-modes,preview-manager}.ts`、`crates/equaxis-native/src/{path_guard,windows_sandbox}.rs` 及门禁脚本 `scripts/check-arch-deps.mjs`。
>
> 安全边界说明与对应文档：[SANDBOX.md](./SANDBOX.md) · [POLICY.md](./POLICY.md) · [MEMORY.md](./MEMORY.md)

---

## 一、审计综述

随着 Equaxis v0.6.0 引入四包微内核架构、5 层正交沙箱执行器以及 Electron + Rust (`equaxis-native`) 桌面工作台，安全防线已从纯 Node 应用层扩展至“协议契约层 → 策略/白名单应用层 → 桌面桥接鉴权层 → OS/容器/SSH 隔离层”。本报告同步更新 v0.6.0 现实状态中已闭环的核心加固项，移除已下线的 `pi-web/`、`bridge/` 与 `src/process-cleanup.mjs`（现收敛至 `packages/sandbox/process-tree.mjs`）历史描述，并诚实标明当前各平台沙箱与网络隔离的真实边界。

---

## 二、已关闭的核心风险与加固实现

### 1. 共享安全原语收口（`#protocol`）

- **凭据识别与脱敏统一（`packages/protocol/secrets.mjs`）**：收拢高置信度凭据规则（PEM 私钥、含密码 URI、AWS `AKIA`/`ASIA`、`sk-ant-`/`github_pat_`/`xox`/`AIza`、JWT、Bearer 及常见 `key=value`），供 `src/policy.mjs`、`src/advisor.mjs`、`packages/memory/secrets.mjs` 与 `packages/observability/redact.mjs` 统一复用；消除全局 `RegExp` `lastIndex` 状态污染，保留 `old_str` / `oldText` 清理豁免与 `STRUCTURAL_METADATA_KEYS` 非敏感元数据兼容。
- **路径逃逸与特殊文件名拦截（`packages/protocol/path-safety.mjs`）**：统一拦截 NUL 空字节、盘符相对路径（`C:foo`）、NTFS 备用数据流（ADS `:`）、Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1-9`、`LPT1-9` 含扩展名形态如 `CON.txt`）、段尾点/空格绕过，并通过逐段 `lstatSync` + 递归 `readlinkSync`（上限 40 层）捕获指向沙箱/工作区外部的**悬空 symlink 与 Windows junction**，消除原先 `realpath` 遇到未创建末端或断裂链接时回退导致的 fail-open 风险。
- **权限模式与沙箱契约对齐（`packages/protocol/{permission,sandbox-spec}.mjs`）**：以 `ISOLATED_SANDBOX_BACKENDS`（含 `seatbelt`、`windows-restricted-token`，明确排除 `ssh`）作为跨端判定单一事实源，防止在未受内核隔离环境或伪造环境变量下启用 `bypass` 模式。

### 2. 出网过滤代理与 SSRF 防御（`packages/sandbox/network-proxy.mjs`、`src/web-crawler.mjs`）

- **多形态 IPv4 / 128-bit IPv6 / 隧道地址拦截**：规范解析单整数、八进制、十六进制及简写 IPv4，以及完整 8 组 16-bit IPv6（含 `%` Zone ID 拒绝、`::ffff:<ipv4>` 4in6 映射、NAT64 `64:ff9b::/96`、6to4 `2002::/16`、Teredo `2001:0000::/32`、ULA、link-local 与云元数据 `169.254.169.254` / `100.100.100.200` / `fd00:ec2::254`）。
- **代理请求解析与重绑定防护**：`network-proxy.mjs` 修复 `[ipv6]:port` 目标匹配与端口校验，拒绝 `https://` 绝对代理 URI，阻断私网/IP 直连 SSRF 提权（`escalatable: false`），并按单调 `denialId` 隔离并发及单次授权代理实例；`src/web-crawler.mjs` 在每次调用与重定向每一跳强制复检 DNS，禁止缓存短路。

### 3. 5 层沙箱与进程隔离加固（`packages/sandbox/*`、`crates/equaxis-native/src/windows_sandbox.rs`）

- **诚实环境探测（`probe.mjs`）**：`detectCurrentSandbox` 不再轻信可伪造的裸环境变量，Linux 需验证 `/.dockerenv`、`/run/.containerenv`、Kubernetes service account token 或 `/run/systemd/container` 等可信标记，Windows 与 SSH 如实上报隔离级别。
- **Linux / macOS / OCI 容器边界（`os-backends.mjs`、`container-session.mjs`）**：Linux `bwrap` 启用 `--unshare-pid`，排除敏感凭据并用 `/dev/null` 遮蔽 `.env*`/`*.pem`/`*.key`；macOS Seatbelt 规范化路径，并在无代理端口时禁止隐式放开 `127.0.0.1:*` 回退；OCI 容器校验挂载安全、以只读方式映射受保护目标、严格剥离命令行内嵌密钥并通过环境变量与 `spawnEnv` 传递，配合 `--read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory`。
- **Windows 原生内核沙箱（`windows-sandbox.rs` / `windows-sandbox.mjs`）**：使用 Restricted Token（`DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED`）+ 随机 Capability SID + 句柄级非重解析安全更新（阻断 reparse/junction ACL 竞态）+ Low IL + `PrivateDesktop` + Job Object，并递归展开 `.env*`、`.git/`、`*.key` 等 `protectedPaths` 写入显式拒绝 ACE 且在退出时 RAII 恢复；所有子进程通过 `packages/sandbox/process-tree.mjs` 统一执行 PID/信号合法性校验与带超时的进程树清理。
- **Worktree 与 SSH（`worktree.mjs`、`ssh-backend.mjs`）**：拒绝 `-` 开头分支参数注入，支持安全 `.worktreeinclude` 同步（屏蔽 symlink 越界）；SSH 后端强制拦截 `-` 选项注入，标明 `kernelIsolated: false` 且控制套接字目录收紧为 `0700`。

### 4. 命令策略、远程技能与记忆栈护栏（`src/policy.mjs`、`src/shell-allowlist.mjs`、`src/skill-install.mjs`、`packages/memory/*`）

- **命令识别与白名单收紧**：基于引号状态机的重定向目标提取（含无空格、反斜杠转义及 `curl`/`wget`/`tar`/`unzip`/`awk` 等写入场景），阻断 `Invoke-Expression`/`iex`、`Start-Process -Verb RunAs` 与缩写变体 `-EncodedCommand`；`shell-allowlist.mjs` 拦截 `rg --pre`/`--pre-glob` 与变更型 `git branch`/`git tag`，安全只读形态保持 `RISK.LOW`。
- **远程技能供应链（`src/skill-install.mjs`）**：拒绝 `-`/`.` 开头参数与编码穿越，仅允许 `https://raw.githubusercontent.com` 且禁用自动 HTTP 重定向（`redirect: "manual"`），安装产物强校验处于工作区 `skillsDir` 内部并经过审阅门禁。
- **纯文件记忆栈锁与保护（`packages/memory/*`）**：`delete`/`rename` 保护 `.dream*` 及顶级目录，`create`/`remember`/`str_replace`/`insert`/`rename` 统一执行文件数与字节上限；`.dream.lock` 写入随机持有者 token 实现原子抢占与所有权核对释放，防止并发误删活锁。

### 5. Desktop 工作台桥接安全（`desktop/src/main/*`）

- **Bridge 认证与请求隔离（`bridge-server.ts`）**：所有 `/api/*`（除 `/api/health`）与 `/ws` 连接强制通过 `timingSafeEqual` 校验高熵 `authToken`（`X-Equaxis-Token` / `/ws?token=...`），`Host` 头严格限定 loopback，收窄 loopback `Origin` 端口白名单，强制 `POST /api/rpc` `application/json`（415），并对 WebSocket 施加背压阈值保护；Preview 进程剥离敏感凭据与桌面令牌环境变量。
- **工作区边界与会话隔离（`desktop-runtime.ts`、`agent-bridge.ts`、`permission-modes.ts`）**：通过 `assertAuthorizedWorkspace` 强制限定全量工作区 RPC 边界；`sessionsRead` 限制在已授权 Pi 会话根目录 `.jsonl`；审批请求强制 `[approval:<toolCallId>]` 与 `[sandbox-escalation]` 区分，`auto` 模式下拒绝自动批准沙箱逃逸。

---

## 三、诚实信任边界与平台差异声明

> **核心原则：不同隔离后端提供的系统级强制力存在本质差异，Equaxis 按后端真实能力如实上报，不将应用层/环境变量软约束虚标为内核强隔离。**

1. **跨平台网络隔离边界**：
   - **真内核级断网（`network = "none"`）**：仅在 Linux `bwrap --unshare-net`、macOS Seatbelt `(deny network*)` 与 OCI 容器 `--network=none` 下由操作系统内核强制阻断一切外联 TCP/UDP/Socket。
   - **应用/环境变量软约束（`allowlist` / `loopback`）**：依赖注入 `HTTP_PROXY` / `HTTPS_PROXY` 指向本地过滤代理。不尊重代理变量的进程或直连原始 Socket 调用不会受该环境变量限制（除非配合外部容器网络策略/宿主防火墙）。
   - **Windows `os-sandbox` 与 `host`/`worktree`/`ssh`**：Windows 当前原生 `equaxis-native`（Restricted Token + Low IL + NTFS ACL + Job Object）聚焦文件系统与桌面/进程隔离，本身不附带内核网络过滤驱动，因此在网络维度不虚标为内核断网；`host` 与 `worktree` 无文件系统内核隔离；`ssh` 执行依赖远端主机边界。
2. **Shell 词法规则解析边界**：
   - `src/policy.mjs` 与 `src/shell-allowlist.mjs` 采用引号状态机与确定性正则匹配，而非完整 POSIX Bash / PowerShell / CMD AST 解释器；深层动态拼接或运行时解码执行仍需依赖人工审批或高隔离 Tier 兜底。
   - 用户在 Pi TUI 中手动输入的 `!` / `!!` 直通 Shell 不经过 LLM `tool_call` 策略钩子。
3. **DNS Rebinding 微秒级 TOCTOU 边界**：
   - `network-proxy.mjs` 已采用“先解析全量校验后再按 pinned IP 直连”；`src/web-crawler.mjs` 每跳通过 `dns.lookup` 复检，但当前经标准 `fetch` 发起连接（未在 socket dial 阶段强制绑定单次解析 IP），在极端并发窗口下仍存在理论 TOCTOU 余量。
4. **同机恶意并发文件 TOCTOU**：
   - `resolveSafeRealPath` 等路径守卫可有效拦截既有及悬空符号链接/junction 逃逸，但无法替代跨进程恶意篡改目录时的内核目录只读权限或 `O_NOFOLLOW` 原语；对高风险/不可信负载应启用 `os-sandbox` 或 `container` 后端。
