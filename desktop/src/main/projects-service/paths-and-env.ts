import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProjectEnvEntry } from "../../shared/protocol.js";
import { defaultEquaxisHomeDir, resolvePiAgentDir } from "../settings/shared.js";

export interface StoredProjectRecord {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  lastOpenedAt: number;
  addedAt: number;
}

const MAX_PROJECT_ENV_VARS = 64;
const MAX_ENV_VALUE_LENGTH = 16_384;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const DANGEROUS_ENV_KEYS = new Set<string>([
  "PATH",
  "PATHEXT",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "ELECTRON_RUN_AS_NODE",
  "COMSPEC",
  "SHELL",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PI_CODING_AGENT_DIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "GIT_EXEC_PATH",
  "GIT_CONFIG"
]);

const DANGEROUS_ENV_PREFIXES = [
  "DYLD_",
  "EQUAXIS_",
  "LD_",
  "GIT_SSH",
  "GIT_CONFIG_"
] as const;

const DANGEROUS_ENV_PATTERNS = [
  /(?:^|_)BASE_URL$/,
  /(?:^|_)API_BASE/
] as const;

const INTERNAL_WORKTREE_PATH_RE =
  /(?:^|\/)(?:\.pi\/runtime\/worktrees|\.equaxis\/runtime\/worktrees|\.equaxis\/projects\/[^/]+\/runtime\/worktrees|\.worktrees|\.equaxis\/worktrees)(?:\/|$)/;

const INTERNAL_COMPANION_WORKSPACE_PATH_RE =
  /(?:^|\/)(?:\.pi\/companion\/workspaces|\.equaxis\/companion\/workspaces|\.equaxis\/projects\/[^/]+\/companion\/workspaces)(?:\/|$)/;

/**
 * 判断外部可编辑根目录是否为合法的可移植格式（`<workspace>` 或绝对/UNC 路径）。
 */
export function isPortableExternalRoot(value: string): boolean {
  return value === "<workspace>" || path.isAbsolute(value) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(value);
}

/**
 * 校验并去重外部可编辑根目录列表。
 */
export function sanitizeExternalEditRoots(raw: unknown, strict: boolean): string[] {
  if (!Array.isArray(raw)) {
    if (strict) throw new Error("reliability.approval.externalEditRoots must be an array of strings");
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      if (strict) throw new Error("externalEditRoots contains an invalid path entry");
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed) {
      if (strict) throw new Error("externalEditRoots cannot contain empty paths");
      continue;
    }
    if (!isPortableExternalRoot(trimmed)) {
      if (strict) throw new Error(`External edit root must be an absolute path: "${trimmed}"`);
      continue;
    }
    const key = trimmed === "<workspace>" ? "<workspace>" : normalizePathForCompare(trimmed);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export function defaultProjectsFilePath(): string {
  return path.join(defaultEquaxisHomeDir(), "desktop-projects.json");
}

export function defaultScratchSessionsDir(): string {
  return path.join(defaultEquaxisHomeDir(), "scratch-sessions");
}

export function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  let end = resolved.length;
  while (
    end > root.length &&
    (resolved.charCodeAt(end - 1) === 47 || resolved.charCodeAt(end - 1) === 92)
  ) {
    end -= 1;
  }
  const trimmed = end === resolved.length ? resolved : resolved.slice(0, end);
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function normalizeSlashPathLower(targetPath: string): string {
  if (typeof targetPath !== "string") return "";
  return targetPath.trim().replace(/\\/g, "/").toLowerCase();
}

/**
 * 判断路径是否位于内部 Worktree 隔离目录（不得注册为侧边栏顶层项目）。
 */
export function isInternalWorktreePath(targetPath: string): boolean {
  const raw = typeof targetPath === "string" ? targetPath.trim() : "";
  if (!raw || raw.includes("\0")) return false;
  // 先消解 `..` 等相对路径穿越，防止以 worktree 目录前缀伪装外部或普通项目路径
  const resolved = path.resolve(raw);
  const normalized = normalizeSlashPathLower(resolved);
  return Boolean(normalized && INTERNAL_WORKTREE_PATH_RE.test(normalized));
}

/**
 * 判断路径是否位于项目内部 Companion 队友工作区（不得注册为侧边栏顶层项目）。
 */
export function isInternalCompanionWorkspacePath(targetPath: string): boolean {
  const normalized = normalizeSlashPathLower(targetPath);
  return Boolean(normalized && INTERNAL_COMPANION_WORKSPACE_PATH_RE.test(normalized));
}

export function isRootFilesystemPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  return normalizePathForCompare(resolved) === normalizePathForCompare(parsed.root);
}

export function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveRealOrResolved(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function getPiSessionsRootDir(piUserHomeDir?: string): string {
  return resolveRealOrResolved(path.join(resolvePiAgentDir(piUserHomeDir), "sessions"));
}

export function encodePiSessionDirName(cwd: string): string {
  const resolved = path.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function getPiEncodedSessionDir(
  cwd: string,
  piAgentHomeDir?: string
): string {
  return path.join(getPiSessionsRootDir(piAgentHomeDir), encodePiSessionDirName(cwd));
}

export function makeProjectId(projectPath: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizePathForCompare(projectPath))
    .digest("hex")
    .slice(0, 12);
}

export function isDangerousEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  if (DANGEROUS_ENV_KEYS.has(upper)) return true;
  if (DANGEROUS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return DANGEROUS_ENV_PATTERNS.some((pattern) => pattern.test(upper));
}

/**
 * 校验并清洗项目级环境变量，阻止覆盖宿主控制与注入型环境变量。
 */
export function sanitizeProjectEnvEntries(
  raw: unknown,
  strict: boolean
): { entries: ProjectEnvEntry[]; map: Record<string, string> } {
  const list: Array<{ key: unknown; value: unknown }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (rec.enabled === false) continue;
        list.push({ key: rec.key, value: rec.value });
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      list.push({ key, value });
    }
  }

  const deduped = new Map<string, string>();
  for (const item of list) {
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) {
      if (strict && typeof item.value === "string" && item.value.trim()) {
        throw new Error("Environment variable name cannot be empty");
      }
      continue;
    }
    if (!ENV_KEY_RE.test(key)) {
      if (strict) {
        throw new Error(`Invalid environment variable name "${key}"`);
      }
      continue;
    }
    if (isDangerousEnvKey(key)) {
      if (strict) {
        throw new Error(`Environment variable "${key}" is blocked for security reasons`);
      }
      continue;
    }
    const rawVal = item.value === undefined || item.value === null ? "" : String(item.value);
    if (rawVal.includes("\0") || key.includes("\0")) {
      if (strict) {
        throw new Error(`Environment variable "${key}" contains invalid NUL characters`);
      }
      continue;
    }
    if (rawVal.length > MAX_ENV_VALUE_LENGTH) {
      if (strict) {
        throw new Error(`Environment variable "${key}" exceeds ${MAX_ENV_VALUE_LENGTH} characters`);
      }
      continue;
    }
    if (deduped.size >= MAX_PROJECT_ENV_VARS && !deduped.has(key)) {
      if (strict) {
        throw new Error(`At most ${MAX_PROJECT_ENV_VARS} project environment variables are supported`);
      }
      break;
    }
    deduped.set(key, rawVal);
  }

  const entries: ProjectEnvEntry[] = [];
  const map: Record<string, string> = {};
  for (const [key, value] of deduped.entries()) {
    entries.push({ key, value });
    map[key] = value;
  }
  return { entries, map };
}
