/**
 * Pi 运行时薄适配层（集中隔离 `@earendil-works/pi-*` 内部目录布局与会话 API 耦合）。
 *
 * 设计约束：
 * - 位于 `src/` 业务层，严禁被 `packages/*` 微内核反向导入；
 * - 统一收口 `pi-ai/dist/providers/data`、`pi-coding-agent/dist/utils/tools-manager.js` 与 `SessionManager.forkFrom`，
 *   避免未来升级 Pi 大版本时在业务代码多处散落修改。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(ADAPTER_DIR, "..", "..");

/** @type {Promise<any> | null} */
let piCodingAgentModulePromise = null;

/**
 * 统一按需加载 `@earendil-works/pi-coding-agent` 主模块（进程级单例缓存）。
 * 业务层严禁散落直接导入该包，统一经由此适配入口收口。
 */
export async function loadPiCodingAgentModule() {
  if (!piCodingAgentModulePromise) {
    piCodingAgentModulePromise = import("@earendil-works/pi-coding-agent").catch((err) => {
      piCodingAgentModulePromise = null;
      throw err;
    });
  }
  return await piCodingAgentModulePromise;
}

/**
 * 通过 Pi 适配层创建 `RpcClient` 实例（供 ACP Server 等运行时调用）。
 *
 * @param {Record<string, unknown>} options
 */
export async function createPiRpcClient(options) {
  const { RpcClient } = await loadPiCodingAgentModule();
  return new RpcClient(options);
}

/**
 * 向上查找 `@earendil-works/pi-ai` 内置服务商数据目录（`dist/providers/data`）。
 * 因 `pi-ai` 的 `exports` 未暴露 `./dist/*`，此处统一收口目录探测逻辑。
 *
 * @param {string} [startDir]
 * @returns {string | null}
 */
export function findPiAiProvidersDataDir(startDir = ADAPTER_DIR) {
  let dir = path.resolve(startDir);
  const suffixes = [
    path.join("node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"),
    path.join(
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "node_modules",
      "@earendil-works",
      "pi-ai",
      "dist",
      "providers",
      "data"
    )
  ];
  while (true) {
    for (const suffix of suffixes) {
      const candidate = path.join(dir, suffix);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * 读取 `@earendil-works/pi-ai` 内置服务商模型目录，结构化返回 `Map<provider, Map<modelId, meta>>`。
 *
 * @param {string} [startDir]
 * @returns {Map<string, Map<string, { name: string | null; reasoning?: boolean; thinkingLevelMap?: Record<string, unknown>; api?: string }>>}
 */
export function loadPiAiBuiltinCatalog(startDir = ADAPTER_DIR) {
  const catalog = new Map();
  const dataDir = findPiAiProvidersDataDir(startDir);
  if (!dataDir) return catalog;
  let files = [];
  try {
    files = fs.readdirSync(dataDir).filter((file) => !file.startsWith(".") && file.endsWith(".json"));
  } catch {
    // catch-ok: 内置目录不可读时降级返回空目录，由调用方继续合并用户目录
    return catalog;
  }
  for (const file of files) {
    const provider = path.basename(file, ".json");
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8"));
    } catch {
      // catch-ok: 跳过单个损坏的内置服务商 JSON 文件，避免阻塞其余服务商加载
      continue;
    }
    const models = new Map();
    for (const [apiKey, apiEntry] of Object.entries(parsed ?? {})) {
      if (typeof apiEntry !== "object" || apiEntry === null) continue;
      for (const [key, value] of Object.entries(apiEntry)) {
        if (
          typeof value === "object" &&
          value !== null &&
          typeof value.id === "string" &&
          value.id &&
          (value.id === key || key.endsWith(`:${value.id}`))
        ) {
          const api = typeof value.api === "string" && value.api.trim() ? value.api.trim() : apiKey;
          const tlm =
            value.thinkingLevelMap && typeof value.thinkingLevelMap === "object" && !Array.isArray(value.thinkingLevelMap)
              ? value.thinkingLevelMap
              : undefined;
          const input = Array.isArray(value.input)
            ? [...new Set(value.input.filter((item) => item === "text" || item === "image"))]
            : [];
          models.set(value.id, {
            name: typeof value.name === "string" ? value.name : null,
            ...(typeof value.reasoning === "boolean" ? { reasoning: value.reasoning } : {}),
            ...(tlm ? { thinkingLevelMap: tlm } : {}),
            ...(input.length > 0 ? { input } : {}),
            ...(api ? { api } : {})
          });
        }
      }
    }
    if (models.size) catalog.set(provider, models);
  }
  return catalog;
}

/**
 * 通过 Pi `tools-manager` 私有模块按需获取托管 CLI 工具路径（离线或不存在时返回 null）。
 *
 * @param {string} toolName
 * @param {{ repoRoot?: string }} [options]
 * @returns {Promise<string | null>}
 */
export async function ensurePiManagedToolBinary(toolName, options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const mgrPath = path.join(
    repoRoot,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "utils",
    "tools-manager.js"
  );
  if (!fs.existsSync(mgrPath)) return null;
  try {
    const mod = await import(pathToFileURL(mgrPath).href);
    const resolved = await mod.ensureTool?.(toolName);
    return typeof resolved === "string" && resolved.trim() ? resolved : null;
  } catch {
    // catch-ok: Pi tools-manager 不可用或离线时安全返回 null
    return null;
  }
}

/**
 * 通过 Pi `SessionManager.forkFrom` 从已有会话派生新会话文件。
 *
 * @param {string} sourcePath
 * @param {string} targetCwd
 * @param {string} sessionDir
 * @param {string} targetSessionId
 * @returns {Promise<{ sessionFile: string; sessionId: string }>}
 */
export async function forkPiSession(sourcePath, targetCwd, sessionDir, targetSessionId) {
  const { SessionManager } = await loadPiCodingAgentModule();
  const forked = SessionManager.forkFrom(sourcePath, targetCwd, sessionDir, { id: targetSessionId });
  return { sessionFile: forked.getSessionFile(), sessionId: forked.getSessionId() };
}
