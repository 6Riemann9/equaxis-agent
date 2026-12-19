import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildNoReleaseUpdateCheckResult, resolveChannelMetadataFetch } from "./updater-channel.js";
import { verifyArtifactDigest } from "./updater/digest.js";
import { applyDifferentialUpdate, parseBlockmap } from "./updater/differential.js";
import {
  isSafeArtifactFilename,
  parseSha256SumsManifest,
  selectUpdateArtifact
} from "./updater/manifest.js";
import { fetchTrustedResource } from "./updater/net-guard.js";
import { assertNoDowngrade, normalizeUpdateChannel, parseStrictSemVer } from "./updater/semver.js";
import {
  AutoUpdaterError,
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  DEFAULT_TRUSTED_UPDATE_HOSTS,
  MAX_BLOCKMAP_COMPRESSED_BYTES,
  MAX_MANIFEST_BYTES,
  UPDATE_CHANNELS,
  type AutoUpdaterErrorCode,
  type AutoUpdaterOptions,
  type AutoUpdaterState,
  type BlockmapFileEntry,
  type DifferentialBlockPlan,
  type DnsAddressRecord,
  type DownloadedUpdateResult,
  type FetchLikeFn,
  type ParsedBlockmap,
  type ParsedSemVer,
  type ResolveHostFn,
  type TrustedOriginOptions,
  type UpdateArtifactEntry,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdateManifest
} from "./updater/types.js";

export {
  AutoUpdaterError,
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  DEFAULT_TRUSTED_UPDATE_HOSTS,
  UPDATE_CHANNELS,
  type AutoUpdaterErrorCode,
  type AutoUpdaterOptions,
  type AutoUpdaterState,
  type BlockmapFileEntry,
  type DifferentialBlockPlan,
  type DnsAddressRecord,
  type DownloadedUpdateResult,
  type FetchLikeFn,
  type ParsedBlockmap,
  type ParsedSemVer,
  type ResolveHostFn,
  type TrustedOriginOptions,
  type UpdateArtifactEntry,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdateManifest
};

export {
  assertNoDowngrade,
  compareSemVer,
  isVersionAllowedForChannel,
  normalizeUpdateChannel,
  parseStrictSemVer,
  resolveMetadataFilename
} from "./updater/semver.js";

export {
  assertPublicDnsResolution,
  fetchTrustedResource,
  isPrivateOrReservedIp,
  validateTrustedUpdateUrl
} from "./updater/net-guard.js";

export {
  parseSha256SumsManifest,
  parseUpdateManifestYaml,
  selectUpdateArtifact
} from "./updater/manifest.js";

export {
  computeBlockChecksum,
  computeSha256Hex,
  computeSha512Base64,
  verifyArtifactDigest
} from "./updater/digest.js";

export {
  applyDifferentialUpdate,
  parseBlockmap,
  planDifferentialBlocks
} from "./updater/differential.js";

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
        channel: this.channel,
        platform: this.platform,
        owner: this.owner,
        repo: this.repo,
        tag: options.tag,
        allowedHosts: this.allowedHosts,
        maxManifestBytes: MAX_MANIFEST_BYTES,
        fetchImpl: this.fetchImpl,
        resolveHostImpl: this.resolveHostImpl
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
      let finalBytes: Buffer | null = null;
      let sha256Hex = "";
      let sha512Base64 = "";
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
        try {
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
        } catch (deltaErr) {
          if (
            deltaErr instanceof AutoUpdaterError &&
            (deltaErr.code === "ERR_UNTRUSTED_ORIGIN" ||
              deltaErr.code === "ERR_SIGNATURE_MISMATCH" ||
              deltaErr.code === "ERR_DELTA_BLOCK_MISMATCH" ||
              deltaErr.code === "ERR_CHECKSUM_MISMATCH")
          ) {
            throw deltaErr;
          }
          console.warn(
            `[auto-updater] 增量更新失败，自动回落全量下载: ${
              deltaErr instanceof Error ? deltaErr.message : String(deltaErr)
            }`
          );
        }
      }

      if (finalBytes === null) {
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
            // catch-ok: 写盘失败后清理临时文件 best-effort，外层即将抛出原始写入错误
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

/** 解析自动更新器默认签名校验策略：生产打包态默认要求 OS 代码签名校验，可通过环境变量配置证书指纹/Team ID 或显式降级。 */
export function resolveDefaultUpdaterSignaturePolicy(options: {
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
}): {
  requireCodeSignature: boolean;
  expectedWindowsThumbprints?: string[];
  expectedWindowsSubjectContains?: string[];
  expectedMacTeamIds?: string[];
} {
  const env = options.env ?? process.env;
  const allowUnsigned = env.EQUAXIS_UPDATE_ALLOW_UNSIGNED === "1";
  const forceRequire = env.EQUAXIS_UPDATE_REQUIRE_SIGNATURE === "1";
  const parseCsv = (raw: string | undefined): string[] | undefined => {
    const items = String(raw ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  };
  const expectedWindowsThumbprints = parseCsv(env.EQUAXIS_UPDATE_WIN_THUMBPRINTS);
  const expectedWindowsSubjectContains = parseCsv(env.EQUAXIS_UPDATE_WIN_SUBJECTS);
  const expectedMacTeamIds = parseCsv(env.EQUAXIS_UPDATE_MAC_TEAM_IDS);
  const requireCodeSignature =
    !allowUnsigned &&
    (options.isPackaged ||
      forceRequire ||
      Boolean(expectedWindowsThumbprints || expectedWindowsSubjectContains || expectedMacTeamIds));
  return {
    requireCodeSignature,
    ...(expectedWindowsThumbprints ? { expectedWindowsThumbprints } : {}),
    ...(expectedWindowsSubjectContains ? { expectedWindowsSubjectContains } : {}),
    ...(expectedMacTeamIds ? { expectedMacTeamIds } : {})
  };
}
