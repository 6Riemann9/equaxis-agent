import React from "react";
import { Gauge, Wifi, WifiOff } from "lucide-react";
import type { NetworkProfile } from "@shared/protocol";
import { useT, type Locale } from "../lib/i18n";
import { normalizeNetworkProfile } from "../lib/network-profile";
import { useDesktopStore } from "../store/useDesktopStore";

export interface NetworkProfileBadgeViewProps {
  profile: NetworkProfile;
  locale: Locale;
  showWhenOnline?: boolean;
  onClick?: () => void;
}

/** 顶栏紧凑型网络工作模式徽章（纯渲染视图，默认仅在低带宽与离线态展示）。 */
export const NetworkProfileBadgeView: React.FC<NetworkProfileBadgeViewProps> = ({
  profile,
  locale,
  showWhenOnline = false,
  onClick
}) => {
  const t = useT(locale);
  const resolved = normalizeNetworkProfile(profile);
  if (resolved === "online" && !showWhenOnline) return null;

  const isOffline = resolved === "offline";
  const label = isOffline
    ? t("m18.net.badge.offline")
    : resolved === "low-bandwidth"
      ? t("m18.net.badge.lowBandwidth")
      : t("m18.net.badge.online");
  const tooltip = isOffline
    ? t("m18.net.badge.tooltipOffline")
    : resolved === "low-bandwidth"
      ? t("m18.net.badge.tooltipLowBandwidth")
      : t("m18.net.badge.tooltipOnline");
  const toneClass = isOffline
    ? "border-[var(--status-danger)]/45 bg-[var(--status-danger)]/10 text-[var(--status-danger)]"
    : resolved === "low-bandwidth"
      ? "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]";
  const Icon = isOffline ? WifiOff : resolved === "low-bandwidth" ? Gauge : Wifi;

  return (
    <button
      type="button"
      data-testid="network-profile-badge"
      data-network-profile={resolved}
      title={tooltip}
      aria-label={tooltip}
      onClick={onClick}
      className={`flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition-colors hover:opacity-90 ${toneClass}`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span>{label}</span>
    </button>
  );
};

export const NetworkProfileBadge: React.FC<{ showWhenOnline?: boolean }> = ({ showWhenOnline }) => {
  const profile = useDesktopStore((s) => s.settings?.system?.networkProfile ?? "online");
  const locale = useDesktopStore((s) => s.locale);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  return (
    <NetworkProfileBadgeView
      profile={profile}
      locale={locale}
      showWhenOnline={showWhenOnline}
      onClick={() => openSettingsAt("system")}
    />
  );
};
