import React, { useMemo } from "react";
import { ArrowLeft, Laptop, Radio, Server, SlidersHorizontal } from "lucide-react";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";

/** 左侧栏顶部模式胶囊下方展示的当前控制节点状态横幅 */
export const SidebarNodeBanner: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const paState = useDesktopStore((s) => s.paState);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paSelectNode = useDesktopStore((s) => s.paSelectNode);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const localNodeId = paState?.config.nodeId ?? "";
  const localNodeName = paState?.config.nodeName?.trim() || t("pa.node.localName");
  const fleetNodes = useMemo(() => paState?.fleet.nodes ?? [], [paState?.fleet.nodes]);
  const remoteNodes = useMemo(
    () => fleetNodes.filter((n) => !localNodeId || n.nodeId !== localNodeId),
    [fleetNodes, localNodeId]
  );
  const firstApprovalRemoteNode = useMemo(
    () => remoteNodes.find((n) => n.online && n.pendingApprovalCount > 0) ?? null,
    [remoteNodes]
  );
  const totalRemoteApprovals = useMemo(
    () =>
      remoteNodes.reduce(
        (sum, n) => sum + (n.online ? Number(n.pendingApprovalCount || 0) : 0),
        0
      ),
    [remoteNodes]
  );

  if (paActiveNodeId !== "local") {
    const activeNode = fleetNodes.find((n) => n.nodeId === paActiveNodeId) ?? null;
    const online = Boolean(activeNode?.online);
    const warmReady = Boolean(activeNode?.warmPool?.ready);
    const warmWarming = Boolean(activeNode?.warmPool?.warming);

    return (
      <div
        data-testid="sidebar-node-banner"
        data-node-mode="remote"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--accent-primary)]/25 bg-[var(--accent-soft)]/50 px-2.5 py-2 text-[11.5px]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Server className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-medium text-[var(--accent-primary)]">
                {t("pa.sidebar.controllingRemote")}
              </span>
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  online ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                }`}
              />
            </div>
            <div className="truncate font-semibold text-[var(--text-primary)]">
              {activeNode?.name || paActiveNodeId}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              {online
                ? warmReady
                  ? t("pa.sidebar.warmReady")
                  : warmWarming
                    ? t("pa.sidebar.warmWarming")
                    : t("pa.node.online")
                : t("pa.node.offline")}
            </div>
          </div>
        </div>
        <button
          type="button"
          data-testid="sidebar-back-to-local-btn"
          onClick={() => void paSelectNode("local")}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
        >
          <ArrowLeft className="h-3 w-3" />
          <span>{t("pa.sidebar.backToLocalBtn")}</span>
        </button>
      </div>
    );
  }

  const nodeConnected = Boolean(paState?.localStatus.nodeConnected);
  const fleetConnected = Boolean(paState?.fleet.connected);

  return (
    <div
      data-testid="sidebar-node-banner"
      data-node-mode="local"
      className={`${
        totalRemoteApprovals > 0 ? "flex" : "hidden min-[1120px]:flex"
      } shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-1.5 text-[11px]`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        <span className="truncate font-medium text-[var(--text-secondary)]">
          {localNodeName}
        </span>
        {(nodeConnected || fleetConnected) && (
          <span
            title={
              fleetConnected
                ? t("pa.node.fleetConnected", { count: fleetNodes.length })
                : t("pa.node.uplinkOnline")
            }
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--status-ok-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--status-ok)]"
          >
            <Radio className="h-2.5 w-2.5" />
            <span>PA</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {firstApprovalRemoteNode && totalRemoteApprovals > 0 && (
          <button
            type="button"
            onClick={() => void paSelectNode(firstApprovalRemoteNode.nodeId)}
            className="rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[var(--status-warn)] transition-colors hover:bg-[var(--status-warn)]/20"
          >
            {t("pa.sidebar.remoteApprovalsBadge", { count: totalRemoteApprovals })}
          </button>
        )}
        <button
          type="button"
          data-testid="sidebar-pa-settings-btn"
          aria-label={t("pa.sidebar.openRemoteSettingsAria")}
          title={t("pa.sidebar.openRemoteSettingsAria")}
          onClick={() => openSettingsAt("remote-control")}
          className="flex h-5.5 w-5.5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <SlidersHorizontal className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
};
