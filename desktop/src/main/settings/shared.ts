import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveExplicitAgentDir, resolveUserHomeDir } from "#protocol/equaxis-paths";
import { redactSecretText } from "#protocol/secrets";
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";
import { readFileSyncWithRetry } from "../extras/shared.js";

/**
 * 解析用户隔离主目录根路径（显式传入 > `EQUAXIS_HOME` > `EQUAXIS_E2E_HOME` > `HOME` / `USERPROFILE` > `os.homedir()`）。
 * 若历史调用误传了 `<home>/.pi/agent` 或 `<home>/.equaxis/agent`，会自动归一化回 `<home>` 根避免双层嵌套。
 */
export function resolveEquaxisUserHomeDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return resolveUserHomeDir(homeDir, env);
}

export function encodeSessionDirName(cwd: string): string {
  const resolved = path.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * 解析 Equaxis Agent 配置目录（`<home>/.equaxis/agent`；未显式传入 `homeDir` 时优先尊崇 `EQUAXIS_AGENT_DIR` > `PI_CODING_AGENT_DIR` 并展开前导 `~`）。
 */
export function resolvePiAgentDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (typeof homeDir === "string" && homeDir.trim()) {
    return path.join(resolveEquaxisUserHomeDir(homeDir, env), ".equaxis", "agent");
  }
  const customAgentDir = resolveExplicitAgentDir(env);
  if (customAgentDir) {
    return customAgentDir;
  }
  return path.join(resolveEquaxisUserHomeDir(undefined, env), ".equaxis", "agent");
}

export const resolveEquaxisAgentDir = resolvePiAgentDir;

/**
 * 读取定位全局 Agent 文件（优先 `~/.equaxis/agent/<file>`，若不存在且未切向隔离路径则兼容回退读取 `~/.pi/agent/<file>`）。
 */
export function resolveReadableAgentFile(
  fileName: string,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const resolvedAgentDir = resolvePiAgentDir(homeDir, env);
  const primary = path.join(resolvedAgentDir, fileName);
  if (fs.existsSync(primary)) return primary;

  const baseHome = resolveEquaxisUserHomeDir(homeDir, env);
  const defaultDir = path.join(baseHome, ".equaxis", "agent");
  if (isSameFsPath(resolvedAgentDir, defaultDir)) {
    const legacy = path.join(baseHome, ".pi", "agent", fileName);
    if (fs.existsSync(legacy)) return legacy;
  }
  return primary;
}

/**
 * 解析全局会话目录（优先 `<agentDir>/sessions`，当迁移尚未发生时兼容读取 `<home>/.pi/agent/sessions`）。
 */
export function resolveReadableSessionsDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const resolvedAgentDir = resolvePiAgentDir(homeDir, env);
  const primary = path.join(resolvedAgentDir, "sessions");
  if (fs.existsSync(primary)) return primary;

  const baseHome = resolveEquaxisUserHomeDir(homeDir, env);
  const defaultDir = path.join(baseHome, ".equaxis", "agent");
  if (isSameFsPath(resolvedAgentDir, defaultDir)) {
    const legacy = path.join(baseHome, ".pi", "agent", "sessions");
    if (fs.existsSync(legacy)) return legacy;
  }
  return primary;
}

/** 返回 Equaxis 桌面端与 CLI 共享的默认用户主目录（`~/.equaxis`）。 */
export function defaultEquaxisHomeDir(): string {
  return path.join(resolveEquaxisUserHomeDir(), ".equaxis");
}

interface DesktopGitDirectories {
  repoRoot: string;
  gitDir: string;
  commonDir: string;
}

function resolveDesktopGitDirectoriesPure(startPath: string): DesktopGitDirectories | null {
  let cursor = path.resolve(startPath || process.cwd());
  while (true) {
    if (path.basename(cursor).toLowerCase() === "node_modules") {
      return null;
    }
    const dotGit = path.join(cursor, ".git");
    try {
      const st = fs.lstatSync(dotGit);
      let gitDir = "";
      if (st.isDirectory() || st.isSymbolicLink()) {
        const target = st.isSymbolicLink() ? fs.realpathSync.native(dotGit) : dotGit;
        if (fs.existsSync(path.join(target, "HEAD"))) gitDir = target;
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const m = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (m?.[1]) {
          const candidate = path.resolve(cursor, m[1]);
          if (fs.existsSync(path.join(candidate, "HEAD"))) gitDir = candidate;
        }
      }
      if (gitDir) {
        let commonDir = gitDir;
        const commonFile = path.join(gitDir, "commondir");
        if (fs.existsSync(commonFile)) {
          const rel = fs.readFileSync(commonFile, "utf8").trim();
          if (rel) commonDir = path.resolve(gitDir, rel);
        }
        return { repoRoot: cursor, gitDir, commonDir };
      }
    } catch {
      // catch-ok: 无 .git 探测权限或不存在时向上回退
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function resolveGitCommonRootPure(startPath: string): string {
  const dirs = resolveDesktopGitDirectoriesPure(startPath);
  const resolvedCommon = dirs
    ? path.basename(dirs.commonDir).toLowerCase() === ".git"
      ? path.dirname(dirs.commonDir)
      : dirs.commonDir
    : path.resolve(startPath || process.cwd());
  try {
    return fs.realpathSync.native(resolvedCommon);
  } catch {
    // catch-ok: realpath 解析失败时回退词法路径
    return resolvedCommon;
  }
}

export function resolveDesktopProjectDataDir(
  projectRoot: string,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const canonical = resolveGitCommonRootPure(projectRoot);
  let normalized = path.resolve(canonical).replace(/\\/g, "/");
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  if (process.platform === "win32") normalized = normalized.toLowerCase();
  const rawBase = path.posix.basename(normalized);
  const cleanedBase = /^[A-Za-z]:$/.test(rawBase) ? "drive" : rawBase;
  const slug =
    cleanedBase.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) ||
    "workspace";
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return path.join(resolveEquaxisUserHomeDir(homeDir, env), ".equaxis", "projects", `${slug}-${hash}`);
}

/** 解析桌面端项目运行态目录（优先 `~/.equaxis/projects/<slug>-<hash12>/runtime[/<subdir>]`）。 */
export function resolveDesktopProjectRuntimeDir(
  projectRoot: string,
  subdir = "",
  rawOverride?: string
): string {
  const raw = String(rawOverride ?? "").trim();
  const cleanSub = String(subdir ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (raw && (path.isAbsolute(raw) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(raw))) {
    return path.resolve(raw);
  }
  const normRel = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const isDefault =
    !normRel ||
    normRel === ".pi/runtime" ||
    normRel === ".equaxis/runtime" ||
    (cleanSub && (normRel === `.pi/runtime/${cleanSub}` || normRel === `.equaxis/runtime/${cleanSub}` || normRel === cleanSub));
  if (!isDefault) {
    return path.resolve(projectRoot, raw);
  }
  const base = path.join(resolveDesktopProjectDataDir(projectRoot), "runtime");
  return cleanSub ? path.join(base, ...cleanSub.split("/").filter(Boolean)) : base;
}

export function listDesktopProjectCompanionCandidateDirs(projectRoot: string): string[] {
  const resolved = path.resolve(projectRoot);
  return [
    path.join(resolveDesktopProjectDataDir(resolved), "companion"),
    path.join(resolved, ".equaxis", "companion"),
    path.join(resolved, ".pi", "companion")
  ];
}

export function resolveDesktopProjectCompanionDir(projectRoot: string): string {
  return path.join(resolveDesktopProjectDataDir(projectRoot), "companion");
}

export function listDesktopProjectConfigCandidatePaths(projectRoot: string, relFile: string): string[] {
  const resolved = path.resolve(projectRoot);
  const clean = String(relFile ?? "").replace(/^[\\/]+/, "");
  return [path.join(resolved, ".equaxis", clean), path.join(resolved, ".pi", clean)];
}

export function resolveDesktopProjectConfigReadPath(projectRoot: string, relFile: string): string {
  const cands = listDesktopProjectConfigCandidatePaths(projectRoot, relFile);
  for (const cand of cands) {
    if (fs.existsSync(cand)) return cand;
  }
  return cands[0];
}

export function resolveDesktopProjectConfigWritePath(projectRoot: string, relFile: string): string {
  return path.join(path.resolve(projectRoot), ".equaxis", String(relFile ?? "").replace(/^[\\/]+/, ""));
}

/** 返回桌面端主设置文件的默认路径（`~/.equaxis/desktop-settings.json`）。 */
export function defaultSettingsPath(): string {
  return path.join(defaultEquaxisHomeDir(), "desktop-settings.json");
}

/** 返回全局 Hooks 配置文件默认路径（`~/.equaxis/hooks.json`）。 */
export function defaultHooksConfigPath(homeDir?: string): string {
  return path.join(resolveEquaxisUserHomeDir(homeDir), ".equaxis", "hooks.json");
}

/** 返回全局 MCP 服务器配置文件默认路径（`~/.equaxis/mcp-servers.json`）。 */
export function defaultMcpServersPath(): string {
  return path.join(defaultEquaxisHomeDir(), "mcp-servers.json");
}

/** 返回用户级 Skills 根目录默认路径（`~/.equaxis/skills`）。 */
export function defaultUserSkillsDir(): string {
  return path.join(defaultEquaxisHomeDir(), "skills");
}

/** 返回 Cowork 模式默认产物目录（`~/.equaxis/cowork`）。 */
export function defaultCoworkArtifactsDir(): string {
  return path.join(defaultEquaxisHomeDir(), "cowork");
}

/** 返回受管浏览器默认 Profile 持久化目录（`~/.equaxis/browser-profile`）。 */
export function defaultBrowserProfileDir(): string {
  return path.join(defaultEquaxisHomeDir(), "browser-profile");
}

export interface ReadJsonObjectStatus {
  exists: boolean;
  data: Record<string, unknown> | null;
  error?: string;
  backupPath?: string;
  ioError?: boolean;
}

function tryBackupCorruptJsonFile(filePath: string, logPrefix: string): string | undefined {
  if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  const stamp = Date.now();
  let candidate = `${filePath}.corrupt-${stamp}`;
  if (fs.existsSync(candidate)) {
    candidate = `${filePath}.corrupt-${stamp}-${crypto.randomUUID().slice(0, 6)}`;
  }
  try {
    fs.copyFileSync(filePath, candidate, fs.constants.COPYFILE_EXCL);
    return candidate;
  } catch (backupErr) {
    const backupMsg = redactSecretText(
      backupErr instanceof Error ? backupErr.message : String(backupErr),
      { mode: "full" }
    );
    console.warn(`${logPrefix} failed to backup corrupt file ${filePath}: ${backupMsg}`);
    throw backupErr;
  }
}

/**
 * 读取并校验 JSON 对象文件，返回可检视的读取/损坏状态；存在且损坏时输出含文件路径的脱敏警告。
 * 对短暂 OS 文件锁（EBUSY/EACCES/EPERM 等）执行有界重试；绝不对 OS I/O 错误误做 `.corrupt-*` 备份，
 * 且在 `throwOnIoError: true`（写前读取路径）下持续锁错误显式抛出，防止以默认值覆写清空原文件。
 */
export function readJsonObjectStatus(
  filePath: string,
  options: {
    backupCorrupt?: boolean;
    silent?: boolean;
    logPrefix?: string;
    throwOnIoError?: boolean;
  } = {}
): ReadJsonObjectStatus {
  const logPrefix = options.logPrefix ?? "[Equaxis Settings]";
  if (!filePath) {
    return { exists: false, data: null };
  }
  let raw: string;
  try {
    raw = readFileSyncWithRetry(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, data: null };
    }
    if (options.throwOnIoError) {
      throw err;
    }
    const detail = redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" });
    if (!options.silent) {
      console.warn(`${logPrefix} unreadable JSON file at ${filePath}: ${detail}`);
    }
    return { exists: true, data: null, error: detail, ioError: true };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { exists: true, data: parsed as Record<string, unknown> };
    }
    const reason = `${path.basename(filePath)} must be a JSON object`;
    const backupPath = options.backupCorrupt ? tryBackupCorruptJsonFile(filePath, logPrefix) : undefined;
    if (!options.silent) {
      console.warn(
        `${logPrefix} invalid JSON object at ${filePath}: ${reason}${backupPath ? ` (backed up to ${backupPath})` : ""}`
      );
    }
    return { exists: true, data: null, error: reason, ...(backupPath ? { backupPath } : {}) };
  } catch (err) {
    const detail = redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" });
    const backupPath = options.backupCorrupt ? tryBackupCorruptJsonFile(filePath, logPrefix) : undefined;
    if (!options.silent) {
      console.warn(
        `${logPrefix} unreadable or corrupt JSON at ${filePath}: ${detail}${backupPath ? ` (backed up to ${backupPath})` : ""}`
      );
    }
    return { exists: true, data: null, error: detail, ...(backupPath ? { backupPath } : {}) };
  }
}

/** 安全读取 JSON 对象文件，缺失、损坏或非对象结构时返回 `null`（损坏时自动记录含文件路径的脱敏告警）。 */
export function readJsonObjectSafe(
  filePath: string,
  options?: {
    backupCorrupt?: boolean;
    silent?: boolean;
    logPrefix?: string;
    throwOnIoError?: boolean;
  }
): Record<string, unknown> | null {
  return readJsonObjectStatus(filePath, options).data;
}

/** 限制字符串最大长度，非字符串返回兜底值。 */
export function clampString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== "string") return fallback;
  return value.slice(0, maxLen);
}

/** 去重并裁剪字符串数组（非数组返回 `null`）。 */
export function sanitizeStringArray(value: unknown, maxItems: number, maxLen: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 类型守卫：检查值是否为枚举集合中的合法成员。 */
export function isEnumValue<T extends string>(set: Set<T>, val: unknown): val is T {
  return typeof val === "string" && set.has(val as T);
}

/** 校验并规范化受协议白名单约束的 URL 字段。 */
export function validateUrlWithProtocols(
  rawValue: unknown,
  allowedProtocols: Set<string>,
  fieldName: string,
  strict: boolean,
  fallback: string
): string {
  if (typeof rawValue !== "string") return fallback;
  const trimmed = rawValue.trim().slice(0, 512);
  if (!trimmed) return "";
  if (/[\r\n\0\s]/.test(trimmed)) {
    if (strict) {
      throw new Error(`${fieldName} cannot contain whitespace or control characters`);
    }
    return fallback;
  }
  try {
    const parsed = new URL(trimmed);
    if (!allowedProtocols.has(parsed.protocol)) {
      if (strict) {
        throw new Error(`${fieldName} uses unsupported protocol "${parsed.protocol}"`);
      }
      return fallback;
    }
    return parsed.toString().replace(/\/$/, trimmed.endsWith("/") ? "/" : "");
  } catch (err) {
    if (strict) {
      throw err instanceof Error && err.message.startsWith(fieldName)
        ? err
        : new Error(`${fieldName} must be a valid URL`);
    }
    return fallback;
  }
}

/** 剥离代理 URL 中的用户名与密码凭据，避免导出时泄漏。 */
export function stripProxyCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

/** 判断 `targetPath` 是否等于或在 `rootDir` 目录内部（Windows 下忽略盘符及目录大小写）。 */
export function isSameOrInsidePath(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(normalizeFsPath(rootDir), normalizeFsPath(targetPath));
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

/** 尽力解析路径的真实磁盘位置（包含尚不存在的目标末端），用于防软链越界。 */
export function resolveRealPathBestEffort(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent !== abs) {
      try {
        return path.join(fs.realpathSync.native(parent), path.basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

/** 跨平台比较两个路径是否指向同一位置（Windows 忽略大小写）。 */
export function sameNormalizedPath(a: string, b: string): boolean {
  return isSameFsPath(a, b);
}

const MANAGED_GIT_EXCLUDE_START = "# >>> equaxis-managed >>>";
const MANAGED_GIT_EXCLUDE_END = "# <<< equaxis-managed <<<";
export const DEFAULT_DESKTOP_GIT_EXCLUDE_RULES = [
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
] as const;

export interface EnsureDesktopGitExcludeResult {
  updated: boolean;
  reason: string;
  excludePath?: string;
  error?: string;
}

/**
 * 同步幂等地将 Equaxis 本地忽略规则写入 `<gitCommonDir>/info/exclude`（绝不修改项目 `.gitignore`）。
 * 自动兼容普通 `.git/` 目录与 Worktree（`gitdir:` + `commondir`），跳过 `ownPackageRoot`、内部数据桶及非 Git 目录。
 */
export function ensureDesktopGitInfoExcludeRules(
  projectRoot: string,
  options: {
    ownPackageRoot?: string;
    rules?: readonly string[];
    enabled?: boolean;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): EnsureDesktopGitExcludeResult {
  const {
    ownPackageRoot = "",
    rules = DEFAULT_DESKTOP_GIT_EXCLUDE_RULES,
    enabled = true,
    homeDir,
    env = process.env
  } = options;

  if (!enabled || typeof projectRoot !== "string" || !projectRoot.trim()) {
    return { updated: false, reason: "disabled" };
  }
  const resolvedProject = path.resolve(projectRoot);
  if (
    isSameFsPath(resolvedProject, path.parse(resolvedProject).root) ||
    path.dirname(resolvedProject) === resolvedProject ||
    !fs.existsSync(resolvedProject)
  ) {
    return { updated: false, reason: "invalid-root" };
  }

  const equaxisHome = path.join(resolveEquaxisUserHomeDir(homeDir, env), ".equaxis");
  if (
    isSameOrInsidePath(path.join(equaxisHome, "projects"), resolvedProject) ||
    isSameOrInsidePath(path.join(equaxisHome, "scratch-sessions"), resolvedProject)
  ) {
    return { updated: false, reason: "internal-equaxis-storage" };
  }

  if (ownPackageRoot && isSameFsPath(resolvedProject, ownPackageRoot)) {
    return { updated: false, reason: "own-package-root" };
  }

  const gitDirs = resolveDesktopGitDirectoriesPure(resolvedProject);
  if (!gitDirs) {
    return { updated: false, reason: "not-git-repo" };
  }

  if (ownPackageRoot && isSameFsPath(gitDirs.repoRoot, ownPackageRoot)) {
    return { updated: false, reason: "own-package-repo" };
  }

  const commonParent =
    path.basename(gitDirs.commonDir).toLowerCase() === ".git"
      ? path.dirname(gitDirs.commonDir)
      : gitDirs.commonDir;
  if (ownPackageRoot && isSameFsPath(commonParent, ownPackageRoot)) {
    return { updated: false, reason: "own-package-common-repo" };
  }

  const excludePath = path.join(gitDirs.commonDir, "info", "exclude");
  const normalizedRules = Array.from(new Set(rules.map((r) => String(r).trim()).filter(Boolean)));
  const block = [MANAGED_GIT_EXCLUDE_START, ...normalizedRules, MANAGED_GIT_EXCLUDE_END].join("\n");

  try {
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const existingEol = existing.includes("\r\n") ? "\r\n" : "\n";
    const blockWithEol = block.replace(/\n/g, existingEol);
    const blockRe = new RegExp(
      `${MANAGED_GIT_EXCLUDE_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${MANAGED_GIT_EXCLUDE_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
    );

    let nextContent: string;
    if (blockRe.test(existing)) {
      const match = existing.match(blockRe)?.[0] ?? "";
      if (match === blockWithEol) {
        return { updated: false, reason: "already-up-to-date", excludePath };
      }
      nextContent = existing.replace(blockRe, blockWithEol);
    } else if (!existing.trim()) {
      nextContent = `${blockWithEol}${existingEol}`;
    } else {
      const trimmedEnd = existing.replace(/[\r\n]+$/, "");
      nextContent = `${trimmedEnd}${existingEol}${existingEol}${blockWithEol}${existingEol}`;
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
