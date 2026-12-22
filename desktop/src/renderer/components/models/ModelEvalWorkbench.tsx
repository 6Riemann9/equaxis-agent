import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, Award, Check, CheckCircle2, Copy, GitCompareArrows,
  Loader2, Play, Plus, Search, Sparkles, X, XCircle
} from "lucide-react";
import type { EvalBenchSnapshotResult, ModelDescriptor, MultiModelCompareResult, MultiModelCompareTarget } from "@shared/protocol";
import { stripAnsiEscapes } from "@shared/session-naming";
import { getDesktopClient } from "../../lib/client";
import { useT, type Locale } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EvalBenchSuitesSection } from "./EvalBenchSuitesSection";
import { buildCompareMarkdown, COMPARE_PRESETS, computeCompareWinners, dedupeTargets, toTargetKey } from "./model-compare-utils";
import { TaskBenchmarkPanel } from "./TaskBenchmarkPanel";

export interface ModelEvalWorkbenchProps {
  cwd?: string;
  locale?: Locale;
  availableModels?: ModelDescriptor[];
  initialCompareResult?: MultiModelCompareResult | null;
  initialBenchSnapshot?: EvalBenchSnapshotResult | null;
}

/** 多模型同题并发横向对比与安全策略（eval:bench）评测工作台 */
export const ModelEvalWorkbench: React.FC<ModelEvalWorkbenchProps> = ({
  cwd: cwdProp,
  locale: localeProp,
  availableModels: modelsProp,
  initialCompareResult = null,
  initialBenchSnapshot
}) => {
  const storeCwd = useDesktopStore((s) => s.cwd);
  const storeModels = useDesktopStore((s) => s.models);
  const storeLocale = useDesktopStore((s) => s.locale);
  const locale = localeProp ?? storeLocale;
  const effectiveCwd = cwdProp ?? storeCwd;
  const t = useT(locale);
  const api = getDesktopClient();

  const baseCandidates = useMemo<MultiModelCompareTarget[]>(
    () =>
      dedupeTargets(
        (modelsProp ?? storeModels)
          .filter((m) => m?.provider && m?.id)
          .map((m) => ({
            provider: m.provider,
            model: m.id,
            label: m.name || m.id,
            ...(m.thinkingLevels?.length ? { thinkingLevels: m.thinkingLevels } : {})
          }))
      ),
    [modelsProp, storeModels]
  );
  const [customTargets, setCustomTargets] = useState<MultiModelCompareTarget[]>([]);
  const allCandidates = useMemo(() => dedupeTargets([...baseCandidates, ...customTargets]), [baseCandidates, customTargets]);
  const [selectedKeys, setSelectedKeys] = useState<string[]>(() => baseCandidates.slice(0, 2).map(toTargetKey));
  const [modelFilter, setModelFilter] = useState("");
  const userTouchedSelectionRef = useRef(false);

  const filteredCandidates = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const picked = new Set(selectedKeys);
    const ordered = dedupeTargets([
      ...customTargets,
      ...allCandidates.filter((c) => picked.has(toTargetKey(c))),
      ...allCandidates
    ]);
    return q ? ordered.filter((c) => `${c.provider}/${c.model} ${c.label ?? ""}`.toLowerCase().includes(q)) : ordered;
  }, [allCandidates, customTargets, modelFilter, selectedKeys]);

  const maxVisible = Math.max(24, customTargets.length + selectedKeys.length);
  const visibleCandidates = useMemo(() => filteredCandidates.slice(0, maxVisible), [filteredCandidates, maxVisible]);

  const [customInput, setCustomInput] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [prompt, setPrompt] = useState("");
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [compareResult, setCompareResult] = useState<MultiModelCompareResult | null>(initialCompareResult);
  const [copiedMarkdown, setCopiedMarkdown] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [benchSnapshot, setBenchSnapshot] = useState<EvalBenchSnapshotResult | null>(initialBenchSnapshot ?? null);
  const [benchLoading, setBenchLoading] = useState(false);
  const [benchError, setBenchError] = useState<string | null>(null);

  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);

  useEffect(() => {
    if (userTouchedSelectionRef.current) return;
    setSelectedKeys((prev) => (prev.length >= 2 ? prev : allCandidates.slice(0, 2).map(toTargetKey)));
  }, [allCandidates]);

  const loadBench = useCallback(
    async (runLive = false) => {
      setBenchLoading(true);
      setBenchError(null);
      try {
        const res = await api.evalBenchSnapshot({ ...(effectiveCwd ? { cwd: effectiveCwd } : {}), runLive });
        setBenchSnapshot(res);
        if (!res.ok && res.error) setBenchError(stripAnsiEscapes(res.error));
      } catch (err) {
        setBenchError(stripAnsiEscapes(err instanceof Error ? err.message : String(err)));
      } finally {
        setBenchLoading(false);
      }
    },
    [api, effectiveCwd]
  );

  useEffect(() => {
    if (initialBenchSnapshot === undefined) void loadBench(false);
  }, [initialBenchSnapshot, loadBench]);

  const toggleTarget = (key: string) => {
    userTouchedSelectionRef.current = true;
    setSelectedKeys((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : prev.length >= 4 ? prev : [...prev, key]));
  };

  const handleAddCustomModel = () => {
    const raw = customInput.trim();
    const slashIdx = raw.indexOf("/");
    if (slashIdx <= 0 || slashIdx === raw.length - 1) return;
    const [provider, model] = [raw.slice(0, slashIdx).trim(), raw.slice(slashIdx + 1).trim()];
    if (!provider || !model) return;
    const key = `${provider}/${model}`;
    userTouchedSelectionRef.current = true;
    setCustomTargets((prev) => (prev.some((x) => toTargetKey(x) === key) ? prev : [...prev, { provider, model }]));
    setSelectedKeys((prev) => (prev.includes(key) || prev.length >= 4 ? prev : [...prev, key]));
    setCustomInput("");
  };

  const handleRunCompare = async () => {
    const cleanPrompt = prompt.trim();
    const targets = selectedKeys
      .map((k) => allCandidates.find((c) => toTargetKey(c) === k))
      .filter((x): x is MultiModelCompareTarget => Boolean(x));
    if (!cleanPrompt || targets.length < 2 || targets.length > 4) {
      setCompareError(t("evalBench.validationSelectRange"));
      return;
    }
    setComparing(true);
    setCompareError(null);
    setCopiedMarkdown(false);
    try {
      const res = await api.modelsCompare({
        cwd: effectiveCwd || ".",
        prompt: cleanPrompt,
        targets,
        ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {})
      });
      setCompareResult(res);
    } catch (err) {
      setCompareError(stripAnsiEscapes(err instanceof Error ? err.message : String(err)));
    } finally {
      setComparing(false);
    }
  };

  const handleCopyMarkdown = async () => {
    if (!compareResult) return;
    try {
      await navigator.clipboard.writeText(buildCompareMarkdown(prompt, compareResult));
      setCopiedMarkdown(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedMarkdown(false), 2000);
    } catch (err) {
      setCompareError(stripAnsiEscapes(err instanceof Error ? err.message : String(err)));
    }
  };

  const winners = useMemo(() => computeCompareWinners(compareResult), [compareResult]);

  return (
    <div data-testid="model-eval-workbench" className="@container space-y-6">
      <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <GitCompareArrows className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>{t("evalBench.compareTitle")}</span>
            </h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{t("evalBench.compareDesc")}</p>
          </div>
          <span className="rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
            {t("evalBench.selectModelsLabel", { count: selectedKeys.length })}
          </span>
        </div>

        {allCandidates.length > 6 && (
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              placeholder={t("evalBench.searchModelsPlaceholder")}
              aria-label={t("evalBench.searchModelsPlaceholder")}
              className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-7 pl-8 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
            {modelFilter && (
              <button
                type="button"
                onClick={() => setModelFilter("")}
                aria-label={t("evalBench.clearSearchAria")}
                className="absolute right-2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {visibleCandidates.length === 0 ? (
            <p className="text-[11.5px] text-[var(--text-muted)]">{t("evalBench.noMatchingModels")}</p>
          ) : (
            visibleCandidates.map((item) => {
              const key = toTargetKey(item);
              const active = selectedKeys.includes(key);
              return (
                <button
                  key={key}
                  type="button"
                  disabled={!active && selectedKeys.length >= 4}
                  data-testid={`compare-model-toggle-${item.provider}-${item.model}`}
                  onClick={() => toggleTarget(key)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors disabled:opacity-40 ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <span>{key}</span>
                </button>
              );
            })
          )}
          {filteredCandidates.length > visibleCandidates.length && (
            <span className="text-[11px] text-[var(--text-muted)]">
              {t("evalBench.moreModelsHint", { shown: visibleCandidates.length, total: filteredCandidates.length })}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={customInput}
            data-testid="compare-custom-model-input"
            onChange={(e) => setCustomInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposingKeyEvent(e)) {
                e.preventDefault();
                handleAddCustomModel();
              }
            }}
            placeholder={t("evalBench.customModelPlaceholder")}
            className="h-8 min-w-[200px] flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <button
            type="button"
            data-testid="compare-custom-model-add-btn"
            disabled={!customInput.includes("/")}
            onClick={handleAddCustomModel}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t("evalBench.addModelBtn")}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 text-[var(--text-muted)]">
            <Sparkles className="h-3 w-3" />
            <span>{t("evalBench.presetsLabel")}:</span>
          </span>
          {COMPARE_PRESETS.map(([labelKey, promptKey]) => (
            <button
              key={labelKey}
              type="button"
              onClick={() => setPrompt(t(promptKey))}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-2">
          <input
            value={systemPrompt}
            data-testid="compare-system-prompt-input"
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder={t("evalBench.systemPromptPlaceholder")}
            aria-label={t("evalBench.systemPromptLabel")}
            className="h-8 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <textarea
            rows={3}
            value={prompt}
            data-testid="compare-prompt-input"
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !isImeComposingKeyEvent(e) && !comparing) {
                e.preventDefault();
                void handleRunCompare();
              }
            }}
            placeholder={t("evalBench.promptPlaceholder")}
            aria-label={t("evalBench.promptLabel")}
            className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        {compareError && (
          <div className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{compareError}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">{t("evalBench.shortcutHint")}</span>
          <button
            type="button"
            data-testid="compare-run-btn"
            disabled={comparing || selectedKeys.length < 2 || selectedKeys.length > 4 || !prompt.trim()}
            onClick={() => void handleRunCompare()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-3.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
          >
            {comparing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            <span>{comparing ? t("evalBench.runningCompareBtn") : t("evalBench.runCompareBtn")}</span>
          </button>
        </div>

        {compareResult && (
          <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
            <div data-testid="compare-diff-summary" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[var(--text-primary)]">{t("evalBench.diffSummaryTitle")}</span>
                {compareResult.diffSummary.baselineKey && (
                  <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                    {t("evalBench.baselineTag")}: {compareResult.diffSummary.baselineKey}
                  </span>
                )}
                {compareResult.results.filter((r) => r.ok).length >= 2 && (
                  <span className="font-mono text-[var(--text-secondary)]">
                    word {compareResult.diffSummary.avgWordOverlapPct}% · line {compareResult.diffSummary.avgLineOverlapPct}%
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {compareResult.results.every((r) => r.ok) && compareResult.diffSummary.allIdentical ? (
                  <span className="text-[var(--status-ok)]">{t("evalBench.identicalTag")}</span>
                ) : compareResult.diffSummary.firstDiffSnippet ? (
                  <span className="max-w-xs truncate font-mono text-[10.5px] text-[var(--status-warn)]">
                    {t("evalBench.firstDiffPrefix")}{compareResult.diffSummary.firstDiffSnippet}
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => void handleCopyMarkdown()}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  {copiedMarkdown ? <Check className="h-3 w-3 text-[var(--status-ok)]" /> : <Copy className="h-3 w-3" />}
                  <span>{t(copiedMarkdown ? "evalBench.copiedMarkdownBtn" : "evalBench.copyMarkdownBtn")}</span>
                </button>
              </div>
            </div>

            <div data-testid="compare-results-grid" className="grid grid-cols-1 gap-2.5 @[640px]:grid-cols-2">
              {compareResult.results.map((entry) => {
                const isFastestTtft = winners.ttft === entry.targetKey;
                const isHighestSpeed = winners.speed === entry.targetKey;
                const isLowestCost = winners.cost === entry.targetKey;
                return (
                  <article key={entry.targetKey} data-testid={`compare-result-card-${entry.provider}-${entry.model}`} className="flex min-w-0 flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[12px] font-semibold text-[var(--text-primary)]">{entry.targetKey}</span>
                      <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${entry.ok ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]" : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"}`}>
                        {entry.ok ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}
                        <span>{entry.ok ? t("evalBench.statusOk") : t("evalBench.statusFailed")}</span>
                      </span>
                    </div>

                    {(isFastestTtft || isHighestSpeed || isLowestCost) && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {isFastestTtft && <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-ok)]"><Award className="h-2.5 w-2.5" />{t("evalBench.badgeFastestTtft")}</span>}
                        {isHighestSpeed && <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--accent-primary)]"><Award className="h-2.5 w-2.5" />{t("evalBench.badgeHighestSpeed")}</span>}
                        {isLowestCost && <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-warn)]"><Award className="h-2.5 w-2.5" />{t("evalBench.badgeLowestCost")}</span>}
                      </div>
                    )}

                    <div className="mt-2 grid grid-cols-3 gap-1.5 font-mono text-[10.5px] tabular-nums">
                      {(
                        [
                          [t("evalBench.metricTtft"), typeof entry.ttftMs === "number" && Number.isFinite(entry.ttftMs) ? `${entry.ttftMs}ms` : "-", isFastestTtft],
                          [t("evalBench.metricSpeed"), typeof entry.tokensPerSec === "number" && Number.isFinite(entry.tokensPerSec) ? `${entry.tokensPerSec} tok/s` : "-", isHighestSpeed],
                          [t("evalBench.metricUsd"), typeof entry.estimatedUsd === "number" && Number.isFinite(entry.estimatedUsd) ? `$${entry.estimatedUsd.toFixed(5)}` : "-", isLowestCost]
                        ] as const
                      ).map(([label, val, highlight]) => (
                        <div key={label} className={`rounded px-2 py-1 ${highlight ? "border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)]/50" : "bg-[var(--bg-surface)]"}`}>
                          <div className="text-[9.5px] text-[var(--text-muted)]">{label}</div>
                          <div className="font-medium text-[var(--text-primary)]">{val}</div>
                        </div>
                      ))}
                    </div>

                    <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
                      <span>{t("evalBench.metricTotalMs")}: {typeof entry.totalMs === "number" ? entry.totalMs : 0}ms · {typeof entry.outputTokens === "number" ? entry.outputTokens : 0} tok</span>
                      {entry.ok && entry.diffFromBaseline && <span>{t("evalBench.metricOverlap")}: {entry.diffFromBaseline.wordOverlapPct}%</span>}
                    </div>

                    {entry.error ? (
                      <p className="mt-2 break-words rounded-md border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] p-2 font-mono text-[11px] text-[var(--status-danger)]">
                        {stripAnsiEscapes(entry.error)}
                      </p>
                    ) : (
                      <pre className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        {entry.output}
                      </pre>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </section>

      <TaskBenchmarkPanel
        key={effectiveCwd}
        cwd={effectiveCwd || ""}
        locale={locale}
        targets={allCandidates.filter((item) => selectedKeys.includes(toTargetKey(item)))}
      />

      <EvalBenchSuitesSection
        benchSnapshot={benchSnapshot}
        benchLoading={benchLoading}
        benchError={benchError}
        t={t}
        onLoadBench={(runLive) => void loadBench(runLive)}
      />
    </div>
  );
};
