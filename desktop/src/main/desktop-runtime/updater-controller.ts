import fs from "node:fs";
import path from "node:path";
import { resolveNetworkProfilePolicy } from "../../shared/network-profile.js";
import type { UpdateCheckResult, UpdateDownloadResult, UpdateInstallResult } from "../../shared/protocol.js";
import { readDesktopSettings } from "../desktop-settings.js";
import {
  AutoUpdaterError,
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  EquaxisAutoUpdater,
  normalizeUpdateChannel,
  type UpdateChannel,
  type UpdateCheckResult as AutoUpdaterCheckResult
} from "../auto-updater.js";
import { checkDesktopUpdates, type NotificationDispatchDeps } from "../notifications-service.js";
import {
  executeStagedUpdateInstall,
  type StagedUpdateRecord,
  type UpdaterInstallDeps
} from "../updater-installer.js";
import type { EquaxisAutoUpdaterOptions } from "./types.js";

export function readDesktopPackageVersion(desktopRoot: string): string {
  try {
    const pkgPath = path.join(desktopRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch (err) {
    console.warn(
      "[desktop-runtime] failed to read desktop package.json version:",
      err instanceof Error ? err.message : String(err)
    );
  }
  return "1.5.0";
}

export class DesktopUpdateController {
  private readonly autoUpdaters = new Map<UpdateChannel, EquaxisAutoUpdater>();
  private readonly cachedUpdateChecks = new Map<UpdateChannel, AutoUpdaterCheckResult>();
  private readonly stagedDownloads = new Map<UpdateChannel, StagedUpdateRecord>();
  private lastCheckedUpdateChannel: UpdateChannel = "stable";
  private readonly appVersion: string;
  private readonly settingsFile: string;
  private readonly autoUpdaterOptions?: Partial<EquaxisAutoUpdaterOptions>;
  private readonly legacyFetchImpl?: NotificationDispatchDeps["fetchImpl"];
  private readonly updaterInstallDeps?: UpdaterInstallDeps;

  constructor(params: {
    appVersion: string;
    settingsFile: string;
    autoUpdaterOptions?: Partial<EquaxisAutoUpdaterOptions>;
    legacyFetchImpl?: NotificationDispatchDeps["fetchImpl"];
    updaterInstallDeps?: UpdaterInstallDeps;
  }) {
    this.appVersion = params.appVersion;
    this.settingsFile = params.settingsFile;
    this.autoUpdaterOptions = params.autoUpdaterOptions;
    this.legacyFetchImpl = params.legacyFetchImpl;
    this.updaterInstallDeps = params.updaterInstallDeps;
    if (params.autoUpdaterOptions?.channel !== undefined) {
      try {
        this.lastCheckedUpdateChannel = normalizeUpdateChannel(params.autoUpdaterOptions.channel);
      } catch {
        this.lastCheckedUpdateChannel = "stable";
      }
    }
  }

  private getAutoUpdater(channel: UpdateChannel): EquaxisAutoUpdater {
    const existing = this.autoUpdaters.get(channel);
    if (existing) return existing;
    const opts = this.autoUpdaterOptions ?? {};
    const defaultDownloadDir = path.join(path.dirname(this.settingsFile), "updates");
    const updater = new EquaxisAutoUpdater({
      ...opts,
      currentVersion: opts.currentVersion ?? this.appVersion,
      channel,
      downloadDir: opts.downloadDir ?? defaultDownloadDir
    });
    this.autoUpdaters.set(channel, updater);
    return updater;
  }

  private formatAutoUpdaterError(err: unknown): string {
    if (err instanceof AutoUpdaterError) {
      return `[${err.code}] ${err.message}`;
    }
    return err instanceof Error ? err.message : String(err);
  }

  async checkUpdates(params?: { channel?: "stable" | "beta" }): Promise<UpdateCheckResult> {
    const nowFn = this.autoUpdaterOptions?.now ?? (() => new Date());
    const checkedAt = nowFn().toISOString();
    const networkProfile = readDesktopSettings(this.settingsFile).system.networkProfile ?? "online";
    const policy = resolveNetworkProfilePolicy(networkProfile);
    if (!policy.allowAutoUpdateCheck) {
      return {
        ok: false,
        currentVersion: this.autoUpdaterOptions?.currentVersion ?? this.appVersion,
        hasUpdate: false,
        channel: normalizeUpdateChannel(params?.channel ?? this.autoUpdaterOptions?.channel ?? "stable"),
        checkedAt,
        error: "[ERR_OFFLINE_PROFILE] Auto-update checks are disabled while system.networkProfile is 'offline'"
      };
    }

    // 兼容仅注入 notificationFetchImpl 返回旧式 GitHub /releases/latest JSON Mock 的测试场景
    const useLegacyCheckOnly =
      !params?.channel &&
      !this.autoUpdaterOptions?.channel &&
      !this.autoUpdaterOptions?.fetchImpl &&
      Boolean(this.legacyFetchImpl);

    if (useLegacyCheckOnly) {
      return await checkDesktopUpdates({
        currentVersion: this.appVersion,
        fetchImpl: this.legacyFetchImpl,
        networkProfile
      });
    }

    let channel: UpdateChannel = this.lastCheckedUpdateChannel;
    try {
      channel = normalizeUpdateChannel(
        params?.channel ?? this.autoUpdaterOptions?.channel ?? "stable"
      );
      const updater = this.getAutoUpdater(channel);
      const result = await updater.checkForUpdates();
      this.cachedUpdateChecks.set(channel, result);
      this.lastCheckedUpdateChannel = channel;

      const owner = this.autoUpdaterOptions?.owner ?? DEFAULT_GITHUB_OWNER;
      const repo = this.autoUpdaterOptions?.repo ?? DEFAULT_GITHUB_REPO;
      const hasArtifact = Boolean(result.artifact.url);
      const tag = result.latestVersion.startsWith("v")
        ? result.latestVersion
        : `v${result.latestVersion}`;

      return {
        ok: true,
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        hasUpdate: result.updateAvailable,
        releaseUrl:
          hasArtifact || result.updateAvailable
            ? `https://github.com/${owner}/${repo}/releases/tag/${tag}`
            : `https://github.com/${owner}/${repo}/releases`,
        ...(result.releaseDate
          ? { publishedAt: result.releaseDate, releaseDate: result.releaseDate }
          : {}),
        checkedAt,
        channel: result.channel,
        ...(result.artifactUrl ? { artifactUrl: result.artifactUrl } : {}),
        ...(result.artifact.url ? { artifactName: result.artifact.url } : {}),
        blockmapAvailable: Boolean(result.blockmapUrl),
        ...(result.expectedSha512Base64 ? { expectedSha512Base64: result.expectedSha512Base64 } : {}),
        ...(result.expectedSha256Hex
          ? { expectedSha256Hex: result.expectedSha256Hex }
          : {})
      };
    } catch (err) {
      this.cachedUpdateChecks.delete(channel);
      return {
        ok: false,
        currentVersion: this.autoUpdaterOptions?.currentVersion ?? this.appVersion,
        hasUpdate: false,
        channel,
        checkedAt,
        error: this.formatAutoUpdaterError(err)
      };
    }
  }

  async downloadUpdate(params?: {
    channel?: "stable" | "beta";
    requireSha256?: boolean;
    baseFilePath?: string;
  }): Promise<UpdateDownloadResult> {
    let channel: UpdateChannel = this.lastCheckedUpdateChannel;
    const networkProfile = readDesktopSettings(this.settingsFile).system.networkProfile ?? "online";
    if (!resolveNetworkProfilePolicy(networkProfile).allowAutoUpdateCheck) {
      return {
        ok: false,
        version: "",
        channel: normalizeUpdateChannel(params?.channel ?? this.autoUpdaterOptions?.channel ?? channel),
        filePath: "",
        byteLength: 0,
        sha256Hex: "",
        sha512Base64: "",
        differentialUsed: false,
        reusedBytes: 0,
        downloadedBytes: 0,
        error: "[ERR_OFFLINE_PROFILE] Auto-update download is disabled while system.networkProfile is 'offline'"
      };
    }
    let latestVersion = "";
    try {
      channel = normalizeUpdateChannel(
        params?.channel ??
          this.autoUpdaterOptions?.channel ??
          this.lastCheckedUpdateChannel ??
          "stable"
      );
      const updater = this.getAutoUpdater(channel);
      let checkResult = this.cachedUpdateChecks.get(channel);
      if (!checkResult) {
        checkResult = await updater.checkForUpdates();
        this.cachedUpdateChecks.set(channel, checkResult);
      }
      this.lastCheckedUpdateChannel = channel;
      latestVersion = checkResult.latestVersion;

      const downloaded = await updater.downloadAndVerifyUpdate(checkResult, {
        ...(params?.baseFilePath ? { baseFilePath: params.baseFilePath } : {}),
        ...(params?.requireSha256 !== undefined ? { requireSha256: params.requireSha256 } : {})
      });
      this.stagedDownloads.set(channel, {
        version: downloaded.version,
        channel: downloaded.channel,
        filePath: downloaded.filePath,
        byteLength: downloaded.byteLength,
        sha256Hex: downloaded.sha256Hex,
        sha512Base64: downloaded.sha512Base64
      });
      return {
        ok: true,
        version: downloaded.version,
        channel: downloaded.channel,
        filePath: downloaded.filePath,
        byteLength: downloaded.byteLength,
        sha256Hex: downloaded.sha256Hex,
        sha512Base64: downloaded.sha512Base64,
        differentialUsed: downloaded.differentialUsed,
        reusedBytes: downloaded.reusedBytes,
        downloadedBytes: downloaded.downloadedBytes
      };
    } catch (err) {
      this.stagedDownloads.delete(channel);
      return {
        ok: false,
        version: latestVersion,
        channel,
        filePath: "",
        byteLength: 0,
        sha256Hex: "",
        sha512Base64: "",
        differentialUsed: false,
        reusedBytes: 0,
        downloadedBytes: 0,
        error: this.formatAutoUpdaterError(err)
      };
    }
  }

  async installUpdate(params?: { channel?: "stable" | "beta" }): Promise<UpdateInstallResult> {
    let channel: UpdateChannel = this.lastCheckedUpdateChannel;
    let staged: StagedUpdateRecord | undefined;
    try {
      channel = normalizeUpdateChannel(
        params?.channel ??
          this.autoUpdaterOptions?.channel ??
          this.lastCheckedUpdateChannel ??
          "stable"
      );
      staged = this.stagedDownloads.get(channel);
      if (!staged) {
        return {
          ok: false,
          version: "",
          channel,
          filePath: "",
          launched: false,
          willQuit: false,
          error: "[ERR_STAGED_UPDATE_MISSING] 当前尚未下载并校验更新安装包，请先下载后再安装升级"
        };
      }
      const downloadDir =
        this.autoUpdaterOptions?.downloadDir ?? path.join(path.dirname(this.settingsFile), "updates");
      return executeStagedUpdateInstall({
        record: staged,
        downloadDir,
        deps: this.updaterInstallDeps
      });
    } catch (err) {
      return {
        ok: false,
        version: staged?.version ?? "",
        channel,
        filePath: staged?.filePath ?? "",
        launched: false,
        willQuit: false,
        error: this.formatAutoUpdaterError(err)
      };
    }
  }
}
