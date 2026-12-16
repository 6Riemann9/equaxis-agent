/**
 * M18-5 渲染层离线与低带宽网络配置策略与本地模型识别模块。
 * 所有核心判别逻辑与主进程共享 `@shared/network-profile`，保证前后端行为 100% 一致。
 */

import type { NetworkProfile } from "@shared/protocol";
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
