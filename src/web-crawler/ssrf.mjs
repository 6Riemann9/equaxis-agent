import dns from "node:dns/promises";
import net from "node:net";
import { isPrivateOrReservedIp } from "#sandbox/network-proxy";

const BLOCKED_METADATA_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.tencentyun.com",
  "instance-data"
]);

function parseIpv4Part(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part.slice(1), 8);
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) return Number(part);
  return null;
}

function parseIpv4Bytes(address) {
  const raw = String(address ?? "").trim();
  if (!raw || /\s/.test(raw)) return null;
  const trimmed = raw.endsWith(".") && raw.length > 1 && !raw.endsWith("..") ? raw.slice(0, -1) : raw;
  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => !p)) return null;
  const nums = parts.map(parseIpv4Part);
  if (nums.some((n) => n === null || !Number.isSafeInteger(n) || n < 0)) return null;

  if (nums.length === 1) {
    const val = nums[0];
    if (val > 0xffffffff) return null;
    return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
  }
  if (nums.length === 2) {
    const [a, b] = nums;
    if (a > 0xff || b > 0xffffff) return null;
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }
  if (nums.length === 3) {
    const [a, b, c] = nums;
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }
  if (nums.some((n) => n > 0xff)) return null;
  return nums;
}

/**
 * 校验 IP 地址是否属于私网、保留段或元数据地址：
 * 先规范化 hex/octal/integer 等非规范 IPv4 形态，再统一复用 #sandbox/network-proxy 判定。
 */
export function isBlockedIpAddress(address) {
  const raw = String(address ?? "").trim();
  if (!raw) return true;
  const ipv4Bytes = parseIpv4Bytes(raw);
  if (ipv4Bytes) {
    return isPrivateOrReservedIp(ipv4Bytes.join("."));
  }
  if (net.isIPv6(raw)) {
    return isPrivateOrReservedIp(raw);
  }
  return true;
}

/**
 * 识别常见本机代理 TUN/Fake-IP 虚拟段（198.18.0.0/15，RFC 2544）。
 * 仅对非 IP 字面量且非内网名的外网域名 DNS 解析结果按开关放行；URL 字面量 IP 仍一律按私网拦截。
 */
export function isTunFakeIpAddress(address) {
  const bytes = parseIpv4Bytes(String(address ?? "").trim());
  if (!bytes) return false;
  return bytes[0] === 198 && (bytes[1] === 18 || bytes[1] === 19);
}

function isBlockedHostname(hostname) {
  const raw = String(hostname ?? "").toLowerCase();
  if (!raw || raw.includes("%") || /\s/.test(raw)) return true;
  const normalized = raw.replace(/\.+$/, "");
  if (!normalized) return true;
  return BLOCKED_METADATA_HOSTS.has(normalized) ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".localdomain") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".home.arpa");
}

function normalizeTunFakeIpOption(value) {
  if (value === undefined || value === null) {
    return process.env.EQUAXIS_WEB_BLOCK_TUN_FAKE_IP === "1" ? "off" : "dns";
  }
  if (value === true) return "dns";
  if (value === false) return "off";
  if (typeof value === "string") {
    const low = value.trim().toLowerCase();
    if (low === "off" || low === "false" || low === "0") return "off";
    if (low === "all") return "all";
    if (low === "dns" || low === "true" || low === "1") return "dns";
  }
  return "off";
}

/**
 * 校验目标 URL 的协议、凭据、本地域名、端口及字面量 IP 安全性，供直连与代理路径共用。
 */
export function assertSafeUrlSyntaxAndHost(rawUrl, options = {}) {
  const parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Only http and https URLs are supported: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  if (isBlockedHostname(hostname)) {
    throw new Error(`Blocked local hostname: ${hostname}`);
  }

  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid URL port: ${parsed.port}`);
  }

  const fakeIpMode = normalizeTunFakeIpOption(options.allowTunFakeIp);
  const directIpVersion = net.isIP(hostname);
  const flexibleIpv4 = parseIpv4Bytes(hostname);
  const literalFakeIpAllowed = fakeIpMode === "all" && isTunFakeIpAddress(hostname);
  if ((directIpVersion || flexibleIpv4) && !literalFakeIpAllowed && isBlockedIpAddress(hostname)) {
    throw new Error(`Blocked private or reserved network address: ${hostname}`);
  }

  return { url: parsed, hostname, port, directIpVersion, flexibleIpv4 };
}

/**
 * 执行完整协议、凭据、本地域名、非规范 IPv4/IPv6 与 DNS 解析校验，
 * 返回固定可用于连接阶段 Pinning 的目标信息 `{ url, hostname, port, pinnedAddresses }`。
 */
export async function resolveAndPinUrl(rawUrl, options = {}) {
  const { url: parsed, hostname, port, directIpVersion, flexibleIpv4 } = assertSafeUrlSyntaxAndHost(rawUrl, options);

  if (directIpVersion || flexibleIpv4) {
    const pinnedAddresses = flexibleIpv4
      ? [{ address: flexibleIpv4.join("."), family: 4 }]
      : [{ address: hostname, family: directIpVersion }];
    return { url: parsed, hostname, port, pinnedAddresses };
  }

  const addresses = await (options.resolveHost ?? dns.lookup)(hostname, { all: true, verbatim: false });
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for host: ${hostname}`);
  }

  const fakeIpMode = normalizeTunFakeIpOption(options.allowTunFakeIp);
  const allowDnsFakeIp = fakeIpMode === "dns" || fakeIpMode === "all";
  const normalizedHost = hostname.toLowerCase().replace(/\.+$/, "");
  const isFqdn = normalizedHost.includes(".");

  const pinnedAddresses = [];
  for (const entry of addresses) {
    const rawAddr = String(entry?.address ?? "").trim();
    const tunFakeIpAllowed = Boolean(allowDnsFakeIp && isFqdn && rawAddr && isTunFakeIpAddress(rawAddr));
    if (!rawAddr || (!tunFakeIpAllowed && isBlockedIpAddress(rawAddr))) {
      throw new Error(`Blocked private or reserved network address: ${hostname} -> ${entry?.address ?? "invalid"}`);
    }
    const normalizedIpv4 = parseIpv4Bytes(rawAddr);
    const address = normalizedIpv4 ? normalizedIpv4.join(".") : rawAddr;
    const family = normalizedIpv4
      ? 4
      : (entry?.family === 4 || entry?.family === 6 ? entry.family : (net.isIP(address) || 4));
    pinnedAddresses.push({ address, family });
  }

  return { url: parsed, hostname, port, pinnedAddresses };
}

/**
 * 校验目标 URL 是否允许抓取，复用 resolveAndPinUrl 并保持返回 URL 对象。
 */
export async function assertUrlAllowed(url, options = {}) {
  const pinned = await resolveAndPinUrl(url, options);
  return pinned.url;
}

export function normalizeVisitUrl(rawUrl) {
  const parsed = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl));
  parsed.hash = "";
  return parsed;
}
