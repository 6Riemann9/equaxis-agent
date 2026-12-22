import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";

const DEFAULT_WORKSPACE_PLACEHOLDERS = new Set([".equaxis/runtime/telemetry", ".pi/runtime/telemetry"]);
const DEFAULT_WORKSPACE_FALLBACK = ".equaxis/runtime/telemetry";

function isPortableAbsolute(target) {
  return path.isAbsolute(target) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(target);
}

function isContainedBelowNodeModules(cwd, ancestorRoot) {
  if (!/(?:^|[\\/])node_modules(?:[\\/]|$)/i.test(String(cwd ?? ""))) return false;
  return !/(?:^|[\\/])node_modules(?:[\\/]|$)/i.test(String(ancestorRoot ?? ""));
}

function stripWindowsExtendedPrefix(p) {
  const str = String(p ?? "");
  if (str.slice(0, 8).toLowerCase() === "\\\\?\\unc\\") {
    return `\\\\${str.slice(8)}`;
  }
  return str.replace(/^\\\\\?\\/, "");
}

/**
 * 解析当前工作区的 Git 公共根目录，确保同一仓库下的所有 worktree 共享同一遥测视图。
 * 纯只读操作；非 Git 目录、位于 `node_modules` 沙箱子目录内或命令失败时回退为解析后的 cwd。
 */
export function resolveGitCommonRoot(cwd, { execFileSyncImpl = execFileSync } = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  try {
    const raw = execFileSyncImpl("git", ["rev-parse", "--git-common-dir"], {
      cwd: resolvedCwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    });
    const trimmed = String(raw ?? "").trim();
    if (trimmed) {
      const commonDir = path.resolve(resolvedCwd, trimmed);
      const baseRoot =
        path.basename(commonDir).toLowerCase() === ".git"
          ? path.dirname(commonDir)
          : commonDir;
      if (!isContainedBelowNodeModules(resolvedCwd, baseRoot)) {
        if (fs.existsSync(baseRoot)) {
          try {
            return stripWindowsExtendedPrefix(fs.realpathSync.native(baseRoot));
          } catch {
            return baseRoot;
          }
        }
        return baseRoot;
      }
    }
  } catch {
    // catch-ok: 非 Git 仓或未安装 git 时静默回退到 cwd
  }
  if (fs.existsSync(resolvedCwd)) {
    try {
      return stripWindowsExtendedPrefix(fs.realpathSync.native(resolvedCwd));
    } catch {
      return resolvedCwd;
    }
  }
  return resolvedCwd;
}

/**
 * 将规范化仓库根路径转换为稳定且可读的项目目录标识 `<slug>-<hash12>`。
 */
export function projectSlugForRoot(canonicalRoot) {
  let normalized = path.resolve(String(canonicalRoot || process.cwd())).replace(/\\/g, "/");
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (process.platform === "win32") {
    normalized = normalized.toLowerCase();
  }
  const rawBase = path.posix.basename(normalized);
  const cleanedBase = /^[A-Za-z]:$/.test(rawBase) ? "drive" : rawBase;
  const slug =
    cleanedBase
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "workspace";
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

/**
 * 解析项目遥测根目录（只读，绝不自动创建目录）：
 * - 显式绝对 rootDir 优先生效；
 * - storage === "workspace" 落盘在工作区内 `.pi/runtime/telemetry`（或自定义 rootDir）；
 * - 默认（project-global）落盘在 `~/.equaxis/projects/<slug>-<hash12>/telemetry/`。
 */
export function resolveTelemetryRoot({
  cwd = process.cwd(),
  storage = "project-global",
  rootDir = "",
  homeDir,
  env = process.env,
  execFileSyncImpl
} = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const rawRoot = String(rootDir ?? "").trim();

  if (rawRoot && isPortableAbsolute(rawRoot)) {
    return path.resolve(rawRoot);
  }

  const normalizedRel = rawRoot
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");

  if (storage === "workspace") {
    return path.resolve(resolvedCwd, rawRoot || DEFAULT_WORKSPACE_FALLBACK);
  }

  if (rawRoot && !DEFAULT_WORKSPACE_PLACEHOLDERS.has(normalizedRel)) {
    return path.resolve(resolvedCwd, rawRoot);
  }

  const equaxisHome = resolveEquaxisHomeDir(homeDir, env);
  const commonRoot = resolveGitCommonRoot(resolvedCwd, { execFileSyncImpl });
  const slug = projectSlugForRoot(commonRoot);
  return path.join(equaxisHome, "projects", slug, "telemetry");
}

/**
 * 列出只读探测遥测数据时应依次检查的候选目录（优先主目录，兼容 `.equaxis/runtime/telemetry` 与历史 `.pi/runtime/telemetry`）。
 */
export function listTelemetryCandidateDirs({
  cwd = process.cwd(),
  storage = "project-global",
  rootDir = "",
  homeDir,
  env = process.env,
  execFileSyncImpl
} = {}) {
  const primary = resolveTelemetryRoot({ cwd, storage, rootDir, homeDir, env, execFileSyncImpl });
  const rawRoot = String(rootDir ?? "").trim();
  const normalizedRel = rawRoot
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");

  const candidates = [primary];
  if (!rawRoot || DEFAULT_WORKSPACE_PLACEHOLDERS.has(normalizedRel)) {
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const wsEquaxis = path.join(resolvedCwd, ".equaxis", "runtime", "telemetry");
    const wsLegacyPi = path.join(resolvedCwd, ".pi", "runtime", "telemetry");
    const seen = new Set(
      candidates.map((p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p)))
    );
    for (const alt of [wsEquaxis, wsLegacyPi]) {
      const key = process.platform === "win32" ? path.resolve(alt).toLowerCase() : path.resolve(alt);
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(alt);
      }
    }
  }
  return candidates;
}
