import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FileCode2,
  History,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X
} from "lucide-react";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOK_FAILURE_POLICIES,
  HOOK_LIFECYCLE_EVENTS,
  HOOK_LIFECYCLE_META,
  HOOK_STARTER_PRESETS,
  MAX_HOOK_TIMEOUT_MS,
  MIN_HOOK_TIMEOUT_MS,
  clampHookTimeout,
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
  type HookFailurePolicy,
  type HookFormDraft,
  type HookLifecycleEvent,
  type HookRule,
  type HookRuleStatus
} from "../../lib/hooks-model";
import { getDesktopClient } from "../../lib/client";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SegmentedControl, SelectControl, SettingSection, ToggleSwitch } from "./SettingsPrimitives";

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

type PanelMode = "rules" | "logs";

function failurePolicyBadgeClass(policy: HookFailurePolicy): string {
  switch (policy) {
    case "block":
      return "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "warn":
      return "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "ignore":
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]";
  }
}

function logStatusBadgeClass(status: HookRuleStatus): string {
  switch (status) {
    case "ok":
      return "border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "warn":
      return "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "blocked":
    case "timeout":
    case "error":
    default:
      return "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  }
}

function logStatusLabel(status: HookRuleStatus, isZh: boolean): string {
  switch (status) {
    case "ok":
      return isZh ? "通过" : "OK";
    case "blocked":
      return isZh ? "已阻断" : "Blocked";
    case "warn":
      return isZh ? "告警" : "Warn";
    case "timeout":
      return isZh ? "超时强杀" : "Timeout";
    case "error":
    default:
      return isZh ? "失败" : "Error";
  }
}

function policyLabel(policy: HookFailurePolicy, isZh: boolean): string {
  switch (policy) {
    case "block":
      return isZh ? "block (阻断)" : "block";
    case "warn":
      return isZh ? "warn (告警)" : "warn";
    case "ignore":
      return isZh ? "ignore (忽略)" : "ignore";
  }
}

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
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
  const storeLocale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = localeOverride ?? storeLocale;
  const isZh = locale === "zh";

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

  const commitHooks = (nextHooks: HookRule[]) => {
    if (controlledHooks === undefined) {
      setInternalHooks(nextHooks);
    }
    onChangeHooks?.(nextHooks);
    if (connectRpc && cwd) {
      setRpcSaving(true);
      setRpcError(null);
      void getDesktopClient()
        .hooksSave({ cwd, hooks: nextHooks, scope: "global" })
        .then((saved) => {
          if (controlledHooks === undefined) {
            setInternalHooks(saved.hooks as HookRule[]);
          }
          setRpcConfigPath(saved.globalConfigPath);
          setRpcNotice(
            isZh
              ? `已保存 ${saved.hooks.length} 条 Hook 规则至 ${saved.globalConfigPath}。配置已保存，运行中会话将在下一条消息自动应用新配置`
              : `Saved ${saved.hooks.length} hook rule(s) to ${saved.globalConfigPath}. Saved. Active sessions will apply the new config on the next message.`
          );
        })
        .catch((err) => {
          setRpcError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          setRpcSaving(false);
        });
    }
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

  const handleSubmitForm = (e: React.FormEvent) => {
    e.preventDefault();
    const res = editingRuleId
      ? updateHookRule(hooks, editingRuleId, draft, locale)
      : createHookRule(hooks, draft, locale);

    if (!res.ok) {
      setFormErrors(res.errors);
      setFieldErrors(res.fieldErrors);
      return;
    }

    commitHooks(res.rules);
    setFormErrors([]);
    setFieldErrors({});
    setFormOpen(false);
    setEditingRuleId(null);
  };

  const handleQuickAddPreset = (presetIndex: number) => {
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
    if (res.ok) {
      commitHooks(res.rules);
      setActiveEvent(preset.rule.event);
    }
  };

  const handleToggleRule = (id: string, nextEnabled: boolean) => {
    commitHooks(toggleHookRule(hooks, id, nextEnabled));
  };

  const handleDeleteRule = (id: string) => {
    commitHooks(deleteHookRule(hooks, id));
    if (confirmDeleteId === id) setConfirmDeleteId(null);
    if (editingRuleId === id) {
      setFormOpen(false);
      setEditingRuleId(null);
    }
  };

  const handleReorderRule = (id: string, direction: "up" | "down") => {
    commitHooks(reorderHookRule(hooks, id, direction));
  };

  const handleCopyExportJson = async () => {
    try {
      await navigator.clipboard.writeText(exportedJson);
      setCopiedJson(true);
    } catch {
      setImportText(exportedJson);
      setImportNotice(
        isZh
          ? "已将当前配置填入下方文本框，可手动复制。"
          : "Clipboard unavailable; placed exported JSON in the editor below."
      );
    }
  };

  const handleDownloadJson = () => {
    const blob = new Blob([exportedJson], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "hooks.json";
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleApplyImport = () => {
    setImportErrors([]);
    setImportNotice(null);
    const parsed = parseAndValidateHooksConfigJson(importText, locale);
    if (!parsed.ok) {
      setImportErrors(parsed.errors);
      return;
    }
    commitHooks(parsed.hooks);
    setImportNotice(
      isZh
        ? `成功导入并应用 ${parsed.hooks.length} 条 Hook 规则。配置已保存，运行中会话将在下一条消息自动应用新配置`
        : `Imported and applied ${parsed.hooks.length} hook rule(s). Saved. Active sessions will apply the new config on the next message.`
    );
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

  const handleClearLogs = () => {
    if (onClearLogs) {
      onClearLogs();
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
        label: `${ev} · ${isZh ? HOOK_LIFECYCLE_META[ev].labelZh : HOOK_LIFECYCLE_META[ev].labelEn}`
      })),
    [isZh]
  );

  return (
    <div className="space-y-5">
      {/* 顶部概览与模式切换 */}
      <div className="rounded-xl bg-[var(--bg-surface)]/82 p-4 ring-1 ring-[var(--border-subtle)]/75">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="h-4 w-4 text-[var(--accent-primary)]" />
              <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
                {isZh ? "Hooks 生命周期编排器" : "Hooks Lifecycle Orchestrator"}
              </h2>
              <span className="rounded-full bg-[var(--bg-input)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                shell: false
              </span>
              <span className="rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                {enabledCount}/{hooks.length} {isZh ? "启用" : "active"}
              </span>
              {blockingPreToolCount > 0 && (
                <span className="rounded-full bg-[var(--status-danger-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--status-danger)]">
                  {blockingPreToolCount} {isZh ? "前置阻断守卫" : "PreToolUse gates"}
                </span>
              )}
            </div>
            <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {isZh
                ? "管理五大生命周期受控子进程 Hook（脱敏 stdin JSON 上下文、凭据隔离环境、超时进程树强杀与环形执行审计）。"
                : "Configure controlled lifecycle hooks with redacted stdin JSON, credential-scrubbed env, process-tree timeout kills, and bounded audit logs."}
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
                      <span>{isZh ? `规则 (${hooks.length})` : `Rules (${hooks.length})`}</span>
                    </span>
                  )
                },
                {
                  value: "logs",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <History className="h-3 w-3" />
                      <span>{isZh ? `执行日志 (${logs.length})` : `Logs (${logs.length})`}</span>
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
              <span>{isZh ? "JSON 导入/导出" : "JSON I/O"}</span>
            </button>
            <button
              type="button"
              onClick={openCreateForm}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{isZh ? "新建 Hook" : "New Hook"}</span>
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
                <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 text-[10px] text-[var(--text-secondary)]">
                  {isZh
                    ? `另含项目级 .pi/hooks.json (${rpcProjectHooksCount})`
                    : `+${rpcProjectHooksCount} project rule(s)`}
                </span>
              )}
              {rpcSaving && (
                <span className="text-[var(--accent-primary)]">
                  {isZh ? "正在保存..." : "Saving..."}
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
              <span>{isZh ? "重新加载" : "Reload"}</span>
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

      {/* JSON 导入 / 导出抽屉 */}
      {jsonDrawerOpen && (
        <SettingSection
          title={isZh ? "配置 JSON 序列化与校验导入 (.pi/hooks.json)" : "Hooks JSON Import / Export (.pi/hooks.json)"}
          description={
            isZh
              ? "严格校验字段结构、合法生命周期、禁止空命令并自动将 timeoutMs 夹紧至 500..60000ms。"
              : "Validates schema, lifecycle events, non-empty commands, and clamps timeoutMs to 500..60000ms."
          }
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyExportJson()}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {copiedJson ? <Check className="h-3 w-3 text-[var(--status-ok)]" /> : <Copy className="h-3 w-3" />}
                <span>{copiedJson ? (isZh ? "已复制" : "Copied") : (isZh ? "复制导出" : "Copy JSON")}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadJson}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Download className="h-3 w-3" />
                <span>{isZh ? "下载 hooks.json" : "Download"}</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Upload className="h-3 w-3" />
                <span>{isZh ? "选择文件" : "Load File"}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(e) => void handleImportFile(e)}
                className="hidden"
              />
            </div>
          }
        >
          <div className="space-y-3 p-4">
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "当前导出预览" : "Current Exported JSON"}
                </div>
                <pre className="max-h-48 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {exportedJson}
                </pre>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>{isZh ? "粘贴待导入 JSON" : "Paste JSON to Import"}</span>
                  <button
                    type="button"
                    onClick={() => setImportText(exportedJson)}
                    className="text-[10.5px] text-[var(--accent-primary)] hover:underline"
                  >
                    {isZh ? "载入当前配置作为模板" : "Use current as template"}
                  </button>
                </div>
                <textarea
                  rows={8}
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  placeholder='{"version": 1, "hooks": [...]}'
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[11px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            </div>

            {importErrors.length > 0 && (
              <div className="space-y-1 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                {importErrors.map((err, idx) => (
                  <div key={idx}>• {err}</div>
                ))}
              </div>
            )}
            {importNotice && (
              <div className="rounded-lg border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3 py-2 text-[11.5px] text-[var(--status-ok)]">
                {importNotice}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setJsonDrawerOpen(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
              >
                {isZh ? "收起" : "Close"}
              </button>
              <button
                type="button"
                disabled={!importText.trim()}
                onClick={handleApplyImport}
                className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                {isZh ? "校验并导入覆盖" : "Validate & Import"}
              </button>
            </div>
          </div>
        </SettingSection>
      )}

      {/* 五大生命周期筛选标签 */}
      <div className="space-y-2.5">
        <div
          role="tablist"
          aria-label={isZh ? "Hooks 生命周期筛选" : "Hooks lifecycle filter"}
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
            <span>{isZh ? "全部生命周期" : "All Events"}</span>
            <span className="rounded-full bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px]">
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
                  {isZh ? meta.labelZh : meta.labelEn}
                </span>
                <span className="rounded-full bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px]">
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
                {isZh
                  ? HOOK_LIFECYCLE_META[activeEvent].descZh
                  : HOOK_LIFECYCLE_META[activeEvent].descEn}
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
                <span>{isZh ? `试触发 ${activeEvent}` : `Test ${activeEvent}`}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 规则编排视图 */}
      {panelMode === "rules" && (
        <div className="space-y-4">
          {/* 搜索与过滤工具栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative min-w-[210px] flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  isZh
                    ? "按名称、ID、Matcher 或命令搜索 Hook..."
                    : "Search hooks by name, ID, matcher, or command..."
                }
                className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
              <span>{isZh ? "仅看已启用" : "Enabled only"}</span>
              <ToggleSwitch
                checked={enabledOnly}
                label={isZh ? "仅显示已启用的 Hook" : "Enabled hooks only"}
                onChange={setEnabledOnly}
              />
            </div>
          </div>

          {/* 新建 / 编辑 Hook CRUD 表单 */}
          {formOpen && (
            <form
              onSubmit={handleSubmitForm}
              className="space-y-3.5 rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)] p-4"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
                  <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {editingRuleId
                      ? isZh
                        ? `编辑 Hook 规则 · ${editingRuleId}`
                        : `Edit Hook Rule · ${editingRuleId}`
                      : isZh
                        ? "新建 Hook 规则"
                        : "Create Hook Rule"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setFormOpen(false);
                    setEditingRuleId(null);
                  }}
                  aria-label={isZh ? "关闭表单" : "Close form"}
                  className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "规则名称 *" : "Rule Name *"}
                  </span>
                  <input
                    required
                    value={draft.name}
                    onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder={isZh ? "如：Pre Bash Guard" : "e.g. Pre Bash Guard"}
                    className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  {fieldErrors.name && (
                    <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.name}</span>
                  )}
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "规则 ID（留空自动生成）" : "Rule ID (auto if blank)"}
                  </span>
                  <input
                    value={draft.id ?? ""}
                    disabled={Boolean(editingRuleId)}
                    onChange={(e) => setDraft((prev) => ({ ...prev, id: e.target.value }))}
                    placeholder="pre-bash-guard"
                    className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                  {fieldErrors.id && (
                    <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.id}</span>
                  )}
                </label>

                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "触发时机 (Lifecycle Event)" : "Lifecycle Event"}
                  </span>
                  <SelectControl<HookLifecycleEvent>
                    value={draft.event}
                    options={eventOptions}
                    className="w-full"
                    onChange={(ev) =>
                      setDraft((prev) => ({
                        ...prev,
                        event: ev,
                        matcher:
                          prev.matcher === "*" || prev.matcher === "bash"
                            ? ev === "PreToolUse" || ev === "PostToolUse"
                              ? "bash"
                              : "*"
                            : prev.matcher
                      }))
                    }
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "Matcher（精确名 / * / 前缀 foo*）" : "Matcher (exact / * / prefix*)"}
                  </span>
                  <input
                    required
                    value={draft.matcher}
                    onChange={(e) => setDraft((prev) => ({ ...prev, matcher: e.target.value }))}
                    placeholder="* / bash / mcp__*"
                    className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {["*", "bash", "write", "mcp__*"].map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        onClick={() => setDraft((prev) => ({ ...prev, matcher: chip }))}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                  {fieldErrors.matcher && (
                    <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.matcher}</span>
                  )}
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "可执行命令 (command, shell: false) *" : "Command (shell: false) *"}
                  </span>
                  <input
                    required
                    value={draft.command}
                    onChange={(e) => setDraft((prev) => ({ ...prev, command: e.target.value }))}
                    placeholder="node / python3 / ./scripts/hook.mjs"
                    className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  {fieldErrors.command && (
                    <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.command}</span>
                  )}
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "参数列表 (args，参数化防注入)" : "Args (parameterized array)"}
                  </span>
                  <input
                    value={draft.argsText ?? ""}
                    onChange={(e) => setDraft((prev) => ({ ...prev, argsText: e.target.value }))}
                    placeholder='.pi/hooks/check.mjs --strict'
                    className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  {fieldErrors.argsText && (
                    <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.argsText}</span>
                  )}
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh
                      ? `超时上限 (${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}ms)`
                      : `Timeout (${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}ms)`}
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={MIN_HOOK_TIMEOUT_MS}
                      max={MAX_HOOK_TIMEOUT_MS}
                      step={100}
                      value={draft.timeoutMs}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          timeoutMs: e.target.value === "" ? "" : Number(e.target.value)
                        }))
                      }
                      className="h-8 w-28 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      → {clampHookTimeout(draft.timeoutMs || DEFAULT_HOOK_TIMEOUT_MS)}ms
                    </span>
                  </div>
                  {fieldErrors.timeoutMs && (
                    <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.timeoutMs}</span>
                  )}
                </label>

                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "失败 / 超时策略 (onFailure)" : "Failure Policy (onFailure)"}
                  </span>
                  <SegmentedControl<HookFailurePolicy>
                    value={draft.onFailure}
                    onChange={(next) => setDraft((prev) => ({ ...prev, onFailure: next }))}
                    options={HOOK_FAILURE_POLICIES.map((p) => ({
                      value: p,
                      label: policyLabel(p, isZh)
                    }))}
                  />
                  {draft.onFailure === "block" && draft.event !== "PreToolUse" && (
                    <span className="block text-[10.5px] text-[var(--status-warn)]">
                      {isZh
                        ? "提示：仅 PreToolUse 支持失败阻断执行，当前生命周期将按告警记录。"
                        : "Note: only PreToolUse blocks execution; other events record failures without blocking."}
                    </span>
                  )}
                </div>

                <div className="flex items-end justify-between gap-2 pb-1">
                  <div className="space-y-0.5">
                    <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                      {isZh ? "立即启用该规则" : "Enable rule"}
                    </span>
                    <span className="block text-[10.5px] text-[var(--text-muted)]">
                      {draft.enabled ? (isZh ? "已激活" : "Enabled") : (isZh ? "已停用" : "Paused")}
                    </span>
                  </div>
                  <ToggleSwitch
                    checked={draft.enabled}
                    label={isZh ? "启用 Hook 规则" : "Enable hook rule"}
                    onChange={(checked) => setDraft((prev) => ({ ...prev, enabled: checked }))}
                  />
                </div>
              </div>

              <label className="block space-y-1">
                <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "备注说明（可选）" : "Description (optional)"}
                </span>
                <input
                  value={draft.description ?? ""}
                  onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                  placeholder={isZh ? "简述该 Hook 的安全职责或审计目的..." : "Briefly describe this hook's purpose..."}
                  className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </label>

              {formErrors.length > 0 && (
                <div className="space-y-0.5 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                  {formErrors.map((err, idx) => (
                    <div key={idx}>• {err}</div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-[var(--text-muted)]">
                  {previewValidation.ok
                    ? isZh
                      ? "校验通过，将使用参数化 spawn (shell: false) 执行。"
                      : "Valid rule; executes via parameterized spawn (shell: false)."
                    : isZh
                      ? `待完善 ${previewValidation.errors.length} 项校验`
                      : `${previewValidation.errors.length} validation item(s) remaining`}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setFormOpen(false);
                      setEditingRuleId(null);
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
                  >
                    {isZh ? "取消" : "Cancel"}
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                  >
                    {editingRuleId
                      ? isZh
                        ? "保存更改"
                        : "Save Changes"
                      : isZh
                        ? "添加 Hook 规则"
                        : "Add Hook Rule"}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* 快捷模板条 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[var(--text-muted)]">
              {isZh ? "快速插入模板：" : "Quick presets:"}
            </span>
            {HOOK_STARTER_PRESETS.map((preset, idx) => (
              <button
                key={preset.key}
                type="button"
                onClick={() => handleQuickAddPreset(idx)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/55 hover:text-[var(--accent-primary)]"
              >
                <Plus className="h-3 w-3" />
                <span>{isZh ? preset.labelZh : preset.labelEn}</span>
              </button>
            ))}
          </div>

          {/* Hook 规则列表 */}
          {filteredHooks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
              <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                {hooks.length === 0
                  ? isZh
                    ? "尚未配置生命周期 Hook 规则"
                    : "No lifecycle hooks configured yet"
                  : isZh
                    ? "当前筛选条件下暂无匹配的 Hook 规则"
                    : "No hooks match the current filter"}
              </p>
              <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                {isZh
                  ? "点击右上角「新建 Hook」或上方快速模板即可开始编排。"
                  : "Click 'New Hook' or pick a quick preset above to add one."}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
              {filteredHooks.map((rule) => {
                const fullIndex = hooks.findIndex((item) => item.id === rule.id);
                const confirming = confirmDeleteId === rule.id;
                const cmdLine = [rule.command, ...rule.args].join(" ");
                return (
                  <div
                    key={rule.id}
                    className={`flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-start sm:justify-between ${
                      rule.enabled ? "" : "opacity-65"
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {rule.name}
                        </span>
                        <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                          {rule.id}
                        </span>
                        <span className="rounded border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                          {rule.event}
                        </span>
                        <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]">
                          matcher: {rule.matcher}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.2 font-mono text-[10px] ${failurePolicyBadgeClass(rule.onFailure)}`}
                        >
                          {rule.onFailure}
                        </span>
                        <span className="inline-flex items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                          <Clock className="h-2.5 w-2.5" />
                          {rule.timeoutMs}ms
                        </span>
                        {rule.scope && (
                          <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 text-[10px] text-[var(--text-muted)]">
                            {rule.scope}
                          </span>
                        )}
                      </div>

                      <div className="truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
                        {cmdLine}
                      </div>

                      {rule.description && (
                        <p className="text-[11.5px] text-[var(--text-muted)]">{rule.description}</p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1 self-end sm:self-center">
                      <ToggleSwitch
                        checked={rule.enabled}
                        label={`${isZh ? "启停" : "Toggle"} ${rule.name}`}
                        onChange={(next) => handleToggleRule(rule.id, next)}
                      />
                      <button
                        type="button"
                        disabled={fullIndex <= 0}
                        onClick={() => handleReorderRule(rule.id, "up")}
                        title={isZh ? "上移优先级" : "Move up"}
                        className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={fullIndex === -1 || fullIndex >= hooks.length - 1}
                        onClick={() => handleReorderRule(rule.id, "down")}
                        title={isZh ? "下移优先级" : "Move down"}
                        className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditForm(rule)}
                        title={isZh ? "编辑" : "Edit"}
                        className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>

                      {confirming ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleDeleteRule(rule.id)}
                            className="rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-danger)]"
                          >
                            {isZh ? "确认删除" : "Delete"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                          >
                            {isZh ? "取消" : "Cancel"}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(rule.id)}
                          title={isZh ? "删除" : "Delete"}
                          className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 执行日志时间线视图 */}
      {panelMode === "logs" && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)]">
                <Activity className="h-3 w-3 text-[var(--accent-primary)]" />
                {isZh ? `总计 ${logSummary.total}` : `Total ${logSummary.total}`}
              </span>
              <span className="rounded-md border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-1 font-mono text-[var(--status-ok)]">
                ok: {logSummary.ok}
              </span>
              <span className="rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 py-1 font-mono text-[var(--status-danger)]">
                blocked: {logSummary.blocked}
              </span>
              <span className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2 py-1 font-mono text-[var(--status-warn)]">
                warn: {logSummary.warn}
              </span>
              <span className="rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 py-1 font-mono text-[var(--status-danger)]">
                timeout: {logSummary.timeout}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <SelectControl<HookRuleStatus | "all">
                value={logStatusFilter}
                onChange={setLogStatusFilter}
                className="min-w-[138px]"
                options={[
                  { value: "all", label: isZh ? "全部状态" : "All statuses" },
                  { value: "ok", label: isZh ? "通过 (ok)" : "OK" },
                  { value: "blocked", label: isZh ? "阻断 (blocked)" : "Blocked" },
                  { value: "warn", label: isZh ? "告警 (warn)" : "Warn" },
                  { value: "timeout", label: isZh ? "超时 (timeout)" : "Timeout" },
                  { value: "error", label: isZh ? "失败 (error)" : "Error" }
                ]}
              />
              {logs.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearLogs}
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--status-danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{isZh ? "清空日志" : "Clear"}</span>
                </button>
              )}
            </div>
          </div>

          {filteredLogs.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
              {isZh
                ? "暂无匹配的执行日志记录（支持有界环形缓冲与 .pi/runtime/hooks-log.jsonl 落盘）。"
                : "No hook execution logs match the current filter."}
            </div>
          ) : (
            <div className="relative space-y-2.5 pl-4 before:absolute before:top-2 before:bottom-2 before:left-1.5 before:w-px before:bg-[var(--border-subtle)]">
              {filteredLogs.map((entry) => {
                const expanded = Boolean(expandedLogIds[entry.runId]);
                const hasOutput = Boolean(entry.stdout || entry.stderr || entry.reason || entry.error);
                return (
                  <div
                    key={entry.runId}
                    className="relative rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-3"
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute top-4 -left-[14px] h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-surface)] ${
                        entry.status === "ok"
                          ? "bg-[var(--status-ok)]"
                          : entry.status === "warn"
                            ? "bg-[var(--status-warn)]"
                            : "bg-[var(--status-danger)]"
                      }`}
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {entry.status === "ok" ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                        ) : (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
                        )}
                        <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                          {formatLogTime(entry.timestamp)}
                        </span>
                        <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                          {entry.ruleName}
                        </span>
                        <span className="rounded border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--accent-primary)]">
                          {entry.event}
                        </span>
                        {entry.target && (
                          <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]">
                            {entry.target}
                          </span>
                        )}
                        <span
                          className={`rounded border px-1.5 py-0.2 font-mono text-[10px] ${logStatusBadgeClass(entry.status)}`}
                        >
                          {logStatusLabel(entry.status, isZh)}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                        <span>{entry.durationMs}ms</span>
                        <span>exit={entry.exitCode ?? "—"}</span>
                        {hasOutput && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedLogIds((prev) => ({
                                ...prev,
                                [entry.runId]: !prev[entry.runId]
                              }))
                            }
                            className="inline-flex items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            {expanded ? (
                              <ChevronDown className="h-3 w-3" />
                            ) : (
                              <ChevronRight className="h-3 w-3" />
                            )}
                            <span>{isZh ? "详情" : "Details"}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {entry.reason && !expanded && (
                      <p className="mt-1 truncate text-[11.5px] text-[var(--status-danger)]">
                        {entry.reason}
                      </p>
                    )}

                    {expanded && (
                      <div className="mt-2.5 space-y-2 border-t border-[var(--border-subtle)] pt-2 text-[11px]">
                        {(entry.reason || entry.error) && (
                          <div className="rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 font-mono text-[var(--status-danger)]">
                            {entry.reason || entry.error}
                          </div>
                        )}
                        {entry.stdout && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                              <span>stdout</span>
                              {entry.stdoutTruncated && (
                                <span className="text-[var(--status-warn)]">
                                  {isZh ? "已截断" : "truncated"}
                                </span>
                              )}
                            </div>
                            <pre className="max-h-36 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                              {entry.stdout}
                            </pre>
                          </div>
                        )}
                        {entry.stderr && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                              <span>stderr</span>
                              {entry.stderrTruncated && (
                                <span className="text-[var(--status-warn)]">
                                  {isZh ? "已截断" : "truncated"}
                                </span>
                              )}
                            </div>
                            <pre className="max-h-36 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[11px] text-[var(--status-danger)]">
                              {entry.stderr}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
