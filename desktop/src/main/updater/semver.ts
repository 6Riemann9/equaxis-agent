import { AutoUpdaterError, type ParsedSemVer, type UpdateChannel } from "./types.js";

const SEMVER_STRICT_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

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
  if (/[\u0000-\u001f\u007f\s/\\]/.test(rawVersion)) {
    throw new AutoUpdaterError(
      "ERR_INVALID_SEMVER",
      `版本号包含非法控制或路径字符: ${JSON.stringify(rawVersion)}`
    );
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
      throw new AutoUpdaterError(
        "ERR_INVALID_SEMVER",
        `SemVer prerelease 数字标识符禁止前导零: ${rawVersion}`
      );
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
