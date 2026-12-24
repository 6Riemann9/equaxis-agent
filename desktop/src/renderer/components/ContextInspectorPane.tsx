import React, { useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  Cpu,
  Database,
  FileCode2,
  FolderGit2,
  GitBranch,
  Layers,
  Loader2,
  Minimize2,
  Plug,
  Server,
  ShieldCheck,
  Terminal,
  Wrench
} from "lucide-react";
import { type ConnectorPolicyMap, type McpConfigData } from "../../shared/protocol";
import { resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

function estimateTokensFromText(text: string | undefined | null): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount / 1.4 + otherCount / 3.8);
}

function formatCompactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

interface OutputFileEntry {
  path: string;
  status: string;
  added: number;
  removed: number;
  staged: boolean;
  fromSession?: boolean;
}

const SESSION_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "notebook_edit",
  "apply_patch",
  "create_file"
]);

export const ContextInspectorPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const worktrees = useDesktopStore((s) => s.worktrees);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const memoryStats = useDesktopStore((s) => s.memoryStats);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const settings = useDesktopStore((s) => s.settings);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);

  const [mcpConfig, setMcpConfig] = useState<McpConfigData | null>(null);
  const [connectorPolicies, setConnectorPolicies] = useState<ConnectorPolicyMap>({});
  const [connectorsError, setConnectorsError] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setConnectorsError(null);
    const client = getDesktopClient();

    Promise.allSettled([
      cwd ? client.mcpServersGet({ cwd }) : Promise.resolve(null),
      client.connectorPoliciesGet()
    ]).then(([mcpResult, policyResult]) => {
      if (cancelled) return;
      if (mcpResult.status === "fulfilled") {
        setMcpConfig(mcpResult.value);
      } else {
        setConnectorsError(
          mcpResult.reason instanceof Error ? mcpResult.reason.message : String(mcpResult.reason)
        );
      }
      if (policyResult.status === "fulfilled" && policyResult.value) {
        setConnectorPolicies(policyResult.value);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );

  const activeModelDescriptor = useMemo(() => {
    if (!activeModel) return models[0] ?? null;
    return (
      models.find((m) => m.provider === activeModel.provider && m.id === activeModel.id) ?? null
    );
  }, [models, activeModel]);

  const contextWindow = activeModelDescriptor?.contextWindow ?? 128_000;
  const hasKnownContextWindow = Boolean(activeModelDescriptor?.contextWindow);

  const enabledMcpServers = useMemo(
    () => (mcpConfig?.servers ?? []).filter((server) => server.enabled),
    [mcpConfig]
  );

  const tokenBreakdown = useMemo(() => {
    let messageTokens = 0;
    for (const msg of messages) {
      messageTokens += estimateTokensFromText(msg.text);
      messageTokens += estimateTokensFromText(msg.thinking);
      if (msg.tools && msg.tools.length > 0) {
        for (const tool of msg.tools) {
          messageTokens += estimateTokensFromText(tool.name);
          messageTokens += estimateTokensFromText(tool.argsSummary);
          messageTokens += estimateTokensFromText(tool.output);
        }
      }
    }

    const instructionTokens = estimateTokensFromText(settings.profile.globalInstructions);

    const mcpToolTokens = enabledMcpServers.length * 220;
    const skillCommandTokens = slashCommands.length * 48;
    const memoryTokens =
      memoryStats?.ok && memoryStats.totalMemories > 0
        ? Math.min(3200, memoryStats.totalMemories * 36)
        : 0;

    const totalEstimated =
      messageTokens + instructionTokens + mcpToolTokens + skillCommandTokens + memoryTokens;

    const segments = [
      {
        id: "messages",
        label: t("inspector.messages"),
        tokens: messageTokens,
        colorClass: "bg-[var(--accent-primary)]",
        dotClass: "bg-[var(--accent-primary)]"
      },
      {
        id: "instructions",
        label: t("inspector.instructions"),
        tokens: instructionTokens,
        colorClass: "bg-sky-400",
        dotClass: "bg-sky-400"
      },
      {
        id: "mcp",
        label: t("inspector.mcpSchemas", { count: enabledMcpServers.length }),
        tokens: mcpToolTokens,
        colorClass: "bg-[var(--status-warn)]",
        dotClass: "bg-[var(--status-warn)]"
      },
      {
        id: "skills",
        label: t("inspector.skillsCommands", { count: slashCommands.length }),
        tokens: skillCommandTokens,
        colorClass: "bg-[var(--status-ok)]",
        dotClass: "bg-[var(--status-ok)]"
      },
      {
        id: "memory",
        label: t("inspector.memory"),
        tokens: memoryTokens,
        colorClass: "bg-violet-400",
        dotClass: "bg-violet-400"
      }
    ];

    const usedPct = Math.min(100, Math.round((totalEstimated / Math.max(1, contextWindow)) * 100));
    return { totalEstimated, usedPct, segments };
  }, [
    messages,
    settings.profile.globalInstructions,
    enabledMcpServers.length,
    slashCommands.length,
    memoryStats,
    contextWindow,
    t
  ]);

  const activePolicyEntries = useMemo(
    () =>
      Object.entries(connectorPolicies)
        .filter(([, decision]) => decision !== "block")
        .sort(([a], [b]) => a.localeCompare(b)),
    [connectorPolicies]
  );

  const blockedPolicyCount = useMemo(
    () => Object.values(connectorPolicies).filter((decision) => decision === "block").length,
    [connectorPolicies]
  );

  const outputFiles = useMemo<OutputFileEntry[]>(() => {
    const merged = new Map<string, OutputFileEntry>();
    for (const f of gitStatus?.files ?? []) {
      merged.set(f.path, {
        path: f.path,
        status: f.status || "modified",
        added: f.added ?? 0,
        removed: f.removed ?? 0,
        staged: Boolean(f.staged)
      });
    }
    for (const diffFile of gitDiff?.files ?? []) {
      const existing = merged.get(diffFile.path);
      merged.set(diffFile.path, {
        path: diffFile.path,
        status: diffFile.status,
        added: diffFile.added,
        removed: diffFile.removed,
        staged: existing?.staged ?? false
      });
    }
    // 非 Git 通用目录（写作、调研、表格分析等）下，回退提取本会话实际写入/编辑过的本地产出文件
    if (merged.size === 0 && !gitStatus?.isRepo) {
      for (const msg of messages) {
        for (const tool of msg.tools ?? []) {
          if (tool.status !== "done") continue;
          const toolName = String(tool.name ?? "").trim().toLowerCase();
          if (!SESSION_WRITE_TOOLS.has(toolName)) continue;
          const rawTarget = tool.filePath?.trim() || tool.argsSummary?.trim() || "";
          if (!rawTarget) continue;
          const resolved = resolveChatFileTarget(rawTarget, cwd);
          const relPath = resolved?.relPath || (tool.filePath ? tool.filePath.trim() : "");
          if (!relPath || merged.has(relPath)) continue;
          merged.set(relPath, {
            path: relPath,
            status: toolName === "write" || toolName === "create_file" ? "added" : "modified",
            added: 0,
            removed: 0,
            staged: false,
            fromSession: true
          });
        }
      }
    }
    return Array.from(merged.values());
  }, [gitStatus, gitDiff, messages, cwd]);

  const handleCompact = async () => {
    if (compacting || !activeSessionId || messages.length === 0) return;
    setCompacting(true);
    try {
      await compactSession();
    } catch (err) {
      console.warn("[ContextInspectorPane] compactSession failed:", err);
      useDesktopStore.getState().reportGlobalError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setCompacting(false);
    }
  };

  const envLabel =
    executionEnv === "ssh"
      ? `SSH · ${selectedSshHost || t("inspector.unassignedHost")}`
      : t("inspector.localWorkspace");

  const observedUsage = harnessSnapshot?.observability?.usage;

  return (
    <div
      data-testid="context-inspector-pane"
      className="flex h-full flex-col overflow-y-auto bg-[var(--bg-canvas)] p-3 text-xs text-[var(--text-primary)]"
    >
      <div className="space-y-3">
        {/* Section 1: Environment */}
        <section
          data-testid="context-section-environment"
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
        >
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              <Server className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("inspector.env")}</span>
            </div>
            <button
              type="button"
              onClick={() => openSettingsAt("ssh")}
              className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {t("inspector.configure")}
            </button>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5">
              <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                <Terminal className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{envLabel}</span>
              </span>
              {harnessSnapshot ? (
                <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                  {harnessSnapshot.profile}
                </span>
              ) : null}
            </div>

            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
              <div className="truncate" title={cwd}>
                {cwd || t("inspector.noWorkspace")}
              </div>
            </div>

            {gitStatus?.isRepo ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-0.5 font-mono">
                  <GitBranch className="h-3 w-3 text-[var(--accent-primary)]" />
                  <span>{gitStatus.branch || "HEAD"}</span>
                </span>
                {gitStatus.ahead > 0 || gitStatus.behind > 0 ? (
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    ↑{gitStatus.ahead} ↓{gitStatus.behind}
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  <FolderGit2 className="h-3 w-3" />
                  <span>
                    {worktrees.length > 0
                      ? worktrees.length === 1
                        ? t("inspector.worktreesOne", { count: worktrees.length })
                        : t("inspector.worktreesMany", { count: worktrees.length })
                      : t("inspector.singleTree")}
                  </span>
                </span>
              </div>
            ) : null}

            {worktrees.length > 1 ? (
              <div className="space-y-1 pt-0.5">
                {worktrees.slice(0, 4).map((wt) => (
                  <div
                    key={wt.path}
                    className="flex items-center justify-between gap-2 rounded-md bg-[var(--bg-chrome)]/60 px-2 py-1 text-[10.5px]"
                  >
                    <span className="truncate font-mono text-[var(--text-secondary)]">
                      {wt.branch || wt.head.slice(0, 7)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {wt.isMain ? (
                        <span className="rounded bg-[var(--bg-surface)] px-1 text-[9.5px] text-[var(--text-muted)]">
                          main
                        </span>
                      ) : null}
                      {wt.dirty ? (
                        <span className="font-mono text-[10px] text-[var(--status-warn)]">
                          ~{wt.changedCount}
                        </span>
                      ) : (
                        <span className="text-[10px] text-[var(--text-muted)]">clean</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>

        {/* Section 2: Context */}
        <section
          data-testid="context-section-context"
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              <Cpu className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("inspector.context")}</span>
            </div>
            <button
              type="button"
              data-testid="context-compact-btn"
              onClick={() => void handleCompact()}
              disabled={compacting || !activeSessionId || messages.length === 0}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-primary)]/40 hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {compacting ? (
                <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-primary)]" />
              ) : (
                <Minimize2 className="h-3 w-3 text-[var(--accent-primary)]" />
              )}
              <span>{compacting ? t("inspector.compacting") : t("inspector.compactSession")}</span>
            </button>
          </div>

          {/* Model + Estimated Context Bar */}
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <span className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
              {activeModelDescriptor?.name ||
                (activeModel ? `${activeModel.provider}/${activeModel.id}` : t("inspector.defaultModel"))}
            </span>
            <span className="shrink-0 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
              ~{formatCompactNumber(tokenBreakdown.totalEstimated)} / {formatCompactNumber(contextWindow)}
              <span className="ml-1 text-[10px] font-normal text-[var(--text-muted)]">
                ({tokenBreakdown.usedPct}%)
              </span>
            </span>
          </div>

          <div className="mb-2.5 flex h-2 w-full overflow-hidden rounded-full bg-[var(--bg-chrome)]">
            {tokenBreakdown.segments.map((seg) => {
              const widthPct = (seg.tokens / Math.max(1, contextWindow)) * 100;
              if (widthPct <= 0) return null;
              return (
                <div
                  key={seg.id}
                  style={{ width: `${Math.max(1.5, Math.min(100, widthPct))}%` }}
                  className={`${seg.colorClass} h-full transition-all`}
                  title={`${seg.label}: ~${seg.tokens.toLocaleString()} tokens`}
                />
              );
            })}
          </div>

          <div className="space-y-1">
            {tokenBreakdown.segments.map((seg) => (
              <div
                key={seg.id}
                className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]"
              >
                <span className="flex items-center gap-2">
                  <span className={`h-2 w-2 rounded-full ${seg.dotClass}`} />
                  <span>{seg.label}</span>
                </span>
                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  ~{seg.tokens.toLocaleString()}
                </span>
              </div>
            ))}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] pt-2 text-[10px] text-[var(--text-muted)]">
            <span>
              {hasKnownContextWindow ? t("inspector.estimated") : t("inspector.estimated128k")}
            </span>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[var(--text-secondary)]">
              {(() => {
                let sIn = 0;
                let sCr = 0;
                let sCw = 0;
                for (const m of messages) {
                  if (!m.usage) continue;
                  sIn += Math.max(0, Number(m.usage.inputTokens) || 0);
                  sCr += Math.max(0, Number(m.usage.cacheReadTokens) || 0);
                  sCw += Math.max(0, Number(m.usage.cacheWriteTokens) || 0);
                }
                const obsDenom = observedUsage
                  ? observedUsage.inputTokens + observedUsage.cacheReadTokens + observedUsage.cacheCreationTokens
                  : 0;
                const sDenom = sIn + sCr + sCw;
                const hitRate =
                  sDenom > 0
                    ? sCr / sDenom
                    : obsDenom > 0 && observedUsage && (observedUsage.cacheReadTokens > 0 || observedUsage.cacheCreationTokens > 0)
                      ? observedUsage.cacheReadTokens / obsDenom
                      : null;
                const prefixAvg = harnessSnapshot?.observability?.prefixAvgRatio;
                return (
                  <>
                    {hitRate != null && (
                      <span className="text-[var(--status-ok)]">
                        {t("inspector.cacheHit")}: {Math.round(hitRate * 100)}%
                      </span>
                    )}
                    {prefixAvg != null && (
                      <span>
                        {t("inspector.prefixStable")}: {Math.round(prefixAvg * 100)}%
                      </span>
                    )}
                  </>
                );
              })()}
              {observedUsage && observedUsage.totalTokens > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <Database className="h-3 w-3 text-[var(--accent-primary)]" />
                  {t("inspector.observed")}: {formatCompactNumber(observedUsage.totalTokens)}
                </span>
              ) : null}
            </div>
          </div>
        </section>

        {/* Section 3: Connectors */}
        <section
          data-testid="context-section-connectors"
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              <Plug className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("inspector.connectors")}</span>
            </div>
            <button
              type="button"
              onClick={() => openSettingsAt("connectors")}
              className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {t("inspector.manage")}
            </button>
          </div>

          {connectorsError ? (
            <div className="mb-2 rounded-md border border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-2 py-1 text-[10.5px] text-[var(--status-warn)]">
              {connectorsError}
            </div>
          ) : null}

          {(mcpConfig?.servers ?? []).length === 0 && activePolicyEntries.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2.5 text-center text-[11px] text-[var(--text-muted)]">
              <p>{t("inspector.noConnectors")}</p>
              <button
                type="button"
                onClick={() => openSettingsAt("developer")}
                className="mt-1.5 text-[10.5px] text-[var(--accent-primary)] hover:underline"
              >
                {t("inspector.configureMcp")}
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              {(mcpConfig?.servers ?? []).map((srv) => (
                <div
                  key={`${srv.scope}-${srv.name}`}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <Layers className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                      <span className="truncate font-medium">{srv.name}</span>
                      <span className="rounded bg-[var(--bg-surface)] px-1 font-mono text-[9.5px] text-[var(--text-muted)]">
                        {srv.transport}
                      </span>
                    </div>
                    <div className="truncate pl-4 font-mono text-[10px] text-[var(--text-muted)]">
                      {srv.url || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ") || srv.scope}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      srv.enabled
                        ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                    }`}
                  >
                    {srv.enabled ? t("inspector.enabled") : t("inspector.off")}
                  </span>
                </div>
              ))}

              {activePolicyEntries.map(([name, decision]) => (
                <div
                  key={name}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Wrench className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
                    <span className="truncate font-mono text-[11px]">{name}</span>
                  </span>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      decision === "allow"
                        ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                        : "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                    }`}
                  >
                    <ShieldCheck className="h-2.5 w-2.5" />
                    {decision === "allow" ? t("inspector.allow") : t("inspector.ask")}
                  </span>
                </div>
              ))}

              {blockedPolicyCount > 0 ? (
                <div className="pt-0.5 text-[10px] text-[var(--text-muted)]">
                  {blockedPolicyCount === 1
                    ? t("inspector.blockedRulesOne", { count: blockedPolicyCount })
                    : t("inspector.blockedRulesMany", { count: blockedPolicyCount })}
                </div>
              ) : null}
            </div>
          )}
        </section>

        {/* Section 4: Outputs */}
        <section
          data-testid="context-section-outputs"
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
              <FileCode2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("inspector.outputs")}</span>
            </div>
            <span className="rounded bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {outputFiles.length}
            </span>
          </div>

          {outputFiles.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2.5 text-center text-[11px] text-[var(--text-muted)]">
              {t("inspector.noOutputs")}
            </div>
          ) : (
            <div className="space-y-1">
              {outputFiles.slice(0, 20).map((item) => {
                const statusLetter =
                  item.status === "added" || item.status === "untracked"
                    ? "A"
                    : item.status === "deleted"
                      ? "D"
                      : item.status === "renamed"
                        ? "R"
                        : "M";
                const statusColor =
                  statusLetter === "A"
                    ? "text-[var(--status-ok)]"
                    : statusLetter === "D"
                      ? "text-[var(--status-danger)]"
                      : statusLetter === "R"
                        ? "text-[var(--accent-primary)]"
                        : "text-[var(--status-warn)]";

                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => void openFileEditor(item.path)}
                    className="group flex w-full items-center justify-between gap-2 rounded-lg border border-transparent bg-[var(--bg-chrome)]/60 px-2.5 py-1.5 text-left transition hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`w-3 shrink-0 font-mono text-[10.5px] font-bold ${statusColor}`}>
                        {statusLetter}
                      </span>
                      <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                        {item.path}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                      {item.fromSession ? (
                        <span className="rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] text-[var(--accent-primary)]">
                          {t("inspector.sessionOutputs")}
                        </span>
                      ) : null}
                      {item.added > 0 ? <span className="text-[var(--status-ok)]">+{item.added}</span> : null}
                      {item.removed > 0 ? <span className="text-[var(--status-danger)]">-{item.removed}</span> : null}
                      <ChevronRight className="h-3 w-3 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                    </div>
                  </button>
                );
              })}
              {outputFiles.length > 20 ? (
                <div className="pt-1 text-center text-[10px] text-[var(--text-muted)]">
                  {t("inspector.outputsTruncated", { count: outputFiles.length })}
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
