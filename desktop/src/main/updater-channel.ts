import { parseUpdateManifestYaml } from "./updater/manifest.js";
import { fetchTrustedResource } from "./updater/net-guard.js";
import {
  compareSemVer,
  isVersionAllowedForChannel,
  parseStrictSemVer,
  resolveMetadataFilename
} from "./updater/semver.js";
import {
  AutoUpdaterError,
  type FetchLikeFn,
  type ParsedSemVer,
  type ResolveHostFn,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdateManifest
} from "./updater/types.js";

/** GitHub Releases 列表中与更新解析相关的轻量结构 */
interface GitHubReleaseSummary {
  tag_name?: string;
  prerelease?: boolean;
  draft?: boolean;
}

export interface ResolveChannelMetadataInput {
  channel: UpdateChannel;
  platform: NodeJS.Platform;
  owner: string;
  repo: string;
  tag?: string;
  allowedHosts: readonly string[];
  maxManifestBytes: number;
  fetchImpl?: FetchLikeFn;
  resolveHostImpl?: ResolveHostFn;
}

export type ResolveChannelMetadataResult =
  | { noReleaseYet: true; metadataUrl: string }
  | { noReleaseYet: false; metadataUrl: string; manifest: UpdateManifest };

function isHttp404Error(err: unknown): boolean {
  return err instanceof AutoUpdaterError && err.code === "ERR_HTTP_STATUS" && err.details?.status === 404;
}

function buildDownloadBase(owner: string, repo: string, tag?: string): string {
  if (tag) {
    const cleanTag = tag.startsWith("v") ? tag : `v${tag}`;
    return `https://github.com/${owner}/${repo}/releases/download/${cleanTag}`;
  }
  return `https://github.com/${owner}/${repo}/releases/latest/download`;
}

/**
 * 构造无可用发布版本时的标准无更新结果，避免仓库仅有 prerelease 时向稳定通道用户抛出 404。
 */
export function buildNoReleaseUpdateCheckResult(
  channel: UpdateChannel,
  currentVersion: string,
  metadataUrl: string
): UpdateCheckResult {
  return {
    updateAvailable: false,
    channel,
    currentVersion,
    latestVersion: currentVersion,
    metadataUrl,
    sha256SumsUrl: "",
    artifact: { url: "", sha512: "" },
    artifactUrl: "",
    blockmapUrl: null,
    expectedSha256Hex: null,
    expectedSha512Base64: ""
  };
}

async function fetchManifestWithOptionalFallback(
  urls: readonly string[],
  input: ResolveChannelMetadataInput
): Promise<{ metadataUrl: string; manifest: UpdateManifest } | null> {
  const { owner, repo, allowedHosts, maxManifestBytes, fetchImpl, resolveHostImpl } = input;
  for (const url of urls) {
    try {
      const res = await fetchTrustedResource(url, {
        owner,
        repo,
        allowedHosts,
        maxBytes: maxManifestBytes,
        fetchImpl,
        resolveHostImpl
      });
      return {
        metadataUrl: url,
        manifest: parseUpdateManifestYaml(res.bytes.toString("utf8"))
      };
    } catch (err) {
      if (isHttp404Error(err)) continue;
      throw err;
    }
  }
  return null;
}

async function hasGitHubStableRelease(input: ResolveChannelMetadataInput): Promise<boolean> {
  const { owner, repo, allowedHosts, maxManifestBytes, fetchImpl, resolveHostImpl } = input;
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  try {
    await fetchTrustedResource(apiUrl, {
      owner,
      repo,
      allowedHosts,
      headers: { Accept: "application/vnd.github+json" },
      maxBytes: maxManifestBytes,
      fetchImpl,
      resolveHostImpl
    });
    return true;
  } catch (err) {
    if (isHttp404Error(err)) return false;
    throw err;
  }
}

/**
 * 按 stable / beta 通道解析并下载最新可用发布元数据，处理仅存在 prerelease 时的 404 问题。
 */
export async function resolveChannelMetadataFetch(
  input: ResolveChannelMetadataInput
): Promise<ResolveChannelMetadataResult> {
  const { channel, platform, owner, repo, tag, allowedHosts, maxManifestBytes, fetchImpl, resolveHostImpl } = input;
  const latestFilename = resolveMetadataFilename(platform, "stable");
  const channelFilename = resolveMetadataFilename(platform, channel);

  // 1. 显式指定 Tag：优先读取通道专属元数据；beta 通道允许回退至同 Tag 下的 latest*.yml
  if (tag) {
    const base = buildDownloadBase(owner, repo, tag);
    const candidates =
      channel === "beta" && channelFilename !== latestFilename
        ? [`${base}/${channelFilename}`, `${base}/${latestFilename}`]
        : [`${base}/${channelFilename}`];
    for (const url of candidates) {
      try {
        const res = await fetchTrustedResource(url, {
          owner,
          repo,
          allowedHosts,
          maxBytes: maxManifestBytes,
          fetchImpl,
          resolveHostImpl
        });
        return {
          noReleaseYet: false,
          metadataUrl: url,
          manifest: parseUpdateManifestYaml(res.bytes.toString("utf8"))
        };
      } catch (err) {
        if (isHttp404Error(err) && url !== candidates[candidates.length - 1]) continue;
        throw err;
      }
    }
  }

  // 2. stable 通道：消费 releases/latest，若仓库尚无正式非 prerelease 版本则返回无更新而非 404
  if (channel === "stable") {
    const latestUrl = `${buildDownloadBase(owner, repo)}/${latestFilename}`;
    try {
      const res = await fetchTrustedResource(latestUrl, {
        owner,
        repo,
        allowedHosts,
        maxBytes: maxManifestBytes,
        fetchImpl,
        resolveHostImpl
      });
      return {
        noReleaseYet: false,
        metadataUrl: latestUrl,
        manifest: parseUpdateManifestYaml(res.bytes.toString("utf8"))
      };
    } catch (err) {
      if (isHttp404Error(err)) {
        const stableExists = await hasGitHubStableRelease(input);
        if (!stableExists) {
          return { noReleaseYet: true, metadataUrl: latestUrl };
        }
      }
      throw err;
    }
  }

  // 3. beta 通道：先经可信 GitHub Releases API 检索最新非 draft 且符合通道策略的版本
  const listApiUrl = `https://api.github.com/repos/${owner}/${repo}/releases?per_page=10`;
  try {
    const listRes = await fetchTrustedResource(listApiUrl, {
      owner,
      repo,
      allowedHosts,
      headers: { Accept: "application/vnd.github+json" },
      maxBytes: maxManifestBytes,
      fetchImpl,
      resolveHostImpl
    });
    let parsedList: unknown = null;
    try {
      parsedList = JSON.parse(listRes.bytes.toString("utf8"));
    } catch {
      parsedList = null;
    }
    if (Array.isArray(parsedList)) {
      const candidates: Array<{ tagName: string; semver: ParsedSemVer }> = [];
      for (const rawItem of parsedList as GitHubReleaseSummary[]) {
        if (!rawItem || rawItem.draft || typeof rawItem.tag_name !== "string") continue;
        try {
          const semver = parseStrictSemVer(rawItem.tag_name.trim());
          if (isVersionAllowedForChannel(semver, "beta")) {
            candidates.push({ tagName: rawItem.tag_name.trim(), semver });
          }
        } catch {
          // catch-ok: 跳过仓库内非 SemVer 历史标签，避免干扰正常更新版本排序。
        }
      }
      candidates.sort((a, b) => compareSemVer(b.semver, a.semver));

      for (const cand of candidates) {
        const base = buildDownloadBase(owner, repo, cand.tagName);
        const urls =
          channelFilename !== latestFilename
            ? [`${base}/${channelFilename}`, `${base}/${latestFilename}`]
            : [`${base}/${channelFilename}`];
        const fetched = await fetchManifestWithOptionalFallback(urls, input);
        if (fetched) {
          return { noReleaseYet: false, ...fetched };
        }
      }
      return { noReleaseYet: true, metadataUrl: listApiUrl };
    }
  } catch (err) {
    if (!isHttp404Error(err)) {
      throw err;
    }
  }

  // 兼容仅 Stub 了静态 releases/latest/download/beta*.yml 的离线测试夹具
  const legacyBetaUrl = `${buildDownloadBase(owner, repo)}/${channelFilename}`;
  try {
    const legacyRes = await fetchTrustedResource(legacyBetaUrl, {
      owner,
      repo,
      allowedHosts,
      maxBytes: maxManifestBytes,
      fetchImpl,
      resolveHostImpl
    });
    return {
      noReleaseYet: false,
      metadataUrl: legacyBetaUrl,
      manifest: parseUpdateManifestYaml(legacyRes.bytes.toString("utf8"))
    };
  } catch (err) {
    if (isHttp404Error(err)) {
      return { noReleaseYet: true, metadataUrl: legacyBetaUrl };
    }
    throw err;
  }
}
