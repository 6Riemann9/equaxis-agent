/**
 * Feature model slots: one CLI surface (`equaxis model …`) for every place
 * Equaxis consumes an LLM, with validation against the local model catalog
 * and automatic fallback to the main model at use time.
 *
 * Slots:
 *   main    — the session's default model (defaultProvider/defaultModel, stored
 *             in user ~/.pi/agent/settings.json by default, or overridden in
 *             project .pi/settings.json); no fallback (it IS the fallback)
 *   dream   — memory dream consolidation (memory.dream.provider/model);
 *             falls back to the session model when unavailable
 *   advisor — recommendation advisor (advisor.provider/model); same fallback
 *   planner — Plan Mode dedicated planner (plan.planner.provider/model); same fallback
 *   worker  — Swarm Worker default model (swarm.worker.provider/model); same fallback
 *
 * The catalog is the bundled pi-ai providers (dist/providers/data/*.json,
 * e.g. anthropic, deepseek) overlaid by the user's own
 * ~/.pi/agent/models.json (custom providers, shape
 * { providers: { name: { models: [...] } } }) and models-store.json (shape
 * { name: { models: [...] } }). When pi-ai is not resolvable from this
 * package, validation degrades to the user catalog and unknown providers
 * are accepted with an "unverified" flag instead of being blocked.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setAtPath } from "./config-sections.mjs";
import {
  DEFAULT_EQUAXIS_CONFIG,
  mergeConfig,
  migrateEquaxisConfig,
  validateEquaxisConfig
} from "./equaxis-config.mjs";

export const MODEL_SLOTS = [
  {
    id: "main",
    label: "Main model (session default)",
    file: "pi-settings",
    description: "The default model every session starts on; other slots fall back to it",
    providerKey: "defaultProvider",
    modelKey: "defaultModel",
    fallback: "none"
  },
  {
    id: "dream",
    label: "Dream consolidation",
    file: "equaxis",
    description: "Extracts durable memories from session history (memory.dream)",
    providerKey: "memory.dream.provider",
    modelKey: "memory.dream.model",
    fallback: "session"
  },
  {
    id: "advisor",
    label: "Advisor",
    file: "equaxis",
    description: "Recommendation advisor for high-risk decisions (advisor)",
    providerKey: "advisor.provider",
    modelKey: "advisor.model",
    fallback: "session"
  },
  // Plan Mode 只读规划阶段与 Swarm Worker 默认执行槽位（未配置时回退到主会话模型）
  {
    id: "planner",
    label: "Plan mode planner",
    file: "equaxis",
    description: "Read-only exploration & planning model in Plan Mode (plan.planner)",
    providerKey: "plan.planner.provider",
    modelKey: "plan.planner.model",
    fallback: "session"
  },
  {
    id: "worker",
    label: "Swarm worker",
    file: "equaxis",
    description: "Default execution model for Swarm parallel workers (swarm.worker)",
    providerKey: "swarm.worker.provider",
    modelKey: "swarm.worker.model",
    fallback: "session"
  }
];

export function getSlot(id) {
  return MODEL_SLOTS.find((slot) => slot.id === id) ?? null;
}

/** Read one provider entry from either user-catalog shape. */
function providerModels(entry) {
  const models = entry?.models;
  if (!Array.isArray(models)) return [];
  const defaultApi = typeof entry?.api === "string" && entry.api.trim() ? entry.api.trim() : undefined;
  return models
    .map((model) => {
      const api = typeof model?.api === "string" && model.api.trim() ? model.api.trim() : defaultApi;
      const tlm =
        model?.thinkingLevelMap && typeof model.thinkingLevelMap === "object" && !Array.isArray(model.thinkingLevelMap)
          ? model.thinkingLevelMap
          : undefined;
      return {
        id: String(model?.id ?? ""),
        name: typeof model?.name === "string" ? model.name : null,
        ...(typeof model?.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
        ...(tlm ? { thinkingLevelMap: tlm } : {}),
        ...(api ? { api } : {})
      };
    })
    .filter((model) => model.id);
}

/**
 * Locate pi-ai's bundled provider data by walking up from this file:
 * node_modules/@earendil-works/pi-ai/... (hoisted) or the copy nested under
 * pi-coding-agent. require.resolve cannot be used — pi-ai's package.json
 * `exports` field does not expose ./package.json or ./dist/*.
 */
function findPiaiDataDir() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  const suffixes = [
    path.join("node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"),
    path.join("node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data")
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
 * The bundled pi-ai catalog: dist/providers/data/<provider>.json, each shaped
 * { [api]: { [modelId]: { id, … } } }. Returns an empty Map when pi-ai is
 * not resolvable from this package.
 */
export function loadBuiltinCatalog() {
  const catalog = new Map();
  const dataDir = findPiaiDataDir();
  if (!dataDir) return catalog;
  let files = [];
  try {
    files = fs.readdirSync(dataDir).filter((file) => !file.startsWith(".") && file.endsWith(".json"));
  } catch {
    return catalog;
  }
  for (const file of files) {
    const provider = path.basename(file, ".json");
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8"));
    } catch {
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
          models.set(value.id, {
            name: typeof value.name === "string" ? value.name : null,
            ...(typeof value.reasoning === "boolean" ? { reasoning: value.reasoning } : {}),
            ...(tlm ? { thinkingLevelMap: tlm } : {}),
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
 * 从指定 Pi agent 目录读取用户的自定义服务商目录（models.json 与 models-store.json）。
 */
function loadUserCatalogFromAgentDir(agentDir) {
  const catalog = new Map();
  const files = [
    path.join(agentDir, "models.json"),
    path.join(agentDir, "models-store.json")
  ];
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      continue;
    }
    // models.json: { providers: { ... } }; models-store.json: { ... } direct.
    const providers = parsed?.providers ?? parsed ?? {};
    if (typeof providers !== "object" || providers === null) continue;
    for (const [name, entry] of Object.entries(providers)) {
      if (typeof entry !== "object" || entry === null) continue;
      if (!catalog.has(name)) catalog.set(name, new Map());
      for (const model of providerModels(entry)) catalog.get(name).set(model.id, model);
    }
  }
  return catalog;
}

function sameFsPath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function resolveEffectiveHome(homeDir, env = process.env) {
  if (typeof homeDir === "string" && homeDir.trim()) {
    const resolved = path.resolve(homeDir.trim());
    const parentBase = path.basename(path.dirname(resolved)).toLowerCase();
    if (
      path.basename(resolved).toLowerCase() === "agent" &&
      (parentBase === ".pi" || parentBase === ".equaxis")
    ) {
      return path.dirname(path.dirname(resolved));
    }
    return resolved;
  }
  const envHome =
    (typeof env?.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env?.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  return envHome ? path.resolve(envHome) : os.homedir();
}

function resolveEffectiveAgentDir(homeDir, env = process.env) {
  if (typeof homeDir === "string" && homeDir.trim()) {
    return path.join(resolveEffectiveHome(homeDir, env), ".equaxis", "agent");
  }
  const customAgentDir =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (customAgentDir) {
    return path.resolve(customAgentDir);
  }
  return path.join(resolveEffectiveHome(undefined, env), ".equaxis", "agent");
}

/**
 * 解析 Equaxis 独立 Magpie 配置文件路径（默认 `<homeDir>/.equaxis/magpie.json`）。
 * 若 `PI_CODING_AGENT_DIR` 指向非默认的隔离目录且未显式设置 `EQUAXIS_MAGPIE_CONFIG`，返回 `null` 以防单测或隔离运行态串读宿主配置。
 */
export function resolveEquaxisMagpieConfigPath(homeDir, env = process.env) {
  const override = typeof env?.EQUAXIS_MAGPIE_CONFIG === "string" ? env.EQUAXIS_MAGPIE_CONFIG.trim() : "";
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = resolveEffectiveHome(homeDir, env);
  const defaultAgentDir = path.join(resolvedHome, ".equaxis", "agent");
  const legacyDefaultAgentDir = path.join(resolvedHome, ".pi", "agent");
  const customAgentDir =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (
    customAgentDir &&
    !sameFsPath(customAgentDir, defaultAgentDir) &&
    !sameFsPath(customAgentDir, legacyDefaultAgentDir)
  ) {
    if (typeof homeDir !== "string" || !homeDir.trim()) {
      const resolvedCustom = path.resolve(customAgentDir);
      const customParent = path.basename(path.dirname(resolvedCustom)).toLowerCase();
      if (
        path.basename(resolvedCustom).toLowerCase() === "agent" &&
        (customParent === ".pi" || customParent === ".equaxis")
      ) {
        const siblingMagpie = path.join(path.dirname(path.dirname(resolvedCustom)), ".equaxis", "magpie.json");
        if (fs.existsSync(siblingMagpie)) return siblingMagpie;
      }
    }
    return null;
  }
  return path.join(resolvedHome, ".equaxis", "magpie.json");
}

/**
 * 读取并校验激活态的 `~/.equaxis/magpie.json`（仅当同时包含非空 `baseUrl` 与 `apiKey` 时返回解析结果）。
 */
export function readEquaxisMagpieConfig(homeDir, env = process.env) {
  const filePath = resolveEquaxisMagpieConfigPath(homeDir, env);
  if (!filePath) return null;
  const parsed = readPiSettingsSafe(filePath);
  if (!parsed) return null;
  const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "";
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  if (!baseUrl || !apiKey) return null;
  const providerId =
    typeof parsed.defaultProvider === "string" && parsed.defaultProvider.trim()
      ? parsed.defaultProvider.trim()
      : "magpie";
  const defaultModel = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
  const defaultThinkingLevel =
    typeof parsed.defaultThinkingLevel === "string" && parsed.defaultThinkingLevel.trim()
      ? parsed.defaultThinkingLevel.trim()
      : null;
  const api = typeof parsed.api === "string" && parsed.api.trim() ? parsed.api.trim() : "openai-completions";
  const hasModelsArray = Array.isArray(parsed.models);
  return {
    file: filePath,
    providerId,
    defaultModel,
    defaultThinkingLevel,
    baseUrl,
    apiKey,
    api,
    hasModelsArray,
    models: hasModelsArray ? parsed.models : [],
    raw: parsed
  };
}

function collectReadableAgentDirs(homeDir, env = process.env) {
  const resolvedHome = resolveEffectiveHome(homeDir, env);
  const agentDir = resolveEffectiveAgentDir(homeDir, env);
  const hasExplicitOverride =
    !(typeof homeDir === "string" && homeDir.trim()) &&
    Boolean(
      (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
      (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim())
    );
  const legacyDir = path.join(resolvedHome, ".pi", "agent");
  const hasFallback = !hasExplicitOverride && !sameFsPath(agentDir, legacyDir);
  return { resolvedHome, agentDir, hasFallback, legacyDir };
}

/**
 * The user's own providers (custom gateways etc.): Map<provider, Map<modelId, {name}>>
 * from ~/.equaxis/agent/models.json (compatible fallback ~/.pi/agent), models-store.json, and active ~/.equaxis/magpie.json.
 * `homeDir` defaults to os.homedir(); tests pass a fixture dir.
 */
export function loadUserCatalog(homeDir, env = process.env) {
  const { resolvedHome, agentDir, hasFallback, legacyDir } = collectReadableAgentDirs(homeDir, env);
  const catalog = new Map();
  for (const dir of hasFallback ? [legacyDir, agentDir] : [agentDir]) {
    for (const [provider, models] of loadUserCatalogFromAgentDir(dir)) {
      const target = catalog.get(provider) ?? new Map();
      for (const [modelId, modelInfo] of models) target.set(modelId, modelInfo);
      catalog.set(provider, target);
    }
  }
  const magpie = readEquaxisMagpieConfig(homeDir ?? resolvedHome, env);
  if (magpie && magpie.hasModelsArray) {
    catalog.set(magpie.providerId, new Map(providerModels(magpie.raw).map((m) => [m.id, m])));
  }
  return catalog;
}

/** The full catalog: bundled pi-ai providers overlaid by the user's own. */
export function loadModelCatalog(homeDir, env = process.env) {
  const catalog = loadBuiltinCatalog();
  for (const [provider, models] of loadUserCatalog(homeDir, env)) {
    catalog.set(provider, models);
  }
  return catalog;
}

/** Credential probe: active ~/.equaxis/magpie.json, auth.json, or inline models.json apiKey. */
export function hasCredentials(provider, homeDir, env = process.env) {
  const magpie = readEquaxisMagpieConfig(homeDir, env);
  if (magpie && provider === magpie.providerId) return { ok: true, source: "equaxis/magpie.json" };
  const { agentDir, hasFallback, legacyDir } = collectReadableAgentDirs(homeDir, env);
  const dirs = hasFallback ? [agentDir, legacyDir] : [agentDir];
  for (const dir of dirs) {
    try {
      const auth = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
      if (auth && typeof auth === "object" && provider in auth) return { ok: true, source: "auth.json" };
    } catch {
      // catch-ok: 无 auth 文件或 JSON 不可解析时继续探测后续目录
    }
  }
  for (const dir of dirs) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"))?.providers?.[provider];
      if (entry && typeof entry.apiKey === "string" && entry.apiKey) return { ok: true, source: "models.json" };
    } catch {
      // catch-ok: 无 models 文件或 JSON 不可解析时继续探测后续目录
    }
  }
  return { ok: false, source: null };
}

/** Model rows (id + display name) for one provider, sorted by id. */
export function describeProviderModels(catalog, provider) {
  const models = catalog.get(provider);
  if (!models) return null;
  return [...models.entries()]
    .map(([id, info]) => ({ id, name: info?.name ?? null }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Validate a provider/model pair against the catalog.
 * Returns { ok, known }: `ok` is true only when the pair exists in the
 * catalog. When pi-ai's bundled catalog is unavailable (stripped install)
 * and the provider is not user-defined, accept with `unverified: true`
 * instead of blocking — validation degrades, it never breaks setup.
 */
export function validateModelRef(catalog, provider, model, { builtinAvailable = true } = {}) {
  if (!provider || !model) {
    return { ok: false, known: false, error: "provider and model are both required" };
  }
  const models = catalog.get(provider);
  if (models) {
    if (models.has(model)) return { ok: true, known: true };
    return {
      ok: false,
      known: false,
      error: `provider "${provider}" exists but has no model "${model}" (available: ${[...models.keys()].slice(0, 8).join(", ")}${models.size > 8 ? ", …" : ""})`
    };
  }
  if (builtinAvailable) {
    return {
      ok: false,
      known: false,
      error: `unknown provider "${provider}" (known providers include: ${[...catalog.keys()].slice(0, 8).join(", ")}${catalog.size > 8 ? ", …" : ""})`
    };
  }
  return { ok: true, known: false, unverified: true };
}

/**
 * 安全读取 JSON 对象文件（自动剥离 UTF-8 BOM）；不存在或损坏时返回 null。
 */
function readPiSettingsSafe(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 判断 settings 对象是否完整配置了非空的 defaultProvider 与 defaultModel。
 */
function hasCompleteMainModel(settings) {
  if (!settings || typeof settings !== "object") return false;
  const provider = typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel.trim() : "";
  return Boolean(provider && model);
}

/**
 * 解析用户级 Equaxis Agent settings.json 路径：
 * 优先尊重环境变量 EQUAXIS_AGENT_DIR / PI_CODING_AGENT_DIR，否则回落到 <homeDir>/.equaxis/agent/settings.json。
 */
export function resolveUserPiSettingsPath(homeDir = os.homedir(), env = process.env) {
  const customAgentDir =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (customAgentDir) {
    return path.join(path.resolve(customAgentDir), "settings.json");
  }
  const resolvedHome = path.resolve(homeDir || os.homedir());
  return path.join(resolvedHome, ".equaxis", "agent", "settings.json");
}

/**
 * 按「项目 `<cwd>/.pi/settings.json` 优先、激活态 `~/.equaxis/magpie.json` 次之、用户级 Pi `settings.json` 兜底」解析主默认模型。
 * 仅当服务商与模型 ID 均非空时命中；绝不回退读取 runtimeRoot/.pi/settings.json。
 */
export function resolveDefaultMainModel({ cwd, homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof cwd === "string" && cwd.trim()) {
    const resolvedCwd = path.resolve(cwd);
    for (const relDir of [".equaxis", ".pi"]) {
      const projectFile = path.join(resolvedCwd, relDir, "settings.json");
      const parsed = readPiSettingsSafe(projectFile);
      if (parsed) {
        const provider = typeof parsed.defaultProvider === "string" ? parsed.defaultProvider.trim() : "";
        const model = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
        if (provider && model) {
          const thinkingLevel =
            typeof parsed.defaultThinkingLevel === "string" && parsed.defaultThinkingLevel.trim()
              ? parsed.defaultThinkingLevel.trim()
              : null;
          return {
            provider,
            model,
            thinkingLevel,
            scope: "project",
            file: projectFile
          };
        }
      }
    }
  }

  const magpie = readEquaxisMagpieConfig(homeDir, env);
  if (magpie && magpie.defaultModel) {
    return {
      provider: magpie.providerId,
      model: magpie.defaultModel,
      thinkingLevel: magpie.defaultThinkingLevel,
      scope: "magpie",
      file: magpie.file
    };
  }

  const primaryUserFile = resolveUserPiSettingsPath(homeDir, env);
  const customAgentEnv =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  const legacyUserFile = !customAgentEnv
    ? path.join(path.resolve(homeDir || os.homedir()), ".pi", "agent", "settings.json")
    : null;
  for (const userFile of legacyUserFile ? [primaryUserFile, legacyUserFile] : [primaryUserFile]) {
    const parsedUser = readPiSettingsSafe(userFile);
    if (parsedUser) {
      const provider = typeof parsedUser.defaultProvider === "string" ? parsedUser.defaultProvider.trim() : "";
      const model = typeof parsedUser.defaultModel === "string" ? parsedUser.defaultModel.trim() : "";
      if (provider && model) {
        const thinkingLevel =
          typeof parsedUser.defaultThinkingLevel === "string" && parsedUser.defaultThinkingLevel.trim()
            ? parsedUser.defaultThinkingLevel.trim()
            : null;
        return {
          provider,
          model,
          thinkingLevel,
          scope: "user",
          file: userFile
        };
      }
    }
  }

  return null;
}

/**
 * Resolve every slot against the merged config + Pi settings.
 * `effective` is loadEquaxisConfigLayers(cwd).effective; `piSettings` is an
 * optional parsed settings object. When `cwd`/`homeDir`/`env` is provided (or
 * `piSettings` is omitted), main slot resolves project-first with user-level fallback.
 */
export function listModelSlots({ effective, piSettings, cwd, homeDir, env, catalog } = {}) {
  const builtinCatalog = loadBuiltinCatalog();
  const resolvedHome = homeDir ?? os.homedir();
  const resolvedEnv = env ?? process.env;
  const resolvedCatalog = catalog ?? loadModelCatalog(resolvedHome, resolvedEnv);
  const builtinAvailable = builtinCatalog.size > 0;

  // 仅在调用方仅传 piSettings（未传 cwd/homeDir/env）时保持纯内存兼容行为，避免误读宿主 home
  const hasExplicitMainInArg = hasCompleteMainModel(piSettings);
  const hasScopeContext =
    piSettings === undefined ||
    cwd !== undefined ||
    homeDir !== undefined ||
    env !== undefined;

  let resolvedPiSettings = piSettings ?? {};
  if (hasScopeContext && !hasExplicitMainInArg) {
    const mainDefault = resolveDefaultMainModel({
      cwd,
      homeDir: resolvedHome,
      env: resolvedEnv
    });
    if (mainDefault) {
      resolvedPiSettings = {
        ...resolvedPiSettings,
        defaultProvider: mainDefault.provider,
        defaultModel: mainDefault.model,
        ...(mainDefault.thinkingLevel ? { defaultThinkingLevel: mainDefault.thinkingLevel } : {})
      };
    }
  }

  return MODEL_SLOTS.map((slot) => {
    const source = slot.file === "pi-settings" ? resolvedPiSettings : (effective ?? {});
    const provider = readPath(source, slot.providerKey);
    const model = readPath(source, slot.modelKey);
    const configured = Boolean(provider && model);
    const validation = configured
      ? validateModelRef(resolvedCatalog, provider, model, { builtinAvailable })
      : { ok: true, known: false };
    return {
      slot: slot.id,
      label: slot.label,
      fallback: slot.fallback === "session" ? "main/session model" : "none",
      configured,
      provider: provider ?? null,
      model: model ?? null,
      resolved: configured ? `${provider}/${model}` : null,
      known: Boolean(validation.known),
      unverified: Boolean(validation.unverified),
      error: validation.error ?? null
    };
  });
}

function readPath(object, dotPath) {
  let current = object;
  for (const part of dotPath.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = current[part];
  }
  return current === undefined ? undefined : current;
}

function writeLayerFile(filePath, layer) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(layer, null, 2)}\n`, "utf8");
}

/**
 * Apply (or clear) a slot value.
 * - `main` slot (`pi-settings`) defaults to user scope (`~/.pi/agent/settings.json` or
 *   `$PI_CODING_AGENT_DIR/settings.json`) so setting a default never pollutes project repos;
 *   pass `scope: "project"` to explicitly write `<cwd>/.pi/settings.json` with strict
 *   provider validation.
 * - `dream` / `advisor` / `planner` / `worker` slots write only the project layer in `layers.projectPath`.
 */
export function applyModelSlot({
  slotId,
  provider,
  model,
  clear = false,
  cwd,
  layers,
  homeDir = os.homedir(),
  env = process.env,
  scope
}) {
  const slot = getSlot(slotId);
  if (!slot) {
    throw new Error(`unknown model slot "${slotId}" (available: ${MODEL_SLOTS.map((s) => s.id).join(", ")})`);
  }

  const builtinCatalog = loadBuiltinCatalog();
  const catalog = loadModelCatalog(homeDir, env);
  // 若通过 PI_CODING_AGENT_DIR 指定了隔离 agent 目录，将其中自定义服务商目录并入当前目录而不覆盖 homeDir 显式项
  const customAgentDir = typeof env?.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (customAgentDir) {
    for (const [provName, provModels] of loadUserCatalogFromAgentDir(path.resolve(customAgentDir))) {
      if (!catalog.has(provName)) {
        catalog.set(provName, provModels);
      } else {
        const targetModels = catalog.get(provName);
        for (const [mId, mInfo] of provModels) {
          if (!targetModels.has(mId)) targetModels.set(mId, mInfo);
        }
      }
    }
  }

  const builtinAvailable = builtinCatalog.size > 0 || catalog.size > 0;

  if (slot.file === "pi-settings") {
    // 主模型默认写入用户级配置；仅在显式指定 scope === "project" 时才允许写项目 .equaxis/settings.json
    const effectiveScope = scope === "project" ? "project" : "user";
    if (effectiveScope === "project" && (!cwd || !String(cwd).trim())) {
      throw new Error('cwd is required when applying "main" slot with project scope');
    }

    let validation = { ok: true, known: false, unverified: false };
    if (!clear) {
      if (effectiveScope === "project" && builtinAvailable && !builtinCatalog.has(provider) && !catalog.has(provider)) {
        throw new Error(
          `cannot write unresolvable private provider "${provider}" to project .equaxis/settings.json (not found in builtin or user model catalog)`
        );
      }
      validation = validateModelRef(catalog, provider, model, { builtinAvailable });
      if (!validation.ok) throw new Error(validation.error);
    }

    const resolvedProjectWrite = cwd ? path.join(path.resolve(cwd), ".equaxis", "settings.json") : "";
    const resolvedProjectLegacy = cwd ? path.join(path.resolve(cwd), ".pi", "settings.json") : "";
    const settingsPath = effectiveScope === "project"
      ? resolvedProjectWrite
      : resolveUserPiSettingsPath(homeDir, env);
    const seedReadPath =
      effectiveScope === "project" && !fs.existsSync(resolvedProjectWrite) && fs.existsSync(resolvedProjectLegacy)
        ? resolvedProjectLegacy
        : settingsPath;
    const settings = readPiSettingsSafe(seedReadPath) ?? {};
    let next = setAtPath(settings, slot.providerKey, clear ? undefined : provider, { pruneEmptyParents: false });
    next = setAtPath(next, slot.modelKey, clear ? undefined : model, { pruneEmptyParents: false });
    writeLayerFile(settingsPath, next);
    return {
      slot: slotId,
      scope: effectiveScope,
      file: settingsPath,
      provider: clear ? null : provider,
      model: clear ? null : model,
      unverified: clear ? false : Boolean(validation.unverified)
    };
  }

  let validation = { ok: true, known: false, unverified: false };
  if (!clear) {
    validation = validateModelRef(catalog, provider, model, { builtinAvailable });
    if (!validation.ok) throw new Error(validation.error);
  }

  // equaxis.json slot: write the project layer with the same schema
  // discipline config-edit.mjs uses.
  const filePath = layers.projectPath;
  const current = layers.project ?? {};
  let next = setAtPath(current, slot.providerKey, clear ? undefined : provider, { pruneEmptyParents: false });
  next = setAtPath(next, slot.modelKey, clear ? undefined : model, { pruneEmptyParents: false });
  const candidate = mergeConfig(DEFAULT_EQUAXIS_CONFIG, migrateEquaxisConfig(next ?? {}, filePath) ?? {});
  validateEquaxisConfig(candidate, filePath);
  writeLayerFile(filePath, next);
  return {
    slot: slotId,
    file: filePath,
    provider: clear ? null : provider,
    model: clear ? null : model,
    unverified: clear ? false : Boolean(validation.unverified)
  };
}

/**
 * Resolve a teammate's `model` setting into Pi CLI args.
 *
 * Accepts "provider/model" (unambiguous) or a bare model id that exactly one
 * provider offers. An unknown or ambiguous value is refused with the closest
 * matches instead of silently falling back to the session model — a teammate
 * that runs a different model than the one configured is worse than one that
 * fails and says why.
 */
export function teammateModelArgs(model, catalog = loadModelCatalog()) {
  if (!model) return { args: [], provider: null, model: null };
  const value = String(model).trim();
  if (!value) return { args: [], provider: null, model: null };

  const slash = value.indexOf("/");
  if (slash > 0) {
    const provider = value.slice(0, slash);
    const modelId = value.slice(slash + 1);
    if (!provider || !modelId) throw new Error(`teammate model "${value}" must look like provider/model`);
    const validation = validateModelRef(catalog, provider, modelId, { builtinAvailable: catalog.size > 0 });
    if (!validation.ok) throw new Error(validation.error);
    return { args: ["--provider", provider, "--model", modelId], provider, model: modelId };
  }

  const owners = [...catalog.entries()].filter(([, models]) => models.has(value)).map(([provider]) => provider);
  if (owners.length === 1) {
    return { args: ["--provider", owners[0], "--model", value], provider: owners[0], model: value };
  }
  if (owners.length > 1) {
    throw new Error(`teammate model "${value}" is ambiguous (${owners.join(", ")}) — set it as <provider>/<model>`);
  }

  // Suggest the closest ids so the fix is a copy-paste, not a hunt.
  const needle = value.toLowerCase();
  const suggestions = [];
  for (const [provider, models] of catalog) {
    for (const id of models.keys()) {
      if (id.toLowerCase().includes(needle) || needle.includes(id.toLowerCase())) suggestions.push(`${provider}/${id}`);
      if (suggestions.length >= 5) break;
    }
    if (suggestions.length >= 5) break;
  }
  throw new Error(
    `teammate model "${value}" is not in the model catalog` +
    (suggestions.length ? ` — did you mean: ${suggestions.join(", ")}?` : " — run: equaxis model catalog")
  );
}
