import { RefineTab } from "./RefineTab";
import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowRight,
  ClipboardCheck,
  Play,
  Plug,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal
} from "lucide-react";
import type {
  ConnectorPolicyMap,
  SlashCommandItem,
  ToolPolicyDecision
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { useT, type I18nKey } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import {
  buildCoreConnectorCatalog,
  defaultDecisionForConnector,
  type CoreConnectorCatalogEntry
} from "./settings/customize/connector-policy-helpers";

type CustomizeTab = "connectors" | "skills" | "refine";

export const CustomizeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const memoryStats = useDesktopStore((s) => s.memoryStats);

  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const insertCommandInChat = useDesktopStore((s) => s.insertCommandInChat);
  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const openPane = useDesktopStore((s) => s.openPane);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const [activeTab, setActiveTab] = useState<CustomizeTab>("connectors");
  const [refreshing, setRefreshing] = useState(false);

  // Connectors 服务端持久化治理策略
  const [policyOverrides, setPolicyOverrides] = useState<ConnectorPolicyMap>({});
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getDesktopClient()
      .connectorPoliciesGet()
      .then((policies) => {
        if (!cancelled) {
          setPolicyOverrides(policies ?? {});
          setPolicyError(null);
        }
      })
      .catch(() => {
        // 首次缺失或桥接未就绪时保留默认策略视图
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const updatePolicyOverride = async (connectorId: string, decision: ToolPolicyDecision) => {
    const prev = policyOverrides;
    const next: ConnectorPolicyMap = { ...policyOverrides, [connectorId]: decision };
    setPolicyOverrides(next);
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      const saved = await getDesktopClient().connectorPoliciesSet({ policies: next });
      setPolicyOverrides(saved ?? next);
    } catch (err) {
      setPolicyOverrides(prev);
      setPolicyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  // Skills & Commands 状态
  const [skillFilter, setSkillFilter] = useState<string>("");
  const [sourceFilter, setSourceFilter] = useState<"all" | SlashCommandItem["source"]>("all");

  useEffect(() => {
    if (!cwd) return;
    void refreshGovernance(cwd);
  }, [cwd, refreshGovernance]);

  const handleRefresh = async () => {
    if (!cwd || refreshing) return;
    setRefreshing(true);
    try {
      await refreshGovernance(cwd);
    } finally {
      setRefreshing(false);
    }
  };

  // 从连接器单一事实源组装 MCP / Protocol / Extension 连接器清单
  const connectors = useMemo<CoreConnectorCatalogEntry[]>(
    () =>
      buildCoreConnectorCatalog({
        locale: t.locale,
        bootstrap,
        harnessSnapshot,
        memoryStats
      }),
    [harnessSnapshot, bootstrap, memoryStats, t.locale]
  );

  // Skills & Commands 过滤
  const filteredCommands = useMemo(() => {
    const q = skillFilter.trim().toLowerCase();
    return slashCommands.filter((cmd) => {
      if (sourceFilter !== "all" && cmd.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        cmd.name.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q)
      );
    });
  }, [slashCommands, skillFilter, sourceFilter]);

  const commandSourceCounts = useMemo(() => {
    const counts: Record<string, number> = {
      all: slashCommands.length,
      skill: 0,
      prompt: 0,
      extension: 0,
      builtin: 0
    };
    for (const c of slashCommands) {
      counts[c.source] = (counts[c.source] ?? 0) + 1;
    }
    return counts;
  }, [slashCommands]);

  const runImmediately = (cmd: SlashCommandItem) => {
    setSidebarView("sessions");
    setTopMode("code");
    openPane("chat");
    const state = useDesktopStore.getState();
    void state.sendPrompt(`/${cmd.name}`, [], { targetSessionId: state.activeSessionId ?? undefined });
  };

  const tabs: Array<{
    id: CustomizeTab;
    label: string;
    icon: React.FC<{ className?: string }>;
  }> = [
    { id: "connectors", label: "Connectors (MCP)", icon: Plug },
    { id: "skills", label: "Skills & Commands", icon: Sparkles },
    { id: "refine", label: t("sx.refine.title"), icon: ClipboardCheck }
  ];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部标题 + 扩展子标签 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-6 pt-6 pb-0">
        <div className="mx-auto max-w-6xl">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                  <SlidersHorizontal className="h-4.5 w-4.5" />
                </span>
                <h1 className="font-display-equaxis text-[25px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {t("sx.customize.title")}
                </h1>
              </div>
            </div>

            <div className="flex items-center gap-2">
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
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
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 子标签主内容区 */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-6xl">
          {activeTab === "refine" && <RefineTab key={cwd} cwd={cwd} refreshing={refreshing} />}
          {activeTab === "connectors" && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5">
                <div className="flex items-center gap-3">
                  <Shield className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                  <div className="text-[12.5px]">
                    <span className="font-medium text-[var(--text-primary)]">
                      {t("sx.customize.permissionModeLabel")}
                    </span>
                    <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11.5px] font-semibold text-[var(--accent-primary)]">
                      {permissionMode}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openSettingsAt("privacy")}
                  className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  {t("sx.customize.permissionSettingsBtn")}
                </button>
              </div>

              {policyError && (
                <div className="rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-2 text-[12px] text-[var(--status-danger)]">
                  {policyError}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                {connectors.map((conn) => {
                  const decision =
                    policyOverrides[conn.id] ??
                    defaultDecisionForConnector(conn.id, permissionMode);
                  const statusColor =
                    conn.status === "connected"
                      ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)] border-[var(--status-ok)]/30"
                      : conn.status === "configured"
                        ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] border-[var(--accent-primary)]/30"
                        : conn.status === "degraded"
                          ? "bg-[var(--status-warn-soft)] text-[var(--status-warn)] border-[var(--status-warn)]/30"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)] border-[var(--border-subtle)]";

                  return (
                    <div
                      key={conn.id}
                      className="flex flex-col justify-between rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-[10.5px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                              {conn.category}
                            </div>
                            <h3 className="mt-0.5 text-[14.5px] font-semibold text-[var(--text-primary)]">
                              {conn.name}
                            </h3>
                          </div>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-medium ${statusColor}`}
                          >
                            {conn.status}
                          </span>
                        </div>

                        <p className="mt-2 font-mono text-[11.5px] leading-relaxed break-all text-[var(--text-secondary)]">
                          {conn.detail}
                        </p>

                        <div className="mt-3 flex flex-wrap gap-1.5">
                          {conn.tools.map((tool) => (
                            <span
                              key={tool}
                              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                            >
                              {tool}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="mt-4 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
                        <span className="text-[11.5px] text-[var(--text-muted)]">
                          {t("sx.customize.policyLabel")}
                        </span>
                        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                          {(
                            [
                              {
                                val: "allow",
                                labelKey: "sx.customize.policyAllow" as I18nKey,
                                activeCls: "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                              },
                              {
                                val: "ask",
                                labelKey: "sx.customize.policyAsk" as I18nKey,
                                activeCls: "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                              },
                              {
                                val: "block",
                                labelKey: "sx.customize.policyBlock" as I18nKey,
                                activeCls: "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                              }
                            ] as const
                          ).map((opt) => (
                            <button
                              key={opt.val}
                              type="button"
                              disabled={savingPolicy}
                              onClick={() => void updatePolicyOverride(conn.id, opt.val)}
                              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                decision === opt.val
                                  ? opt.activeCls
                                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {t(opt.labelKey)}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === "skills" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative min-w-[240px] flex-1">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[var(--text-muted)]" />
                  <input
                    value={skillFilter}
                    onChange={(e) => setSkillFilter(e.target.value)}
                    placeholder={t("sx.customize.skillsFilterPlaceholder")}
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-9 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {(["all", "skill", "prompt", "extension", "builtin"] as const).map((src) => (
                    <button
                      key={src}
                      type="button"
                      onClick={() => setSourceFilter(src)}
                      className={`rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium capitalize transition-colors ${
                        sourceFilter === src
                          ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                          : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {src}{" "}
                      <span className="tabular-nums font-mono text-[10px] opacity-75">
                        ({commandSourceCounts[src] ?? 0})
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {filteredCommands.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-6 py-12 text-center">
                  <Terminal className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
                  <p className="text-[13.5px] text-[var(--text-secondary)]">
                    {t("sx.customize.noMatchingCommands")}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {filteredCommands.map((cmd) => (
                    <div
                      key={`${cmd.source}-${cmd.name}`}
                      className="flex items-start justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-strong)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[13.5px] font-semibold text-[var(--accent-primary)]">
                            /{cmd.name}
                          </span>
                          <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {cmd.source}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                          {cmd.description || t("sx.customize.commandFallback")}
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-col gap-1.5">
                        <button
                          type="button"
                          data-command-insert={cmd.name}
                          title={t("sx.customize.tryHint")}
                          onClick={() => insertCommandInChat(cmd.name)}
                          className="inline-flex items-center justify-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                        >
                          <ArrowRight className="h-3 w-3" />
                          <span>{t("sx.customize.tryBtn")}</span>
                        </button>
                        <button
                          type="button"
                          data-command-execute={cmd.name}
                          onClick={() => runImmediately(cmd)}
                          className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        >
                          <Play className="h-2.5 w-2.5 text-[var(--accent-primary)]" />
                          <span>{t("sx.customize.runBtn")}</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
export default CustomizeView;
