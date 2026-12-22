import React, { useState } from "react";
import {
  Check,
  ChevronDown,
  Copy,
  Flame,
  Laptop,
  LogOut,
  PanelLeftClose,
  Plus,
  Radio,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
  Zap
} from "lucide-react";
import { EquaxisMark } from "@/components/EquaxisMark";
import { RemoteSessionSidebarBody } from "@/components/pa/RemoteSessionSidebarBody";
import { selectByLocale } from "@/lib/i18n";
import { useDesktopStore } from "@/store/useDesktopStore";
import { PaWebAppearanceControls } from "./PaWebAppearanceControls";
import type { PaRelayWebClient, WebUiSnapshot } from "./pa-relay-client";

export interface PaWebSidebarProps {
  client: PaRelayWebClient;
  snap: WebUiSnapshot;
  collapsed: boolean;
  onToggleCollapse: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectNode: (nodeId: string) => void;
}

/** PA Web 响应式侧边栏（桌面可折叠 276px 边栏 + 移动端抽屉，复用远程会话主体） */
export const PaWebSidebar: React.FC<PaWebSidebarProps> = ({
  client,
  snap,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
  onSelectNode
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const paState = useDesktopStore((s) => s.paState);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paAuthorizedDevices = useDesktopStore((s) => s.paAuthorizedDevices);
  const paPendingPairs = useDesktopStore((s) => s.paPendingPairs);
  const paActivePairTicket = useDesktopStore((s) => s.paActivePairTicket);
  const paRefreshState = useDesktopStore((s) => s.paRefreshState);
  const paCreatePairTicket = useDesktopStore((s) => s.paCreatePairTicket);
  const paApprovePair = useDesktopStore((s) => s.paApprovePair);
  const paRejectPair = useDesktopStore((s) => s.paRejectPair);
  const paRefreshDevices = useDesktopStore((s) => s.paRefreshDevices);
  const paRevokeDevice = useDesktopStore((s) => s.paRevokeDevice);

  const [creatingPair, setCreatingPair] = useState(false);
  const [copiedPairUrl, setCopiedPairUrl] = useState(false);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [pendingPairsLoaded, setPendingPairsLoaded] = useState(false);

  const nodes = paState?.fleet.nodes ?? [];
  const devices =
    devicesLoaded || paAuthorizedDevices.length > 0
      ? paAuthorizedDevices
      : (paState?.fleet.devices ?? []);
  const pendingPairs =
    pendingPairsLoaded || paPendingPairs.length > 0
      ? paPendingPairs
      : (paState?.fleet.pendingPairs ?? []);

  const connLabel =
    snap.connStatus === "open"
      ? selectByLocale(locale, "在线", "Online")
      : snap.connStatus === "connecting"
        ? selectByLocale(locale, "连接中", "Connecting")
        : selectByLocale(locale, "离线", "Offline");

  const connBadgeClass =
    snap.connStatus === "open"
      ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
      : snap.connStatus === "connecting"
        ? "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
        : "bg-[var(--bg-surface)] text-[var(--text-muted)]";

  const handleCreateTicket = async () => {
    if (creatingPair) return;
    setCreatingPair(true);
    try {
      await paCreatePairTicket();
    } finally {
      setCreatingPair(false);
    }
  };

  const handleCopyPairUrl = async () => {
    const url = paActivePairTicket?.pairUrl;
    if (!url || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedPairUrl(true);
      setTimeout(() => setCopiedPairUrl(false), 1800);
    } catch {
      // catch-ok: 无剪贴板权限时忽略自动复制失败
    }
  };

  const handleDevicesToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (e.currentTarget.open) {
      void paRefreshDevices().then(() => {
        setDevicesLoaded(true);
        setPendingPairsLoaded(true);
      });
    }
  };

  const handleRevoke = async (deviceId: string) => {
    setBusyDeviceId(deviceId);
    try {
      const ok = await paRevokeDevice(deviceId);
      if (ok) setDevicesLoaded(true);
    } finally {
      setBusyDeviceId(null);
    }
  };

  return (
    <>
      {mobileOpen && (
        <button
          type="button"
          data-testid="web-sidebar-backdrop"
          aria-label={selectByLocale(locale, "关闭侧边栏", "Close sidebar")}
          onClick={onCloseMobile}
          className="fixed inset-0 z-30 border-0 bg-black/50 backdrop-blur-[2px] lg:hidden"
        />
      )}

      <aside
        data-testid="web-sidebar"
        aria-label={selectByLocale(locale, "PA 设备与会话导航", "PA fleet and session navigation")}
        className={`fixed inset-y-0 left-0 z-40 flex w-[min(86vw,320px)] flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] text-[var(--text-primary)] transition-[transform,visibility] duration-200 ${
          mobileOpen ? "visible translate-x-0 pointer-events-auto" : "invisible -translate-x-full pointer-events-none"
        } ${collapsed ? "lg:hidden" : "lg:visible lg:pointer-events-auto lg:static lg:w-[276px] lg:shrink-0 lg:translate-x-0"}`}
      >
        {/* 顶栏：Logo、连接与传输通道状态、折叠/关闭按钮 */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <EquaxisMark
              className="h-5 w-5 shrink-0"
              thinking={snap.connStatus === "connecting"}
            />
            <span className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-strong)]">
              Equaxis PA
            </span>
            <span
              data-testid="web-conn-badge"
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${connBadgeClass}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  snap.connStatus === "open"
                    ? "bg-[var(--status-ok)]"
                    : snap.connStatus === "connecting"
                      ? "bg-[var(--status-warn)]"
                      : "bg-[var(--text-muted)]"
                }`}
              />
              {connLabel}
            </span>
            {snap.connStatus === "open" && (
              <span
                data-testid="web-transport-badge"
                className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                  snap.rtcDirectNodeId
                    ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                }`}
              >
                {snap.rtcDirectNodeId ? (
                  <>
                    <Zap className="h-2.5 w-2.5" />
                    {selectByLocale(locale, "RTC 直连", "RTC")}
                  </>
                ) : (
                  <>
                    <Radio className="h-2.5 w-2.5" />
                    {selectByLocale(locale, "中继", "Relay")}
                  </>
                )}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="web-collapse-sidebar-btn"
              aria-label={selectByLocale(locale, "收起侧边栏", "Collapse sidebar")}
              title={selectByLocale(locale, "收起侧边栏 (Ctrl+B)", "Collapse sidebar (Ctrl+B)")}
              onClick={onToggleCollapse}
              className="hidden h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] lg:inline-flex"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="web-close-sidebar-btn"
              aria-label={selectByLocale(locale, "关闭侧边栏", "Close sidebar")}
              onClick={onCloseMobile}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] lg:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 舰队计算机切换列表 */}
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-2.5 py-2">
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[11px] font-medium tracking-wide text-[var(--text-muted)]">
              {selectByLocale(locale, `受控计算机 (${nodes.length})`, `Nodes (${nodes.length})`)}
            </span>
            <button
              type="button"
              data-testid="web-refresh-fleet-btn"
              aria-label={selectByLocale(locale, "刷新节点状态", "Refresh fleet state")}
              onClick={() => void paRefreshState()}
              className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>

          {nodes.length === 0 ? (
            <div className="rounded-md border border-dashed border-[var(--border-subtle)] px-2.5 py-2 text-[11.5px] text-[var(--text-muted)]">
              {selectByLocale(locale, "暂未发现接入节点", "No remote machines yet")}
            </div>
          ) : (
            <div className="max-h-40 space-y-1 overflow-y-auto">
              {nodes.map((node) => {
                const active = paActiveNodeId === node.nodeId;
                const rtcHere = snap.rtcDirectNodeId === node.nodeId;
                return (
                  <button
                    key={node.nodeId}
                    type="button"
                    data-testid={`web-node-card-${node.nodeId}`}
                    onClick={() => {
                      onSelectNode(node.nodeId);
                      onCloseMobile();
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-[var(--bg-active)] text-[var(--text-strong)]"
                        : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          node.online ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]/40"
                        }`}
                      />
                      <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <div className="min-w-0">
                        <div className="truncate text-[12.5px] font-medium leading-tight">
                          {node.name || node.nodeId}
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                          <span>{node.platform}</span>
                          {node.warmPool?.ready && (
                            <span className="inline-flex items-center gap-0.5 text-[var(--status-ok)]">
                              <Flame className="h-2.5 w-2.5" />
                              {selectByLocale(locale, "热池", "Warm")}
                            </span>
                          )}
                          {rtcHere && (
                            <span className="text-[var(--accent-primary)]">RTC</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {node.runningCount > 0 && (
                        <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                          {node.runningCount}
                        </span>
                      )}
                      {node.pendingApprovalCount > 0 && (
                        <span className="rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                          {node.pendingApprovalCount}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* 复用桌面端远程节点会话侧栏主体 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {paActiveNodeId && paActiveNodeId !== "local" ? (
            <RemoteSessionSidebarBody onSessionSelected={onCloseMobile} />
          ) : (
            <div className="flex flex-1 items-center justify-center px-4 text-center text-[12px] text-[var(--text-muted)]">
              {selectByLocale(
                locale,
                "选择一台在线电脑后即可查看项目、历史对话与发起远程任务。",
                "Select an online node to browse projects and conversations."
              )}
            </div>
          )}
        </div>

        {/* 底部控制区：三套主题/语言、设备与配对管理、WebRTC 开关、退出登录 */}
        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <PaWebAppearanceControls compact />

          <details
            data-testid="web-devices-details"
            onToggle={handleDevicesToggle}
            className="group rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                {selectByLocale(locale, "设备与配对管理", "Devices & Pairing")}
                {pendingPairs.length > 0 && (
                  <span className="rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.2 text-[10px] text-[var(--status-warn)]">
                    {pendingPairs.length}
                  </span>
                )}
              </span>
              <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
            </summary>

            <div className="max-h-56 space-y-2.5 overflow-y-auto border-t border-[var(--border-subtle)] px-2.5 py-2 text-[11.5px]">
              <button
                type="button"
                data-testid="web-create-pair-btn"
                disabled={creatingPair}
                onClick={() => void handleCreateTicket()}
                className="inline-flex h-7 w-full items-center justify-center gap-1.5 rounded-md bg-[var(--accent-soft)] px-2 text-[11.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--bg-active)] disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {selectByLocale(locale, "生成 6 位配对码", "Generate pairing code")}
              </button>

              {paActivePairTicket && (
                <div
                  data-testid="web-active-pair-ticket"
                  className="space-y-1 rounded-md border border-[var(--accent-primary)]/30 bg-[var(--bg-chrome)] p-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[15px] font-semibold tracking-[0.22em] text-[var(--text-strong)]">
                      {paActivePairTicket.pairCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyPairUrl()}
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {copiedPairUrl ? (
                        <Check className="h-3 w-3 text-[var(--status-ok)]" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {selectByLocale(
                        locale,
                        copiedPairUrl ? "已复制" : "复制链接",
                        copiedPairUrl ? "Copied" : "Copy URL"
                      )}
                    </button>
                  </div>
                </div>
              )}

              {pendingPairs.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-medium text-[var(--status-warn)]">
                    {selectByLocale(locale, "待批准设备", "Pending requests")}
                  </div>
                  {pendingPairs.map((req) => (
                    <div
                      key={req.pairId}
                      className="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)]">
                          {req.deviceName}
                        </div>
                        <div className="font-mono text-[10px] text-[var(--text-muted)]">
                          {req.verifyCode}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            void paApprovePair(req.pairId).then((ok) => {
                              if (ok) setPendingPairsLoaded(true);
                            })
                          }
                          className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]"
                        >
                          {selectByLocale(locale, "批准", "Allow")}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void paRejectPair(req.pairId).then((ok) => {
                              if (ok) setPendingPairsLoaded(true);
                            })
                          }
                          className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--status-danger)]"
                        >
                          {selectByLocale(locale, "拒绝", "Deny")}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {devices.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
                    {selectByLocale(locale, `已授权设备 (${devices.length})`, `Authorized (${devices.length})`)}
                  </div>
                  {devices.map((dev) => {
                    const isSelf = dev.deviceId === snap.deviceId;
                    return (
                      <div
                        key={dev.deviceId}
                        className="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] px-2 py-1"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1 truncate text-[11px] font-medium text-[var(--text-primary)]">
                            <span className="truncate">{dev.name || dev.deviceId}</span>
                            {isSelf && (
                              <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1 text-[9.5px] text-[var(--accent-primary)]">
                                {selectByLocale(locale, "本机", "This")}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">
                            {dev.role}
                            {dev.online ? ` · ${selectByLocale(locale, "在线", "online")}` : ""}
                          </div>
                        </div>
                        {!isSelf && (
                          <button
                            type="button"
                            disabled={busyDeviceId === dev.deviceId}
                            aria-label={selectByLocale(locale, `吊销设备 ${dev.name || dev.deviceId}`, `Revoke ${dev.name || dev.deviceId}`)}
                            onClick={() => void handleRevoke(dev.deviceId)}
                            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-40"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </details>

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              data-testid="web-rtc-toggle"
              aria-pressed={snap.rtcEnabled}
              onClick={() => client.setRtcEnabled(!snap.rtcEnabled)}
              className={`inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition-colors ${
                snap.rtcEnabled
                  ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Zap className="h-3.5 w-3.5" />
              {selectByLocale(
                locale,
                snap.rtcEnabled ? "RTC 直连已开启" : "RTC 直连已关闭",
                snap.rtcEnabled ? "RTC Direct On" : "RTC Direct Off"
              )}
            </button>

            <button
              type="button"
              data-testid="web-logout-btn"
              onClick={() => client.logout()}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--status-danger)]/40 hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>{selectByLocale(locale, "退出", "Sign out")}</span>
            </button>
          </div>
        </div>
      </aside>
    </>
  );
};
