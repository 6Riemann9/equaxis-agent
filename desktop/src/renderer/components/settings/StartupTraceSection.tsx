import React, { useCallback, useEffect, useState } from "react";
import { Clock, RefreshCw } from "lucide-react";
import type { StartupTraceStageName, SystemDiagnosticsSnapshot } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SettingSection } from "./SettingsPrimitives";

export interface StartupTraceSectionProps {
  /** 可选注入的诊断快照；未提供时组件自动调用 systemDiagnostics RPC 拉取 */
  diagnostics?: SystemDiagnosticsSnapshot | null;
  /** 可选覆盖语言；默认读取桌面端当前 locale */
  isZh?: boolean;
  className?: string;
}

const STAGE_LABELS: Record<StartupTraceStageName, { zh: string; en: string }> = {
  processStart: { zh: "进程启动", en: "Process Start" },
  readSettings: { zh: "读取本地配置", en: "Read Settings" },
  whenReady: { zh: "Electron 就绪", en: "Electron Ready" },
  runtimeInit: { zh: "运行时与 IPC 初始化", en: "Runtime & IPC Init" },
  windowReady: { zh: "主窗口就绪", en: "Window Ready" },
  rendererFirstPaint: { zh: "渲染层首帧绘制", en: "Renderer First Paint" }
};

const TEXT_PACK = {
  zh: {
    title: "冷启动分段耗时轨迹",
    description: "记录主进程启动到渲染层首帧绘制的各阶段耗时与噪声抑制统计",
    refresh: "刷新",
    refreshAria: "刷新冷启动诊断轨迹",
    loading: "正在读取冷启动性能快照…",
    empty: "暂未采集到启动轨迹数据",
    totalPrefix: "总冷启动",
    suppressedPrefix: "已过滤 SQLite 噪声",
    colStage: "阶段",
    colDelta: "阶段耗时",
    colOffset: "累计偏移",
    errorPrefix: "获取启动诊断失败："
  },
  en: {
    title: "Cold Startup Trace",
    description: "Stage-by-stage timing from main process boot to renderer first paint",
    refresh: "Refresh",
    refreshAria: "Refresh cold startup trace",
    loading: "Loading startup trace snapshot…",
    empty: "No startup trace stages recorded yet",
    totalPrefix: "Total",
    suppressedPrefix: "Suppressed SQLite warnings",
    colStage: "Stage",
    colDelta: "Delta",
    colOffset: "Offset",
    errorPrefix: "Failed to load diagnostics: "
  }
} as const;

function formatDurationMs(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0 ms";
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
  return `${Math.round(value * 10) / 10} ms`;
}

/**
 * 独立轻量的冷启动分段性能轨迹展示组件：
 * - 传入 `diagnostics` prop 时作纯受控展示，零额外 RPC 开销；
 * - 未传入 `diagnostics` 时自动调用 `systemDiagnostics()` 拉取并提供手动刷新。
 */
export const StartupTraceSection: React.FC<StartupTraceSectionProps> = ({
  diagnostics: controlledDiagnostics,
  isZh: isZhOverride,
  className = ""
}) => {
  const storeLocale = useDesktopStore((s) => s.locale);
  const langKey = (isZhOverride !== undefined ? isZhOverride : storeLocale === "zh") ? "zh" : "en";
  const t = TEXT_PACK[langKey];

  const isControlled = controlledDiagnostics !== undefined;
  const [fetchedDiagnostics, setFetchedDiagnostics] = useState<SystemDiagnosticsSnapshot | null>(
    null
  );
  const [loading, setLoading] = useState(!isControlled);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    const api = getDesktopClient();
    if (typeof api.systemDiagnostics !== "function") {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const next = await api.systemDiagnostics();
      setFetchedDiagnostics(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isControlled) return;
    void loadDiagnostics();
  }, [isControlled, loadDiagnostics]);

  const activeDiagnostics = isControlled ? controlledDiagnostics : fetchedDiagnostics;
  const trace = activeDiagnostics?.startupTrace;
  const stages = trace?.stages ?? [];
  const totalElapsedMs = trace?.totalElapsedMs ?? 0;

  return (
    <div className={className} data-testid="startup-trace-section">
      <SettingSection
        title={t.title}
        description={t.description}
        action={
          !isControlled ? (
            <button
              type="button"
              data-testid="startup-trace-refresh-btn"
              aria-label={t.refreshAria}
              disabled={loading}
              onClick={() => void loadDiagnostics()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              <span>{t.refresh}</span>
            </button>
          ) : null
        }
      >
        {trace ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-canvas)]/45 px-4.5 py-2.5 text-[11.5px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <Clock className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  <span>
                    {t.totalPrefix}: {formatDurationMs(totalElapsedMs)}
                  </span>
                </span>
                <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                  {t.suppressedPrefix}: {trace.suppressedWarnings}
                </span>
              </div>
              {activeDiagnostics && (
                <div className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  {activeDiagnostics.platform} · Node {activeDiagnostics.nodeVersion}
                  {activeDiagnostics.electronVersion
                    ? ` · Electron ${activeDiagnostics.electronVersion}`
                    : ""}
                </div>
              )}
            </div>

            {stages.length === 0 ? (
              <div className="px-4.5 py-3 text-[12px] text-[var(--text-muted)]">{t.empty}</div>
            ) : (
              <div className="overflow-x-auto px-4.5 py-2.5">
                <table
                  data-testid="startup-trace-table"
                  className="w-full border-collapse text-left text-[11.5px]"
                >
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)]/60 text-[10.5px] text-[var(--text-muted)]">
                      <th className="py-1.5 pr-3 font-medium">{t.colStage}</th>
                      <th className="py-1.5 pr-3 text-right font-medium">{t.colDelta}</th>
                      <th className="py-1.5 text-right font-medium">{t.colOffset}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/40">
                    {stages.map((item) => {
                      const stageMeta = STAGE_LABELS[item.stage];
                      const sharePct =
                        totalElapsedMs > 0
                          ? Math.min(100, Math.max(4, Math.round((item.deltaMs / totalElapsedMs) * 100)))
                          : 0;
                      return (
                        <tr key={item.stage} data-testid={`startup-stage-${item.stage}`}>
                          <td className="py-1.5 pr-3">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-[var(--text-primary)]">
                                {stageMeta ? stageMeta[langKey] : item.stage}
                              </span>
                              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                {item.stage}
                              </span>
                            </div>
                            <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                              <div
                                className="h-full rounded-full bg-[var(--accent-primary)]/75"
                                style={{ width: `${item.deltaMs > 0 ? sharePct : 0}%` }}
                              />
                            </div>
                          </td>
                          <td className="py-1.5 pr-3 text-right font-mono text-[var(--text-secondary)]">
                            +{formatDurationMs(item.deltaMs)}
                          </td>
                          <td className="py-1.5 text-right font-mono text-[var(--text-muted)]">
                            {formatDurationMs(item.offsetMs)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <div className="px-4.5 py-3 text-[12px] text-[var(--text-muted)]">
            {errorMsg ? `${t.errorPrefix}${errorMsg}` : loading ? t.loading : t.empty}
          </div>
        )}
      </SettingSection>
    </div>
  );
};
