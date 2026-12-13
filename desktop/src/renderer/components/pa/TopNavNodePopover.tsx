import React, { useMemo } from "react";
import { Check, Laptop, RefreshCw, Settings } from "lucide-react";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { countNodeApprovals } from "./pa-approval-count";

interface TopNavNodePopoverProps {
  onClose: () => void;
}

/** 顶栏多机节点切换下拉舰队菜单（懒加载：仅在展开菜单时按需载入） */
export const TopNavNodePopover: React.FC<TopNavNodePopoverProps> = ({ onClose }) => {
  const locale = useDesktopStore((s) => s.locale);
  const paState = useDesktopStore((s) => s.paState);
  const paLoading = useDesktopStore((s) => s.paLoading);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paLiveApprovalsByNode = useDesktopStore((s) => s.paLiveApprovalsByNode);
  const paRecentlyResolvedApprovals = useDesktopStore((s) => s.paRecentlyResolvedApprovals);
  const paSelectNode = useDesktopStore((s) => s.paSelectNode);
  const paRefreshState = useDesktopStore((s) => s.paRefreshState);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const localNodeId = paState?.config.nodeId ?? "";
  const localNodeName = paState?.config.nodeName?.trim() || t("pa.node.localName");
  const fleetNodes = useMemo(() => paState?.fleet.nodes ?? [], [paState?.fleet.nodes]);

  const remoteNodes = useMemo(
    () => fleetNodes.filter((n) => !localNodeId || n.nodeId !== localNodeId),
    [fleetNodes, localNodeId]
  );

  const isLocal = paActiveNodeId === "local";
  const fleetConnected = Boolean(paState?.fleet.connected);
  const fleetConnecting = Boolean(paState?.fleet.connecting || paState?.localStatus.clientConnecting);

  return (
    <div
      role="menu"
      aria-label={t("pa.topNav.menuAria")}
      data-testid="topbar-node-menu"
      className="absolute top-full left-0 z-50 mt-1.5 w-80 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2 text-[12px] shadow-2xl"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-1.5 pb-1.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              fleetConnected
                ? "bg-[var(--status-ok)]"
                : fleetConnecting
                  ? "bg-[var(--status-warn)] animate-pulse"
                  : "bg-[var(--text-muted)]"
            }`}
          />
          <span>
            {fleetConnected
              ? t("pa.node.fleetConnected", { count: fleetNodes.length })
              : fleetConnecting
                ? t("pa.node.fleetConnecting")
                : t("pa.node.fleetDisconnected")}
          </span>
        </span>
        <button
          type="button"
          aria-label={t("pa.topNav.refreshFleetAria")}
          title={t("pa.topNav.refreshFleetAria")}
          disabled={paLoading}
          onClick={() => void paRefreshState()}
          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${paLoading ? "animate-spin" : ""}`} />
        </button>
      </div>

      <div className="px-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
        {t("pa.topNav.sectionLocal")}
      </div>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={isLocal}
        data-testid="node-switch-local"
        onClick={() => {
          onClose();
          void paSelectNode("local");
        }}
        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
          isLocal
            ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate">{localNodeName}</span>
              <span className="rounded bg-[var(--accent-soft)] px-1 py-0.2 text-[10px] font-medium text-[var(--accent-primary)]">
                {t("pa.node.localBadge")}
              </span>
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)]">
              {paState?.localStatus.nodeConnected
                ? t("pa.node.uplinkOnline")
                : t("pa.node.uplinkLocalOnly")}
            </div>
          </div>
        </div>
        {isLocal && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
      </button>

      <div className="my-1.5 border-t border-[var(--border-subtle)]" />

      <div className="px-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
        {t("pa.topNav.sectionRemote")}
      </div>

      {remoteNodes.length === 0 ? (
        <div className="rounded-lg px-2 py-2.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
          {t("pa.topNav.noRemoteNodes")}
        </div>
      ) : (
        <div className="max-h-60 space-y-0.5 overflow-y-auto">
          {remoteNodes.map((node) => {
            const active = paActiveNodeId === node.nodeId;
            const appCount = node.online
              ? countNodeApprovals(
                  node.nodeId,
                  node.pendingApprovals,
                  paLiveApprovalsByNode,
                  paRecentlyResolvedApprovals
                )
              : 0;
            return (
              <button
                key={node.nodeId}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                data-testid={`node-switch-${node.nodeId}`}
                onClick={() => {
                  onClose();
                  void paSelectNode(node.nodeId);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                  active
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                } ${node.online ? "" : "opacity-75"}`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      node.online ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] text-[var(--text-primary)]">
                      {node.name || node.nodeId}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                      <span>{node.online ? t("pa.node.online") : t("pa.node.offline")}</span>
                      {node.platform && <span>· {node.platform}</span>}
                      {node.runningCount > 0 && (
                        <span className="text-[var(--accent-primary)]">
                          · {t("pa.node.runningCount", { count: node.runningCount })}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {appCount > 0 && (
                    <span className="rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--status-warn)]">
                      {appCount}
                    </span>
                  )}
                  {active && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
                </div>
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-1.5 border-t border-[var(--border-subtle)] pt-1.5">
        <button
          type="button"
          data-testid="node-switcher-open-settings"
          onClick={() => {
            onClose();
            openSettingsAt("remote-control");
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
        >
          <Settings className="h-3.5 w-3.5 shrink-0" />
          <span>{t("pa.topNav.openSettings")}</span>
        </button>
      </div>
    </div>
  );
};
