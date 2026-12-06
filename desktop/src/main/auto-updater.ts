import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { buildNoReleaseUpdateCheckResult, resolveChannelMetadataFetch } from "./updater-channel.js";

/** 支持的桌面端自动更新发布通道 */
export const UPDATE_CHANNELS = ["stable", "beta"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** GitHub Releases 默认可信托管主机白名单 */
export const DEFAULT_TRUSTED_UPDATE_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "api.github.com"
] as const;

export const DEFAULT_GITHUB_OWNER = "6Riemann9";
export const DEFAULT_GITHUB_REPO = "equaxis-agent";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_BLOCKMAP_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_BLOCKMAP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SEMVER_STRICT_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export type AutoUpdaterErrorCode =
  | "ERR_INVALID_CHANNEL"
  | "ERR_INVALID_SEMVER"
  | "ERR_DOWNGRADE_BLOCKED"
  | "ERR_CHANNEL_MISMATCH"
  | "ERR_UNTRUSTED_ORIGIN"
  | "ERR_SSRF_BLOCKED"
  | "ERR_REDIRECT_BLOCKED"
  | "ERR_INVALID_MANIFEST"
  | "ERR_ARTIFACT_NOT_FOUND"
  | "ERR_CHECKSUM_MISMATCH"
  | "ERR_SIZE_MISMATCH"
  | "ERR_DELTA_BLOCK_MISMATCH"
  | "ERR_INVALID_BLOCKMAP"
  | "ERR_HTTP_STATUS" | "ERR_SIGNATURE_MISMATCH";

export class AutoUpdaterError extends Error {
  readonly code: AutoUpdaterErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AutoUpdaterErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AutoUpdaterError";
    this.code = code;
    this.details = details;
  }
}

export interface ParsedSemVer {
  raw: string;
  normalized: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
}

export interface UpdateArtifactEntry {
  url: string;
  sha512: string;
  size?: number;
  blockMapSize?: number;
}

export interface UpdateManifest {
  version: string;
  files: UpdateArtifactEntry[];
  path: string;
  sha512: string;
  releaseDate?: string;
}

export interface BlockmapFileEntry {
  name: string;
  offset: number;
  sizes: number[];
  checksums: string[];
}

export interface ParsedBlockmap {
  version: string;
  files: BlockmapFileEntry[];
}

export interface DifferentialBlockPlan {
  totalBytes: number;
  totalBlocks: number;
  reusedBlocks: number;
  downloadBlocks: number;
  reusedBytes: number;
  downloadBytes: number;
  blockOffsets: Array<{ index: number; start: number; end: number; size: number; checksum: string; reused: boolean }>;
  downloadRanges: Array<{ start: number; end: number; blockIndices: number[] }>;
}

export interface DnsAddressRecord {
  address: string;
  family?: number;
}

export type ResolveHostFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean }
) => Promise<DnsAddressRecord[]>;

export type FetchLikeFn = (
  url: string,
  init?: RequestInit
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}>;

export interface TrustedOriginOptions {
  owner?: string;
  repo?: string;
  allowedHosts?: readonly string[];
  allowGithubReleasesPathOnly?: boolean;
}

export interface AutoUpdaterOptions {
  currentVersion: string;
  channel?: UpdateChannel;
  owner?: string;
  repo?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  downloadDir?: string;
  allowedHosts?: readonly string[];
  fetchImpl?: FetchLikeFn;
  resolveHostImpl?: ResolveHostFn;
  now?: () => Date;
}

export interface UpdateCheckResult {
  updateAvailable: boolean;
  channel: UpdateChannel;
  currentVersion: string;
  latestVersion: string;
  metadataUrl: string;
  sha256SumsUrl: string;
  artifact: UpdateArtifactEntry;
  artifactUrl: string;
  blockmapUrl: string | null;
  expectedSha256Hex: string | null;
  expectedSha512Base64: string;
  releaseDate?: string;
}

export interface DownloadedUpdateResult {
  version: string;
  channel: UpdateChannel;
  filePath: string;
  byteLength: number;
  sha256Hex: string;
  sha512Base64: string;
  differentialUsed: boolean;
  reusedBytes: number;
  downloadedBytes: number;
}

export interface AutoUpdaterState {
  status: "idle" | "checking" | "available" | "up-to-date" | "downloading" | "verified" | "error";
  channel: UpdateChannel;
  currentVersion: string;
  availableVersion: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  stagedFilePath: string | null;
  lastKnownGoodVersion: string;
}

function isSafeArtifactFilename(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.startsWith("-") &&
    SAFE_ARTIFACT_NAME_RE.test(name)
  );
}

/**
 * 校验并规范化自动更新发布通道（仅允许 stable | beta）。
 */
export function normalizeUpdateChannel(rawChannel: unknown): UpdateChannel {
  if (rawChannel === undefined || rawChannel === null || rawChannel === "") {
    return "stable";
  }
  if (typeof rawChannel === "string") {
    const normalized = rawChannel.trim().toLowerCase();
    if (normalized === "stable" || normalized === "beta") {
      return normalized;
    }
  }
  throw new AutoUpdaterError(
    "ERR_INVALID_CHANNEL",
    `非法的更新通道 "${String(rawChannel)}"（仅支持 stable | beta）`
  );
}

/**
 * 根据平台与更新通道解析对应的 electron-builder 更新元数据文件名。
 */
export function resolveMetadataFilename(
  platform: NodeJS.Platform = process.platform,
  channel: UpdateChannel = "stable"
): string {
  const safeChannel = normalizeUpdateChannel(channel);
  const prefix = safeChannel === "beta" ? "beta" : "latest";
  if (platform === "win32") return `${prefix}.yml`;
  if (platform === "darwin") return `${prefix}-mac.yml`;
  return `${prefix}-linux.yml`;
}

/**
 * 严格解析 SemVer 2.0.0 版本号，拒绝前导零、路径穿越字符与控制字符。
 */
export function parseStrictSemVer(rawVersion: unknown): ParsedSemVer {
  if (typeof rawVersion !== "string") {
    throw new AutoUpdaterError("ERR_INVALID_SEMVER", "版本号必须为非空字符串");
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s/\\]/.test(rawVersion)) {
    throw new AutoUpdaterError("ERR_INVALID_SEMVER", `版本号包含非法控制或路径字符: ${JSON.stringify(rawVersion)}`);
  }
  const match = SEMVER_STRICT_RE.exec(rawVersion);
  if (!match) {
    throw new AutoUpdaterError("ERR_INVALID_SEMVER", `非法的 SemVer 版本格式: ${rawVersion}`);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].split(".") : [];
  const build = match[5] ? match[5].split(".") : [];

  for (const id of prerelease) {
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) {
      throw new AutoUpdaterError("ERR_INVALID_SEMVER", `SemVer prerelease 数字标识符禁止前导零: ${rawVersion}`);
    }
  }

  const normalized = `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join(".")}` : ""}`;
  return {
    raw: rawVersion,
    normalized,
    major,
    minor,
    patch,
    prerelease,
    build
  };
}

/**
 * 按 SemVer 2.0.0 规范严格比较两个版本号：返回值 `-1` (a < b)、`0` (a == b)、`1` (a > b)。
 */
export function compareSemVer(a: string | ParsedSemVer, b: string | ParsedSemVer): -1 | 0 | 1 {
  const left = typeof a === "string" ? parseStrictSemVer(a) : a;
  const right = typeof b === "string" ? parseStrictSemVer(b) : b;

  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;

  const lPre = left.prerelease;
  const rPre = right.prerelease;
  if (lPre.length === 0 && rPre.length === 0) return 0;
  if (lPre.length === 0) return 1;
  if (rPre.length === 0) return -1;

  const maxLen = Math.max(lPre.length, rPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const li = lPre[i];
    const ri = rPre[i];
    if (li === undefined) return -1;
    if (ri === undefined) return 1;
    if (li === ri) continue;

    const lNum = /^\d+$/.test(li);
    const rNum = /^\d+$/.test(ri);
    if (lNum && rNum) {
      const ln = Number(li);
      const rn = Number(ri);
      return ln < rn ? -1 : 1;
    }
    if (lNum !== rNum) {
      return lNum ? -1 : 1;
    }
    return li < ri ? -1 : 1;
  }
  return 0;
}

/**
 * 校验候选版本是否符合所选更新通道策略（stable 严格禁止 prerelease）。
 */
export function isVersionAllowedForChannel(version: string | ParsedSemVer, channel: UpdateChannel): boolean {
  const parsed = typeof version === "string" ? parseStrictSemVer(version) : version;
  const safeChannel = normalizeUpdateChannel(channel);
  if (safeChannel === "stable") {
    return parsed.prerelease.length === 0;
  }
  if (parsed.prerelease.length === 0) {
    return true;
  }
  const tag = parsed.prerelease[0].toLowerCase();
  return tag === "beta" || tag === "rc";
}

/**
 * 强制防降级门禁：禁止远程响应诱导客户端降级到更低版本（默认同版本也不触发更新）。
 */
export function assertNoDowngrade(
  currentVersion: string,
  candidateVersion: string,
  options: { allowSameVersion?: boolean; channel?: UpdateChannel } = {}
): { isNewer: boolean; comparison: -1 | 0 | 1; current: ParsedSemVer; candidate: ParsedSemVer } {
  const current = parseStrictSemVer(currentVersion);
  const candidate = parseStrictSemVer(candidateVersion);
  if (options.channel) {
    const channel = normalizeUpdateChannel(options.channel);
    if (!isVersionAllowedForChannel(candidate, channel)) {
      throw new AutoUpdaterError(
        "ERR_CHANNEL_MISMATCH",
        `版本 ${candidate.normalized} 不符合 "${channel}" 更新通道策略`,
        { channel, candidate: candidate.normalized }
      );
    }
  }
  const cmp = compareSemVer(candidate, current);
  if (cmp < 0) {
    throw new AutoUpdaterError(
      "ERR_DOWNGRADE_BLOCKED",
      `拦截潜在版本降级攻击：候选版本 ${candidate.normalized} 低于当前版本 ${current.normalized}`,
      { current: current.normalized, candidate: candidate.normalized }
    );
  }
  if (cmp === 0 && !options.allowSameVersion) {
    return { isNewer: false, comparison: 0, current, candidate };
  }
  return { isNewer: cmp > 0, comparison: cmp, current, candidate };
}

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
  if ((words[0] & 0xff00) === 0xff00) return true; // multicast

  // IPv4-mapped ::ffff:a.b.c.d / ::ffff:0:a.b.c.d
  const is4in6 =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff;
  if (is4in6) {
    return isBlockedIpv4Bytes([
      (words[6] >>> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >>> 8) & 0xff,
      words[7] & 0xff
    ]);
  }
  // NAT64 64:ff9b::/96
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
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
  // eslint-disable-next-line no-control-regex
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

function cleanYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function assertSha512Base64(value: string, label: string): string {
  const normalized = value.trim();
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.length !== 64 || decoded.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `${label} 包含无效 sha512 摘要`);
  }
  return normalized;
}

/**
 * 解析 electron-builder 更新元数据（latest*.yml / beta*.yml），防路径穿越与摘要格式畸形。
 */
export function parseUpdateManifestYaml(yamlText: string): UpdateManifest {
  if (typeof yamlText !== "string" || !yamlText.trim()) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "更新元数据 YAML 不能为空");
  }
  const lines = yamlText.split(/\r?\n/);
  let version = "";
  let mainPath = "";
  let mainSha512 = "";
  let releaseDate: string | undefined;
  const files: Array<Partial<UpdateArtifactEntry>> = [];

  let inFiles = false;
  let currentFile: Partial<UpdateArtifactEntry> | null = null;
  let skipBlockIndent: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\t/.test(line)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `元数据第 ${i + 1} 行包含非法 Tab 缩进`);
    }
    const indent = line.search(/\S/);
    if (skipBlockIndent !== null) {
      if (indent > skipBlockIndent) continue;
      skipBlockIndent = null;
    }

    if (indent === 0) {
      if (currentFile) {
        files.push(currentFile);
        currentFile = null;
      }
      inFiles = false;
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
      if (!kv) continue;
      const [, key, rest] = kv;
      if (key === "files") {
        inFiles = true;
        continue;
      }
      if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
        skipBlockIndent = 0;
        continue;
      }
      const val = cleanYamlScalar(rest);
      if (key === "version") version = val;
      else if (key === "path") mainPath = val;
      else if (key === "sha512") mainSha512 = val;
      else if (key === "releaseDate") releaseDate = val;
      continue;
    }

    if (inFiles) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- ")) {
        if (currentFile) files.push(currentFile);
        currentFile = {};
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed.slice(2).trim());
        if (kv) {
          const [, k, r] = kv;
          if (k === "url") currentFile.url = cleanYamlScalar(r);
          else if (k === "sha512") currentFile.sha512 = cleanYamlScalar(r);
          else if (k === "size") currentFile.size = Number(cleanYamlScalar(r));
          else if (k === "blockMapSize") currentFile.blockMapSize = Number(cleanYamlScalar(r));
        }
        continue;
      }
      if (currentFile) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (kv) {
          const [, k, r] = kv;
          if (k === "url") currentFile.url = cleanYamlScalar(r);
          else if (k === "sha512") currentFile.sha512 = cleanYamlScalar(r);
          else if (k === "size") currentFile.size = Number(cleanYamlScalar(r));
          else if (k === "blockMapSize") currentFile.blockMapSize = Number(cleanYamlScalar(r));
        }
      }
    }
  }
  if (currentFile) files.push(currentFile);

  if (!version) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "更新元数据缺少 version 字段");
  }
  parseStrictSemVer(version);
  if (files.length === 0) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "更新元数据 files 列表为空");
  }

  const normalizedFiles: UpdateArtifactEntry[] = files.map((entry, idx) => {
    if (!isSafeArtifactFilename(entry.url)) {
      throw new AutoUpdaterError(
        "ERR_INVALID_MANIFEST",
        `files[${idx}].url 包含非法路径或穿越字符: ${String(entry.url ?? "")}`
      );
    }
    if (typeof entry.sha512 !== "string" || !entry.sha512.trim()) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `files[${idx}] (${entry.url}) 缺少 sha512`);
    }
    const sha512 = assertSha512Base64(entry.sha512, `files[${idx}] (${entry.url})`);
    if (entry.size !== undefined && (!Number.isSafeInteger(entry.size) || entry.size <= 0)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `files[${idx}] size 非法`);
    }
    if (entry.blockMapSize !== undefined && (!Number.isSafeInteger(entry.blockMapSize) || entry.blockMapSize <= 0)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `files[${idx}] blockMapSize 非法`);
    }
    return {
      url: entry.url,
      sha512,
      ...(entry.size !== undefined ? { size: entry.size } : {}),
      ...(entry.blockMapSize !== undefined ? { blockMapSize: entry.blockMapSize } : {})
    };
  });

  if (mainPath && !isSafeArtifactFilename(mainPath)) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `path 字段存在非法路径穿越: ${mainPath}`);
  }
  if (mainSha512) {
    assertSha512Base64(mainSha512, "manifest.sha512");
  }

  return {
    version,
    files: normalizedFiles,
    path: mainPath || normalizedFiles[0].url,
    sha512: mainSha512 || normalizedFiles[0].sha512,
    releaseDate
  };
}

/**
 * 解析 SHA256SUMS.txt 清单文本。
 */
export function parseSha256SumsManifest(text: string): Map<string, string> {
  if (typeof text !== "string" || !text.trim()) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "SHA256SUMS.txt 内容为空");
  }
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const match = /^([0-9a-fA-F]{64})\s{2}(.+)$/.exec(rawLine.trimEnd());
    if (!match) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `SHA256SUMS.txt 行格式非法: ${rawLine}`);
    }
    const hex = match[1].toLowerCase();
    const fileName = match[2];
    if (!isSafeArtifactFilename(fileName)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `SHA256SUMS.txt 文件名非法: ${fileName}`);
    }
    if (map.has(fileName)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `SHA256SUMS.txt 重复文件条目: ${fileName}`);
    }
    map.set(fileName, hex);
  }
  return map;
}

/**
 * 从元数据中选择匹配当前 OS 与 CPU 架构的安装包条目。
 */
export function selectUpdateArtifact(
  manifest: UpdateManifest,
  options: { platform?: NodeJS.Platform; arch?: string } = {}
): UpdateArtifactEntry {
  const platform = options.platform ?? process.platform;
  const rawArch = (options.arch ?? process.arch).toLowerCase();
  const arch = rawArch === "aarch64" ? "arm64" : rawArch === "x86_64" ? "x64" : rawArch;

  if (platform === "win32") {
    const exactExe = manifest.files.find(
      (f) => f.url.includes(`-win-${arch}-`) && f.url.endsWith(".exe")
    );
    if (exactExe) return exactExe;
    const exactZip = manifest.files.find(
      (f) => f.url.includes(`-win-${arch}`) && f.url.endsWith(".zip")
    );
    if (exactZip) return exactZip;
  } else if (platform === "darwin") {
    const universalZip = manifest.files.find(
      (f) => f.url.includes("-mac-universal") && f.url.endsWith(".zip")
    );
    if (universalZip) return universalZip;
    const archZip = manifest.files.find(
      (f) => f.url.includes(`-mac-${arch}`) && f.url.endsWith(".zip")
    );
    if (archZip) return archZip;
    const dmg = manifest.files.find((f) => f.url.endsWith(".dmg"));
    if (dmg) return dmg;
  } else {
    const exactAppImage = manifest.files.find(
      (f) => f.url.includes(`-linux-${arch}`) && f.url.endsWith(".AppImage")
    );
    if (exactAppImage) return exactAppImage;
    const anyAppImage = manifest.files.find((f) => f.url.endsWith(".AppImage"));
    if (anyAppImage) return anyAppImage;
  }

  const fallback = manifest.files.find((f) => f.url === manifest.path);
  if (fallback && platform !== "win32") {
    return fallback;
  }
  throw new AutoUpdaterError(
    "ERR_ARTIFACT_NOT_FOUND",
    `未在更新元数据中找到适配 ${platform}/${arch} 的安装器条目`
  );
}

export function computeSha256Hex(data: Uint8Array | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function computeSha512Base64(data: Uint8Array | Buffer): string {
  return crypto.createHash("sha512").update(data).digest("base64");
}

/**
 * 常量时间核验安装包字节大小、SHA-256 与 SHA-512 摘要，防止静默篡改与截断。
 */
export function verifyArtifactDigest(
  bytes: Uint8Array | Buffer,
  expected: { expectedSha256Hex?: string | null; expectedSha512Base64?: string | null; expectedSize?: number }
): { sha256Hex: string; sha512Base64: string; byteLength: number } {
  if (expected.expectedSize !== undefined && bytes.byteLength !== expected.expectedSize) {
    throw new AutoUpdaterError(
      "ERR_SIZE_MISMATCH",
      `安装包大小校验失败: expected=${expected.expectedSize}, actual=${bytes.byteLength}`
    );
  }

  const actualSha256Hex = computeSha256Hex(bytes);
  const actualSha512Base64 = computeSha512Base64(bytes);

  if (expected.expectedSha256Hex) {
    const cleanExpected = expected.expectedSha256Hex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanExpected)) {
      throw new AutoUpdaterError("ERR_CHECKSUM_MISMATCH", "期望 SHA-256 摘要格式非法");
    }
    const a = Buffer.from(actualSha256Hex, "hex");
    const b = Buffer.from(cleanExpected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AutoUpdaterError(
        "ERR_CHECKSUM_MISMATCH",
        `安装包 SHA-256 摘要校验失败（疑似文件篡改）: expected=${cleanExpected}, actual=${actualSha256Hex}`
      );
    }
  }

  if (expected.expectedSha512Base64) {
    const cleanExpected512 = assertSha512Base64(expected.expectedSha512Base64, "expectedSha512Base64");
    const a = Buffer.from(actualSha512Base64, "base64");
    const b = Buffer.from(cleanExpected512, "base64");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AutoUpdaterError(
        "ERR_CHECKSUM_MISMATCH",
        "安装包 SHA-512 摘要校验失败（与 latest*.yml 不一致）"
      );
    }
  }

  return {
    sha256Hex: actualSha256Hex,
    sha512Base64: actualSha512Base64,
    byteLength: bytes.byteLength
  };
}

/**
 * 解析 electron-builder `.blockmap` 增量元数据（支持 Gzip 压缩与纯 JSON 载荷）。
 */
export function parseBlockmap(rawBytes: Uint8Array | Buffer): ParsedBlockmap {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (buf.byteLength === 0 || buf.byteLength > MAX_BLOCKMAP_COMPRESSED_BYTES) {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap 体积为空或超出上限");
  }

  let jsonText: string;
  if (buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      const inflated = zlib.gunzipSync(buf, { maxOutputLength: MAX_BLOCKMAP_UNCOMPRESSED_BYTES });
      jsonText = inflated.toString("utf8");
    } catch (err) {
      throw new AutoUpdaterError(
        "ERR_INVALID_BLOCKMAP",
        `blockmap gzip 解压失败: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    jsonText = buf.toString("utf8");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap JSON 语法非法");
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { files?: unknown }).files)) {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap 缺少 files 数组");
  }

  const rawObj = parsed as { version?: unknown; files: Array<Record<string, unknown>> };
  const files: BlockmapFileEntry[] = rawObj.files.map((item, idx) => {
    const name = typeof item.name === "string" && item.name.trim() ? item.name : `file-${idx}`;
    const offset = Number(item.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] offset 非法`);
    }
    if (!Array.isArray(item.sizes) || !Array.isArray(item.checksums)) {
      throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] 缺少 sizes/checksums`);
    }
    if (item.sizes.length !== item.checksums.length || item.sizes.length === 0) {
      throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] sizes 与 checksums 长度不一致`);
    }
    const sizes = item.sizes.map((s) => {
      const n = Number(s);
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] 包含非法块大小`);
      }
      return n;
    });
    const checksums = item.checksums.map((c) => {
      if (typeof c !== "string" || !c.trim()) {
        throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] 包含空校验和`);
      }
      return c.trim();
    });
    return { name, offset, sizes, checksums };
  });

  if (files.length === 0) {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap files 列表为空");
  }

  return {
    version: String(rawObj.version ?? "2"),
    files
  };
}

/**
 * 计算与目标 blockmap 摘要格式兼容的块指纹（支持标准 SHA-256 Base64 及 electron-builder 截断长度）。
 */
export function computeBlockChecksum(chunk: Uint8Array | Buffer, expectedSampleChecksum?: string): string {
  const digestBytes = crypto.createHash("sha256").update(chunk).digest();
  if (expectedSampleChecksum) {
    const decodedLen = Buffer.from(expectedSampleChecksum, "base64").length;
    if (decodedLen > 0 && decodedLen < digestBytes.length) {
      return digestBytes.subarray(0, decodedLen).toString("base64");
    }
  }
  return digestBytes.toString("base64");
}

/**
 * 根据本地基线安装包字节内容与目标 `.blockmap` 规划增量差分复用块与最小 HTTP Range 下载区间。
 */
export function planDifferentialBlocks(
  baseBytes: Uint8Array | Buffer,
  targetEntry: BlockmapFileEntry
): DifferentialBlockPlan {
  const baseBuf = Buffer.isBuffer(baseBytes) ? baseBytes : Buffer.from(baseBytes);
  const blockOffsets: DifferentialBlockPlan["blockOffsets"] = [];
  const rawMissingRanges: Array<{ start: number; end: number; blockIndex: number }> = [];

  // 构建本地同尺寸候选块索引（以精确尺寸或分片匹配提升变更后偏移重用率）
  const localBlockCache = new Map<string, number>();
  let cursor = targetEntry.offset;
  for (let i = 0; i < targetEntry.sizes.length; i += 1) {
    const size = targetEntry.sizes[i];
    const start = cursor;
    const end = start + size - 1;
    const expectedChecksum = targetEntry.checksums[i];
    if (start + size <= baseBuf.byteLength) {
      const slice = baseBuf.subarray(start, start + size);
      const fp = computeBlockChecksum(slice, expectedChecksum);
      if (!localBlockCache.has(`${size}:${fp}`)) {
        localBlockCache.set(`${size}:${fp}`, start);
      }
    }
    cursor += size;
  }

  let reusedBlocks = 0;
  let downloadBlocks = 0;
  let reusedBytes = 0;
  let downloadBytes = 0;
  cursor = targetEntry.offset;

  for (let i = 0; i < targetEntry.sizes.length; i += 1) {
    const size = targetEntry.sizes[i];
    const start = cursor;
    const end = start + size - 1;
    const expectedChecksum = targetEntry.checksums[i];

    let reused = false;
    if (start + size <= baseBuf.byteLength) {
      const directSlice = baseBuf.subarray(start, start + size);
      if (computeBlockChecksum(directSlice, expectedChecksum) === expectedChecksum) {
        reused = true;
      }
    }
    if (!reused && localBlockCache.has(`${size}:${expectedChecksum}`)) {
      reused = true;
    }

    blockOffsets.push({ index: i, start, end, size, checksum: expectedChecksum, reused });
    if (reused) {
      reusedBlocks += 1;
      reusedBytes += size;
    } else {
      downloadBlocks += 1;
      downloadBytes += size;
      rawMissingRanges.push({ start, end, blockIndex: i });
    }
    cursor += size;
  }

  // 合并相邻缺失字节区间，减少 HTTP Range 往返次数
  const downloadRanges: DifferentialBlockPlan["downloadRanges"] = [];
  for (const item of rawMissingRanges) {
    const prev = downloadRanges[downloadRanges.length - 1];
    if (prev && prev.end + 1 === item.start) {
      prev.end = item.end;
      prev.blockIndices.push(item.blockIndex);
    } else {
      downloadRanges.push({ start: item.start, end: item.end, blockIndices: [item.blockIndex] });
    }
  }

  return {
    totalBytes: reusedBytes + downloadBytes,
    totalBlocks: targetEntry.sizes.length,
    reusedBlocks,
    downloadBlocks,
    reusedBytes,
    downloadBytes,
    blockOffsets,
    downloadRanges
  };
}

/**
 * 执行分块增量 diff 下载、逐块摘要核验与整包重构校验。
 */
export async function applyDifferentialUpdate(options: {
  baseBytes: Uint8Array | Buffer;
  blockmapEntry: BlockmapFileEntry;
  artifactUrl: string;
  expectedSha256Hex?: string | null;
  expectedSha512Base64?: string | null;
  expectedSize?: number;
  trustedOrigin?: TrustedOriginOptions;
  fetchImpl?: FetchLikeFn;
  resolveHostImpl?: ResolveHostFn;
}): Promise<{
  bytes: Buffer;
  sha256Hex: string;
  sha512Base64: string;
  plan: DifferentialBlockPlan;
}> {
  const baseBuf = Buffer.isBuffer(options.baseBytes) ? options.baseBytes : Buffer.from(options.baseBytes);
  const plan = planDifferentialBlocks(baseBuf, options.blockmapEntry);
  const output = Buffer.allocUnsafe(options.blockmapEntry.offset + plan.totalBytes);
  if (options.blockmapEntry.offset > 0 && baseBuf.byteLength >= options.blockmapEntry.offset) {
    baseBuf.copy(output, 0, 0, options.blockmapEntry.offset);
  }

  // 复用本地匹配块
  const localIndex = new Map<string, number>();
  for (const blk of plan.blockOffsets) {
    if (blk.start + blk.size <= baseBuf.byteLength) {
      const slice = baseBuf.subarray(blk.start, blk.start + blk.size);
      const fp = computeBlockChecksum(slice, blk.checksum);
      if (!localIndex.has(`${blk.size}:${fp}`)) {
        localIndex.set(`${blk.size}:${fp}`, blk.start);
      }
    }
  }

  for (const blk of plan.blockOffsets) {
    if (!blk.reused) continue;
    const directSlice =
      blk.start + blk.size <= baseBuf.byteLength
        ? baseBuf.subarray(blk.start, blk.start + blk.size)
        : null;
    if (directSlice && computeBlockChecksum(directSlice, blk.checksum) === blk.checksum) {
      directSlice.copy(output, blk.start);
    } else {
      const srcOffset = localIndex.get(`${blk.size}:${blk.checksum}`);
      if (srcOffset === undefined) {
        throw new AutoUpdaterError("ERR_DELTA_BLOCK_MISMATCH", `本地复用块 #${blk.index} 缺失`);
      }
      baseBuf.subarray(srcOffset, srcOffset + blk.size).copy(output, blk.start);
    }
  }

  // 仅拉取缺失差异字节区间并逐块核验 blockmap 校验和
  for (const range of plan.downloadRanges) {
    const expectedRangeLen = range.end - range.start + 1;
    const res = await fetchTrustedResource(options.artifactUrl, {
      ...(options.trustedOrigin ?? {}),
      headers: { Range: `bytes=${range.start}-${range.end}` },
      maxBytes: expectedRangeLen,
      fetchImpl: options.fetchImpl,
      resolveHostImpl: options.resolveHostImpl
    });

    const chunkBuf =
      res.status === 200 && res.bytes.byteLength >= range.end + 1
        ? res.bytes.subarray(range.start, range.end + 1)
        : res.bytes;

    if (chunkBuf.byteLength !== expectedRangeLen) {
      throw new AutoUpdaterError(
        "ERR_SIZE_MISMATCH",
        `增量 Range (${range.start}-${range.end}) 返回字节数不符: expected=${expectedRangeLen}, actual=${chunkBuf.byteLength}`
      );
    }

    let rangeOffset = 0;
    for (const blkIdx of range.blockIndices) {
      const blk = plan.blockOffsets[blkIdx];
      const blkSlice = chunkBuf.subarray(rangeOffset, rangeOffset + blk.size);
      const actualBlkSum = computeBlockChecksum(blkSlice, blk.checksum);
      if (actualBlkSum !== blk.checksum) {
        throw new AutoUpdaterError(
          "ERR_DELTA_BLOCK_MISMATCH",
          `增量块 #${blk.index} 校验和被篡改或损坏`
        );
      }
      blkSlice.copy(output, blk.start);
      rangeOffset += blk.size;
    }
  }

  const verified = verifyArtifactDigest(output, {
    expectedSha256Hex: options.expectedSha256Hex,
    expectedSha512Base64: options.expectedSha512Base64,
    expectedSize: options.expectedSize
  });

  return {
    bytes: output,
    sha256Hex: verified.sha256Hex,
    sha512Base64: verified.sha512Base64,
    plan
  };
}

/**
 * Equaxis Desktop 独立增量自动更新服务：
 * 负责通道切换、HTTPS+GitHub Releases 可信源与 SSRF 校验、SemVer 防降级、
 * blockmap 差分下载与 SHA-256/SHA-512 强摘要验证。
 */
export class EquaxisAutoUpdater {
  private readonly owner: string;
  private readonly repo: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly downloadDir: string;
  private readonly allowedHosts: readonly string[];
  private readonly fetchImpl?: FetchLikeFn;
  private readonly resolveHostImpl?: ResolveHostFn;
  private readonly now: () => Date;

  private channel: UpdateChannel;
  private currentVersion: string;
  private status: AutoUpdaterState["status"] = "idle";
  private availableVersion: string | null = null;
  private lastCheckedAt: string | null = null;
  private lastError: string | null = null;
  private stagedFilePath: string | null = null;

  constructor(options: AutoUpdaterOptions) {
    this.currentVersion = parseStrictSemVer(options.currentVersion).normalized;
    this.channel = normalizeUpdateChannel(options.channel ?? "stable");
    this.owner = options.owner ?? DEFAULT_GITHUB_OWNER;
    this.repo = options.repo ?? DEFAULT_GITHUB_REPO;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.downloadDir = options.downloadDir ?? path.join(os.tmpdir(), "equaxis-updates");
    this.allowedHosts = options.allowedHosts ?? DEFAULT_TRUSTED_UPDATE_HOSTS;
    this.fetchImpl = options.fetchImpl;
    this.resolveHostImpl = options.resolveHostImpl;
    this.now = options.now ?? (() => new Date());
  }

  getState(): AutoUpdaterState {
    return {
      status: this.status,
      channel: this.channel,
      currentVersion: this.currentVersion,
      availableVersion: this.availableVersion,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      stagedFilePath: this.stagedFilePath,
      lastKnownGoodVersion: this.currentVersion
    };
  }

  setChannel(channel: UpdateChannel): UpdateChannel {
    this.channel = normalizeUpdateChannel(channel);
    this.availableVersion = null;
    this.status = "idle";
    this.lastError = null;
    return this.channel;
  }

  buildReleaseAssetBaseUrl(tag?: string): string {
    if (tag) {
      const cleanTag = tag.startsWith("v") ? tag : `v${tag}`;
      return `https://github.com/${this.owner}/${this.repo}/releases/download/${cleanTag}`;
    }
    return `https://github.com/${this.owner}/${this.repo}/releases/latest/download`;
  }

  async checkForUpdates(options: { tag?: string } = {}): Promise<UpdateCheckResult> {
    this.status = "checking";
    this.lastError = null;
    try {
      const resolved = await resolveChannelMetadataFetch({
        channel: this.channel, platform: this.platform, owner: this.owner, repo: this.repo,
        tag: options.tag, allowedHosts: this.allowedHosts, maxManifestBytes: MAX_MANIFEST_BYTES,
        fetchImpl: this.fetchImpl, resolveHostImpl: this.resolveHostImpl
      });
      if (resolved.noReleaseYet) {
        this.lastCheckedAt = this.now().toISOString();
        this.availableVersion = null;
        this.status = "up-to-date";
        return buildNoReleaseUpdateCheckResult(this.channel, this.currentVersion, resolved.metadataUrl);
      }
      const { metadataUrl, manifest } = resolved;

      const versionGate = assertNoDowngrade(this.currentVersion, manifest.version, {
        allowSameVersion: true,
        channel: this.channel
      });

      const artifact = selectUpdateArtifact(manifest, {
        platform: this.platform,
        arch: this.arch
      });

      const versionTagBase = this.buildReleaseAssetBaseUrl(manifest.version);
      const sha256SumsUrl = `${versionTagBase}/SHA256SUMS.txt`;
      let expectedSha256Hex: string | null = null;
      try {
        const sumsRes = await fetchTrustedResource(sha256SumsUrl, {
          owner: this.owner,
          repo: this.repo,
          allowedHosts: this.allowedHosts,
          maxBytes: MAX_MANIFEST_BYTES,
          fetchImpl: this.fetchImpl,
          resolveHostImpl: this.resolveHostImpl
        });
        const sumsMap = parseSha256SumsManifest(sumsRes.bytes.toString("utf8"));
        expectedSha256Hex = sumsMap.get(artifact.url) ?? null;
      } catch (err) {
        if (err instanceof AutoUpdaterError && err.code === "ERR_HTTP_STATUS" && err.details?.status === 404) {
          expectedSha256Hex = null;
        } else {
          throw err;
        }
      }

      const artifactUrl = `${versionTagBase}/${artifact.url}`;
      const blockmapUrl =
        artifact.blockMapSize !== undefined || artifact.url.endsWith(".exe") || artifact.url.endsWith(".zip")
          ? `${artifactUrl}.blockmap`
          : null;

      this.lastCheckedAt = this.now().toISOString();
      this.availableVersion = versionGate.isNewer ? manifest.version : null;
      this.status = versionGate.isNewer ? "available" : "up-to-date";

      return {
        updateAvailable: versionGate.isNewer,
        channel: this.channel,
        currentVersion: this.currentVersion,
        latestVersion: manifest.version,
        metadataUrl,
        sha256SumsUrl,
        artifact,
        artifactUrl,
        blockmapUrl,
        expectedSha256Hex,
        expectedSha512Base64: artifact.sha512,
        releaseDate: manifest.releaseDate
      };
    } catch (err) {
      this.status = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async downloadAndVerifyUpdate(
    checkResult: UpdateCheckResult,
    options: { baseFilePath?: string; requireSha256?: boolean } = {}
  ): Promise<DownloadedUpdateResult> {
    if (!checkResult.updateAvailable) {
      throw new AutoUpdaterError(
        "ERR_DOWNGRADE_BLOCKED",
        `当前版本 ${this.currentVersion} 已是最新，无需下载 ${checkResult.latestVersion}`
      );
    }
    assertNoDowngrade(this.currentVersion, checkResult.latestVersion, {
      allowSameVersion: false,
      channel: this.channel
    });

    if (options.requireSha256 && !checkResult.expectedSha256Hex) {
      throw new AutoUpdaterError(
        "ERR_CHECKSUM_MISMATCH",
        `启用强 SHA-256 门禁但更新清单未提供 ${checkResult.artifact.url} 的 SHA-256 摘要`
      );
    }

    this.status = "downloading";
    this.lastError = null;
    try {
      let finalBytes: Buffer;
      let sha256Hex: string;
      let sha512Base64: string;
      let differentialUsed = false;
      let reusedBytes = 0;
      let downloadedBytes = 0;

      const trustedOrigin: TrustedOriginOptions = {
        owner: this.owner,
        repo: this.repo,
        allowedHosts: this.allowedHosts
      };

      const canAttemptDelta =
        Boolean(options.baseFilePath && fs.existsSync(options.baseFilePath)) &&
        Boolean(checkResult.blockmapUrl);

      if (canAttemptDelta && options.baseFilePath && checkResult.blockmapUrl) {
        const blockmapRes = await fetchTrustedResource(checkResult.blockmapUrl, {
          ...trustedOrigin,
          maxBytes: MAX_BLOCKMAP_COMPRESSED_BYTES,
          fetchImpl: this.fetchImpl,
          resolveHostImpl: this.resolveHostImpl
        });
        const blockmap = parseBlockmap(blockmapRes.bytes);
        const baseBytes = fs.readFileSync(options.baseFilePath);
        const delta = await applyDifferentialUpdate({
          baseBytes,
          blockmapEntry: blockmap.files[0],
          artifactUrl: checkResult.artifactUrl,
          expectedSha256Hex: checkResult.expectedSha256Hex,
          expectedSha512Base64: checkResult.expectedSha512Base64,
          expectedSize: checkResult.artifact.size,
          trustedOrigin,
          fetchImpl: this.fetchImpl,
          resolveHostImpl: this.resolveHostImpl
        });
        finalBytes = delta.bytes;
        sha256Hex = delta.sha256Hex;
        sha512Base64 = delta.sha512Base64;
        differentialUsed = true;
        reusedBytes = delta.plan.reusedBytes;
        downloadedBytes = delta.plan.downloadBytes;
      } else {
        const fullRes = await fetchTrustedResource(checkResult.artifactUrl, {
          ...trustedOrigin,
          fetchImpl: this.fetchImpl,
          resolveHostImpl: this.resolveHostImpl
        });
        const verified = verifyArtifactDigest(fullRes.bytes, {
          expectedSha256Hex: checkResult.expectedSha256Hex,
          expectedSha512Base64: checkResult.expectedSha512Base64,
          expectedSize: checkResult.artifact.size
        });
        finalBytes = fullRes.bytes;
        sha256Hex = verified.sha256Hex;
        sha512Base64 = verified.sha512Base64;
        downloadedBytes = finalBytes.byteLength;
      }

      if (!isSafeArtifactFilename(checkResult.artifact.url)) {
        throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "安装器文件名非法");
      }

      fs.mkdirSync(this.downloadDir, { recursive: true });
      const targetPath = path.join(this.downloadDir, checkResult.artifact.url);
      const tmpPath = path.join(
        this.downloadDir,
        `.${checkResult.artifact.url}.${process.pid}.${Date.now()}.tmp`
      );
      try {
        fs.writeFileSync(tmpPath, finalBytes);
        fs.renameSync(tmpPath, targetPath);
      } catch (writeErr) {
        if (fs.existsSync(tmpPath)) {
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch {
            // 忽略临时文件清理异常
          }
        }
        throw writeErr;
      }

      this.stagedFilePath = targetPath;
      this.status = "verified";

      return {
        version: checkResult.latestVersion,
        channel: this.channel,
        filePath: targetPath,
        byteLength: finalBytes.byteLength,
        sha256Hex,
        sha512Base64,
        differentialUsed,
        reusedBytes,
        downloadedBytes
      };
    } catch (err) {
      this.status = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }
}
