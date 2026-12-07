/**
 * M18-5 渲染层离线与低带宽网络配置策略与本地模型识别模块。
 * 所有核心判别逻辑与主进程共享 `@shared/network-profile`，保证前后端行为 100% 一致。
 */

import type { ModelDescriptor, NetworkProfile } from "@shared/protocol";
import {
  VALID_NETWORK_PROFILES,
  filterModelsForNetworkProfile,
  isLocalModelProvider,
  isLoopbackHostname,
  isLoopbackUrl,
  isRemoteMcpTarget,
  normalizeNetworkProfile,
  resolveNetworkProfilePolicy,
  scalePollIntervalMs,
  type ModelProviderLike,
  type NetworkProfilePolicy
} from "../../shared/network-profile";

export {
  VALID_NETWORK_PROFILES,
  filterModelsForNetworkProfile,
  isLocalModelProvider,
  isLoopbackHostname,
  isLoopbackUrl,
  isRemoteMcpTarget,
  normalizeNetworkProfile,
  resolveNetworkProfilePolicy,
  scalePollIntervalMs
};
export type { ModelProviderLike, NetworkProfile, NetworkProfilePolicy };

export interface NetworkProfileDescriptor {
  value: NetworkProfile;
  labelKey: "m18.net.online" | "m18.net.lowBandwidth" | "m18.net.offline";
  descKey: "m18.net.onlineDesc" | "m18.net.lowBandwidthDesc" | "m18.net.offlineDesc";
}

export const NETWORK_PROFILE_OPTIONS: readonly NetworkProfileDescriptor[] = [
  {
    value: "online",
    labelKey: "m18.net.online",
    descKey: "m18.net.onlineDesc"
  },
  {
    value: "low-bandwidth",
    labelKey: "m18.net.lowBandwidth",
    descKey: "m18.net.lowBandwidthDesc"
  },
  {
    value: "offline",
    labelKey: "m18.net.offline",
    descKey: "m18.net.offlineDesc"
  }
] as const;

/** 判断模型列表中是否存在任意可在离线模式下使用的本地模型。 */
export function hasLocalModelsAvailable(
  models: readonly ModelDescriptor[],
  providerBaseUrls?: Readonly<Record<string, string>>
): boolean {
  return filterModelsForNetworkProfile(models, "offline", { providerBaseUrls }).length > 0;
}

/**
 * 统计总模型数与本地可用模型数，供网络配置页与 Composer 提示展示。
 */
export function summarizeModelsForProfile(
  models: readonly ModelDescriptor[],
  profile: NetworkProfile | string | undefined,
  providerBaseUrls?: Readonly<Record<string, string>>
): {
  profile: NetworkProfile;
  policy: NetworkProfilePolicy;
  totalCount: number;
  visibleModels: ModelDescriptor[];
  localCount: number;
} {
  const normalized = normalizeNetworkProfile(profile);
  const policy = resolveNetworkProfilePolicy(normalized);
  const visibleModels = filterModelsForNetworkProfile(models, normalized, { providerBaseUrls });
  const localCount =
    normalized === "offline"
      ? visibleModels.length
      : filterModelsForNetworkProfile(models, "offline", { providerBaseUrls }).length;
  return {
    profile: normalized,
    policy,
    totalCount: models.length,
    visibleModels,
    localCount
  };
}
