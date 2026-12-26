import dns from "node:dns/promises";
import net from "node:net";
import {
  AutoUpdaterError,
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  DEFAULT_TRUSTED_UPDATE_HOSTS,
  type DnsAddressRecord,
  type FetchLikeFn,
  type ResolveHostFn,
  type TrustedOriginOptions
} from "./types.js";

const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function parseFlexibleIpv4(raw: string): [number, number, number, number] | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => !p)) return null;
  const nums: number[] = [];
  for (const part of parts) {
    let val: number;
    if (/^0x[0-9a-f]+$/i.test(part)) val = Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) val = Number.parseInt(part.slice(1), 8);
    else if (/^(?:0|[1-9][0-9]*)$/.test(part)) val = Number(part);
    else return null;
    if (!Number.isSafeInteger(val) || val < 0) return null;
    nums.push(val);
  }
  if (nums.length === 1) {
    const v = nums[0];
    if (v > 0xffffffff) return null;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }
  if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    return [nums[0], (nums[1] >>> 16) & 0xff, (nums[1] >>> 8) & 0xff, nums[1] & 0xff];
  }
  if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    return [nums[0], nums[1], (nums[2] >>> 8) & 0xff, nums[2] & 0xff];
  }
  if (nums.some((n) => n > 0xff)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isBlockedIpv4Bytes(bytes: [number, number, number, number]): boolean {
  const [a, b] = bytes;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // link-local & AWS/Azure/GCP metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT & Alibaba metadata 100.100.100.200
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6Words(address: string): number[] | null {
  const clean = address.trim().toLowerCase();
  if (!clean || clean.includes("%") || !net.isIPv6(clean)) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseFlexibleIpv4(tok);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        out.push(Number.parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * 判断 IP 是否属于私网、回环、链路本地、云元数据或隧道保留地址（fail-closed）。
 */
export function isPrivateOrReservedIp(rawAddress: string): boolean {
  const addr = String(rawAddress ?? "").trim();
  if (!addr) return true;
  const ipv4 = parseFlexibleIpv4(addr);
  if (ipv4) {
    return isBlockedIpv4Bytes(ipv4);
  }
  const words = expandIpv6Words(addr);
  if (!words) return true;

  const allZero = words.every((w) => w === 0);
  if (allZero) return true; // ::
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true; // ::1
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (incl. fd00:ec2::254)
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((words[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true; // 100::/64 discard-only (RFC 6666)
  if ((words[0] & 0xff00) === 0xff00) return true; // multicast

  // IPv4-mapped ::ffff:a.b.c.d、IPv4-translated ::ffff:0:a.b.c.d 及已废弃 IPv4-compatible ::/96
  const is4in6 =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    ((words[4] === 0 && words[5] === 0xffff) ||
      (words[4] === 0xffff && words[5] === 0) ||
      (words[4] === 0 && words[5] === 0));
  if (is4in6) {
    return isBlockedIpv4Bytes([
      (words[6] >>> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >>> 8) & 0xff,
      words[7] & 0xff
    ]);
  }
  // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48 (RFC 8215)
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0x0001) {
    return true;
  }
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    return isBlockedIpv4Bytes([
      (words[6] >>> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >>> 8) & 0xff,
      words[7] & 0xff
    ]);
  }
  // 6to4 2002::/16 & Teredo 2001::/32
  if (words[0] === 0x2002) {
    return isBlockedIpv4Bytes([
      (words[1] >>> 8) & 0xff,
      words[1] & 0xff,
      (words[2] >>> 8) & 0xff,
      words[2] & 0xff
    ]);
  }
  if (words[0] === 0x2001 && words[1] === 0x0000) {
    return true;
  }
  return false;
}

/**
 * 校验更新 URL 必须为可信 HTTPS + GitHub Releases 源，阻断降级 HTTP、本地地址、私网 IP 与跨仓投毒。
 */
export function validateTrustedUpdateUrl(rawUrl: string, options: TrustedOriginOptions = {}): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new AutoUpdaterError("ERR_UNTRUSTED_ORIGIN", "更新 URL 不能为空");
  }
  if (/[\u0000-\u001f\u007f\s]/.test(rawUrl)) {
    throw new AutoUpdaterError("ERR_UNTRUSTED_ORIGIN", "更新 URL 包含非法空白或控制字符");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AutoUpdaterError("ERR_UNTRUSTED_ORIGIN", `无法解析更新 URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "https:") {
    throw new AutoUpdaterError(
      "ERR_UNTRUSTED_ORIGIN",
      `仅允许 HTTPS 更新协议，已拒绝 "${parsed.protocol}"`
    );
  }
  if (parsed.username || parsed.password) {
    throw new AutoUpdaterError("ERR_UNTRUSTED_ORIGIN", "更新 URL 禁止嵌入凭据信息");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new AutoUpdaterError("ERR_UNTRUSTED_ORIGIN", `禁止非标准 HTTPS 端口: ${parsed.port}`);
  }

  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase().replace(/\.+$/, "");
  if (!hostname || hostname.includes("%")) {
    throw new AutoUpdaterError("ERR_UNTRUSTED_ORIGIN", "更新 URL 主机名非法");
  }
  if (net.isIP(hostname) || parseFlexibleIpv4(hostname)) {
    throw new AutoUpdaterError("ERR_SSRF_BLOCKED", `更新 URL 禁止直接使用 IP 字面量: ${hostname}`);
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".localdomain") ||
    hostname.endsWith(".internal")
  ) {
    throw new AutoUpdaterError("ERR_SSRF_BLOCKED", `更新 URL 禁止指向本地或内网域名: ${hostname}`);
  }

  const allowedHosts = new Set(
    (options.allowedHosts ?? DEFAULT_TRUSTED_UPDATE_HOSTS).map((h) => h.toLowerCase())
  );
  if (!allowedHosts.has(hostname)) {
    throw new AutoUpdaterError(
      "ERR_UNTRUSTED_ORIGIN",
      `不受信任的更新主机 "${hostname}"（仅允许 ${[...allowedHosts].join(", ")}）`
    );
  }

  const owner = options.owner ?? DEFAULT_GITHUB_OWNER;
  const repo = options.repo ?? DEFAULT_GITHUB_REPO;
  const enforceGithubPath = options.allowGithubReleasesPathOnly !== false;
  if (enforceGithubPath) {
    if (hostname === "github.com") {
      const expectedPrefix = `/${owner}/${repo}/releases/`.toLowerCase();
      if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
        throw new AutoUpdaterError(
          "ERR_UNTRUSTED_ORIGIN",
          `github.com 更新路径必须归属于 ${owner}/${repo}/releases/（收到 ${parsed.pathname}）`
        );
      }
    } else if (hostname === "api.github.com") {
      const expectedApiPrefix = `/repos/${owner}/${repo}/releases`.toLowerCase();
      if (!parsed.pathname.toLowerCase().startsWith(expectedApiPrefix)) {
        throw new AutoUpdaterError(
          "ERR_UNTRUSTED_ORIGIN",
          `api.github.com 路径必须归属于 ${owner}/${repo}/releases（收到 ${parsed.pathname}）`
        );
      }
    }
  }

  return parsed;
}

/**
 * 在发起出网请求前校验 DNS 解析记录全部为公网合法地址（抗 DNS Rebinding / SSRF）。
 */
export async function assertPublicDnsResolution(
  hostname: string,
  resolveHostImpl: ResolveHostFn = (host, opts) => dns.lookup(host, opts)
): Promise<DnsAddressRecord[]> {
  const cleanHost = String(hostname ?? "").replace(/^\[(.*)\]$/, "$1").trim().toLowerCase();
  if (!cleanHost) {
    throw new AutoUpdaterError("ERR_SSRF_BLOCKED", "DNS 校验主机名为空");
  }
  const records = await resolveHostImpl(cleanHost, { all: true, verbatim: false });
  if (!Array.isArray(records) || records.length === 0) {
    throw new AutoUpdaterError("ERR_SSRF_BLOCKED", `DNS 解析未返回有效地址: ${cleanHost}`);
  }
  for (const record of records) {
    const ip = String(record?.address ?? "").trim();
    if (!ip || isPrivateOrReservedIp(ip)) {
      throw new AutoUpdaterError(
        "ERR_SSRF_BLOCKED",
        `DNS 解析命中私网/回环/元数据地址，已拦截 SSRF: ${cleanHost} -> ${ip || "<empty>"}`
      );
    }
  }
  return records;
}

/**
 * 通过可信源校验、每跳 DNS 复检与禁用隐式自动重定向发起安全 HTTPS 下载。
 */
export async function fetchTrustedResource(
  rawUrl: string,
  options: TrustedOriginOptions & {
    headers?: Record<string, string>;
    maxBytes?: number;
    maxRedirects?: number;
    fetchImpl?: FetchLikeFn;
    resolveHostImpl?: ResolveHostFn;
  } = {}
): Promise<{ url: string; status: number; headers: { get(name: string): string | null }; bytes: Buffer }> {
  const fetchFn: FetchLikeFn = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLikeFn);
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECT_HOPS;
  const maxBytes = options.maxBytes ?? 512 * 1024 * 1024;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = validateTrustedUpdateUrl(currentUrl, options);
    await assertPublicDnsResolution(validated.hostname, options.resolveHostImpl);

    const response = await fetchFn(validated.href, {
      method: "GET",
      headers: options.headers,
      redirect: "manual"
    });

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        throw new AutoUpdaterError("ERR_REDIRECT_BLOCKED", `HTTP ${response.status} 重定向缺少 Location 头`);
      }
      if (hop === maxRedirects) {
        throw new AutoUpdaterError("ERR_REDIRECT_BLOCKED", `更新请求重定向超过上限 (${maxRedirects})`);
      }
      currentUrl = new URL(location, validated.href).href;
      continue;
    }

    if (!response.ok && response.status !== 206) {
      throw new AutoUpdaterError(
        "ERR_HTTP_STATUS",
        `请求更新资源失败 (${response.status} ${response.statusText ?? ""}): ${validated.href}`,
        { status: response.status, url: validated.href }
      );
    }

    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new AutoUpdaterError(
        "ERR_SIZE_MISMATCH",
        `下载资源体积超出上限 (${buf.byteLength} > ${maxBytes})`
      );
    }
    return {
      url: validated.href,
      status: response.status,
      headers: response.headers,
      bytes: buf
    };
  }

  throw new AutoUpdaterError("ERR_REDIRECT_BLOCKED", "超过最大重定向次数");
}
