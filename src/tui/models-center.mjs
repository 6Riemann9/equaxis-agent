/**
 * Equaxis CLI 模型与服务商交互中心（对标桌面端 ModelsTab.tsx）：
 * - 标签 1「功能模型槽位」：管理主模型、可选的角色分工与默认思考强度（off..max），
 *   支持 `/` 模糊检索模型、Enter 绑定并同步 pi.setModel / pi.setThinkingLevel、Delete/Backspace 清除覆盖回退默认。
 * - 标签 2「服务商与凭据」：安全读写 <agentDir>/auth.json（0o600 原子写）与 models.json，
 *   全链路脱敏显示 API Key（前4后4掩码），支持内联 Input 编辑与 5s 超时连通性探测。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Input, fuzzyFilter, matchesKey } from "@earendil-works/pi-tui";
import { getAtPath, setAtPath } from "../config-sections.mjs";
import { resolveProjectConfigReadPath, resolveProjectConfigWritePath, resolveEquaxisAgentDir } from "#protocol/equaxis-paths";
import { inspectAuthEntry } from "#protocol/auth-entry";
import { loadEquaxisConfigLayers } from "../equaxis-config.mjs";
import { applyModelSlot, loadBuiltinCatalog, resolveDefaultMainModel, readPiSettingsSafe, readReviewRoutes, readDynamicReviewRule } from "../model-slots.mjs";
import { defaultThemeAdapter, truncateAnsiWidth } from "./equaxis-tui-view.mjs";
import { fitOverlayWidth, renderActiveAnchorRow, renderEmptyState, renderMetricBadge, renderOverlayBox, renderSourceBadge, renderTabStrip, renderTwoPaneLayout } from "./overlay-frame.mjs";

export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const THINKING_LABELS = Object.freeze({ off: "关闭 (off)", minimal: "极低 (minimal)", low: "低 (low)", medium: "中 (medium)", high: "高 (high)", xhigh: "极高 (xhigh)", max: "最高 (max)" });
export const API_PROTOCOLS = Object.freeze(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
export const BUILTIN_PROVIDERS = Object.freeze([
  { id: "openai", name: "OpenAI", api: "openai-responses", defaultBaseUrl: "https://api.openai.com/v1", envVar: "OPENAI_API_KEY" },
  { id: "anthropic", name: "Anthropic", api: "anthropic-messages", defaultBaseUrl: "https://api.anthropic.com", envVar: "ANTHROPIC_API_KEY" },
  { id: "deepseek", name: "DeepSeek", api: "openai-completions", defaultBaseUrl: "https://api.deepseek.com", envVar: "DEEPSEEK_API_KEY" },
  { id: "google", name: "Google Gemini", api: "google-generative-ai", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta", envVar: "GEMINI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", api: "openai-completions", defaultBaseUrl: "https://openrouter.ai/api/v1", envVar: "OPENROUTER_API_KEY" },
  { id: "groq", name: "Groq", api: "openai-completions", defaultBaseUrl: "https://api.groq.com/openai/v1", envVar: "GROQ_API_KEY" },
  { id: "xai", name: "xAI (Grok)", api: "openai-completions", defaultBaseUrl: "https://api.x.ai/v1", envVar: "XAI_API_KEY" },
  { id: "mistral", name: "Mistral", api: "openai-completions", defaultBaseUrl: "https://api.mistral.ai/v1", envVar: "MISTRAL_API_KEY" },
  { id: "ollama", name: "Ollama (Local)", api: "openai-completions", defaultBaseUrl: "http://127.0.0.1:11434/v1", envVar: "" }
]);
export const MODEL_CENTER_SLOT_META = Object.freeze([
  { id: "main", titleZh: "主对话模型", descZh: "新会话默认模型，未配置槽位自动回退至此", providerKey: "defaultProvider", modelKey: "defaultModel" },
  { id: "dream", titleZh: "记忆整理 (dream)", descZh: "从会话历史提炼持久化记忆 (memory.dream)", providerKey: "memory.dream.provider", modelKey: "memory.dream.model" },
  { id: "advisor", titleZh: "顾问审查 (advisor)", descZh: "高风险决策与复杂方案审查建议 (advisor)", providerKey: "advisor.provider", modelKey: "advisor.model" },
  { id: "planner", titleZh: "架构规划 (planner)", descZh: "Plan Mode 只读探索与架构规划 (plan.planner)", providerKey: "plan.planner.provider", modelKey: "plan.planner.model" },
  { id: "worker", titleZh: "Swarm 执行 (worker)", descZh: "Swarm 并行子智能体默认模型 (swarm.worker)", providerKey: "swarm.worker.provider", modelKey: "swarm.worker.model" },
  { id: "critic", personal: true, titleZh: "独立审查 (critic)", descZh: "可选，所有项目的审查差异将发给该模型", providerKey: "reviewRoutes.critic.provider", modelKey: "reviewRoutes.critic.model" },
  { id: "challenge", personal: true, titleZh: "反例生成 (challenge)", descZh: "可选，所有项目的需求与源码片段将发给该模型", providerKey: "reviewRoutes.challenge.provider", modelKey: "reviewRoutes.challenge.model" }
]);

const BUILTIN_MAP = new Map(BUILTIN_PROVIDERS.map((p) => [p.id, p]));
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORM_KEYS = ["id", "api", "baseUrl", "apiKey"];

/** 脱敏展示 API Key（仅保留前4后4位，短密钥全掩码，绝不暴露完整明文）。 */
export function maskApiKey(rawKey) {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key) return null;
  return key.length <= 8 ? "••••••••" : `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function redactSecret(message, secret) {
  const text = String(message ?? "");
  return (!secret || secret.length < 4) ? text : text.split(secret).join("[REDACTED]");
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // catch-ok: 配置文件缺失或损坏时安全回退空态，不崩溃浮层渲染。
    return null;
  }
}

function atomicWriteJson(filePath, data, mode) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, mode ? { encoding: "utf8", mode } : "utf8");
    fs.renameSync(tmp, filePath);
    if (mode) {
      try { fs.chmodSync(filePath, mode); } catch { /* catch-ok: Windows ACL 忽略 POSIX chmod。 */ }
    }
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* catch-ok: 清理临时文件。 */ }
    throw err;
  }
}

/** 解析模型中心涉及的全部路径（支持测试传入自定义 agentDir/cwd/homeDir）。 */
export function resolveModelsCenterPaths(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const agentDir = options.agentDir
    ? path.resolve(options.agentDir)
    : resolveEquaxisAgentDir(options.homeDir ? homeDir : undefined, env);
  const cwd = path.resolve(options.cwd || process.cwd());
  const globalConfigPath = path.resolve(options.globalConfigPath || path.join(homeDir, ".equaxis", "config.json"));
  return {
    env, homeDir, agentDir, cwd, globalConfigPath,
    authJsonPath: path.join(agentDir, "auth.json"), modelsJsonPath: path.join(agentDir, "models.json"),
    modelsStorePath: path.join(agentDir, "models-store.json"), userSettingsPath: path.join(agentDir, "settings.json"),
    projectSettingsPath: resolveProjectConfigReadPath(cwd, "settings.json"),
    projectSettingsWritePath: resolveProjectConfigWritePath(cwd, "settings.json"),
    projectConfigPath: resolveProjectConfigReadPath(cwd, "equaxis.json")
  };
}

function resolveCredentialInternal(providerId, authDoc, customEntry, env) {
  const envVar = BUILTIN_MAP.get(providerId)?.envVar ?? "";
  const authEntry = authDoc[providerId];
  const authInspected = inspectAuthEntry(authEntry, env);
  if (authInspected.usable) {
    if (authInspected.kind === "vault" && authInspected.envVar) {
      const unlocked = String(env?.[authInspected.envVar] ?? "").trim();
      if (unlocked) return { hasApiKey: true, apiKeySource: "auth.json", apiKeyMask: maskApiKey(unlocked), rawKey: unlocked };
    }
    if (authInspected.kind === "oauth") {
      return { hasApiKey: true, apiKeySource: "auth.json", apiKeyMask: "OAuth", rawKey: null };
    }
    const raw =
      typeof authEntry === "string"
        ? authEntry.trim()
        : [authEntry?.key, authEntry?.token, authEntry?.apiKey].find((v) => typeof v === "string" && v.trim())?.trim();
    if (raw) return { hasApiKey: true, apiKeySource: "auth.json", apiKeyMask: maskApiKey(raw), rawKey: raw };
  }
  const inlineKey = typeof customEntry?.apiKey === "string" ? customEntry.apiKey.trim() : "";
  if (inlineKey) return { hasApiKey: true, apiKeySource: "models.json", apiKeyMask: maskApiKey(inlineKey), rawKey: inlineKey };
  const envVal = envVar && typeof env?.[envVar] === "string" ? env[envVar].trim() : "";
  if (envVal) return { hasApiKey: true, apiKeySource: "env", apiKeyMask: maskApiKey(envVal), rawKey: envVal };
  if (authInspected.locked) {
    return { hasApiKey: false, apiKeyLocked: true, apiKeySource: "auth.json (locked)", apiKeyMask: "Locked (Desktop Vault)", rawKey: null };
  }
  return { hasApiKey: false, apiKeySource: null, apiKeyMask: null, rawKey: null };
}

function readAgentModelsDoc(modelsJsonPath) {
  const parsed = readJsonSafe(modelsJsonPath), rawProviders = parsed?.providers && typeof parsed.providers === "object" && !Array.isArray(parsed.providers) ? parsed.providers : {};
  return { ...(typeof parsed?.$schema === "string" && parsed.$schema.trim() ? { $schema: parsed.$schema.trim() } : {}), providers: Object.fromEntries(Object.entries(rawProviders).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v))) };
}

/** 加载模型中心聚合快照（槽位、思考强度、脱敏服务商凭据与可用模型列表）。 */
export function loadModelsCenterState(options = {}) {
  const paths = resolveModelsCenterPaths(options), { ctx, pi } = options;
  const layers = loadEquaxisConfigLayers(paths.cwd, { globalConfigPath: paths.globalConfigPath });
  const projSettings = readJsonSafe(paths.projectSettingsPath) ?? {}, userSettings = readJsonSafe(paths.userSettingsPath) ?? {};
  const modelsDoc = readAgentModelsDoc(paths.modelsJsonPath), storeDoc = readJsonSafe(paths.modelsStorePath) ?? {}, authDoc = readJsonSafe(paths.authJsonPath) ?? {};
  const builtinCatalog = loadBuiltinCatalog(), resolvedMain = resolveDefaultMainModel({ cwd: paths.cwd, homeDir: paths.homeDir, env: { ...paths.env, PI_CODING_AGENT_DIR: paths.agentDir } });
  const activeSessionModel = ctx?.model?.provider && ctx?.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : null;
  const mainEffective = resolvedMain ? `${resolvedMain.provider}/${resolvedMain.model}` : activeSessionModel;
  const reviewRoutes = readReviewRoutes({homeDir:paths.homeDir,env:{...paths.env,EQUAXIS_AGENT_DIR:paths.agentDir}});

  const slots = MODEL_CENTER_SLOT_META.map((meta) => {
    if (meta.id === "main") {
      return {
        ...meta, slot: "main", configured: Boolean(resolvedMain), provider: resolvedMain?.provider ?? ctx?.model?.provider ?? null,
        model: resolvedMain?.model ?? ctx?.model?.id ?? null, resolved: resolvedMain ? `${resolvedMain.provider}/${resolvedMain.model}` : null,
        effectiveLabel: mainEffective ?? "未配置", source: resolvedMain ? (resolvedMain.scope === "project" ? "project" : "settings") : "default"
      };
    }
    const config = meta.personal ? {reviewRoutes} : layers.effective;
    const provider = String(getAtPath(config, meta.providerKey) ?? "").trim() || null, model = String(getAtPath(config, meta.modelKey) ?? "").trim() || null;
    const configured = Boolean(provider && model);
    const rule = meta.personal ? readDynamicReviewRule(reviewRoutes,meta.id) : undefined;
    const source = meta.personal ? (configured || rule?.enabled ? "settings" : "default") :
      getAtPath(layers.project, meta.providerKey) ? "project" : getAtPath(layers.global, meta.providerKey) ? "global" : getAtPath(layers.bundled, meta.providerKey) ? "bundled" : "default";
    const fallback = !meta.personal ? `跟随主模型 (${mainEffective ?? "未设"})` :
      !reviewRoutes || Object.hasOwn(reviewRoutes,meta.id) || rule === null ? "请检查个人模型配置" :
      rule?.enabled ? `动态 · ${rule.metric === "files" ? "文件" : "增删行"} ≥ ${rule.threshold} → ${rule.provider}/${rule.model}` :
      activeSessionModel ? `跟随会话 (${activeSessionModel})` : "跟随会话";
    return { ...meta, slot: meta.id, configured, provider, model, resolved: configured ? `${provider}/${model}` : null, effectiveLabel: configured ? `${provider}/${model}` : fallback, source };
  });

  const rawThink = pi?.getThinkingLevel?.() ?? projSettings.defaultThinkingLevel ?? userSettings.defaultThinkingLevel ?? ctx?.thinkingLevel ?? layers.effective?.providers?.thinking?.defaultLevel ?? "high";
  const thinkingLevel = THINKING_LEVELS.includes(rawThink) ? rawThink : "high";
  const thinkingSource = projSettings.defaultThinkingLevel ? "project" : userSettings.defaultThinkingLevel ? "settings" : "default";
  const providerIds = new Set([...BUILTIN_PROVIDERS.map((p) => p.id), ...Object.keys(modelsDoc.providers), ...Object.keys(authDoc).filter((id) => PROVIDER_ID_RE.test(id)), ...builtinCatalog.keys()]);
  const providers = [...providerIds].map((id) => {
    const meta = BUILTIN_MAP.get(id), custom = modelsDoc.providers[id], cred = resolveCredentialInternal(id, authDoc, custom, paths.env);
    const customModels = Array.isArray(custom?.models) ? custom.models.filter((m) => m?.id) : [];
    return {
      id, name: String(custom?.name || meta?.name || id), kind: meta || builtinCatalog.has(id) ? "builtin" : "custom",
      configured: Boolean(custom) || cred.hasApiKey, api: String(custom?.api || meta?.api || "openai-completions"), baseUrl: String(custom?.baseUrl || meta?.defaultBaseUrl || ""),
      hasApiKey: cred.hasApiKey, apiKeySource: cred.apiKeySource, apiKeyMask: cred.apiKeyMask,
      modelCount: Math.max(customModels.length, builtinCatalog.get(id)?.size ?? 0), models: customModels.map((m) => ({ id: String(m.id), name: String(m.name || m.id) }))
    };
  }).sort((a, b) => Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id));

  const credMap = new Map(providers.map((p) => [p.id, p.hasApiKey])), modelMap = new Map();
  const addModel = (m) => {
    const provider = String(m?.provider ?? "").trim(), id = String(m?.id ?? "").trim();
    if (!provider || !id) return;
    const key = `${provider}/${id}`, prev = modelMap.get(key);
    modelMap.set(key, { provider, id, name: String(m?.name || prev?.name || id), key, reasoning: Boolean(m?.reasoning ?? prev?.reasoning), available: Boolean(m?.available ?? prev?.available ?? credMap.get(provider)) });
  };
  for (const m of ctx?.modelRegistry?.getAvailable?.() ?? []) addModel({ ...m, available: true });
  for (const m of ctx?.modelRegistry?.getAll?.() ?? []) addModel(m);
  for (const [prov, map] of builtinCatalog.entries()) for (const [id, info] of map.entries()) addModel({ provider: prov, id, name: info?.name || id, reasoning: info?.reasoning });
  for (const src of [modelsDoc.providers, storeDoc]) for (const [prov, entry] of Object.entries(src ?? {})) for (const m of entry?.models ?? []) addModel({ provider: prov, id: m?.id, name: m?.name || m?.id, reasoning: m?.reasoning, available: true });
  return { paths, slots, thinkingLevel, thinkingSource, providers, availableModels: [...modelMap.values()].sort((a, b) => Number(b.available) - Number(a.available) || a.key.localeCompare(b.key)) };
}

/** 绑定或清除模型槽位，并在 main 槽位变更时同步运行时 pi.setModel。 */
export async function bindModelSlot(options = {}) {
  const { slotId, provider, model, clear = false, scope = "user", ctx, pi } = options;
  const paths = resolveModelsCenterPaths(options);
  const layers = loadEquaxisConfigLayers(paths.cwd, { globalConfigPath: paths.globalConfigPath });
  const result = applyModelSlot({
    slotId, provider, model, clear, cwd: paths.cwd, layers, homeDir: paths.homeDir,
    env: { ...paths.env, EQUAXIS_AGENT_DIR: paths.agentDir, PI_CODING_AGENT_DIR: paths.agentDir }, scope,
    runtimeModel: clear ? undefined : ctx?.modelRegistry?.find?.(provider, model)
  });
  if (slotId === "main" && !clear && typeof pi?.setModel === "function") {
    const target = ctx?.modelRegistry?.find?.(provider, model) ?? ctx?.modelRegistry?.getAll?.()?.find((m) => m.provider === provider && m.id === model) ?? (!ctx?.modelRegistry ? { provider, id: model } : null);
    if (target) {
      try { await pi.setModel(target); } catch { /* catch-ok: 无可用凭据导致即时切换异常时保留持久化配置。 */ }
    }
  }
  pi?.events?.emit?.("equaxis:config-updated", { kind: "model-slot", slotId, provider: clear ? null : provider, model: clear ? null : model });
  return result;
}

/** 设置默认思考强度并即时调用 pi.setThinkingLevel。 */
export function setDefaultThinkingLevel(options = {}) {
  const { level, scope = "user", pi } = options;
  if (!THINKING_LEVELS.includes(level)) throw new Error(`非法思考强度 "${level}"，仅支持: ${THINKING_LEVELS.join(", ")}`);
  const paths = resolveModelsCenterPaths(options);
  const readTarget = scope === "project" ? paths.projectSettingsPath : paths.userSettingsPath;
  const targetPath = scope === "project" ? paths.projectSettingsWritePath : paths.userSettingsPath;
  atomicWriteJson(targetPath, setAtPath(readPiSettingsSafe(readTarget,true) ?? {}, "defaultThinkingLevel", level));
  if (typeof pi?.setThinkingLevel === "function") {
    try { pi.setThinkingLevel(level); } catch { /* catch-ok: 未绑定模型时忽略运行时思考深度同步错误。 */ }
  }
  pi?.events?.emit?.("equaxis:config-updated", { kind: "thinking-level", level });
  return { ok: true, level, file: targetPath };
}

/** 原子新增或更新服务商端点与 0o600 凭据（严禁将明文 Key 写入 models.json）。 */
export async function upsertProviderConfig(options = {}) {
  const id = String(options.id ?? "").trim();
  if (!PROVIDER_ID_RE.test(id)) throw new Error(`服务商 ID "${id}" 非法（仅支持字母数字及 ._-）`);
  const paths = resolveModelsCenterPaths(options), modelsDoc = readAgentModelsDoc(paths.modelsJsonPath);
  const prev = modelsDoc.providers[id] ? { ...modelsDoc.providers[id] } : {};
  delete prev.apiKey;
  if (options.name !== undefined) prev.name = String(options.name).trim() || id;
  if (options.api !== undefined) prev.api = String(options.api).trim() || "openai-completions";
  if (options.baseUrl !== undefined) {
    const rawUrl = String(options.baseUrl).trim();
    if (rawUrl) {
      const u = new URL(rawUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Base URL 仅支持 http:// 或 https://");
      prev.baseUrl = rawUrl;
    } else delete prev.baseUrl;
  }
  if (Array.isArray(options.models)) {
    prev.models = options.models.map((m) => ({
      id: String(m.id ?? "").trim(), name: String(m.name || m.id || "").trim(),
      reasoning: Boolean(m.reasoning), input: Array.isArray(m.input) && m.input.length ? m.input : ["text"]
    })).filter((m) => m.id);
  }
  if (!BUILTIN_MAP.has(id) && !prev.baseUrl && !(Array.isArray(prev.models) && prev.models.length)) throw new Error(`自定义服务商 "${id}" 至少需要填写 Base URL 或一个模型`);
  modelsDoc.providers[id] = prev;
  atomicWriteJson(paths.modelsJsonPath, modelsDoc);
  const authDoc = readJsonSafe(paths.authJsonPath) ?? {}, rawKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  if (options.clearApiKey && id in authDoc) { delete authDoc[id]; atomicWriteJson(paths.authJsonPath, authDoc, 0o600); }
  else if (rawKey) { authDoc[id] = { type: "api_key", key: rawKey }; atomicWriteJson(paths.authJsonPath, authDoc, 0o600); }
  await options.ctx?.modelRegistry?.refresh?.();
  return loadModelsCenterState(options);
}

function buildProbeEndpoint(baseUrl, api) {
  const url = new URL(baseUrl);
  url.username = ""; url.password = ""; url.search = "";
  const clean = url.pathname.replace(/\/+$/, "");
  if (clean.endsWith("/models")) return url.toString();
  if (api === "anthropic-messages") url.pathname = clean.endsWith("/v1") ? `${clean}/models` : `${clean}/v1/models`;
  else if (api === "google-generative-ai") url.pathname = (clean.endsWith("/v1beta") || clean.endsWith("/v1")) ? `${clean}/models` : `${clean}/v1beta/models`;
  else url.pathname = !clean || clean === "/" ? "/v1/models" : `${clean}/models`;
  return url.toString();
}

/** 异步探测服务商 `<baseUrl>/models` 连通性（5s 超时，全程脱敏）。 */
export async function probeProviderConnection(options = {}) {
  const paths = resolveModelsCenterPaths(options), providerId = String(options.providerId ?? "").trim();
  const modelsDoc = readAgentModelsDoc(paths.modelsJsonPath), authDoc = readJsonSafe(paths.authJsonPath) ?? {};
  const entry = providerId ? modelsDoc.providers[providerId] : undefined, meta = providerId ? BUILTIN_MAP.get(providerId) : undefined;
  const api = String(options.api || entry?.api || meta?.api || "openai-completions").trim();
  const baseUrl = String(options.baseUrl || entry?.baseUrl || meta?.defaultBaseUrl || "").trim();
  if (!baseUrl) throw new Error("请先填写 Base URL 再执行连通性探测");
  const endpoint = buildProbeEndpoint(baseUrl, api), cred = providerId ? resolveCredentialInternal(providerId, authDoc, entry, paths.env) : { rawKey: null };
  const rawKey = typeof options.apiKey === "string" && options.apiKey.trim() ? options.apiKey.trim() : cred.rawKey, headers = { Accept: "application/json" };
  if (rawKey) {
    if (api === "anthropic-messages") { headers["x-api-key"] = rawKey; headers["anthropic-version"] = "2023-06-01"; }
    else if (api === "google-generative-ai") headers["x-goog-api-key"] = rawKey;
    else headers.Authorization = `Bearer ${rawKey}`;
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch, start = Date.now();
  try {
    const res = await fetchImpl(endpoint, { method: "GET", headers, signal: AbortSignal.timeout(5000) }), latencyMs = Math.max(1, Date.now() - start);
    const body = await res.text().catch(() => "");
    let json = null;
    try { json = body ? JSON.parse(body) : null; } catch { /* catch-ok: 非 JSON 响应体降级按状态码展示。 */ }
    const list = Array.isArray(json?.data) ? json.data.map((x) => x?.id).filter(Boolean) : Array.isArray(json?.models) ? json.models.map((x) => x?.id || x?.name).filter(Boolean) : [];
    return {
      ok: Boolean(res.ok), statusCode: res.status, latencyMs, endpoint, discoveredModels: list.slice(0, 30),
      message: res.ok ? `HTTP ${res.status} · ${latencyMs}ms · 发现 ${list.length} 个模型` : redactSecret(`HTTP ${res.status} · ${latencyMs}ms`, rawKey)
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - start);
    return { ok: false, statusCode: 0, latencyMs, endpoint, discoveredModels: [], message: redactSecret(`连接失败 (${latencyMs}ms): ${err instanceof Error ? err.message : String(err)}`, rawKey) };
  }
}

/** 创建模型与服务商中心交互浮层组件（纯 Pi 组件，便于单元测试与真实 TUI 共用）。 */
export function createModelsCenterComponent({ ctx, pi, tui, theme, done, options = {} }) {
  let state = loadModelsCenterState({ ...options, ctx, pi }), tab = options.initialTab === "providers" ? "providers" : "slots", focusPane = "left";
  let slotCursor = 0, modelCursor = 0, modelOffset = 0, provCursor = 0, provOffset = 0;
  let searchQuery = "", searchActive = false, statusMsg = "", statusTone = "accent", probing = false, probeResult = null, form = null;
  const searchInput = new Input({ prompt: "/ ", placeholder: "输入模型或服务商关键词筛选…" }), formInput = new Input({ prompt: "› ", placeholder: "输入值后 Enter 下一步" });
  const refresh = () => { state = loadModelsCenterState({ ...options, ctx, pi }); };
  const setStatus = (msg, tone = "accent") => { statusMsg = msg; statusTone = tone; };
  const filteredModels = () => {
    const q = searchQuery.trim();
    if (!q) return state.availableModels;
    const hits = fuzzyFilter(state.availableModels, q, (m) => `${m.provider}/${m.id} ${m.name}`);
    return [...hits.filter((m) => m.available), ...hits.filter((m) => !m.available)];
  };
  const isThinkingRow = () => slotCursor >= state.slots.length;
  const openForm = (mode) => {
    const cur = state.providers[provCursor], base = mode === "edit" && cur ? { id: cur.id, api: cur.api, baseUrl: cur.baseUrl, apiKey: "" } : { id: "", api: "openai-completions", baseUrl: "https://api.openai.com/v1", apiKey: "" };
    form = { mode, step: mode === "edit" ? 1 : 0, fields: base }; formInput.focused = true; formInput.setValue(mode === "edit" ? base.api : "");
    setStatus(mode === "edit" ? `编辑 ${cur?.id}：Enter 下一步，Esc 取消` : "新增服务商：输入 ID 后 Enter 下一步", "accent");
  };
  const syncFormInput = () => { if (form) formInput.setValue(form.fields[FORM_KEYS[form.step]] ?? ""); };
  const commitForm = async () => {
    if (!form) return;
    form.fields[FORM_KEYS[form.step]] = formInput.getValue();
    try {
      state = await upsertProviderConfig({ ...options, ctx, ...form.fields });
      const idx = state.providers.findIndex((p) => p.id === form.fields.id.trim());
      if (idx >= 0) provCursor = idx;
      setStatus(`已保存服务商 ${form.fields.id.trim()}（凭据已按 0o600 落盘）`, "success"); form = null; formInput.focused = false;
    } catch (err) { setStatus(err instanceof Error ? err.message : String(err), "error"); }
  };
  const applyBinding = async () => {
    try {
      if (isThinkingRow()) {
        const level = THINKING_LEVELS[modelCursor] ?? state.thinkingLevel;
        setDefaultThinkingLevel({ ...options, level, pi }); refresh(); setStatus(`默认思考强度已设为 ${THINKING_LABELS[level]}`, "success"); return;
      }
      const slot = state.slots[slotCursor], picked = filteredModels()[modelCursor];
      if (!slot || !picked) return;
      await bindModelSlot({ ...options, slotId: slot.id, provider: picked.provider, model: picked.id, ctx, pi });
      refresh(); setStatus(`已绑定 ${slot.titleZh} -> ${picked.key}`, "success");
    } catch (err) { setStatus(err instanceof Error ? err.message : String(err), "error"); }
  };
  const clearSlot = async () => {
    try {
      const slot = !isThinkingRow() ? state.slots[slotCursor] : null;
      if (!slot) return;
      await bindModelSlot({ ...options, slotId: slot.id, clear: true, ctx, pi });
      refresh(); setStatus(`已清除 ${slot.titleZh} 覆盖，回退默认`, "warning");
    } catch (err) { setStatus(err instanceof Error ? err.message : String(err), "error"); }
  };
  const runProbe = async () => {
    const prov = state.providers[provCursor];
    if (!prov || probing) return;
    probing = true; probeResult = null; setStatus(`正在探测 ${prov.id} (/models)…`, "accent"); tui?.requestRender?.();
    try {
      probeResult = await probeProviderConnection({ ...options, providerId: prov.id, api: prov.api, baseUrl: prov.baseUrl });
      setStatus(probeResult.message, probeResult.ok ? "success" : "error");
    } finally { probing = false; tui?.requestRender?.(); }
  };

  return {
    invalidate() {},
    handleInput(data) {
      if (form) {
        if (matchesKey(data, "escape")) { form = null; formInput.focused = false; setStatus("已取消编辑", "muted"); tui?.requestRender?.(); return; }
        if (form.step === 1 && (matchesKey(data, "left") || matchesKey(data, "right"))) {
          const idx = Math.max(0, API_PROTOCOLS.indexOf(form.fields.api));
          form.fields.api = API_PROTOCOLS[(idx + (matchesKey(data, "right") ? 1 : API_PROTOCOLS.length - 1)) % API_PROTOCOLS.length];
          formInput.setValue(form.fields.api); tui?.requestRender?.(); return;
        }
        if (matchesKey(data, "tab") || matchesKey(data, "down")) {
          form.fields[FORM_KEYS[form.step]] = formInput.getValue();
          form.step = (form.step + 1) % 4;
          if (form.mode === "edit" && form.step === 0) form.step = 1;
          syncFormInput(); tui?.requestRender?.(); return;
        }
        if (matchesKey(data, "enter")) {
          form.fields[FORM_KEYS[form.step]] = formInput.getValue();
          if (form.step < 3) { form.step += 1; syncFormInput(); tui?.requestRender?.(); }
          else void commitForm().then(() => tui?.requestRender?.());
          return;
        }
        formInput.handleInput(data); form.fields[FORM_KEYS[form.step]] = formInput.getValue(); tui?.requestRender?.(); return;
      }
      if (searchActive) {
        if (matchesKey(data, "escape")) { searchActive = false; searchInput.focused = false; searchQuery = ""; searchInput.setValue(""); modelCursor = 0; modelOffset = 0; }
        else if (matchesKey(data, "enter")) { searchActive = false; searchInput.focused = false; modelCursor = 0; }
        else { searchInput.handleInput(data); searchQuery = searchInput.getValue(); modelCursor = 0; modelOffset = 0; }
        tui?.requestRender?.(); return;
      }
      if (matchesKey(data, "escape") || data === "q" || data === "Q") {
        if (tab === "slots" && focusPane === "right" && matchesKey(data, "escape")) { focusPane = "left"; tui?.requestRender?.(); return; }
        done(); return;
      }
      if (data === "1" || data === "2" || matchesKey(data, "tab")) {
        tab = data === "1" ? "slots" : data === "2" ? "providers" : (tab === "slots" ? "providers" : "slots");
        tui?.requestRender?.(); return;
      }
      if (tab === "slots") {
        if (data === "/") { searchActive = true; searchInput.focused = true; focusPane = "right"; tui?.requestRender?.(); return; }
        if (matchesKey(data, "left") || matchesKey(data, "right")) {
          if (focusPane === "left" && isThinkingRow()) {
            const next = THINKING_LEVELS[(Math.max(0, THINKING_LEVELS.indexOf(state.thinkingLevel)) + (matchesKey(data, "right") ? 1 : THINKING_LEVELS.length - 1)) % THINKING_LEVELS.length];
            setDefaultThinkingLevel({ ...options, level: next, pi }); refresh(); setStatus(`思考强度已切至 ${THINKING_LABELS[next]}`, "success");
          } else focusPane = matchesKey(data, "right") ? "right" : "left";
          tui?.requestRender?.(); return;
        }
        if (matchesKey(data, "delete") || matchesKey(data, "backspace")) { void clearSlot().then(() => tui?.requestRender?.()); return; }
        const totalLeft = state.slots.length + 1, rightLen = isThinkingRow() ? THINKING_LEVELS.length : filteredModels().length;
        const delta = (matchesKey(data, "up") || data === "k") ? -1 : (matchesKey(data, "down") || data === "j") ? 1 : 0;
        if (delta) {
          if (focusPane === "left") { slotCursor = (slotCursor + delta + totalLeft) % totalLeft; modelCursor = 0; modelOffset = 0; }
          else if (rightLen > 0) modelCursor = Math.max(0, Math.min(rightLen - 1, modelCursor + delta));
          tui?.requestRender?.(); return;
        }
        if (matchesKey(data, "enter")) {
          if (focusPane === "left") { focusPane = "right"; tui?.requestRender?.(); }
          else void applyBinding().then(() => tui?.requestRender?.());
        }
        return;
      }
      if (data === "a" || data === "e" || matchesKey(data, "enter")) { openForm(data === "a" ? "add" : "edit"); tui?.requestRender?.(); return; }
      if (data === "t") { void runProbe(); return; }
      const pDelta = (matchesKey(data, "up") || data === "k") ? -1 : (matchesKey(data, "down") || data === "j") ? 1 : 0;
      if (pDelta) { provCursor = Math.max(0, Math.min(Math.max(0, state.providers.length - 1), provCursor + pDelta)); probeResult = null; tui?.requestRender?.(); }
    },
    handleMouse(event) {
      if (event?.type === "wheel" && event.wheelDelta) {
        const d = event.wheelDelta > 0 ? 1 : -1;
        if (tab === "slots") {
          if (focusPane === "right") modelCursor = Math.max(0, Math.min(Math.max(0, filteredModels().length - 1), modelCursor + d));
          else slotCursor = Math.max(0, Math.min(state.slots.length, slotCursor + d));
        } else provCursor = Math.max(0, Math.min(Math.max(0, state.providers.length - 1), provCursor + d));
        tui?.requestRender?.(); return { handled: true };
      }
      if (event?.type === "press" && event.button === "left" && event.y <= 2) {
        tab = event.x < (event.width || 72) / 2 ? "slots" : "providers"; tui?.requestRender?.(); return { handled: true };
      }
      return undefined;
    },
    render(width) {
      const boxW = Math.max(16, Math.min(Math.floor(width || 80), 104)), innerW = Math.max(12, boxW - 4);
      const t = defaultThemeAdapter(theme ?? ctx?.ui?.theme);
      const bodyLines = [
        renderTabStrip({ tabs: [{ id: "slots", label: "功能模型槽位", count: state.slots.length }, { id: "providers", label: "服务商与凭据", count: state.providers.filter((p) => p.configured).length }], activeId: tab, width: innerW, theme: t }),
        t.fg("borderMuted", "─".repeat(innerW))
      ];
      const rawLeftW = Math.min(28, Math.max(20, Math.floor(innerW * 0.34))), sideBySide = innerW >= 72 && innerW >= rawLeftW + 32;
      const paneLeftW = sideBySide ? Math.max(16, Math.min(rawLeftW, innerW - 34)) : innerW, paneRightW = sideBySide ? innerW - paneLeftW - 3 : innerW;

      if (tab === "slots") {
        const leftLines = [
          ...state.slots.map((s, idx) => renderActiveAnchorRow({ text: s.titleZh, rightText: renderSourceBadge(s.source, t), selected: idx === slotCursor, width: paneLeftW, theme: t })),
          renderActiveAnchorRow({ text: `思考强度 (${state.thinkingLevel})`, rightText: renderSourceBadge(state.thinkingSource, t), selected: isThinkingRow(), width: paneLeftW, theme: t })
        ];
        const rightLines = [];
        if (isThinkingRow()) {
          rightLines.push(t.bold(t.fg("accent", "默认思考强度 (defaultThinkingLevel)")), t.fg("muted", "即时同步当前会话与 settings.json"), "");
          THINKING_LEVELS.forEach((lv, i) => rightLines.push(renderActiveAnchorRow({ text: THINKING_LABELS[lv], rightText: lv === state.thinkingLevel ? t.fg("success", "● 当前") : "", selected: focusPane === "right" && i === modelCursor, width: paneRightW, theme: t })));
        } else {
          const slot = state.slots[slotCursor], models = filteredModels();
          rightLines.push(fitOverlayWidth(`${t.bold(t.fg("accent", slot.titleZh))}  ${t.fg("muted", slot.effectiveLabel)}`, paneRightW), fitOverlayWidth(t.fg("dim", slot.descZh), paneRightW));
          rightLines.push(searchActive ? fitOverlayWidth(searchInput.render(paneRightW)[0] ?? "", paneRightW) : t.fg("dim", `按 / 检索 (${models.length} 个模型)${searchQuery ? ` · 过滤: ${searchQuery}` : ""}`));
          if (modelCursor < modelOffset) modelOffset = modelCursor;
          if (modelCursor >= modelOffset + 8) modelOffset = modelCursor - 7;
          if (models.length === 0) rightLines.push(...renderEmptyState("未匹配到可用模型", "按 Esc 清空筛选或在「服务商」添加模型", paneRightW, t));
          else models.slice(modelOffset, modelOffset + 8).forEach((m, i) => rightLines.push(renderActiveAnchorRow({
            text: m.key, rightText: slot.resolved === m.key ? t.fg("success", "✓ 已绑") : (m.available ? t.fg("accent", "可用") : t.fg("dim", "目录")),
            selected: focusPane === "right" && modelOffset + i === modelCursor, width: paneRightW, theme: t
          })));
        }
        bodyLines.push(...renderTwoPaneLayout({ width: innerW, leftWidth: paneLeftW, leftLines, rightLines, theme: t }));
      } else {
        if (provCursor < provOffset) provOffset = provCursor;
        if (provCursor >= provOffset + 9) provOffset = provCursor - 8;
        const leftLines = state.providers.slice(provOffset, provOffset + 9).map((p, i) =>
          renderActiveAnchorRow({ text: p.id, rightText: p.hasApiKey ? t.fg("success", "●") : t.fg("dim", "○"), selected: provOffset + i === provCursor, width: paneLeftW, theme: t })
        );
        const prov = state.providers[provCursor], rightLines = [];
        if (!prov) rightLines.push(...renderEmptyState("暂无服务商配置", "按 a 新增自定义服务商", paneRightW, t));
        else if (form) {
          const labels = ["服务商 ID", "API 协议 (←/→切换)", "Base URL", "API Key (脱敏写入 0o600)"];
          rightLines.push(t.bold(t.fg("accent", form.mode === "add" ? "新增服务商" : `编辑服务商: ${prov.id}`)));
          labels.forEach((lbl, idx) => {
            const active = form.step === idx, rawVal = idx === 3 ? (form.fields.apiKey ? maskApiKey(form.fields.apiKey) : "") : form.fields[FORM_KEYS[idx]];
            rightLines.push(fitOverlayWidth(`${active ? t.fg("accent", "▸ ") : "  "}${t.fg("muted", lbl)}: ${active ? "" : t.fg("text", rawVal || "(空)")}`, paneRightW));
            if (active) {
              const line = idx === 3 ? t.fg("accent", `› ${form.fields.apiKey ? "•".repeat(Math.min(24, form.fields.apiKey.length)) : "(已开启脱敏输入)"}`) : (formInput.render(Math.max(12, paneRightW - 2))[0] ?? "");
              rightLines.push(fitOverlayWidth(`  ${line}`, paneRightW));
            }
          });
          rightLines.push(t.fg("dim", "Tab 下一项 · Enter 确认 · Esc 取消"));
        } else {
          rightLines.push(
            fitOverlayWidth(`${t.bold(t.fg("accent", prov.name))} ${t.fg("dim", `(${prov.id})`)}`, paneRightW),
            fitOverlayWidth(`${renderMetricBadge("协议", prov.api, "text", t)}  ${renderMetricBadge("模型数", prov.modelCount, "accent", t)}`, paneRightW),
            fitOverlayWidth(renderMetricBadge("端点", prov.baseUrl || "(未设置)", "muted", t), paneRightW),
            fitOverlayWidth(renderMetricBadge("凭据", prov.hasApiKey ? `${prov.apiKeySource} · ${prov.apiKeyMask}` : "未配置", prov.hasApiKey ? "success" : "warning", t), paneRightW),
            ...(probeResult ? [fitOverlayWidth(t.fg(probeResult.ok ? "success" : "error", `探测结果: ${probeResult.message}`), paneRightW)] : []),
            "", t.fg("dim", "a 新增 · e/Enter 编辑 · t 探测 /models 连通性")
          );
        }
        bodyLines.push(...renderTwoPaneLayout({ width: innerW, leftWidth: paneLeftW, leftLines, rightLines, theme: t }));
      }
      if (statusMsg) bodyLines.push(t.fg("borderMuted", "─".repeat(innerW)), fitOverlayWidth(t.fg(statusTone, statusMsg), innerW));
      return renderOverlayBox({
        width: boxW, title: "Equaxis 模型与服务商中心", subtitle: `${state.paths.agentDir.split(/[\\/]/).slice(-2).join("/")}`,
        badge: renderMetricBadge("思考", state.thinkingLevel, "accent", t), bodyLines,
        footerHint: tab === "slots" ? "Tab 切页 · ↑↓/←→ 导航 · / 搜模型 · Enter 绑定 · Del 清除 · Esc 关闭" : "Tab 切页 · a 新增 · e 编辑 · t 连通性探测 · Esc 关闭", theme: t
      }).map((line) => truncateAnsiWidth(line, boxW));
    }
  };
}

/** 打开模型与服务商中心圆角交互浮层。 */
export async function openModelsCenterOverlay(ctx, pi, options = {}) {
  if (!ctx?.ui?.custom) return undefined;
  return await ctx.ui.custom(
    (tui, theme, _kb, done) => createModelsCenterComponent({ ctx, pi, tui, theme, done, options }),
    { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 68, maxHeight: "88%" } }
  );
}
