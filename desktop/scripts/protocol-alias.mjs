import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");

const PROTOCOL_SUBPATH_FILES = Object.freeze({
  "#protocol": "index.mjs",
  "#protocol/personal-space": "personal-space.mjs",
  "#protocol/pa-personal-sync": "pa-personal-sync.mjs",
  "#protocol/channel-gateway": "channel-gateway.mjs",
  "#protocol/schedule-spec": "schedule-spec.mjs",
  "#protocol/equaxis-paths": "equaxis-paths.mjs",
  "#protocol/file-lease": "file-lease.mjs",
  "#protocol/approval-events": "approval-events.mjs",
  "#protocol/hooks-schema": "hooks-schema.mjs",
  "#protocol/memory-port": "memory-port.mjs",
  "#protocol/path-safety": "path-safety.mjs",
  "#protocol/permission": "permission.mjs",
  "#protocol/plan-mode": "plan-mode.mjs",
  "#protocol/pr-core": "pr-core.mjs",
  "#protocol/prompt-injection": "prompt-injection.mjs",
  "#protocol/sandbox-spec": "sandbox-spec.mjs",
  "#protocol/verification": "verification.mjs",
  "#protocol/secrets": "secrets.mjs",
  "#protocol/ssh-core": "ssh-core.mjs",
  "#protocol/telemetry": "telemetry.mjs",
  "#protocol/teleport": "teleport.mjs"
});

/**
 * 构建期 `#protocol/*` 单一事实源路径映射（供 esbuild `alias` 解析桌面主进程静态导入）。
 *
 * @param {string} [repoRoot]
 * @returns {Record<string, string>}
 */
export function getProtocolEsbuildAlias(repoRoot = DEFAULT_REPO_ROOT) {
  const resolvedRoot =
    typeof repoRoot === "string" && repoRoot.trim()
      ? path.resolve(repoRoot)
      : DEFAULT_REPO_ROOT;
  const protocolDir = path.join(resolvedRoot, "packages", "protocol");
  const sandboxDir = path.join(resolvedRoot, "packages", "sandbox");

  const aliasMap = {};
  for (const [specifier, fileName] of Object.entries(PROTOCOL_SUBPATH_FILES)) {
    aliasMap[specifier] = path.join(protocolDir, fileName);
  }
  aliasMap["#sandbox/spawn-managed"] = path.join(sandboxDir, "spawn-managed.mjs");
  aliasMap["#sandbox/process-tree"] = path.join(sandboxDir, "process-tree.mjs");
  return aliasMap;
}

/**
 * 为 esbuild 构建配置挂载 `#protocol/*` 别名映射，保留调用方显式传入的 `alias` 覆盖项。
 *
 * @template {Record<string, unknown>} T
 * @param {T} [options]
 * @param {string} [repoRoot]
 * @returns {T & { alias: Record<string, string> }}
 */
export function withProtocolEsbuildOptions(options = {}, repoRoot = DEFAULT_REPO_ROOT) {
  const baseOptions = options && typeof options === "object" ? options : {};
  const existingAlias =
    baseOptions.alias && typeof baseOptions.alias === "object" ? baseOptions.alias : {};
  return {
    ...baseOptions,
    alias: {
      ...getProtocolEsbuildAlias(repoRoot),
      ...existingAlias
    }
  };
}
