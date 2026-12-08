import React, { useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, RefreshCw, Table2 } from "lucide-react";
import type { UsageModeBreakdown, UsageSummaryData } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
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

  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [viewType, setViewType] = useState<"chart" | "table">("chart");
  const [data, setData] = useState<UsageSummaryData | null>(null);
  const [loading, setLoading] = useState(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const fetchSeqRef = useRef(0);

  const fetchUsage = async (windowDays: 7 | 30 | 90) => {
    if (!cwd) return;
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    try {
      const res = await getDesktopClient().usageSummary({ cwd, days: windowDays });
      if (fetchSeqRef.current !== seq) return;
      setData(res);
    } catch {
      // catch-ok: 用量汇总刷新失败时保留上一次成功加载的数据
    } finally {
      if (fetchSeqRef.current === seq) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void fetchUsage(days);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, days]);

  useEffect(() => {
    return () => {
      fetchSeqRef.current += 1;
    };
  }, []);

  const modeCards: Array<{ key: "chat" | "cowork" | "code"; title: string; color: string; stats?: UsageModeBreakdown }> = [
    { key: "chat", title: "Chat", color: "#3B82F6", stats: data?.byMode.chat },
    { key: "cowork", title: "Cowork", color: "#F59E0B", stats: data?.byMode.cowork },
    { key: "code", title: "Code", color: "var(--accent-primary)", stats: data?.byMode.code }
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
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="font-mono text-[11px] text-[var(--text-muted)]">
          {data?.sourceLabel ? `Source: ${data.sourceLabel}` : t("prefs.usage.localMetrics")}
        </div>

        <div className="flex items-center gap-2">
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

      {/* 3 Mode Summary Cards */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {modeCards.map((card) => {
          const st = card.stats;
          return (
            <div
              key={card.key}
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
                  <span>Input (uncached)</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.inputTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Output</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.outputTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Cache read</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.cacheReadTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Cache write</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.cacheWriteTokens ?? 0).toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]">
                <span>
                  {st?.webSearches ?? 0} {t("prefs.usage.webSearchesSuffix")}
                </span>
                {(st?.costUsd ?? 0) > 0 && (
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    ${st!.costUsd.toFixed(3)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Tokens per day chart / table */}
      <div className="rounded-xl bg-[var(--bg-surface)]/82 p-4 ring-1 ring-[var(--border-subtle)]/75">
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
              <span className="h-2.5 w-2.5 rounded-xs bg-[#3B82F6]" /> Chat
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#F59E0B]" /> Cowork
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[var(--accent-primary)]" /> Code
            </span>
          </div>

          {hoveredPoint && (
            <div className="font-mono text-[11px] text-[var(--text-primary)]">
              {hoveredPoint.date} · {formatTokenCount(hoveredPoint.total)} total
              (Chat {formatTokenCount(hoveredPoint.chat)} / Cowork {formatTokenCount(hoveredPoint.cowork)} / Code{" "}
              {formatTokenCount(hoveredPoint.code)})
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
                  <th className="px-3 py-2 text-right font-medium">Chat</th>
                  <th className="px-3 py-2 text-right font-medium">Cowork</th>
                  <th className="px-3 py-2 text-right font-medium">Code</th>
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
                    <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                      {row.cowork.toLocaleString()}
                    </td>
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
    </div>
  );
};
