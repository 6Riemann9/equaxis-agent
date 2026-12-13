import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, CheckCircle2, Copy, FlaskConical, Loader2, Play, RotateCcw, Square, Trash2 } from "lucide-react";
import type { TaskBenchRequest, TaskBenchSnapshot, TaskBenchTarget, TaskBenchIssue, TaskBenchStage } from "@shared/protocol";
import { stripAnsiEscapes } from "@shared/session-naming";
import { getDesktopClient } from "../../lib/client";
import { type Locale, useT } from "../../lib/i18n";
import { EquaxisSelect } from "../ui/EquaxisSelect";

const stages = {
  reference: "evalBench.reference",
  solving: "evalBench.solving",
  grading: "evalBench.grading",
  queued: "evalBench.queued",
  passed: "evalBench.passed",
  failed: "evalBench.failed",
  infra: "evalBench.infra",
  cancelled: "evalBench.cancelled"
} as const satisfies Record<TaskBenchStage, string>;

const issues = {
  image: "evalBench.imageError",
  docker: "evalBench.dockerError",
  baseline: "evalBench.invalidBaseline",
  reference: "evalBench.invalidGold",
  model: "evalBench.modelError",
  mismatch: "evalBench.mismatch",
  answer: "evalBench.answerError"
} as const satisfies Record<TaskBenchIssue, string>;

const TERMINAL_STAGES: readonly TaskBenchStage[] = ["passed", "failed", "infra", "cancelled"];
const ACTIVE_STAGES: readonly TaskBenchStage[] = ["queued", "reference", "solving", "grading"];

type StageFilter = "all" | "passed" | "failed" | "infra" | "running";

const button =
  "inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50";
const primaryButton =
  "inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50";
const field =
  "rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]";
const sample = JSON.stringify(
  [
    {
      prompt: "Return the absolute value of an integer.",
      starter: "def solve(n): return n",
      reference: "def solve(n): return abs(n)",
      examples: [{ args: [-2], expected: 2 }],
      target: [{ args: [-4], expected: 4 }],
      regressions: [{ args: [2], expected: 2 }]
    }
  ],
  null,
  2
);

type ImportValidation =
  | { state: "empty" }
  | { state: "valid"; count: number }
  | { state: "syntax-error"; detail: string }
  | { state: "shape-error" };

/** 校验用户粘贴的隔离任务 JSON 结构，提前给出即时反馈 */
function validateImportJson(raw: string): ImportValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { state: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { state: "syntax-error", detail: err instanceof Error ? err.message : String(err) };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { state: "shape-error" };
  const validShape = parsed.every((item) => {
    if (!item || typeof item !== "object") return false;
    const obj = item as Record<string, unknown>;
    return (
      typeof obj.prompt === "string" &&
      obj.prompt.trim().length > 0 &&
      typeof obj.starter === "string" &&
      typeof obj.reference === "string" &&
      Array.isArray(obj.examples) &&
      Array.isArray(obj.target) &&
      obj.target.length > 0 &&
      Array.isArray(obj.regressions)
    );
  });
  return validShape ? { state: "valid", count: parsed.length } : { state: "shape-error" };
}

function stageBadgeClass(stage: TaskBenchStage): string {
  if (stage === "passed") {
    return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
  if (stage === "infra" || stage === "failed") {
    return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  }
  if (stage === "reference" || stage === "solving" || stage === "grading") {
    return "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]";
  }
  return "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
}

export function reportForClipboard(snapshot: TaskBenchSnapshot) {
  const labels = new Map<string, string>();
  const rows = snapshot.rows.map(({ provider, model, ...result }) => {
    const key = JSON.stringify([provider, model]);
    if (!labels.has(key)) labels.set(key, "M" + (labels.size + 1));
    return { ...result, model: labels.get(key) };
  });
  return JSON.stringify({ ...snapshot, rows }, null, 2);
}

/** 隔离容器编码任务评测面板：支持内置回归集与 JSON 导入、实时进度与状态过滤 */
export function TaskBenchmarkPanel({
  cwd,
  targets,
  locale
}: {
  cwd: string;
  targets: TaskBenchTarget[];
  locale: Locale;
}) {
  const t = useT(locale);
  const api = getDesktopClient();
  const [suite, setSuite] = useState<"built-in" | "import">("built-in");
  const [json, setJson] = useState("");
  const [parallel, setParallel] = useState(2);
  const [snapshot, setSnapshot] = useState<TaskBenchSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");
  const revision = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!cwd) return;
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const version = revision.current;
      try {
        const result = await api.taskBench({ action: "status", cwd });
        if (!done && version === revision.current) setSnapshot(result);
      } catch (err) {
        if (!done && version === revision.current) {
          const detail = stripAnsiEscapes(err instanceof Error ? err.message : String(err)).trim();
          setErrorMessage(detail || t("evalBench.taskError"));
        }
      }
      if (!done) timer = setTimeout(() => void poll(), snapshot?.running ? 750 : 5000);
    };
    void poll();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [api, cwd, snapshot?.running, t]);

  async function send(request: TaskBenchRequest) {
    setPending(true);
    setCopied(false);
    setErrorMessage(null);
    revision.current++;
    try {
      setSnapshot(await api.taskBench(request));
    } catch (err) {
      const detail = stripAnsiEscapes(err instanceof Error ? err.message : String(err)).trim();
      setErrorMessage(detail || t("evalBench.taskError"));
    } finally {
      revision.current++;
      setPending(false);
    }
  }

  const importValidation = useMemo(() => validateImportJson(json), [json]);
  const locked = pending || Boolean(snapshot?.running);

  const suiteOptions = useMemo(
    () => [
      { value: "built-in" as const, label: t("evalBench.builtin") },
      { value: "import" as const, label: t("evalBench.import") }
    ],
    [t]
  );

  const concurrencyOptions = useMemo(
    () =>
      (["1", "2", "3", "4"] as const).map((n) => ({
        value: n,
        label: n
      })),
    []
  );

  const stats = useMemo(() => {
    const rows = snapshot?.rows ?? [];
    const total = rows.length;
    const done = rows.filter((r) => TERMINAL_STAGES.includes(r.stage)).length;
    const passed = rows.filter((r) => r.stage === "passed").length;
    const failed = rows.filter((r) => r.stage === "failed").length;
    const infra = rows.filter((r) => r.stage === "infra").length;
    const running = rows.filter((r) => ACTIVE_STAGES.includes(r.stage)).length;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return { total, done, passed, failed, infra, running, pct };
  }, [snapshot]);

  const matchesFilter = (stage: TaskBenchStage) => {
    if (stageFilter === "all") return true;
    if (stageFilter === "running") return ACTIVE_STAGES.includes(stage);
    return stage === stageFilter;
  };

  const handleCopyReport = async () => {
    if (!snapshot) return;
    try {
      await navigator.clipboard.writeText(reportForClipboard(snapshot));
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      const detail = stripAnsiEscapes(err instanceof Error ? err.message : String(err)).trim();
      setErrorMessage(detail || t("evalBench.taskError"));
    }
  };

  const canStart =
    Boolean(cwd) &&
    !pending &&
    targets.length > 0 &&
    (suite === "built-in" || importValidation.state === "valid");

  const filteredRowCount = snapshot ? snapshot.rows.filter((r) => matchesFilter(r.stage)).length : 0;

  return (
    <section
      data-testid="task-benchmark"
      className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-4 text-[var(--text-primary)]"
    >
      <div className="space-y-1">
        <h3 className="flex items-center gap-2 text-[13.5px] font-semibold">
          <FlaskConical className="h-4 w-4 text-[var(--accent-primary)]" />
          <span>{t("evalBench.tasks")}</span>
        </h3>
        <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
          {t("evalBench.taskHint")}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <EquaxisSelect
          size="sm"
          disabled={locked}
          value={suite}
          options={suiteOptions}
          ariaLabel={t("evalBench.suiteSelectAria")}
          dataTestId="task-bench-suite-select"
          onChange={(next) => setSuite(next)}
          className="min-w-[168px]"
        />
        <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
          <span>{t("evalBench.concurrency")}</span>
          <EquaxisSelect
            size="sm"
            mono
            disabled={locked}
            value={String(snapshot?.running ? snapshot.concurrency : parallel) as "1" | "2" | "3" | "4"}
            options={concurrencyOptions}
            ariaLabel={t("evalBench.concurrencySelectAria")}
            dataTestId="task-bench-concurrency-select"
            onChange={(next) => setParallel(Number(next))}
            className="w-16"
          />
        </div>
        {snapshot?.running ? (
          <button
            className={button}
            type="button"
            disabled={pending}
            onClick={() => void send({ cwd, action: "stop", id: snapshot.id })}
          >
            <Square size={13} />
            <span>{t("evalBench.stop")}</span>
          </button>
        ) : (
          <button
            className={primaryButton}
            type="button"
            disabled={!canStart}
            onClick={() =>
              void send({
                cwd,
                action: "start",
                suite,
                targets,
                concurrency: parallel,
                json: suite === "import" ? json : undefined
              })
            }
          >
            <Play size={13} />
            <span>{t("evalBench.start", { n: targets.length })}</span>
          </button>
        )}
      </div>

      {suite === "import" && (
        <div className="space-y-2">
          <label className="block text-xs text-[var(--text-secondary)]">
            {t("evalBench.importHint")}
            <textarea
              rows={6}
              maxLength={256000}
              className={`${field} mt-2 block w-full font-mono`}
              value={json}
              disabled={locked}
              onChange={(e) => setJson(e.target.value)}
              placeholder={sample}
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                className={button}
                type="button"
                disabled={locked || Boolean(json)}
                onClick={() => setJson(sample)}
              >
                {t("evalBench.example")}
              </button>
              {json && (
                <button
                  className={button}
                  type="button"
                  disabled={locked}
                  onClick={() => setJson("")}
                >
                  <Trash2 size={12} />
                  <span>{t("evalBench.clearJsonBtn")}</span>
                </button>
              )}
            </div>
            {importValidation.state === "valid" && (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[11px] text-[var(--status-ok)]">
                <CheckCircle2 className="h-3 w-3" />
                {t("evalBench.taskImportValid", { count: importValidation.count })}
              </span>
            )}
            {importValidation.state === "syntax-error" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 py-0.5 text-[11px] text-[var(--status-danger)]">
                <AlertCircle className="h-3 w-3 shrink-0" />
                <span>{t("evalBench.taskImportInvalidJson", { detail: importValidation.detail })}</span>
              </span>
            )}
            {importValidation.state === "shape-error" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2 py-0.5 text-[11px] text-[var(--status-warn)]">
                <AlertCircle className="h-3 w-3 shrink-0" />
                <span>{t("evalBench.taskImportInvalidShape")}</span>
              </span>
            )}
          </div>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-xs text-[var(--status-danger)]"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
        </div>
      )}

      {snapshot && (
        <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
          {/* 实时状态汇总与进度条 */}
          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
            <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                {snapshot.running && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-primary)]" />}
                <span className="font-medium text-[var(--text-primary)]">
                  {t("evalBench.progress", { done: stats.done, total: stats.total })}
                </span>
                <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {t("evalBench.concurrency")} {snapshot.concurrency}
                </span>
              </div>
              <span className="font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                {snapshot.tokens.toLocaleString()} Tokens
                {snapshot.costUsd !== null ? ` · ≈ $${snapshot.costUsd.toFixed(6)}` : ""}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
              <div
                className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-300"
                style={{ width: `${stats.pct}%` }}
              />
            </div>

            {/* 状态过滤胶囊 */}
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {(
                [
                  ["all", t("evalBench.taskFilterAll", { count: stats.total }), true],
                  ["passed", t("evalBench.taskFilterPassed", { count: stats.passed }), stats.passed > 0],
                  ["failed", t("evalBench.taskFilterFailed", { count: stats.failed }), stats.failed > 0],
                  ["infra", t("evalBench.taskFilterInfra", { count: stats.infra }), stats.infra > 0],
                  ["running", t("evalBench.taskFilterRunning", { count: stats.running }), stats.running > 0]
                ] as const
              )
                .filter(([, , visible]) => visible)
                .map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStageFilter(key)}
                    className={`rounded-full border px-2 py-0.5 text-[10.5px] transition-colors ${
                      stageFilter === key
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
            </div>
          </div>

          {filteredRowCount === 0 ? (
            <p className="rounded-lg border border-dashed border-[var(--border-subtle)] py-4 text-center text-xs text-[var(--text-muted)]">
              {t("evalBench.taskEmptyFilter")}
            </p>
          ) : (
            (["regression", "unseen"] as const).map((cohort) => {
              const rows = snapshot.rows.filter((r) => r.cohort === cohort && matchesFilter(r.stage));
              if (!rows.length) return null;
              return (
                <div key={cohort} className="space-y-1.5">
                  <h4 className="text-xs font-semibold text-[var(--text-secondary)]">
                    {t(cohort === "unseen" ? "evalBench.unseen" : "evalBench.regression")}
                  </h4>
                  <ul className="max-h-80 divide-y divide-[var(--border-subtle)] overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 text-xs">
                    {rows.map((r) => (
                      <li
                        key={JSON.stringify([r.task, r.provider, r.model])}
                        className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                      >
                        <div className="min-w-0 flex-1 basis-52 [overflow-wrap:anywhere]">
                          <p className="font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                            #{r.task} · {r.provider}/{r.model}
                          </p>
                          <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                            {t("evalBench.scores", {
                              hit: r.target ?? "–",
                              n: r.targetCount,
                              reg: r.regressions ?? "–",
                              m: r.regressionCount,
                              eg: r.examples ?? "–",
                              k: r.exampleCount
                            })}
                          </p>
                          {r.issue && (
                            <p className="mt-1 text-[11px] text-[var(--status-warn)]">
                              {t(issues[r.issue])}
                            </p>
                          )}
                        </div>
                        <div className="text-right">
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${stageBadgeClass(r.stage)}`}
                          >
                            {t(stages[r.stage])}
                          </span>
                          <p className="mt-1 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                            {r.calls.reduce((n, c) => n + c.tokens, 0).toLocaleString()} Tokens
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })
          )}

          <div className="flex flex-wrap gap-2">
            {snapshot.rows.some((r) => r.stage === "infra") && (
              <button
                type="button"
                disabled={locked}
                className={button}
                onClick={() => void send({ cwd, action: "retry", id: snapshot.id })}
              >
                <RotateCcw size={13} />
                <span>{t("evalBench.retry")}</span>
              </button>
            )}
            <button type="button" className={button} onClick={() => void handleCopyReport()}>
              {copied ? <Check size={13} className="text-[var(--status-ok)]" /> : <Copy size={13} />}
              <span>{t(copied ? "evalBench.copied" : "evalBench.export")}</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
