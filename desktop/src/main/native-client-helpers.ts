import fs from "node:fs";
import path from "node:path";
import { importRepoModule, resolveDesktopRoot, resolveRepoRoot } from "./paths.js";

const FALLBACK_PI_ENV_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["PI_CODING_AGENT_DIR", "EQUAXIS_AGENT_DIR"],
  ["PI_SESSION_FILE", "EQUAXIS_SESSION_FILE"],
  ["PI_SESSION_ID", "EQUAXIS_SESSION_ID"],
  ["PI_PROVIDER", "EQUAXIS_PROVIDER"],
  ["PI_MODEL", "EQUAXIS_MODEL"],
  ["PI_REASONING_LEVEL", "EQUAXIS_REASONING_LEVEL"]
];

function sanitizeNativeChildEnvFallback(rawEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined));
  const findKeyCI = (upper: string) => Object.keys(out).find((k) => k.toUpperCase() === upper);
  for (const [legacyKey, equaxisKey] of FALLBACK_PI_ENV_PAIRS) {
    const srcKey = findKeyCI(legacyKey);
    const val = srcKey ? out[srcKey] : undefined;
    if (typeof val === "string" && val.trim()) {
      const dstKey = findKeyCI(equaxisKey);
      if (typeof (dstKey ? out[dstKey] : undefined) !== "string" || !out[dstKey!]?.trim()) out[dstKey ?? equaxisKey] = val;
    }
  }
  for (const key of Object.keys(out)) if (key.toUpperCase().startsWith("PI_")) delete out[key];
  return out;
}

export async function sanitizeNativeChildEnv(rawEnv: NodeJS.ProcessEnv, repoRoot: string): Promise<NodeJS.ProcessEnv> {
  try {
    const mod = await importRepoModule<{ sanitizeToolSubprocessEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv }>("packages/sandbox/index.mjs", repoRoot);
    if (typeof mod?.sanitizeToolSubprocessEnv === "function") return mod.sanitizeToolSubprocessEnv(rawEnv);
  } catch {
    // catch-ok: 测试临时根目录缺少 packages/sandbox 时回退至等义 PI_* 映射与剥离规则
  }
  return sanitizeNativeChildEnvFallback(rawEnv);
}

export const MALFORMED_STDOUT_PREVIEW_CHARS = 160;

export function formatMalformedStdoutPreview(
  line: string,
  maxChars: number = MALFORMED_STDOUT_PREVIEW_CHARS
): string {
  const normalized = line.replace(/[\r\n\t]+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}...`;
}

export type NativeBinaryProfile = "override" | "release" | "debug" | "packaged";

export interface ResolveNativeBinaryOptions {
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSyncImpl?: typeof fs.existsSync;
  statSyncImpl?: typeof fs.statSync;
}

interface NativeBinaryCandidateEntry {
  path: string;
  profile: Exclude<NativeBinaryProfile, "override">;
  mtimeMs: number;
  order: number;
}

function nativeProfilePriority(profile: Exclude<NativeBinaryProfile, "override">): number {
  if (profile === "release") return 0;
  if (profile === "debug") return 1;
  return 2;
}

/**
 * 查找 equaxis-native(.exe) 可执行文件路径：
 * 1. explicitPath / EQUAXIS_NATIVE_BIN 最高优先级；
 * 2. 多个候选产物（release / debug / resources/native）存在时，按 mtimeMs 降序选取最新编译版本；
 * 3. mtime 相等时优先 release，其次 debug，最后 packaged resources/native。
 */
export function resolveNativeBinaryPath(
  desktopRoot: string = resolveDesktopRoot(),
  explicitPath?: string,
  repoRoot: string = resolveRepoRoot(),
  options: ResolveNativeBinaryOptions = {}
): {
  path: string | null;
  profile?: NativeBinaryProfile;
  mtimeMs?: number;
  candidates: string[];
  explicitMissing?: string;
} {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;
  const statSyncImpl = options.statSyncImpl ?? fs.statSync;
  const exeName = platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const override = explicitPath?.trim() || env.EQUAXIS_NATIVE_BIN?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (existsSyncImpl(resolved)) {
      let mtimeMs: number | undefined;
      try {
        const st = statSyncImpl(resolved);
        if (st && typeof st.isFile === "function" && !st.isFile()) {
          return { path: null, candidates: [resolved], explicitMissing: resolved };
        }
        if (st && Number.isFinite(st.mtimeMs)) {
          mtimeMs = st.mtimeMs;
        }
      } catch {
        // catch-ok: 读取覆盖路径元数据失败时在真实 fs 下视为不可用
        if (existsSyncImpl === fs.existsSync && statSyncImpl === fs.statSync) {
          return { path: null, candidates: [resolved], explicitMissing: resolved };
        }
      }
      return {
        path: resolved,
        profile: "override",
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        candidates: [resolved]
      };
    }
    return { path: null, candidates: [resolved], explicitMissing: resolved };
  }

  const rawCandidates: Array<{ path: string; profile: Exclude<NativeBinaryProfile, "override"> }> = [
    {
      profile: "release",
      path: path.join(repoRoot, "crates", "equaxis-native", "target", "release", exeName)
    },
    {
      profile: "debug",
      path: path.join(repoRoot, "crates", "equaxis-native", "target", "debug", exeName)
    },
    {
      profile: "release",
      path: path.join(
        path.dirname(desktopRoot),
        "crates",
        "equaxis-native",
        "target",
        "release",
        exeName
      )
    },
    {
      profile: "debug",
      path: path.join(
        path.dirname(desktopRoot),
        "crates",
        "equaxis-native",
        "target",
        "debug",
        exeName
      )
    },
    {
      profile: "release",
      path: path.join(desktopRoot, "native", "target", "release", exeName)
    },
    {
      profile: "debug",
      path: path.join(desktopRoot, "native", "target", "debug", exeName)
    }
  ];

  const resourcesPath =
    options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    rawCandidates.push({
      profile: "packaged",
      path: path.join(resourcesPath, "native", exeName)
    });
  }

  const seen = new Set<string>();
  const uniqueCandidates: string[] = [];
  const uniqueEntries: Array<{ path: string; profile: Exclude<NativeBinaryProfile, "override"> }> =
    [];
  for (const candidate of rawCandidates) {
    const resolved = path.resolve(candidate.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    uniqueCandidates.push(resolved);
    uniqueEntries.push({ path: resolved, profile: candidate.profile });
  }

  const existing: NativeBinaryCandidateEntry[] = [];
  for (let idx = 0; idx < uniqueEntries.length; idx += 1) {
    const entry = uniqueEntries[idx];
    if (!existsSyncImpl(entry.path)) continue;
    let mtimeMs = 0;
    try {
      const st = statSyncImpl(entry.path);
      if (st && typeof st.isFile === "function" && !st.isFile()) {
        continue;
      }
      if (st && Number.isFinite(st.mtimeMs)) {
        mtimeMs = st.mtimeMs;
      }
    } catch {
      // catch-ok: 读取候选二进制 stat 失败时在真实 fs 下跳过该候选项
      if (existsSyncImpl === fs.existsSync && statSyncImpl === fs.statSync) {
        continue;
      }
    }
    existing.push({
      path: entry.path,
      profile: entry.profile,
      mtimeMs,
      order: idx
    });
  }

  if (existing.length > 0) {
    existing.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      const prioDiff = nativeProfilePriority(a.profile) - nativeProfilePriority(b.profile);
      if (prioDiff !== 0) return prioDiff;
      return a.order - b.order;
    });
    const best = existing[0];
    return {
      path: best.path,
      profile: best.profile,
      mtimeMs: best.mtimeMs,
      candidates: uniqueCandidates
    };
  }

  return { path: null, candidates: uniqueCandidates };
}
