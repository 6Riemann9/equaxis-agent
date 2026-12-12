import fs from "node:fs";
import path from "node:path";
import * as hooksProtocol from "#protocol/hooks-schema";
import type {
  HookExecutionLogRecord,
  HookRuleRecord,
  HookRuleScope,
  HooksConfigData
} from "../../shared/protocol.js";
import { atomicWriteJsonFile } from "../desktop-extras.js";
import { resolveRepoRoot } from "../paths.js";
import { defaultHooksConfigPath, sameNormalizedPath } from "./shared.js";

/* -------------------------------------------------------------------------- */
/* Hooks Schema Protocol Bridge (~/.equaxis/hooks.json) & Execution Logs     */
/* -------------------------------------------------------------------------- */

function resolveDiagnosticHooksLocation(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  let candidateRoot: string | null = null;
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    candidateRoot = fs.existsSync(resolved) ? resolved : null;
  } else {
    const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
    if (envRoot) {
      const resolved = path.resolve(envRoot);
      candidateRoot = fs.existsSync(resolved) ? resolved : null;
    } else {
      const resolved = resolveRepoRoot();
      candidateRoot = resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
    }
  }
  if (!candidateRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(candidateRoot, "packages", "protocol", "hooks-schema.mjs");
  return {
    repoRoot: candidateRoot,
    modulePath: fs.existsSync(modulePath) ? modulePath : null
  };
}

/**
 * `#protocol/hooks-schema` 已在构建期静态内联打包，保留异步预热接口以兼容既有调用方。
 */
export async function preloadHooksSchemaProtocol(_repoRoot?: string): Promise<boolean> {
  return true;
}

/**
 * 静态打包后 `#protocol/hooks-schema` 单一事实源恒处于已加载就绪状态。
 */
export function isHooksSchemaProtocolLoaded(_repoRoot?: string): boolean {
  return true;
}

/**
 * 返回当前 Hooks Schema 校验绑定的单一事实源来源标识。
 */
export function getHooksSchemaProtocolSource(
  _repoRoot?: string
): "packages/protocol/hooks-schema.mjs" {
  return "packages/protocol/hooks-schema.mjs";
}

/**
 * 返回 Hooks Schema 单一事实源诊断详情（始终为静态内联打包来源）。
 */
export function getHooksSchemaProtocolDiagnostics(repoRoot?: string): {
  loaded: true;
  source: "packages/protocol/hooks-schema.mjs";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveDiagnosticHooksLocation(repoRoot);
  return {
    loaded: true,
    source: "packages/protocol/hooks-schema.mjs",
    repoRoot: effectiveRoot,
    modulePath
  };
}

/**
 * 直接委托 `#protocol/hooks-schema` 单一事实源校验并规范化 Hooks 配置文档。
 */
export function validateHooksConfigDocument(
  rawConfig: unknown,
  options: { throwOnError?: boolean; source?: string; defaultScope?: HookRuleScope } = {}
): { ok: boolean; errors: string[]; hooks: HookRuleRecord[] } {
  const res = hooksProtocol.validateHooksConfig(rawConfig, {
    throwOnError: options.throwOnError,
    source: options.source,
    defaultScope: options.defaultScope,
    locale: "en"
  });
  return {
    ok: Boolean(res.ok),
    errors: Array.isArray(res.errors) ? res.errors : [],
    hooks: res.config?.hooks ?? []
  };
}

function readHooksFileSafe(
  filePath: string,
  defaultScope: HookRuleScope
): { hooks: HookRuleRecord[]; error?: string } {
  if (!fs.existsSync(filePath)) {
    return { hooks: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const checked = validateHooksConfigDocument(parsed, {
      source: filePath,
      defaultScope
    });
    if (!checked.ok) {
      return { hooks: [], error: checked.errors.join("; ") };
    }
    return { hooks: checked.hooks };
  } catch (err) {
    return {
      hooks: [],
      error: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function readRecentHooksLogSafe(logPath: string, limit: number = 200): HookExecutionLogRecord[] {
  if (!logPath || !fs.existsSync(logPath)) return [];
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size === 0) return [];
    const maxBytes = 2 * 1024 * 1024;
    let rawText = "";
    if (stat.size <= maxBytes) {
      rawText = fs.readFileSync(logPath, "utf8");
    } else {
      const fd = fs.openSync(logPath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        const raw = buf.toString("utf8");
        const firstNewline = raw.indexOf("\n");
        rawText = firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw;
      } finally {
        fs.closeSync(fd);
      }
    }

    const lines = rawText.split(/\r?\n/);
    const entries: HookExecutionLogRecord[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as unknown;
        const normalized = hooksProtocol.normalizeHookExecutionLogRecord(rec);
        if (normalized) {
          entries.push(normalized);
        }
      } catch {
        // catch-ok: 忽略单条损坏的 JSONL 日志行，继续解析其余审计记录
      }
    }
    return entries.slice(-limit);
  } catch {
    return [];
  }
}

/** 读取全局与项目级 Hooks 配置规则及近期执行审计日志。 */
export function readDesktopHooksConfig(
  cwd: string,
  options: {
    globalHooksFile?: string;
    projectHooksFile?: string;
    logFile?: string;
  } = {}
): HooksConfigData {
  const resolvedCwd = path.resolve(cwd);
  const globalConfigPath = path.resolve(options.globalHooksFile ?? defaultHooksConfigPath());
  const projectConfigPath = path.resolve(
    options.projectHooksFile ?? hooksProtocol.projectHooksConfigPath(resolvedCwd)
  );
  const primaryLogPath = path.resolve(
    options.logFile ?? hooksProtocol.defaultHooksLogPath(resolvedCwd)
  );
  const legacyLogPath = path.join(resolvedCwd, ".pi", "runtime", "hooks-log.jsonl");
  const logPath = options.logFile
    ? primaryLogPath
    : fs.existsSync(primaryLogPath)
      ? primaryLogPath
      : fs.existsSync(legacyLogPath)
        ? legacyLogPath
        : primaryLogPath;

  const globalRes = readHooksFileSafe(globalConfigPath, "global");
  const projectRes = sameNormalizedPath(globalConfigPath, projectConfigPath)
    ? { hooks: [] }
    : readHooksFileSafe(projectConfigPath, "project");

  const errors = [globalRes.error, projectRes.error].filter(Boolean);
  const logs = readRecentHooksLogSafe(logPath);

  return {
    version: hooksProtocol.HOOKS_CONFIG_SCHEMA_VERSION,
    globalConfigPath,
    projectConfigPath,
    logPath,
    hooks: globalRes.hooks,
    projectHooks: projectRes.hooks,
    logs,
    ...(errors.length > 0 ? { validationError: errors.join(" | ") } : {})
  };
}

/** 校验并原子保存指定作用域（`global` 或 `project`）的 Hooks 规则配置。 */
export function saveDesktopHooksConfig(
  cwd: string,
  hooks: HookRuleRecord[],
  options: {
    scope?: HookRuleScope;
    globalHooksFile?: string;
    projectHooksFile?: string;
    logFile?: string;
    clearLogs?: boolean;
  } = {}
): HooksConfigData {
  const resolvedCwd = path.resolve(cwd);
  const scope: HookRuleScope = options.scope === "project" ? "project" : "global";
  const globalConfigPath = path.resolve(options.globalHooksFile ?? defaultHooksConfigPath());
  const projectReadPath = path.resolve(
    options.projectHooksFile ?? hooksProtocol.projectHooksConfigPath(resolvedCwd)
  );
  const projectConfigPath = path.resolve(
    options.projectHooksFile ?? hooksProtocol.projectHooksWritePath(resolvedCwd)
  );
  const logPath = path.resolve(
    options.logFile ?? hooksProtocol.defaultHooksLogPath(resolvedCwd)
  );
  const targetPath = scope === "project" ? projectConfigPath : globalConfigPath;

  const checked = validateHooksConfigDocument(
    { version: hooksProtocol.HOOKS_CONFIG_SCHEMA_VERSION, hooks },
    { throwOnError: true, source: targetPath, defaultScope: scope }
  );

  const persistedHooks = checked.hooks.map(({ scope: _scope, ...rest }) => rest);
  atomicWriteJsonFile(targetPath, {
    version: hooksProtocol.HOOKS_CONFIG_SCHEMA_VERSION,
    hooks: persistedHooks
  });

  if (options.clearLogs && fs.existsSync(logPath)) {
    fs.writeFileSync(logPath, "", "utf8");
  }

  return readDesktopHooksConfig(resolvedCwd, {
    globalHooksFile: globalConfigPath,
    projectHooksFile: options.projectHooksFile ?? (scope === "project" ? projectConfigPath : projectReadPath),
    logFile: logPath
  });
}
