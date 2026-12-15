import React, { useEffect, useMemo, useRef, useState } from "react";
import { Laptop, Server } from "lucide-react";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { NerdChevronIcon } from "../NerdIcons";
import { countNodeApprovals } from "./pa-approval-count";

const TopNavNodePopover = React.lazy(() =>
  import("./lazy-chrome").then((m) => ({ default: m.TopNavNodePopover }))
);

/** 顶栏紧凑多机节点切换胶囊：仅保留轻量入口按钮，下拉舰队面板按需懒加载 */
export const TopNavNodeSwitcher: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const paState = useDesktopStore((s) => s.paState);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paLiveApprovalsByNode = useDesktopStore((s) => s.paLiveApprovalsByNode);
  const paRecentlyResolvedApprovals = useDesktopStore((s) => s.paRecentlyResolvedApprovals);

  const t = useT(locale);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && containerRef.current && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const localNodeId = paState?.config.nodeId ?? "";
  const localNodeName = paState?.config.nodeName?.trim() || t("pa.node.localName");
  const fleetNodes = useMemo(() => paState?.fleet.nodes ?? [], [paState?.fleet.nodes]);

  const remoteNodes = useMemo(
    () => fleetNodes.filter((n) => !localNodeId || n.nodeId !== localNodeId),
    [fleetNodes, localNodeId]
  );

  const totalRemoteApprovals = useMemo(
    () =>
      remoteNodes.reduce(
        (sum, node) =>
          sum +
          (node.online
            ? countNodeApprovals(
                node.nodeId,
                node.pendingApprovals,
                paLiveApprovalsByNode,
                paRecentlyResolvedApprovals
              )
            : 0),
        0
      ),
    [remoteNodes, paLiveApprovalsByNode, paRecentlyResolvedApprovals]
  );

  const activeRemoteNode =
    paActiveNodeId !== "local"
      ? fleetNodes.find((n) => n.nodeId === paActiveNodeId) ?? null
      : null;

  const isLocal = paActiveNodeId === "local";
  const displayName = isLocal
    ? localNodeName
    : activeRemoteNode?.name || paActiveNodeId;

  const isConfigured = Boolean(paState?.config?.configured);
  const isOnline = isLocal
    ? isConfigured && Boolean(paState?.localStatus.nodeConnected)
    : Boolean(activeRemoteNode?.online);
  const isConnecting = isLocal
    ? isConfigured && Boolean(paState?.localStatus.nodeConnecting)
    : false;
  const dotClass = isOnline
    ? "bg-[var(--status-ok)]"
    : isConnecting
      ? "bg-[var(--status-warn)] animate-pulse"
      : "bg-[var(--text-muted)]/60";

  return (
    <div ref={containerRef} className="app-no-drag relative ml-0.5 flex min-w-0 items-center">
      <button
        type="button"
        data-testid="topbar-node-switcher"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("pa.topNav.switchAria", { name: displayName })}
        title={displayName}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex h-7 max-w-[185px] min-w-0 items-center gap-1.5 rounded-md border px-2 text-[11.5px] transition-all active:scale-[0.97] ${
          open || !isLocal
            ? "border-[var(--accent-primary)]/50 bg-[var(--bg-active)] text-[var(--text-primary)]"
            : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        {isLocal ? (
          <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
        ) : (
          <Server className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
        )}
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
        <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
          {displayName}
        </span>
        {totalRemoteApprovals > 0 && (
          <span
            data-testid="topbar-node-approvals-badge"
            className="shrink-0 rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.2 font-mono text-[10px] font-semibold tabular-nums text-[var(--status-warn)]"
          >
            {totalRemoteApprovals}
          </span>
        )}
        <NerdChevronIcon
          direction="down"
          className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open && (
        <React.Suspense fallback={null}>
          <TopNavNodePopover onClose={() => setOpen(false)} />
        </React.Suspense>
      )}
    </div>
  );
};
