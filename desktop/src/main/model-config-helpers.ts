/**
 * 模型配置服务的纯辅助函数与内置目录加载模块（零循环依赖）。
 * 提供内置厂商/模型 catalog 合并检索、Base URL/Header 安全清洗与响应解析能力。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeModelInputModalities,
  type ModelApiProtocol,
  type ModelEntryConfig,
  type ModelInputModality
} from "../shared/protocol.js";
import { resolveRepoRoot } from "./paths.js";

export const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_CUSTOM_HEADERS = 16;
export const MAX_PROVIDER_MODELS = 128;

export interface BuiltinProviderMeta {
  id: string;
  name: string;
  api: ModelApiProtocol;
  defaultBaseUrl: string;
  envVarName?: string;
}

export const BUILTIN_PROVIDERS: readonly BuiltinProviderMeta[] = [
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

export const BUILTIN_PROVIDER_MAP = new Map<string, BuiltinProviderMeta>(
  BUILTIN_PROVIDERS.map((p) => [p.id, p])
);

export type CatalogModelEntry = {
  name?: string | null;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: ModelInputModality[];
  api?: string;
  contextWindow?: number;
};

const AGGREGATOR_BUILTIN_PROVIDERS = new Set([
  "openrouter",
  "vercel-ai-gateway",
  "cloudflare-ai-gateway",
  "opencode",
  "opencode-go",
  "azure",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn"
]);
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

/** 扫描并缓存 `@earendil-works/pi-ai` 内置服务商模型目录 */
export function loadPiaiBuiltinCatalog(repoRoot?: string): Map<string, Map<string, CatalogModelEntry>> {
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
        const input = normalizeModelInputModalities(entry.input);
        const cw = typeof entry.contextWindow === "number" && entry.contextWindow > 0 ? Math.round(entry.contextWindow) : undefined;
        models.set(id, {
          name: typeof entry.name === "string" ? entry.name : null,
          ...(typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {}),
          ...(tlm ? { thinkingLevelMap: tlm } : {}),
          ...(input ? { input } : {}),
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

/** 合并基础内置目录与用户扩展目录，保留更完整的模型能力元数据 */
export function mergeBuiltinCatalogs(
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
        input: info.input ?? prev?.input,
        api: info.api ?? prev?.api, contextWindow: info.contextWindow ?? prev?.contextWindow
      });
    }
    merged.set(prov, target);
  }
  return merged;
}

/** 按服务商与前缀回退查找匹配的内置模型目录项 */
export function findBuiltinCatalogEntry(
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

/** 校验服务商 ID 格式合法性 */
export function validateProviderId(rawId: unknown): string {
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

/** 阻断内嵌凭据、链路本地及云元数据探测地址 */
export function assertSafeProbeBaseUrl(cleanUrl: string): void {
  const parsed = new URL(cleanUrl);
  if (parsed.username || parsed.password) {
    throw new Error("Base URL cannot embed credentials");
  }
  if (isLinkLocalOrMetadataHost(parsed.hostname)) {
    throw new Error(`Blocked unsafe link-local or cloud metadata Base URL host: ${parsed.hostname}`);
  }
}

/** 校验并规范化服务商 HTTP/HTTPS Base URL */
export function sanitizeBaseUrl(rawUrl: unknown): string {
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

/** 校验并清洗自定义请求头，防 CR/LF 注入并限制数量 */
export function sanitizeHeaders(rawHeaders: unknown): Record<string, string> {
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

/** 从原始服务商配置条目解析规范化模型定义列表 */
export function parseModelEntriesFromRaw(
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

/** 清洗并合并写入盘面的模型配置条目，去重并保留已有扩展字段 */
export function sanitizeModelEntriesForWrite(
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

/** 安全读取服务商自定义请求头字符串映射 */
export function readHeadersSafe(entry: Record<string, unknown> | undefined): Record<string, string> {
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

/** 根据服务商协议拼接连通性探测 `/models` 端点 URL */
export function buildProbeEndpoint(baseUrl: string, api: string): string {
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

/** 从服务商 `/models` 探测响应中提取去重后的模型 ID 列表（最多 50 个） */
export function extractDiscoveredModels(payload: unknown): string[] {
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

/** 提取有效思考级别映射表 */
export function extractThinkingLevelMap(raw: unknown): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter(([, v]) => v === null || typeof v === "string");
  return entries.length > 0 ? (Object.fromEntries(entries) as Record<string, string | null>) : undefined;
}
