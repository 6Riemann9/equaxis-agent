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
 *   critic, challenge — optional personal review routes. Blank follows the
 *             live session, never a route supplied by the checkout.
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
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExplicitAgentDir } from "#protocol/equaxis-paths";
import { inspectAuthEntry } from "#protocol/auth-entry";
import { setAtPath } from "./config-sections.mjs";
import {
  DEFAULT_EQUAXIS_CONFIG,
  mergeConfig,
  migrateEquaxisConfig,
  validateEquaxisConfig
} from "./equaxis-config.mjs";
import {
  collectReadableAgentDirs,
  readEquaxisMagpieConfig,
  readPiSettingsSafe,
  resolveEffectiveHome,
  resolveEquaxisMagpieConfigPath
} from "./model-slots-paths.mjs";

export { readEquaxisMagpieConfig, readPiSettingsSafe, resolveEquaxisMagpieConfigPath };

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
  },
  ...["critic", "challenge"].map(id => ({
    id,
    label: id === "critic" ? "Independent patch review" : "Counterexample design",
    file: "review-settings",
    description: "Optional personal route for this review role. Clear to follow the current session.",
    providerKey: `reviewRoutes.${id}.provider`,
    modelKey: `reviewRoutes.${id}.model`,
    fallback: "session"
  }))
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
  let lockedInfo = null;
  for (const dir of dirs) {
    try {
      const auth = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
      if (auth && typeof auth === "object" && Object.hasOwn(auth, provider)) {
        const inspected = inspectAuthEntry(auth[provider], env);
        if (inspected.usable) return { ok: true, source: "auth.json" };
        if (inspected.locked && !lockedInfo) {
          lockedInfo = { envVar: inspected.envVar };
        }
      }
    } catch {
      // catch-ok: 无 auth 文件或 JSON 不可解析时继续探测后续目录
    }
  }
  for (const dir of dirs) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"))?.providers?.[provider];
      if (entry && typeof entry.apiKey === "string" && entry.apiKey.trim()) return { ok: true, source: "models.json" };
    } catch {
      // catch-ok: 无 models 文件或 JSON 不可解析时继续探测后续目录
    }
  }
  if (lockedInfo) {
    return {
      ok: false,
      source: null,
      locked: true,
      reason: "desktop-vault-locked",
      ...(lockedInfo.envVar ? { envVar: lockedInfo.envVar } : {})
    };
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
 * 优先尊重环境变量 EQUAXIS_AGENT_DIR / PI_CODING_AGENT_DIR（支持前导 ~ 展开），否则回落到 <homeDir>/.equaxis/agent/settings.json。
 * @param {string} [homeDir]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveUserPiSettingsPath(homeDir, env = process.env) {
  const resolvedHome = resolveEffectiveHome(homeDir, env);
  const customAgentDir = resolveExplicitAgentDir(env, resolvedHome);
  if (customAgentDir) {
    return path.join(customAgentDir, "settings.json");
  }
  return path.join(resolvedHome, ".equaxis", "agent", "settings.json");
}

/** Never read review routes from an untrusted project or a merged Pi setting. */
export function readReviewRoutes({homeDir, env} = {}) {
  // Only a genuinely absent setting is consent to follow the active session.
  try {
    const settings = readPiSettingsSafe(resolveUserPiSettingsPath(homeDir, env),true);
    if (!settings || !Object.hasOwn(settings,"reviewRoutes")) return {};
    const routes = settings.reviewRoutes;
    return routes && typeof routes === "object" && !Array.isArray(routes) ? routes : null;
  } catch { return null; }
}

function normalizeReviewRule(rule) {
  if (!rule || typeof rule.enabled !== "boolean" || !["files","lines"].includes(rule.metric) ||
      !Number.isSafeInteger(rule.threshold) || rule.threshold < 1 ||
      typeof rule.provider !== "string" || !rule.provider.trim() ||
      typeof rule.model !== "string" || !rule.model.trim()) return null;
  // Only expose the rule fields, never forward extra personal settings to the renderer.
  return {enabled:rule.enabled, metric:rule.metric, threshold:rule.threshold,
    provider:rule.provider.trim(), model:rule.model.trim()};
}

/** Absent is opt-out. Invalid configuration is never a fallback selection. */
export function readDynamicReviewRule(routes, role) {
  if (!routes) return null;
  if (!Object.hasOwn(routes,"dynamic")) return undefined;
  const rules = routes.dynamic;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return null;
  return Object.hasOwn(rules,role) ? normalizeReviewRule(rules[role]) : undefined;
}

/**
 * 按「项目 `<cwd>/.pi/settings.json` 优先、激活态 `~/.equaxis/magpie.json` 次之、用户级 Pi `settings.json` 兜底」解析主默认模型。
 * 仅当服务商与模型 ID 均非空时命中；绝不回退读取 runtimeRoot/.pi/settings.json。
 * @param {{ cwd?: string; homeDir?: string; env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 */
export function resolveDefaultMainModel({ cwd, homeDir, env = process.env } = {}) {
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
  const customAgentEnv = resolveExplicitAgentDir(env, homeDir);
  const legacyUserFile = !customAgentEnv
    ? path.join(resolveEffectiveHome(homeDir, env), ".pi", "agent", "settings.json")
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
 * @param {{ effective?: Record<string, any>; piSettings?: Record<string, any>; cwd?: string; homeDir?: string; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; catalog?: Map<string, Map<string, any>> }} [options]
 */
export function listModelSlots({ effective, piSettings, cwd, homeDir, env, catalog } = {}) {
  const builtinCatalog = loadBuiltinCatalog();
  const resolvedEnv = env ?? process.env;
  const resolvedHome = resolveEffectiveHome(homeDir, resolvedEnv);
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
      homeDir,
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

  const personal = {reviewRoutes:hasScopeContext ? readReviewRoutes({homeDir:resolvedHome,env:resolvedEnv}) : {}};
  return MODEL_SLOTS.map((slot) => {
    const source = slot.file === "review-settings" ? personal :
      slot.file === "pi-settings" ? resolvedPiSettings : (effective ?? {});
    const provider = readPath(source, slot.providerKey);
    const model = readPath(source, slot.modelKey);
    const configured = Boolean(provider && model);
    const rule = slot.file === "review-settings" ? readDynamicReviewRule(personal.reviewRoutes,slot.id) : undefined;
    // Personal review routes can point to live extension models absent from the static catalog.
    const validation = !configured ? { ok: true, known: false } :
      slot.file === "review-settings" && !resolvedCatalog.get(provider)?.has(model)
        ? { ok: true, known: false, unverified: true }
        : validateModelRef(resolvedCatalog, provider, model, { builtinAvailable });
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
      ...(rule ? {reviewRule:rule} : {}),
      error: rule === null || (slot.file === "review-settings" && !configured &&
        Object.hasOwn(personal.reviewRoutes,slot.id))
        ? "Cannot read review routes. Check personal settings.json." : validation.error ?? null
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
  const temporary = filePath + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(layer, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, filePath);
  } catch (error) {
    if (error?.code !== "EEXIST") fs.rmSync(temporary, { force: true });
    throw error;
  }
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
  homeDir,
  env = process.env,
  scope,
  runtimeModel,
  reviewRule,
  write = writeLayerFile
}) {
  const slot = getSlot(slotId);
  if (!slot) {
    throw new Error(`unknown model slot "${slotId}" (available: ${MODEL_SLOTS.map((s) => s.id).join(", ")})`);
  }
  if (reviewRule !== undefined && (slot.file !== "review-settings" || clear || provider !== undefined || model !== undefined)) {
    throw new Error("A review rule must be a separate personal review slot update.");
  }

  const resolvedHome = resolveEffectiveHome(homeDir, env);
  const builtinCatalog = loadBuiltinCatalog();
  const catalog = loadModelCatalog(resolvedHome, env);
  // 若通过 EQUAXIS_AGENT_DIR / PI_CODING_AGENT_DIR 指定了隔离 agent 目录，将其中自定义服务商目录并入当前目录而不覆盖 homeDir 显式项
  const customAgentDir = resolveExplicitAgentDir(env, resolvedHome);
  if (customAgentDir) {
    for (const [provName, provModels] of loadUserCatalogFromAgentDir(customAgentDir)) {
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
  // The interactive registry may contain extension models. Always use the
  // same strict file reads and writes, regardless of how a model was found.
  const validateSelection = () => {
    const result = validateModelRef(catalog, provider, model, { builtinAvailable });
    if (!result.ok && provider && model && runtimeModel?.provider === provider && runtimeModel.id === model &&
        !(slot.file === "pi-settings" && scope === "project")) {
      return { ok:true, known:false, unverified:true };
    }
    return result;
  };

  if (slot.file === "review-settings") {
    if (scope === "project") throw new Error("Review routes are personal. Use user scope.");
    const file = resolveUserPiSettingsPath(homeDir,env);
    const settings = readPiSettingsSafe(file,true) ?? {};
    const routes = settings.reviewRoutes === undefined ? {} : settings.reviewRoutes;
    if (!routes || typeof routes !== "object" || Array.isArray(routes)) {
      throw new Error("Cannot read review routes. Check personal settings.json.");
    }
    const rulePath = `reviewRoutes.dynamic.${slotId}`;
    if (reviewRule !== undefined) {
      const rule = normalizeReviewRule(reviewRule);
      if (reviewRule !== null && !rule) throw new Error("Invalid review rule.");
      if (rule?.enabled && Object.hasOwn(routes,slotId)) {
        throw new Error("Clear the fixed role before enabling a rule.");
      }
      write(file,setAtPath(settings,rulePath,rule ?? undefined));
      return {slot:slotId,scope:"user",file,reviewRule:rule};
    }
    if (!clear && (typeof provider !== "string" || !provider.trim() || typeof model !== "string" || !model.trim())) {
      throw new Error("provider and model are both required");
    }
    const route = clear ? undefined : {provider:provider.trim(), model:model.trim()};
    // Clearing a fixed selection must not reactivate a former rule.
    const oldRule = readDynamicReviewRule(routes,slotId);
    const next = oldRule?.enabled ? setAtPath(settings,rulePath,{...oldRule,enabled:false}) : settings;
    // An SDK extension can supply a model not yet in the on-disk catalog.
    // Resolve the exact pair in the live registry at use time.
    write(file,setAtPath(next,`reviewRoutes.${slotId}`,route));
    return {slot:slotId,scope:"user",file,provider:route?.provider ?? null,model:route?.model ?? null,
      unverified:!!route && !catalog.get(route.provider)?.has(route.model)};
  }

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
      validation = validateSelection();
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
    const settings = readPiSettingsSafe(seedReadPath, true) ?? {};
    let next = setAtPath(settings, slot.providerKey, clear ? undefined : provider, { pruneEmptyParents: false });
    next = setAtPath(next, slot.modelKey, clear ? undefined : model, { pruneEmptyParents: false });
    write(settingsPath, next);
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
    validation = validateSelection();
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
  write(filePath, next);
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
