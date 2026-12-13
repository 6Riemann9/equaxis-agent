/**
 * M18-5 离线与低带宽网络配置策略核心（主进程与渲染层共享单一事实源，零 DOM/Node 依赖）。
 */

export type NetworkProfile = "online" | "low-bandwidth" | "offline";

export const VALID_NETWORK_PROFILES: readonly NetworkProfile[] = [
  "online",
  "low-bandwidth",
  "offline"
] as const;

export interface NetworkProfilePolicy {
  profile: NetworkProfile;
  allowAutoUpdateCheck: boolean;
  allowRemoteMcpProbe: boolean;
  allowCloudModels: boolean;
  localModelsOnly: boolean;
  pollIntervalMultiplier: number;
  recommendedPollIntervalMs: number;
  remoteProbeTimeoutMs: number;
}

export interface ModelProviderLike {
  provider?: string;
  isRelay?: boolean;
  id?: string;
  name?: string;
  baseUrl?: string;
  url?: string;
  endpoint?: string;
  api?: string;
}

const LOCAL_PROVIDER_IDS = new Set([
  "ollama",
  "lmstudio",
  "lm-studio",
  "lm_studio",
  "vllm",
  "llamacpp",
  "llama-cpp",
  "llama.cpp",
  "llamafile",
  "local",
  "localai",
  "local-ai",
  "jan",
  "koboldcpp",
  "tabbyapi",
  "mlx",
  "mlx-lm"
]);

const LOCAL_PROVIDER_PREFIXES = [
  "ollama",
  "lmstudio",
  "lm-studio",
  "lm_studio",
  "vllm",
  "llamacpp",
  "llama-cpp",
  "localai",
  "local-"
];

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** 规范化网络配置枚举值，未知值回落至 `"online"`。 */
export function normalizeNetworkProfile(raw: unknown): NetworkProfile {
  if (typeof raw !== "string") return "online";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "offline" || normalized === "low-bandwidth" || normalized === "online") {
    return normalized;
  }
  return "online";
}

/** 严格校验给定主机名是否为本机回环地址（`localhost` / `127.0.0.0/8` / `::1`）。 */
export function isLoopbackHostname(rawHost: string): boolean {
  const trimmed = String(rawHost ?? "").trim().toLowerCase().replace(/\.$/, "");
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!unbracketed) return false;
  if (unbracketed === "localhost" || unbracketed.endsWith(".localhost")) return true;
  if (unbracketed === "::1" || unbracketed === "0:0:0:0:0:0:0:1") return true;
  return IPV4_LOOPBACK_RE.test(unbracketed);
}

/** 判断 URL 或 host[:port] 文本是否指向本机回环端点。 */
export function isLoopbackUrl(rawTarget: string | null | undefined): boolean {
  const trimmed = String(rawTarget ?? "").trim();
  if (!trimmed) return false;
  if (isLoopbackHostname(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    // 尝试补全协议头解析 host:port 形态（如 127.0.0.1:11434 或 [::1]:8000）
    try {
      const parsedWithScheme = new URL(`http://${trimmed}`);
      return isLoopbackHostname(parsedWithScheme.hostname);
    } catch {
      return false;
    }
  }
}

/**
 * 判断模型或服务商是否属于本地兼容服务商（Ollama / LM Studio / vLLM / 127.0.0.1 / localhost / ::1）。
 * 若显式给出了非回环 `baseUrl`，则强制判定为远程云端服务商（fail-closed）。
 */
export function isLocalModelProvider(
  providerOrModel: string | ModelProviderLike | null | undefined,
  explicitBaseUrl?: string
): boolean {
  if (!providerOrModel) return false;
  const obj: ModelProviderLike | null =
    typeof providerOrModel === "string" ? null : providerOrModel;

  // A loopback relay may forward prompts to the cloud. Only discovery may contact it offline.
  const providerId = typeof providerOrModel === "string" ? providerOrModel : obj?.provider ?? obj?.id;
  if (obj?.isRelay || providerId?.trim().toLowerCase() === "magpie") return false;
  const baseUrl = String(
    explicitBaseUrl ?? obj?.baseUrl ?? obj?.url ?? obj?.endpoint ?? ""
  ).trim();
  if (baseUrl) {
    return isLoopbackUrl(baseUrl);
  }

  const rawProvider = String(
    typeof providerOrModel === "string" ? providerOrModel : obj?.provider ?? obj?.id ?? ""
  ).trim();
  if (!rawProvider) return false;
  if (isLoopbackUrl(rawProvider)) return true;

  const lower = rawProvider.toLowerCase();
  if (LOCAL_PROVIDER_IDS.has(lower)) return true;
  if (LOCAL_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }

  const displayName = String(obj?.name ?? "").trim();
  if (displayName && isLoopbackUrl(displayName)) return true;
  if (/\b(?:ollama|lm\s*studio|vllm|llama\.?cpp|127\.0\.0\.1|localhost|::1)\b/i.test(displayName)) {
    return true;
  }
  return false;
}

/** 根据网络配置文件过滤可见模型列表（`offline` 下仅保留本地服务商模型）。 */
export function filterModelsForNetworkProfile<T extends ModelProviderLike>(
  models: readonly T[],
  profile: NetworkProfile | string | undefined,
  options?: { providerBaseUrls?: Readonly<Record<string, string>> }
): T[] {
  const resolved = normalizeNetworkProfile(profile);
  if (resolved !== "offline") {
    return [...models];
  }
  const baseUrlMap = options?.providerBaseUrls;
  return models.filter((item) => {
    const providerKey = String(item.provider ?? item.id ?? "").trim();
    const mappedBaseUrl = providerKey && baseUrlMap ? baseUrlMap[providerKey] : undefined;
    return isLocalModelProvider(item, item.baseUrl ?? mappedBaseUrl);
  });
}

/** 解析各档位网络配置对应的策略（离线模式禁用更新与远程 MCP 探活、放大轮询间隔并零超时短路）。 */
export function resolveNetworkProfilePolicy(
  profile: NetworkProfile | string | undefined
): NetworkProfilePolicy {
  const resolved = normalizeNetworkProfile(profile);
  if (resolved === "offline") {
    return {
      profile: "offline",
      allowAutoUpdateCheck: false,
      allowRemoteMcpProbe: false,
      allowCloudModels: false,
      localModelsOnly: true,
      pollIntervalMultiplier: 10,
      recommendedPollIntervalMs: 30_000,
      remoteProbeTimeoutMs: 0
    };
  }
  if (resolved === "low-bandwidth") {
    return {
      profile: "low-bandwidth",
      allowAutoUpdateCheck: true,
      allowRemoteMcpProbe: true,
      allowCloudModels: true,
      localModelsOnly: false,
      pollIntervalMultiplier: 4,
      recommendedPollIntervalMs: 12_000,
      remoteProbeTimeoutMs: 10_000
    };
  }
  return {
    profile: "online",
    allowAutoUpdateCheck: true,
    allowRemoteMcpProbe: true,
    allowCloudModels: true,
    localModelsOnly: false,
    pollIntervalMultiplier: 1,
    recommendedPollIntervalMs: 3_000,
    remoteProbeTimeoutMs: 5_000
  };
}

/** 按当前网络配置缩放基础轮询间隔。 */
export function scalePollIntervalMs(
  baseIntervalMs: number,
  profile: NetworkProfile | string | undefined
): number {
  const safeBase = Number.isFinite(baseIntervalMs) && baseIntervalMs > 0 ? baseIntervalMs : 3_000;
  const policy = resolveNetworkProfilePolicy(profile);
  return Math.max(200, Math.round(safeBase * policy.pollIntervalMultiplier));
}

/** 判断 MCP 服务配置是否属于需要外部网络的远程端点（stdio 与回环 HTTP 属于本地）。 */
export function isRemoteMcpTarget(target: { transport?: string; url?: string } | null | undefined): boolean {
  if (!target) return false;
  if (target.transport !== "http") return false;
  const url = String(target.url ?? "").trim();
  if (!url) return false;
  return !isLoopbackUrl(url);
}
