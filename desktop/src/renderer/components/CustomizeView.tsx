import React, { Suspense, useEffect, useState } from "react";
import {
  Activity,
  ClipboardCheck,
  Plug,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Sparkles
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { RefineTab } from "./RefineTab";

const ConnectorsTab = React.lazy(() =>
  import("./settings/CustomizeTabs").then((m) => ({ default: m.ConnectorsTab }))
);
const SkillsTab = React.lazy(() =>
  import("./settings/CustomizeTabs").then((m) => ({ default: m.SkillsTab }))
);

type CustomizeTab = "connectors" | "skills" | "refine";

export const CustomizeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const [activeTab, setActiveTab] = useState<CustomizeTab>("connectors");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [pendingRefineCount, setPendingRefineCount] = useState(0);

  useEffect(() => {
    if (!cwd) return;
    void refreshGovernance(cwd);
  }, [cwd, refreshGovernance]);

  useEffect(() => {
    if (!cwd) {
      setPendingRefineCount(0);
      return;
    }
    let cancelled = false;
    void getDesktopClient()
      .refineList({ cwd })
      .then((list) => {
        if (!cancelled) {
          setPendingRefineCount(list.filter((r) => r.status === "pending").length);
        }
      })
      .catch(() => {
        // catch-ok: pending badge count is best-effort
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, refreshNonce]);

  useEffect(() => {
    const onTabSwitch = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: CustomizeTab }>).detail;
      if (detail?.tab === "connectors" || detail?.tab === "skills" || detail?.tab === "refine") {
        setActiveTab(detail.tab);
      }
    };
    window.addEventListener("equaxis:customize-tab", onTabSwitch);
    return () => window.removeEventListener("equaxis:customize-tab", onTabSwitch);
  }, []);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (cwd) {
        await refreshGovernance(cwd);
      }
      setRefreshNonce((prev) => prev + 1);
    } finally {
      setRefreshing(false);
    }
  };

  const tabs: Array<{
    id: CustomizeTab;
    label: string;
    icon: React.FC<{ className?: string }>;
    badge?: number;
  }> = [
    { id: "connectors", label: t("sx.customize.tabConnectors"), icon: Plug },
    { id: "skills", label: t("sx.customize.tabSkills"), icon: Sparkles },
    { id: "refine", label: t("sx.refine.title"), icon: ClipboardCheck, badge: pendingRefineCount }
  ];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部标题 + 扩展子标签 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-6 pt-6 pb-0">
        <div className="mx-auto max-w-6xl">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                <SlidersHorizontal className="h-4.5 w-4.5" />
              </span>
              <h1 className="font-display-equaxis text-[25px] font-semibold tracking-tight text-[var(--text-primary)]">
                {t("sx.customize.title")}
              </h1>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="customize-open-plugins-settings"
                onClick={() => openSettingsAt("plugins")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/50 hover:text-[var(--accent-primary)]"
              >
                <Puzzle className="h-3.5 w-3.5" />
                <span>{t("sx.customize.openPluginsSettings")}</span>
              </button>
              <button
                type="button"
                onClick={() => setSidebarView("observability")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/50 hover:text-[var(--accent-primary)]"
              >
                <Activity className="h-3.5 w-3.5" />
                <span>{t("navObservability")}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
                <span>{t("sx.customize.refresh")}</span>
              </button>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap gap-1.5">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={"customize-" + tab.id}
                  aria-pressed={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative inline-flex items-center gap-2 rounded-t-xl border-b-2 px-3.5 py-2.5 text-[12.5px] font-medium transition-colors ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--bg-canvas)] text-[var(--text-primary)]"
                      : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                    }`}
                  />
                  <span>{tab.label}</span>
                  {typeof tab.badge === "number" && tab.badge > 0 && (
                    <span className="tabular-nums rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--status-warn)]">
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 子标签主内容区（直接复用设置页单一事实源 ConnectorsTab / SkillsTab） */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="@container mx-auto max-w-6xl">
          {activeTab === "refine" ? (
            <RefineTab key={cwd} cwd={cwd} refreshing={refreshing} onPendingCountChange={setPendingRefineCount} />
          ) : (
            <Suspense
              fallback={
                <div
                  data-testid="customize-tab-loading"
                  className="flex min-h-[200px] items-center justify-center text-[12px] text-[var(--text-muted)]"
                >
                  {t("sx.customize.loading")}
                </div>
              }
            >
              {activeTab === "connectors" && (
                <ConnectorsTab embedded refreshNonce={refreshNonce} />
              )}
              {activeTab === "skills" && <SkillsTab embedded refreshNonce={refreshNonce} />}
            </Suspense>
          )}
        </div>
      </div>
    </div>
  );
};
export default CustomizeView;
