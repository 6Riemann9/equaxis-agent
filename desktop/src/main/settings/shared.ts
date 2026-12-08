import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";

/**
 * 解析用户隔离主目录根路径（显式传入 > `EQUAXIS_HOME` > `EQUAXIS_E2E_HOME` > `os.homedir()`）。
 * 若历史调用误传了 `<home>/.pi/agent`，会自动归一化回 `<home>` 根避免双层 `.pi/agent` 嵌套。
 */
export function resolveEquaxisUserHomeDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const raw = typeof homeDir === "string" ? homeDir.trim() : "";
  if (raw) {
    const resolved = path.resolve(raw);
    if (
      path.basename(resolved).toLowerCase() === "agent" &&
      path.basename(path.dirname(resolved)).toLowerCase() === ".pi"
    ) {
      return path.dirname(path.dirname(resolved));
    }
    return resolved;
  }
  const envHome =
    (typeof env.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  return envHome ? path.resolve(envHome) : os.homedir();
}

/**
 * 解析 Pi Agent 配置目录（`<home>/.pi/agent`；未显式传入 `homeDir` 时优先尊崇 `PI_CODING_AGENT_DIR`）。
 */
export function resolvePiAgentDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (typeof homeDir === "string" && homeDir.trim()) {
    return path.join(resolveEquaxisUserHomeDir(homeDir, env), ".pi", "agent");
  }
  const customAgentDir =
    typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (customAgentDir) {
    return path.resolve(customAgentDir);
  }
  return path.join(resolveEquaxisUserHomeDir(undefined, env), ".pi", "agent");
}

/** 返回 Equaxis 桌面端与 CLI 共享的默认用户主目录（`~/.equaxis`）。 */
export function defaultEquaxisHomeDir(): string {
  return path.join(resolveEquaxisUserHomeDir(), ".equaxis");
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

/** 安全读取 JSON 对象文件，缺失、损坏或非对象结构时返回 `null`。 */
export function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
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
