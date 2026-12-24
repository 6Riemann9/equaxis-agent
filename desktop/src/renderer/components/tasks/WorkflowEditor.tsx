import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Blocks,
  Bug,
  CheckCircle2,
  ChevronRight,
  Clipboard,
  CodeXml,
  Copy,
  CornerDownLeft,
  Download,
  FileText,
  FlaskConical,
  GitBranch,
  History,
  Loader2,
  PauseCircle,
  Play,
  Plus,
  RotateCcw,
  Search,
  Sliders,
  Sparkles,
  TableProperties,
  Terminal,
  Trash2,
  Upload,
  Workflow as WorkflowIcon
} from "lucide-react";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import { formatCompactRelativeAge } from "../../lib/sidebar-projects";
import { appendWorkflow } from "../../lib/task-center";
import {
  appendWorkflowHistory,
  buildDefaultInputValues,
  compileWorkflowPipeline,
  compileWorkflowToSinglePrompt,
  createBlankWorkflow,
  duplicateWorkflow,
  exportWorkflowJson,
  importWorkflowJson,
  launchWorkflowPipeline,
  loadWorkflowDefinitions,
  loadWorkflowHistory,
  saveWorkflowDefinitions,
  validateWorkflowRun,
  type WorkflowDefinition,
  type WorkflowIconKey,
  type WorkflowRunRecord,
  type WorkflowStepKind
} from "../../lib/workflow-engine";
import { createBuiltinWorkflows, WORKFLOW_UI_COPY } from "../../lib/workflow-presets";
import { useDesktopStore } from "../../store/useDesktopStore";
import { WorkflowStageBuilder } from "./WorkflowStageBuilder";

type Notice = { text: string; tone: "ok" | "warn" } | null;

const secondaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-45";

function renderWorkflowIcon(icon: WorkflowIconKey) {
  switch (icon) {
    case "develop":
      return <CodeXml aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "refactor":
      return <Blocks aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "debug":
      return <Bug aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "test":
      return <FlaskConical aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "research":
      return <Search aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "writing":
      return <FileText aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "data":
      return <TableProperties aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    case "rsi":
      return <Sparkles aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
    default:
      return <WorkflowIcon aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />;
  }
}

function stepKindTone(kind: WorkflowStepKind): string {
  switch (kind) {
    case "plan":
      return "border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] text-[var(--accent-primary)]";
    case "implement":
      return "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]";
    case "verify":
      return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "review":
      return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]";
  }
}

function formatCopy(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => String(params[key] ?? ""));
}

/** 可执行多阶段工程工作流编排与调度台 */
export function WorkflowEditor() {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const activeSession = useMemo(
    () => sessions.find((item) => item.id === activeSessionId),
    [sessions, activeSessionId]
  );
  const copy = WORKFLOW_UI_COPY[locale];

  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>(() => loadWorkflowDefinitions(locale));
  const [selectedId, setSelectedId] = useState<string>(() => workflows[0]?.id ?? "develop");
  const [mode, setMode] = useState<"run" | "edit">("run");
  const [valuesByWorkflow, setValuesByWorkflow] = useState<Record<string, Record<string, string>>>(() => {
    const map: Record<string, Record<string, string>> = {};
    for (const wf of workflows) map[wf.id] = buildDefaultInputValues(wf);
    return map;
  });
  const [targetMode, setTargetMode] = useState<"new-session" | "current-session">("new-session");
  const [isolatedWorktree, setIsolatedWorktree] = useState(false);
  const [pauseAfterFirst, setPauseAfterFirst] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [history, setHistory] = useState<WorkflowRunRecord[]>(() => loadWorkflowHistory());

  const current = useMemo(
    () => workflows.find((w) => w.id === selectedId) ?? workflows[0],
    [workflows, selectedId]
  );

  const currentValues = useMemo(() => {
    if (!current) return {};
    return { ...buildDefaultInputValues(current), ...(valuesByWorkflow[current.id] ?? {}) };
  }, [current, valuesByWorkflow]);

  const compiledSteps = useMemo(
    () => (current ? compileWorkflowPipeline(current, currentValues, locale) : []),
    [current, currentValues, locale]
  );

  const kindLabel = (kind: WorkflowStepKind) => {
    if (kind === "plan") return copy.kindPlan;
    if (kind === "implement") return copy.kindImplement;
    if (kind === "verify") return copy.kindVerify;
    if (kind === "review") return copy.kindReview;
    return copy.kindCustom;
  };

  const persistAll = (nextList: WorkflowDefinition[], feedback?: string) => {
    setWorkflows(nextList);
    saveWorkflowDefinitions(locale, nextList);
    if (feedback) setNotice({ text: feedback, tone: "ok" });
  };

  const updateCurrentWorkflow = (updated: WorkflowDefinition) => {
    setWorkflows((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
    setNotice(null);
  };

  const handleSaveCurrent = () => {
    if (!current) return;
    const stamped: WorkflowDefinition = { ...current, updatedAt: new Date().toISOString() };
    const nextList = workflows.map((w) => (w.id === stamped.id ? stamped : w));
    persistAll(nextList, copy.savedNotice);
  };

  const handleCreateWorkflow = () => {
    const created = createBlankWorkflow(locale);
    const nextList = [...workflows, created];
    persistAll(nextList);
    setSelectedId(created.id);
    setValuesByWorkflow((prev) => ({ ...prev, [created.id]: buildDefaultInputValues(created) }));
    setMode("edit");
    setNotice(null);
  };

  const handleDuplicate = () => {
    if (!current) return;
    const cloned = duplicateWorkflow(current, locale);
    const nextList = [...workflows, cloned];
    persistAll(nextList, copy.savedNotice);
    setSelectedId(cloned.id);
    setValuesByWorkflow((prev) => ({ ...prev, [cloned.id]: buildDefaultInputValues(cloned) }));
    setMode("edit");
  };

  const handleDeleteCurrent = () => {
    if (!current || current.builtin) return;
    const nextList = workflows.filter((w) => w.id !== current.id);
    persistAll(nextList, copy.deletedNotice);
    setSelectedId(nextList[0]?.id ?? "develop");
    setMode("run");
  };

  const handleResetBuiltin = () => {
    if (!current || !current.builtin) return;
    const fresh = createBuiltinWorkflows(locale).find((b) => b.id === current.id);
    if (!fresh) return;
    const nextList = workflows.map((w) => (w.id === fresh.id ? fresh : w));
    persistAll(nextList, copy.resetNotice);
    setValuesByWorkflow((prev) => ({ ...prev, [fresh.id]: buildDefaultInputValues(fresh) }));
  };

  const handleExportJson = async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(exportWorkflowJson(current));
      setNotice({ text: copy.exportedNotice, tone: "ok" });
    } catch {
      setNotice({ text: copy.launchFailed, tone: "warn" });
    }
  };

  const handleImportJson = () => {
    const parsed = importWorkflowJson(importText);
    if (!parsed) {
      setNotice({ text: copy.importInvalid, tone: "warn" });
      return;
    }
    const nextList = [...workflows, parsed];
    persistAll(nextList, copy.importedNotice);
    setSelectedId(parsed.id);
    setValuesByWorkflow((prev) => ({ ...prev, [parsed.id]: buildDefaultInputValues(parsed) }));
    setImportText("");
    setImportOpen(false);
    setMode("run");
  };

  const handleLaunch = async () => {
    if (!current || launching) return;
    const check = validateWorkflowRun(current, currentValues);
    if (!check.ok) {
      setNotice({
        text:
          check.reason === "no-steps"
            ? copy.noEnabledSteps
            : formatCopy(copy.missingRequired, { fields: check.missingFields.join(", ") }),
        tone: "warn"
      });
      return;
    }

    setLaunching(true);
    setNotice(null);
    try {
      const store = useDesktopStore.getState();
      const targetCwd = targetMode === "current-session" ? activeSession?.cwd || cwd : cwd;
      const result = await launchWorkflowPipeline(store, current, currentValues, {
        target: targetMode,
        cwd: targetCwd,
        session: activeSession,
        isolatedWorktree: targetMode === "new-session" && isolatedWorktree,
        pauseAfterFirst,
        locale
      });
      if (!result.ok) {
        const msg =
          result.reason === "missing-required"
            ? formatCopy(copy.missingRequired, { fields: (result.missingFields ?? []).join(", ") })
            : result.reason === "no-steps"
              ? copy.noEnabledSteps
              : result.reason === "no-session"
                ? copy.noTargetSession
                : copy.launchFailed;
        setNotice({ text: msg, tone: "warn" });
        return;
      }

      const record: WorkflowRunRecord = {
        id: `run-${Date.now().toString(36)}`,
        workflowId: current.id,
        workflowName: current.name,
        sessionId: result.sessionId ?? "",
        cwd: targetCwd,
        stepCount: result.stepCount ?? compiledSteps.length,
        gated: Boolean(result.gated),
        isolatedWorktree: targetMode === "new-session" && isolatedWorktree,
        values: { ...currentValues },
        launchedAt: new Date().toISOString()
      };
      setHistory(appendWorkflowHistory(record));
      setNotice({
        text: formatCopy(copy.launchedNotice, {
          steps: record.stepCount,
          gated: record.gated ? ` · ${copy.gateBadge}` : ""
        }),
        tone: "ok"
      });
    } catch {
      setNotice({ text: copy.launchFailed, tone: "warn" });
    } finally {
      setLaunching(false);
    }
  };

  const handleAppendDraft = () => {
    if (!current) return;
    const text = compileWorkflowToSinglePrompt(current, currentValues, locale);
    if (!text.trim()) {
      setNotice({ text: copy.noEnabledSteps, tone: "warn" });
      return;
    }
    if (appendWorkflow(useDesktopStore.getState(), activeSession, cwd, text)) {
      setNotice({ text: copy.draftAdded, tone: "ok" });
    } else {
      setNotice({ text: copy.noTargetSession, tone: "warn" });
    }
  };

  const handleCopyMerged = async () => {
    if (!current) return;
    const text = compileWorkflowToSinglePrompt(current, currentValues, locale);
    if (!text.trim()) {
      setNotice({ text: copy.noEnabledSteps, tone: "warn" });
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ text: copy.copiedNotice, tone: "ok" });
    } catch {
      setNotice({ text: copy.launchFailed, tone: "warn" });
    }
  };

  const handleJumpHistorySession = async (record: WorkflowRunRecord) => {
    const store = useDesktopStore.getState();
    const target = store.sessions.find((s) => s.id === record.sessionId);
    if (target) {
      await store.selectSession(target);
      store.setSidebarView("sessions");
    } else {
      setNotice({ text: copy.noTargetSession, tone: "warn" });
    }
  };

  if (!current) return null;

  return (
    <div data-testid="workflow-workbench" className="space-y-4">
      {/* 顶部流水线库与新建/导入栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
          {copy.libraryTitle} ({workflows.length})
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className={secondaryBtn} onClick={() => setImportOpen((v) => !v)}>
            <Upload aria-hidden className="h-3.5 w-3.5" />
            <span>{copy.importJson}</span>
          </button>
          <button
            type="button"
            data-testid="workflow-new-btn"
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)] hover:text-[var(--accent-ink)]"
            onClick={handleCreateWorkflow}
          >
            <Plus aria-hidden className="h-3.5 w-3.5" />
            <span>{copy.newWorkflow}</span>
          </button>
        </div>
      </div>

      {importOpen && (
        <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <textarea
            rows={4}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={copy.importPlaceholder}
            aria-label={copy.importJson}
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <div className="flex justify-end gap-2">
            <button type="button" className={secondaryBtn} onClick={() => setImportOpen(false)}>
              {copy.cancelBtn}
            </button>
            <button
              type="button"
              disabled={!importText.trim()}
              onClick={handleImportJson}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-ink)] disabled:opacity-45"
            >
              {copy.importApply}
            </button>
          </div>
        </div>
      )}

      {/* 工作流选择网格 */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {workflows.map((wf) => {
          const active = wf.id === current.id;
          const enabledCount = wf.steps.filter((s) => s.enabled).length;
          return (
            <button
              key={wf.id}
              type="button"
              data-testid={`workflow-card-${wf.id}`}
              aria-pressed={active}
              onClick={() => {
                setSelectedId(wf.id);
                setNotice(null);
              }}
              className={`flex flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors ${
                active
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-2">
                  {renderWorkflowIcon(wf.icon)}
                  <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">{wf.name}</span>
                </span>
                <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {wf.builtin ? copy.builtinTag : copy.customTag}
                </span>
              </div>
              <p className="line-clamp-2 text-[11.5px] leading-snug text-[var(--text-secondary)]">
                {wf.description}
              </p>
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {formatCopy(copy.stepsCount, { enabled: enabledCount, total: wf.steps.length })}
              </span>
            </button>
          );
        })}
      </div>

      {/* 主工作区 */}
      <div className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        {/* 头部：流程预览图 + 模式切换 + 模板操作 */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {renderWorkflowIcon(current.icon)}
              <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">{current.name}</h3>
            </div>
            {current.description && (
              <p className="text-xs text-[var(--text-secondary)]">{current.description}</p>
            )}
            {/* 可视化多阶段流程图 */}
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {current.steps.map((step, index) => (
                <React.Fragment key={step.id}>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
                      step.enabled
                        ? stepKindTone(step.kind)
                        : "border-dashed border-[var(--border-subtle)] text-[var(--text-muted)] line-through opacity-60"
                    }`}
                  >
                    <span className="font-mono text-[10px] opacity-80">{index + 1}.</span>
                    <span>{step.title}</span>
                    {step.verifyCommand?.trim() && <Terminal className="h-2.5 w-2.5" aria-hidden />}
                    {step.pauseBefore && <PauseCircle className="h-2.5 w-2.5" aria-hidden />}
                  </span>
                  {index < current.steps.length - 1 && (
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden />
                  )}
                </React.Fragment>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
              <button
                type="button"
                data-testid="workflow-mode-run"
                aria-pressed={mode === "run"}
                onClick={() => setMode("run")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                  mode === "run"
                    ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Play className="h-3 w-3" />
                <span>{copy.modeRun}</span>
              </button>
              <button
                type="button"
                data-testid="workflow-mode-edit"
                aria-pressed={mode === "edit"}
                onClick={() => setMode("edit")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                  mode === "edit"
                    ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Sliders className="h-3 w-3" />
                <span>{copy.modeEdit}</span>
              </button>
            </div>

            <button type="button" className={secondaryBtn} onClick={handleDuplicate}>
              <Copy aria-hidden className="h-3.5 w-3.5" />
              <span>{copy.duplicate}</span>
            </button>
            <button type="button" className={secondaryBtn} onClick={() => void handleExportJson()}>
              <Download aria-hidden className="h-3.5 w-3.5" />
              <span>{copy.exportJson}</span>
            </button>
            {current.builtin ? (
              <button type="button" className={secondaryBtn} onClick={handleResetBuiltin}>
                <RotateCcw aria-hidden className="h-3.5 w-3.5" />
                <span>{copy.resetBuiltin}</span>
              </button>
            ) : (
              <button
                type="button"
                className={`${secondaryBtn} border-[var(--status-danger)]/35 text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)]`}
                onClick={handleDeleteCurrent}
              >
                <Trash2 aria-hidden className="h-3.5 w-3.5" />
                <span>{copy.deleteWorkflow}</span>
              </button>
            )}
          </div>
        </div>

        {mode === "edit" ? (
          <WorkflowStageBuilder
            workflow={current}
            copy={copy}
            onChange={updateCurrentWorkflow}
            onSave={handleSaveCurrent}
          />
        ) : (
          <div className="space-y-4">
            {/* 运行参数填槽 */}
            <div className="space-y-2.5">
              <h4 className="text-xs font-semibold text-[var(--text-primary)]">{copy.inputsSection}</h4>
              {current.inputs.length === 0 ? (
                <p className="text-xs text-[var(--text-secondary)]">{copy.noInputsHint}</p>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {current.inputs.map((field) => (
                    <label
                      key={field.key}
                      className={`space-y-1 text-xs ${field.required ? "sm:col-span-2" : ""}`}
                    >
                      <span className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                        <span>{field.label}</span>
                        <code className="rounded bg-[var(--bg-canvas)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {`{{${field.key}}}`}
                        </code>
                        {field.required && (
                          <span className="text-[10.5px] font-semibold text-[var(--status-warn)]">
                            * {copy.requiredTag}
                          </span>
                        )}
                      </span>
                      <input
                        data-testid={`workflow-input-${field.key}`}
                        value={currentValues[field.key] ?? ""}
                        placeholder={field.placeholder ?? ""}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setValuesByWorkflow((prev) => ({
                            ...prev,
                            [current.id]: { ...(prev[current.id] ?? {}), [field.key]: nextVal }
                          }));
                          setNotice(null);
                        }}
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>

            {/* 执行策略：新建会话/当前会话 + Worktree 隔离 + 阶段门控 */}
            <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-[var(--text-secondary)]">{copy.runTargetLabel}:</span>
                <button
                  type="button"
                  aria-pressed={targetMode === "new-session"}
                  onClick={() => setTargetMode("new-session")}
                  className={`rounded-full border px-2.5 py-1 transition-colors ${
                    targetMode === "new-session"
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                  }`}
                >
                  {copy.targetNewSession}
                </button>
                <button
                  type="button"
                  aria-pressed={targetMode === "current-session"}
                  onClick={() => setTargetMode("current-session")}
                  className={`rounded-full border px-2.5 py-1 transition-colors ${
                    targetMode === "current-session"
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                  }`}
                >
                  {copy.targetCurrentSession}
                </button>
                <span className="ml-auto truncate font-mono text-[11px] text-[var(--text-muted)]" title={activeSession?.cwd || cwd}>
                  {targetMode === "current-session" && activeSession
                    ? `${resolveSessionDisplayTitle(activeSession)} · ${activeSession.cwd}`
                    : cwd}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-4">
                {targetMode === "new-session" && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--text-primary)]" title={copy.isolatedWorktreeHint}>
                    <input
                      type="checkbox"
                      checked={isolatedWorktree}
                      onChange={(e) => setIsolatedWorktree(e.target.checked)}
                    />
                    <GitBranch className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span>{copy.isolatedWorktree}</span>
                  </label>
                )}
                {compiledSteps.length > 1 && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--text-primary)]" title={copy.stepGateHint}>
                    <input
                      type="checkbox"
                      checked={pauseAfterFirst}
                      onChange={(e) => setPauseAfterFirst(e.target.checked)}
                    />
                    <PauseCircle className="h-3.5 w-3.5 text-[var(--status-warn)]" />
                    <span>{copy.stepGate}</span>
                  </label>
                )}
              </div>

              <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">{copy.autoAdvanceHint}</p>
            </div>

            {/* 实时编译多阶段预览 */}
            <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-3">
              <summary className="cursor-pointer select-none text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                {copy.previewTitle} ({compiledSteps.length})
              </summary>
              <div className="mt-2.5 space-y-2">
                {compiledSteps.map((step) => (
                  <div
                    key={step.id}
                    className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${stepKindTone(step.kind)}`}>
                        {step.index}/{step.total} · {kindLabel(step.kind)}
                      </span>
                      <strong className="text-[var(--text-primary)]">{step.title}</strong>
                      {step.verifyCommand && (
                        <span className="inline-flex items-center gap-1 rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                          <Terminal className="h-2.5 w-2.5" />
                          {step.verifyCommand}
                        </span>
                      )}
                      {step.pauseBefore && (
                        <span className="inline-flex items-center gap-1 rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] text-[var(--status-warn)]">
                          <PauseCircle className="h-2.5 w-2.5" />
                          {copy.gateBadge}
                        </span>
                      )}
                    </div>
                    <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {step.prompt}
                    </pre>
                  </div>
                ))}
              </div>
            </details>

            {/* 主执行操作区 */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="workflow-launch-btn"
                disabled={launching || compiledSteps.length === 0 || !cwd}
                onClick={() => void handleLaunch()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-2 text-xs font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                {launching ? (
                  <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play aria-hidden className="h-3.5 w-3.5" />
                )}
                <span>
                  {launching
                    ? copy.launchingBtn
                    : formatCopy(copy.launchBtn, { count: compiledSteps.length })}
                </span>
              </button>

              <button
                type="button"
                disabled={compiledSteps.length === 0}
                className={secondaryBtn}
                onClick={handleAppendDraft}
              >
                <CornerDownLeft aria-hidden className="h-3.5 w-3.5" />
                <span>{copy.appendDraftBtn}</span>
              </button>

              <button
                type="button"
                disabled={compiledSteps.length === 0}
                className={secondaryBtn}
                onClick={() => void handleCopyMerged()}
              >
                <Clipboard aria-hidden className="h-3.5 w-3.5" />
                <span>{copy.copyMergedBtn}</span>
              </button>
            </div>
          </div>
        )}

        {notice && (
          <p
            role="status"
            className={`inline-flex items-center gap-1.5 text-xs font-medium ${
              notice.tone === "ok" ? "text-[var(--status-ok)]" : "text-[var(--status-warn)]"
            }`}
          >
            {notice.tone === "ok" ? (
              <CheckCircle2 aria-hidden className="h-3.5 w-3.5" />
            ) : (
              <AlertCircle aria-hidden className="h-3.5 w-3.5" />
            )}
            <span>{notice.text}</span>
          </p>
        )}
      </div>

      {/* 最近运行记录与一键复用 */}
      {history.length > 0 && (
        <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
            <History className="h-3.5 w-3.5" />
            <span>{copy.historyTitle}</span>
          </h4>
          <ul className="divide-y divide-[var(--border-subtle)] text-xs">
            {history.slice(0, 6).map((item) => {
              const firstParam = Object.values(item.values).find((v) => v.trim());
              return (
                <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-[var(--text-primary)]">{item.workflowName}</strong>
                      <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {item.stepCount} steps
                      </span>
                      {item.isolatedWorktree && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-primary)]">
                          Worktree
                        </span>
                      )}
                      {item.gated && (
                        <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] text-[var(--status-warn)]">
                          {copy.gateBadge}
                        </span>
                      )}
                    </div>
                    {firstParam && (
                      <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]" title={firstParam}>
                        {firstParam}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                      {formatCompactRelativeAge(item.launchedAt)}
                    </span>
                    <button
                      type="button"
                      className={secondaryBtn}
                      onClick={() => {
                        if (workflows.some((w) => w.id === item.workflowId)) {
                          setSelectedId(item.workflowId);
                          setValuesByWorkflow((prev) => ({ ...prev, [item.workflowId]: { ...item.values } }));
                          setMode("run");
                        }
                      }}
                    >
                      {copy.reuseParams}
                    </button>
                    {item.sessionId && (
                      <button
                        type="button"
                        className={secondaryBtn}
                        onClick={() => void handleJumpHistorySession(item)}
                      >
                        <span>{copy.openSession}</span>
                        <ArrowUpRight className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
