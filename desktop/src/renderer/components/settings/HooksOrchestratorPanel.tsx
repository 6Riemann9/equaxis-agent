import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileCode2, History, Play, Plus, RefreshCw, Search, Shield, ShieldCheck, Terminal } from "lucide-react";
import {
  HOOK_LIFECYCLE_EVENTS,
  HOOK_LIFECYCLE_META,
  HOOK_STARTER_PRESETS,
  countHooksByLifecycle,
  createEmptyHookDraft,
  createHookRule,
  deleteHookRule,
  filterHookLogs,
  filterHooks,
  parseAndValidateHooksConfigJson,
  reorderHookRule,
  ruleToHookDraft,
  serializeHooksConfig,
  summarizeHookLogs,
  toggleHookRule,
  updateHookRule,
  validateHookRuleInput,
  type HookExecutionLogEntry,
  type HookFormDraft,
  type HookLifecycleEvent,
  type HookRule,
  type HookRuleStatus
} from "../../lib/hooks-model";
import { getDesktopClient } from "../../lib/client";
import { selectByLocale, useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SegmentedControl, ToggleSwitch } from "./SettingsPrimitives";
import { HookRuleForm } from "./hooks/HookRuleForm";
import { HooksJsonDrawer } from "./hooks/HooksJsonDrawer";
import { HooksLogTimeline } from "./hooks/HooksLogTimeline";
import { HooksRuleList } from "./hooks/HooksRuleList";
import type { PanelMode } from "./hooks/hooks-panel-helpers";

export interface HooksOrchestratorPanelProps {
  /** 可选受控 Hook 规则列表；未传入时使用组件内部持久化演示态 */
  hooks?: HookRule[];
  /** 初始非受控规则列表 */
  initialHooks?: HookRule[];
  /** 可选受控执行日志列表 */
  logs?: HookExecutionLogEntry[];
  /** 初始非受控执行日志列表 */
  initialLogs?: HookExecutionLogEntry[];
  /** 规则集合变更回调 */
  onChangeHooks?: (nextHooks: HookRule[]) => void;
  /** 可选立即试运行指定生命周期事件回调 */
  onRunTestEvent?: (
    event: HookLifecycleEvent,
    context: { target?: string }
  ) => Promise<void> | void;
  /** 清空日志回调 */
  onClearLogs?: () => void;
  /** 覆盖界面语言 */
  localeOverride?: "zh" | "en";
  /** 是否接入桌面端单源 RPC（governance.hooksGet / hooksSave）持久化至 ~/.equaxis/hooks.json */
  connectRpc?: boolean;
}

export const HooksOrchestratorPanel: React.FC<HooksOrchestratorPanelProps> = ({
  hooks: controlledHooks,
  initialHooks,
  logs: controlledLogs,
  initialLogs,
  onChangeHooks,
  onRunTestEvent,
  onClearLogs,
  localeOverride,
  connectRpc = false
}) => {
  const t = useT(localeOverride);
  const locale = t.locale;
  const cwd = useDesktopStore((s) => s.cwd);

  const [internalHooks, setInternalHooks] = useState<HookRule[]>(() => initialHooks ?? []);
  const [internalLogs, setInternalLogs] = useState<HookExecutionLogEntry[]>(() => initialLogs ?? []);
  const hooks = controlledHooks ?? internalHooks;
  const logs = controlledLogs ?? internalLogs;

  const [rpcLoading, setRpcLoading] = useState(false);
  const [rpcSaving, setRpcSaving] = useState(false);
  const [rpcConfigPath, setRpcConfigPath] = useState<string>("");
  const [rpcProjectHooksCount, setRpcProjectHooksCount] = useState(0);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [rpcNotice, setRpcNotice] = useState<string | null>(null);

  const [panelMode, setPanelMode] = useState<PanelMode>("rules");
  const [activeEvent, setActiveEvent] = useState<HookLifecycleEvent | "all">("all");
  const [query, setQuery] = useState("");
  const [enabledOnly, setEnabledOnly] = useState(false);

  // CRUD 表单状态
  const [formOpen, setFormOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [draft, setDraft] = useState<HookFormDraft>(() => createEmptyHookDraft("PreToolUse"));
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<string, string>>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // JSON 导入/导出抽屉状态
  const [jsonDrawerOpen, setJsonDrawerOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 日志筛选与展开状态
  const [logStatusFilter, setLogStatusFilter] = useState<HookRuleStatus | "all">("all");
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});
  const [testingEvent, setTestingEvent] = useState(false);
  const saveInFlightRef = useRef(false);

  useEffect(() => {
    if (copiedJson) {
      const timer = setTimeout(() => setCopiedJson(false), 1800);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [copiedJson]);

  const loadFromRpc = async (targetCwd: string) => {
    if (!connectRpc || !targetCwd) return;
    setRpcLoading(true);
    setRpcError(null);
    try {
      const data = await getDesktopClient().hooksGet({ cwd: targetCwd });
      if (controlledHooks === undefined) {
        setInternalHooks(data.hooks as HookRule[]);
      }
      if (controlledLogs === undefined) {
        setInternalLogs(data.logs as HookExecutionLogEntry[]);
      }
      setRpcConfigPath(data.globalConfigPath);
      setRpcProjectHooksCount(data.projectHooks.length);
      if (data.validationError) {
        setRpcError(data.validationError);
      }
    } catch (err) {
      setRpcError(err instanceof Error ? err.message : String(err));
    } finally {
      setRpcLoading(false);
    }
  };

  useEffect(() => {
    if (!connectRpc || !cwd) return;
    void loadFromRpc(cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectRpc, cwd]);

  useEffect(() => {
    if (!rpcNotice) return;
    const timer = setTimeout(() => setRpcNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [rpcNotice]);

  const commitHooks = async (
    nextHooks: HookRule[],
    extra?: { clearLogs?: boolean }
  ): Promise<boolean> => {
    if (connectRpc) {
      if (!cwd) {
        setRpcError(t("hooks.noWorkspaceSaveError"));
        return false;
      }
      if (saveInFlightRef.current) {
        return false;
      }
      const prevHooks = hooks;
      saveInFlightRef.current = true;
      setRpcSaving(true);
      setRpcError(null);
      if (controlledHooks === undefined) {
        setInternalHooks(nextHooks);
      }
      onChangeHooks?.(nextHooks);
      try {
        const saved = await getDesktopClient().hooksSave({
          cwd,
          hooks: nextHooks,
          scope: "global",
          ...(extra?.clearLogs ? { clearLogs: true } : {})
        });
        if (controlledHooks === undefined) {
          setInternalHooks(saved.hooks as HookRule[]);
        }
        if (controlledLogs === undefined) {
          setInternalLogs(saved.logs as HookExecutionLogEntry[]);
        }
        setRpcConfigPath(saved.globalConfigPath);
        setRpcNotice(
          t("hooks.rpcSavedNotice", {
            count: saved.hooks.length,
            path: saved.globalConfigPath
          })
        );
        return true;
      } catch (err) {
        if (controlledHooks === undefined) {
          setInternalHooks(prevHooks);
        }
        onChangeHooks?.(prevHooks);
        setRpcError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        saveInFlightRef.current = false;
        setRpcSaving(false);
      }
    }

    if (controlledHooks === undefined) {
      setInternalHooks(nextHooks);
    }
    onChangeHooks?.(nextHooks);
    return true;
  };

  const lifecycleCounts = useMemo(() => countHooksByLifecycle(hooks), [hooks]);
  const enabledCount = useMemo(() => hooks.filter((r) => r.enabled).length, [hooks]);
  const blockingPreToolCount = useMemo(
    () => hooks.filter((r) => r.enabled && r.event === "PreToolUse" && r.onFailure === "block").length,
    [hooks]
  );

  const filteredHooks = useMemo(
    () => filterHooks(hooks, { event: activeEvent, query, enabledOnly }),
    [hooks, activeEvent, query, enabledOnly]
  );

  const logSummary = useMemo(() => summarizeHookLogs(logs), [logs]);
  const filteredLogs = useMemo(() => {
    const list = filterHookLogs(logs, {
      event: activeEvent,
      status: logStatusFilter,
      query
    });
    return [...list].reverse();
  }, [logs, activeEvent, logStatusFilter, query]);

  const exportedJson = useMemo(() => serializeHooksConfig(hooks, true), [hooks]);

  const openCreateForm = () => {
    const defaultEvent: HookLifecycleEvent = activeEvent === "all" ? "PreToolUse" : activeEvent;
    setEditingRuleId(null);
    setDraft(createEmptyHookDraft(defaultEvent));
    setFormErrors([]);
    setFieldErrors({});
    setFormOpen(true);
    setPanelMode("rules");
  };

  const openEditForm = (rule: HookRule) => {
    setEditingRuleId(rule.id);
    setDraft(ruleToHookDraft(rule));
    setFormErrors([]);
    setFieldErrors({});
    setFormOpen(true);
    setPanelMode("rules");
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = editingRuleId
      ? updateHookRule(hooks, editingRuleId, draft, locale)
      : createHookRule(hooks, draft, locale);

    if (!res.ok) {
      setFormErrors(res.errors);
      setFieldErrors(res.fieldErrors);
      return;
    }

    const ok = await commitHooks(res.rules);
    if (!ok) return;
    setFormErrors([]);
    setFieldErrors({});
    setFormOpen(false);
    setEditingRuleId(null);
  };

  const handleQuickAddPreset = async (presetIndex: number) => {
    const preset = HOOK_STARTER_PRESETS[presetIndex];
    if (!preset) return;
    const res = createHookRule(
      hooks,
      {
        ...preset.rule,
        argsText: preset.rule.args.join(" ")
      },
      locale
    );
    if (!res.ok) {
      setRpcError(res.errors.join("; "));
      return;
    }
    const ok = await commitHooks(res.rules);
    if (ok) {
      setActiveEvent(preset.rule.event);
    }
  };

  const handleToggleRule = (id: string, nextEnabled: boolean) => {
    void commitHooks(toggleHookRule(hooks, id, nextEnabled));
  };

  const handleDeleteRule = async (id: string) => {
    const ok = await commitHooks(deleteHookRule(hooks, id));
    if (!ok) return;
    if (confirmDeleteId === id) setConfirmDeleteId(null);
    if (editingRuleId === id) {
      setFormOpen(false);
      setEditingRuleId(null);
    }
  };

  const handleReorderRule = (id: string, direction: "up" | "down") => {
    const visibleIds = filteredHooks.map((r) => r.id);
    void commitHooks(reorderHookRule(hooks, id, direction, visibleIds));
  };

  const handleCopyExportJson = async () => {
    try {
      await navigator.clipboard.writeText(exportedJson);
      setCopiedJson(true);
    } catch {
      setImportText(exportedJson);
      setImportNotice(t("hooks.clipboardFallbackNotice"));
    }
  };

  const handleDownloadJson = () => {
    const blob = new Blob([exportedJson], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "hooks.json";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleApplyImport = async () => {
    setImportErrors([]);
    setImportNotice(null);
    const parsed = parseAndValidateHooksConfigJson(importText, locale);
    if (!parsed.ok) {
      setImportErrors(parsed.errors);
      return;
    }
    const ok = await commitHooks(parsed.hooks);
    if (ok) {
      setImportNotice(t("hooks.importAppliedNotice", { count: parsed.hooks.length }));
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImportText(text);
      setImportErrors([]);
      setImportNotice(null);
    } finally {
      e.target.value = "";
    }
  };

  const handleClearLogs = async () => {
    if (onClearLogs) {
      onClearLogs();
      return;
    }
    if (connectRpc) {
      await commitHooks(hooks, { clearLogs: true });
      return;
    }
    setInternalLogs([]);
  };

  const handleRunTest = async () => {
    if (!onRunTestEvent || testingEvent) return;
    const targetEvent: HookLifecycleEvent = activeEvent === "all" ? "PreToolUse" : activeEvent;
    setTestingEvent(true);
    try {
      await onRunTestEvent(targetEvent, {
        target: targetEvent === "PreToolUse" || targetEvent === "PostToolUse" ? "bash" : undefined
      });
    } finally {
      setTestingEvent(false);
    }
  };

  const previewValidation = useMemo(
    () =>
      validateHookRuleInput(draft, {
        existingIds: hooks.map((r) => r.id),
        editingId: editingRuleId ?? undefined,
        locale
      }),
    [draft, hooks, editingRuleId, locale]
  );

  const eventOptions = useMemo(
    () =>
      HOOK_LIFECYCLE_EVENTS.map((ev) => ({
        value: ev,
        label: `${ev} · ${selectByLocale(locale, HOOK_LIFECYCLE_META[ev].labelZh, HOOK_LIFECYCLE_META[ev].labelEn)}`
      })),
    [locale]
  );

  return (
    <div className="space-y-5">
      {/* 顶部概览与模式切换 */}
      <div id="hooks-orchestrator" className="rounded-xl bg-[var(--bg-surface)]/82 p-4 ring-1 ring-[var(--border-subtle)]/75">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="h-4 w-4 text-[var(--accent-primary)]" />
              <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
                {t("hooks.title")}
              </h2>
              <span className="rounded-full bg-[var(--bg-input)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                shell: false
              </span>
              <span className="rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                {enabledCount}/{hooks.length} {t("hooks.activeCountSuffix")}
              </span>
              {blockingPreToolCount > 0 && (
                <span className="rounded-full bg-[var(--status-danger-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--status-danger)]">
                  {blockingPreToolCount} {t("hooks.preToolGatesSuffix")}
                </span>
              )}
            </div>
            <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {t("hooks.subtitle")}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<PanelMode>
              value={panelMode}
              onChange={setPanelMode}
              options={[
                {
                  value: "rules",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Shield className="h-3 w-3" />
                      <span>{t("hooks.tabRules", { count: hooks.length })}</span>
                    </span>
                  )
                },
                {
                  value: "logs",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <History className="h-3 w-3" />
                      <span>{t("hooks.tabLogs", { count: logs.length })}</span>
                    </span>
                  )
                }
              ]}
            />
            <button
              type="button"
              onClick={() => setJsonDrawerOpen((v) => !v)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors ${
                jsonDrawerOpen
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FileCode2 className="h-3.5 w-3.5" />
              <span>{t("hooks.jsonIo")}</span>
            </button>
            <button
              type="button"
              onClick={openCreateForm}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("hooks.newHook")}</span>
            </button>
          </div>
        </div>

        {connectRpc && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-[11px]">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-[var(--text-muted)]">
              <span className="truncate font-mono">
                {rpcConfigPath || "~/.equaxis/hooks.json"}
              </span>
              {rpcProjectHooksCount > 0 && (
                <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                  {t("hooks.projectRulesBadge", { count: rpcProjectHooksCount })}
                </span>
              )}
              {rpcSaving && (
                <span className="text-[var(--accent-primary)]">
                  {t("hooks.saving")}
                </span>
              )}
              {rpcNotice && (
                <span data-testid="hooks-rpc-saved-notice" className="text-[var(--status-ok)]">
                  {rpcNotice}
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid="hooks-rpc-refresh-btn"
              disabled={rpcLoading || !cwd}
              onClick={() => void loadFromRpc(cwd)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <RefreshCw className={`h-3 w-3 ${rpcLoading ? "animate-spin" : ""}`} />
              <span>{t("hooks.reload")}</span>
            </button>
          </div>
        )}
      </div>

      {connectRpc && rpcError && (
        <div
          data-testid="hooks-rpc-error"
          className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]"
        >
          {rpcError}
        </div>
      )}

      {jsonDrawerOpen && (
        <HooksJsonDrawer
          localeOverride={localeOverride}
          exportedJson={exportedJson}
          importText={importText}
          importErrors={importErrors}
          importNotice={importNotice}
          copiedJson={copiedJson}
          fileInputRef={fileInputRef}
          onCopyExportJson={() => void handleCopyExportJson()}
          onDownloadJson={handleDownloadJson}
          onChangeImportText={setImportText}
          onImportFile={(e) => void handleImportFile(e)}
          onApplyImport={handleApplyImport}
          onClose={() => setJsonDrawerOpen(false)}
        />
      )}

      {/* 五大生命周期筛选标签 */}
      <div className="space-y-2.5">
        <div
          role="tablist"
          aria-label={t("hooks.lifecycleFilterLabel")}
          className="flex flex-wrap gap-1.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeEvent === "all"}
            onClick={() => setActiveEvent("all")}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
              activeEvent === "all"
                ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span>{t("hooks.allEvents")}</span>
            <span className="rounded-full bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px]">
              {lifecycleCounts.all}
            </span>
          </button>

          {HOOK_LIFECYCLE_EVENTS.map((ev) => {
            const active = activeEvent === ev;
            const meta = HOOK_LIFECYCLE_META[ev];
            return (
              <button
                key={ev}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveEvent(ev)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span className="font-mono text-[11px]">{ev}</span>
                <span className="hidden text-[10.5px] opacity-80 sm:inline">
                  {selectByLocale(locale, meta.labelZh, meta.labelEn)}
                </span>
                <span className="rounded-full bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px]">
                  {lifecycleCounts[ev]}
                </span>
              </button>
            );
          })}
        </div>

        {activeEvent !== "all" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
              <span>
                {selectByLocale(
                  locale,
                  HOOK_LIFECYCLE_META[activeEvent].descZh,
                  HOOK_LIFECYCLE_META[activeEvent].descEn
                )}
              </span>
            </div>
            {onRunTestEvent && (
              <button
                type="button"
                disabled={testingEvent}
                onClick={() => void handleRunTest()}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-50"
              >
                <Play className="h-3 w-3 text-[var(--accent-primary)]" />
                <span>{t("hooks.testEvent", { event: activeEvent })}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 规则编排视图 */}
      {panelMode === "rules" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative min-w-[210px] flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("hooks.searchPlaceholder")}
                className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
              <span>{t("hooks.enabledOnly")}</span>
              <ToggleSwitch
                checked={enabledOnly}
                label={t("hooks.enabledOnlyAria")}
                onChange={setEnabledOnly}
              />
            </div>
          </div>

          {formOpen && (
            <HookRuleForm
              localeOverride={localeOverride}
              editingRuleId={editingRuleId}
              draft={draft}
              formErrors={formErrors}
              fieldErrors={fieldErrors}
              eventOptions={eventOptions}
              previewValidationOk={previewValidation.ok}
              previewValidationErrorCount={previewValidation.errors.length}
              onChangeDraft={setDraft}
              onSubmit={handleSubmitForm}
              onCancel={() => {
                setFormOpen(false);
                setEditingRuleId(null);
              }}
            />
          )}

          <HooksRuleList
            localeOverride={localeOverride}
            hooks={hooks}
            filteredHooks={filteredHooks}
            confirmDeleteId={confirmDeleteId}
            onQuickAddPreset={handleQuickAddPreset}
            onToggleRule={handleToggleRule}
            onReorderRule={handleReorderRule}
            onEditRule={openEditForm}
            onRequestDeleteRule={setConfirmDeleteId}
            onConfirmDeleteRule={handleDeleteRule}
          />
        </div>
      )}

      {/* 执行日志时间线视图 */}
      {panelMode === "logs" && (
        <HooksLogTimeline
          localeOverride={localeOverride}
          logsCount={logs.length}
          filteredLogs={filteredLogs}
          logSummary={logSummary}
          logStatusFilter={logStatusFilter}
          expandedLogIds={expandedLogIds}
          onChangeStatusFilter={setLogStatusFilter}
          onToggleExpandLog={(runId) =>
            setExpandedLogIds((prev) => ({
              ...prev,
              [runId]: !prev[runId]
            }))
          }
          onClearLogs={handleClearLogs}
        />
      )}
    </div>
  );
};
