import { estimatedCost } from "../../../lib/usage-format";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, ChevronRight, Download, RefreshCw, Table2 } from "lucide-react";
import { COWORK_ENABLED, type UsageModeBreakdown, type UsageSummaryData } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { downloadUsageCsv, usageModelCsv } from "../../../lib/usage-csv";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SegmentedControl } from "../SettingsPrimitives";

function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export const UsageTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const t = useT(locale);

  const [scope, setScope] = useState<"project" | "all">("all");
  const [loadError, setLoadError] = useState(false);
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [viewType, setViewType] = useState<"chart" | "table">("chart");
  const [data, setData] = useState<UsageSummaryData | null>(null);
  const [loading, setLoading] = useState(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);
  const fetchSeqRef = useRef(0);

  const fetchUsage = useCallback(async (windowDays: 7 | 30 | 90) => {
    if (!cwd) return;
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setLoadError(false);
    setHoveredIdx(null);
    try {
      const res = await getDesktopClient().usageSummary({ cwd, days: windowDays, scope });
      if (fetchSeqRef.current !== seq) return;
      setData(res);
    } catch {
      if (fetchSeqRef.current === seq) { setData(null); setLoadError(true); }
    } finally {
      if (fetchSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [cwd, scope]);

  useEffect(() => {
    setData(null);
    setShowAllModels(false);
    void fetchUsage(days);
    return () => {
      fetchSeqRef.current += 1;
    };
  }, [days, fetchUsage]);

  // Historical Cowork sessions still count even when the mode is unavailable for new sessions.
  const showCowork = COWORK_ENABLED || Boolean(data?.byMode.cowork.totalTokens || data?.byMode.cowork.webSearches);
  const models = data?.byModel ?? [];
  const exportDaily = () => {
    const rows = [
      ["date", "chat", ...(showCowork ? ["cowork"] : []), "code", "total"],
      ...daily.map(d => [d.date, d.chat, ...(showCowork ? [d.cowork] : []), d.code, d.total])
    ];
    downloadUsageCsv(rows.map(row => row.join(",")).join("\r\n"), "equaxis-usage-" + scope + "-" + days + "d.csv");
  };

  const modeCards: Array<{ key: "chat" | "cowork" | "code"; title: string; color: string; stats?: UsageModeBreakdown }> = [
    { key: "chat", title: t("sx.live.modeChat"), color: "#3B82F6", stats: data?.byMode.chat },
    ...(showCowork ? [{ key: "cowork" as const, title: "Cowork", color: "#F59E0B", stats: data?.byMode.cowork }] : []),
    { key: "code", title: t("sx.live.modeCode"), color: "var(--accent-primary)", stats: data?.byMode.code }
  ];

  const daily = useMemo(() => data?.daily ?? [], [data?.daily]);
  const maxDailyTotal = useMemo(
    () => Math.max(1, ...daily.map((d) => d.total)),
    [daily]
  );

  const nonZeroDaily = useMemo(
    () => daily.filter((d) => d.total > 0).slice().reverse(),
    [daily]
  );

  const hoveredPoint = hoveredIdx !== null ? daily[hoveredIdx] ?? null : null;

  return (
    <div id="usage-summary" className="scroll-mt-20 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<"all" | "project"> value={scope} onChange={setScope} options={[
          {value:"all", label:t("sx.live.scopeAll")}, {value:"project", label:t("sx.live.scopeProject")}
        ]} />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={exportDaily} data-testid="usage-export" disabled={!data || !data.totalTokens || loading}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50">
            <Download className="h-3.5 w-3.5" />{t("sx.live.export")}
          </button>
          <SegmentedControl<"7d" | "30d" | "90d">
            value={`${days}d`}
            onChange={(val) => setDays(val === "7d" ? 7 : val === "90d" ? 90 : 30)}
            options={[
              { value: "7d", label: "7d" },
              { value: "30d", label: "30d" },
              { value: "90d", label: "90d" }
            ]}
          />
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchUsage(days)}
            title={t("prefs.usage.refresh")}
            aria-label={t("prefs.usage.refresh")}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div role="status" className="text-[11px] text-[var(--text-muted)]" title={data?.sourceLabel}>
        {loadError ? t("sx.live.usageError") : loading ? t("prefs.usage.reading") :
          t("sx.live.localDate") + " · " + Intl.DateTimeFormat().resolvedOptions().timeZone}
        {data?.partial && <span className="ml-2 text-[var(--status-warn)]">{t("prefs.usage.partial")}</span>}
      </div>
      {data && <>
      {/* Mode Summary Cards */}
      <div className={`grid grid-cols-1 gap-3 ${showCowork ? "md:grid-cols-3" : "md:grid-cols-2"}`}>
        {modeCards.map((card) => {
          const st = card.stats;
          return (
            <div
              key={card.key}
              data-testid={"usage-" + card.key} data-tokens={st?.totalTokens ?? 0}
              className="rounded-xl bg-[var(--bg-surface)]/82 p-4 ring-1 ring-[var(--border-subtle)]/75"
            >
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                  {card.title}
                </span>
                <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: card.color }} />
              </div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                <span className="tabular-nums font-mono text-[20px] font-semibold text-[var(--text-primary)]">
                  {formatTokenCount(st?.totalTokens ?? 0)}
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {t("prefs.usage.tokensSuffix")}
                </span>
              </div>

              <div className="mt-3 space-y-1 text-[11.5px] text-[var(--text-muted)]">
                <div className="flex justify-between">
                  <span>{t("sx.live.input")}</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.inputTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>{t("sx.live.output")}</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.outputTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>{t("sx.live.read")}</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.cacheReadTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>{t("sx.live.write")}</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.cacheWriteTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                {(() => {
                  const denom = (st?.inputTokens ?? 0) + (st?.cacheReadTokens ?? 0) + (st?.cacheWriteTokens ?? 0);
                  const hitRate = denom > 0 ? Math.round(((st?.cacheReadTokens ?? 0) / denom) * 100) : null;
                  return hitRate !== null ? (
                    <div className="flex justify-between">
                      <span>{t("prefs.usage.cacheHitRate")}</span>
                      <span className="tabular-nums font-mono font-medium text-[var(--status-ok)]">
                        {hitRate}%
                      </span>
                    </div>
                  ) : null;
                })()}
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]">
                <span>
                  {st?.webSearches ?? 0} {t("prefs.usage.webSearchesSuffix")}
                </span>
                {(st?.costUsd ?? 0) > 0 && (
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {estimatedCost(st!.costUsd)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {models.length > 0 && (
        <section data-testid="usage-by-model" aria-label={t("prefs.usage.byModel")}
          className="rounded-xl bg-[var(--bg-surface)]/82 p-4 ring-1 ring-[var(--border-subtle)]/75">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              {t("prefs.usage.byModel")}
              <span className="ml-2 text-[11.5px] font-normal tabular-nums text-[var(--text-muted)]">
                {data.totalTokens.toLocaleString()} {t("prefs.usage.tokensSuffix")}
              </span>
            </h3>
            <button type="button" data-testid="usage-model-export" disabled={loading}
              onClick={() => downloadUsageCsv(usageModelCsv(models), "equaxis-models-" + scope + "-" + days + "d.csv")}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50">
              <Download className="h-3.5 w-3.5" />{t("prefs.usage.modelExport")}
            </button>
          </div>
          {(showAllModels ? models : models.slice(0, 4)).map((row) => {
            const pct = 100 * row.totalTokens / Math.max(1, data.totalTokens);
            return (
              <details key={JSON.stringify([row.provider, row.model])} data-testid="usage-model-row"
                data-provider={row.provider ?? ""} data-model={row.model ?? ""} data-tokens={row.totalTokens}
                className="group mt-2 text-[11.5px] text-[var(--text-secondary)]">
                <summary title={t("prefs.usage.modelDetails")} className="cursor-pointer list-none rounded-md py-1 hover:bg-[var(--bg-hover)]">
                  <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                    <span className="flex min-w-0 flex-1 basis-44 items-center gap-1.5">
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 group-open:rotate-90" />
                      <span className="truncate font-medium text-[var(--text-primary)]" title={row.model ?? undefined}>
                        {row.model || t("prefs.usage.modelUnknown")}
                      </span>
                      {row.provider && <span className="max-w-[35%] shrink-0 truncate text-[var(--text-muted)]" title={row.provider}>{row.provider}</span>}
                    </span>
                    <span className="ml-auto inline-flex items-baseline gap-2 font-mono tabular-nums">
                      {row.costUsd > 0 && <span className="text-[var(--text-muted)]">{estimatedCost(row.costUsd)}</span>}
                      <span className="font-medium text-[var(--text-primary)]">{row.totalTokens.toLocaleString()}</span>
                      <span className="w-12 text-right">{pct > 0 && pct < 0.1 ? "<0.1" : +pct.toFixed(1)}%</span>
                    </span>
                  </span>
                  <span aria-hidden="true" className="mt-2 ml-5 block h-1 overflow-hidden rounded-full bg-[var(--border-subtle)]">
                    <span className="block h-full rounded-full bg-[var(--accent-primary)]" style={{ width: pct + "%" }} />
                  </span>
                </summary>
                <dl className="ml-5 mt-1 flex flex-wrap gap-x-5 gap-y-1 py-1">
                  {[[t("sx.live.input"), row.inputTokens], [t("sx.live.output"), row.outputTokens],
                    [t("sx.live.read"), row.cacheReadTokens], [t("sx.live.write"), row.cacheWriteTokens]].map(([name, count]) => (
                    <div key={name} className="flex gap-1.5">
                      <dt className="text-[var(--text-muted)]">{name}</dt>
                      <dd className="font-mono tabular-nums">{count.toLocaleString()}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            );
          })}
          {models.length > 4 && (
            <button type="button" className="mt-3 text-xs text-[var(--accent-primary)] hover:underline"
              aria-expanded={showAllModels} onClick={() => setShowAllModels((value) => !value)}>
              {showAllModels ? t("prefs.usage.collapse") : t("prefs.usage.allModels", { count: models.length })}
            </button>
          )}
          {modeCards.some(card => card.stats?.costUsd) && (
            <p className="mt-3 text-[11px] text-[var(--text-muted)]">{t("prefs.usage.estimated")}</p>
          )}
        </section>
      )}

      {/* Tokens per day chart / table */}
      <div id="usage-chart" className="rounded-xl bg-[var(--bg-surface)]/82 p-4 ring-1 ring-[var(--border-subtle)]/75">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              {t("prefs.usage.tokensPerDay")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              {t("prefs.usage.tokensPerDayDesc", { days })}
            </div>
          </div>

          <SegmentedControl<"chart" | "table">
            value={viewType}
            onChange={setViewType}
            options={[
              {
                value: "chart",
                label: <BarChart3 className="h-3.5 w-3.5" />,
                title: t("prefs.usage.chartView")
              },
              {
                value: "table",
                label: <Table2 className="h-3.5 w-3.5" />,
                title: t("prefs.usage.tableView")
              }
            ]}
          />
        </div>

        {/* Legend + Hover detail */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-4 text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#3B82F6]" /> {t("sx.live.modeChat")}
            </span>
            {showCowork && (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#F59E0B]" /> Cowork
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[var(--accent-primary)]" /> {t("sx.live.modeCode")}
            </span>
          </div>

          {hoveredPoint && (
            <div className="font-mono text-[11px] text-[var(--text-primary)]">
              {hoveredPoint.date} · {t("prefs.usage.totalCol")} {formatTokenCount(hoveredPoint.total)}
              {" (" + modeCards.map(card => card.title + " " + formatTokenCount(hoveredPoint[card.key])).join(" / ") + ")"}
            </div>
          )}
        </div>

        {viewType === "chart" ? (
          (data?.totalTokens ?? 0) === 0 ? (
            <div className="flex h-44 flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-center">
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {t("prefs.usage.noUsageInDays", { days })}
              </p>
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <svg viewBox="0 0 640 180" className="h-44 w-full select-none">
                {[0, 0.5, 1].map((ratio) => {
                  const y = 148 - ratio * 124;
                  return (
                    <g key={ratio}>
                      <line
                        x1="44"
                        y1={y}
                        x2="630"
                        y2={y}
                        stroke="var(--border-subtle)"
                        strokeDasharray={ratio > 0 ? "3 3" : undefined}
                      />
                      <text
                        x="38"
                        y={y + 3}
                        textAnchor="end"
                        fill="var(--text-muted)"
                        fontSize="9"
                        fontFamily="var(--font-code)"
                      >
                        {ratio === 0 ? "0" : formatTokenCount(maxDailyTotal * ratio)}
                      </text>
                    </g>
                  );
                })}

                {daily.map((pt, idx) => {
                  const chartW = 580;
                  const slotW = chartW / Math.max(1, daily.length);
                  const barW = Math.max(3, Math.min(18, slotW * 0.68));
                  const x = 48 + idx * slotW + (slotW - barW) / 2;
                  const hTotal = (pt.total / maxDailyTotal) * 124;
                  const hCode = (pt.code / maxDailyTotal) * 124;
                  const hCowork = (pt.cowork / maxDailyTotal) * 124;
                  const hChat = (pt.chat / maxDailyTotal) * 124;

                  const yCode = 148 - hCode;
                  const yCowork = yCode - hCowork;
                  const yChat = yCowork - hChat;

                  return (
                    <g
                      key={pt.date}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      className="cursor-pointer"
                    >
                      <rect x={x - 1} y={20} width={barW + 2} height={132} fill="transparent" />
                      {hTotal > 0 && (
                        <>
                          {hCode > 0 && (
                            <rect
                              x={x}
                              y={yCode}
                              width={barW}
                              height={hCode}
                              rx={1.5}
                              fill="var(--accent-primary)"
                              opacity={hoveredIdx === idx ? 1 : 0.88}
                            />
                          )}
                          {hCowork > 0 && (
                            <rect
                              x={x}
                              y={yCowork}
                              width={barW}
                              height={hCowork}
                              rx={1.5}
                              fill="#F59E0B"
                              opacity={hoveredIdx === idx ? 1 : 0.88}
                            />
                          )}
                          {hChat > 0 && (
                            <rect
                              x={x}
                              y={yChat}
                              width={barW}
                              height={hChat}
                              rx={1.5}
                              fill="#3B82F6"
                              opacity={hoveredIdx === idx ? 1 : 0.88}
                            />
                          )}
                        </>
                      )}
                    </g>
                  );
                })}

                {/* Start / Mid / End Date Labels */}
                {daily.length > 0 && (
                  <>
                    <text x="48" y="168" fill="var(--text-muted)" fontSize="9.5" fontFamily="var(--font-code)">
                      {daily[0].date.slice(5)}
                    </text>
                    <text
                      x="338"
                      y="168"
                      textAnchor="middle"
                      fill="var(--text-muted)"
                      fontSize="9.5"
                      fontFamily="var(--font-code)"
                    >
                      {daily[Math.floor(daily.length / 2)].date.slice(5)}
                    </text>
                    <text
                      x="628"
                      y="168"
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize="9.5"
                      fontFamily="var(--font-code)"
                    >
                      {daily[daily.length - 1].date.slice(5)}
                    </text>
                  </>
                )}
              </svg>
            </div>
          )
        ) : nonZeroDaily.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
            {t("prefs.usage.noDailyEntries")}
          </div>
        ) : (
          <div className="max-h-56 overflow-y-auto rounded-lg border border-[var(--border-subtle)]">
            <table className="w-full text-left text-[11.5px]">
              <thead className="sticky top-0 bg-[var(--bg-surface)] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2 font-medium">{t("prefs.usage.dateCol")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("sx.live.modeChat")}</th>
                  {showCowork && <th className="px-3 py-2 text-right font-medium">Cowork</th>}
                  <th className="px-3 py-2 text-right font-medium">{t("sx.live.modeCode")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("prefs.usage.totalCol")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono">
                {nonZeroDaily.map((row) => (
                  <tr key={row.date} className="hover:bg-[var(--bg-hover)]">
                    <td className="px-3 py-1.5 text-[var(--text-primary)]">{row.date}</td>
                    <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                      {row.chat.toLocaleString()}
                    </td>
                    {showCowork && (
                      <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                        {row.cowork.toLocaleString()}
                      </td>
                    )}
                    <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                      {row.code.toLocaleString()}
                    </td>
                    <td className="px-3 py-1.5 text-right font-semibold text-[var(--accent-primary)]">
                      {row.total.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      </>}
    </div>
  );
};
