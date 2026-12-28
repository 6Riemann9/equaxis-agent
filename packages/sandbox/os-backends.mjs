import fs from "node:fs";
import path from "node:path";
import { SENSITIVE_KEY_RE } from "#protocol/secrets";
import { buildProxyEnv } from "./network-proxy.mjs";

const DEFAULT_SAFE_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "COMSPEC",
  "ComSpec",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "TERM",
  "COLORTERM",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV"
]);

/**
 * 统一工具/扩展子进程环境变量映射表：
 * 剥离上游内部 `PI_*` 变量，并将非敏感运行上下文映射为对应的 `EQUAXIS_*` 元数据。
 */
export const INTERNAL_PI_TOOL_ENV_MAP = Object.freeze([
  Object.freeze(["PI_CODING_AGENT", null]),
  Object.freeze(["PI_CODING_AGENT_DIR", "EQUAXIS_AGENT_DIR"]),
  Object.freeze(["PI_CODING_AGENT_SESSION_DIR", null]),
  Object.freeze(["PI_SESSION_FILE", "EQUAXIS_SESSION_FILE"]),
  Object.freeze(["PI_SESSION_ID", "EQUAXIS_SESSION_ID"]),
  Object.freeze(["PI_PROVIDER", "EQUAXIS_PROVIDER"]),
  Object.freeze(["PI_MODEL", "EQUAXIS_MODEL"]),
  Object.freeze(["PI_REASONING_LEVEL", "EQUAXIS_REASONING_LEVEL"])
]);

/**
 * 允许在工具沙箱（`scrub: true`）中透传的非高敏 Equaxis 上下文元数据键。
 */
export const SAFE_EQUAXIS_TOOL_CONTEXT_KEYS = Object.freeze([
  "EQUAXIS_AGENT_DIR",
  "EQUAXIS_SESSION_FILE",
  "EQUAXIS_SESSION_ID",
  "EQUAXIS_PROVIDER",
  "EQUAXIS_MODEL",
  "EQUAXIS_REASONING_LEVEL"
]);

const SECRET_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|equaxis_vault_key_|aws_|anthropic|openai|deepseek|gemini)/i;

function isInternalPiEnvKey(key) {
  return typeof key === "string" && key.toUpperCase().startsWith("PI_");
}

function isToolSecretEnvKey(key) {
  return typeof key === "string" && (SECRET_KEY_RE.test(key) || SENSITIVE_KEY_RE.test(key));
}

function findEnvKeyCaseInsensitive(envObj, upperTargetKey) {
  for (const key of Object.keys(envObj)) {
    if (key.toUpperCase() === upperTargetKey) return key;
  }
  return null;
}

/**
 * 统一清洗工具/适配器/Native PTY 等子进程环境变量（绝不修改入参或 `process.env`）：
 * 1. 按大小写无关方式将 `INTERNAL_PI_TOOL_ENV_MAP` 中的运行态元数据映射为 `EQUAXIS_*`（不覆盖显式非空值）；
 * 2. 清除全部 `PI_*`（含未知与混合大小写键），防止上游 Pi 运行时上下文泄露进工具子进程；
 * 3. 可选 `scrubSecrets: true` 剥离宿主机高敏凭据（如托管 Chromium 启动路径）。
 *
 * @param {Record<string, string | undefined>} [rawEnv]
 * @param {{ preservePiEnv?: boolean; scrubSecrets?: boolean }} [options]
 * @returns {Record<string, string>}
 */
export function sanitizeToolSubprocessEnv(rawEnv = process.env, options = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(rawEnv ?? {})) {
    if (value === undefined) continue;
    out[key] = String(value);
  }

  if (options?.preservePiEnv !== true) {
    for (const [legacyKey, equaxisKey] of INTERNAL_PI_TOOL_ENV_MAP) {
      const matchedKey = findEnvKeyCaseInsensitive(out, legacyKey);
      const val = matchedKey ? out[matchedKey] : undefined;
      if (equaxisKey && typeof val === "string" && val.trim()) {
        const existingTargetKey = findEnvKeyCaseInsensitive(out, equaxisKey);
        const existingVal = existingTargetKey ? out[existingTargetKey] : undefined;
        if (typeof existingVal !== "string" || !existingVal.trim()) {
          out[existingTargetKey ?? equaxisKey] = val;
        }
      }
    }
    for (const key of Object.keys(out)) {
      if (isInternalPiEnvKey(key)) {
        delete out[key];
      }
    }
  }

  if (options?.scrubSecrets === true) {
    for (const key of Object.keys(out)) {
      if (isToolSecretEnvKey(key)) {
        delete out[key];
      }
    }
  }

  return out;
}

const WINDOWS_DRIVE_POSIX_RE = /^[A-Za-z]:\//;
const CONTAINER_WORKSPACE_ROOT = "/workspace";

function stripTrailingPosixSlash(p) {
  if (!p || p === "/" || /^[A-Za-z]:\/$/.test(p)) return p;
  return p.replace(/\/+$/, "");
}

function resolvePosix(target) {
  const normalized = String(target).replaceAll("\\", "/");
  if (normalized.startsWith("//")) return stripTrailingPosixSlash(normalized);
  if (normalized.startsWith("/")) return path.posix.resolve(normalized);
  if (WINDOWS_DRIVE_POSIX_RE.test(normalized)) return stripTrailingPosixSlash(path.posix.normalize(normalized));
  if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}/`;
  return stripTrailingPosixSlash(path.resolve(target).replaceAll("\\", "/"));
}

/**
 * 构造宿主机路径 -> 容器内 POSIX 挂载目标路径的映射器。
 * 在 Windows 宿主机（或含盘符 `C:/...` 路径）下，将 `projectRoot` 映射为 `/workspace`、
 * 子路径映射为 `/workspace/<rel>`、工作区外盘符路径映射为 `/mnt/<drive>/...`，避免生成非法 `-v C:/...:C:/...`。
 */
export function createContainerPathMapper(spec, options = {}) {
  const platform = options.platform ?? process.platform;
  const hostRoot = resolvePosix(spec?.projectRoot || spec?.cwd || ".");
  const isWinRoot = WINDOWS_DRIVE_POSIX_RE.test(hostRoot) || hostRoot.startsWith("//");
  const rootContainer = isWinRoot ? CONTAINER_WORKSPACE_ROOT : hostRoot;
  const hostRootLower = hostRoot.toLowerCase();
  const hostRootPrefixLower = hostRootLower.endsWith("/") ? hostRootLower : `${hostRootLower}/`;

  const toContainerPath = (rawTarget) => {
    const hostNorm = resolvePosix(rawTarget);
    const isWinTarget = WINDOWS_DRIVE_POSIX_RE.test(hostNorm) || hostNorm.startsWith("//");
    if (isWinRoot && isWinTarget) {
      const lower = hostNorm.toLowerCase();
      if (lower === hostRootLower) {
        return rootContainer;
      }
      if (lower.startsWith(hostRootPrefixLower)) {
        const rel = hostNorm.slice(hostRootPrefixLower.length);
        return rel ? path.posix.join(rootContainer, rel) : rootContainer;
      }
    }
    if (WINDOWS_DRIVE_POSIX_RE.test(hostNorm)) {
      const drive = hostNorm[0].toLowerCase();
      const rest = hostNorm.slice(3);
      return rest ? path.posix.join("/mnt", drive, rest) : `/mnt/${drive}`;
    }
    if (hostNorm.startsWith("//")) {
      const rest = hostNorm.replace(/^\/+/, "");
      return rest ? path.posix.join("/mnt/unc", rest) : "/mnt/unc";
    }
    if (platform === "win32" && !hostNorm.startsWith("/")) {
      return path.posix.join(CONTAINER_WORKSPACE_ROOT, hostNorm);
    }
    return hostNorm;
  };

  return {
    hostRoot,
    rootContainer,
    resolveHostPath: resolvePosix,
    toContainerPath
  };
}

function joinPosix(...parts) {
  return path.posix.join(...parts.map((part) => String(part).replaceAll("\\", "/")));
}

function matchPatternSegment(name, patternLower) {
  const lower = name.toLowerCase();
  if (patternLower.startsWith("*.")) {
    return lower.endsWith(patternLower.slice(1));
  }
  if (patternLower === ".env") {
    return lower === ".env" || lower.startsWith(".env.");
  }
  return lower === patternLower;
}

function collectMatchingProtectedTargets(baseDir, parsedPatterns, targets, maxDepth = 8) {
  const visit = (dirPath, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      const relSlash = path.relative(baseDir, fullPath).replaceAll("\\", "/").toLowerCase();
      let matched = false;
      for (const pat of parsedPatterns) {
        if (pat.includes("/")) {
          if (relSlash === pat || relSlash.endsWith(`/${pat}`)) matched = true;
        } else if (matchPatternSegment(entry.name, pat)) {
          matched = true;
        }
      }
      if (matched) {
        targets.add(resolvePosix(fullPath));
        if (entry.isDirectory() && entry.name.toLowerCase() === ".git") continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === ".git" || entry.name.toLowerCase() === "node_modules") {
          continue;
        }
        visit(fullPath, depth + 1);
      }
    }
  };
  visit(baseDir, 0);
}

/**
 * 解析受保护路径列表（包含字面路径与通配符 `*.pem` / `*.key` / `.env.*` 递归展开）。
 */
export function resolveProtectedTargets(spec, { includeGlobs = true, maxDepth = 8 } = {}) {
  const patterns = Array.isArray(spec?.protectedPaths) ? spec.protectedPaths : [];
  if (patterns.length === 0) return [];
  const bases = [];
  for (const r of [spec.projectRoot, spec.cwd, ...(spec.writablePaths ?? [])]) {
    if (r && !bases.includes(r)) bases.push(r);
  }
  const targets = new Set();
  const relPatterns = [];

  for (const raw of patterns) {
    const clean = String(raw ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
    if (!clean) continue;
    if (path.posix.isAbsolute(clean) || /^[A-Za-z]:\//.test(clean)) {
      if (!clean.includes("*")) targets.add(resolvePosix(clean));
      continue;
    }
    relPatterns.push(clean.toLowerCase());
    if (!clean.includes("*")) {
      for (const base of bases) {
        targets.add(resolvePosix(path.posix.join(String(base).replaceAll("\\", "/"), clean)));
      }
    }
  }

  if (includeGlobs && relPatterns.length > 0) {
    for (const base of bases) {
      try {
        if (fs.existsSync(base) && fs.lstatSync(base).isDirectory()) {
          collectMatchingProtectedTargets(base, relPatterns, targets, maxDepth);
        }
      } catch {
        // catch-ok: 跳过不存在、不可访问或测试虚拟的受保护根目录
      }
    }
  }

  return [...targets];
}

const DANGEROUS_CONTAINER_MOUNTS = new Set([
  "/",
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/var/run/docker.sock",
  "/run/docker.sock",
  "//./pipe/docker_engine"
]);

const LINUX_NETNS_UDS_BRIDGE_SCRIPT = [
  'const net=require("node:net"),{spawn}=require("node:child_process");',
  "const [sock,cmd,...args]=process.argv.slice(1);",
  "if(!sock||!cmd){process.exit(2);}",
  "const socks=new Set();",
  "const srv=net.createServer((c)=>{",
  "  socks.add(c);c.once('close',()=>socks.delete(c));",
  "  const u=net.connect(sock);socks.add(u);u.once('close',()=>socks.delete(u));",
  "  const drop=()=>{if(!u.destroyed)u.destroy();if(!c.destroyed)c.destroy();};",
  "  c.once('error',drop);u.once('error',drop);",
  "  u.once('connect',()=>{if(c.destroyed){u.destroy();return;}c.pipe(u);u.pipe(c);});",
  "});",
  "srv.once('error',(e)=>{process.stderr.write((e&&e.message||String(e))+'\\n');process.exit(126);});",
  "srv.listen(0,'127.0.0.1',()=>{",
  "  const port=srv.address().port,url='http://127.0.0.1:'+port;",
  "  const noProxy=process.env.EQUAXIS_SANDBOX_ALLOW_LOOPBACK==='1'?'localhost,127.0.0.1,::1':'';const env={...process.env,HTTP_PROXY:url,HTTPS_PROXY:url,ALL_PROXY:url,http_proxy:url,https_proxy:url,all_proxy:url,NO_PROXY:noProxy,no_proxy:noProxy,EQUAXIS_SANDBOX_PROXY:'1'};",
  "  if(cmd!==process.execPath)delete env.ELECTRON_RUN_AS_NODE;",
  "  const ch=spawn(cmd,args,{stdio:'inherit',env});",
  "  const fwd=(s)=>{try{if(ch.pid)ch.kill(s);}catch{}};",
  "  process.on('SIGTERM',()=>fwd('SIGTERM'));process.on('SIGINT',()=>fwd('SIGINT'));",
  "  const done=(code)=>{for(const s of socks){try{s.destroy();}catch{}}try{srv.close();}catch{}process.exit(code);};",
  "  ch.once('error',(e)=>{process.stderr.write((e&&e.message||String(e))+'\\n');done(127);});",
  "  ch.once('close',(code,sig)=>{if(typeof code==='number')done(code);else done(sig==='SIGTERM'?143:sig==='SIGINT'?130:1);});",
  "});"
].join("");

/**
 * 计算沙箱隔离后端的网络约束诚实元数据，明确区分内核级断网、内核级白名单/回环桥接、环境变量软代理和无限制出网。
 * @param {{
 *   spec: any;
 *   backend?: string;
 *   proxyPort?: number | null;
 *   fallbackUsed?: boolean;
 *   windowsNetworkIsolated?: boolean;
 *   kernelProxyBridge?: { hostSocketPath?: string; socketPath?: string; guestSocketPath?: string } | boolean | null;
 *   kernelNetworkEnforced?: boolean;
 *   wfpEvaluation?: { supported?: boolean; requiresElevation?: boolean; wfpRulesActive?: boolean; reason?: string } | null;
 *   networkIsolationReason?: string;
 *   reason?: string;
 *   includeReason?: boolean;
 * }} input
 * @returns {{ networkEnforcedByKernel: boolean; networkIsolationMode: "kernel-none" | "kernel-allowlist" | "kernel-loopback" | "kernel-wfp" | "proxy-env" | "unrestricted"; networkIsolationReason?: string }}
 */
export function resolveNetworkIsolationMetadata({
  spec,
  backend = "host",
  proxyPort = null,
  fallbackUsed = false,
  windowsNetworkIsolated = false,
  kernelProxyBridge = null,
  kernelNetworkEnforced = undefined,
  wfpEvaluation = null,
  networkIsolationReason = undefined,
  reason = undefined,
  includeReason = false
}) {
  const portNum = proxyPort === null || proxyPort === undefined ? NaN : Number(proxyPort);
  const validProxyPort = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535;
  const isWindowsBackend =
    backend === "windows-appcontainer" ||
    backend === "windows-restricted" ||
    backend === "windows-restricted-token";
  const isWindowsAppContainer =
    backend === "windows-appcontainer" ||
    ((backend === "windows-restricted" || backend === "windows-restricted-token") &&
      Boolean(windowsNetworkIsolated));
  const kernelCapableNone =
    !fallbackUsed &&
    (backend === "bwrap" || backend === "seatbelt" || backend === "container" || isWindowsAppContainer);

  const bridgeHostPath =
    kernelProxyBridge && typeof kernelProxyBridge === "object"
      ? String(kernelProxyBridge.hostSocketPath ?? kernelProxyBridge.socketPath ?? "").trim()
      : "";
  const hasBwrapKernelAllowlistBridge =
    !fallbackUsed &&
    backend === "bwrap" &&
    Boolean(bridgeHostPath) &&
    kernelNetworkEnforced !== false;

  const netPolicy = spec?.network;
  let networkEnforcedByKernel = false;
  /** @type {"kernel-none" | "kernel-allowlist" | "kernel-loopback" | "kernel-wfp" | "proxy-env" | "unrestricted"} */
  let networkIsolationMode = "unrestricted";
  let computedReason = "";

  if (netPolicy === "none") {
    if (kernelCapableNone) {
      networkEnforcedByKernel = true;
      networkIsolationMode = "kernel-none";
      computedReason =
        backend === "bwrap"
          ? "Linux bwrap --unshare-net enforces zero-network isolation"
          : isWindowsAppContainer
            ? "Windows zero-capability AppContainer enforces kernel-none network isolation"
            : `Kernel network=none isolation active via ${backend}`;
    } else {
      networkEnforcedByKernel = false;
      networkIsolationMode = "unrestricted";
      computedReason = fallbackUsed
        ? "Fallback to host disabled kernel network isolation"
        : isWindowsBackend
          ? "Windows Restricted Token does not isolate network (AppContainer required for kernel-none)"
          : `Backend "${backend}" does not enforce kernel network=none isolation`;
    }
  } else if (netPolicy === "allowlist" || netPolicy === "loopback") {
    if (hasBwrapKernelAllowlistBridge) {
      networkEnforcedByKernel = true;
      networkIsolationMode = netPolicy === "loopback" ? "kernel-loopback" : "kernel-allowlist";
      computedReason = `Linux bwrap --unshare-net with 0o600 UDS filtering proxy bridge enforces ${networkIsolationMode}`;
    } else if (
      !fallbackUsed &&
      isWindowsBackend &&
      wfpEvaluation?.wfpRulesActive === true &&
      !wfpEvaluation?.requiresElevation
    ) {
      networkEnforcedByKernel = true;
      networkIsolationMode = "kernel-wfp";
      computedReason = String(
        wfpEvaluation?.reason || "Windows WFP AppContainer SID kernel allowlist service active and elevated"
      );
    } else if (backend !== "ssh" && validProxyPort) {
      networkEnforcedByKernel = false;
      networkIsolationMode = "proxy-env";
      computedReason = fallbackUsed
        ? "Fallback to host uses soft HTTP_PROXY/HTTPS_PROXY environment variables only"
        : isWindowsBackend
          ? String(
              wfpEvaluation?.reason ||
                "Windows WFP AppContainer SID filtering inactive; falling back to soft proxy-env"
            )
          : backend === "bwrap"
            ? "Linux bwrap running without --unshare-net UDS bridge; using soft proxy-env"
            : `Backend "${backend}" enforces ${netPolicy} via soft HTTP_PROXY/HTTPS_PROXY environment variables`;
    } else {
      networkEnforcedByKernel = false;
      networkIsolationMode = "unrestricted";
      computedReason =
        backend === "ssh"
          ? "SSH backend does not enforce host network allowlist/loopback policy"
          : "No filtering proxy configured; outbound sockets unrestricted";
    }
  } else {
    networkEnforcedByKernel = false;
    networkIsolationMode = "unrestricted";
    computedReason = "Sandbox network policy is full (unrestricted)";
  }

  const explicitReason =
    typeof (networkIsolationReason ?? reason) === "string"
      ? String(networkIsolationReason ?? reason).trim()
      : "";
  const shouldIncludeReason = Boolean(
    explicitReason ||
      includeReason ||
      (kernelProxyBridge !== null && kernelProxyBridge !== undefined) ||
      kernelNetworkEnforced !== undefined ||
      (wfpEvaluation !== null && wfpEvaluation !== undefined) ||
      networkIsolationMode === "kernel-allowlist" ||
      networkIsolationMode === "kernel-loopback" ||
      networkIsolationMode === "kernel-wfp"
  );

  return {
    networkEnforcedByKernel,
    networkIsolationMode,
    ...(shouldIncludeReason ? { networkIsolationReason: explicitReason || computedReason } : {})
  };
}

/**
 * 校验容器挂载路径，禁止把宿主机根目录或 Docker Daemon Socket 暴露给受限容器。
 */
export function assertSafeContainerMounts(spec) {
  const checkPath = (raw, label) => {
    const norm = resolvePosix(raw).replace(/\/+$/, "") || "/";
    if (DANGEROUS_CONTAINER_MOUNTS.has(norm.toLowerCase()) || /^[a-z]:$/i.test(norm)) {
      throw new Error(`Unsafe container ${label} mount rejected: ${raw}`);
    }
  };
  if (spec?.projectRoot) checkPath(spec.projectRoot, "projectRoot");
  if (spec?.cwd) checkPath(spec.cwd, "cwd");
  for (const rw of spec?.writablePaths ?? []) {
    checkPath(rw, "writable");
  }
}

/**
 * 构造隔离净化后的环境变量集合，防止密钥泄露到不受信任子进程。
 */
export function buildSanitizedEnv(baseEnv = process.env, envPolicy = {}, isolatedTempDir = null) {
  const scrub = envPolicy?.scrub !== false;
  const allowlist = new Set(Array.isArray(envPolicy?.allowlist) ? envPolicy.allowlist : []);
  /** @type {Record<string, string>} */
  const out = {};

  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    if (!scrub) {
      out[key] = String(value);
      continue;
    }
    if (allowlist.has(key)) {
      out[key] = String(value);
      continue;
    }
    if (DEFAULT_SAFE_ENV_KEYS.has(key) && !SECRET_KEY_RE.test(key)) {
      out[key] = String(value);
    }
  }

  if (envPolicy?.extra && typeof envPolicy.extra === "object") {
    for (const [key, value] of Object.entries(envPolicy.extra)) {
      if (value === undefined) continue;
      if (!envPolicy.allowSecretExtra && SECRET_KEY_RE.test(key)) {
        continue;
      }
      out[key] = String(value);
    }
  }

  if (envPolicy?.stripPiEnv === true) {
    for (const key of Object.keys(out)) {
      if (isInternalPiEnvKey(key)) {
        delete out[key];
      }
    }
  }

  if (isolatedTempDir) {
    out.TMPDIR = isolatedTempDir;
    out.TEMP = isolatedTempDir;
    out.TMP = isolatedTempDir;
  }

  return out;
}

/**
 * 为工具/沙箱/Hooks 等非 Agent 运行时子进程构造统一环境变量：
 * 先执行 `PI_* -> EQUAXIS_*` 映射并剥离全部 `PI_*`，再按 `envPolicy` 裁剪与防泄漏，
 * 同时保留非高敏 `EQUAXIS_*` 上下文元数据以确保 `sandbox.enabled` 开关一致。
 *
 * @param {Record<string, string | undefined>} [baseEnv]
 * @param {{ scrub?: boolean; allowlist?: string[]; extra?: Record<string, string | undefined>; allowSecretExtra?: boolean; stripPiEnv?: boolean; scrubContext?: boolean }} [envPolicy]
 * @param {string | null} [isolatedTempDir]
 * @returns {Record<string, string>}
 */
export function buildToolSubprocessEnv(baseEnv = process.env, envPolicy = {}, isolatedTempDir = null) {
  const stripPiEnv = envPolicy?.stripPiEnv !== false;
  const sanitizedBase = sanitizeToolSubprocessEnv(baseEnv, {
    preservePiEnv: !stripPiEnv
  });
  const sanitizedExtra =
    envPolicy?.extra && typeof envPolicy.extra === "object"
      ? sanitizeToolSubprocessEnv(envPolicy.extra, { preservePiEnv: !stripPiEnv })
      : envPolicy?.extra;
  const baseAllowlist = Array.isArray(envPolicy?.allowlist) ? envPolicy.allowlist : [];
  const allowlist =
    envPolicy?.scrubContext === true
      ? baseAllowlist
      : [...new Set([...baseAllowlist, ...SAFE_EQUAXIS_TOOL_CONTEXT_KEYS])];

  return buildSanitizedEnv(
    sanitizedBase,
    {
      ...envPolicy,
      allowlist,
      ...(sanitizedExtra !== undefined ? { extra: sanitizedExtra } : {}),
      stripPiEnv
    },
    isolatedTempDir
  );
}

function appendNonSystemBinaryMounts(bwrapArgs, binPath) {
  if (!binPath || !binPath.startsWith("/") || /^\/(?:usr|bin|sbin|lib|lib64)(?:\/|$)/.test(binPath)) {
    return;
  }
  bwrapArgs.push("--ro-bind-try", binPath, binPath);
  if (process.platform === "linux") {
    try {
      const realBin = fs.realpathSync(binPath);
      if (realBin !== binPath && !/^\/(?:usr|bin|sbin|lib|lib64)(?:\/|$)/.test(realBin)) {
        bwrapArgs.push("--ro-bind-try", realBin, realBin);
      }
    } catch {
      // catch-ok: 解析二进制真实路径失败时保留原路径挂载
    }
  }
}

/**
 * 构建 Linux Bubblewrap (bwrap) 启动参数（严格按 SandboxSpec 编译读写、保护路径与代理约束）。
 */
export function buildLinuxBwrapInvocation(spec, command, args = [], options = {}) {
  const bwrapPath = options.bwrapPath ?? "bwrap";
  const bwrapArgs = [
    "--ro-bind", "/usr", "/usr",
    "--ro-bind-try", "/lib", "/lib",
    "--ro-bind-try", "/lib64", "/lib64",
    "--ro-bind-try", "/bin", "/bin",
    "--ro-bind-try", "/sbin", "/sbin",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
    "--ro-bind-try", "/etc/hosts", "/etc/hosts",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--unshare-pid",
    "--unshare-ipc",
    "--die-with-parent",
    "--new-session"
  ];

  const isNetFilterPolicy = spec.network === "allowlist" || spec.network === "loopback";
  const rawBridge = options.kernelProxyBridge;
  const hostSocketPath =
    rawBridge && typeof rawBridge === "object"
      ? String(rawBridge.hostSocketPath ?? rawBridge.socketPath ?? "").trim()
      : "";
  const useKernelProxyBridge = Boolean(
    isNetFilterPolicy && hostSocketPath && options.kernelNetworkEnforced !== false
  );
  const guestSocketPath = useKernelProxyBridge
    ? String(rawBridge.guestSocketPath ?? "/tmp/.equaxis-proxy.sock").trim() || "/tmp/.equaxis-proxy.sock"
    : null;
  const bridgeNodeBin = useKernelProxyBridge
    ? typeof options.nodePath === "string" && options.nodePath.trim()
      ? options.nodePath.trim()
      : process.platform === "linux" && process.execPath.startsWith("/")
        ? process.execPath
        : "node"
    : null;

  if (spec.network === "none" || useKernelProxyBridge) {
    bwrapArgs.push("--unshare-net");
  }
  // 若宿主机 Node / 可执行命令位于 /opt/hostedtoolcache 或 ~/.nvm 等非 /usr 目录，显式只读挂载
  if (useKernelProxyBridge && bridgeNodeBin) {
    appendNonSystemBinaryMounts(bwrapArgs, bridgeNodeBin);
  }
  if (typeof command === "string" && command.startsWith("/")) {
    appendNonSystemBinaryMounts(bwrapArgs, command);
  }

  const projectRootPosix = resolvePosix(spec.projectRoot || spec.cwd);
  bwrapArgs.push("--ro-bind", projectRootPosix, projectRootPosix);

  for (const ro of spec.readOnlyPaths ?? []) {
    const absRo = resolvePosix(ro);
    if (absRo !== projectRootPosix) {
      bwrapArgs.push("--ro-bind-try", absRo, absRo);
    }
  }

  if (spec.homeDir) {
    const homeDirAbs = resolvePosix(spec.homeDir);
    bwrapArgs.push("--bind", homeDirAbs, homeDirAbs);
    const hostHome = options.hostHome ?? process.env.HOME;
    if (hostHome) {
      const agentDir = joinPosix(homeDirAbs, ".equaxis", "agent");
      const legacyAgentDir = joinPosix(homeDirAbs, ".pi", "agent");
      // 默认剥离明文凭证 auth.json；仅当调用方显式启用 spec.shareAuth / options.seedAuth 时才只读投影
      const seedFiles =
        spec.shareAuth === true || options.seedAuth === true
          ? ["auth.json", "models.json", "settings.json"]
          : ["models.json", "settings.json"];
      for (const file of seedFiles) {
        const hostEquaxis = joinPosix(resolvePosix(hostHome), ".equaxis", "agent", file);
        const hostLegacyPi = joinPosix(resolvePosix(hostHome), ".pi", "agent", file);
        bwrapArgs.push("--ro-bind-try", hostLegacyPi, joinPosix(agentDir, file));
        bwrapArgs.push("--ro-bind-try", hostEquaxis, joinPosix(agentDir, file));
        bwrapArgs.push("--ro-bind-try", hostLegacyPi, joinPosix(legacyAgentDir, file));
      }
    }
  }

  for (const rw of spec.writablePaths ?? []) {
    const absRw = resolvePosix(rw);
    bwrapArgs.push("--bind", absRw, absRw);
  }

  // 对工作区内受保护路径遮蔽/只读重绑，敏感 .env / *.pem / *.key 若为文件则以 /dev/null 遮蔽读取
  for (const prot of resolveProtectedTargets(spec)) {
    let maskedFile = false;
    try {
      const base = path.posix.basename(prot).toLowerCase();
      if (
        (base === ".env" || base.startsWith(".env.") || base.endsWith(".pem") || base.endsWith(".key")) &&
        fs.existsSync(prot) &&
        fs.lstatSync(prot).isFile()
      ) {
        bwrapArgs.push("--ro-bind-try", "/dev/null", prot);
        maskedFile = true;
      }
    } catch {
      // catch-ok: 读取受保护文件 stat 失败时回退通用只读绑定
    }
    if (!maskedFile) {
      bwrapArgs.push("--ro-bind-try", prot, prot);
    }
  }

  if (useKernelProxyBridge && guestSocketPath) {
    // 将宿主机 0o600 UDS 过滤代理文件绑定至沙箱挂载点，放在可写/保护挂载之后避免被遮蔽
    bwrapArgs.push("--bind", hostSocketPath, guestSocketPath);
  }

  bwrapArgs.push("--chdir", resolvePosix(spec.cwd));

  const validProxyPort =
    Number.isInteger(Number(options.proxyPort)) && Number(options.proxyPort) > 0 && Number(options.proxyPort) <= 65535
      ? Number(options.proxyPort)
      : null;

  const env = buildToolSubprocessEnv(options.baseEnv ?? process.env, spec.envPolicy);
  if (!useKernelProxyBridge && validProxyPort && (isNetFilterPolicy || spec.network === "full")) {
    Object.assign(
      env,
      buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, {
        allowLoopback: spec.network === "loopback" || spec.network === "full"
      })
    );
  } else if (useKernelProxyBridge && guestSocketPath) {
    env.EQUAXIS_SANDBOX_UDS_BRIDGE = guestSocketPath;
    if (bridgeNodeBin === process.execPath) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }
    if (spec.network === "loopback") {
      env.EQUAXIS_SANDBOX_ALLOW_LOOPBACK = "1";
    }
  }

  const execTail =
    useKernelProxyBridge && guestSocketPath && bridgeNodeBin
      ? [bridgeNodeBin, "-e", LINUX_NETNS_UDS_BRIDGE_SCRIPT, guestSocketPath, command, ...args]
      : [command, ...args];

  return {
    command: bwrapPath,
    args: [...bwrapArgs, "--", ...execTail],
    env,
    ...resolveNetworkIsolationMetadata({
      spec,
      backend: "bwrap",
      proxyPort: validProxyPort,
      kernelProxyBridge: useKernelProxyBridge ? { hostSocketPath, guestSocketPath } : options.kernelProxyBridge,
      kernelNetworkEnforced: useKernelProxyBridge ? true : options.kernelNetworkEnforced,
      networkIsolationReason: options.networkIsolationReason,
      includeReason: Boolean(
        options.includeReason ||
          options.networkIsolationReason ||
          options.kernelProxyBridge !== undefined ||
          isNetFilterPolicy
      )
    })
  };
}

function escapeSeatbeltString(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function canonicalizeSeatbeltPath(target) {
  const str = String(target ?? "");
  try {
    if (fs.existsSync(str)) {
      return resolvePosix(fs.realpathSync.native(str));
    }
  } catch {
    // catch-ok: 不存在或虚拟测试路径回退 POSIX 规范化路径
  }
  return resolvePosix(str);
}

/**
 * 构建 macOS Seatbelt (.sb) 最小权限策略规则串，allowlist 时强制收紧至本地代理端口。
 */
export function buildMacosSeatbeltProfile(spec, options = {}) {
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read*)",
    '(allow file-write* (subpath "/dev"))',
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/tmp"))'
  ];

  for (const rw of spec.writablePaths ?? []) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(canonicalizeSeatbeltPath(rw))}"))`);
  }

  for (const prot of resolveProtectedTargets(spec)) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(canonicalizeSeatbeltPath(prot))}"))`);
  }

  const proxyPort = options.proxyPort ? Number(options.proxyPort) : null;
  if (spec.network === "full") {
    lines.push("(allow network*)");
  } else if (spec.network === "loopback") {
    lines.push('(allow network* (remote ip "localhost:*"))');
    lines.push('(allow network* (remote ip "127.0.0.1:*"))');
  } else if (spec.network === "allowlist") {
    if (proxyPort && Number.isInteger(proxyPort)) {
      lines.push(`(allow network-outbound (remote ip "127.0.0.1:${proxyPort}"))`);
      lines.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`);
    }
    // 无代理端口时 fail-closed，不开放泛化 127.0.0.1:* 出口
  }

  return lines.join("\n");
}

/**
 * 构建 macOS sandbox-exec 启动参数。
 */
export function buildMacosSeatbeltInvocation(spec, command, args = [], options = {}) {
  const validProxyPort =
    Number.isInteger(Number(options.proxyPort)) && Number(options.proxyPort) > 0 && Number(options.proxyPort) <= 65535
      ? Number(options.proxyPort)
      : null;
  const profile = buildMacosSeatbeltProfile(spec, { ...options, proxyPort: validProxyPort });
  const env = buildToolSubprocessEnv(options.baseEnv ?? process.env, spec.envPolicy);
  if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full")) {
    Object.assign(
      env,
      buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, {
        allowLoopback: spec.network === "loopback" || spec.network === "full"
      })
    );
  }
  return {
    command: options.sandboxExecPath ?? "/usr/bin/sandbox-exec",
    args: ["-p", profile, command, ...args],
    profile,
    env,
    ...resolveNetworkIsolationMetadata({ spec, backend: "seatbelt", proxyPort: validProxyPort })
  };
}

/**
 * 构建 Windows 受限环境启动参数（环境变量净化 + 隔离 Temp + 过滤代理 env）。
 */
export function buildWindowsRestrictedInvocation(spec, command, args = [], options = {}) {
  const validProxyPort =
    Number.isInteger(Number(options.proxyPort)) && Number(options.proxyPort) > 0 && Number(options.proxyPort) <= 65535
      ? Number(options.proxyPort)
      : null;
  const windowsNetworkIsolated = Boolean(
    options.windowsNetworkIsolated || options.engine === "windows-appcontainer"
  );
  const effectiveEngine =
    options.engine ?? (windowsNetworkIsolated && spec?.network === "none" ? "windows-appcontainer" : "win-restricted");
  const env = buildToolSubprocessEnv(
    options.baseEnv ?? process.env,
    spec.envPolicy,
    options.isolatedTempDir ?? null
  );
  env.EQUAXIS_SANDBOX_TIER = effectiveEngine;
  env.EQUAXIS_SANDBOX_NETWORK = spec.network;
  env.EQUAXIS_SANDBOX_WRITABLE_PATHS = (spec.writablePaths ?? []).join(";");
  if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full")) {
    Object.assign(
      env,
      buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, {
        allowLoopback: spec.network === "loopback" || spec.network === "full"
      })
    );
  }
  const backend =
    effectiveEngine === "windows-appcontainer" || windowsNetworkIsolated
      ? "windows-appcontainer"
      : "windows-restricted";
  return {
    command,
    args: [...args],
    env,
    ...resolveNetworkIsolationMetadata({
      spec,
      backend,
      proxyPort: validProxyPort,
      windowsNetworkIsolated,
      wfpEvaluation: options.wfpEvaluation,
      networkIsolationReason: options.networkIsolationReason,
      includeReason: Boolean(
        options.includeReason ||
          options.wfpEvaluation ||
          options.networkIsolationReason ||
          spec?.network === "allowlist" ||
          spec?.network === "loopback"
      )
    })
  };
}

/**
 * 解析容器运行的非 root `--user` 参数（单一事实源，供一次性调用与会话复用容器共用）。
 * 除非显式声明 `allowRoot: true`，否则始终注入非 root 身份防止容器内 root 提权。
 */
export function resolveContainerUserArgs(containerConfig = {}) {
  if (containerConfig?.allowRoot === true) return [];
  const configured = typeof containerConfig?.user === "string" ? containerConfig.user.trim() : "";
  if (configured) {
    return ["--user", configured];
  }
  if (typeof process.getuid === "function" && typeof process.getgid === "function") {
    const uid = process.getuid();
    const gid = process.getgid();
    if (uid > 0) {
      return ["--user", `${uid}:${gid}`];
    }
  }
  return ["--user", "1000:1000"];
}

/**
 * 为宿主机存在的受保护路径追加 `:ro` 只读覆盖挂载（Fail-Closed：除 ENOENT/ENOTDIR 外任何异常直接阻断启动）。
 */
export function appendProtectedReadOnlyMounts(args, spec, pathMapper, options = {}) {
  const lstatImpl = options.lstatSyncImpl ?? fs.lstatSync;
  const seenProtectedTargets = new Set();
  for (const prot of resolveProtectedTargets(spec)) {
    let stat;
    try {
      stat = lstatImpl(prot);
    } catch (err) {
      const code = /** @type {{ code?: string } | null} */ (err)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      throw new Error(
        `Failed to inspect protected sandbox path (${prot}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (stat.isSymbolicLink()) continue;
    const protHost = pathMapper.resolveHostPath(prot);
    const protContainer = pathMapper.toContainerPath(protHost);
    if (!seenProtectedTargets.has(protContainer)) {
      seenProtectedTargets.add(protContainer);
      args.push("-v", `${protHost}:${protContainer}:ro`);
    }
  }
}

/**
 * 构建 OCI Container (Docker / Podman) 无特权隔离运行参数。
 */
export function buildContainerInvocation(spec, command, args = [], options = {}) {
  assertSafeContainerMounts(spec);
  const engine = options.engine ?? "docker";
  const cCfg = spec.container ?? {};
  const image = cCfg.image || spec.containerImage || "node:22-alpine";
  const memoryMb = cCfg.memoryMb ?? 2048;
  const pidsLimit = cCfg.pidsLimit ?? 256;

  const runArgs = [
    "run",
    "--rm",
    "--init",
    ...resolveContainerUserArgs(cCfg),
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${pidsLimit}`,
    `--memory=${memoryMb}m`,
    "--tmpfs",
    "/tmp:rw,noexec,nosuid"
  ];

  const validProxyPort =
    Number.isInteger(Number(options.proxyPort)) && Number(options.proxyPort) > 0 && Number(options.proxyPort) <= 65535
      ? Number(options.proxyPort)
      : null;
  const allowHostGateway = cCfg.allowHostGateway !== false && options.allowHostGateway !== false;

  const env = buildToolSubprocessEnv(options.baseEnv ?? process.env, spec.envPolicy);
  if (spec.network === "none") {
    runArgs.push("--network=none");
  } else if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full")) {
    // 仅当存在有效代理端口且未禁用 allowHostGateway 时才向容器暴露宿主机网关
    if (allowHostGateway) {
      runArgs.push("--add-host=host.docker.internal:host-gateway");
    }
    const proxyEnv = buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, {
      containerHost: true,
      allowLoopback: spec.network === "loopback" || spec.network === "full"
    });
    Object.assign(env, proxyEnv);
  }

  // 通过 `-e KEY` 从父进程 `env` 透传允许与代理环境变量，不在命令行参数暴露秘钥明文
  for (const k of Object.keys(env)) {
    if (k === "PATH" || k === "Path" || k === "COMSPEC" || k === "ComSpec" || k === "SYSTEMROOT" || k === "SystemRoot") {
      continue;
    }
    runArgs.push("-e", k);
  }

  for (const extraHost of cCfg.extraHosts ?? []) {
    runArgs.push("--add-host", extraHost);
  }

  const pathMapper = createContainerPathMapper(spec, { platform: options.platform });
  const writableEntries = [];
  const seenWritableTargets = new Set();
  for (const rw of spec.writablePaths ?? []) {
    const rwHost = pathMapper.resolveHostPath(rw);
    const rwContainer = pathMapper.toContainerPath(rwHost);
    if (!seenWritableTargets.has(rwContainer)) {
      seenWritableTargets.add(rwContainer);
      writableEntries.push({ host: rwHost, container: rwContainer });
    }
  }

  if (!seenWritableTargets.has(pathMapper.rootContainer)) {
    runArgs.push("-v", `${pathMapper.hostRoot}:${pathMapper.rootContainer}:ro`);
  }

  for (const entry of writableEntries) {
    runArgs.push("-v", `${entry.host}:${entry.container}:rw`);
  }

  // 对宿主机真实存在的受保护路径追加 :ro 只读覆盖，防止通过可写挂载改写 .env / .git / *.pem（异常 Fail-Closed）
  appendProtectedReadOnlyMounts(runArgs, spec, pathMapper, { lstatSyncImpl: options.lstatSyncImpl });

  runArgs.push("-w", pathMapper.toContainerPath(spec.cwd), image, command, ...args);

  return {
    command: engine,
    args: runArgs,
    env,
    ...resolveNetworkIsolationMetadata({ spec, backend: "container", proxyPort: validProxyPort })
  };
}
