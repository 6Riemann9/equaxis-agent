import React from "react";
import { ShieldAlert } from "lucide-react";
import { EqSandboxIcon } from "./EquaxisIcons";
import type { SandboxCapabilityProfile } from "@shared/protocol";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

function resolveSandboxLabelKey(backend: SandboxCapabilityProfile["backend"]) {
  switch (backend) {
    case "windows-appcontainer":
      return "chatTools.sandboxAppContainer" as const;
    case "windows-restricted-token":
      return "chatTools.sandboxRestricted" as const;
    case "bwrap":
      return "chatTools.sandboxBwrap" as const;
    case "seatbelt":
      return "chatTools.sandboxSeatbelt" as const;
    case "container":
      return "chatTools.sandboxContainer" as const;
    default:
      return "chatTools.sandboxHost" as const;
  }
}

/**
 * 顶栏紧凑沙箱隔离状态徽章：
 * 基于主进程真实 OS 沙箱探测概况（AppContainer / bwrap / Seatbelt / Container / Host）可视化隔离信任级别，
 * 点击直达「权限与安全」设置页。
 */
export const SandboxTrustBadge: React.FC = () => {
  const profile = useDesktopStore((s) => s.bootstrap?.sandboxProfile);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const locale = useDesktopStore((s) => s.locale);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const t = useT(locale);

  if (!profile) return null;

  const isZen = permissionMode === "zen";
  const label = isZen ? t("prefs.privacy.zenBadge") : t(resolveSandboxLabelKey(profile.backend));
  const title = [
    isZen ? label : t("chatTools.sandboxBadgeTitle", { engine: profile.detail || label }),
    profile.backend.startsWith("windows-") ? t("prefs.privacy.checkProjectLink") : ""
  ].filter(Boolean).join(" ");

  const toneCls = isZen
    ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]/70 text-[var(--status-danger)]"
    : profile.kernelIsolated
      ? "border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)]/60 text-[var(--status-ok)]"
      : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 text-[var(--text-muted)]";

  return (
    <button
      type="button"
      data-testid="sandbox-trust-badge"
      onClick={() => openSettingsAt("privacy")}
      aria-label={title}
      title={title}
      className={`hidden sm:inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] ${toneCls}`}
    >
      {isZen ? (
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <EqSandboxIcon size={14} weight={profile.kernelIsolated ? "semibold" : "medium"} className="h-3.5 w-3.5 shrink-0" />
      )}
      <span>{label}</span>
    </button>
  );
};
