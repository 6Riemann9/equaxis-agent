import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Menu, PanelLeftOpen, RefreshCw, ServerOff } from "lucide-react";
import { EquaxisMark } from "@/components/EquaxisMark";
import { GlobalTooltipLayer } from "@/components/ui/GlobalTooltipLayer";
import { RemoteNodeWorkspace } from "@/components/pa/RemoteNodeWorkspace";
import { setDesktopClient } from "@/lib/client";
import { selectByLocale } from "@/lib/i18n";
import { useDesktopStore } from "@/store/useDesktopStore";
import type { BrandThemeId, ThemePreference } from "@shared/protocol";
import { PaWebAuthView } from "./PaWebAuthView";
import { syncThemeColorMeta } from "./PaWebAppearanceControls";
import { PaWebSidebar } from "./PaWebSidebar";
import { PA_WEB_STORAGE_KEYS, PaRelayWebClient, type WebUiSnapshot } from "./pa-relay-client";

function readInitialSidebarCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PA_WEB_STORAGE_KEYS.sidebarCollapsed) === "1";
  } catch {
    // catch-ok: 隐私浏览模式下 localStorage 不可用时默认展开侧栏
    return false;
  }
}

function readStoredAppearance(): {
  theme: ThemePreference;
  brandTheme: BrandThemeId;
  locale: "zh" | "en";
} {
  let rawTheme = "";
  let rawBrand = "";
  let rawLocale = "";
  if (typeof window !== "undefined") {
    try {
      rawTheme = window.localStorage.getItem("equaxis.desktop.theme") ?? "";
      rawBrand = window.localStorage.getItem("equaxis.desktop.brandTheme") ?? "";
      rawLocale = window.localStorage.getItem("equaxis.desktop.locale") ?? "";
    } catch {
      // catch-ok: 隐私浏览模式下 localStorage 不可用时使用默认主题配置
    }
  }
  const theme: ThemePreference =
    rawTheme === "dark" || rawTheme === "light" || rawTheme === "system" ? rawTheme : "dark";
  const brandTheme: BrandThemeId =
    rawBrand === "obsidian" || rawBrand === "celadon" || rawBrand === "atelier"
      ? rawBrand
      : theme === "light"
        ? "celadon"
        : "obsidian";
  const locale = rawLocale === "en" ? "en" : "zh";
  return { theme, brandTheme, locale };
}

/** Equaxis PA Web 根容器：未认证展示配对页，已认证复用桌面同款 RemoteNodeWorkspace + 响应式侧栏 */
export const PaWebApp: React.FC = () => {
  const [client, setClient] = useState<PaRelayWebClient>(() => {
    const instance = new PaRelayWebClient();
    setDesktopClient(instance.api);
    return instance;
  });

  const [uiSnap, setUiSnap] = useState<WebUiSnapshot>(() => client.getUiSnapshot());
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readInitialSidebarCollapsed);
  const bootStartedRef = useRef(false);

  const locale = useDesktopStore((s) => s.locale);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const paState = useDesktopStore((s) => s.paState);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paDiffOpen = useDesktopStore((s) => s.paDiffOpen);
  const paFilesOpen = useDesktopStore((s) => s.paFilesOpen);
  const paSelectNode = useDesktopStore((s) => s.paSelectNode);
  const paSetDiffOpen = useDesktopStore((s) => s.paSetDiffOpen);
  const paSetFilesOpen = useDesktopStore((s) => s.paSetFilesOpen);
  const paRefreshState = useDesktopStore((s) => s.paRefreshState);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(PA_WEB_STORAGE_KEYS.sidebarCollapsed, next ? "1" : "0");
      } catch {
        // catch-ok: 存储不可用时跳过持久化折叠状态
      }
      return next;
    });
  }, []);

  const handleSelectNode = useCallback(
    (nodeId: string) => {
      client.saveSelectedNodeId(nodeId);
      void paSelectNode(nodeId);
      client.ensureRtcForNode(nodeId);
    },
    [client, paSelectNode]
  );

  // 初始化 Store、订阅事件、水合外观并启动配对或 WS 连接
  useEffect(() => {
    if (client.isDisposed()) {
      const next = new PaRelayWebClient();
      setDesktopClient(next.api);
      setClient(next);
      return;
    }
    setDesktopClient(client.api);
    const initialAppearance = readStoredAppearance();
    syncThemeColorMeta(initialAppearance.brandTheme);
    void useDesktopStore.getState().updateSettings({ appearance: initialAppearance });

    const unsubUi = client.onUiStateChange((nextSnap) => {
      setUiSnap(nextSnap);
    });
    const unsubPa = client.api.onPaEvent((ev) => {
      useDesktopStore.getState().paHandleEvent(ev);
    });
    void useDesktopStore.getState().paRefreshState();

    if (!bootStartedRef.current) {
      bootStartedRef.current = true;
      const snap = client.getUiSnapshot();
      if (snap.authenticated) {
        client.connectWs();
      } else {
        const pairId = client.getInitialPairId();
        if (pairId) {
          void client.startPairClaim({ pairId }).catch(() => {
            // catch-ok: 自动配对认领失败已在 uiSnap.authError 呈现
          });
        }
      }
    }

    return () => {
      unsubUi();
      unsubPa();
      bootStartedRef.current = false;
      client.dispose();
    };
  }, [client]);

  // 品牌主题变动时同步移动端浏览器状态栏 theme-color
  useEffect(() => {
    syncThemeColorMeta(brandTheme);
  }, [brandTheme]);

  // 已认证后自动选择上次在线节点、其他在线节点或离线兜底节点
  const rawNodes = paState?.fleet.nodes;
  const nodes = useMemo(() => rawNodes ?? [], [rawNodes]);
  useEffect(() => {
    if (!uiSnap.authenticated) return;
    if (nodes.length === 0) {
      if (paActiveNodeId !== "local") {
        void paSelectNode("local");
      }
      return;
    }
    const stillExists = paActiveNodeId !== "local" && nodes.some((n) => n.nodeId === paActiveNodeId);
    if (stillExists) return;

    const savedId = client.getSavedNodeId();
    const target =
      (savedId ? nodes.find((n) => n.nodeId === savedId && n.online) : undefined) ??
      nodes.find((n) => n.online) ??
      (savedId ? nodes.find((n) => n.nodeId === savedId) : undefined) ??
      nodes[0];
    if (target) {
      handleSelectNode(target.nodeId);
    }
  }, [uiSnap.authenticated, nodes, paActiveNodeId, client, handleSelectNode, paSelectNode]);

  // 全局快捷键：Ctrl/Cmd+B 折叠侧栏、Escape 关闭抽屉
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        uiSnap.authenticated &&
        !e.altKey &&
        !e.shiftKey &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "b"
      ) {
        e.preventDefault();
        toggleSidebarCollapsed();
        return;
      }
      if (e.key === "Escape") {
        if (mobileSidebarOpen) {
          setMobileSidebarOpen(false);
          return;
        }
        if (paFilesOpen) {
          paSetFilesOpen(false);
          return;
        }
        if (paDiffOpen) {
          paSetDiffOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    uiSnap.authenticated,
    toggleSidebarCollapsed,
    mobileSidebarOpen,
    paFilesOpen,
    paSetFilesOpen,
    paDiffOpen,
    paSetDiffOpen
  ]);

  if (!uiSnap.authenticated) {
    return <PaWebAuthView client={client} snap={uiSnap} />;
  }

  const hasValidNode =
    paActiveNodeId !== "local" && nodes.some((node) => node.nodeId === paActiveNodeId);

  return (
    <div
      data-testid="web-shell"
      className="flex h-[100dvh] w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      <PaWebSidebar
        client={client}
        snap={uiSnap}
        collapsed={sidebarCollapsed}
        onToggleCollapse={toggleSidebarCollapsed}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onSelectNode={handleSelectNode}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {hasValidNode ? (
          <RemoteNodeWorkspace
            webMode
            onOpenSidebar={() => setMobileSidebarOpen(true)}
            sidebarCollapsed={sidebarCollapsed}
            onExpandSidebar={() => setSidebarCollapsed(false)}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]">
            <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/80 px-3 py-2 sm:px-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="web-empty-open-sidebar-btn"
                  aria-label={selectByLocale(locale, "打开设备与会话侧栏", "Open sidebar")}
                  onClick={() => setMobileSidebarOpen(true)}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] lg:hidden"
                >
                  <Menu className="h-4 w-4" />
                </button>
                {sidebarCollapsed && (
                  <button
                    type="button"
                    data-testid="web-empty-expand-sidebar-btn"
                    aria-label={selectByLocale(locale, "展开侧边栏", "Expand sidebar")}
                    onClick={() => setSidebarCollapsed(false)}
                    className="hidden h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] lg:inline-flex"
                  >
                    <PanelLeftOpen className="h-3.5 w-3.5" />
                  </button>
                )}
                <EquaxisMark className="h-5 w-5" thinking={uiSnap.connStatus === "connecting"} />
                <span className="text-[13.5px] font-semibold text-[var(--text-strong)]">
                  Equaxis PA
                </span>
              </div>

              <button
                type="button"
                onClick={() =>
                  uiSnap.connStatus === "disconnected" ? client.connectWs() : void paRefreshState()
                }
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {selectByLocale(
                  locale,
                  uiSnap.connStatus === "disconnected" ? "重新连接" : "刷新状态",
                  uiSnap.connStatus === "disconnected" ? "Reconnect" : "Refresh"
                )}
              </button>
            </header>

            <div className="flex flex-1 items-center justify-center px-6">
              <div
                style={{ boxShadow: "var(--specular-top), var(--shadow-mini-pane)" }}
                className="max-w-md space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center"
              >
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)] text-[var(--text-muted)]">
                  <ServerOff className="h-5 w-5" />
                </div>
                <h2 className="text-[15px] font-semibold text-[var(--text-strong)]">
                  {selectByLocale(
                    locale,
                    uiSnap.connStatus === "connecting"
                      ? "正在连接 PA 中继服务…"
                      : "暂未发现已接入的桌面端",
                    uiSnap.connStatus === "connecting"
                      ? "Connecting to PA Relay…"
                      : "No connected desktop machines"
                  )}
                </h2>
                <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  {selectByLocale(
                    locale,
                    "请在目标电脑上启动 Equaxis Desktop 并开启 PA 远程节点；节点上线后此处将自动进入桌面级工作台。",
                    "Start Equaxis Desktop on your machine and enable PA node uplink. Your workspace will appear automatically."
                  )}
                </p>
              </div>
            </div>
          </div>
        )}
      </main>
      <GlobalTooltipLayer />
    </div>
  );
};
