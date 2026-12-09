import { spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AutoUpdaterError,
  verifyArtifactDigest,
  type UpdateChannel
} from "./auto-updater.js";
import { verifyInstallerCodeSignature, type UpdateSignaturePolicy } from "./updater-signature.js";

/** 已完成校验并落盘暂存的安装器元数据记录 */
export interface StagedUpdateRecord {
  version: string;
  channel: UpdateChannel;
  filePath: string;
  byteLength: number;
  sha256Hex: string;
  sha512Base64: string;
}

export interface UpdateInstallPlan {
  command: string;
  args: string[];
  mode: "windows-nsis" | "macos-zip-replace" | "macos-dmg-open" | "linux-appimage-replace" | "linux-exec";
  scriptPath: string | null;
}

export type UpdateSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => { unref?: () => void };

export interface UpdaterInstallDeps {
  platform?: NodeJS.Platform;
  currentAppPath?: string;
  currentPid?: number;
  tempDir?: string;
  spawnImpl?: UpdateSpawnFn;
  onQuitApp?: () => void;
  signaturePolicy?: UpdateSignaturePolicy;
}

export interface UpdateInstallExecutionResult {
  ok: true;
  version: string;
  channel: UpdateChannel;
  filePath: string;
  launched: true;
  willQuit: boolean;
  mode: UpdateInstallPlan["mode"];
}

function isInsideRealDir(childRealPath: string, parentRealPath: string): boolean {
  const rel = path.relative(parentRealPath, childRealPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function resolveMacAppBundleTarget(currentAppPath?: string): string {
  const candidate = currentAppPath?.trim();
  if (candidate) {
    const appIdx = candidate.lastIndexOf(".app");
    if (appIdx !== -1) {
      return candidate.slice(0, appIdx + 4);
    }
  }
  return "/Applications/Equaxis Desktop.app";
}

function writePrivateScript(tempDir: string, prefix: string, lines: readonly string[]): string {
  fs.mkdirSync(tempDir, { recursive: true });
  const scriptPath = path.join(tempDir, `${prefix}-${process.pid}-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(scriptPath, 0o700);
    } catch {
      // catch-ok: 部分虚拟文件系统忽略 chmod，已在 writeFileSync 指定 0o700。
    }
  }
  return scriptPath;
}

/**
 * 安装前强安全检查：校验暂存文件路径位于受控更新目录内、扩展名合法，且 SHA-256 / SHA-512 / 体积零篡改。
 */
export function verifyStagedUpdateFile(
  record: StagedUpdateRecord,
  downloadDir: string,
  platform: NodeJS.Platform = process.platform
): { realFilePath: string; realDownloadDir: string } {
  const rawPath = String(record?.filePath ?? "").trim();
  if (!rawPath || /[\u0000-\u001f\u007f]/.test(rawPath) || rawPath.split(/[\\/]/).includes("..")) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "待安装更新路径非法");
  }
  if (!downloadDir || !fs.existsSync(downloadDir)) {
    throw new AutoUpdaterError("ERR_ARTIFACT_NOT_FOUND", `更新暂存目录不存在: ${downloadDir}`);
  }
  if (!fs.existsSync(rawPath)) {
    throw new AutoUpdaterError("ERR_ARTIFACT_NOT_FOUND", `待安装更新文件不存在: ${rawPath}`);
  }

  const realDownloadDir = fs.realpathSync(downloadDir);
  const realFilePath = fs.realpathSync(rawPath);
  if (!isInsideRealDir(realFilePath, realDownloadDir)) {
    throw new AutoUpdaterError(
      "ERR_UNTRUSTED_ORIGIN",
      `拒绝执行越界安装路径: ${realFilePath}（不在 ${realDownloadDir} 内）`
    );
  }
  const stat = fs.statSync(realFilePath);
  if (!stat.isFile()) {
    throw new AutoUpdaterError("ERR_ARTIFACT_NOT_FOUND", `待安装目标不是普通文件: ${realFilePath}`);
  }

  const lower = path.basename(realFilePath).toLowerCase();
  if (platform === "win32") {
    if (!lower.endsWith(".exe")) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `Windows 安装器扩展名非法: ${lower}`);
    }
  } else if (platform === "darwin") {
    if (!lower.endsWith(".zip") && !lower.endsWith(".dmg")) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `macOS 更新包扩展名非法: ${lower}`);
    }
  } else if (!lower.endsWith(".appimage")) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `Linux 更新包扩展名非法: ${lower}`);
  }

  const bytes = fs.readFileSync(realFilePath);
  verifyArtifactDigest(bytes, {
    expectedSha256Hex: record.sha256Hex,
    expectedSha512Base64: record.sha512Base64,
    expectedSize: record.byteLength
  });

  return { realFilePath, realDownloadDir };
}

/**
 * 依据操作系统与安装器形态构建分离重启安装命令计划。
 */
export function buildInstallCommandPlan(params: {
  filePath: string;
  platform?: NodeJS.Platform;
  currentAppPath?: string;
  currentPid?: number;
  tempDir?: string;
  requireMacCodesignVerify?: boolean;
  expectedMacTeamIds?: string[];
}): UpdateInstallPlan {
  const platform = params.platform ?? process.platform;
  const pid = params.currentPid ?? process.pid;
  const tempDir = params.tempDir ?? os.tmpdir();
  const filePath = params.filePath;

  if (platform === "win32") {
    return {
      command: filePath,
      args: ["/S", "--updated"],
      mode: "windows-nsis",
      scriptPath: null
    };
  }

  if (platform === "darwin") {
    const waitPidLoop = `while kill -0 ${Number(pid)} 2>/dev/null; do sleep 0.3; done`;
    if (filePath.toLowerCase().endsWith(".zip")) {
      const cleanedMacTeamIds = (params.expectedMacTeamIds ?? [])
        .map((id) => id.trim())
        .filter(Boolean);
      for (const teamId of cleanedMacTeamIds) {
        if (!/^[A-Za-z0-9]{1,32}$/.test(teamId)) {
          throw new AutoUpdaterError(
            "ERR_SIGNATURE_MISMATCH",
            `非法的 macOS TeamIdentifier 配置: ${teamId}`
          );
        }
      }
      const targetApp = resolveMacAppBundleTarget(params.currentAppPath);
      const extractDir = path.join(tempDir, `equaxis-mac-unpack-${pid}-${Date.now()}`);
      const scriptPath = writePrivateScript(tempDir, "equaxis-mac-install", [
        "#!/bin/sh",
        "set -eu",
        waitPidLoop,
        `EXTRACT_DIR=${quotePosixShellArg(extractDir)}`,
        `TARGET_APP=${quotePosixShellArg(targetApp)}`,
        'rm -rf "$EXTRACT_DIR"',
        'mkdir -p "$EXTRACT_DIR"',
        `ditto -x -k ${quotePosixShellArg(filePath)} "$EXTRACT_DIR"`,
        'SRC_APP=$(find "$EXTRACT_DIR" -maxdepth 2 -name "*.app" -print -quit)',
        'if [ -z "$SRC_APP" ]; then echo "No .app found in update archive" >&2; exit 1; fi',
        ...(params.requireMacCodesignVerify ? ['codesign --verify --deep --strict "$SRC_APP"'] : []),
        ...(cleanedMacTeamIds.length > 0
          ? [
              'TEAM_ID=$(codesign -dv --verbose=4 "$SRC_APP" 2>&1 | sed -n \'s/^[[:space:]]*TeamIdentifier=//p\' | head -n 1)',
              `case "$TEAM_ID" in ${cleanedMacTeamIds.join("|")}) ;; *) echo "macOS TeamIdentifier mismatch: $TEAM_ID" >&2; exit 1 ;; esac`
            ]
          : []),
        'BACKUP_APP="${TARGET_APP}.backup-old"',
        'rm -rf "$BACKUP_APP"',
        'if [ -d "$TARGET_APP" ]; then mv "$TARGET_APP" "$BACKUP_APP"; fi',
        'if ! ditto "$SRC_APP" "$TARGET_APP"; then',
        '  if [ -d "$BACKUP_APP" ]; then mv "$BACKUP_APP" "$TARGET_APP"; fi',
        "  exit 1",
        "fi",
        'rm -rf "$BACKUP_APP" "$EXTRACT_DIR"',
        'open -n "$TARGET_APP"'
      ]);
      return {
        command: "/bin/sh",
        args: [scriptPath],
        mode: "macos-zip-replace",
        scriptPath
      };
    }

    const scriptPath = writePrivateScript(tempDir, "equaxis-mac-dmg", [
      "#!/bin/sh",
      "set -eu",
      waitPidLoop,
      `open ${quotePosixShellArg(filePath)}`
    ]);
    return {
      command: "/bin/sh",
      args: [scriptPath],
      mode: "macos-dmg-open",
      scriptPath
    };
  }

  const targetAppImage = (params.currentAppPath ?? process.env.APPIMAGE ?? "").trim();
  if (targetAppImage) {
    const scriptPath = writePrivateScript(tempDir, "equaxis-linux-install", [
      "#!/bin/sh",
      "set -eu",
      `while kill -0 ${Number(pid)} 2>/dev/null; do sleep 0.3; done`,
      `SRC=${quotePosixShellArg(filePath)}`,
      `DST=${quotePosixShellArg(targetAppImage)}`,
      'chmod +x "$SRC"',
      'mv -f "$SRC" "$DST"',
      'nohup "$DST" >/dev/null 2>&1 &'
    ]);
    return {
      command: "/bin/sh",
      args: [scriptPath],
      mode: "linux-appimage-replace",
      scriptPath
    };
  }

  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    // catch-ok: 部分非原生 Linux 挂载卷不支持 chmod，忽略后交由 spawn 执行校验。
  }
  return {
    command: filePath,
    args: [],
    mode: "linux-exec",
    scriptPath: null
  };
}

/**
 * 强校验已暂存安装包摘要与安全路径后，脱离当前进程拉起安装器并触发应用退出完成更新升级。
 */
export function executeStagedUpdateInstall(params: {
  record: StagedUpdateRecord;
  downloadDir: string;
  deps?: UpdaterInstallDeps;
}): UpdateInstallExecutionResult {
  const deps = params.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const { realFilePath } = verifyStagedUpdateFile(params.record, params.downloadDir, platform);
  verifyInstallerCodeSignature({
    filePath: realFilePath,
    platform,
    policy: deps.signaturePolicy
  });

  const requireMacCodesignVerify = Boolean(
    deps.signaturePolicy?.requireCodeSignature || deps.signaturePolicy?.expectedMacTeamIds?.length
  );

  const plan = buildInstallCommandPlan({
    filePath: realFilePath,
    platform,
    currentAppPath: deps.currentAppPath ?? (platform === "linux" ? process.env.APPIMAGE : process.execPath),
    currentPid: deps.currentPid ?? process.pid,
    tempDir: deps.tempDir ?? params.downloadDir,
    requireMacCodesignVerify,
    expectedMacTeamIds: deps.signaturePolicy?.expectedMacTeamIds
  });

  const spawnFn: UpdateSpawnFn =
    deps.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, args, opts));

  const child = spawnFn(plan.command, plan.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child?.unref?.();

  let willQuit = false;
  if (typeof deps.onQuitApp === "function") {
    deps.onQuitApp();
    willQuit = true;
  }

  return {
    ok: true,
    version: params.record.version,
    channel: params.record.channel,
    filePath: realFilePath,
    launched: true,
    willQuit,
    mode: plan.mode
  };
}
