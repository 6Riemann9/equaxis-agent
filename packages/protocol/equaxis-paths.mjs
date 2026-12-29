import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPathInsideBase, isSameOrInside } from "./path-safety.mjs";

export const EQUAXIS_HOME_DIR_NAME = ".equaxis";
export const LEGACY_PI_DIR_NAME = ".pi";
export const PERSONAL_HOME_DIR_NAME = "personal";
export const PERSONAL_WORKSPACE_DIR_NAME = "workspace";

const WINDOWS_EXTENDED_PREFIX_RE = /^\\\\\?\\/;
const PORTABLE_ABSOLUTE_RE = /^([A-Za-z]:[\\/]|[\\/]{2})/;

const MANAGED_GIT_EXCLUDE_START = "# >>> equaxis-managed >>>";
const MANAGED_GIT_EXCLUDE_END = "# <<< equaxis-managed <<<";
export const DEFAULT_GIT_EXCLUDE_RULES = Object.freeze([
  ".pi/runtime/",
  ".pi/companion/",
  ".pi/auth.json",
  ".pi/sessions/",
  ".pi/tmp/",
  ".equaxis/runtime/",
  ".equaxis/companion/",
  ".equaxis/auth.json",
  ".equaxis/sessions/",
  ".equaxis/tmp/"
]);

const DEFAULT_AGENT_COPY_FILES = Object.freeze([
  "auth.json",
  "models.json",
  "models-store.json",
  "settings.json",
  "mcp.json",
  "trust.json",
  "crashes.json",
  ".env",
  "keybindings.json",
  "SYSTEM.md"
]);

const DEFAULT_AGENT_COPY_DIRS = Object.freeze([
  "sessions",
  "skills",
  "themes",
  "extensions",
  "prompts",
  "workflows",
  "bin"
]);

function normalizePathForCompare(target, platform = process.platform) {
  const resolved = path.resolve(String(target ?? ""));
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameFsPath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

function isPortableAbsolutePath(target) {
  const str = String(target ?? "");
  return path.isAbsolute(str) || PORTABLE_ABSOLUTE_RE.test(str);
}

function stripTrailingSeparators(target) {
  const str = String(target ?? "");
  if (str.length <= 1) return str;
  return str.replace(/[\\/]+$/, "") || str;
}

function isFileSystemRoot(targetPath) {
  const resolved = path.resolve(String(targetPath ?? ""));
  const parsed = path.parse(resolved);
  return sameFsPath(resolved, parsed.root);
}

/**
 * 解析用户主目录根路径。
 * 若误传入 `<home>/.pi/agent` 或 `<home>/.equaxis/agent`，会自动归一化回 `<home>`。
 */
export function resolveUserHomeDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  const raw = typeof homeDir === "string" ? homeDir.trim() : "";
  if (raw) {
    const resolved = path.resolve(raw);
    const base = path.basename(resolved).toLowerCase();
    const parent = path.basename(path.dirname(resolved)).toLowerCase();
    if (base === "agent" && (parent === LEGACY_PI_DIR_NAME || parent === EQUAXIS_HOME_DIR_NAME)) {
      return path.dirname(path.dirname(resolved));
    }
    return resolved;
  }

  const eqHome =
    (typeof env?.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env?.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  if (eqHome) {
    return path.resolve(eqHome);
  }

  const home = typeof env?.HOME === "string" ? env.HOME.trim() : "";
  const userProfile = typeof env?.USERPROFILE === "string" ? env.USERPROFILE.trim() : "";
  if (platform === "win32") {
    if (home && !home.startsWith("/")) return path.resolve(home);
    if (userProfile) return path.resolve(userProfile);
    return os.homedir();
  }
  if (home) return path.resolve(home);
  if (userProfile) return path.resolve(userProfile);
  return os.homedir();
}

/**
 * 将以 `~`、`~/` 或 `~\` 开头的路径展开到指定的用户主目录。
 * @param {string | undefined | null} rawPath
 * @param {string} homeDir
 * @returns {string}
 */
export function expandLeadingTilde(rawPath, homeDir) {
  const trimmed = String(rawPath ?? "").trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * 解析显式环境变量指定的 Agent 配置目录（`EQUAXIS_AGENT_DIR` 优先于 `PI_CODING_AGENT_DIR`），
 * 自动展开前导 `~`；未设定时返回空字符串。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {string} [homeDir]
 * @param {string} [platform]
 * @returns {string}
 */
export function resolveExplicitAgentDir(
  env = process.env,
  homeDir,
  platform = process.platform
) {
  const explicit =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (!explicit) return "";
  const baseHome = resolveUserHomeDir(homeDir, env, platform);
  return path.resolve(expandLeadingTilde(explicit, baseHome));
}

/** 返回 Equaxis 全局状态根目录（默认 `<home>/.equaxis`）。 */
export function resolveEquaxisHomeDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  return path.join(resolveUserHomeDir(homeDir, env, platform), EQUAXIS_HOME_DIR_NAME);
}

/** 返回 Equaxis 个人顶层空间目录（默认 `<home>/.equaxis/personal`）。 */
export function resolvePersonalHomeDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  return path.join(resolveEquaxisHomeDir(homeDir, env, platform), PERSONAL_HOME_DIR_NAME);
}

/** 返回脱离 Git 仓库的个人默认工作目录（默认 `<home>/.equaxis/personal/workspace`）。 */
export function resolvePersonalWorkspaceDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  return path.join(resolvePersonalHomeDir(homeDir, env, platform), PERSONAL_WORKSPACE_DIR_NAME);
}

/**
 * 解析个人顶层空间下的受控数据路径（阻断路径穿越与符号链接逃逸）。
 * @param {string} relPath
 * @param {{ homeDir?: string; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; platform?: string }} [options]
 * @returns {string}
 */
export function resolvePersonalDataPath(
  relPath,
  { homeDir, env = process.env, platform = process.platform } = {}
) {
  const personalRoot = resolvePersonalHomeDir(homeDir, env, platform);
  const raw = String(relPath ?? "").trim();
  if (!raw) {
    return personalRoot;
  }
  return assertPathInsideBase(raw, personalRoot).absPath;
}

/**
 * 判断目标目录是否位于 Equaxis 个人顶层空间或其默认工作区内（兼容 Windows 大小写路径）。
 * @param {string | undefined | null} targetPath
 * @param {{ homeDir?: string; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; platform?: string }} [options]
 * @returns {boolean}
 */
export function isPersonalWorkspace(
  targetPath,
  { homeDir, env = process.env, platform = process.platform } = {}
) {
  const raw = typeof targetPath === "string" ? targetPath.trim() : "";
  if (!raw) return false;
  const resolved = path.resolve(raw);
  const personalRoot = resolvePersonalHomeDir(homeDir, env, platform);
  if (platform === "win32") {
    const normTarget = resolved.toLowerCase();
    const normRoot = path.resolve(personalRoot).toLowerCase();
    return normTarget === normRoot || normTarget.startsWith(`${normRoot}\\`) || normTarget.startsWith(`${normRoot}/`);
  }
  return isSameOrInside(personalRoot, resolved);
}

/** 返回历史遗留 Pi Agent 配置目录（`<home>/.pi/agent`）。 */
export function resolveLegacyPiAgentDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  return path.join(resolveUserHomeDir(homeDir, env, platform), LEGACY_PI_DIR_NAME, "agent");
}

/**
 * 解析 Equaxis Agent 配置目录（默认 `<home>/.equaxis/agent`）。
 * 显式 `EQUAXIS_AGENT_DIR` / `PI_CODING_AGENT_DIR` 优先于默认路径（即使调用方传入了 `homeDir`）；
 * 未设定时固定落在该主目录下的 `.equaxis/agent`。
 */
export function resolveEquaxisAgentDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  const explicitAgentDir = resolveExplicitAgentDir(env, homeDir, platform);
  if (explicitAgentDir) {
    return explicitAgentDir;
  }
  const baseHome = resolveUserHomeDir(homeDir, env, platform);
  return path.join(baseHome, EQUAXIS_HOME_DIR_NAME, "agent");
}

/** 返回用户级自定义技能目录（`<home>/.equaxis/skills`）。 */
export function defaultUserSkillsDir(
  homeDir,
  env = process.env,
  platform = process.platform
) {
  return path.join(resolveEquaxisHomeDir(homeDir, env, platform), "skills");
}

function copyMissingFile(src, dst, stats) {
  if (fs.lstatSync(dst, { throwIfNoEntry: false })) return;
  const srcStat = fs.lstatSync(src);
  if (!srcStat.isFile()) return;
  const dstDir = path.dirname(dst);
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const mode = (srcStat.mode & 0o777) || 0o600;
  const tmp = path.join(dstDir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  let srcFd = -1;
  let dstFd = -1;
  try {
    dstFd = fs.openSync(tmp, "wx", mode);
    srcFd = fs.openSync(src, "r");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
      let offset = 0;
      while (offset < bytesRead) {
        offset += fs.writeSync(dstFd, buf, offset, bytesRead - offset);
      }
    }
    fs.closeSync(srcFd);
    srcFd = -1;
    fs.closeSync(dstFd);
    dstFd = -1;
    if (fs.lstatSync(dst, { throwIfNoEntry: false })) return;
    fs.renameSync(tmp, dst);
    stats.copiedFiles++;
  } finally {
    if (srcFd !== -1) {
      try {
        fs.closeSync(srcFd);
      } catch {
        // catch-ok: 清理阶段关闭已打开源文件句柄失败不影响异常传播
      }
    }
    if (dstFd !== -1) {
      try {
        fs.closeSync(dstFd);
      } catch {
        // catch-ok: 清理阶段关闭临时文件句柄失败不影响临时文件删除
      }
    }
    fs.rmSync(tmp, { force: true });
  }
}

function copyTreeNoClobber(srcDir, dstDir, stats) {
  const source = fs.lstatSync(srcDir, { throwIfNoEntry: false });
  if (!source || source.isSymbolicLink()) return;
  if (!source.isDirectory()) throw new Error(`Expected a migration directory at ${srcDir}`);
  if (fs.lstatSync(dstDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to follow a migration destination link at ${dstDir}`);
  }
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeNoClobber(srcPath, dstPath, stats);
    } else if (entry.isFile()) {
      copyMissingFile(srcPath, dstPath, stats);
    }
  }
}

/**
 * 幂等、非破坏性地将旧 `<home>/.pi/agent` 凭据、模型配置、会话记录，以及旧版用户技能（`<home>/.pi/agent/skills`、`<home>/.pi/skills`）
 * 与桌面端项目注册表（`desktop-projects.json`）镜像迁移至 `<home>/.equaxis/` 对应标准路径。
 * - 绝不删除旧 `~/.pi` 源数据；
 * - 绝不覆盖目标目录中已存在的文件；
 * - 若目标 `agentDir` 被环境变量显式重定向至非默认位置（例如测试隔离目录），自动跳过迁移。
 */
export function migrateLegacyPiAgentDirIfNeeded({
  homeDir,
  env = process.env,
  platform = process.platform,
  force = false
} = {}) {
  const userHome = resolveUserHomeDir(homeDir, env, platform);
  const equaxisHomeDir = resolveEquaxisHomeDir(homeDir, env, platform);
  const defaultTargetDir = path.join(equaxisHomeDir, "agent");
  const effectiveTargetDir = resolveEquaxisAgentDir(homeDir, env, platform);
  const legacyDir = path.join(userHome, LEGACY_PI_DIR_NAME, "agent");
  const legacySkillsDir = path.join(userHome, LEGACY_PI_DIR_NAME, "skills");
  const legacyAgentSkillsDir = path.join(legacyDir, "skills");
  const userSkillsTargetDir = defaultUserSkillsDir(homeDir, env, platform);
  const legacyAgentProjectsFile = path.join(legacyDir, "desktop-projects.json");
  const equaxisAgentProjectsFile = path.join(defaultTargetDir, "desktop-projects.json");
  const targetProjectsFile = path.join(equaxisHomeDir, "desktop-projects.json");

  if (!sameFsPath(effectiveTargetDir, defaultTargetDir, platform)) {
    return { migrated: false, reason: "custom-agent-dir", targetDir: effectiveTargetDir, legacyDir };
  }
  const hasLegacyAgent = fs.existsSync(legacyDir);
  const hasLegacySkills = fs.existsSync(legacySkillsDir);
  const hasPendingEquaxisAgentProjects =
    Boolean(fs.lstatSync(equaxisAgentProjectsFile, { throwIfNoEntry: false })?.isFile()) &&
    !fs.lstatSync(targetProjectsFile, { throwIfNoEntry: false });
  if (!hasLegacyAgent && !hasLegacySkills && !hasPendingEquaxisAgentProjects) {
    return { migrated: false, reason: "no-legacy-dir", targetDir: effectiveTargetDir, legacyDir };
  }

  const markerPath = path.join(effectiveTargetDir, ".equaxis-migrated.json");
  const stats = { copiedFiles: 0 };
  try {
    if (!force && fs.existsSync(markerPath)) {
      try {
        const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
        if (marker?.version === 1 && typeof marker.migratedAt === "string") {
          return { migrated: false, reason: "already-migrated", targetDir: effectiveTargetDir, legacyDir };
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // An interrupted marker write must not suppress the next migration.
      }
    }
    fs.mkdirSync(effectiveTargetDir, { recursive: true, mode: 0o700 });
    if (hasLegacyAgent) {
      for (const fileName of DEFAULT_AGENT_COPY_FILES) {
        const src = path.join(legacyDir, fileName);
        const dst = path.join(effectiveTargetDir, fileName);
        if (fs.lstatSync(src, { throwIfNoEntry: false })?.isFile()) copyMissingFile(src, dst, stats);
      }
      for (const dirName of DEFAULT_AGENT_COPY_DIRS) {
        copyTreeNoClobber(path.join(legacyDir, dirName), path.join(effectiveTargetDir, dirName), stats);
      }
    }
    // 将旧版用户技能（~/.pi/agent/skills 与 ~/.pi/skills）同步迁移至 ~/.equaxis/skills（不覆写已有文件）
    copyTreeNoClobber(legacyAgentSkillsDir, userSkillsTargetDir, stats);
    copyTreeNoClobber(legacySkillsDir, userSkillsTargetDir, stats);
    // 将旧版项目注册表无覆盖迁移至 ~/.equaxis/desktop-projects.json
    if (fs.lstatSync(equaxisAgentProjectsFile, { throwIfNoEntry: false })?.isFile()) {
      copyMissingFile(equaxisAgentProjectsFile, targetProjectsFile, stats);
    }
    if (fs.lstatSync(legacyAgentProjectsFile, { throwIfNoEntry: false })?.isFile()) {
      copyMissingFile(legacyAgentProjectsFile, targetProjectsFile, stats);
    }
    const markerPayload = JSON.stringify(
      {
        version: 1,
        from: legacyDir,
        migratedAt: new Date().toISOString(),
        copiedFiles: stats.copiedFiles
      },
      null,
      2
    );
    const temp = path.join(effectiveTargetDir, `.equaxis-migrated-${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, `${markerPayload}\n`, { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, markerPath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return {
      migrated: true,
      copiedFiles: stats.copiedFiles,
      targetDir: effectiveTargetDir,
      legacyDir
    };
  } catch (err) {
    return {
      migrated: false,
      reason: "error",
      error: err instanceof Error ? err.message : String(err),
      targetDir: effectiveTargetDir,
      legacyDir
    };
  }
}

/**
 * 读取定位全局 Agent 文件（优先 `~/.equaxis/agent/<file>`，不存在时只读兼容回退 `~/.pi/agent/<file>`）。
 */
export function resolveReadableAgentFilePath(
  fileName,
  { homeDir, env = process.env, platform = process.platform } = {}
) {
  const agentDir = resolveEquaxisAgentDir(homeDir, env, platform);
  const primary = path.join(agentDir, fileName);
  if (fs.existsSync(primary)) return primary;

  const userHome = resolveUserHomeDir(homeDir, env, platform);
  const defaultAgentDir = path.join(userHome, EQUAXIS_HOME_DIR_NAME, "agent");
  if (sameFsPath(agentDir, defaultAgentDir, platform)) {
    const legacy = path.join(userHome, LEGACY_PI_DIR_NAME, "agent", fileName);
    if (fs.existsSync(legacy)) return legacy;
  }
  return primary;
}

/**
 * 纯 Node 向上探测 Git 仓库根目录、gitDir 与 commonDir（零子进程开销，兼容普通 `.git/` 与 Worktree `gitdir:`/`commondir`）。
 */
export function resolveGitDirectoriesPure(startPath) {
  let cursor = path.resolve(String(startPath || process.cwd()));
  while (true) {
    if (path.basename(cursor).toLowerCase() === "node_modules") {
      return null;
    }
    const dotGit = path.join(cursor, ".git");
    try {
      const st = fs.lstatSync(dotGit);
      let gitDir = "";
      if (st.isDirectory() || st.isSymbolicLink()) {
        const resolved = st.isSymbolicLink() ? fs.realpathSync.native(dotGit) : dotGit;
        if (fs.existsSync(path.join(resolved, "HEAD"))) {
          gitDir = resolved;
        }
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (match?.[1]) {
          const candidate = path.resolve(cursor, match[1]);
          if (fs.existsSync(path.join(candidate, "HEAD"))) {
            gitDir = candidate;
          }
        }
      }
      if (gitDir) {
        let commonDir = gitDir;
        const commonDirFile = path.join(gitDir, "commondir");
        if (fs.existsSync(commonDirFile)) {
          const rel = fs.readFileSync(commonDirFile, "utf8").trim();
          if (rel) {
            commonDir = path.resolve(gitDir, rel);
          }
        }
        return { repoRoot: cursor, gitDir, commonDir };
      }
    } catch {
      // catch-ok: 无权访问或当前层级不存在 .git 时继续向父目录探测
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

/** 解析用于分桶隔离的规范化项目根（若为 linked worktree，归并到共享仓库主根）。 */
export function resolveProjectCanonicalRoot(projectRoot) {
  const resolved = path.resolve(String(projectRoot || process.cwd()));
  const gitDirs = resolveGitDirectoriesPure(resolved);
  const candidate = gitDirs
    ? path.basename(gitDirs.commonDir).toLowerCase() === ".git"
      ? path.dirname(gitDirs.commonDir)
      : gitDirs.commonDir
    : resolved;

  if (fs.existsSync(candidate)) {
    try {
      return fs.realpathSync.native(candidate).replace(WINDOWS_EXTENDED_PREFIX_RE, "");
    } catch {
      // catch-ok: realpath 解析失败时回退词法路径
    }
  }
  return candidate;
}

/**
 * 将规范化项目根转换为与 `packages/memory`、`packages/observability` 完全一致的 `<slug>-<hash12>` 标识。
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

/** 返回项目的用户隔离数据根目录：`~/.equaxis/projects/<slug>-<hash12>`。 */
export function resolveEquaxisProjectDataDir(
  projectRoot,
  { homeDir, env = process.env, platform = process.platform } = {}
) {
  const canonical = resolveProjectCanonicalRoot(projectRoot);
  const slug = projectSlugForRoot(canonical);
  return path.join(resolveEquaxisHomeDir(homeDir, env, platform), "projects", slug);
}

function normalizeRelInput(rawDir) {
  return String(rawDir ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function isDefaultRuntimePathPlaceholder(normalizedRel, defaultSubdir = "") {
  if (!normalizedRel) return true;
  const cleanSub = normalizeRelInput(defaultSubdir);
  const candidates = new Set([".pi/runtime", ".equaxis/runtime"]);
  if (cleanSub) {
    candidates.add(`.pi/runtime/${cleanSub}`);
    candidates.add(`.equaxis/runtime/${cleanSub}`);
    candidates.add(cleanSub);
  }
  return candidates.has(normalizedRel);
}

/**
 * 解析项目运行态目录（默认隔离落盘在 `~/.equaxis/projects/<slug>-<hash12>/runtime[/<subdir>]`）。
 * - 显式绝对路径或自定义非占位相对路径（含 `storage === "workspace"`）仍尊崇调用方意图；
 * - 默认或 `.pi/runtime*` / `.equaxis/runtime*` 占位值统一转向用户隔离目录，保证工作区零 `.pi` 创建。
 */
export function resolveProjectRuntimeDir(
  projectRoot,
  {
    rawDir = "",
    defaultSubdir = "",
    storage = "project-global",
    homeDir,
    env = process.env,
    platform = process.platform
  } = {}
) {
  const resolvedProjectRoot = path.resolve(String(projectRoot || process.cwd()));
  const raw = String(rawDir ?? "").trim();
  const cleanSub = normalizeRelInput(defaultSubdir);

  if (raw && isPortableAbsolutePath(raw)) {
    return path.resolve(raw);
  }

  const normRel = normalizeRelInput(raw);
  if (storage === "workspace") {
    const rel = raw || (cleanSub ? `${EQUAXIS_HOME_DIR_NAME}/runtime/${cleanSub}` : `${EQUAXIS_HOME_DIR_NAME}/runtime`);
    return path.resolve(resolvedProjectRoot, rel);
  }

  if (raw && !isDefaultRuntimePathPlaceholder(normRel, cleanSub)) {
    return path.resolve(resolvedProjectRoot, raw);
  }

  const projectDataDir = resolveEquaxisProjectDataDir(resolvedProjectRoot, { homeDir, env, platform });
  const subSegments = cleanSub ? cleanSub.split("/").filter(Boolean) : [];
  return path.join(projectDataDir, "runtime", ...subSegments);
}

/** 返回运行态读取候选目录（按新用户隔离目录优先、工作区 `.equaxis/runtime` 与遗留 `.pi/runtime` 兼容降序）。 */
export function listProjectRuntimeCandidateDirs(
  projectRoot,
  options = {}
) {
  const resolvedProjectRoot = path.resolve(String(projectRoot || process.cwd()));
  const primary = resolveProjectRuntimeDir(resolvedProjectRoot, options);
  const cleanSub = normalizeRelInput(options.defaultSubdir || "");
  const subSegments = cleanSub ? cleanSub.split("/").filter(Boolean) : [];
  const raw = String(options.rawDir ?? "").trim();
  const normRel = normalizeRelInput(raw);

  const candidates = [primary];
  if (!raw || isDefaultRuntimePathPlaceholder(normRel, cleanSub)) {
    const wsEquaxis = path.join(resolvedProjectRoot, EQUAXIS_HOME_DIR_NAME, "runtime", ...subSegments);
    const wsLegacyPi = path.join(resolvedProjectRoot, LEGACY_PI_DIR_NAME, "runtime", ...subSegments);
    for (const candidate of [wsEquaxis, wsLegacyPi]) {
      if (!candidates.some((item) => sameFsPath(item, candidate, options.platform))) {
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/**
 * 解析项目 Companion 状态目录（默认 `~/.equaxis/projects/<slug>-<hash12>/companion`）。
 */
export function resolveProjectCompanionDir(
  projectRoot,
  {
    rawDir = "",
    storage = "project-global",
    homeDir,
    env = process.env,
    platform = process.platform
  } = {}
) {
  const resolvedProjectRoot = path.resolve(String(projectRoot || process.cwd()));
  const raw = String(rawDir ?? "").trim();
  if (raw && isPortableAbsolutePath(raw)) {
    return path.resolve(raw);
  }
  const normRel = normalizeRelInput(raw);
  if (storage === "workspace") {
    return path.resolve(resolvedProjectRoot, raw || `${EQUAXIS_HOME_DIR_NAME}/companion`);
  }
  if (raw && normRel !== ".pi/companion" && normRel !== ".equaxis/companion") {
    return path.resolve(resolvedProjectRoot, raw);
  }
  const projectDataDir = resolveEquaxisProjectDataDir(resolvedProjectRoot, { homeDir, env, platform });
  return path.join(projectDataDir, "companion");
}

/** 返回 Companion 读取候选目录（新隔离目录优先，兼容工作区遗留 `.equaxis/companion` 与 `.pi/companion`）。 */
export function listProjectCompanionCandidateDirs(projectRoot, options = {}) {
  const resolvedProjectRoot = path.resolve(String(projectRoot || process.cwd()));
  const primary = resolveProjectCompanionDir(resolvedProjectRoot, options);
  const out = [primary];
  for (const fallback of [
    path.join(resolvedProjectRoot, EQUAXIS_HOME_DIR_NAME, "companion"),
    path.join(resolvedProjectRoot, LEGACY_PI_DIR_NAME, "companion")
  ]) {
    if (!out.some((item) => sameFsPath(item, fallback, options.platform))) {
      out.push(fallback);
    }
  }
  return out;
}

/** 解析其余非 runtime 项目集中数据子目录（如 `exports`、`marketplace`），同样收敛到项目隔离根。 */
export function resolveProjectBucketSubdir(
  projectRoot,
  bucketName,
  {
    rawDir = "",
    homeDir,
    env = process.env,
    platform = process.platform
  } = {}
) {
  const resolvedProjectRoot = path.resolve(String(projectRoot || process.cwd()));
  const raw = String(rawDir ?? "").trim();
  if (raw && isPortableAbsolutePath(raw)) {
    return path.resolve(raw);
  }
  const normRel = normalizeRelInput(raw);
  const cleanBucket = normalizeRelInput(bucketName);
  if (
    raw &&
    normRel !== `.pi/${cleanBucket}` &&
    normRel !== `.equaxis/${cleanBucket}`
  ) {
    return path.resolve(resolvedProjectRoot, raw);
  }
  return path.join(
    resolveEquaxisProjectDataDir(resolvedProjectRoot, { homeDir, env, platform }),
    ...cleanBucket.split("/").filter(Boolean)
  );
}

/**
 * 校验路径安全地位于当前工作区根或其专属的用户隔离数据目录（`~/.equaxis/projects/<slug>-<hash12>`）内部，
 * 阻断路径穿越、符号链接逃逸与跨项目访问。
 */
export function assertPathInsideProjectOrRuntime(
  targetPath,
  projectRoot,
  {
    allowedRoots = [],
    baseDirForRelative = "",
    homeDir,
    env = process.env,
    platform = process.platform
  } = {}
) {
  const resolvedProjectRoot = path.resolve(String(projectRoot || process.cwd()));
  const projectDataDir = resolveEquaxisProjectDataDir(resolvedProjectRoot, { homeDir, env, platform });
  const roots = [resolvedProjectRoot, projectDataDir, ...allowedRoots.filter(Boolean).map((item) => path.resolve(item))];

  const rawTarget = String(targetPath ?? "");
  if (isPortableAbsolutePath(rawTarget)) {
    for (const root of roots) {
      try {
        return assertPathInsideBase(rawTarget, root);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes("Symlink escapes sandbox root") ||
          msg.includes("Symlink resolution exceeded maximum depth") ||
          msg.includes("Path validation failed:") ||
          msg.includes("Path traversal is forbidden:")
        ) {
          throw err;
        }
      }
    }
    throw new Error(`Path escapes project and runtime roots: ${targetPath}`);
  }

  const relBase = baseDirForRelative ? path.resolve(baseDirForRelative) : projectDataDir;
  for (const root of roots) {
    if (isSameOrInside(root, relBase)) {
      if (!rawTarget.trim()) {
        return assertPathInsideBase(rawTarget, root);
      }
      const sep = relBase.endsWith("/") || relBase.endsWith("\\") ? "" : path.sep;
      return assertPathInsideBase(`${relBase}${sep}${rawTarget}`, root);
    }
  }
  return assertPathInsideBase(rawTarget, resolvedProjectRoot);
}

/** 返回项目内配置文件的读写候选列表：先 `.equaxis/<rel>`，再遗留 `.pi/<rel>`。 */
export function listProjectConfigCandidatePaths(projectRoot, relFile) {
  const resolvedRoot = path.resolve(String(projectRoot || process.cwd()));
  const cleanRel = stripTrailingSeparators(String(relFile ?? "").replace(/^[\\/]+/, ""));
  return [
    path.join(resolvedRoot, EQUAXIS_HOME_DIR_NAME, cleanRel),
    path.join(resolvedRoot, LEGACY_PI_DIR_NAME, cleanRel)
  ];
}

/** 读取解析项目内配置文件路径（`.equaxis/` 优先，兼容已有 `.pi/`）。 */
export function resolveProjectConfigReadPath(projectRoot, relFile) {
  const candidates = listProjectConfigCandidatePaths(projectRoot, relFile);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/** 写入项目内配置文件的目标路径（统一落盘在 `.equaxis/`）。 */
export function resolveProjectConfigWritePath(projectRoot, relFile) {
  const resolvedRoot = path.resolve(String(projectRoot || process.cwd()));
  const cleanRel = stripTrailingSeparators(String(relFile ?? "").replace(/^[\\/]+/, ""));
  return path.join(resolvedRoot, EQUAXIS_HOME_DIR_NAME, cleanRel);
}

/**
 * 向上查找 Equaxis 项目根目录（同时识别 `.equaxis/equaxis.json` 与 `.pi/equaxis.json`）。
 * 若祖先停在家目录且起始路径并非家目录本身，忽略家目录上的配置文件防止误穿透。
 */
export function findEquaxisProjectRoot(
  startDir,
  { fallbackRoot = startDir, homeDir, env = process.env, platform = process.platform } = {}
) {
  const startResolved = path.resolve(String(startDir || process.cwd()));
  const userHome = path.resolve(resolveUserHomeDir(homeDir, env, platform));
  let current = startResolved;
  while (true) {
    if (!sameFsPath(current, userHome, platform) || sameFsPath(startResolved, userHome, platform)) {
      if (
        fs.existsSync(path.join(current, EQUAXIS_HOME_DIR_NAME, "equaxis.json")) ||
        fs.existsSync(path.join(current, LEGACY_PI_DIR_NAME, "equaxis.json"))
      ) {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(String(fallbackRoot || startResolved));
    }
    current = parent;
  }
}

/**
 * 幂等地将 Equaxis 本地瞬态/凭据目录忽略规则写入 `<gitCommonDir>/info/exclude`（绝不修改项目 `.gitignore`）。
 * 自动兼容普通 `.git/` 目录与 Git Worktree（`.git` 文件 + `commondir`），并跳过 `ownPackageRoot` 与非 Git 目录。
 */
export function ensureGitInfoExcludeRules(
  projectRoot,
  {
    ownPackageRoot = "",
    rules = DEFAULT_GIT_EXCLUDE_RULES,
    enabled = true,
    homeDir,
    env = process.env,
    platform = process.platform
  } = {}
) {
  if (!enabled || typeof projectRoot !== "string" || !projectRoot.trim()) {
    return { updated: false, reason: "disabled" };
  }
  const resolvedProject = path.resolve(projectRoot);
  if (isFileSystemRoot(resolvedProject) || !fs.existsSync(resolvedProject)) {
    return { updated: false, reason: "invalid-root" };
  }

  const equaxisHome = resolveEquaxisHomeDir(homeDir, env, platform);
  if (
    isSameOrInside(path.join(equaxisHome, "projects"), resolvedProject) ||
    isSameOrInside(path.join(equaxisHome, "scratch-sessions"), resolvedProject) ||
    isSameOrInside(path.join(equaxisHome, PERSONAL_HOME_DIR_NAME), resolvedProject)
  ) {
    return { updated: false, reason: "internal-equaxis-storage" };
  }

  if (ownPackageRoot && sameFsPath(resolvedProject, ownPackageRoot, platform)) {
    return { updated: false, reason: "own-package-root" };
  }

  const gitDirs = resolveGitDirectoriesPure(resolvedProject);
  if (!gitDirs) {
    return { updated: false, reason: "not-git-repo" };
  }

  if (ownPackageRoot && sameFsPath(gitDirs.repoRoot, ownPackageRoot, platform)) {
    return { updated: false, reason: "own-package-repo" };
  }

  const commonParent =
    path.basename(gitDirs.commonDir).toLowerCase() === ".git"
      ? path.dirname(gitDirs.commonDir)
      : gitDirs.commonDir;
  if (ownPackageRoot && sameFsPath(commonParent, ownPackageRoot, platform)) {
    return { updated: false, reason: "own-package-common-repo" };
  }

  const excludePath = path.join(gitDirs.commonDir, "info", "exclude");
  const normalizedRules = Array.from(new Set(rules.map((r) => String(r).trim()).filter(Boolean)));
  const eol = "\n";
  const block = [MANAGED_GIT_EXCLUDE_START, ...normalizedRules, MANAGED_GIT_EXCLUDE_END].join(eol);

  try {
    let existing = "";
    if (fs.existsSync(excludePath)) {
      existing = fs.readFileSync(excludePath, "utf8");
    }
    const existingEol = existing.includes("\r\n") ? "\r\n" : "\n";
    const blockWithExistingEol = block.replace(/\n/g, existingEol);
    const blockRe = new RegExp(
      `${MANAGED_GIT_EXCLUDE_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${MANAGED_GIT_EXCLUDE_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
    );

    let nextContent;
    if (blockRe.test(existing)) {
      const match = existing.match(blockRe)?.[0] ?? "";
      if (match === blockWithExistingEol) {
        return { updated: false, reason: "already-up-to-date", excludePath };
      }
      nextContent = existing.replace(blockRe, blockWithExistingEol);
    } else if (!existing.trim()) {
      nextContent = `${blockWithExistingEol}${existingEol}`;
    } else {
      const trimmedEnd = existing.replace(/[\r\n]+$/, "");
      nextContent = `${trimmedEnd}${existingEol}${existingEol}${blockWithExistingEol}${existingEol}`;
    }

    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const tmpPath = `${excludePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmpPath, nextContent, "utf8");
      fs.renameSync(tmpPath, excludePath);
    } catch {
      // catch-ok: rename 失败（如 Windows 文件被占）时清理临时文件并回退直写
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // catch-ok: 忽略临时文件清理失败
      }
      fs.writeFileSync(excludePath, nextContent, "utf8");
    }
    return { updated: true, reason: "written", excludePath };
  } catch (err) {
    return {
      updated: false,
      reason: "io-error",
      excludePath,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
