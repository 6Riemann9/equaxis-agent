import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ModelAssignment,
  ModelApiProtocol,
  ModelConnectionTestInput,
  ModelConnectionTestResult,
  ModelDescriptor,
  ModelEntryConfig,
  ModelProviderSummary,
  ModelProviderUpsertInput,
  ModelsConfigSnapshot,
  ModelSlotId,
  ModelSlotUpdateInput,
  ModelSlotSummary
} from "../shared/protocol.js";
import { resolveSupportedThinkingLevels } from "../shared/thinking-levels.js";
import { saveModelDocuments } from "./model-config-batch.js";
import { createModelEndpoints } from "./model-endpoints.js";
import { sameProviderOrigin, selectRequestHeaders, redactProbeMessage } from "./provider-request-policy.js";
import { defaultSettingsPath, readDesktopSettings } from "./desktop-settings.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  readDefaultMainModel,
  readEquaxisMagpieConfig,
  resolveEquaxisMagpieConfigPath,
  resolveUserSettingsFilePath
} from "./project-model-guard.js";
import {
  resolveDesktopProjectConfigReadPath,
  resolveEquaxisUserHomeDir,
  resolvePiAgentDir,
  resolveReadableAgentFile
} from "./settings/shared.js";
import {
  decodeAuthEntryApiKey,
  encodeEncryptedApiKeyEntry,
  resolveDefaultSafeStorage,
  vaultEnvVarNameForProvider,
  type SafeStorageLike
} from "./credential-vault.js";

export { readDefaultMainModel };

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_CUSTOM_HEADERS = 16;
const MAX_PROVIDER_MODELS = 128;
const TEST_REQUEST_TIMEOUT_MS = 8_000;

interface BuiltinProviderMeta {
  id: string;
  name: string;
  api: ModelApiProtocol;
  defaultBaseUrl: string;
  envVarName?: string;
}

const BUILTIN_PROVIDERS: readonly BuiltinProviderMeta[] = [
  { id: "openai", name: "OpenAI", api: "openai-responses", defaultBaseUrl: "https://api.openai.com/v1", envVarName: "OPENAI_API_KEY" },
  { id: "anthropic", name: "Anthropic", api: "anthropic-messages", defaultBaseUrl: "https://api.anthropic.com", envVarName: "ANTHROPIC_API_KEY" },
  { id: "deepseek", name: "DeepSeek", api: "openai-completions", defaultBaseUrl: "https://api.deepseek.com", envVarName: "DEEPSEEK_API_KEY" },
  { id: "google", name: "Google Gemini", api: "google-generative-ai", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta", envVarName: "GEMINI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", api: "openai-completions", defaultBaseUrl: "https://openrouter.ai/api/v1", envVarName: "OPENROUTER_API_KEY" },
  { id: "groq", name: "Groq", api: "openai-completions", defaultBaseUrl: "https://api.groq.com/openai/v1", envVarName: "GROQ_API_KEY" },
  { id: "xai", name: "xAI (Grok)", api: "openai-completions", defaultBaseUrl: "https://api.x.ai/v1", envVarName: "XAI_API_KEY" },
  { id: "mistral", name: "Mistral", api: "openai-completions", defaultBaseUrl: "https://api.mistral.ai/v1", envVarName: "MISTRAL_API_KEY" },
  { id: "ollama", name: "Ollama (Local)", api: "openai-completions", defaultBaseUrl: "http://127.0.0.1:11434/v1" }
];

const BUILTIN_PROVIDER_MAP = new Map<string, BuiltinProviderMeta>(
  BUILTIN_PROVIDERS.map((p) => [p.id, p])
);

const ADDITIONAL_ENV_VARS: Record<string, string> = {
  "azure-openai-responses": "AZURE_OPENAI_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  huggingface: "HF_TOKEN",
  "kimi-coding": "MOONSHOT_API_KEY",
  "moonshotai-cn": "MOONSHOT_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "minimax-cn": "MINIMAX_API_KEY"
};

export interface ModelConfigServiceOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  settingsFile?: string;
  fetchImpl?: typeof fetch;
  safeStorageImpl?: SafeStorageLike | null;
}

interface RawModelsJsonDoc {
  $schema?: string;
  providers: Record<string, Record<string, unknown>>;
}

type CatalogModelEntry = { name?: string | null; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null>; api?: string; contextWindow?: number };
const AGGREGATOR_BUILTIN_PROVIDERS = new Set(["openrouter", "vercel-ai-gateway", "cloudflare-ai-gateway", "opencode", "opencode-go", "azure", "qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual", "qwen-token-plan-individual-cn"]);
const piaiCatalogCache = new Map<string, Map<string, Map<string, CatalogModelEntry>>>();

function findPiaiProviderDataDir(repoRoot?: string): string | null {
  const roots: string[] = [];
  for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; ) {
    roots.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (repoRoot?.trim()) roots.push(path.resolve(repoRoot));
  roots.push(resolveRepoRoot());
  const suffixes = [
    path.join("node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"),
    path.join("node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data")
  ];
  for (const root of roots) {
    for (const suffix of suffixes) {
      const candidate = path.join(root, suffix);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function loadPiaiBuiltinCatalog(repoRoot?: string): Map<string, Map<string, CatalogModelEntry>> {
  const dataDir = findPiaiProviderDataDir(repoRoot);
  if (!dataDir) return new Map();
  const cached = piaiCatalogCache.get(dataDir);
  if (cached) return cached;
  const catalog = new Map<string, Map<string, CatalogModelEntry>>();
  let files: string[];
  try {
    files = fs.readdirSync(dataDir).filter((file) => !file.startsWith(".") && file.endsWith(".json"));
  } catch {
    // catch-ok: 内置模型目录不可读时回退为空映射
    return catalog;
  }
  for (const file of files) {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8")) as Record<string, unknown>;
    } catch {
      // catch-ok: 单个内置模型目录 JSON 解析失败时跳过，不阻塞其余服务商加载
      continue;
    }
    const models = new Map<string, CatalogModelEntry>();
    for (const [apiKey, apiEntry] of Object.entries(parsed ?? {})) {
      if (!apiEntry || typeof apiEntry !== "object" || Array.isArray(apiEntry)) continue;
      for (const [key, value] of Object.entries(apiEntry as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const entry = value as Record<string, unknown>;
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!id || (id !== key && !key.endsWith(`:${id}`))) continue;
        const api = typeof entry.api === "string" && entry.api.trim() ? entry.api.trim() : apiKey;
        const tlm = extractThinkingLevelMap(entry.thinkingLevelMap);
        const cw = typeof entry.contextWindow === "number" && entry.contextWindow > 0 ? Math.round(entry.contextWindow) : undefined;
        models.set(id, {
          name: typeof entry.name === "string" ? entry.name : null,
          ...(typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {}),
          ...(tlm ? { thinkingLevelMap: tlm } : {}),
          ...(api ? { api } : {}),
          ...(cw ? { contextWindow: cw } : {})
        });
      }
    }
    if (models.size > 0) catalog.set(path.basename(file, ".json"), models);
  }
  piaiCatalogCache.set(dataDir, catalog);
  return catalog;
}

function mergeBuiltinCatalogs(
  base: Map<string, Map<string, CatalogModelEntry>>,
  overlay: Map<string, Map<string, CatalogModelEntry>>
): Map<string, Map<string, CatalogModelEntry>> {
  const merged = new Map<string, Map<string, CatalogModelEntry>>();
  for (const [prov, models] of base) merged.set(prov, new Map(models));
  for (const [prov, models] of overlay) {
    const target = merged.get(prov) ?? new Map<string, CatalogModelEntry>();
    for (const [id, info] of models) {
      const prev = target.get(id);
      target.set(id, {
        ...prev, ...info,
        name: info.name ?? prev?.name, reasoning: info.reasoning ?? prev?.reasoning,
        thinkingLevelMap: info.thinkingLevelMap ?? prev?.thinkingLevelMap,
        api: info.api ?? prev?.api, contextWindow: info.contextWindow ?? prev?.contextWindow
      });
    }
    merged.set(prov, target);
  }
  return merged;
}

function findBuiltinCatalogEntry(
  catalog: Map<string, Map<string, CatalogModelEntry>>,
  provider: string,
  modelId: string
): CatalogModelEntry | undefined {
  const direct = catalog.get(provider)?.get(modelId);
  if (direct) return direct;
  const firstSlash = modelId.indexOf("/");
  const prefix = firstSlash > 0 ? modelId.slice(0, firstSlash) : "";
  const afterFirst = firstSlash >= 0 ? modelId.slice(firstSlash + 1) : "";
  const bareId = modelId.slice(modelId.lastIndexOf("/") + 1);
  if (afterFirst || bareId !== modelId) {
    const sameProv = (afterFirst ? catalog.get(provider)?.get(afterFirst) : undefined) ?? catalog.get(provider)?.get(bareId);
    if (sameProv) return sameProv;
    const byPrefix = prefix ? (afterFirst ? catalog.get(prefix)?.get(afterFirst) : undefined) ?? catalog.get(prefix)?.get(bareId) : undefined;
    if (byPrefix) return byPrefix;
  }
  const candidates = [modelId, afterFirst, bareId].filter(Boolean);
  const directProvs = BUILTIN_PROVIDERS.map((m) => m.id).filter((id) => catalog.has(id) && !AGGREGATOR_BUILTIN_PROVIDERS.has(id));
  const aggProvs: string[] = [];
  for (const id of catalog.keys()) {
    if (!directProvs.includes(id)) (AGGREGATOR_BUILTIN_PROVIDERS.has(id) ? aggProvs : directProvs).push(id);
  }
  for (const provId of [...directProvs, ...aggProvs]) {
    const provModels = catalog.get(provId);
    if (!provModels) continue;
    for (const cand of candidates) {
      const hit = provModels.get(cand);
      if (hit) return hit;
    }
  }
  return undefined;
}

interface ModelSlotsModule {
  loadBuiltinCatalog: () => Map<string, Map<string, CatalogModelEntry>>;
  loadModelCatalog: (homeDir?: string, env?: NodeJS.ProcessEnv) => Map<string, Map<string, CatalogModelEntry>>;
  resolveUserPiSettingsPath?: (homeDir?: string, env?: NodeJS.ProcessEnv) => string;
  listModelSlots: (args: {
    effective: Record<string, unknown>;
    piSettings?: Record<string, unknown>;
    cwd?: string;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    catalog: Map<string, Map<string, { name?: string | null }>>;
  }) => Array<{
    slot: string;
    reviewRule?: ModelSlotSummary["reviewRule"];
    label: string;
    fallback: string;
    configured: boolean;
    provider: string | null;
    model: string | null;
    resolved: string | null;
    known: boolean;
    unverified: boolean;
    error: string | null;
  }>;
  applyModelSlot: (args: ModelSlotUpdateInput & {
    cwd: string;
    layers: Record<string, unknown>;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    write?: (file: string, layer: Record<string, unknown>) => void;
  }) => unknown;
}

interface EquaxisConfigModule {
  loadEquaxisConfigLayers: (
    cwd: string,
    opts?: { globalConfigPath?: string }
  ) => {
    effective: Record<string, unknown>;
    project: Record<string, unknown>;
    projectPath: string;
  };
}

function hasExplicitMainSettings(settings: Record<string, unknown> | null | undefined): boolean {
  if (!settings) return false;
  const provider =
    typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel.trim() : "";
  return Boolean(provider && model);
}

function resolvePaths(cwd: string | undefined, options: ModelConfigServiceOptions = {}) {
  const env = options.env ?? process.env;
  const homeDir = resolveEquaxisUserHomeDir(options.homeDir, env);
  const agentDir = resolvePiAgentDir(options.homeDir, env);
  const resolvedCwd = cwd ? path.resolve(cwd) : "";
  return {
    homeDir,
    agentDir,
    modelsJsonPath: path.join(agentDir, "models.json"),
    authJsonPath: path.join(agentDir, "auth.json"),
    userSettingsPath: resolveUserSettingsFilePath(homeDir, env),
    projectSettingsPath: resolvedCwd ? resolveDesktopProjectConfigReadPath(resolvedCwd, "settings.json") : "",
    projectConfigPath: resolvedCwd ? resolveDesktopProjectConfigReadPath(resolvedCwd, "equaxis.json") : "",
    globalEquaxisConfigPath: path.join(homeDir, ".equaxis", "config.json"),
    settingsFile: options.settingsFile ?? defaultSettingsPath(),
    repoRoot: options.repoRoot ?? resolveRepoRoot(),
    env,
    fetchImpl: options.fetchImpl ?? fetch,
    safeStorageImpl: options.safeStorageImpl !== undefined ? options.safeStorageImpl : resolveDefaultSafeStorage()
  };
}

function readJsonObjectSafe(filePath: string, forUpdate = false): Record<string, unknown> | null {
  try {
    if (!filePath) return null;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    if (forUpdate) throw new Error("Expected a JSON object");
  } catch (error) {
    if (forUpdate && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Unable to update " + filePath + ". Check JSON format and read permissions.");
    }
    return null;
  }
  return null;
}

function readUserModelsDoc(modelsJsonPath: string, forUpdate = false): RawModelsJsonDoc {
  const parsed = readJsonObjectSafe(modelsJsonPath, forUpdate);
  if (!parsed) {
    return { providers: {} };
  }
  const providersRaw = parsed.providers;
  const providers: Record<string, Record<string, unknown>> = Object.create(null);
  if (forUpdate && providersRaw !== undefined &&
      (!providersRaw || typeof providersRaw !== "object" || Array.isArray(providersRaw))) {
    throw new Error("Expected a providers object in models.json");
  }
  if (providersRaw && typeof providersRaw === "object" && !Array.isArray(providersRaw)) {
    for (const [k, v] of Object.entries(providersRaw)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        providers[k] = { ...(v as Record<string, unknown>) };
      } else if (forUpdate) {
        throw new Error("Invalid provider entry in models.json");
      }
    }
  }
  return {
    ...parsed,
    ...(typeof parsed.$schema === "string" && parsed.$schema.trim() ? { $schema: parsed.$schema.trim() } : {}),
    providers
  };
}

function readAuthDoc(authJsonPath: string): Record<string, unknown> {
  return readJsonObjectSafe(authJsonPath) ?? {};
}

/**
 * 脱敏展示 API Key，绝不向渲染层泄露完整明文凭据。
 */
export function maskApiKey(rawKey: string | null | undefined): string | null {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key) return null;
  if (key.length <= 4) return "••••••••";
  if (key.length <= 10) return `••••${key.slice(-2)}`;
  return `${key.slice(0, 5)}••••${key.slice(-4)}`;
}

function resolveEnvVarName(providerId: string): string | undefined {
  return BUILTIN_PROVIDER_MAP.get(providerId)?.envVarName ?? ADDITIONAL_ENV_VARS[providerId];
}

function resolveProviderCredential(
  providerId: string,
  authDoc: Record<string, unknown>,
  modelsEntry: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
  safeStorageImpl: SafeStorageLike | null = null
): {
  hasApiKey: boolean;
  apiKeySource: "auth.json" | "models.json" | "env" | null;
  apiKeyMask: string | null;
  rawKey: string | null;
  envVarName?: string;
} {
  const envVarName = resolveEnvVarName(providerId);

  const decodedAuth = decodeAuthEntryApiKey(authDoc[providerId], safeStorageImpl);
  if (decodedAuth.kind === "api_key") {
    if (decodedAuth.key) {
      return {
        hasApiKey: true,
        apiKeySource: "auth.json",
        apiKeyMask: maskApiKey(decodedAuth.key),
        rawKey: decodedAuth.key,
        envVarName
      };
    }
    if (decodedAuth.encryptedLocked) {
      return {
        hasApiKey: true,
        apiKeySource: "auth.json",
        apiKeyMask: "Encrypted",
        rawKey: null,
        envVarName
      };
    }
  } else if (decodedAuth.kind === "oauth") {
    return {
      hasApiKey: true,
      apiKeySource: "auth.json",
      apiKeyMask: "OAuth",
      rawKey: null,
      envVarName
    };
  }

  const inlineKey =
    modelsEntry && typeof modelsEntry.apiKey === "string" && modelsEntry.apiKey.trim()
      ? modelsEntry.apiKey.trim()
      : "";
  if (inlineKey) {
    return {
      hasApiKey: true,
      apiKeySource: "models.json",
      apiKeyMask: maskApiKey(inlineKey),
      rawKey: inlineKey,
      envVarName
    };
  }

  if (envVarName) {
    const envVal = env[envVarName]?.trim() ?? "";
    if (envVal) {
      return {
        hasApiKey: true,
        apiKeySource: "env",
        apiKeyMask: maskApiKey(envVal),
        rawKey: envVal,
        envVarName
      };
    }
  }

  return {
    hasApiKey: false,
    apiKeySource: null,
    apiKeyMask: null,
    rawKey: null,
    envVarName
  };
}

function validateProviderId(rawId: unknown): string {
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id || !PROVIDER_ID_RE.test(id)) {
    throw new Error(
      `Invalid provider ID "${id}": must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
    );
  }
  return id;
}

function isLinkLocalOrMetadataHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/, "");
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare) return true;
  if (bare === "0.0.0.0" || bare === "::" || bare === "metadata.google.internal") return true;

  // 解码点分或 WHATWG hex IPv4-mapped IPv6（::ffff:a9fe:a9fe）为 4 字节做链路本地与未指定网段校验
  let v4Source = bare;
  if (v4Source.startsWith("::ffff:")) {
    v4Source = v4Source.slice(7);
  }
  const hexV4 = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v4Source);
  let octets: number[] | null = null;
  if (hexV4) {
    const hi = Number.parseInt(hexV4[1], 16);
    const lo = Number.parseInt(hexV4[2], 16);
    octets = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  } else {
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4Source);
    if (ipv4) octets = ipv4.slice(1, 5).map(Number);
  }
  if (octets && octets.every((n) => n >= 0 && n <= 255)) {
    const [a, b] = octets;
    if (a === 0 || (a === 169 && b === 254)) return true;
    return false;
  }
  if (/^fe[89ab][0-9a-f]/i.test(bare)) return true;
  return false;
}

function assertSafeProbeBaseUrl(cleanUrl: string): void {
  const parsed = new URL(cleanUrl);
  if (parsed.username || parsed.password) {
    throw new Error("Base URL cannot embed credentials");
  }
  if (isLinkLocalOrMetadataHost(parsed.hostname)) {
    throw new Error(`Blocked unsafe link-local or cloud metadata Base URL host: ${parsed.hostname}`);
  }
}

function sanitizeBaseUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Base URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  return trimmed;
}

function sanitizeHeaders(rawHeaders: unknown): Record<string, string> {
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    return {};
  }
  const entries = Object.entries(rawHeaders as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_HEADERS) {
    throw new Error(`Too many custom headers (max ${MAX_CUSTOM_HEADERS})`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = String(k ?? "").trim();
    const val = String(v ?? "").trim();
    if (!key) continue;
    if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) {
      throw new Error(`Invalid header "${key}": CR/LF characters are forbidden`);
    }
    out[key] = val;
  }
  return out;
}

function parseModelEntriesFromRaw(
  entry: Record<string, unknown> | undefined,
  providerId?: string,
  builtinCatalog?: Map<string, Map<string, CatalogModelEntry>>
): ModelEntryConfig[] {
  const modelsRaw = entry?.models;
  if (!Array.isArray(modelsRaw)) return [];
  const catalog = builtinCatalog ?? (providerId ? loadPiaiBuiltinCatalog() : undefined);
  const list: ModelEntryConfig[] = [];
  for (const item of modelsRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    const id = typeof m.id === "string" ? m.id.trim() : "";
    if (!id) continue;
    const builtin = providerId && catalog ? findBuiltinCatalogEntry(catalog, providerId, id) : undefined;
    const inputRaw = Array.isArray(m.input) ? m.input : ["text"];
    const input = inputRaw.filter((x): x is "text" | "image" => x === "text" || x === "image");
    const reasoning = typeof m.reasoning === "boolean" ? m.reasoning : Boolean(builtin?.reasoning);
    const contextWindow = typeof m.contextWindow === "number" && m.contextWindow > 0 ? Math.round(m.contextWindow)
      : typeof builtin?.contextWindow === "number" && builtin.contextWindow > 0 ? Math.round(builtin.contextWindow) : undefined;
    list.push({
      id, name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : id, reasoning,
      input: input.length > 0 ? input : ["text"],
      ...(contextWindow ? { contextWindow } : {}),
      ...(typeof m.maxTokens === "number" && m.maxTokens > 0 ? { maxTokens: Math.round(m.maxTokens) } : {})
    });
  }
  return list;
}

function sanitizeModelEntriesForWrite(
  inputModels: ModelEntryConfig[] | undefined,
  existingModelsRaw: unknown
): Record<string, unknown>[] {
  if (!Array.isArray(inputModels)) return [];
  if (inputModels.length > MAX_PROVIDER_MODELS) {
    throw new Error(`Too many models for one provider (max ${MAX_PROVIDER_MODELS})`);
  }

  const existingById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(existingModelsRaw)) {
    for (const item of existingModelsRaw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        if (id) existingById.set(id, rec);
      }
    }
  }

  const seen = new Set<string>();
  const normalized: Record<string, unknown>[] = [];
  for (const raw of inputModels) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!id) {
      throw new Error("Every model entry must specify a non-empty id");
    }
    if (seen.has(id)) continue;
    seen.add(id);

    const prev = existingById.get(id) ?? {};
    const next: Record<string, unknown> = { ...prev, id };
    const cleanName = typeof raw.name === "string" ? raw.name.trim() : "";
    if (cleanName) {
      next.name = cleanName;
    } else {
      delete next.name;
    }

    next.reasoning = Boolean(raw.reasoning);
    const input = Array.isArray(raw.input)
      ? raw.input.filter((x): x is "text" | "image" => x === "text" || x === "image")
      : [];
    next.input = input.length > 0 ? input : ["text"];

    if (raw.contextWindow !== undefined && raw.contextWindow !== null) {
      const cw = Number(raw.contextWindow);
      if (!Number.isFinite(cw) || cw <= 0) {
        throw new Error(`Model "${id}" contextWindow must be a positive number`);
      }
      next.contextWindow = Math.round(cw);
    } else {
      delete next.contextWindow;
    }

    if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
      const mt = Number(raw.maxTokens);
      if (!Number.isFinite(mt) || mt <= 0) {
        throw new Error(`Model "${id}" maxTokens must be a positive number`);
      }
      next.maxTokens = Math.round(mt);
    } else {
      delete next.maxTokens;
    }

    normalized.push(next);
  }
  return normalized;
}

function readHeadersSafe(entry: Record<string, unknown> | undefined): Record<string, string> {
  const raw = entry?.headers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && k.trim()) {
      out[k.trim()] = v;
    }
  }
  return out;
}

function buildProbeEndpoint(baseUrl: string, api: string): string {
  const url = new URL(baseUrl);
  url.username = "";
  url.password = "";
  url.search = "";
  const cleanPath = url.pathname.replace(/\/+$/, "");

  if (cleanPath.endsWith("/models")) {
    return url.toString();
  }

  if (api === "anthropic-messages") {
    url.pathname = cleanPath.endsWith("/v1") ? `${cleanPath}/models` : `${cleanPath}/v1/models`;
    return url.toString();
  }

  if (api === "google-generative-ai") {
    url.pathname =
      cleanPath.endsWith("/v1beta") || cleanPath.endsWith("/v1")
        ? `${cleanPath}/models`
        : `${cleanPath}/v1beta/models`;
    return url.toString();
  }

  if (!cleanPath || cleanPath === "/") {
    url.pathname = "/v1/models";
  } else {
    url.pathname = `${cleanPath}/models`;
  }
  return url.toString();
}

function extractDiscoveredModels(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const out: string[] = [];

  if (Array.isArray(obj.data)) {
    for (const item of obj.data) {
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
        const id = String((item as Record<string, unknown>).id).trim();
        if (id) out.push(id);
      }
      if (out.length >= 50) break;
    }
  } else if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const raw = typeof rec.name === "string" ? rec.name : typeof rec.id === "string" ? rec.id : "";
        const id = raw.replace(/^models\//, "").trim();
        if (id) out.push(id);
      }
      if (out.length >= 50) break;
    }
  }

  return [...new Set(out)];
}

function extractThinkingLevelMap(raw: unknown): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter(([, v]) => v === null || typeof v === "string");
  return entries.length > 0 ? (Object.fromEntries(entries) as Record<string, string | null>) : undefined;
}

function buildUserModelDescriptor(
  provider: string,
  raw: unknown,
  fallbackApi?: string,
  builtinCatalog?: Map<string, Map<string, CatalogModelEntry>>
): ModelDescriptor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id.trim() : "";
  if (!id) return null;
  const catalog = builtinCatalog ?? loadPiaiBuiltinCatalog();
  const builtin = findBuiltinCatalogEntry(catalog, provider, id);
  const reasoning =
    typeof m.reasoning === "boolean"
      ? m.reasoning
      : typeof builtin?.reasoning === "boolean"
        ? builtin.reasoning
        : false;
  const thinkingLevelMap = extractThinkingLevelMap(m.thinkingLevelMap) ?? builtin?.thinkingLevelMap;
  const contextWindow =
    typeof m.contextWindow === "number" && m.contextWindow > 0
      ? Math.round(m.contextWindow)
      : typeof builtin?.contextWindow === "number" && builtin.contextWindow > 0
        ? Math.round(builtin.contextWindow)
        : undefined;
  const api = typeof m.api === "string" && m.api.trim() ? m.api.trim() : fallbackApi;
  return {
    provider,
    id,
    name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : id,
    ...(contextWindow ? { contextWindow } : {}),
    reasoning,
    thinkingLevels: resolveSupportedThinkingLevels({ reasoning, thinkingLevelMap }),
    ...(api ? { api } : {})
  };
}

/**
 * 读取 `~/.equaxis/agent/models.json` 与 `~/.equaxis/magpie.json` 中已定义的服务商模型列表，供 `AgentBridge.modelsList` 实时合并使用。
 */
export function readUserDefinedModels(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): ModelDescriptor[] {
  const resolvedHome = resolveEquaxisUserHomeDir(homeDir, env);
  const modelsDoc = readUserModelsDoc(resolveReadableAgentFile("models.json", homeDir, env));
  const builtinCatalog = loadPiaiBuiltinCatalog();
  let descriptors: ModelDescriptor[] = [];
  for (const [provider, entry] of Object.entries(modelsDoc.providers)) {
    const providerApi = typeof entry?.api === "string" && entry.api.trim() ? entry.api.trim() : undefined;
    if (!Array.isArray(entry?.models)) continue;
    for (const item of entry.models) {
      const desc = buildUserModelDescriptor(provider, item, providerApi, builtinCatalog);
      if (desc) descriptors.push(desc);
    }
  }
  const magpieConfig = readEquaxisMagpieConfig(homeDir ? resolvedHome : undefined, env);
  if (magpieConfig && magpieConfig.models.length > 0) {
    const magpieDescriptors: ModelDescriptor[] = [];
    for (const item of magpieConfig.models) {
      const desc = buildUserModelDescriptor(magpieConfig.providerId, item, magpieConfig.api, builtinCatalog);
      if (desc) magpieDescriptors.push(desc);
    }
    if (magpieDescriptors.length > 0) {
      descriptors = descriptors.filter((item) => item.provider !== magpieConfig.providerId);
      descriptors.push(...magpieDescriptors);
    }
  }
  return descriptors;
}

/**
 * 读取当前环境与 `~/.equaxis/agent/`、`~/.equaxis/magpie.json` 中已完成配置的服务商 ID 集合
 *（含自定义 `models.json`、`auth.json` 有效凭据以及内置服务商对应的 API Key 环境变量）。
 */
export function readConfiguredProviderIds(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  safeStorageImpl: SafeStorageLike | null = resolveDefaultSafeStorage()
): Set<string> {
  const resolvedHome = resolveEquaxisUserHomeDir(homeDir, env);
  const modelsDoc = readUserModelsDoc(resolveReadableAgentFile("models.json", homeDir, env));
  const authDoc = readAuthDoc(resolveReadableAgentFile("auth.json", homeDir, env));
  const configured = new Set<string>();

  for (const id of Object.keys(modelsDoc.providers)) {
    if (id.trim()) {
      configured.add(id.trim());
    }
  }

  const magpieConfig = readEquaxisMagpieConfig(homeDir ? resolvedHome : undefined, env);
  if (magpieConfig && PROVIDER_ID_RE.test(magpieConfig.providerId)) {
    configured.add(magpieConfig.providerId);
  }

  for (const id of Object.keys(authDoc)) {
    if (
      PROVIDER_ID_RE.test(id) &&
      resolveProviderCredential(id, authDoc, modelsDoc.providers[id], env, safeStorageImpl).hasApiKey
    ) {
      configured.add(id);
    }
  }

  for (const meta of BUILTIN_PROVIDERS) {
    const envVar = meta.envVarName;
    if (envVar && typeof env[envVar] === "string" && env[envVar]!.trim()) {
      configured.add(meta.id);
    }
  }

  for (const [id, envVar] of Object.entries(ADDITIONAL_ENV_VARS)) {
    if (envVar && typeof env[envVar] === "string" && env[envVar]!.trim()) {
      configured.add(id);
    }
  }

  return configured;
}

/**
 * 读取主默认模型配置（与 `src/model-slots.mjs` 同源：优先读取项目 `.pi/settings.json`，
 * 缺失或未设置时回落 `env.PI_CODING_AGENT_DIR/settings.json` 或 `<homeDir>/.pi/agent/settings.json`）。
 */
/**
 * 聚合内置目录、`models.json`、`auth.json`、环境变量与核心层模型槽位配置。
 */
export async function getModelsConfigSnapshot(
  cwd: string,
  options: ModelConfigServiceOptions = {}
): Promise<ModelsConfigSnapshot> {
  const paths = resolvePaths(cwd, options);
  const [slotsMod, equaxisConfigMod] = await Promise.all([
    importRepoModule<ModelSlotsModule>("src/model-slots.mjs", paths.repoRoot),
    importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", paths.repoRoot)
  ]);

  const builtinCatalog = mergeBuiltinCatalogs(
    loadPiaiBuiltinCatalog(paths.repoRoot),
    slotsMod.loadBuiltinCatalog()
  );
  const modelsDoc = readUserModelsDoc(paths.modelsJsonPath);
  const magpieConfig = readEquaxisMagpieConfig(paths.homeDir, paths.env);
  const endpoints = createModelEndpoints(modelsDoc.providers, magpieConfig);
  if (magpieConfig && endpoints.registered && PROVIDER_ID_RE.test(magpieConfig.providerId)) {
    const existingMagpie = modelsDoc.providers[magpieConfig.providerId];
    modelsDoc.providers[magpieConfig.providerId] = {
      name: "Magpie",
      ...existingMagpie,
      baseUrl: magpieConfig.baseUrl,
      apiKey: magpieConfig.apiKey,
      api: magpieConfig.api,
      models: magpieConfig.models.length ? magpieConfig.models : existingMagpie?.models
    };
  }
  const authDoc = readAuthDoc(paths.authJsonPath);
  // 同时读取项目级、独立 ~/.equaxis/magpie.json 与用户级 settings.json，按「项目显式配置优先、Magpie 次之、用户级兜底」保证变更后快照立即可见
  const projectPiSettings = readJsonObjectSafe(paths.projectSettingsPath) ?? {};
  const equaxisMagpieSettings: Record<string, unknown> =
    magpieConfig && magpieConfig.defaultModel
      ? {
          defaultProvider: magpieConfig.providerId,
          defaultModel: magpieConfig.defaultModel,
          ...(magpieConfig.defaultThinkingLevel
            ? { defaultThinkingLevel: magpieConfig.defaultThinkingLevel }
            : {})
        }
      : {};
  const userPiSettingsPath = slotsMod.resolveUserPiSettingsPath
    ? slotsMod.resolveUserPiSettingsPath(paths.homeDir, paths.env)
    : paths.userSettingsPath;
  const userPiSettings = readJsonObjectSafe(userPiSettingsPath) ?? {};
  const piSettings = hasExplicitMainSettings(projectPiSettings)
    ? projectPiSettings
    : hasExplicitMainSettings(equaxisMagpieSettings)
      ? equaxisMagpieSettings
      : hasExplicitMainSettings(userPiSettings)
        ? userPiSettings
        : projectPiSettings;
  const layers = equaxisConfigMod.loadEquaxisConfigLayers(path.resolve(cwd), {
    globalConfigPath: paths.globalEquaxisConfigPath
  });
  const desktopSettings = readDesktopSettings(paths.settingsFile);

  const allProviderIds = new Set<string>();
  for (const meta of BUILTIN_PROVIDERS) allProviderIds.add(meta.id);
  for (const id of Object.keys(modelsDoc.providers)) allProviderIds.add(id);
  for (const id of Object.keys(authDoc)) {
    if (PROVIDER_ID_RE.test(id)) allProviderIds.add(id);
  }
  for (const id of builtinCatalog.keys()) allProviderIds.add(id);

  const providers: ModelProviderSummary[] = [];
  for (const id of allProviderIds) {
    const builtinMeta = BUILTIN_PROVIDER_MAP.get(id);
    const customEntry = modelsDoc.providers[id];
    const cred = resolveProviderCredential(id, authDoc, customEntry, paths.env, paths.safeStorageImpl);
    const builtinModelsMap = builtinCatalog.get(id);
    const customModels = parseModelEntriesFromRaw(customEntry, id, builtinCatalog);
    const isCustomDefined = Boolean(customEntry);
    const configured = isCustomDefined || cred.hasApiKey;

    const api =
      customEntry && typeof customEntry.api === "string" && customEntry.api.trim()
        ? customEntry.api.trim()
        : builtinMeta?.api ?? "openai-completions";
    const baseUrl =
      customEntry && typeof customEntry.baseUrl === "string" && customEntry.baseUrl.trim()
        ? customEntry.baseUrl.trim()
        : builtinMeta?.defaultBaseUrl ?? "";
    const name =
      customEntry && typeof customEntry.name === "string" && customEntry.name.trim()
        ? customEntry.name.trim()
        : builtinMeta?.name ?? id;

    providers.push({
      id,
      name,
      kind: builtinMeta || builtinCatalog.has(id) ? "builtin" : "custom",
      configured,
      api,
      baseUrl,
      ...(builtinMeta?.defaultBaseUrl ? { defaultBaseUrl: builtinMeta.defaultBaseUrl } : {}),
      headers: readHeadersSafe(customEntry),
      ...(customEntry && typeof customEntry.authHeader === "boolean"
        ? { authHeader: customEntry.authHeader }
        : {}),
      hasApiKey: cred.hasApiKey,
      apiKeySource: cred.apiKeySource,
      apiKeyMask: cred.apiKeyMask,
      ...(cred.envVarName ? { envVarName: cred.envVarName } : {}),
      models: customModels,
      builtinModelCount: builtinModelsMap?.size ?? 0
    });
  }

  const builtinOrder = new Map(BUILTIN_PROVIDERS.map((p, idx) => [p.id, idx]));
  providers.sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    const ai = builtinOrder.get(a.id);
    const bi = builtinOrder.get(b.id);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return a.id.localeCompare(b.id);
  });

  // 合并生成选择器可用模型列表：优先自定义模型，同时保留内置目录能力
  const modelMap = new Map<string, ModelDescriptor>();
  const addDescriptor = (item: ModelDescriptor) => {
    item = endpoints.describe(item);
    const key = `${item.provider}::${item.id}`;
    const prev = modelMap.get(key);
    if (!prev) {
      modelMap.set(key, item);
      return;
    }
    modelMap.set(key, {
      ...prev,
      ...item,
      name: item.name || prev.name,
      contextWindow: item.contextWindow ?? prev.contextWindow,
      reasoning: item.reasoning ?? prev.reasoning,
      thinkingLevels: item.thinkingLevels ?? prev.thinkingLevels,
      api: item.api ?? prev.api
    });
  };

  for (const prov of providers) {
    if (!prov.configured) continue;
    const builtinModels = builtinCatalog.get(prov.id);
    if (builtinModels) {
      for (const [modelId, info] of builtinModels.entries()) {
        const hasCap = typeof info?.reasoning === "boolean" || Boolean(info?.thinkingLevelMap);
        addDescriptor({
          provider: prov.id,
          baseUrl: prov.baseUrl,
          id: modelId,
          name: info?.name || modelId,
          ...(typeof info?.contextWindow === "number" && info.contextWindow > 0
            ? { contextWindow: Math.round(info.contextWindow) }
            : {}),
          ...(typeof info?.reasoning === "boolean" ? { reasoning: info.reasoning } : {}),
          ...(hasCap ? { thinkingLevels: resolveSupportedThinkingLevels(info) } : {}),
          ...(info?.api || prov.api ? { api: info?.api || prov.api } : {})
        });
      }
    }
    const rawCustomModels = modelsDoc.providers[prov.id]?.models;
    if (Array.isArray(rawCustomModels)) {
      for (const item of rawCustomModels) {
        const desc = buildUserModelDescriptor(prov.id, item, prov.api, builtinCatalog);
        if (desc) addDescriptor({ ...desc, baseUrl: prov.baseUrl });
      }
    }
  }

  const rawSlots = slotsMod.listModelSlots({
    effective: layers.effective ?? {},
    piSettings,
    cwd: path.resolve(cwd),
    homeDir: paths.homeDir,
    env: paths.env,
    catalog: slotsMod.loadModelCatalog(paths.homeDir, paths.env)
  });

  const slots: ModelSlotSummary[] = rawSlots.map((slot) => ({
    slot: slot.slot as ModelSlotId,
    ...(slot.reviewRule ? {reviewRule:slot.reviewRule} : {}),
    label: slot.label,
    fallback: slot.fallback,
    configured: slot.configured,
    provider: slot.provider,
    model: slot.model,
    resolved: slot.resolved,
    known: slot.known,
    unverified: slot.unverified,
    error: slot.error
  }));

  return {
    ...(hasExplicitMainSettings(userPiSettings)
      ? { personalMain: {
          provider: String(userPiSettings.defaultProvider).trim(),
          model: String(userPiSettings.defaultModel).trim()
        } }
      : {}),
    mainSource: hasExplicitMainSettings(projectPiSettings) ? "project"
      : hasExplicitMainSettings(equaxisMagpieSettings) ? "magpie"
      : hasExplicitMainSettings(userPiSettings) ? "user" : "none",
    modelsJsonPath: paths.modelsJsonPath,
    authJsonPath: paths.authJsonPath,
    projectSettingsPath: paths.projectSettingsPath,
    projectConfigPath: paths.projectConfigPath,
    providers,
    slots,
    fallbackProvider: desktopSettings.code.fallbackProvider ?? "",
    fallbackModel: desktopSettings.code.fallbackModel ?? "",
    availableModels: [...modelMap.values()]
  };
}

/**
 * 新增或更新一个模型服务商及其自定义模型和 API Key 凭据（严格遵循 Pi TypeBox Schema）。
 */
export async function upsertModelProvider(
  cwd: string,
  input: ModelProviderUpsertInput,
  options: ModelConfigServiceOptions = {}
): Promise<ModelsConfigSnapshot> {
  const id = validateProviderId(input?.id);
  const paths = resolvePaths(cwd, options);
  const builtinMeta = BUILTIN_PROVIDER_MAP.get(id);

  const modelsDoc = readUserModelsDoc(paths.modelsJsonPath, true);
  const authDoc = readJsonObjectSafe(paths.authJsonPath, true) ?? {};
  const activeMagpie = readEquaxisMagpieConfig(paths.homeDir, paths.env);
  const magpie = activeMagpie?.providerId === id ? activeMagpie : null;
  const prevProviderEntry = modelsDoc.providers[id] ? { ...modelsDoc.providers[id] } : undefined;
  const nextEntry: Record<string, unknown> = prevProviderEntry ? { ...prevProviderEntry } : {};

  // Preserve existing references when the user only edits model metadata.
  if (input.clearApiKey || input.apiKey?.trim()) delete nextEntry.apiKey;

  if (input.name !== undefined) {
    const cleanName = input.name.trim();
    if (cleanName) nextEntry.name = cleanName;
    else delete nextEntry.name;
  }

  if (input.api !== undefined) {
    const cleanApi = input.api.trim();
    if (cleanApi) nextEntry.api = cleanApi;
    else delete nextEntry.api;
  }

  if (input.baseUrl !== undefined) {
    const cleanUrl = sanitizeBaseUrl(input.baseUrl);
    if (cleanUrl) nextEntry.baseUrl = cleanUrl;
    else delete nextEntry.baseUrl;
  }

  const previousUrl = String(prevProviderEntry?.baseUrl || builtinMeta?.defaultBaseUrl || "");
  const targetUrl = input.baseUrl === undefined ? (magpie?.baseUrl || previousUrl)
    : String(nextEntry.baseUrl || builtinMeta?.defaultBaseUrl || "");
  const headersOriginMatches = sameProviderOrigin(previousUrl, targetUrl);
  const envName = resolveEnvVarName(id);
  const implicitKey = envName && paths.env[envName]?.trim();
  const existingKey = id in authDoc || prevProviderEntry?.apiKey || magpie?.apiKey;
  const originChanged = ((previousUrl || !magpie) && !headersOriginMatches) ||
    (magpie && !sameProviderOrigin(magpie.baseUrl, targetUrl));
  if (originChanged && (implicitKey || (existingKey && !input.clearApiKey)) &&
      (input.clearApiKey || !input.apiKey?.trim())) {
    throw new Error("Provider origin changed. Enter a key for this address or remove the previous credential.");
  }
  if (input.headers !== undefined || !headersOriginMatches) {
    const headers = selectRequestHeaders(readHeadersSafe(prevProviderEntry),
      input.headers === undefined ? undefined : sanitizeHeaders(input.headers), headersOriginMatches);
    if (Object.keys(headers).length > 0) nextEntry.headers = headers;
    else delete nextEntry.headers;
  }

  if (typeof input.authHeader === "boolean") {
    nextEntry.authHeader = input.authHeader;
  }

  if (input.models !== undefined) {
    const normalizedModels = sanitizeModelEntriesForWrite(input.models, prevProviderEntry?.models);
    if (normalizedModels.length > 0) {
      nextEntry.models = normalizedModels;
    } else {
      delete nextEntry.models;
    }
  }

  // 若是完全未做任何自定义覆写的内置服务商，避免在 models.json 中写空占位对象
  const hasModelsJsonData =
    Boolean(nextEntry.baseUrl) || Boolean(nextEntry.apiKey) ||
    Boolean(nextEntry.headers && Object.keys(nextEntry.headers as object).length > 0) ||
    Boolean(Array.isArray(nextEntry.models) && nextEntry.models.length > 0) ||
    Boolean(nextEntry.compat) ||
    Boolean(nextEntry.modelOverrides) ||
    Boolean(nextEntry.oauth) ||
    !builtinMeta;

  if (!builtinMeta) {
    // 自定义服务商确保基本字段满足 models.json 可用性
    if (!nextEntry.baseUrl && !(Array.isArray(nextEntry.models) && nextEntry.models.length > 0)) {
      throw new Error(`Custom provider "${id}" requires either a Base URL or at least one model`);
    }
  }

  const documents = new Map<string, unknown>();
  if (hasModelsJsonData) {
    modelsDoc.providers[id] = nextEntry;
    documents.set(paths.modelsJsonPath, modelsDoc);
  } else if (modelsDoc.providers[id]) {
    delete modelsDoc.providers[id];
    documents.set(paths.modelsJsonPath, modelsDoc);
  }

  if (input.clearApiKey) {
    if (id in authDoc) {
      delete authDoc[id];
      documents.set(paths.authJsonPath, authDoc);
    }
  } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
    const trimmedKey = input.apiKey.trim();
    authDoc[id] = paths.safeStorageImpl?.isEncryptionAvailable()
      ? encodeEncryptedApiKeyEntry(id, trimmedKey, paths.safeStorageImpl)
      : { type: "api_key", key: trimmedKey };
    documents.set(paths.authJsonPath, authDoc);
  }

  // 若存在激活的 ~/.equaxis/magpie.json 且编辑目标正是该服务商，则同步回写避免双源文件分裂回弹
  const magpiePath = resolveEquaxisMagpieConfigPath(paths.homeDir, paths.env);
  if (magpiePath && fs.existsSync(magpiePath)) {
    const magpieRaw = readJsonObjectSafe(magpiePath, id === "magpie");
    const magpieProviderId =
      typeof magpieRaw?.defaultProvider === "string" && magpieRaw.defaultProvider.trim()
        ? magpieRaw.defaultProvider.trim()
        : "magpie";
    if (magpieRaw && id === magpieProviderId) {
      const nextMagpie: Record<string, unknown> = { ...magpieRaw };
      if (input.api !== undefined) {
        const cleanApi = input.api.trim();
        if (cleanApi) nextMagpie.api = cleanApi;
        else delete nextMagpie.api;
      }
      if (input.baseUrl !== undefined) {
        const cleanUrl = sanitizeBaseUrl(input.baseUrl);
        if (cleanUrl) nextMagpie.baseUrl = cleanUrl;
        else delete nextMagpie.baseUrl;
      }
      if (input.models !== undefined) {
        nextMagpie.models = Array.isArray(nextEntry.models) ? nextEntry.models : [];
      }
      if (input.clearApiKey) {
        delete nextMagpie.apiKey;
      } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
        // 启用 Vault 加密时禁止把明文 API Key 回写进 magpie.json，仅写占位引用并依赖 auth.json 密文解密
        nextMagpie.apiKey = paths.safeStorageImpl?.isEncryptionAvailable()
          ? `\${${vaultEnvVarNameForProvider(id)}}`
          : input.apiKey.trim();
      }
      documents.set(magpiePath, nextMagpie);
    }
  }

  saveModelDocuments(documents, true);
  return await getModelsConfigSnapshot(cwd, options);
}

/**
 * 移除服务商在 `models.json` 的自定义配置及 `auth.json` 中对应的凭据。
 */
export async function deleteModelProvider(
  cwd: string,
  providerIdRaw: string,
  options: ModelConfigServiceOptions = {}
): Promise<ModelsConfigSnapshot> {
  const id = validateProviderId(providerIdRaw);
  const paths = resolvePaths(cwd, options);

  const modelsDoc = readUserModelsDoc(paths.modelsJsonPath, true);
  const authDoc = readJsonObjectSafe(paths.authJsonPath, true) ?? {};
  const documents = new Map<string, unknown>();
  if (id in modelsDoc.providers) {
    delete modelsDoc.providers[id];
    documents.set(paths.modelsJsonPath, modelsDoc);
  }

  if (id in authDoc) {
    delete authDoc[id];
    documents.set(paths.authJsonPath, authDoc);
  }

  const magpiePath = resolveEquaxisMagpieConfigPath(paths.homeDir, paths.env);
  if (magpiePath && fs.existsSync(magpiePath)) {
    const magpieRaw = readJsonObjectSafe(magpiePath, id === "magpie");
    const magpieProviderId =
      typeof magpieRaw?.defaultProvider === "string" && magpieRaw.defaultProvider.trim()
        ? magpieRaw.defaultProvider.trim()
        : "magpie";
    if (magpieRaw && id === magpieProviderId) {
      documents.set(magpiePath, {});
    }
  }

  saveModelDocuments(documents, true);
  return await getModelsConfigSnapshot(cwd, options);
}

/** Validate the whole project preset before changing either configuration file. */
export async function applyModelPreset(
  cwd: string, assignments: ModelAssignment[], options: ModelConfigServiceOptions = {}
): Promise<ModelsConfigSnapshot> {
  const expected = new Set(["main", "dream", "planner", "advisor", "worker"]);
  if (!cwd.trim() || !Array.isArray(assignments) || assignments.length !== expected.size) {
    throw new Error("A project preset requires five slots");
  }
  const paths = resolvePaths(cwd, options);
  const [before, slots, config] = await Promise.all([
    getModelsConfigSnapshot(cwd, options),
    importRepoModule<ModelSlotsModule>("src/model-slots.mjs", paths.repoRoot),
    importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", paths.repoRoot)
  ]);
  const layers = config.loadEquaxisConfigLayers(cwd, { globalConfigPath: paths.globalEquaxisConfigPath });
  const staged = new Map<string, Record<string, unknown>>();
  for (const { slotId, provider, model } of assignments) {
    if (!expected.delete(slotId) ||
        !before.availableModels.some(m => m.provider === provider && m.id === model)) {
      throw new Error("Invalid or unavailable preset selection: " + slotId);
    }
    slots.applyModelSlot({
      slotId, provider, model, cwd, layers, scope: "project", homeDir: paths.homeDir, env: paths.env,
      write(file, layer) {
        staged.set(file, layer);
        if (slotId !== "main") layers.project = layer;
      }
    });
  }
  saveModelDocuments(staged);
  const after = await getModelsConfigSnapshot(cwd, options);
  if (assignments.some(a => !after.slots.some(s =>
    s.slot === a.slotId && s.provider === a.provider && s.model === a.model))) {
    throw new Error("Saved models differ from the effective project settings. Refresh your settings.");
  }
  return after;
}

/**
 * 更新 `main` / `dream` / `advisor` 模型槽位：
 * `main` 默认写入用户级 `~/.pi/agent/settings.json`（仅在显式 `scope: "project"` 时写入项目 `.pi/settings.json`），
 * `dream` / `advisor` 写入项目 `.pi/equaxis.json`。
 */
export async function updateModelSlot(
  cwd: string,
  params: ModelSlotUpdateInput,
  options: ModelConfigServiceOptions = {}
): Promise<ModelsConfigSnapshot> {
  const paths = resolvePaths(cwd, options);
  const resolvedCwd = path.resolve(cwd);
  const scope = params.scope === "project" ? "project" : "user";
  const [slotsMod, equaxisConfigMod] = await Promise.all([
    importRepoModule<ModelSlotsModule>("src/model-slots.mjs", paths.repoRoot),
    importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", paths.repoRoot)
  ]);

  const layers = equaxisConfigMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: paths.globalEquaxisConfigPath
  });

  slotsMod.applyModelSlot({
    slotId: params.slotId,
    reviewRule: params.reviewRule,
    provider: params.provider?.trim(),
    model: params.model?.trim(),
    clear: Boolean(params.clear),
    cwd: resolvedCwd,
    layers,
    homeDir: paths.homeDir,
    env: paths.env,
    scope
  });

  return await getModelsConfigSnapshot(resolvedCwd, options);
}

/**
 * 对服务商端点发起轻量 `/models` 连通性探测，返回耗时、状态与发现的模型列表（绝不回传 Key）。
 */
export async function testModelProviderConnection(
  input: ModelConnectionTestInput,
  options: ModelConfigServiceOptions = {}
): Promise<ModelConnectionTestResult> {
  const paths = resolvePaths(undefined, options);
  const providerId = input.providerId ? validateProviderId(input.providerId) : "";
  const builtinMeta = providerId ? BUILTIN_PROVIDER_MAP.get(providerId) : undefined;
  const modelsDoc = readUserModelsDoc(paths.modelsJsonPath);
  const authDoc = readAuthDoc(paths.authJsonPath);
  const magpieConfig = readEquaxisMagpieConfig(paths.homeDir, paths.env);
  const magpieEntry =
    magpieConfig && providerId === magpieConfig.providerId
      ? {
          baseUrl: magpieConfig.baseUrl,
          apiKey: magpieConfig.apiKey,
          api: magpieConfig.api
        }
      : undefined;
  const existingEntry = providerId ? modelsDoc.providers[providerId] : undefined;

  const api =
    (typeof input.api === "string" && input.api.trim()) ||
    magpieEntry?.api ||
    (existingEntry && typeof existingEntry.api === "string" && existingEntry.api.trim()) ||
    builtinMeta?.api ||
    "openai-completions";

  const catalogBaseUrl = (existingEntry && typeof existingEntry.baseUrl === "string" && existingEntry.baseUrl.trim()) ||
    builtinMeta?.defaultBaseUrl || "";
  const savedBaseUrlRaw = magpieEntry?.baseUrl || catalogBaseUrl;
  const candidateBaseUrl = (typeof input.baseUrl === "string" && input.baseUrl.trim()) || savedBaseUrlRaw;

  const cleanBaseUrl = sanitizeBaseUrl(candidateBaseUrl);
  if (!cleanBaseUrl) {
    throw new Error("Base URL is required before testing connection");
  }
  assertSafeProbeBaseUrl(cleanBaseUrl);

  const isSameSavedOrigin = sameProviderOrigin(savedBaseUrlRaw, cleanBaseUrl);
  const catalogMatches = sameProviderOrigin(catalogBaseUrl, cleanBaseUrl);

  const endpoint = buildProbeEndpoint(cleanBaseUrl, api);
  const storedCred = providerId
    ? resolveProviderCredential(providerId, authDoc, existingEntry, paths.env, paths.safeStorageImpl)
    : { rawKey: null };
  const magpiePlainKey =
    magpieEntry?.apiKey && !/^\$\{[^}]+\}$/.test(magpieEntry.apiKey.trim())
      ? magpieEntry.apiKey.trim()
      : null;
  const savedStoredKey = magpiePlainKey || (catalogMatches || !catalogBaseUrl || !magpieEntry ? storedCred.rawKey : null);
  const inputExplicitKey = typeof input.apiKey === "string" && input.apiKey.trim() ? input.apiKey.trim() : "";

  // Even when a credential is a vault reference, a probe to a different
  // origin must not silently fall back to an unauthenticated request.
  if (!inputExplicitKey && (storedCred.rawKey || magpieEntry?.apiKey) && !isSameSavedOrigin) {
    throw new Error(
      "Refusing to reuse stored API key across different Base URL origin; enter the API key explicitly or save the new Base URL first"
    );
  }

  const rawKey = inputExplicitKey || (isSameSavedOrigin ? savedStoredKey : null) || null;

  const customHeaders = selectRequestHeaders(readHeadersSafe(existingEntry),
    input.headers === undefined ? undefined : sanitizeHeaders(input.headers), catalogMatches);

  const reqHeaders: Record<string, string> = {
    Accept: "application/json",
    ...customHeaders
  };

  if (rawKey) {
    if (api === "anthropic-messages") {
      reqHeaders["x-api-key"] = rawKey;
      if (!reqHeaders["anthropic-version"]) {
        reqHeaders["anthropic-version"] = "2023-06-01";
      }
    } else if (api === "google-generative-ai") {
      reqHeaders["x-goog-api-key"] = rawKey;
    } else {
      reqHeaders.Authorization = `Bearer ${rawKey}`;
    }
  } else if (api === "anthropic-messages" && !reqHeaders["anthropic-version"]) {
    reqHeaders["anthropic-version"] = "2023-06-01";
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TEST_REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const res = await paths.fetchImpl(endpoint, {
      method: "GET",
      headers: reqHeaders,
      redirect: "manual",
      signal: controller.signal
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        latencyMs,
        statusCode: res.status,
        endpoint,
        message: "HTTP redirect blocked during connection test for API key safety",
        discoveredModels: []
      };
    }
    const bodyText = await res.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const apiErrMsg =
        parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        parsed.error &&
        typeof parsed.error === "object" &&
        typeof (parsed.error as Record<string, unknown>).message === "string"
          ? String((parsed.error as Record<string, unknown>).message)
          : bodyText.slice(0, 180);
      return {
        ok: false,
        latencyMs,
        statusCode: res.status,
        endpoint,
        message: redactProbeMessage(
          `HTTP ${res.status}${apiErrMsg ? `: ${apiErrMsg}` : ""}`,
          rawKey, customHeaders
        ),
        discoveredModels: []
      };
    }

    const discoveredModels = extractDiscoveredModels(parsed);
    return {
      ok: true,
      latencyMs,
      statusCode: res.status,
      endpoint,
      message:
        discoveredModels.length > 0
          ? `Connected (${discoveredModels.length} models discovered)`
          : "Connected successfully",
      discoveredModels
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const rawMsg =
      err instanceof Error
        ? err.name === "AbortError"
          ? `Request timed out after ${TEST_REQUEST_TIMEOUT_MS / 1000}s`
          : err.message
        : String(err);
    return {
      ok: false,
      latencyMs,
      endpoint,
      message: redactProbeMessage(rawMsg, rawKey, customHeaders),
      discoveredModels: []
    };
  } finally {
    clearTimeout(timeout);
  }
}
