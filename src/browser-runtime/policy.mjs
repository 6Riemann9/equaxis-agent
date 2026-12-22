import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const VALID_BROWSER_MODES = new Set(["managed", "cdp", "disabled"]);

export function defaultBrowserProfileDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".equaxis", "browser-profile");
}

export const DEFAULT_BROWSER_CONFIG = Object.freeze({
  mode: "managed",
  executablePath: "",
  cdpEndpoint: "http://127.0.0.1:9222",
  headless: false,
  persistProfile: true,
  profileDir: defaultBrowserProfileDir(),
  allowLocalhost: true,
  allowedDomains: Object.freeze([]),
  blockedDomains: Object.freeze([]),
  useSystemProxy: true,
  timeoutMs: 15000,
  viewportWidth: 1280,
  viewportHeight: 800
});

export function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizeHostname(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
}

function parseMappedIpv4(host) {
  if (!host.startsWith("::ffff:")) return null;
  const tail = host.slice("::ffff:".length);
  if (net.isIPv4(tail)) return tail.split(".").map(Number);
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isUnspecifiedHostname(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return false;
  if (host === "0.0.0.0" || host === "::" || host === "0:0:0:0:0:0:0:0") return true;
  if (net.isIPv6(host) && /^(?:0+:){7}0+$/.test(host)) return true;
  const mapped = parseMappedIpv4(host);
  if (mapped && mapped[0] === 0 && mapped[1] === 0 && mapped[2] === 0 && mapped[3] === 0) return true;
  return false;
}

export function isLoopbackHostname(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost")) return true;
  if (net.isIPv4(host) && host.startsWith("127.")) return true;
  const mapped = parseMappedIpv4(host);
  if (mapped && mapped[0] === 127) return true;
  return false;
}

/**
 * 校验并规范化域名匹配规则（支持精确域名与 `*.domain.tld` 通配）。
 */
export function validateDomainRule(rawRule) {
  if (typeof rawRule !== "string" || rawRule.includes("\0")) {
    throw new Error("Domain rule must be a string without null bytes");
  }
  const trimmed = rawRule.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed) {
    throw new Error("Domain rule cannot be empty");
  }
  if (/[\s/?#@\\:]/.test(trimmed) && !trimmed.startsWith("[")) {
    throw new Error(`Invalid domain rule "${rawRule}" (must be host or *.domain without scheme/path/port)`);
  }
  if (trimmed === "*" || trimmed === "*.") {
    throw new Error(`Domain rule "${rawRule}" is too broad`);
  }
  const hostPart = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed;
  if (!hostPart || hostPart.includes("*")) {
    throw new Error(`Invalid wildcard in domain rule "${rawRule}"`);
  }
  const cleanHost = normalizeHostname(hostPart);
  if (!/^[a-z0-9.-]+$/.test(cleanHost) && !net.isIP(cleanHost)) {
    throw new Error(`Invalid characters in domain rule "${rawRule}"`);
  }
  return trimmed.startsWith("*.") ? `*.${cleanHost}` : cleanHost;
}

export function domainMatchesRule(hostname, rawRule) {
  const host = normalizeHostname(hostname);
  const rule = String(rawRule ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!host || !rule) return false;
  if (rule.startsWith("*.")) {
    const suffix = normalizeHostname(rule.slice(2));
    return Boolean(suffix) && (host === suffix || host.endsWith(`.${suffix}`));
  }
  return host === normalizeHostname(rule);
}

/**
 * 按浏览器安全策略校验目标 URL：仅允许 HTTP/HTTPS，拦截凭据与黑名单/白名单违规访问。
 */
export function validateBrowserUrl(rawUrl, policy = {}) {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new Error("Browser URL must be a clean non-empty HTTP/HTTPS URL");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid browser URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported browser URL protocol "${parsed.protocol}" (only http/https allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Browser URLs containing embedded credentials are blocked");
  }

  const host = normalizeHostname(parsed.hostname);
  const blockedDomains = Array.isArray(policy.blockedDomains) ? policy.blockedDomains : [];
  for (const rule of blockedDomains) {
    if (domainMatchesRule(host, rule)) {
      throw new Error(`URL blocked by blockedDomains policy (${rule}): ${parsed.hostname}`);
    }
  }

  if (isLoopbackHostname(host) || isUnspecifiedHostname(host)) {
    if (policy.allowLocalhost === false) {
      throw new Error(`Loopback / localhost navigation is disabled by browser policy: ${parsed.hostname}`);
    }
    return parsed.toString();
  }

  const allowedDomains = Array.isArray(policy.allowedDomains)
    ? policy.allowedDomains.map((d) => String(d).trim()).filter(Boolean)
    : [];
  if (allowedDomains.length > 0) {
    const allowed = allowedDomains.some((rule) => domainMatchesRule(host, rule));
    if (!allowed) {
      throw new Error(`Domain "${parsed.hostname}" is not permitted by browser allowedDomains allowlist`);
    }
  }

  return parsed.toString();
}

/**
 * 强校验 CDP 端点，仅允许本机 loopback 地址（防连接远程未授权浏览器调试端口）。
 */
export function validateCdpEndpoint(rawEndpoint) {
  const raw = typeof rawEndpoint === "string" ? rawEndpoint.trim() : "";
  if (!raw || /[\s\0]/.test(raw)) {
    throw new Error("CDP endpoint cannot be empty or contain whitespace");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid CDP endpoint URL: ${raw}`);
  }
  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:" &&
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:"
  ) {
    throw new Error(`Unsupported CDP protocol "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("CDP endpoint cannot contain embedded credentials");
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error(`CDP endpoint must bind to loopback (127.0.0.1 / localhost / ::1), got "${parsed.hostname}"`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function toHttpOriginFromCdp(cdpEndpoint) {
  const parsed = new URL(validateCdpEndpoint(cdpEndpoint));
  const proto = parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https:" : "http:";
  return `${proto}//${parsed.host}`;
}

export function sanitizeBrowserConfig(raw = {}, base = DEFAULT_BROWSER_CONFIG) {
  const mode = VALID_BROWSER_MODES.has(raw.mode) ? raw.mode : base.mode;
  let cdpEndpoint = base.cdpEndpoint;
  if (typeof raw.cdpEndpoint === "string" && raw.cdpEndpoint.trim()) {
    cdpEndpoint = validateCdpEndpoint(raw.cdpEndpoint);
  }
  const executablePath =
    typeof raw.executablePath === "string" && !raw.executablePath.includes("\0")
      ? raw.executablePath.trim().slice(0, 512)
      : base.executablePath;

  const allowedDomains = Array.isArray(raw.allowedDomains)
    ? [...new Set(raw.allowedDomains.map((r) => validateDomainRule(String(r))))]
    : [...base.allowedDomains];
  const blockedDomains = Array.isArray(raw.blockedDomains)
    ? [...new Set(raw.blockedDomains.map((r) => validateDomainRule(String(r))))]
    : [...base.blockedDomains];

  let profileDir = base.profileDir;
  if (typeof raw.profileDir === "string" && raw.profileDir.trim() && !raw.profileDir.includes("\0")) {
    profileDir = path.resolve(raw.profileDir.trim().slice(0, 512));
  }

  return {
    mode,
    executablePath,
    cdpEndpoint,
    headless: typeof raw.headless === "boolean" ? raw.headless : base.headless,
    persistProfile: typeof raw.persistProfile === "boolean" ? raw.persistProfile : base.persistProfile,
    profileDir,
    allowLocalhost: typeof raw.allowLocalhost === "boolean" ? raw.allowLocalhost : base.allowLocalhost,
    allowedDomains,
    blockedDomains,
    useSystemProxy: typeof raw.useSystemProxy === "boolean" ? raw.useSystemProxy : base.useSystemProxy,
    timeoutMs: clampInt(raw.timeoutMs, 3000, 120000, base.timeoutMs),
    viewportWidth: clampInt(raw.viewportWidth, 320, 3840, base.viewportWidth),
    viewportHeight: clampInt(raw.viewportHeight, 240, 2160, base.viewportHeight)
  };
}

function normalizePathKey(targetPath) {
  const resolved = path.resolve(String(targetPath ?? ""));
  const root = path.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function resolveCanonicalOrAbs(targetPath) {
  const resolved = path.resolve(String(targetPath ?? ""));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 目标目录尚不存在时向上回溯最近存在祖先的真实路径，防 symlink 穿透
    let probe = resolved;
    const suffix = [];
    while (true) {
      const parent = path.dirname(probe);
      suffix.unshift(path.basename(probe));
      if (parent === probe) break;
      probe = parent;
      try {
        const realParent = fs.realpathSync.native(probe);
        return path.resolve(realParent, ...suffix);
      } catch {
        // catch-ok: 继续回溯上层祖先直至找到已存在目录
      }
    }
    return resolved;
  }
}

function isInsideStrictRoot(parentDir, childDir) {
  const rel = path.relative(normalizePathKey(parentDir), normalizePathKey(childDir));
  return Boolean(rel) && rel !== "." && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 清理托管浏览器的用户数据目录（跨平台大小写折叠与 realpath 校验，拒绝根目录、主目录、symlink 及受管范围外目录）。
 */
export async function clearManagedBrowserProfile(profileDir, options = {}) {
  const raw = String(profileDir ?? "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error(`Refusing to clear unsafe browser profile path: ${profileDir}`);
  }
  const target = path.resolve(raw);
  const canonicalTarget = resolveCanonicalOrAbs(target);
  const targetKey = normalizePathKey(target);
  const canonicalKey = normalizePathKey(canonicalTarget);

  const homeDir = path.resolve(os.homedir());
  const canonicalHome = resolveCanonicalOrAbs(homeDir);
  const rootDir = path.parse(target).root;
  const canonicalRoot = path.parse(canonicalTarget).root;

  if (
    targetKey === normalizePathKey(rootDir) ||
    canonicalKey === normalizePathKey(canonicalRoot) ||
    targetKey === normalizePathKey(homeDir) ||
    canonicalKey === normalizePathKey(canonicalHome) ||
    path.dirname(canonicalTarget) === canonicalTarget
  ) {
    throw new Error(`Refusing to clear unsafe browser profile path: ${profileDir}`);
  }

  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing to clear symbolic link or junction browser profile path: ${profileDir}`);
    }
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      // catch-ok: 目标目录尚不存在时无需检测符号链接
    } else {
      throw err;
    }
  }

  const allowedExactDirs = Array.isArray(options.allowedDirs)
    ? options.allowedDirs.filter(Boolean).map((d) => normalizePathKey(resolveCanonicalOrAbs(d)))
    : [];
  const allowedParentsRaw = [
    ...(options.allowedParentDir ? [options.allowedParentDir] : []),
    ...(Array.isArray(options.allowedParentDirs) ? options.allowedParentDirs : [])
  ].filter(Boolean);
  const matchesExactAllowed = allowedExactDirs.includes(canonicalKey);
  if (!matchesExactAllowed) {
    if (allowedParentsRaw.length > 0) {
      const parentCanonicals = allowedParentsRaw.map((p) => resolveCanonicalOrAbs(p));
      const insideAnyParent = parentCanonicals.some((parentCanonical) =>
        isInsideStrictRoot(parentCanonical, canonicalTarget)
      );
      if (!insideAnyParent) {
        throw new Error(`Browser profile path must be inside ${parentCanonicals[0]}: ${target}`);
      }
    } else if (allowedExactDirs.length > 0) {
      throw new Error(`Browser profile path is outside managed Equaxis profile directories: ${target}`);
    }
  }

  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
  fs.mkdirSync(target, { recursive: true });
  return { cleared: true, profileDir: target };
}
