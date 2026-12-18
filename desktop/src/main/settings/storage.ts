import fs from "node:fs";
import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import type { StorageBucketItem, StorageStatsData } from "../../shared/protocol.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { importRepoModule } from "../paths.js";
import { readDesktopSettings } from "./settings.js";
import { defaultEquaxisHomeDir, resolveDesktopProjectRuntimeDir, resolveReadableSessionsDir } from "./shared.js";

function measureDirectoryStats(
  targetDir: string,
  options: { maxDepth?: number; maxEntries?: number } = {}
): { bytes: number; files: number } {
  const maxDepth = options.maxDepth ?? 8;
  const maxEntries = options.maxEntries ?? 6000;
  if (!targetDir || !fs.existsSync(targetDir)) return { bytes: 0, files: 0 };

  try {
    const rootStat = fs.lstatSync(targetDir);
    if (rootStat.isFile()) return { bytes: rootStat.size, files: 1 };
    if (!rootStat.isDirectory()) return { bytes: 0, files: 0 };
  } catch {
    return { bytes: 0, files: 0 };
  }

  let bytes = 0;
  let files = 0;
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: targetDir, depth: 0 }];

  while (stack.length > 0 && visited < maxEntries) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          files += 1;
        } catch {
          // catch-ok: 统计目录占用时安全跳过不可读文件
        }
      }
    }
  }

  return { bytes, files };
}

async function resolveTelemetryDirectory(
  resolvedCwd: string,
  config: Record<string, any> | null,
  repoRoot: string
): Promise<string> {
  const fallback = resolveDesktopProjectRuntimeDir(resolvedCwd, "telemetry");
  try {
    const obsMod = await importRepoModule<{
      resolveTelemetryRoot: (opts: {
        cwd?: string;
        storage?: string;
        rootDir?: string;
        env?: NodeJS.ProcessEnv;
      }) => string;
      listTelemetryCandidateDirs?: (opts: {
        cwd?: string;
        storage?: string;
        rootDir?: string;
        env?: NodeJS.ProcessEnv;
      }) => string[];
    }>("packages/observability/index.mjs", repoRoot);
    const opts = {
      cwd: resolvedCwd,
      storage: config?.observability?.storage,
      rootDir: config?.observability?.rootDir,
      env: process.env
    };
    const candidates = obsMod.listTelemetryCandidateDirs?.(opts) ?? [obsMod.resolveTelemetryRoot(opts)];
    const withFiles = candidates.find((dir) => measureDirectoryStats(dir).files > 0);
    return withFiles ?? candidates[0];
  } catch {
    // catch-ok: observability 模块不可用时退回本地隔离 telemetry 目录
    return fallback;
  }
}

/** 统计桌面设置、会话记录、遥测日志、运行时缓存、Skills 与 Cowork 产物磁盘占用。 */
export async function getStorageStats(
  cwd: string,
  services: EquaxisServices,
  options: {
    equaxisHomeDir?: string;
    settingsFile?: string;
    piSessionsDir?: string;
    userSkillsDir?: string;
  } = {}
): Promise<StorageStatsData> {
  const resolvedCwd = path.resolve(cwd);
  const equaxisHome = options.equaxisHomeDir ?? defaultEquaxisHomeDir();
  const piSessionsDir = options.piSessionsDir ?? resolveReadableSessionsDir();
  const userSkillsDir = options.userSkillsDir ?? path.join(equaxisHome, "skills");
  const settings = readDesktopSettings(
    options.settingsFile ?? path.join(equaxisHome, "desktop-settings.json")
  );
  const config = await services.loadConfigSafe(resolvedCwd);
  const telemetryDir = await resolveTelemetryDirectory(
    resolvedCwd,
    config,
    services.getRepoRoot()
  );

  const primaryCacheDir = resolveDesktopProjectRuntimeDir(resolvedCwd, "cache");
  const legacyCacheDir = path.join(resolvedCwd, ".pi", "runtime", "cache");
  const runtimeCacheDir =
    measureDirectoryStats(primaryCacheDir).files > 0 || !fs.existsSync(legacyCacheDir)
      ? primaryCacheDir
      : legacyCacheDir;
  const coworkArtifactsDir = settings.cowork.artifactsDir || path.join(equaxisHome, "cowork");

  const homeStat = measureDirectoryStats(equaxisHome, { maxDepth: 2 });
  const skillsStat = measureDirectoryStats(userSkillsDir);
  const coworkStat = measureDirectoryStats(coworkArtifactsDir);
  const telemetryStat = measureDirectoryStats(telemetryDir);
  const cacheStat = measureDirectoryStats(runtimeCacheDir);
  const sessionsStat = measureDirectoryStats(piSessionsDir);

  const buckets: StorageBucketItem[] = [
    {
      id: "settings-meta",
      label: "Desktop Settings & Policies",
      path: equaxisHome,
      bytes: Math.max(0, homeStat.bytes - skillsStat.bytes - coworkStat.bytes),
      files: Math.max(0, homeStat.files - skillsStat.files - coworkStat.files),
      clearable: false
    },
    {
      id: "sessions",
      label: "Session Transcripts",
      path: piSessionsDir,
      bytes: sessionsStat.bytes,
      files: sessionsStat.files,
      clearable: false
    },
    {
      id: "telemetry-logs",
      label: "Telemetry & Diagnostic Logs",
      path: telemetryDir,
      bytes: telemetryStat.bytes,
      files: telemetryStat.files,
      clearable: true
    },
    {
      id: "runtime-cache",
      label: "Runtime Cache",
      path: runtimeCacheDir,
      bytes: cacheStat.bytes,
      files: cacheStat.files,
      clearable: true
    },
    {
      id: "skills",
      label: "User Skills",
      path: userSkillsDir,
      bytes: skillsStat.bytes,
      files: skillsStat.files,
      clearable: false
    },
    {
      id: "cowork",
      label: "Cowork Artifacts",
      path: coworkArtifactsDir,
      bytes: coworkStat.bytes,
      files: coworkStat.files,
      clearable: false
    }
  ];

  const totalBytes = buckets.reduce((acc, b) => acc + b.bytes, 0);
  return {
    totalBytes,
    dataDir: equaxisHome,
    buckets
  };
}

/** 清理可安全清空的遥测日志或运行时缓存，并返回更新后的磁盘占用统计。 */
export async function clearStorageTarget(
  cwd: string,
  target: "logs" | "cache",
  services: EquaxisServices,
  options: {
    equaxisHomeDir?: string;
    settingsFile?: string;
    piSessionsDir?: string;
    userSkillsDir?: string;
  } = {}
): Promise<StorageStatsData> {
  if (target !== "logs" && target !== "cache") {
    throw new Error(`Invalid clear storage target: ${String(target)}`);
  }

  const resolvedCwd = path.resolve(cwd);
  const config = await services.loadConfigSafe(resolvedCwd);

  if (target === "logs") {
    const telemetryDir = await resolveTelemetryDirectory(
      resolvedCwd,
      config,
      services.getRepoRoot()
    );

    if (fs.existsSync(telemetryDir)) {
      for (const entry of fs.readdirSync(telemetryDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (
          entry.name.endsWith(".jsonl") ||
          entry.name.endsWith(".gz") ||
          entry.name.endsWith(".log")
        ) {
          try {
            fs.unlinkSync(path.join(telemetryDir, entry.name));
          } catch (err) {
            // 忽略被占用的日志文件并输出脱敏告警
            console.warn(
              `[Equaxis Storage] failed to remove telemetry file (${entry.name}): ${redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })}`
            );
          }
        }
      }
    }
  } else if (target === "cache") {
    const cacheDirs = [
      resolveDesktopProjectRuntimeDir(resolvedCwd, "cache"),
      resolveDesktopProjectRuntimeDir(resolvedCwd, "tmp"),
      path.join(resolvedCwd, ".equaxis", "runtime", "cache"),
      path.join(resolvedCwd, ".equaxis", "runtime", "tmp"),
      path.join(resolvedCwd, ".pi", "runtime", "cache"),
      path.join(resolvedCwd, ".pi", "runtime", "tmp")
    ];
    for (const dir of cacheDirs) {
      if (!fs.existsSync(dir)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return await getStorageStats(resolvedCwd, services, options);
}
