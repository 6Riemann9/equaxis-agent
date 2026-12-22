import net from "node:net";
import path from "node:path";
import { createEscalationRequest, createSandboxSpec } from "#protocol/sandbox-spec";
import { isLoopbackHost, isPrivateOrReservedIp, isTunFakeIp } from "./ip-policy.mjs";

const FILESYSTEM_DENIAL_RE =
  /(?:EROFS|EACCES|EPERM|Read-only file system|Permission denied|Operation not permitted|deny\(\d+\)\s+file-write|read-only filesystem|Access is denied|拒绝访问|UnauthorizedAccessException|ERROR_ACCESS_DENIED)/i;
const SPAWN_EPERM_RE =
  /(?:Error:\s*spawn(?:Sync)?\b.*\bEPERM\b|\bspawnSync\b.*\bEPERM\b|\bsyscall:\s*['"]spawn['"])/i;
const NETWORK_DENIAL_RE =
  /(?:ENETUNREACH|EAI_AGAIN|ECONNREFUSED|WSAEACCES|connect EACCES|access a socket in a way forbidden|访问套接字|SocketException|network-outbound|Operation not permitted.*(?:socket|connect)|X-Equaxis-Sandbox-Deny|403 Forbidden)/i;
const PROXY_DENIAL_RE =
  /(?:X-Equaxis-Sandbox-Deny|HOST_NOT_ALLOWED|PRIVATE_IP_BLOCKED|TUN_FAKE_IP_BLOCKED|is not in sandbox allowedHosts|403 Forbidden|502 Bad Gateway|HTTP(?:\/\d(?:\.\d)?)?\s+(?:code\s+)?(?:403|502)\b|(?:proxy|CONNECT).{0,40}\b(?:403|502)\b|\b(?:403|502)\b.{0,40}proxy)/i;
const CAPABILITY_DENIAL_RE =
  /(?:bwrap:|sandbox-exec:|docker:|podman:|ssh:|equaxis-native:).*(?:denied|operation not permitted|read-only|capability)/i;
const PRIMARY_NON_NETWORK_FATAL_RE =
  /(?:Error:\s*spawn(?:Sync)?\s+|spawnSync\s+.*\bEPERM\b|errno:\s*-4048\b|syscall:\s*['"]spawn['"]|AssertionError|ERR_ASSERTION|SyntaxError:|ReferenceError:|ParserError|IncompleteParseException|Cannot find module|ENOENT:\s*no such file|✖\s+failing tests:|test result:\s*FAILED|\berror\[E\d{4}\])/i;
const NETWORK_CONTEXT_SIGNAL_RE =
  /(?:TUN_FAKE_IP_BLOCKED|PRIVATE_IP_BLOCKED|HOST_NOT_ALLOWED|ECONNRESET|ENOTFOUND|ETIMEDOUT|fetch failed|unable to access|socket hang up|ERR_PROXY|network error)/i;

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

function isNonEscalatePrivateTarget(hostHint) {
  if (!hostHint) return false;
  if (isLoopbackHost(hostHint)) return true;
  if (net.isIP(hostHint) !== 0) return isPrivateOrReservedIp(hostHint);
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

function shouldIgnoreIncidentalProxyDenials(proxyDenials, { command, stderr, stdout }) {
  const combinedOutput = [stderr, stdout].filter(Boolean).join("\n");
  if (!combinedOutput.trim()) return false;

  const hasNetworkSignal =
    NETWORK_DENIAL_RE.test(combinedOutput) ||
    PROXY_DENIAL_RE.test(combinedOutput) ||
    NETWORK_CONTEXT_SIGNAL_RE.test(combinedOutput);
  if (hasNetworkSignal) return false;

  const cmdLower = String(command ?? "").toLowerCase();
  const outLower = combinedOutput.toLowerCase();
  const referencesDeniedTarget = proxyDenials.some((d) => {
    const host = String(d?.host ?? "").trim().toLowerCase();
    const ip = String(d?.resolvedIp ?? "").trim().toLowerCase();
    return (
      (host && (cmdLower.includes(host) || outLower.includes(host))) ||
      (ip && (cmdLower.includes(ip) || outLower.includes(ip)))
    );
  });
  if (referencesDeniedTarget) return false;

  // 若主输出包含明确的非网络致命错误（如 spawn EPERM、单测断言失败、语法错误等），
  // 则后台附带被拒请求（如 npm 后台检查更新）不得覆写劫持核心退出归因。
  if (PRIMARY_NON_NETWORK_FATAL_RE.test(combinedOutput)) {
    return true;
  }

  return Boolean(String(stderr ?? "").trim());
}

/**
 * 识别沙箱阻断信号并生成结构化 EscalationRequest（供上层人工审批后用 suggestedSpec 重试）。
 * 受保护路径（.env/.git）与私有 IP SSRF 阻断强制标记 `escalatable: false`。
 */
export function classifySandboxDenial({
  exitCode,
  stderr = "",
  stdout = "",
  spec,
  command = "",
  toolCallId,
  proxyDenials = []
}) {
  if (exitCode === 0) return null;

  // 1. 优先消费来自本地 NetworkFilterProxy 的结构化拒绝记录，但避免后台无关请求覆盖主退出错误
  if (
    Array.isArray(proxyDenials) &&
    proxyDenials.length > 0 &&
    !shouldIgnoreIncidentalProxyDenials(proxyDenials, { command, stderr, stdout })
  ) {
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

    const fakeIpBlock = proxyDenials.find((d) => d?.code === "TUN_FAKE_IP_BLOCKED");
    if (fakeIpBlock) {
      return createEscalationRequest({
        kind: "network",
        reason:
          fakeIpBlock.reason ||
          `Blocked local proxy TUN Fake-IP (198.18.0.0/15) for ${fakeIpBlock.target}; distinct from private/metadata SSRF`,
        blockedTarget: fakeIpBlock.target || fakeIpBlock.host,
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
    const normalizedBlockedHost = blockedHost.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    const resolvedIp = String(latest.resolvedIp ?? "").trim();
    const isNonEscalateDenial =
      latest?.code === "DNS_FAILED" ||
      Boolean(
        (normalizedBlockedHost && (isTunFakeIp(normalizedBlockedHost) || isNonEscalatePrivateTarget(normalizedBlockedHost))) ||
        (resolvedIp && (isTunFakeIp(resolvedIp) || isNonEscalatePrivateTarget(resolvedIp)))
      );
    if (isNonEscalateDenial) {
      return createEscalationRequest({
        kind: "network",
        reason:
          latest.reason ||
          (latest?.code === "DNS_FAILED"
            ? `DNS lookup failed for "${blockedHost || latest.target || "unknown"}"`
            : `Blocked non-escalatable network target "${blockedHost || latest.target}"`),
        blockedTarget: latest.target || blockedHost,
        currentTier: spec.tier,
        requestedTier: spec.tier,
        escalatable: false,
        command,
        toolCallId,
        suggestedSpec: null
      });
    }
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
    const hasExplicitFakeIpBlock = /\bTUN_FAKE_IP_BLOCKED\b/i.test(errText) || (hostHint && isTunFakeIp(hostHint));
    if (hasExplicitFakeIpBlock) {
      return createEscalationRequest({
        kind: "network",
        reason: `Blocked local proxy TUN Fake-IP "${hostHint || "198.18.0.0/15"}" (distinct from private/metadata SSRF)`,
        blockedTarget: hostHint ?? undefined,
        currentTier: spec.tier,
        requestedTier: spec.tier,
        escalatable: false,
        command,
        toolCallId,
        suggestedSpec: null
      });
    }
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
      suggestedSpec: canEscalateNet
        ? createSandboxSpec({
            ...spec,
            network: "allowlist",
            allowedHosts: [...new Set([...(spec.allowedHosts ?? []), hostHint])]
          })
        : null
    });
  }

  const isSpawnEpermOnly =
    SPAWN_EPERM_RE.test(errText) &&
    !/(?:open|unlink|mkdir|write|stat|rename|chmod|rmdir|create|read-only|Access is denied|拒绝访问|EROFS|EACCES)/i.test(
      errText
    );

  if (!isSpawnEpermOnly && FILESYSTEM_DENIAL_RE.test(errText)) {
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
