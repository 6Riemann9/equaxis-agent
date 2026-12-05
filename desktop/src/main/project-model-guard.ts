import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelDescriptor } from "../shared/protocol.js";
import { importRepoModule } from "./paths.js";

export interface ModelSlotsCatalogModule {
  loadBuiltinCatalog: () => Map<string, Map<string, { name?: string | null }>>;
  loadModelCatalog: (homeDir?: string) => Map<string, Map<string, { name?: string | null }>>;
}

/**
 * 安全读取并解析 JSON 对象文件；文件不存在、格式非法或非普通对象时返回结构化结果。
 */
export function readJsonObjectSafe(
  filePath: string
): { exists: boolean; data: Record<string, any>; error?: string } {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        exists: true,
        data: {},
        error: `${path.basename(filePath)} must be a JSON object`
      };
    }
    return { exists: true, data: parsed as Record<string, any> };
  } catch (err) {
    return {
      exists: true,
      data: {},
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * 解析全局用户级 `~/.pi/agent/settings.json` 路径（优先读取 `PI_CODING_AGENT_DIR`）。
 */
export function resolveUserSettingsFilePath(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const customAgentDir =
    typeof env?.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (customAgentDir) {
    return path.join(path.resolve(customAgentDir), "settings.json");
  }
  return path.join(path.resolve(homeDir), ".pi", "agent", "settings.json");
}

/**
 * 读取生效中的默认主模型：优先项目 `.pi/settings.json`，缺失或字段不完整时回退全局用户配置。
 */
export function readDefaultMainModel(
  cwd?: string,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): { provider: string; id: string } | null {
  const candidates: string[] = [];
  if (cwd && cwd.trim()) {
    candidates.push(path.join(path.resolve(cwd), ".pi", "settings.json"));
  }
  candidates.push(resolveUserSettingsFilePath(homeDir, env));

  for (const filePath of candidates) {
    const parsed = readJsonObjectSafe(filePath);
    if (!parsed.exists || parsed.error) continue;
    const settings = parsed.data;
    const provider =
      typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
    const id = typeof settings.defaultModel === "string" ? settings.defaultModel.trim() : "";
    if (provider && id) {
      return { provider, id };
    }
  }

  return null;
}

/**
 * 读取 `PI_CODING_AGENT_DIR` 目录下自定义服务商 ID 集合，供隔离环境校验项目覆盖模型时使用。
 */
export function readEnvAgentDirProviderIds(): Set<string> {
  const providers = new Set<string>();
  const customAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!customAgentDir) return providers;
  for (const fileName of ["models.json", "models-store.json"]) {
    const parsed = readJsonObjectSafe(path.join(path.resolve(customAgentDir), fileName));
    if (!parsed.exists || parsed.error) continue;
    const rawProviders =
      parsed.data.providers &&
      typeof parsed.data.providers === "object" &&
      !Array.isArray(parsed.data.providers)
        ? parsed.data.providers
        : parsed.data;
    if (rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)) {
      for (const key of Object.keys(rawProviders)) {
        if (key.trim()) providers.add(key.trim());
      }
    }
  }
  return providers;
}

/**
 * 校验写入项目 `.pi/settings.json` 的显式服务商在当前可用模型列表或模型目录中可解析，
 * 避免写入无法被 CLI 解析的悬空服务商导致启动报 `Unknown provider`。
 */
export async function assertResolvableProjectProvider(params: {
  provider: string;
  availableModels: ModelDescriptor[];
  repoRoot: string;
}): Promise<void> {
  const availableList = Array.isArray(params.availableModels) ? params.availableModels : [];
  if (availableList.some((item) => item.provider === params.provider)) {
    return;
  }

  let inCatalog = false;
  let hasCatalog = false;
  try {
    const slotsMod = await importRepoModule<ModelSlotsCatalogModule>(
      "src/model-slots.mjs",
      params.repoRoot
    );
    const builtinCatalog = slotsMod.loadBuiltinCatalog();
    const customAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
    if (customAgentDir) {
      const envProviders = readEnvAgentDirProviderIds();
      hasCatalog = builtinCatalog.size > 0 || envProviders.size > 0;
      inCatalog = builtinCatalog.has(params.provider) || envProviders.has(params.provider);
    } else {
      const fullCatalog = slotsMod.loadModelCatalog();
      hasCatalog = builtinCatalog.size > 0 || fullCatalog.size > 0;
      inCatalog = builtinCatalog.has(params.provider) || fullCatalog.has(params.provider);
    }
  } catch (err) {
    // 核心目录加载失败时退回仅按 availableModels 校验，记录调试信息便于排查
    void err;
  }

  if (inCatalog) return;
  if (availableList.length > 0 || hasCatalog) {
    throw new Error(
      `Unknown or unresolvable provider "${params.provider}" cannot be written to project .pi/settings.json; configure this provider in ~/.pi/agent/models.json or select an available model`
    );
  }
}
