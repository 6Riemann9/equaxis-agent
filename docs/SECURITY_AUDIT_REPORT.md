# Equaxis 全仓安全审计与加固报告

> 审计范围：`src/web-crawler.mjs`、`src/policy.mjs`、`src/shell-allowlist.mjs`、`src/skill-install.mjs`、`src/process-cleanup.mjs` 及跨平台 CI 门禁 `.github/workflows/verify.yml`
>
> 验证测试集：`tests/security-hardening.test.mjs`、`tests/policy*.test.mjs`、`tests/shell-allowlist.test.mjs`、`tests/web-crawler.test.mjs`、`tests/skill-install.test.mjs`、`tests/process-cleanup.test.mjs`

---

## 一、审计综述

本轮对 Equaxis 运行时关键安全模块执行代码级静态审计与边界对抗测试，重点覆盖 SSRF 深度防御、Windows/PowerShell/POSIX 命令注入与路径规范化绕过、远程技能供应链安装、跨平台进程树清理与 CI 双平台门禁。审计共定位并修复了 4 类模块中的多个高/中危边界缺陷，补齐对应单测后所有验证全部通过。

---

## 二、发现的脆弱点、修复方式与测试映射

### 1. `src/web-crawler.mjs`（SSRF 深度防御）

| 编号 | 发现的脆弱点 | 修复措施 | 对应测试 |
|---|---|---|---|
| **SSRF-01** | `isBlockedIpAddress` 仅使用字符串前缀匹配 IPv6（`::ffff:`、`::1`、`fc`/`fd`/`fe8`），无法识别十六进制压缩 IPv4-mapped IPv6（如 `::ffff:7f00:1`）、完整展开写法（`0:0:0:0:0:ffff:7f00:0001`、`0:0:0:0:0:0:0:1`）、Zone ID（`fe80::1%eth0`）及 NAT64/6to4/Teredo 隧道前缀；对八进制/十六进制/单整数/简写 IPv4（`0x7f000001`、`0177.0.0.1`、`2130706433`、`0`、`127.1`）未做规范数值解析。 | 新增 `parseIpv4Bytes`（完整支持十进制/八进制/十六进制与 1–4 段简写）与 `parseIpv6Groups`（完整 128-bit 8 组展开，拒绝含 `%` Zone ID 地址），统一校验环回、内网、链路本地、CGNAT（含阿里云 `100.100.100.200`）、AWS IPv6 `fd00:ec2::254`、NAT64、IPv4-mapped/compatible/translated、6to4 与 Teredo 地址；保留对公网 IPv4-mapped IPv6 的合法通行。 | `tests/security-hardening.test.mjs`（`isBlockedIpAddress` / `assertUrlAllowed`） |
| **SSRF-02** | `assertUrlAllowed` 维护 `checkedHosts` Map 并对已校验过的域名直接返回，在 HTTP 重定向链或跨页抓取中若攻击者触发 DNS 重绑定（首跳公网 IP、次跳切为 `127.0.0.1` / `169.254.169.254`），缓存会直接跳过 `resolveHost` 校验。 | 移除 `checkedHosts` 短路缓存；`assertUrlAllowed` 在每次调用（含 `fetchPage` 重定向循环的每一跳及非标准 `fetchImpl` 返回的变更 `response.url`）均强制重新解析 DNS 并校验全部返回地址；若 DNS 返回空列表则 fail-closed 报错。 | `tests/security-hardening.test.mjs`（`prevent DNS rebinding across hops without cache bypass`） |
| **SSRF-03** | `isBlockedHostname` 仅去除单个尾随点（`.replace(/\.$/, "")`），`metadata.google.internal..` 等多点后缀可绕过，且未显式覆盖 `metadata.goog`、`metadata`、`localhost.localdomain` 等主机名。 | 改为去除任意尾随点（`.replace(/\.+$/, "")`），拦截含 `%`/空白字符的主机名，并在 `BLOCKED_METADATA_HOSTS` 补充 `metadata.goog`、`metadata`、`metadata.tencentyun.com`、`instance-data`、`localhost.localdomain`、`ip6-localhost`、`ip6-loopback` 与 `.localdomain` 后缀。 | `tests/security-hardening.test.mjs` |

### 2. `src/policy.mjs` & `src/shell-allowlist.mjs`（命令注入与路径保护加固）

| 编号 | 发现的脆弱点 | 修复措施 | 对应测试 |
|---|---|---|---|
| **CMD-01** | `redirectFileTargets` 正则要求 `>` 前存在空白或分隔符，导致无空格重定向（`echo secret>.env`）与引号包裹嵌套命令（`cmd /c "echo secret > .env"` 捕获出 `.env"`）绕过 `protectedShellWriteTarget`；`$()` / 反引号命令替换内的写入（`echo "$(echo pwn > .env)"`）及变量间接赋值（`set TARGET=.env & echo x > %TARGET%`）同样未阻断。 | 重写基于引号状态机的 `redirectFileTargets`（精确识别无空格重定向与 `*>`/`2>`/`&>`，同时避免误报 `grep "a>.env"` 等引号内字面文本）；扩充 `WRITE_COMMAND_RE`、`INLINE_INTERPRETER_RE`（纳入 `powershell`/`pwsh`/`cmd /c`/`bash -c`/`sh -c`/`Invoke-Expression`/`iex`/`Start-Process`）、`COMMAND_SUBSTITUTION_RE`（`$(`、反引号）与 `VAR_INDIRECTION_RE`。 | `tests/security-hardening.test.mjs`、`tests/policy-shell-write.test.mjs` |
| **CMD-02** | `HIGH_RISK_BASH` 未拦截 `Invoke-Expression` / `iex`、`Start-Process ... -Verb RunAs`、`iwr`/`irm` 管道脚本执行，且 PowerShell `-EncodedCommand` 规则使用 `[^\r\n]*` 可被多行或 `/` 前缀（`/enc`）绕过。 | 强化 `HIGH_RISK_BASH`：支持多行与 `-/e`..`-/encodedcommand` 缩写变体（同时避免误报 `-ExecutionPolicy`）、覆盖 `Invoke-Expression` 与上下文感知 `iex`（避免误报 `cat iex.txt`/`grep iex`）、覆盖 `iwr`/`irm` 远端脚本管道与 `Start-Process -Verb RunAs`。 | `tests/security-hardening.test.mjs`、`tests/policy.test.mjs` |
| **CMD-03** | `shell-allowlist.mjs` 的 `CHAIN_OR_REDIRECT_RE` 遗漏单独 `&`（`ls & whoami`、`dir & del`）、`&>` / `1>` / `2>` 非空文件重定向、`\r` 注入、`find -fprintf/-fprint0/-fls`、`sort -ofile` 与 `git diff --output=...`。 | 升级为 `hasUnsafeShellSyntax`：原文检查 `\r`/`\n`/`\0`/反引号/`$(`/`<(`/ `>(`，引号外扫描 `&&`/`||`/`;`/`|`/`&`/`&>`/非 `2>/dev/null` 非 `2>&1` 重定向（未闭合引号直接拒绝），同时保留无害 `ls -la`、`echo "a&b"`、`ls 2>/dev/null` 为 `RISK.LOW`。 | `tests/security-hardening.test.mjs`、`tests/shell-allowlist.test.mjs` |
| **PATH-01** | `matchesProtectedPath` 仅剥离单个前导 `./`，无法折叠 `././`、`..` 遍历（如 `src/../.pi/sub/../runtime/trace.jsonl`）、Windows 盘符相对路径（`C:.env`）、NTFS 备用数据流（`.env::$DATA`）及 Windows 尾部点/空格（`.env.`、`.env `）；`isOutsideWorkspace`/`isWithinConfiguredRoot` 未阻断 `D:escape.txt` 等无斜杠盘符相对路径与空字节。 | 新增 `canonicalizeSegmentsForPolicy` 对段级盘符前缀、ADS `:stream`、尾部空格/点及 `.`/`..` 执行规范化折叠；`isOutsideWorkspace`、`isWithinConfiguredRoot` 与 `validateToolInput` 明确阻断 `\0` 空字节与无斜杠盘符相对路径。 | `tests/security-hardening.test.mjs`、`tests/policy.test.mjs` |

### 3. `src/skill-install.mjs`（远程技能供应链安全）

| 编号 | 发现的脆弱点 | 修复措施 | 对应测试 |
|---|---|---|---|
| **SUP-01** | `parseGitHubSkillRef` 与 `skillRawUrl` 允许 `-` 开头的 `owner`/`repo`/`branch`（参数注入风险）、允许 `http://github.com`、未检查 URL 形态下的 `..`/反斜杠/`?`/`#`/`%2e%2e` 编码穿越及控制字符，且 `skillRawUrl` 对非法 `branch` 采取静默剔除而非拒绝。 | 引入 `validateIdentifier` 与 `normalizeSafeSkillPath`：拒绝 `-` 或 `.` 开头标识符、拒绝控制字符/`\`/`?`/`#`/`%` 与 `..` 段，GitHub Web URL 强制 `https://github.com/` 并验证路径中的分支名。 | `tests/security-hardening.test.mjs`、`tests/skill-install.test.mjs` |
| **SUP-02** | `fetchSkillMarkdown` 使用 `redirect: "follow"` 且未强制 `https://raw.githubusercontent.com` 来源；`installSkillFromGithub` 在遇到重定向/安全异常时仍会回退重试 `master` 分支。 | `fetchSkillMarkdown` 强制 `assertAllowedSkillSourceUrl`（默认仅允许 `https://raw.githubusercontent.com`），改为 `redirect: "manual"` 并拒绝 `301/302/303/307/308` 或 `response.redirected` / 异源 `response.url`；`installSkillFromGithub` 仅在明确 HTTP `404` 时才回退 `master`。 | `tests/security-hardening.test.mjs`、`tests/skill-install.test.mjs` |
| **SUP-03** | `safeSkillName` 未充分消解连续 `..` 与前导点；`installSkillFromGithub` 缺少对 `skillsDir` 及目标技能目录（含 symlink realpath）严格限制在 `projectRoot` / `skillsDir` 内的双重断言。 | 强化 `safeSkillName`（消除 `..` 与前导 `.`/`-`），增加 `assertPathStrictlyInside`（含 `fs.realpathSync.native` 检查）确保 `skillsDir` 不越界出 `projectRoot` 且产物目录严格位于 `skillsDir` 内。 | `tests/security-hardening.test.mjs`、`tests/skill-install.test.mjs` |

### 4. `src/process-cleanup.mjs`（跨平台进程树清理）

| 编号 | 发现的脆弱点 | 修复措施 | 对应测试 |
|---|---|---|---|
| **PROC-01** | 未拦截 PID `1`（POSIX `process.kill(-1)` 会向用户全部进程发送信号）与自身 `process.pid`、超大整数 PID；未校验 `signal` 合法性。 | 新增 `isValidTargetPid`（`> 1 && !== process.pid && <= 2147483647`）与 `isValidSignal`（基于 `os.constants.signals`）。 | `tests/security-hardening.test.mjs`、`tests/process-cleanup.test.mjs` |
| **PROC-02** | Windows `taskkill /T /F` 调用无超时与同步异常兜底；`sweepRegisteredChildren` 串行等待且无超时隔离；`spawnTracked` 未校验空命令/空字节且未在 `error` 事件清理注册表。 | 为 `defaultKill`（Windows `taskkill`）与 `sweepRegisteredChildren` 增加 `5000ms` 默认可配置超时与异常兜底（`.unref()` 防阻塞事件循环）；`spawnTracked` 校验命令并在 `exit`/`error` 均自动注销；提供可注入 `platform`/`execFileImpl`/`processKillImpl` 以支持跨平台单测覆盖。 | `tests/security-hardening.test.mjs`、`tests/process-cleanup.test.mjs` |

---

## 三、CI 门禁升级（`.github/workflows/verify.yml`）

在保留 `ubuntu-latest` + `windows-latest` 双平台矩阵基础上新增以下硬门禁：

1. **可执行权限位保护**：检出后立即校验 `git ls-files --stage scripts/equaxis.mjs` 必须为 `100755`，防止 Windows 平台提交误改写 POSIX 可执行位。
2. **`pi-web` 完整校验**：新增 `npm --prefix pi-web ci`、显式指定项目的 `node ./pi-web/node_modules/typescript/bin/tsc -p pi-web/tsconfig.json --noEmit`（规避根目录 `tsconfig` 误匹配与 Windows `.cmd` `EINVAL`），以及 `npm --prefix pi-web test`。

---

## 四、剩余信任边界声明

> **核心原则重申：Equaxis 是运行在 Pi 之上的应用层工程 harness，而非操作系统级硬沙箱。**

以下边界超出纯 Node/JS 应用层防护能力，部署到非受信任环境时必须结合 OS 级隔离手段：

1. **Shell 词法/规则解析边界**：`src/policy.mjs` 与 `src/shell-allowlist.mjs` 使用引号状态机与确定性模式匹配，而非完整的 POSIX Bash / PowerShell / CMD AST 解释器；经过深层变量拼接、运行时编码解码、外部脚本文件间接执行或二进制程序内部调用的操作仍可能绕过静态字符串规则，高风险与未知命令应始终保持人工审批或容器隔离。
2. **网络解析与 Fetch TOCTOU 边界**：`src/web-crawler.mjs` 在应用层对每次请求的域名执行 `dns.lookup` 复检，但当前直接调用 `fetch`（未向底层 socket 注入 pinned IP dispatcher）；在极端高并发或微秒级窗口内，内核/DNS 层仍存在极小概率的 TOCTOU 重绑定可能。
3. **进程权限与用户直通 Shell**：一旦 `bash` 工具调用通过策略或人工审批放行，除非运行在 Companion 的 `bwrap` / `container` / `microvm` 后端中，否则子进程默认继承主进程 OS 权限；用户在 Pi TUI 中主动输入的 `!` / `!!` 命令直接由 Pi 执行，不经过 LLM `tool_call` 策略门禁。
4. **文件系统并发 TOCTOU**：`isOutsideWorkspace`、`isWithinConfiguredRoot` 与 `installSkillFromGithub` 在检查阶段调用 `fs.realpathSync.native` 校验符号链接边界，但若同机并发恶意进程在“校验通过后、写入前”替换目录为符号链接，仍需由操作系统目录权限或只读挂载控制。
