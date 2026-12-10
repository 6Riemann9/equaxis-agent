import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Layers,
  Loader2,
  MessageSquarePlus,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Trash2,
  X
} from "lucide-react";
import {
  PERMISSION_MODES,
  type GlobalSessionEntry,
  type PermissionMode,
  type ProjectConfigData,
  type ReliabilityMode,
  type RuntimeProfileId,
  type WorktreeLocationMode
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { selectByLocale, useT, type TranslatorFn } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";
import {
  buildProjectModelOptions,
  configToDraft,
  decodeModelKey,
  describeProjectModelSetting,
  filterVisibleSelectedIds,
  formatFileSize,
  isSameWorkspacePath,
  pruneSelectedIdsByVisible,
  type ProjectDraft
} from "./project-config-helpers";
import { ProjectExternalRootsSection } from "./ProjectExternalRootsSection";
import { ProjectSandboxNetworkSection } from "./ProjectSandboxNetworkSection";
import { ZenModeConfirmModal } from "../ZenModeConfirmModal";

function formatShortTime(iso: string, t: TranslatorFn): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return t("projects.time.justNow");
  if (diffMin < 60) return t("projects.time.minutesAgo", { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t("projects.time.hoursAgo", { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return t("projects.time.daysAgo", { n: diffDay });
  return iso.slice(0, 10);
}

function triggerBrowserDownload(fileName: string, content: string, format: "json" | "markdown") {
  const mime = format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8";
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 安全触发全局 Store 会话列表刷新（兼容并行阶段尚未合并 Store 扩展类型声明的场景）。
 */
async function triggerStoreSessionsRefresh(): Promise<void> {
  try {
    if (typeof useDesktopStore.getState !== "function") return;
    const state = useDesktopStore.getState() as
      | {
          refreshSessions?: () => Promise<void>;
        }
      | undefined;
    if (typeof state?.refreshSessions === "function") {
      await state.refreshSessions();
    }
  } catch {
    // 忽略后台刷新瞬态异常，避免阻断设置页反馈
  }
}

export const ProjectDetailTab: React.FC = () => {
  const t = useT();
  const activeCwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const selectedPath = useDesktopStore((s) => s.settingsSelectedProject);
  const setSelectedPath = useDesktopStore((s) => s.setSettingsSelectedProject);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const syncProjectDefaultModel = useDesktopStore((s) => s.syncProjectDefaultModel);
  const syncProjectDefaultPermissionMode = useDesktopStore((s) => s.syncProjectDefaultPermissionMode);
  const addProject = useDesktopStore((s) => s.addProject);
  const updateProject = useDesktopStore((s) => s.updateProject);
  const removeProject = useDesktopStore((s) => s.removeProject);
  const pruneMissingProjects = useDesktopStore((s) => s.pruneMissingProjects);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);

  const selectedProject = useMemo(
    () =>
      registeredProjects.find((p) => isSameWorkspacePath(p.path, selectedPath)) ??
      registeredProjects[0] ??
      null,
    [registeredProjects, selectedPath]
  );

  const missingProjects = useMemo(
    () => registeredProjects.filter((p) => !p.exists),
    [registeredProjects]
  );
  const missingProjectsCount = missingProjects.length;

  const [config, setConfig] = useState<ProjectConfigData | null>(null);
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [pruningMissing, setPruningMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const [nameInput, setNameInput] = useState("");
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [manualPathInput, setManualPathInput] = useState("");
  const [addingProject, setAddingProject] = useState(false);
  const [debugOptionsOpen, setDebugOptionsOpen] = useState(false);
  const [pendingZenConfirm, setPendingZenConfirm] = useState(false);
  const loadConfigSeqRef = useRef(0);

  const loadConfig = useCallback(async (projectPath: string) => {
    const seq = ++loadConfigSeqRef.current;
    setLoading(true);
    setError(null);
    setSaveNotice(null);
    try {
      const data = await getDesktopClient().projectConfigGet({ projectPath });
      if (loadConfigSeqRef.current !== seq) return;
      setConfig(data);
      setDraft(configToDraft(data));
    } catch (err) {
      if (loadConfigSeqRef.current !== seq) return;
      setConfig(null);
      setDraft(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadConfigSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setNameInput(selectedProject?.name ?? "");
  }, [selectedProject?.path, selectedProject?.name]);

  useEffect(() => {
    if (selectedProject && !isSameWorkspacePath(selectedPath, selectedProject.path)) {
      setSelectedPath(selectedProject.path);
    }
  }, [selectedProject, selectedPath, setSelectedPath]);

  useEffect(() => {
    if (!selectedProject) {
      loadConfigSeqRef.current += 1;
      setLoading(false);
      setConfig(null);
      setDraft(null);
      return;
    }
    void loadConfig(selectedProject.path);
    return () => {
      loadConfigSeqRef.current += 1;
    };
  }, [selectedProject?.path, loadConfig]);

  const isDirty = useMemo(() => {
    if (!config || !draft) return false;
    const base = configToDraft(config);
    return JSON.stringify(base) !== JSON.stringify(draft);
  }, [config, draft]);

  const handlePickOrOpenManual = async () => {
    setError(null);
    setAddingProject(true);
    try {
      await addProject();
      setManualPathOpen(false);
    } catch {
      setManualPathOpen(true);
    } finally {
      setAddingProject(false);
    }
  };

  const handleAddManualPath = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = manualPathInput.trim();
    if (!target) return;
    setError(null);
    setAddingProject(true);
    try {
      const created = await addProject(target, undefined, { createIfMissing: true });
      if (created) {
        setSelectedPath(created.path);
      }
      setManualPathInput("");
      setManualPathOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingProject(false);
    }
  };

  const handleSaveConfig = async () => {
    if (!selectedProject || !draft) return;
    setSaving(true);
    setError(null);
    setSaveNotice(null);
    try {
      const { provider, model } = decodeModelKey(draft.modelKey);
      const updated = await getDesktopClient().projectConfigUpdate({
        projectPath: selectedProject.path,
        patch: {
          instructions: draft.instructions,
          defaultProvider: provider,
          defaultModel: model,
          defaultPermissionMode: draft.defaultPermissionMode,
          runtimeProfile: draft.runtimeProfile,
          reliabilityMode: draft.reliabilityMode,
          externalEditPolicy: draft.externalEditPolicy,
          externalEditRoots: draft.externalEditRoots,
          sandboxNetworkPolicy: draft.sandboxNetworkPolicy,
          sandboxNetworkAllowedHosts: draft.sandboxNetworkAllowedHosts,
          sandboxNetworkAllowTunFakeIp: draft.sandboxNetworkAllowTunFakeIp,
          worktreeEnabled: draft.worktreeEnabled,
          worktreeLocation: draft.worktreeLocation,
          env: draft.env
        }
      });
      setConfig(updated);
      setDraft(configToDraft(updated));
      await refreshProjects();
      if (isSameWorkspacePath(selectedProject.path, activeCwd)) {
        await refreshModels();
        const nextEffectiveDefault =
          updated.defaultProvider && updated.defaultModel
            ? { provider: updated.defaultProvider, id: updated.defaultModel }
            : updated.effectiveDefaultProvider && updated.effectiveDefaultModel
              ? {
                  provider: updated.effectiveDefaultProvider,
                  id: updated.effectiveDefaultModel
                }
              : null;
        if (nextEffectiveDefault) {
          await syncProjectDefaultModel(nextEffectiveDefault, { applyToActive: true });
        } else {
          await syncProjectDefaultModel(null, { applyToActive: false });
        }
        await syncProjectDefaultPermissionMode(updated.defaultPermissionMode || null, { applyToActive: true });
      }
      setSaveNotice(t("projects.configSaved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRenameProject = async () => {
    if (!selectedProject) return;
    const trimmed = nameInput.trim();
    if (!trimmed || trimmed === selectedProject.name) return;
    setError(null);
    try {
      await updateProject(selectedProject.path, { name: trimmed });
      setSaveNotice(t("projects.nameUpdated"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveProject = async () => {
    if (!selectedProject || removing || pruningMissing) return;
    setRemoving(true);
    setError(null);
    setSaveNotice(null);
    try {
      await removeProject(selectedProject.path);
      setSaveNotice(t("projects.removedNotice", { name: selectedProject.name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(false);
    }
  };

  const handlePruneMissingProjects = async () => {
    if (missingProjectsCount === 0 || removing || pruningMissing) return;
    const count = missingProjectsCount;
    setPruningMissing(true);
    setError(null);
    setSaveNotice(null);
    try {
      await pruneMissingProjects();
      setSaveNotice(t("projects.prunedMissingNotice", { count }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruningMissing(false);
    }
  };

  const sandboxed = Boolean(bootstrap?.sandboxed);

  const modelOptions = useMemo(
    () => buildProjectModelOptions(config, draft?.modelKey, t.locale === "zh"),
    [config, draft?.modelKey, t.locale]
  );

  const permissionOptions = useMemo(() => {
    const opts: Array<{ value: PermissionMode | ""; label: string; disabled?: boolean }> = [
      { value: "", label: t("projects.permNoOverride") }
    ];
    for (const meta of PERMISSION_MODES) {
      const label = selectByLocale(t.locale, meta.labelZh, meta.label);
      const disabled = Boolean(meta.requiresSandbox && !sandboxed);
      opts.push({
        value: meta.id,
        label: disabled ? `${label} (${t("projects.sandboxOnlyTag")})` : label,
        disabled
      });
    }
    return opts;
  }, [t, sandboxed]);

  if (!selectedProject) {
    return (
      <div className="space-y-5">
        <SettingSection
          title={t("projects.emptyTitle")}
          description={t("projects.emptyDesc")}
          action={
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={addingProject}
                onClick={() => void handlePickOrOpenManual()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                {t("projects.addFolder")}
              </button>
              <button
                type="button"
                onClick={() => setManualPathOpen((v) => !v)}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t("projects.enterPath")}
              </button>
            </div>
          }
        >
          <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
            {t("projects.noProjects")}
          </div>
        </SettingSection>

        {manualPathOpen && (
          <form onSubmit={handleAddManualPath} className="flex gap-2">
            <input
              value={manualPathInput}
              onChange={(e) => setManualPathInput(e.target.value)}
              placeholder={t("projects.manualPathPlaceholder")}
              className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="submit"
              disabled={addingProject || !manualPathInput.trim()}
              className="shrink-0 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
            >
              {t("projects.addBtn")}
            </button>
          </form>
        )}

        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="project-detail-panel">
      {/* 失效项目（如已删除的 worktree 或移动后的本地目录）醒目提示条与一键清理 */}
      {missingProjectsCount > 0 && (
        <div
          data-testid="project-missing-banner"
          className="flex flex-col gap-3 rounded-xl border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {missingProjectsCount === 1
                  ? t("projects.missingBannerTitleOne", { count: missingProjectsCount })
                  : t("projects.missingBannerTitleMany", { count: missingProjectsCount })}
              </div>
              <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                {t("projects.missingBannerDesc")}
              </p>
              <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                {missingProjects
                  .slice(0, 3)
                  .map((p) => p.name || p.path)
                  .join(" · ")}
                {missingProjectsCount > 3 ? t("projects.missingMoreSuffix", { count: missingProjectsCount - 3 }) : ""}
              </div>
            </div>
          </div>
          <button
            type="button"
            data-testid="project-prune-missing-btn"
            disabled={removing || pruningMissing}
            onClick={() => void handlePruneMissingProjects()}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-lg bg-[var(--status-danger)] px-3 py-1.5 text-[12px] font-semibold text-white shadow-xs transition-colors hover:opacity-90 disabled:cursor-wait disabled:opacity-50 sm:self-center"
          >
            {pruningMissing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>
              {pruningMissing ? t("projects.cleaning") : t("projects.cleanUpMissing", { count: missingProjectsCount })}
            </span>
          </button>
        </div>
      )}

      {/* Header summary card */}
      <SettingSection
        title={t("projects.headerTitle", { name: selectedProject.name })}
        description={selectedProject.path}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" data-testid="project-add-btn" disabled={addingProject} onClick={() => void handlePickOrOpenManual()} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45">
              <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{selectByLocale(t.locale, "添加项目", "Add Project")}</span>
            </button>
            <button type="button" data-testid="project-manual-path-toggle-btn" onClick={() => setManualPathOpen((v) => !v)} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
              <span>{t("projects.enterPath")}</span>
            </button>
            <button type="button" onClick={() => void updateProject(selectedProject.path, { pinned: !selectedProject.pinned })} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]">
              {selectedProject.pinned ? <><PinOff className="h-3.5 w-3.5" /><span>{t("projects.unpin")}</span></> : <><Pin className="h-3.5 w-3.5" /><span>{t("projects.pin")}</span></>}
            </button>
            <button type="button" disabled={!selectedProject.exists} onClick={() => { void switchWorkspace(selectedProject.path); setOpen(false); }} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45">
              <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{isSameWorkspacePath(activeCwd, selectedProject.path) ? t("projects.activeWorkspace") : t("projects.openWorkspace")}</span>
            </button>
            <button type="button" data-testid="project-remove-btn" disabled={removing || pruningMissing} onClick={() => void handleRemoveProject()} className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-muted)] hover:border-[var(--status-danger)]/40 hover:text-[var(--status-danger)] disabled:cursor-wait disabled:opacity-50">
              {removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              <span>{removing ? t("projects.removing") : t("projects.removeFromList")}</span>
            </button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`rounded-full px-2 py-0.5 font-medium ${
                selectedProject.exists
                  ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
              }`}
            >
              {selectedProject.exists ? t("projects.dirExists") : t("projects.dirMissing")}
            </span>
            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
              .pi/equaxis.json {selectedProject.hasEquaxisConfig ? "✓" : "–"}
            </span>
            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
              .pi/settings.json {selectedProject.hasPiSettings ? "✓" : "–"}
            </span>
            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
              {selectedProject.sessionCount} {t("projects.sessionsSuffix")}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <input value={nameInput} onChange={(e) => setNameInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposingKeyEvent(e)) { e.preventDefault(); void handleRenameProject(); } }} aria-label={t("projects.displayNameAria")} className="h-7 w-40 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]" />
            <button type="button" disabled={!nameInput.trim() || nameInput.trim() === selectedProject.name} onClick={() => void handleRenameProject()} className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] disabled:opacity-40">{t("projects.rename")}</button>
          </div>
        </div>
      </SettingSection>

      {manualPathOpen && (
        <form data-testid="project-manual-add-form" onSubmit={handleAddManualPath} className="flex gap-2">
          <input value={manualPathInput} onChange={(e) => setManualPathInput(e.target.value)} placeholder={t("projects.manualPathPlaceholder")} className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]" />
          <button type="submit" disabled={addingProject || !manualPathInput.trim()} className="shrink-0 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50">{t("projects.addBtn")}</button>
        </form>
      )}

      {error && (
        <div
          data-testid="project-config-error"
          className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-danger)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-all">{error}</span>
        </div>
      )}

      {saveNotice && (
        <div
          data-testid="project-config-saved"
          className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]"
        >
          <Check className="h-4 w-4 shrink-0" />
          <span>{saveNotice}</span>
        </div>
      )}

      {config?.validationError && (
        <div className="flex items-start gap-2 rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-warn)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-all">
            {t("projects.validationWarningPrefix")}
            {config.validationError}
          </span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-8 text-[12.5px] text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("projects.loadingConfig")}</span>
        </div>
      ) : !selectedProject.exists ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-4 text-[12.5px] text-[var(--text-secondary)]">
          <p>{t("projects.missingDirNotice")}</p>
        </div>
      ) : draft ? (
        <>
          <SettingSection
            title={t("projects.instructionsSection")}
            description={t("projects.instructionsSectionDesc")}
          >
            <div className="space-y-2 px-4 py-3">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="eq-project-instructions"
                  className="text-[13px] font-medium text-[var(--text-primary)]"
                >
                  {t("projects.systemInstructions")}
                </label>
                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  desktop.instructions
                </span>
              </div>
              <textarea
                id="eq-project-instructions"
                data-testid="project-instructions-input"
                rows={4}
                value={draft.instructions}
                onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                placeholder={t("projects.instructionsPlaceholder")}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <SettingRow
              icon={<Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.defaultModel")}
              description={describeProjectModelSetting(config, draft.modelKey, t.locale === "zh")}
              control={
                <SelectControl
                  value={draft.modelKey}
                  options={modelOptions}
                  onChange={(val) => setDraft({ ...draft, modelKey: val })}
                  className="w-full min-w-0 max-w-full sm:w-[220px]"
                />
              }
            />

            <SettingRow
              icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.defaultPermMode")}
              description={
                !sandboxed
                  ? `${t("projects.defaultPermDesc")} · ${t("sandboxOnlyBypass")}`
                  : t("projects.defaultPermDesc")
              }
              control={
                <>
                  <SelectControl
                    value={draft.defaultPermissionMode}
                    options={permissionOptions}
                    onChange={(val) => {
                      if (val === "zen" && draft.defaultPermissionMode !== "zen") {
                        setPendingZenConfirm(true);
                        return;
                      }
                      setDraft({
                        ...draft,
                        defaultPermissionMode: val === "bypass" && !sandboxed ? draft.defaultPermissionMode : val
                      });
                    }}
                    className="w-full min-w-0 max-w-full sm:w-[220px]"
                  />
                  <ZenModeConfirmModal
                    open={pendingZenConfirm}
                    locale={t.locale}
                    onCancel={() => setPendingZenConfirm(false)}
                    onConfirm={() => {
                      setPendingZenConfirm(false);
                      setDraft((prev) => (prev ? { ...prev, defaultPermissionMode: "zen" } : prev));
                    }}
                  />
                </>
              }
            />
          </SettingSection>

          <SettingSection title={t("projects.runtimeSection")} description={t("projects.runtimeSectionDesc")}>
            {/* 常规视图去档位化：默认以全量智能按需启用呈现，Profile 降级切换收敛至可折叠高级调试选项 */}
            <div className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Layers className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">{t("projects.extensionsCapabilities")}</div>
                    <div className="text-[11px] text-[var(--text-muted)]">{t("projects.capabilitiesActiveHint", { profile: draft.runtimeProfile })}</div>
                  </div>
                </div>
                <button type="button" onClick={() => setDebugOptionsOpen((v) => !v)} className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
                  {debugOptionsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  {t("projects.advancedDebugOptions")}
                </button>
              </div>
              {debugOptionsOpen && (
                <div className="mt-2.5 flex items-center justify-between gap-3 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-base)] px-3 py-2">
                  <span className="text-[11px] text-[var(--text-secondary)]">{t("projects.runtimeProfileDebug")}</span>
                  <SegmentedControl<RuntimeProfileId> value={draft.runtimeProfile} options={[{ value: "raw", label: "raw" }, { value: "minimal", label: "minimal" }, { value: "full", label: "full" }]} onChange={(runtimeProfile) => setDraft({ ...draft, runtimeProfile })} />
                </div>
              )}
            </div>

            <SettingRow
              icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.reliabilityMode")}
              description={t("projects.reliabilityDesc")}
              control={
                <SegmentedControl<ReliabilityMode>
                  value={draft.reliabilityMode}
                  options={[
                    { value: "enforce", label: t("projects.reliabilityEnforce") },
                    { value: "audit", label: t("projects.reliabilityAudit") },
                    { value: "off", label: t("projects.reliabilityOff") }
                  ]}
                  onChange={(reliabilityMode) => setDraft({ ...draft, reliabilityMode })}
                />
              }
            />

            <SettingRow
              icon={<GitBranch className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.worktreeIsolation")}
              description={t("projects.worktreeIsolationDesc")}
              control={
                <ToggleSwitch
                  checked={draft.worktreeEnabled}
                  label={t("projects.worktreeIsolationAria")}
                  onChange={(worktreeEnabled) => setDraft({ ...draft, worktreeEnabled })}
                />
              }
            />

            <SettingRow
              title={t("projects.worktreeLocation")}
              description={t("projects.worktreeLocationDesc")}
              indented
              control={
                <SegmentedControl<WorktreeLocationMode>
                  value={draft.worktreeLocation}
                  disabled={!draft.worktreeEnabled}
                  options={[
                    { value: "project-local", label: t("projects.worktreeLocal") },
                    { value: "global-root", label: t("projects.worktreeGlobalRoot") }
                  ]}
                  onChange={(worktreeLocation) => setDraft({ ...draft, worktreeLocation })}
                />
              }
            />
          </SettingSection>

          <ProjectExternalRootsSection
            locale={t.locale}
            projectPath={selectedProject.path}
            externalEditPolicy={draft.externalEditPolicy}
            externalEditRoots={draft.externalEditRoots}
            onChangePolicy={(externalEditPolicy) => setDraft({ ...draft, externalEditPolicy })}
            onChangeRoots={(externalEditRoots) => setDraft({ ...draft, externalEditRoots })}
          />

          <ProjectSandboxNetworkSection
            locale={t.locale}
            workspaceTrusted={Boolean(config?.workspaceTrusted)}
            networkPolicy={draft.sandboxNetworkPolicy}
            allowedHosts={draft.sandboxNetworkAllowedHosts}
            allowTunFakeIp={draft.sandboxNetworkAllowTunFakeIp}
            onChangeNetworkPolicy={(sandboxNetworkPolicy) =>
              setDraft({ ...draft, sandboxNetworkPolicy })
            }
            onChangeAllowedHosts={(sandboxNetworkAllowedHosts) =>
              setDraft({ ...draft, sandboxNetworkAllowedHosts })
            }
            onChangeAllowTunFakeIp={(sandboxNetworkAllowTunFakeIp) =>
              setDraft({ ...draft, sandboxNetworkAllowTunFakeIp })
            }
          />

          <SettingSection
            title={t("projects.envSection")}
            description={t("projects.envSectionDesc")}
            action={
              <button
                type="button"
                data-testid="project-env-add-btn"
                onClick={() =>
                  setDraft({ ...draft, env: [...draft.env, { key: "", value: "" }] })
                }
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("projects.addEnvVar")}</span>
              </button>
            }
          >
            {draft.env.length === 0 ? (
              <div className="px-4 py-4 text-[12px] text-[var(--text-muted)]">
                {t("projects.noEnvVars")}
              </div>
            ) : (
              <div className="space-y-2 p-3">
                {draft.env.map((item, idx) => (
                  <div key={idx} className="grid grid-cols-1 gap-2 @[520px]:grid-cols-[minmax(0,168px)_minmax(0,1fr)_auto] @[520px]:items-center">
                    <input
                      value={item.key}
                      onChange={(e) => {
                        const next = [...draft.env];
                        next[idx] = { ...next[idx], key: e.target.value };
                        setDraft({ ...draft, env: next });
                      }}
                      placeholder="KEY_NAME"
                      className="h-8 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      value={item.value}
                      onChange={(e) => {
                        const next = [...draft.env];
                        next[idx] = { ...next[idx], value: e.target.value };
                        setDraft({ ...draft, env: next });
                      }}
                      placeholder="value"
                      className="h-8 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          env: draft.env.filter((_, i) => i !== idx)
                        })
                      }
                      aria-label={t("projects.removeEnvVar")}
                      className="flex h-8 w-8 shrink-0 items-center justify-center justify-self-end rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </SettingSection>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={!isDirty || saving}
              onClick={() => config && setDraft(configToDraft(config))}
              className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
            >
              {t("projects.resetChanges")}
            </button>
            <button
              type="button"
              data-testid="project-config-save"
              disabled={!isDirty || saving}
              onClick={() => void handleSaveConfig()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12px] font-semibold text-[var(--accent-ink)] transition-opacity disabled:opacity-45"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{t("projects.saveConfig")}</span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
};

export const SessionsGovernanceTab: React.FC = () => {
  const t = useT();
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const archiveSession = useDesktopStore((s) => s.archiveSession);
  const deleteSession = useDesktopStore((s) => s.deleteSession);
  const reassignSession = useDesktopStore((s) => s.reassignSession);
  const createUnassignedSession = useDesktopStore((s) => s.createUnassignedSession);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);

  const [allEntries, setAllEntries] = useState<GlobalSessionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [filter, setFilter] = useState<"all" | "unassigned" | "archived">("all");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [reassignTargets, setReassignTargets] = useState<Record<string, string>>({});

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await getDesktopClient().sessionsListAll();
      setAllEntries(list);
      setSelectedIds((prev) => {
        const valid = new Set(list.map((s) => s.id));
        const next = new Set<string>();
        for (const id of prev) {
          if (valid.has(id)) next.add(id);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const counts = useMemo(() => {
    let unassigned = 0;
    let archived = 0;
    for (const item of allEntries) {
      if (item.isUnassigned) unassigned += 1;
      if (item.archived) archived += 1;
    }
    return { all: allEntries.length, unassigned, archived };
  }, [allEntries]);

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allEntries.filter((item) => {
      if (filter === "unassigned" && !item.isUnassigned) return false;
      if (filter === "archived" && !item.archived) return false;
      if (!q) return true;
      return `${item.name} ${item.firstMessage} ${item.cwd} ${item.registeredProjectName ?? ""} ${item.id}`
        .toLowerCase()
        .includes(q);
    });
  }, [allEntries, filter, query]);

  const availableTargetProjects = useMemo(
    () => registeredProjects.filter((p) => p.exists),
    [registeredProjects]
  );

  const visibleIdSet = useMemo(
    () => new Set(visibleEntries.map((item) => item.id)),
    [visibleEntries]
  );

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = pruneSelectedIdsByVisible(prev, visibleIdSet);
      if (next.size === prev.size) return prev;
      if (next.size === 0) setConfirmBatchDelete(false);
      return next;
    });
  }, [visibleIdSet]);

  const visibleSelectedCount = useMemo(
    () => filterVisibleSelectedIds(selectedIds, visibleEntries).length,
    [selectedIds, visibleEntries]
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleOpenSession = async (entry: GlobalSessionEntry) => {
    await selectSession(entry, {
      keepWorkspace: entry.isScratchSession || !entry.cwdExists
    });
    setOpen(false);
  };

  const handleCreateUnassigned = async () => {
    setBusyId("__new_unassigned__");
    setError(null);
    try {
      await createUnassignedSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteOne = async (sessionId: string) => {
    setBusyId(sessionId);
    setError(null);
    setNotice(null);
    try {
      await deleteSession(sessionId);
      setConfirmDeleteId(null);
      await loadAll();
      setNotice(t("sessionsGov.deletedOne"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchDelete = async () => {
    const ids = filterVisibleSelectedIds(selectedIds, visibleEntries);
    if (ids.length === 0) return;
    setBusyId("__batch__");
    setError(null);
    setNotice(null);
    const errors: Array<{ sessionId: string; error: string }> = [];
    let deletedCount = 0;
    try {
      for (const id of ids) {
        try {
          await deleteSession(id);
          deletedCount += 1;
        } catch (err) {
          errors.push({
            sessionId: id,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
      setConfirmBatchDelete(false);
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      if (errors.length > 0) {
        setError(errors.map((e) => `${e.sessionId}: ${e.error}`).join("; "));
      }
      if (deletedCount > 0) {
        setNotice(t("sessionsGov.deletedBatch", { count: deletedCount }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchArchive = async (archived: boolean) => {
    const ids = filterVisibleSelectedIds(selectedIds, visibleEntries);
    if (ids.length === 0) return;
    setBusyId("__batch__");
    setError(null);
    try {
      for (const id of ids) {
        await archiveSession(id, archived);
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleArchiveOne = async (entry: GlobalSessionEntry) => {
    if (busyId) return;
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      await archiveSession(entry.id, !entry.archived);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleReassign = async (entry: GlobalSessionEntry) => {
    const defaultTarget =
      availableTargetProjects.find((p) => !isSameWorkspacePath(p.path, entry.cwd))?.path ??
      availableTargetProjects[0]?.path ??
      "";
    const targetCwd = reassignTargets[entry.id] || defaultTarget;
    if (!targetCwd) return;
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      await reassignSession(entry.id, targetCwd);
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      const targetName =
        availableTargetProjects.find((p) => isSameWorkspacePath(p.path, targetCwd))?.name ||
        targetCwd;
      setNotice(t("sessionsGov.reassigned", { target: targetName }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleExport = async (entry: GlobalSessionEntry, format: "json" | "markdown") => {
    setBusyId(entry.id);
    setError(null);
    try {
      const res = await getDesktopClient().sessionsExport({
        sessionId: entry.id,
        format
      });
      triggerBrowserDownload(res.fileName, res.content, format);
      setNotice(t("sessionsGov.exported", { fileName: res.fileName }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5" data-testid="sessions-governance-panel">
      <SettingSection
        title={t("sessionsGov.title")}
        description={t("sessionsGov.desc")}
        action={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>{t("sessionsGov.refresh")}</span>
            </button>
            <button
              type="button"
              data-testid="create-unassigned-session-btn"
              disabled={busyId === "__new_unassigned__"}
              onClick={() => void handleCreateUnassigned()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-semibold text-[var(--accent-ink)] disabled:opacity-50"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>{t("sessionsGov.newUnassigned")}</span>
            </button>
          </div>
        }
      >
        <div className="flex flex-col gap-3 px-4 py-3 @[620px]:flex-row @[620px]:items-center @[620px]:justify-between">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("sessionsGov.searchPlaceholder")}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
          <SegmentedControl<"all" | "unassigned" | "archived">
            value={filter}
            options={[
              { value: "all", label: `${t("sessionsGov.filterAll")} (${counts.all})` },
              {
                value: "unassigned",
                label: `${t("sessionsGov.filterUnassigned")} (${counts.unassigned})`
              },
              { value: "archived", label: `${t("sessionsGov.filterArchived")} (${counts.archived})` }
            ]}
            onChange={setFilter}
          />
        </div>
      </SettingSection>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-danger)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-all">{error}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]">
          <Check className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {visibleSelectedCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)]/35 px-3.5 py-2.5">
          <div className="flex items-center gap-3 text-[12px]">
            <span className="font-semibold text-[var(--text-primary)]">
              {t("sessionsGov.selectedCount", { count: visibleSelectedCount })}
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedIds(new Set(visibleEntries.map((item) => item.id)))
              }
              className="text-[var(--accent-primary)] hover:underline"
            >
              {t("sessionsGov.selectAll")}
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set());
                setConfirmBatchDelete(false);
              }}
              className="text-[var(--text-secondary)] hover:underline"
            >
              {t("sessionsGov.clearSelection")}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busyId === "__batch__"}
              onClick={() => void handleBatchArchive(true)}
              className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)]"
            >
              {t("sessionsGov.batchArchive")}
            </button>
            <button
              type="button"
              disabled={busyId === "__batch__"}
              onClick={() => void handleBatchArchive(false)}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]"
            >
              {t("sessionsGov.unarchive")}
            </button>
            {confirmBatchDelete ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyId === "__batch__"}
                  onClick={() => void handleBatchDelete()}
                  className="rounded-md bg-[var(--status-danger)] px-2.5 py-1 text-[11.5px] font-semibold text-white"
                >
                  {t("sessionsGov.confirmBatchDelete")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmBatchDelete(false)}
                  className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)]"
                >
                  {t("sessionsGov.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmBatchDelete(true)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--status-danger)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("sessionsGov.batchDelete")}</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
        {loading && allEntries.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("sessionsGov.scanning")}</span>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
            {t("sessionsGov.empty")}
          </div>
        ) : (
          visibleEntries.map((entry) => {
            const isChecked = selectedIds.has(entry.id);
            const targetDefault =
              availableTargetProjects.find((p) => !isSameWorkspacePath(p.path, entry.cwd))?.path ??
              availableTargetProjects[0]?.path ??
              "";
            const targetValue = reassignTargets[entry.id] || targetDefault;

            return (
              <div
                key={entry.id}
                data-testid={`gov-session-${entry.id}`}
                className="flex flex-col gap-2.5 px-4 py-3 transition-colors hover:bg-[var(--bg-hover)]/45"
              >
                <div className="flex items-start gap-2.5">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => toggleSelect(entry.id)}
                    aria-label={entry.name}
                    className="mt-1 h-3.5 w-3.5 rounded border-[var(--border-strong)] accent-[var(--accent-primary)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {entry.customName || entry.name || entry.firstMessage || entry.id}
                      </span>
                      {entry.isScratchSession ? (
                        <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)]">
                          {t("sessionsGov.badgeScratch")}
                        </span>
                      ) : !entry.cwdExists ? (
                        <span className="rounded-full bg-[var(--status-danger-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-danger)]">
                          {t("sessionsGov.badgeMissingDir")}
                        </span>
                      ) : entry.registeredProjectName ? (
                        <span className="rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]">
                          {entry.registeredProjectName}
                        </span>
                      ) : (
                        <span className="rounded-full bg-[var(--status-warn-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-warn)]">
                          {t("sessionsGov.badgeUnregistered")}
                        </span>
                      )}
                      {entry.archived && (
                        <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                          {t("sessionsGov.badgeArchived")}
                        </span>
                      )}
                    </div>
                    {entry.firstMessage && (
                      <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-secondary)]">
                        {entry.firstMessage}
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                      <span className="max-w-full truncate sm:max-w-[340px]">{entry.cwd || "(none)"}</span>
                      <span>·</span>
                      <span>
                        {entry.messageCount} {t("sessionsGov.msgsSuffix")}
                      </span>
                      <span>·</span>
                      <span>{formatFileSize(entry.fileSizeBytes)}</span>
                      <span>·</span>
                      <span>{formatShortTime(entry.updatedAt, t)}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                  {/* Reassign project selector */}
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                    {availableTargetProjects.length > 0 && (
                      <>
                        <FolderInput className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <EquaxisSelect
                          size="sm"
                          value={targetValue}
                          onChange={(val) =>
                            setReassignTargets((prev) => ({ ...prev, [entry.id]: val }))
                          }
                          ariaLabel={t("sessionsGov.targetProjectAria")}
                          className="w-[176px]"
                          options={availableTargetProjects.map((proj) => ({
                            value: proj.path,
                            label: proj.name
                          }))}
                        />
                        <button
                          type="button"
                          disabled={
                            busyId === entry.id ||
                            !targetValue ||
                            isSameWorkspacePath(targetValue, entry.cwd)
                          }
                          onClick={() => void handleReassign(entry)}
                          className="h-7 shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40"
                        >
                          {t("sessionsGov.reassignBtn")}
                        </button>
                      </>
                    )}
                  </div>

                  {/* Row action buttons */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleOpenSession(entry)}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>{t("sessionsGov.open")}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === entry.id}
                      onClick={() => void handleExport(entry, "markdown")}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="h-3 w-3" />
                      <span>MD</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === entry.id}
                      onClick={() => void handleExport(entry, "json")}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="h-3 w-3" />
                      <span>JSON</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === entry.id || busyId === "__batch__"}
                      onClick={() => void handleArchiveOne(entry)}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
                    >
                      {entry.archived ? (
                        <>
                          <ArchiveRestore className="h-3 w-3" />
                          <span>{t("sessionsGov.restore")}</span>
                        </>
                      ) : (
                        <>
                          <Archive className="h-3 w-3" />
                          <span>{t("sessionsGov.archive")}</span>
                        </>
                      )}
                    </button>
                    {confirmDeleteId === entry.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === entry.id}
                          onClick={() => void handleDeleteOne(entry.id)}
                          className="h-7 rounded-md bg-[var(--status-danger)] px-2 text-[11px] font-semibold text-white"
                        >
                          {t("sessionsGov.confirmDeleteOne")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="h-7 rounded-md border border-[var(--border-subtle)] px-2 text-[11px] text-[var(--text-secondary)]"
                        >
                          {t("sessionsGov.cancel")}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(entry.id)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--status-danger)] hover:border-[var(--status-danger)]/40"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>{t("sessionsGov.delete")}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
