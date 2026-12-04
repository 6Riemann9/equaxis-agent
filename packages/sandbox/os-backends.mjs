import fs from "node:fs";
import path from "node:path";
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

const SECRET_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|aws_|anthropic|openai|deepseek|gemini)/i;

function resolvePosix(target) {
  const normalized = String(target).replaceAll("\\", "/");
  if (normalized.startsWith("/")) return path.posix.resolve(normalized);
  if (/^[A-Za-z]:\//.test(normalized)) return path.posix.normalize(normalized);
  return path.resolve(target).replaceAll("\\", "/");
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
        // ignore non-existent or non-local mock roots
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

/**
 * 计算沙箱隔离后端的网络约束诚实元数据，明确区分内核级断网、环境变量软代理和无限制出网。
 * @param {{ spec: any; backend?: string; proxyPort?: number | null; fallbackUsed?: boolean; windowsNetworkIsolated?: boolean }} input
 * @returns {{ networkEnforcedByKernel: boolean; networkIsolationMode: "kernel-none" | "proxy-env" | "unrestricted" }}
 */
export function resolveNetworkIsolationMetadata({
  spec,
  backend = "host",
  proxyPort = null,
  fallbackUsed = false,
  windowsNetworkIsolated = false
}) {
  const portNum = proxyPort === null || proxyPort === undefined ? NaN : Number(proxyPort);
  const validProxyPort = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535;
  const isWindowsAppContainer =
    backend === "windows-appcontainer" ||
    ((backend === "windows-restricted" || backend === "windows-restricted-token") &&
      Boolean(windowsNetworkIsolated));
  const kernelCapable =
    !fallbackUsed &&
    (backend === "bwrap" || backend === "seatbelt" || backend === "container" || isWindowsAppContainer);
  const networkEnforcedByKernel = Boolean(kernelCapable && spec?.network === "none");

  /** @type {"kernel-none" | "proxy-env" | "unrestricted"} */
  let networkIsolationMode = "unrestricted";
  if (networkEnforcedByKernel) {
    networkIsolationMode = "kernel-none";
  } else if (backend !== "ssh" && validProxyPort && (spec?.network === "allowlist" || spec?.network === "loopback")) {
    networkIsolationMode = "proxy-env";
  }

  return { networkEnforcedByKernel, networkIsolationMode };
}

/**
 * 校验容器挂载路径，禁止把宿主机根目录或 Docker Daemon Socket 暴露给受限容器。
 */
export function assertSafeContainerMounts(spec) {
  const checkPath = (raw, label) => {
    const norm = resolvePosix(raw).replace(/\/+$/, "") || "/";
    if (DANGEROUS_CONTAINER_MOUNTS.has(norm.toLowerCase())) {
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

  if (isolatedTempDir) {
    out.TMPDIR = isolatedTempDir;
    out.TEMP = isolatedTempDir;
    out.TMP = isolatedTempDir;
  }

  return out;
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

  if (spec.network === "none") {
    bwrapArgs.push("--unshare-net");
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
      const agentDir = joinPosix(homeDirAbs, ".pi", "agent");
      // 默认剥离明文凭证 auth.json；仅当调用方显式启用 spec.shareAuth / options.seedAuth 时才只读投影
      const seedFiles =
        spec.shareAuth === true || options.seedAuth === true
          ? ["auth.json", "models.json", "settings.json"]
          : ["models.json", "settings.json"];
      for (const file of seedFiles) {
        bwrapArgs.push("--ro-bind-try", joinPosix(resolvePosix(hostHome), ".pi", "agent", file), joinPosix(agentDir, file));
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
      // ignore stat failure
    }
    if (!maskedFile) {
      bwrapArgs.push("--ro-bind-try", prot, prot);
    }
  }

  bwrapArgs.push("--chdir", resolvePosix(spec.cwd));

  const validProxyPort =
    Number.isInteger(Number(options.proxyPort)) && Number(options.proxyPort) > 0 && Number(options.proxyPort) <= 65535
      ? Number(options.proxyPort)
      : null;

  const env = buildSanitizedEnv(options.baseEnv ?? process.env, spec.envPolicy);
  if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback")) {
    Object.assign(env, buildProxyEnv(`http://127.0.0.1:${validProxyPort}`));
  }

  return {
    command: bwrapPath,
    args: [...bwrapArgs, "--", command, ...args],
    env,
    ...resolveNetworkIsolationMetadata({ spec, backend: "bwrap", proxyPort: validProxyPort })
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
    // fallback to posix normalization for non-existent / mock paths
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
  const env = buildSanitizedEnv(options.baseEnv ?? process.env, spec.envPolicy);
  if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback")) {
    Object.assign(env, buildProxyEnv(`http://127.0.0.1:${validProxyPort}`));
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
  const env = buildSanitizedEnv(
    options.baseEnv ?? process.env,
    spec.envPolicy,
    options.isolatedTempDir ?? null
  );
  env.EQUAXIS_SANDBOX_TIER = effectiveEngine;
  env.EQUAXIS_SANDBOX_NETWORK = spec.network;
  env.EQUAXIS_SANDBOX_WRITABLE_PATHS = (spec.writablePaths ?? []).join(";");
  if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback")) {
    Object.assign(env, buildProxyEnv(`http://127.0.0.1:${validProxyPort}`));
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
      windowsNetworkIsolated
    })
  };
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

  const env = buildSanitizedEnv(options.baseEnv ?? process.env, spec.envPolicy);
  if (spec.network === "none") {
    runArgs.push("--network=none");
  } else if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback")) {
    // 仅当存在有效代理端口且未禁用 allowHostGateway 时才向容器暴露宿主机网关
    if (allowHostGateway) {
      runArgs.push("--add-host=host.docker.internal:host-gateway");
    }
    const proxyEnv = buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, { containerHost: true });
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

  const rootNorm = resolvePosix(spec.projectRoot || spec.cwd);
  runArgs.push("-v", `${rootNorm}:${rootNorm}:ro`);

  for (const rw of spec.writablePaths ?? []) {
    const rwNorm = resolvePosix(rw);
    runArgs.push("-v", `${rwNorm}:${rwNorm}:rw`);
  }

  // 对宿主机真实存在的受保护路径追加 :ro 只读覆盖，防止通过可写挂载改写 .env / .git / *.pem
  for (const prot of resolveProtectedTargets(spec)) {
    try {
      if (fs.existsSync(prot) && !fs.lstatSync(prot).isSymbolicLink()) {
        runArgs.push("-v", `${prot}:${prot}:ro`);
      }
    } catch {
      // ignore unreachable target
    }
  }

  runArgs.push("-w", resolvePosix(spec.cwd), image, command, ...args);

  return {
    command: engine,
    args: runArgs,
    env,
    ...resolveNetworkIsolationMetadata({ spec, backend: "container", proxyPort: validProxyPort })
  };
}
