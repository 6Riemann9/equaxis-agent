# Equaxis 沙箱隔离体系

**适用版本**：Equaxis `1.5.0` · Pi 内核 `1.8.0` · 原生底座 `equaxis-native` `1.5.0`

Equaxis 的所有外部命令执行、子进程派生、容器挂载及远程操作均经由微内核包 `#sandbox`（[packages/sandbox/](../packages/sandbox/index.mjs)）统一封装与调度，并与 `#protocol` 契约规范及策略引擎 [POLICY.md](POLICY.md) 深度耦合，形成多 OS、多层级、可显式探测与降级的纵深防御架构。

---

## 1. 五层正交隔离模型（`ISOLATION_TIERS`）

在 [sandbox-spec.mjs](../packages/protocol/sandbox-spec.mjs) 中，Equaxis 定义了 5 个正交隔离层级（`host` / `worktree` / `os-sandbox` / `container` / `ssh`）。[executor.mjs](../packages/sandbox/executor.mjs) 中的 `compileSandboxSpecFromPolicy` 根据当前策略配置、权限模式、工具风险与宿主能力动态编译 `SandboxSpec`，并通过 `executeInSandbox` 与 `buildInvocationForTier` 分派执行：

| 层级（Tier） | 隔离粒度 | 适用场景与核心边界 |
| --- | --- | --- |
| `host` | 路径守卫 + 环境变量净化 | 受限本地读/安全工具；仅依靠策略门禁、保护路径掩码、`buildSanitizedEnv` 与工作区校验，不提供 OS 级内核拦截 |
| `worktree` | Git Worktree 临时副本隔离 | 通过独立工作树隔离代码修改，结合 `.worktreeinclude` 同步受控未跟踪资产，避免污染主工作区；多代理协作时的独立 `worktree` 共享、Diff 审查与合入流程见 [SWARM_AND_TODOS.md](SWARM_AND_TODOS.md) |
| `os-sandbox` | 操作系统内核/系统原生沙箱 | 默认首选本地强隔离层：在 Windows、macOS、Linux 下调用各自原生隔离机制限制文件系统写入、进程能力与网络外联 |
| `container` | 无特权 OCI 容器（Docker / Podman） | 用于高风险依赖构建、跨发行版测试或全隔离执行；通过 [container-session.mjs](../packages/sandbox/container-session.mjs) 的 `ContainerSession` 复用持久容器以消除冷启动开销 |
| `ssh` | 远程主机受控通道 | 通过 [ssh-backend.mjs](../packages/sandbox/ssh-backend.mjs) 校验远程主机配置并执行受控 SSH 命令 |

### 权限模式与隔离层的正交绑定

在 [permission.mjs](../packages/protocol/permission.mjs) 定义的 `ISOLATED_SANDBOX_BACKENDS` 规则下，当会话处于 `auto` 等自动放行模式或工具涉及跨边界高风险动作时，系统要求命令必须运行在具备真实内核/容器隔离的后端之上，防止在无隔离的 `host` 层直接静默放行破坏性命令。

---

## 2. 跨平台 OS 沙箱后端矩阵

[os-backends.mjs](../packages/sandbox/os-backends.mjs) 与 [probe.mjs](../packages/sandbox/probe.mjs) 根据宿主平台探测（`probeSandboxEnvironments`）与 `network` 策略（`none` / `loopback` / `allowlist` / `unrestricted`）编译执行参数，并由 `resolveNetworkIsolationMetadata` 如实上报内核强制级别（`networkEnforcedByKernel` 与 `networkIsolationMode`）：

### 2.1 Linux：Bubblewrap（`bwrap`）+ `0o600` UDS 网桥

Linux 后端通过 `buildLinuxBwrapInvocation` 调用 **Bubblewrap (`bwrap`)** 构建隔离命名空间：

- **文件系统与敏感路径掩码**：将工作区与必要系统目录按只读/可写最小集绑定进入沙箱；所有命中 `protectPaths` 的受保护文件在挂载视图中以 `/dev/null` 进行只读空掩码覆盖，阻断进程在容器视图内读取 `.env`、私钥与审批队列文件。
- **零网络隔离（`network === "none"`）**：启用 `--unshare-net` 彻底摘除网络命名空间，达到内核级断网（`networkIsolationMode: "kernel-none"`，`networkEnforcedByKernel: true`）。
- **内核级域名/回环白名单（`allowlist` / `loopback`）**：当 `probeKernelNetworkAllowlist` 验证通过时，[session.mjs](../packages/sandbox/session.mjs) 在宿主机侧通过 [network-proxy.mjs](../packages/sandbox/network-proxy.mjs) 的 `startUnixSocketProxyBridge` 创建权限严格限定为 **`0o600`** 的 Unix Domain Socket（UDS）过滤代理，将其挂载进启用 `--unshare-net` 的 `bwrap` 命名空间内，并由内部 `LINUX_NETNS_UDS_BRIDGE_SCRIPT` 将沙箱内的 `HTTP_PROXY` / `HTTPS_PROXY` 流量桥接回宿主机代理进行校验。由此在关闭沙箱直连网卡的同时实现了真正的内核态网络收口（`kernel-allowlist` / `kernel-loopback`，`networkEnforcedByKernel: true`）；若宿主机不支持该桥接探针，则显式降级为 `proxy-env` 并向调用方诚实标注 `networkEnforcedByKernel: false`。

### 2.2 macOS：Seatbelt（`/usr/bin/sandbox-exec`）

macOS 后端通过 `buildMacosSeatbeltProfile` 生成动态 SBPL 策略文件并交由 `/usr/bin/sandbox-exec` 强制执行：

- 仅允许读取必需系统框架及当前工作区路径，拒绝工作区之外的任意写操作与受保护敏感路径读取；
- 当 `network === "none"` 时在 SBPL 中禁止 `(network*)` 通信（`kernel-none`）；当使用 `loopback` 或代理白名单时受限于 Seatbelt 本地回环与过滤代理约束。

### 2.3 Windows：AppContainer + Restricted Token + Job Object + 原生探针

Windows 后端由 [windows-sandbox.mjs](../packages/sandbox/windows-sandbox.mjs) 与原生辅助进程 [crates/equaxis-native/src/main.rs](../crates/equaxis-native/src/main.rs) 协同执行：

- **多层隔离组合**：结合 **AppContainer**、**Restricted Token**、**Job Object**（进程树生命周期回收，防孤儿逃逸）以及针对沙箱账户的 **RAII NTFS ACL** 临时授权与退出清理机制（`generateWindowsSandboxUserSetupScript` 提供一次性系统沙箱权限初始化能力）。
- **零网络强隔离（`network === "none"`）**：创建不带网络出站 Capabilities 的零能力 AppContainer 令牌，在内核层面阻断所有 TCP/UDP/DNS 连接（`networkIsolationMode: "kernel-none"`，`networkEnforcedByKernel: true`）。
- **WFP 探针与诚实降级（`allowlist` / `loopback`）**：`equaxis-native` 在运行时执行只读 Windows Filtering Platform（WFP）环境探针（核查 `TokenElevation`、BFE 服务状态与 `FWPM_CONDITION_ALE_PACKAGE_ID` 能力），通过 `normalizeWfpAppContainerEval` 统一规范化状态；当前版本显式保持 `wfp_rules_active = false`，因此 Windows 下的 `allowlist` 与 `loopback` 模式依托环境变量代理过滤运行，并如实上报 `networkEnforcedByKernel: false` 与 `networkIsolationMode: "proxy-env"`，绝不虚报内核级网络放行状态。
- **Shell 与编码适配**：[session.mjs](../packages/sandbox/session.mjs) 内置 `adaptCommandForWindowsPowerShell`、`resolveDefaultPowerShell`、`resolveDefaultBashShell`、`isMsysBashShell` 与 `wrapCommandForWindowsSandboxPowerShell`，自动解决 MSYS/Git Bash 路径语义差异并强制统一 UTF-8 输入/输出编码，避免中文路径与长参数截断。

### 2.4 无特权容器（`container`）与 SSH 远程后端（`ssh`）

- **容器挂载硬核守卫（`assertSafeContainerMounts`）**：[os-backends.mjs](../packages/sandbox/os-backends.mjs) 与 `buildContainerInvocation` 严格校验卷挂载声明，拒绝暴露 Docker/Podman Daemon Socket、宿主机根目录、密钥目录及受保护敏感路径，仅挂载目标工作区；配合 `ContainerSession` 维持低延迟持久交互会话。
- **SSH 选项注入防护（`ssh-backend.mjs`）**：`parseSshConfigContent`、`validateSshTarget` 与 `shellQuotePosix` 在构造 `buildSshInvocation` 前对主机别名、端口、控制参数与远端 Shell 参数执行白名单和引用转义检查，阻断 `-o ProxyCommand=...` 等 SSH 选项注入攻击。

---

## 3. 网络过滤、SSRF 防护与 DNS Pinning

除 `none` 与 `unrestricted` 外，所有通过代理的受控出站请求均交由 [network-proxy.mjs](../packages/sandbox/network-proxy.mjs) 中的 `createNetworkFilterProxy` 统一拦截：

- **SSRF 全族地址拦截**：在请求发起前，解析器拦截回环地址（除显式允许的 `loopback` 外）、链路本地地址（`169.254.0.0/16` 云元数据等）、RFC 1918 私有网段、IPv6 ULA/保留段及 IPv4-mapped IPv6（`::ffff:0:0/96`）绕过变形。
- **DNS Pinning（防 DNS Rebinding）**：`resolveAndValidateTarget` 在连接阶段执行域名解析并将校验通过的 IP 地址直接锁定绑定到实际发起连接的 Socket 上，避免恶意权威域名在校验后与连接前之间切换解析记录指向内网地址。

---

## 4. `Sandbox-first -> Escalate -> Approval -> Single Retry` 执行闭环

Equaxis 采用“默认先入沙箱、遇阻方才提权”的安全哲学：

1. **沙箱首发（Sandbox-first）**：工具命令默认先在当前允许的最强沙箱层（如 `os-sandbox`）中执行。
2. **拒绝归因（Denial Classification）**：若底层返回失败，[executor.mjs](../packages/sandbox/executor.mjs) 的 `classifySandboxDenial` 分析退出码与标准错误流，精确区分究竟是普通的逻辑/编译错误，还是由沙箱权限边界（只读挂载、网络阻断、工作区外写保护）导致的拒绝。
3. **升级请求与审批（Escalate & Approval）**：仅当确认为沙箱限制阻塞了合理任务时，通过 `createEscalationRequest` 生成结构化提权请求（说明缺失的能力与目标路径/域名），交由策略审批流程向用户征求确认；策略中标记为 `blocked` 的危险命令永远不会触发提权通道。
4. **单次重试（Single Retry）**：获得明确审批后，单次在授权放宽的上下文中重新执行该命令（仅限单次，绝不自动永久降级整轮会话），同时完整留存审计日志。

---

## 5. 工作区守卫与原生 helper 安全边界

- **符号链接与路径越狱防护**：Node 侧 [workspace-guard.mjs](../packages/sandbox/workspace-guard.mjs)（`assertPathInside`、`CheckpointStore`、`StaleEditGuard`）与 Rust 侧 [crates/equaxis-native/src/path_guard.rs](../crates/equaxis-native/src/path_guard.rs) 同步执行路径规范化与 `realpath` 穿透校验，阻止通过 `../`、软链接逃逸或大小写混用向工作区外及保护文件写入数据。
- **Shadow Git 回滚隔离**：[shadow-checkpoint.mjs](../packages/sandbox/shadow-checkpoint.mjs) 与原生 `checkpoint_engine.rs` 将快照对象存储在独立于用户 `.git` 的隔离 Shadow 仓库内，支持 `createShadowCheckpoint` / `listShadowCheckpoints` / `diffShadowCheckpoint` / `restoreShadowCheckpoint`，确保回滚实验性改动时不会破坏用户正常的 Git 提交历史与暂存区状态。
- **进程间最小通信面**：`equaxis-native` 与 Node 侧仅通过标准流 NDJSON-RPC 交互，不使用不安全的本地监听端口，不向未授权进程暴露系统控制句柄，且拥有独立的 `sandbox.kill` 快路径保证超时/取消时瞬间清理整个进程树。

---

## 6. 会话内 `/sandbox` 命令与自检

在 CLI / TUI 2.0 中，`.pi/extensions/sandbox.ts` 提供 `/sandbox` 交互式诊断面板，可实时查看并验证：

- 当前激活的默认隔离层级（`host` / `worktree` / `os-sandbox` / `container` / `ssh`）；
- 各平台沙箱可用性探针结果（Linux `bwrap` 与 UDS 内核网桥状态、macOS `sandbox-exec`、Windows AppContainer / WFP 探针详情、容器引擎连通性）；
- 网络策略与真实内核强制状态（`networkIsolationMode` / `networkEnforcedByKernel`）。

如需进一步核查当前环境下的沙箱与策略联动行为，可参考 [POLICY.md](POLICY.md)、[WINDOWS_REGRESSION_MATRIX.md](WINDOWS_REGRESSION_MATRIX.md) 与 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。
