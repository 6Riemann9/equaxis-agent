import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  createEscalationRequest,
  createSandboxSpec,
  isolationTierRank,
  validateSandboxSpec
} from "#protocol/sandbox-spec";
import { buildProxyEnv, createNetworkFilterProxy, isLoopbackHost, isPrivateOrReservedIp } from "./network-proxy.mjs";
import {
  buildContainerInvocation,
  buildLinuxBwrapInvocation,
  buildMacosSeatbeltInvocation,
  buildSanitizedEnv,
  buildWindowsRestrictedInvocation,
  resolveNetworkIsolationMetadata
} from "./os-backends.mjs";
import { detectCurrentSandbox, probeSandboxEnvironments } from "./probe.mjs";
import { killProcessTree, spawnTracked } from "./process-tree.mjs";
import { buildSshInvocation } from "./ssh-backend.mjs";
import { execInWindowsNativeSandbox } from "./windows-sandbox.mjs";
import { assertPathInside } from "./workspace-guard.mjs";

export class SandboxPolicyError extends Error {
  constructor(message, code = "SANDBOX_POLICY_DENIED") {
    super(message);
    this.name = "SandboxPolicyError";
    this.code = code;
  }
}

/**
 * Policy -> SandboxSpec 编译器：把 Control 层权限定性与上下文边界编译为纯数据执行契约。
 */
export function compileSandboxSpecFromPolicy({
  policyDecision = null,
  permissionMode = "default",
  cwd,
  projectRoot = cwd,
  requestedTier,
  fallbackAllowed = true,
  writablePaths,
  readOnlyPaths,
  protectedPaths,
  network,
  allowedHosts,
  timeoutMs = 60_000,
  envPolicy,
  worktree,
  containerImage,
  container,
  ssh,
  windowsSandbox,
  homeDir,
  currentEnv = process.env,
  platform = process.platform,
  fileExists
} = {}) {
  const resolvedCwd = path.resolve(cwd ?? process.cwd());
  const resolvedRoot = path.resolve(projectRoot ?? resolvedCwd);

  if (policyDecision?.decision === "deny" || policyDecision?.risk === "blocked") {
    throw new SandboxPolicyError(
      policyDecision.reason || "Blocked by deterministic security policy",
      "POLICY_BLOCKED"
    );
  }

  const sandboxed = detectCurrentSandbox(currentEnv, { platform, fileExists });
  if (permissionMode === "bypass" && !sandboxed) {
    throw new SandboxPolicyError(
      "Permission mode 'bypass' is strictly forbidden outside an isolated sandbox (bwrap/container/os-sandbox)",
      "BYPASS_REQUIRES_SANDBOX"
    );
  }

  let finalWritable = [];
  const finalReadOnly = Array.isArray(readOnlyPaths) ? [...readOnlyPaths] : [resolvedRoot];
  let finalNetwork = network;

  if (permissionMode === "plan") {
    finalWritable = [];
    if (!finalReadOnly.includes(resolvedCwd)) finalReadOnly.push(resolvedCwd);
    finalNetwork = finalNetwork ?? "none";
  } else if (Array.isArray(writablePaths)) {
    finalWritable = writablePaths.map((p) => path.resolve(resolvedCwd, p));
  } else {
    finalWritable = [resolvedCwd];
  }

  if (policyDecision?.decision !== "allow" && permissionMode !== "bypass") {
    for (const rw of finalWritable) {
      assertPathInside(rw, resolvedRoot);
    }
  }

  const defaultTier = permissionMode === "plan" ? "os-sandbox" : "host";
  const tier = requestedTier ?? defaultTier;

  return createSandboxSpec({
    cwd: resolvedCwd,
    projectRoot: resolvedRoot,
    tier,
    fallbackAllowed: permissionMode === "plan" ? true : fallbackAllowed,
    writablePaths: finalWritable,
    readOnlyPaths: finalReadOnly,
    protectedPaths,
    network: finalNetwork ?? "full",
    allowedHosts,
    timeoutMs,
    envPolicy,
    worktree,
    containerImage,
    container,
    ssh,
    windowsSandbox,
    homeDir
  });
}

const FILESYSTEM_DENIAL_RE =
  /(?:EROFS|EACCES|EPERM|Read-only file system|Permission denied|Operation not permitted|deny\(\d+\)\s+file-write|read-only filesystem|Access is denied|拒绝访问|UnauthorizedAccessException|ERROR_ACCESS_DENIED)/i;
const NETWORK_DENIAL_RE =
  /(?:ENETUNREACH|EAI_AGAIN|ECONNREFUSED|WSAEACCES|connect EACCES|access a socket in a way forbidden|访问套接字|SocketException|network-outbound|Operation not permitted.*(?:socket|connect)|X-Equaxis-Sandbox-Deny|403 Forbidden)/i;
const PROXY_DENIAL_RE =
  /(?:X-Equaxis-Sandbox-Deny|HOST_NOT_ALLOWED|PRIVATE_IP_BLOCKED|is not in sandbox allowedHosts|403 Forbidden|502 Bad Gateway|HTTP(?:\/\d(?:\.\d)?)?\s+(?:code\s+)?(?:403|502)\b|(?:proxy|CONNECT).{0,40}\b(?:403|502)\b|\b(?:403|502)\b.{0,40}proxy)/i;
const CAPABILITY_DENIAL_RE =
  /(?:bwrap:|sandbox-exec:|docker:|podman:|ssh:|equaxis-native:).*(?:denied|operation not permitted|read-only|capability)/i;

function extractPathHint(stderr, command = "") {
  const errMatch = /(?:open|unlink|mkdir|write|stat|rename|chmod|rmdir|create)\s+['"]?([^\s'":]+(?::\\[^\s'"]+)?)['"]?/i.exec(
    stderr
  );
  if (errMatch?.[1]) return errMatch[1];

  const absMatch = /(\/[^\s'":]+|[A-Za-z]:\\[^\s'"]+)/.exec(stderr);
  if (absMatch?.[1]) return absMatch[1];

  // Windows 中文/英文 "拒绝访问" / "Access is denied." 通常不附带文件名，从命令末尾重定向提取线索
  const redirMatch = /(?:>|>>|Set-Content\s+|Out-File\s+)\s*['"]?([^\s'"]+)['"]?/i.exec(command);
  return redirMatch?.[1];
}

function extractUrlHostHint(text) {
  const str = String(text ?? "");
  const re = /https?:\/\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d+)?/gi;
  let firstHost = null;
  let match;
  while ((match = re.exec(str)) !== null) {
    const host = match[1]?.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host) continue;
    if (!firstHost) firstHost = host;
    // 若 URL 紧跟在 HTTP_PROXY= / proxy: / --proxy 等代理上下文之后且存在后续目标 URL，则优先提取真实目标主机
    const prefix = str.slice(Math.max(0, match.index - 24), match.index);
    if (!/(?:proxy\s*(?:=|:|\s)\s*|--proxy\s+|-x\s+)$/i.test(prefix)) {
      return host;
    }
  }
  return firstHost;
}

/**
 * 当命令行与 stderr 中未直接出现 http(s):// URL 时，尝试从代理或套接字错误文本中提取目标主机/IP。
 */
function extractHostFromDenialText(text) {
  const str = String(text ?? "");
  const patterns = [
    /\bHost\s+(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d+)?\s+(?:is not in|blocked)/i,
    /"target"\s*:\s*"(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d+)?"/i,
    /\b(?:to|for|host|connect(?:\s+to)?)\s+['"]?(\[[0-9a-fA-F:.]+\]|\d{1,3}(?:\.\d{1,3}){3}|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|localhost)(?::\d+)?['"]?/i,
    /\b(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?\b/
  ];
  for (const re of patterns) {
    const m = re.exec(str);
    if (m?.[1]) {
      return m[1].replace(/^\[|\]$/g, "").toLowerCase();
    }
  }
  return null;
}

/**
 * 判断提取出的主机线索是否指向回环、内网、云元数据或非规范 IP 混淆地址（fail-closed 禁止提权）。
 */
function isNonEscalatePrivateTarget(hostHint) {
  if (!hostHint) return false;
  if (isLoopbackHost(hostHint)) return true;
  if (net.isIP(hostHint) !== 0) return isPrivateOrReservedIp(hostHint);
  // 拦截纯十进制/十六进制/八进制 IPv4 绕过写法（如 2130706433 / 0x7f000001 / 0177.0.0.1）
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(hostHint) || /^0[0-7]+\./.test(hostHint)) return true;
  return false;
}

function canonicalizeProtectedCandidate(value) {
  const normalized = String(value ?? "").replaceAll("\\", "/").toLowerCase().replace(/\/+/g, "/");
  const stack = [];
  for (const rawPart of normalized.split("/")) {
    if (!rawPart) continue;
    const trimmed = rawPart.replace(/^[a-z]:/, "").replace(/:.*$/, "").replace(/ +$/, "");
    if (!trimmed || trimmed === ".") continue;
    if (trimmed === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else stack.push("..");
      continue;
    }
    const part = trimmed.replace(/\.+$/, "");
    if (part) stack.push(part);
  }
  return stack;
}

function matchProtectedParts(parts, rootNorm, rawPatterns) {
  if (parts.length === 0) return false;
  const normalized = parts.join("/");
  const relNorm = rootNorm && normalized.startsWith(`${rootNorm}/`)
    ? normalized.slice(rootNorm.length + 1)
    : normalized;
  const baseName = parts[parts.length - 1] ?? "";

  for (const raw of rawPatterns) {
    const clean = String(raw ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "").replace(/^\.\//, "").toLowerCase();
    if (!clean) continue;
    if (clean.startsWith("*.")) {
      const ext = clean.slice(1);
      if (parts.some((p) => p !== "." && p !== ".." && p.endsWith(ext))) return true;
      continue;
    }
    const pat = canonicalizeProtectedCandidate(clean).join("/");
    if (!pat) continue;
    if (pat === ".env") {
      if (parts.some((p) => p === ".env" || p.startsWith(".env."))) return true;
      continue;
    }
    if (pat.includes("/")) {
      if (
        normalized === pat ||
        relNorm === pat ||
        normalized.startsWith(`${pat}/`) ||
        relNorm.startsWith(`${pat}/`) ||
        normalized.includes(`/${pat}/`) ||
        normalized.endsWith(`/${pat}`)
      ) {
        return true;
      }
      continue;
    }
    if (parts.includes(pat) || baseName === pat) return true;
  }
  return false;
}

/**
 * 判断被拒目标路径是否命中 spec.protectedPaths（支持相对 spec.cwd 解析、.env.*、ADS :stream 与尾部点空格）。
 */
export function isProtectedTarget(target, spec) {
  const patterns = Array.isArray(spec?.protectedPaths) ? spec.protectedPaths : [];
  if (!target || patterns.length === 0) return false;
  if (String(target).includes("\0")) return true;

  const rootNorm = spec?.projectRoot
    ? canonicalizeProtectedCandidate(spec.projectRoot).join("/")
    : "";
  const rawParts = canonicalizeProtectedCandidate(target);
  if (matchProtectedParts(rawParts, rootNorm, patterns)) return true;

  const baseDir = spec?.cwd || spec?.projectRoot;
  if (baseDir && !path.isAbsolute(String(target))) {
    const resolvedParts = canonicalizeProtectedCandidate(path.resolve(baseDir, String(target)));
    if (matchProtectedParts(resolvedParts, rootNorm, patterns)) return true;
  }
  return false;
}

/**
 * 识别沙箱阻断信号并生成结构化 EscalationRequest（供上层人工审批后用 suggestedSpec 重试）。
 * 受保护路径（.env/.git）与私有 IP SSRF 阻断强制标记 `escalatable: false`。
 */
export function classifySandboxDenial({
  exitCode,
  stderr = "",
  spec,
  command = "",
  toolCallId,
  proxyDenials = []
}) {
  if (exitCode === 0) return null;

  // 1. 优先消费来自本地 NetworkFilterProxy 的精确结构化拒绝记录
  if (Array.isArray(proxyDenials) && proxyDenials.length > 0) {
    const ssrfBlock = proxyDenials.find((d) => d?.code === "PRIVATE_IP_BLOCKED");
    if (ssrfBlock) {
      return createEscalationRequest({
        kind: "network",
        reason: ssrfBlock.reason || `Blocked private/metadata IP target ${ssrfBlock.target}`,
        blockedTarget: ssrfBlock.target,
        currentTier: spec.tier,
        requestedTier: spec.tier,
        escalatable: false,
        command,
        toolCallId,
        suggestedSpec: null
      });
    }

    const latest = proxyDenials[proxyDenials.length - 1];
    const blockedHost = String(latest.host ?? "").trim();
    const nextHosts = blockedHost
      ? [...new Set([...(spec.allowedHosts ?? []), blockedHost])]
      : [...(spec.allowedHosts ?? [])];

    return createEscalationRequest({
      kind: "network",
      reason: latest.reason || `Outbound connection to "${blockedHost || latest.target}" was blocked by network policy`,
      blockedTarget: latest.target || blockedHost,
      currentTier: spec.tier,
      requestedTier: spec.tier,
      escalatable: Boolean(blockedHost),
      command,
      toolCallId,
      suggestedSpec: blockedHost
        ? createSandboxSpec({
            ...spec,
            network: spec.network === "none" ? "allowlist" : spec.network,
            allowedHosts: nextHosts
          })
        : null
    });
  }

  const errText = String(stderr ?? "");
  if (!errText.trim()) return null;

  const isNetworkRestrictedPolicy = spec.network === "none" || spec.network === "allowlist";
  const hasNetworkDenialSignal =
    NETWORK_DENIAL_RE.test(errText) ||
    (spec.network === "allowlist" && PROXY_DENIAL_RE.test(errText));

  if (isNetworkRestrictedPolicy && hasNetworkDenialSignal) {
    const hostHint =
      extractUrlHostHint(command) ||
      extractUrlHostHint(errText) ||
      extractHostFromDenialText(errText) ||
      extractHostFromDenialText(command);
    const hasExplicitPrivateIpBlock = /\bPRIVATE_IP_BLOCKED\b/i.test(errText);
    const blockedPrivateHint = hasExplicitPrivateIpBlock || isNonEscalatePrivateTarget(hostHint);
    const canEscalateNet = Boolean(hostHint && !blockedPrivateHint);
    const policyLabel = `network=${spec.network}`;
    return createEscalationRequest({
      kind: "network",
      reason: blockedPrivateHint
        ? `Outbound network access to private/reserved IP "${hostHint || "unknown"}" was blocked by sandbox ${policyLabel} policy`
        : hostHint
          ? `Outbound network access to "${hostHint}" was blocked by sandbox ${policyLabel} policy`
          : `Outbound network access was blocked by sandbox ${policyLabel} policy (target host unknown)`,
      blockedTarget: hostHint ?? undefined,
      currentTier: spec.tier,
      requestedTier: spec.tier,
      escalatable: canEscalateNet,
      command,
      toolCallId,
      // 无法确定目标主机或命中私有/元数据 IP 时 fail-closed，严禁默认放开 network="full"
      suggestedSpec: canEscalateNet
        ? createSandboxSpec({
            ...spec,
            network: "allowlist",
            allowedHosts: [...new Set([...(spec.allowedHosts ?? []), hostHint])]
          })
        : null
    });
  }

  if (FILESYSTEM_DENIAL_RE.test(errText)) {
    const target = extractPathHint(errText, command);
    if (target && isProtectedTarget(target, spec)) {
      return createEscalationRequest({
        kind: "filesystem",
        reason: `Write to protected path "${target}" is blocked by policy and cannot be escalated`,
        blockedTarget: target,
        currentTier: spec.tier,
        requestedTier: spec.tier,
        escalatable: false,
        command,
        toolCallId,
        suggestedSpec: null
      });
    }

    // 无法定位具体被拒路径或 container/ssh 层拒绝时 fail-closed，禁止静默退回无隔离 host
    if (!target || spec.tier === "container" || spec.tier === "ssh") {
      return createEscalationRequest({
        kind: "filesystem",
        reason: target
          ? `Filesystem write to "${target}" was blocked inside ${spec.tier} and cannot be escalated to host`
          : `Filesystem operation blocked inside sandbox (${spec.tier}) without target path`,
        blockedTarget: target,
        currentTier: spec.tier,
        requestedTier: spec.tier,
        escalatable: false,
        command,
        toolCallId,
        suggestedSpec: null
      });
    }

    const nextWritable = [...(spec.writablePaths ?? [])];
    if (!nextWritable.includes(target)) {
      nextWritable.push(target);
    }

    return createEscalationRequest({
      kind: "filesystem",
      reason: `Filesystem write to "${target}" was blocked inside sandbox (${spec.tier})`,
      blockedTarget: target,
      currentTier: spec.tier,
      requestedTier: spec.tier,
      escalatable: true,
      command,
      toolCallId,
      suggestedSpec: createSandboxSpec({
        ...spec,
        tier: spec.tier,
        writablePaths: nextWritable
      })
    });
  }

  if (CAPABILITY_DENIAL_RE.test(errText)) {
    return createEscalationRequest({
      kind: "capability",
      reason: `Sandbox confinement (${spec.tier}) denied required OS capability`,
      currentTier: spec.tier,
      requestedTier: spec.tier,
      escalatable: false,
      command,
      toolCallId,
      suggestedSpec: null
    });
  }

  return null;
}

/**
 * `classifySandboxDenial` 的兼容导出别名：根据执行退出码、stderr 与代理阻断记录分析可审批沙箱提权请求。
 */
export function analyzeEscalationFromResult(input) {
  return classifySandboxDenial(input);
}

function buildHostFallbackEnv(baseEnv, spec, proxyPort) {
  const env = buildSanitizedEnv(baseEnv, spec.envPolicy);
  if (proxyPort && (spec.network === "allowlist" || spec.network === "loopback")) {
    Object.assign(env, buildProxyEnv(`http://127.0.0.1:${proxyPort}`));
  }
  return env;
}

function buildInvocationForTier(tier, probe, spec, command, args, options) {
  const tierInfo = probe.byTier?.[tier];
  const baseEnv = options.baseEnv ?? process.env;
  const proxyPort = options.proxyPort ?? null;

  if (tier === "host" || tier === "worktree") {
    const env = buildHostFallbackEnv(baseEnv, spec, proxyPort);
    return {
      mode: "spawn",
      effectiveTier: tier,
      fallbackUsed: false,
      kernelIsolated: false,
      ...resolveNetworkIsolationMetadata({ spec, backend: tier, proxyPort }),
      invocation: {
        command,
        args: [...args],
        env
      }
    };
  }

  if (tier === "os-sandbox") {
    if (!tierInfo?.available) {
      if (!spec.fallbackAllowed) {
        throw new Error(`Requested tier "os-sandbox" unavailable: ${tierInfo?.detail ?? "unknown"}`);
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: tierInfo?.detail ?? "os-sandbox unavailable",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }

    if (tierInfo.engine === "bwrap") {
      const invocation = buildLinuxBwrapInvocation(spec, command, args, {
        bwrapPath: tierInfo.binary ?? "bwrap",
        baseEnv,
        proxyPort
      });
      return {
        mode: "spawn",
        effectiveTier: "os-sandbox",
        fallbackUsed: false,
        kernelIsolated: true,
        networkEnforcedByKernel: invocation.networkEnforcedByKernel,
        networkIsolationMode: invocation.networkIsolationMode,
        invocation
      };
    }
    if (tierInfo.engine === "seatbelt") {
      const invocation = buildMacosSeatbeltInvocation(spec, command, args, {
        sandboxExecPath: tierInfo.binary ?? "/usr/bin/sandbox-exec",
        baseEnv,
        proxyPort
      });
      return {
        mode: "spawn",
        effectiveTier: "os-sandbox",
        fallbackUsed: false,
        kernelIsolated: true,
        networkEnforcedByKernel: invocation.networkEnforcedByKernel,
        networkIsolationMode: invocation.networkIsolationMode,
        invocation
      };
    }

    const isWindowsNativeEngine =
      tierInfo.engine === "windows-restricted-token" || tierInfo.engine === "windows-appcontainer";
    const useNativeWindows =
      options.platform === "win32" &&
      isWindowsNativeEngine &&
      Boolean(tierInfo.binary) &&
      !options.hasCustomSpawn &&
      options.useNativeWindows !== false;

    if (options.platform === "win32" && !useNativeWindows && !options.hasCustomSpawn) {
      if (!spec.fallbackAllowed) {
        throw new Error("Requested tier \"os-sandbox\" requires Windows native sandbox binary");
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: "Windows native sandbox disabled or missing binary; running on host",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }

    const isolatedTmp = options.isolatedTempDir ?? path.join(os.tmpdir(), "equaxis-sbx");
    fs.mkdirSync(isolatedTmp, { recursive: true });
    const windowsAppContainerCapable = Boolean(
      tierInfo.appContainer || tierInfo.networkIsolation || tierInfo.engine === "windows-appcontainer"
    );
    const windowsNetworkIsolated = Boolean(
      useNativeWindows &&
        spec.network === "none" &&
        spec.windowsSandbox?.mode !== "restricted-token" &&
        windowsAppContainerCapable
    );
    const winInv = buildWindowsRestrictedInvocation(spec, command, args, {
      baseEnv,
      isolatedTempDir: isolatedTmp,
      proxyPort,
      engine: windowsNetworkIsolated ? "windows-appcontainer" : (tierInfo.engine ?? "win-restricted"),
      windowsNetworkIsolated
    });

    return {
      mode: useNativeWindows ? "windows-native" : "spawn",
      nativeBinaryPath: tierInfo.binary ?? null,
      isolatedTempDir: isolatedTmp,
      effectiveTier: "os-sandbox",
      fallbackUsed: false,
      kernelIsolated: Boolean(useNativeWindows),
      networkEnforcedByKernel: winInv.networkEnforcedByKernel,
      networkIsolationMode: winInv.networkIsolationMode,
      invocation: winInv
    };
  }

  if (tier === "container") {
    if (!tierInfo?.available) {
      if (!spec.fallbackAllowed) {
        throw new Error(`Requested tier "container" unavailable: ${tierInfo?.detail ?? "unknown"}`);
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: tierInfo?.detail ?? "container unavailable",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }
    if (options.containerSession) {
      return {
        mode: "container-session",
        effectiveTier: "container",
        fallbackUsed: false,
        kernelIsolated: true,
        ...resolveNetworkIsolationMetadata({ spec, backend: "container", proxyPort }),
        invocation: {
          command,
          args: [...args],
          env: buildSanitizedEnv(baseEnv, spec.envPolicy)
        }
      };
    }
    const invocation = buildContainerInvocation(spec, command, args, {
      engine: tierInfo.engine ?? "docker",
      baseEnv,
      proxyPort
    });
    return {
      mode: "spawn",
      effectiveTier: "container",
      fallbackUsed: false,
      kernelIsolated: true,
      networkEnforcedByKernel: invocation.networkEnforcedByKernel,
      networkIsolationMode: invocation.networkIsolationMode,
      invocation
    };
  }

  if (tier === "ssh") {
    if (!tierInfo?.available) {
      if (!spec.fallbackAllowed) {
        throw new Error(`Requested tier "ssh" unavailable: ${tierInfo?.detail ?? "unknown"}`);
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: tierInfo?.detail ?? "ssh unavailable",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }
    return {
      mode: "spawn",
      effectiveTier: "ssh",
      fallbackUsed: false,
      kernelIsolated: false,
      ...resolveNetworkIsolationMetadata({ spec, backend: "ssh", proxyPort }),
      invocation: buildSshInvocation(spec, command, args, {
        platform: options.platform,
        sshPath: tierInfo.binary ?? "ssh",
        baseEnv,
        rawCommand: Boolean(options.rawCommand)
      })
    };
  }

  throw new Error(`Unsupported sandbox tier: ${tier}`);
}

/**
 * 完整执行管道：校验 SandboxSpec -> 按需启动/复用过滤代理 -> 编译 5 级隔离层 -> 受追踪进程流式执行与超时/取消熔断 -> 阻断检测产出 EscalationRequest。
 */
export async function executeInSandbox(
  spec,
  {
    command,
    args = [],
    rawCommand = false,
    onData,
    spawnImpl,
    probeImpl = probeSandboxEnvironments,
    probe,
    proxy = null,
    containerSession = null,
    enableNetworkProxy = true,
    useNativeWindows = true,
    nativeBinaryPath,
    repoRoot,
    sshConfigPath,
    platform = process.platform,
    execFileImpl,
    existsSyncImpl,
    baseEnv = process.env,
    signal,
    toolCallId
  } = {}
) {
  const check = validateSandboxSpec(spec);
  if (!check.ok) {
    throw new Error(`Invalid SandboxSpec: ${check.errors.join("; ")}`);
  }
  if (!String(command ?? "").trim()) {
    throw new Error("executeInSandbox: command is required");
  }

  const effectiveProbe = probe ?? await probeImpl({
    platform,
    env: baseEnv,
    execFileImpl,
    existsSyncImpl,
    nativeBinaryPath,
    repoRoot,
    sshConfigPath
  });

  // 按需创建临时本地代理（当外部未传入会话代理且处于 allowlist 隔离策略时）
  let ownedProxy = null;
  let activeProxy = proxy;
  if (
    !activeProxy &&
    enableNetworkProxy &&
    spec.network === "allowlist" &&
    spec.tier !== "ssh"
  ) {
    ownedProxy = createNetworkFilterProxy({
      policy: spec.network,
      allowedHosts: spec.allowedHosts
    });
    await ownedProxy.start();
    activeProxy = ownedProxy;
  }

  const denialWindowStartMs = Date.now();
  const denialStartId = activeProxy?.lastDenialId ?? 0;
  let ownedTempDir = null;
  if (spec.tier === "os-sandbox" && platform === "win32") {
    ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-"));
  }

  try {
    const resolved = buildInvocationForTier(spec.tier, effectiveProbe, spec, command, args, {
      baseEnv,
      platform,
      proxyPort: activeProxy?.port ?? null,
      isolatedTempDir: ownedTempDir,
      containerSession,
      rawCommand,
      hasCustomSpawn: typeof spawnImpl === "function",
      useNativeWindows
    });
    const { mode, invocation, effectiveTier, fallbackUsed, fallbackReason } = resolved;

    const startMs = Date.now();
    let runOutcome;

    if (mode === "container-session" && containerSession) {
      runOutcome = await containerSession.exec(command, args, {
        cwd: spec.cwd,
        env: invocation.env,
        timeoutMs: spec.timeoutMs,
        signal,
        onData,
        baseEnv
      });
    } else if (mode === "windows-native" && resolved.nativeBinaryPath) {
      runOutcome = await execInWindowsNativeSandbox(spec, invocation.command, invocation.args, {
        binaryPath: resolved.nativeBinaryPath,
        env: invocation.env,
        isolatedTempDir: resolved.isolatedTempDir,
        onData,
        signal,
        spawnImpl: spawnImpl ?? spawn
      });
    } else {
      const activeSpawn = spawnImpl ?? spawn;
      runOutcome = await new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;

        const child = spawnTracked({
          command: invocation.command,
          args: invocation.args,
          options: {
            cwd: spec.cwd,
            env: invocation.env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: platform !== "win32",
            windowsHide: true
          },
          label: `sandbox:${effectiveTier}`,
          spawnImpl: activeSpawn
        });

        let stdout = "";
        let stderr = "";

        const cleanupListeners = () => {
          clearTimeout(timer);
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          if (child?.pid) {
            void killProcessTree(child.pid, { platform }).catch(() => {});
          }
        }, spec.timeoutMs);
        timer.unref?.();

        const onAbort = () => {
          aborted = true;
          if (child?.pid) {
            void killProcessTree(child.pid, { platform }).catch(() => {});
          }
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");

        child.stdout?.on?.("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          stdout += stdoutDecoder.write(buf);
          if (typeof onData === "function") onData(buf);
        });

        child.stderr?.on?.("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          stderr += stderrDecoder.write(buf);
          if (typeof onData === "function") onData(buf);
        });

        child.once?.("error", (err) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          reject(err);
        });

        child.once?.("close", (code, sig) => {
          if (settled) return;
          settled = true;
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();
          cleanupListeners();
          resolve({
            exitCode: typeof code === "number" ? code : 1,
            signal: sig ?? null,
            timedOut,
            aborted,
            durationMs: Date.now() - startMs,
            stdout,
            stderr
          });
        });
      });
    }

    const proxyDenials = activeProxy
      ? activeProxy.drainDenials({ sinceMs: denialWindowStartMs, sinceId: denialStartId })
      : [];

    const escalation = !runOutcome.timedOut && !runOutcome.aborted
      ? classifySandboxDenial({
          exitCode: runOutcome.exitCode,
          stderr: runOutcome.stderr,
          spec,
          command: [command, ...args].join(" ").trim(),
          toolCallId,
          proxyDenials
        })
      : null;

    const effectiveKernelIsolated = runOutcome.kernelIsolated ?? resolved.kernelIsolated;
    const effectiveNetworkEnforcedByKernel =
      runOutcome.networkEnforcedByKernel ?? Boolean(resolved.networkEnforcedByKernel);
    const effectiveNetworkIsolationMode =
      runOutcome.networkIsolationMode ?? resolved.networkIsolationMode;

    return {
      ok: runOutcome.exitCode === 0 && !runOutcome.timedOut && !runOutcome.aborted,
      exitCode: runOutcome.exitCode,
      signal: runOutcome.signal ?? null,
      timedOut: Boolean(runOutcome.timedOut),
      aborted: Boolean(runOutcome.aborted),
      durationMs: runOutcome.durationMs,
      stdout: runOutcome.stdout,
      stderr: runOutcome.stderr,
      requestedTier: spec.tier,
      effectiveTier,
      fallbackUsed: Boolean(fallbackUsed),
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(effectiveKernelIsolated !== undefined ? { kernelIsolated: effectiveKernelIsolated } : {}),
      networkEnforcedByKernel: Boolean(effectiveNetworkEnforcedByKernel),
      networkIsolationMode: effectiveNetworkIsolationMode,
      ...(runOutcome.engine ? { engine: runOutcome.engine } : {}),
      tierRank: isolationTierRank(effectiveTier),
      proxyDenials,
      blockedBySandbox: Boolean(escalation),
      escalation
    };
  } finally {
    if (ownedTempDir) {
      try {
        fs.rmSync(ownedTempDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
    if (ownedProxy) {
      await ownedProxy.close();
    }
  }
}
