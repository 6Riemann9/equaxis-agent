import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const credentialScript = fileURLToPath(
  new URL("../../scripts/read-provider-key.mjs", import.meta.url)
);

function resolveUserHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const equaxisHome =
    (typeof env.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  if (equaxisHome) {
    return path.resolve(equaxisHome);
  }
  const home = typeof env.HOME === "string" ? env.HOME.trim() : "";
  const userProfile = typeof env.USERPROFILE === "string" ? env.USERPROFILE.trim() : "";
  if (process.platform === "win32") {
    if (home && !home.startsWith("/")) return path.resolve(home);
    if (userProfile) return path.resolve(userProfile);
    return os.homedir();
  }
  if (home) return path.resolve(home);
  if (userProfile) return path.resolve(userProfile);
  return os.homedir();
}

function sameFsPath(a: string, b: string): boolean {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom =
    (typeof env.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "");
  if (custom) {
    const expanded =
      custom === "~"
        ? resolveUserHomeDir(env)
        : custom.startsWith("~/") || custom.startsWith("~\\")
          ? path.join(resolveUserHomeDir(env), custom.slice(2))
          : custom;
    return path.resolve(expanded);
  }
  return path.join(resolveUserHomeDir(env), ".equaxis", "agent");
}

function isLoopbackBaseUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return LOOPBACK_HOSTS.has(host);
  } catch {
    // catch-ok: 非法 baseUrl 字符串不视为本地环回服务商
    return false;
  }
}

function resolveMagpieConfigPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = typeof env.EQUAXIS_MAGPIE_CONFIG === "string" ? env.EQUAXIS_MAGPIE_CONFIG.trim() : "";
  if (override) return path.resolve(override);
  const homeDir = resolveUserHomeDir(env);
  const defaultAgentDir = path.join(homeDir, ".equaxis", "agent");
  const legacyAgentDir = path.join(homeDir, ".pi", "agent");
  const customAgentDir =
    (typeof env.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "");
  if (customAgentDir && !sameFsPath(customAgentDir, defaultAgentDir) && !sameFsPath(customAgentDir, legacyAgentDir)) {
    const resolvedAgent = path.resolve(customAgentDir);
    const parentBase = path.basename(path.dirname(resolvedAgent)).toLowerCase();
    if (
      path.basename(resolvedAgent).toLowerCase() === "agent" &&
      (parentBase === ".pi" || parentBase === ".equaxis")
    ) {
      const siblingMagpie = path.join(path.dirname(path.dirname(resolvedAgent)), ".equaxis", "magpie.json");
      if (fs.existsSync(siblingMagpie)) {
        return siblingMagpie;
      }
    }
    return null;
  }
  return path.join(homeDir, ".equaxis", "magpie.json");
}

function toNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeInputModalities(raw: unknown): ("text" | "image")[] {
  if (!Array.isArray(raw)) return ["text"];
  const modalities = raw.filter((item): item is "text" | "image" => item === "text" || item === "image");
  return modalities.length > 0 ? modalities : ["text"];
}

function normalizeThinkingLevelMap(raw: unknown): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === null || typeof val === "string") {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMagpieModels(rawModels: unknown): ProviderModelConfig[] {
  if (!Array.isArray(rawModels)) return [];
  const models: ProviderModelConfig[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
    const contextWindow = Math.max(1024, Math.round(toNumberOr(rec.contextWindow, 128_000)));
    const rawMaxTokens = Math.max(1, Math.round(toNumberOr(rec.maxTokens, Math.min(16_384, contextWindow))));
    const maxTokens = Math.min(rawMaxTokens, contextWindow);
    const costRec = rec.cost && typeof rec.cost === "object" && !Array.isArray(rec.cost)
      ? (rec.cost as Record<string, unknown>)
      : {};
    const thinkingLevelMap = normalizeThinkingLevelMap(rec.thinkingLevelMap);
    const modelApi = typeof rec.api === "string" && rec.api.trim() ? rec.api.trim() : undefined;
    const modelBaseUrl = typeof rec.baseUrl === "string" && rec.baseUrl.trim() ? rec.baseUrl.trim() : undefined;

    models.push({
      id,
      name,
      reasoning: Boolean(rec.reasoning),
      input: normalizeInputModalities(rec.input),
      contextWindow,
      maxTokens,
      cost: {
        input: toNumberOr(costRec.input, 0),
        output: toNumberOr(costRec.output, 0),
        cacheRead: toNumberOr(costRec.cacheRead, 0),
        cacheWrite: toNumberOr(costRec.cacheWrite, 0)
      },
      ...(modelApi ? { api: modelApi } : {}),
      ...(modelBaseUrl ? { baseUrl: modelBaseUrl } : {}),
      ...(thinkingLevelMap ? { thinkingLevelMap } : {})
    });
  }
  return models;
}

function registerEquaxisMagpieProvider(pi: ExtensionAPI): string | null {
  const configPath = resolveMagpieConfigPath(process.env);
  if (!configPath) return null;

  let parsed: Record<string, unknown>;
  try {
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    parsed = data as Record<string, unknown>;
  } catch {
    // catch-ok: 未配置或损坏的 ~/.equaxis/magpie.json 不阻断扩展初始化与既有服务商加载
    return null;
  }

  const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "";
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  if (!baseUrl || !apiKey) return null;

  const models = normalizeMagpieModels(parsed.models);
  if (models.length === 0) return null;

  const providerId =
    typeof parsed.defaultProvider === "string" && parsed.defaultProvider.trim()
      ? parsed.defaultProvider.trim()
      : "magpie";
  const api = typeof parsed.api === "string" && parsed.api.trim() ? parsed.api.trim() : "openai-completions";

  pi.registerProvider(providerId, {
    name: "Magpie",
    baseUrl,
    apiKey,
    api,
    models
  });
  return providerId;
}

/**
 * 为用户在 `models.json` 中配置的本地环回免鉴权服务商（127.0.0.1 / localhost / ::1）
 * 补充运行期占位 API Key，避免 Pi SDK 因缺少 key 拦截免鉴权本地推理端点。
 */
function registerLocalLoopbackProviderFallbacks(
  pi: ExtensionAPI,
  skipProviderIds: ReadonlySet<string>
): void {
  const modelsPath = path.join(resolvePiAgentDir(process.env), "models.json");
  let parsed: Record<string, unknown>;
  try {
    if (!fs.existsSync(modelsPath)) return;
    const raw = fs.readFileSync(modelsPath, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    parsed = data as Record<string, unknown>;
  } catch {
    // catch-ok: 读取 models.json 失败时不阻断扩展加载与其余服务商初始化
    return;
  }

  const providers =
    parsed.providers && typeof parsed.providers === "object" && !Array.isArray(parsed.providers)
      ? (parsed.providers as Record<string, unknown>)
      : null;
  if (!providers) return;

  for (const [providerId, rawEntry] of Object.entries(providers)) {
    if (!providerId.trim() || skipProviderIds.has(providerId)) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const hasApiKey = typeof entry.apiKey === "string" && Boolean(entry.apiKey.trim());
    const hasOAuth = Boolean(entry.oauth);
    if (hasApiKey || hasOAuth || !isLoopbackBaseUrl(entry.baseUrl)) continue;
    try {
      pi.registerProvider(providerId, { apiKey: "local" });
    } catch {
      // catch-ok: 单个本地环回服务商占位注册失败不影响其余服务商与扩展加载
    }
  }
}

function resolveInpriorApiKey(): string {
  if (!process.versions?.electron) {
    return `!node ${JSON.stringify(credentialScript)}`;
  }
  const fromEnv = process.env.OPENAI_API_KEY?.trim();
  if (fromEnv) return "$OPENAI_API_KEY";
  if (process.platform !== "win32") {
    return `!ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} ${JSON.stringify(credentialScript)}`;
  }
  const installRoot = path.resolve(path.dirname(credentialScript), "..");
  const keyPaths = [
    path.resolve(process.cwd(), ".equaxis", "credentials", "openai.key"),
    path.resolve(installRoot, ".equaxis", "credentials", "openai.key")
  ];
  for (const keyPath of keyPaths) {
    try {
      if (fs.existsSync(keyPath)) {
        const key = fs.readFileSync(keyPath, "utf8").trim();
        if (key) return key;
      }
    } catch {
      // catch-ok: 打包态读取本地 openai.key 失败时回退下一候选或环境变量引用
    }
  }
  return "$OPENAI_API_KEY";
}

export default function inpriorOpenAIProvider(pi: ExtensionAPI): void {
  const registeredIds = new Set<string>(["openai-inprior"]);
  const magpieProviderId = registerEquaxisMagpieProvider(pi);
  if (magpieProviderId) {
    registeredIds.add(magpieProviderId);
  }
  registerLocalLoopbackProviderFallbacks(pi, registeredIds);
  pi.registerProvider("openai-inprior", {
    baseUrl: "https://api.inprior.com",
    apiKey: resolveInpriorApiKey(),
    api: "openai-responses",
    authHeader: true,
    models: [
      {
        id: "gpt-5.5",
        name: "GPT-5.5 via InPrior",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 100_000,
        thinkingLevelMap: {
          "xhigh": "xhigh"
        },
        compat: {
          supportsStore: false,
          supportsReasoningEffort: true
        },
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0
        }
      },
      {
        id: "gpt-5.6-sol",
        name: "GPT-5.6 Sol via InPrior",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 272_000,
        maxTokens: 128_000,
        thinkingLevelMap: {
          "xhigh": "xhigh",
          "max": "max"
        },
        compat: {
          supportsStore: false,
          supportsReasoningEffort: true
        },
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0
        }
      }
    ]
  });
}
