import fs from "node:fs";
import path from "node:path";
import { resolveExplicitAgentDir } from "#protocol/equaxis-paths";
import type { ModelDescriptor } from "../shared/protocol.js";
import {
  clampThinkingLevelForModel,
  type ModelThinkingCapabilities,
  type ThinkingLevel
} from "../shared/thinking-levels.js";
import {
  buildDecryptedVaultEnv,
  VAULT_STORAGE_TAG,
  vaultEnvVarNameForProvider,
  type SafeStorageLike
} from "./credential-vault.js";
import { importRepoModule } from "./paths.js";
import { readFileSyncWithRetry } from "./extras/shared.js";
import {
  resolveEquaxisUserHomeDir,
  resolvePiAgentDir,
  resolveReadableAgentFile
} from "./settings/shared.js";
import { getDesktopWorkspaceTrustStatus } from "./workspace-trust-service.js";

export interface ModelSlotsCatalogModule {
  loadBuiltinCatalog: () => Map<string, Map<string, { name?: string | null; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }>>;
  loadModelCatalog: (homeDir?: string) => Map<string, Map<string, { name?: string | null; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }>>;
}

/**
 * 安全读取并解析 JSON 对象文件；文件不存在、格式非法或非普通对象时返回结构化结果。
 */
export function readJsonObjectSafe(
  filePath: string,
  options?: { throwOnIoError?: boolean }
): { exists: boolean; data: Record<string, any>; error?: string } {
  if (!filePath) {
    return { exists: false, data: {} };
  }
  let raw: string;
  try {
    raw = readFileSyncWithRetry(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { exists: false, data: {} };
    }
    if (options?.throwOnIoError) {
      throw err;
    }
    return {
      exists: true,
      data: {},
      error: err instanceof Error ? err.message : String(err)
    };
  }
  try {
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
 * 解析全局用户级 `~/.equaxis/agent/settings.json` 路径（优先读取 `EQUAXIS_AGENT_DIR` / `PI_CODING_AGENT_DIR`）。
 */
export function resolveUserSettingsFilePath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const customAgentDir = resolveExplicitAgentDir(env, homeDir);
  if (customAgentDir) {
    return path.join(customAgentDir, "settings.json");
  }
  const resolvedHome = resolveEquaxisUserHomeDir(homeDir, env);
  const primary = path.join(resolvedHome, ".equaxis", "agent", "settings.json");
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(resolvedHome, ".pi", "agent", "settings.json");
  return fs.existsSync(legacy) ? legacy : primary;
}

function sameFsPath(a: string, b: string): boolean {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

export interface EquaxisMagpieConfig {
  file: string;
  providerId: string;
  defaultModel: string;
  defaultThinkingLevel: string | null;
  baseUrl: string;
  apiKey: string;
  api: string;
  models: unknown[];
}

/**
 * 解析 Equaxis 独立 Magpie 配置文件路径（默认 `<homeDir>/.equaxis/magpie.json`）。
 * 若 `PI_CODING_AGENT_DIR` 指向非默认隔离目录且未显式传入 `EQUAXIS_MAGPIE_CONFIG`，返回 `null`。
 */
export function resolveEquaxisMagpieConfigPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const override = typeof env?.EQUAXIS_MAGPIE_CONFIG === "string" ? env.EQUAXIS_MAGPIE_CONFIG.trim() : "";
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = resolveEquaxisUserHomeDir(homeDir, env);
  const defaultAgentDir = path.join(resolvedHome, ".equaxis", "agent");
  const legacyAgentDir = path.join(resolvedHome, ".pi", "agent");
  const customAgentDir = resolveExplicitAgentDir(env, homeDir);
  if (
    customAgentDir &&
    !sameFsPath(customAgentDir, defaultAgentDir) &&
    !sameFsPath(customAgentDir, legacyAgentDir)
  ) {
    if (typeof homeDir !== "string" || !homeDir.trim()) {
      const resolvedCustom = path.resolve(customAgentDir);
      const customParent = path.basename(path.dirname(resolvedCustom)).toLowerCase();
      if (
        path.basename(resolvedCustom).toLowerCase() === "agent" &&
        (customParent === ".pi" || customParent === ".equaxis")
      ) {
        const siblingMagpie = path.join(
          path.dirname(path.dirname(resolvedCustom)),
          ".equaxis",
          "magpie.json"
        );
        if (fs.existsSync(siblingMagpie)) return siblingMagpie;
      }
    }
    return null;
  }
  return path.join(resolvedHome, ".equaxis", "magpie.json");
}

/**
 * 读取激活态 `~/.equaxis/magpie.json`（仅当 `baseUrl` 与 `apiKey` 均非空时生效）。
 */
export function readEquaxisMagpieConfig(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): EquaxisMagpieConfig | null {
  const filePath = resolveEquaxisMagpieConfigPath(homeDir, env);
  if (!filePath) return null;
  const parsed = readJsonObjectSafe(filePath);
  if (!parsed.exists || parsed.error) return null;
  const data = parsed.data;
  const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl.trim() : "";
  const apiKey = typeof data.apiKey === "string" ? data.apiKey.trim() : "";
  if (!baseUrl || !apiKey) return null;
  const providerId =
    typeof data.defaultProvider === "string" && data.defaultProvider.trim()
      ? data.defaultProvider.trim()
      : "magpie";
  const defaultModel = typeof data.defaultModel === "string" ? data.defaultModel.trim() : "";
  const defaultThinkingLevel =
    typeof data.defaultThinkingLevel === "string" && data.defaultThinkingLevel.trim()
      ? data.defaultThinkingLevel.trim()
      : null;
  const api = typeof data.api === "string" && data.api.trim() ? data.api.trim() : "openai-completions";
  const models = Array.isArray(data.models) ? data.models : [];
  return {
    file: filePath,
    providerId,
    defaultModel,
    defaultThinkingLevel,
    baseUrl,
    apiKey,
    api,
    models
  };
}

/**
 * 读取生效中的默认主模型：优先项目 `.equaxis/settings.json` / `.pi/settings.json`，其次激活态 `~/.equaxis/magpie.json`，最后回退全局用户配置。
 */
export function readDefaultMainModel(
  cwd?: string,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): { provider: string; id: string } | null {
  if (cwd && cwd.trim()) {
    const resolvedCwd = path.resolve(cwd);
    for (const dirName of [".equaxis", ".pi"]) {
      const parsed = readJsonObjectSafe(path.join(resolvedCwd, dirName, "settings.json"));
      if (parsed.exists && !parsed.error) {
        const settings = parsed.data;
        const provider =
          typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
        const id = typeof settings.defaultModel === "string" ? settings.defaultModel.trim() : "";
        if (provider && id) {
          return { provider, id };
        }
      }
    }
  }

  const magpie = readEquaxisMagpieConfig(homeDir, env);
  if (magpie && magpie.defaultModel) {
    return { provider: magpie.providerId, id: magpie.defaultModel };
  }

  const userParsed = readJsonObjectSafe(resolveUserSettingsFilePath(homeDir, env));
  if (userParsed.exists && !userParsed.error) {
    const settings = userParsed.data;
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
 * 读取 `EQUAXIS_AGENT_DIR` / `PI_CODING_AGENT_DIR` 目录下自定义服务商 ID 集合，供隔离环境校验项目覆盖模型时使用。
 */
export function readEnvAgentDirProviderIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const providers = new Set<string>();
  const customAgentDir = resolveExplicitAgentDir(env);
  if (!customAgentDir) return providers;
  for (const fileName of ["models.json", "models-store.json"]) {
    const parsed = readJsonObjectSafe(path.join(customAgentDir, fileName));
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
    const customAgentDir = resolveExplicitAgentDir(process.env);
    if (customAgentDir) {
      const envProviders = readEnvAgentDirProviderIds(process.env);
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
      `Unknown or unresolvable provider "${params.provider}" cannot be written to project settings.json; configure this provider in ~/.equaxis/agent/models.json or select an available model`
    );
  }
}

/**
 * 收集工作区当前会话、默认模型、回退服务商及模型槽位配置的 provider 白名单，供 Vault 最小权限凭据注入使用。
 * 若未显式配置任何锁定范围则返回 `undefined`，避免空数组触发全量跳过导致无默认配置时零 API Key 可用。
 */
export function collectAllowedVaultProviders(params: {
  cwd?: string;
  piAgentHomeDir?: string;
  settingsFile?: string;
  trustFile?: string;
  trusted?: boolean;
  sessionProvider?: string;
  requestedProvider?: string;
  fallbackProvider?: string;
}): string[] | undefined {
  const set = new Set<string>();
  const add = (val: unknown) => {
    const clean = typeof val === "string" ? val.trim() : "";
    if (clean) set.add(clean);
  };
  add(params.requestedProvider);
  add(params.sessionProvider);
  add(params.fallbackProvider);
  const projectTrusted =
    typeof params.trusted === "boolean"
      ? params.trusted
      : Boolean(
          params.cwd?.trim() &&
            getDesktopWorkspaceTrustStatus(params.cwd, {
              settingsFile: params.settingsFile,
              trustFile: params.trustFile
            }).trusted
        );
  // 未信任仓库严禁通过项目级 .equaxis/settings.json 或 equaxis.json 扩充 Vault 解密白名单
  add(readDefaultMainModel(projectTrusted ? params.cwd : undefined, params.piAgentHomeDir)?.provider);
  const homeDir = resolveEquaxisUserHomeDir(params.piAgentHomeDir);
  const configCandidates = [
    path.join(homeDir, ".equaxis", "config.json"),
    ...(projectTrusted && params.cwd?.trim()
      ? [
          path.join(path.resolve(params.cwd), ".equaxis", "equaxis.json"),
          path.join(path.resolve(params.cwd), ".pi", "equaxis.json")
        ]
      : [])
  ];
  for (const cfgPath of configCandidates) {
    const parsed = readJsonObjectSafe(cfgPath);
    if (!parsed.exists || parsed.error) continue;
    const d = parsed.data;
    add(d?.memory?.dream?.provider);
    add(d?.advisor?.provider);
    add(d?.plan?.planner?.provider);
    add(d?.swarm?.worker?.provider);
  }
  const magpie = readEquaxisMagpieConfig(params.piAgentHomeDir);
  if (magpie?.providerId) add(magpie.providerId);
  return set.size > 0 ? [...set] : undefined;
}

/**
 * 解析一次性/瞬时 Pi CLI 子进程所需扩展参数（保留 `.pi/extensions/provider.ts`）、
 * 按模型能力钳制后的 `--thinking` 档位以及隔离路径/Vault 解密环境变量。
 */
export async function resolvePiEphemeralCliConfig(params: {
  repoRoot: string;
  piAgentHomeDir?: string;
  provider?: string;
  model?: string;
  thinkingLevels?: readonly string[];
  preferredThinking?: string;
  safeStorage?: SafeStorageLike | null;
}): Promise<{
  providerExtensionArgs: string[];
  thinkingLevel: ThinkingLevel;
  envOverrides: Record<string, string>;
}> {
  const homeDir = resolveEquaxisUserHomeDir(params.piAgentHomeDir);
  const agentDir = resolvePiAgentDir(params.piAgentHomeDir);
  const providerExt = path.join(params.repoRoot, ".pi", "extensions", "provider.ts");
  const providerExtensionArgs = fs.existsSync(providerExt) ? ["-e", providerExt] : [];

  let modelCap: ModelThinkingCapabilities | null =
    Array.isArray(params.thinkingLevels) && params.thinkingLevels.length > 0
      ? { thinkingLevels: params.thinkingLevels }
      : null;

  if (!modelCap && params.provider && params.model) {
    try {
      const slotsMod = await importRepoModule<ModelSlotsCatalogModule>(
        "src/model-slots.mjs",
        params.repoRoot
      );
      const catalog = slotsMod.loadModelCatalog(homeDir);
      const entry = catalog.get(params.provider)?.get(params.model);
      if (entry) {
        modelCap = entry;
      }
    } catch {
      // catch-ok: 目录加载失败时回退安全默认值
    }
  }

  const thinkingLevel = clampThinkingLevelForModel(modelCap, params.preferredThinking ?? "off");
  const authJsonPath = resolveReadableAgentFile("auth.json", params.piAgentHomeDir);
  const allowedProviders = params.provider
    ? params.provider === "openai-inprior"
      ? ["openai-inprior", "openai"]
      : [params.provider]
    : undefined;
  const vaultEnv = buildDecryptedVaultEnv(
    authJsonPath,
    params.safeStorage,
    allowedProviders ? { allowedProviders } : undefined
  );
  // 若宿主已通过进程环境变量预注入某 Vault 占位符（例如外部测试或托管进程），在 envOverrides 中同步透传
  const authParsed = readJsonObjectSafe(authJsonPath);
  if (authParsed.exists && !authParsed.error) {
    const allowedSet = allowedProviders
      ? new Set(allowedProviders.map((p) => p.toLowerCase()))
      : null;
    for (const [provId, entry] of Object.entries(authParsed.data)) {
      if (allowedSet && !allowedSet.has(provId.toLowerCase())) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (rec.storage !== VAULT_STORAGE_TAG) continue;
      const declared = typeof rec.key === "string" ? rec.key.trim() : "";
      const m = /^\$\{(EQUAXIS_VAULT_KEY_[A-Z0-9_]+)\}$/.exec(declared);
      const envName = m ? m[1] : vaultEnvVarNameForProvider(provId);
      if (!vaultEnv[envName] && process.env[envName]?.trim()) {
        vaultEnv[envName] = process.env[envName]!.trim();
      }
    }
  }
  const envOverrides: Record<string, string> = {
    ...vaultEnv,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    ELECTRON_RUN_AS_NODE: "1",
    PI_SKIP_VERSION_CHECK: "1"
  };
  if (params.piAgentHomeDir?.trim()) {
    envOverrides.EQUAXIS_HOME = homeDir;
    envOverrides.EQUAXIS_AGENT_DIR = agentDir;
    envOverrides.PI_CODING_AGENT_DIR = agentDir;
  } else {
    const envHome = process.env.EQUAXIS_HOME?.trim() || process.env.EQUAXIS_E2E_HOME?.trim();
    if (envHome) envOverrides.EQUAXIS_HOME = path.resolve(envHome);
    const explicitAgentDir = resolveExplicitAgentDir(process.env);
    if (explicitAgentDir) {
      envOverrides.EQUAXIS_AGENT_DIR = explicitAgentDir;
      envOverrides.PI_CODING_AGENT_DIR = explicitAgentDir;
    }
  }

  return { providerExtensionArgs, thinkingLevel, envOverrides };
}
