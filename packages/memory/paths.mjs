import { resolveEquaxisHomeDir, resolveGitDirectoriesPure, resolveProjectCanonicalRoot } from "#protocol/equaxis-paths";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assertSafePathSegments, isSameOrInside, resolveSafeRealPath } from "#protocol/path-safety";

// A repository's own .git file is not proof of membership in an approved worktree.
// Only follow a linked worktree with a matching backlink in the common repository.
export function resolveMemoryProjectRoot(cwd) {
  const physical = stripWindowsExtendedPrefix(fs.realpathSync.native(cwd));
  const git = resolveGitDirectoriesPure(physical);
  if (!git) return physical;
  const root = stripWindowsExtendedPrefix(resolveProjectCanonicalRoot(physical));
  const repo = stripWindowsExtendedPrefix(fs.realpathSync.native(git.repoRoot));
  if (path.relative(repo, root) === "") return root;
  try {
    const admin = stripWindowsExtendedPrefix(fs.realpathSync.native(git.gitDir));
    if (path.relative(path.join(root, ".git", "worktrees"), path.dirname(admin)) !== "") return repo;
    const link = fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim();
    const resolvedLink = path.resolve(admin, link);
    const canonicalLink = fs.existsSync(resolvedLink)
      ? stripWindowsExtendedPrefix(fs.realpathSync.native(resolvedLink))
      : stripWindowsExtendedPrefix(resolvedLink);
    if (path.relative(canonicalLink, path.join(repo, ".git")) === "") return root;
  } catch {
    // catch-ok: an incomplete worktree must qualify under its own path.
  }
  return repo;
}

export function resolveCrossProjectMemoryRoot({storeDir="",homeDir,env}={}) {
  const home=resolveEquaxisHomeDir(homeDir,env);
  return storeDir ? path.resolve(home,storeDir) : path.join(home,"memory","cross-project");
}

const DEFAULT_WORKSPACE_PLACEHOLDERS = new Set([".equaxis/memory", ".pi/memory"]);
const DEFAULT_WORKSPACE_FALLBACK = ".equaxis/memory";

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
 * 解析当前工作区的 Git 公共根目录，确保同一仓库下的所有 worktree 共享同一份项目记忆。
 * 非 Git 目录、位于 `node_modules` 沙箱子目录内或命令失败时回退为解析后的 cwd。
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
 * 解析项目记忆根目录：
 * - 显式绝对 rootDir 或非默认相对 rootDir 优先生效；
 * - storage === "workspace" 落盘在工作区内 `.equaxis/memory`；
 * - 默认（project-global）落盘在 `~/.equaxis/projects/<slug>-<hash12>/memory/`。
 */
export function resolveMemoryRoot({
  cwd = process.cwd(),
  rootDir = "",
  storage = "project-global",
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
  return path.join(equaxisHome, "projects", slug, "memory");
}

/**
 * 严格校验并解析 memory_20250818 工具传入路径，确保永远被囚禁在 memoryRoot 内。
 * 复用 `#protocol/path-safety` 拦截路径穿越（..）、NUL 字节、盘符/UNC、NTFS ADS（:）、
 * 末尾点/空格、Windows 保留设备名以及悬空 symlink / junction 逃逸（fail-closed）。
 */
export function assertMemoryPathInside(memoryRoot, rawTargetPath = ".") {
  if (typeof memoryRoot !== "string" || !memoryRoot.trim()) {
    throw new Error("Memory root directory must be a non-empty string");
  }
  if (typeof rawTargetPath !== "string") {
    throw new Error("Memory path must be a string");
  }
  if (rawTargetPath.includes("\0")) {
    throw new Error("Memory path must not contain null bytes");
  }

  const resolvedRoot = path.resolve(memoryRoot);
  let relativeInput = rawTargetPath;

  if (/^[A-Za-z]:/.test(relativeInput) || /^(?:\\\\|\/\/)/.test(relativeInput)) {
    throw new Error(`Memory path escapes root (drive or UNC path rejected): ${rawTargetPath}`);
  }

  if (
    relativeInput === "" ||
    relativeInput === "." ||
    relativeInput === "./" ||
    relativeInput === "/memories" ||
    relativeInput === "/memories/" ||
    relativeInput === "/"
  ) {
    relativeInput = "";
  } else if (relativeInput.startsWith("/memories/")) {
    relativeInput = relativeInput.slice("/memories/".length);
  } else if (relativeInput.startsWith("/") || relativeInput.startsWith("\\")) {
    throw new Error(`Memory path escapes root (absolute path rejected): ${rawTargetPath}`);
  }

  const cleanSegments = assertSafePathSegments(relativeInput, {
    allowEmpty: true,
    allowAbsolute: false,
    allowDrivePrefix: false,
    rejectUnc: true,
    rejectTraversal: true
  });

  const absPath = cleanSegments.length
    ? path.resolve(resolvedRoot, ...cleanSegments)
    : resolvedRoot;

  if (!isSameOrInside(resolvedRoot, absPath)) {
    throw new Error(`Memory path escapes root: ${rawTargetPath}`);
  }

  // 统一委托给 resolveSafeRealPath 执行逐段 lstat + 悬空符号链接解析（fail-closed）
  const realPath = resolveSafeRealPath(absPath, resolvedRoot);

  return {
    root: resolvedRoot,
    absPath,
    realPath,
    relPath: cleanSegments.join("/")
  };
}
