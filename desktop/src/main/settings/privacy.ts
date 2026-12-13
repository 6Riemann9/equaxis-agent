import { readDefaultMainModel } from "../project-model-guard.js";
import path from "node:path";
import type { PrivacyOverviewData } from "../../shared/protocol.js";
import { publicEndpointOrigin, publicModelUrl } from "../../shared/privacy-endpoint.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { importRepoModule } from "../paths.js";
import { isLoopbackHostname } from "../voice-stt-service.js";
import { readModelEndpoints } from "../model-endpoints.js";
import { resolveEquaxisUserHomeDir } from "./shared.js";

const DEFAULT_PROVIDER_ENDPOINTS: Record<string, string> = {
  deepseek: "https://api.deepseek.com",
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com",
  gemini: "https://generativelanguage.googleapis.com",
  openrouter: "https://openrouter.ai/api",
  groq: "https://api.groq.com/openai",
  xai: "https://api.x.ai",
  mistral: "https://api.mistral.ai",
  ollama: "http://127.0.0.1:11434"
};

const PROVIDER_ENDPOINT_ENV_MAP: Record<string, string[]> = {
  deepseek: ["DEEPSEEK_BASE_URL", "DEEPSEEK_API_BASE"],
  openai: ["OPENAI_BASE_URL", "OPENAI_API_BASE"],
  anthropic: ["ANTHROPIC_BASE_URL"],
  google: ["GEMINI_API_BASE", "GOOGLE_GEMINI_BASE_URL"],
  gemini: ["GEMINI_API_BASE"],
  ollama: ["OLLAMA_HOST"]
};

function sanitizeEndpointUrl(rawUrl: string): { host: string; url: string; isLocal: boolean } {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { host: "", url: "", isLocal: false };
  }
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) return { host: "", url: "", isLocal: false };
    return {
      host: parsed.host,
      url: publicModelUrl(trimmed),
      isLocal: isLoopbackHostname(parsed.hostname)
    };
  } catch {
    return { host: "", url: "", isLocal: false };
  }
}

/** 汇总当前默认模型端点（已脱敏）、遥测开关与沙箱隔离概览。 */
export async function getPrivacyOverview(
  cwd: string,
  services: EquaxisServices,
  options: {
    repoRoot?: string; globalConfigPath?: string; env?: NodeJS.ProcessEnv; homeDir?: string;
    activeModel?: { provider: string; id: string };
  } = {}
): Promise<PrivacyOverviewData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();
  const env = options.env ?? process.env;

  const home = resolveEquaxisUserHomeDir(options.homeDir, env);
  const [configMod, snapshot] = await Promise.all([
    importRepoModule<{
      loadEquaxisConfigLayers: (
        targetCwd: string,
        opts?: { globalConfigPath?: string }
      ) => {
        effective: Record<string, any>;
        project?: Record<string, any>;
        global?: Record<string, any>;
        globalPath: string;
        projectPath: string;
      };
    }>("src/equaxis-config.mjs", repoRoot),
    services.harnessSnapshot(resolvedCwd)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath ?? path.join(home, ".equaxis", "config.json")
  });
  const config = layers.effective ?? {};
  const selection = options.activeModel ?? readDefaultMainModel(resolvedCwd, home, env);
  const defaultProvider = String(selection?.provider || layers.project?.providers?.default ||
    layers.global?.providers?.default || "").trim();
  const providerEntry =
    config?.providers?.[defaultProvider] && typeof config.providers[defaultProvider] === "object"
      ? (config.providers[defaultProvider] as Record<string, unknown>)
      : {};

  // 绝不读取 providerEntry.apiKey，仅读取端点 URL 并剥离任何凭据
  const configBaseUrl =
    typeof providerEntry.baseUrl === "string"
      ? providerEntry.baseUrl
      : typeof providerEntry.url === "string"
        ? providerEntry.url
        : typeof providerEntry.endpoint === "string"
          ? providerEntry.endpoint
          : "";

  let envBaseUrl = "";
  for (const envName of PROVIDER_ENDPOINT_ENV_MAP[defaultProvider.toLowerCase()] ?? []) {
    const val = env[envName]?.trim();
    if (val) {
      envBaseUrl = val;
      break;
    }
  }

  const { baseUrl, isRelay, endpointConflict } = readModelEndpoints(home, env).resolve(defaultProvider, selection?.id);
  const rawEndpoint = baseUrl || configBaseUrl || envBaseUrl ||
    DEFAULT_PROVIDER_ENDPOINTS[defaultProvider.toLowerCase()] || "";
  const sanitized = sanitizeEndpointUrl(rawEndpoint);
  const isLocalRelay = sanitized.isLocal && isRelay;
  const otlpOrigin = publicEndpointOrigin(snapshot?.observability?.otlpEndpoint);

  return {
    defaultProvider,
    modelId: selection?.id,
    endpointHost: sanitized.host,
    endpointUrl: sanitized.url,
    isLocalEndpoint: sanitized.isLocal && !isLocalRelay,
    isLocalRelay,
    ...(endpointConflict ? { endpointConflict: true } : {}),
    telemetryFile: String(snapshot?.observability?.telemetryFile ?? ""),
    otlpEnabled: Boolean(snapshot?.observability?.otlpEnabled),
    ...(otlpOrigin ? { otlpEndpoint: otlpOrigin } : {}),
    sandboxed: services.isSandboxed(),
    globalConfigPath: layers.globalPath,
    projectConfigPath: layers.projectPath
  };
}
