import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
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
  type ProjectEnvEntry,
  type ReliabilityMode,
  type RuntimeProfileId,
  type WorktreeLocationMode
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

interface ProjectDraft {
  instructions: string;
  modelKey: string;
  defaultPermissionMode: PermissionMode | "";
  runtimeProfile: RuntimeProfileId;
  reliabilityMode: ReliabilityMode;
  worktreeEnabled: boolean;
  worktreeLocation: WorktreeLocationMode;
  env: ProjectEnvEntry[];
}

function encodeModelKey(provider: string, modelId: string): string {
  return provider && modelId ? `${provider}\u0000${modelId}` : "";
}

function decodeModelKey(key: string): { provider: string; model: string } {
  if (!key) return { provider: "", model: "" };
  const sep = key.indexOf("\u0000");
  if (sep === -1) return { provider: "", model: "" };
  return { provider: key.slice(0, sep), model: key.slice(sep + 1) };
}

function normalizeWorkspacePathKey(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isSameWorkspacePath(a: string, b: string): boolean {
  const ka = normalizeWorkspacePathKey(a);
  const kb = normalizeWorkspacePathKey(b);
  return Boolean(ka && kb && ka === kb);
}

function configToDraft(cfg: ProjectConfigData): ProjectDraft {
  return {
    instructions: cfg.instructions,
    modelKey: encodeModelKey(cfg.defaultProvider, cfg.defaultModel),
    defaultPermissionMode: cfg.defaultPermissionMode,
    runtimeProfile: cfg.runtimeProfile,
    reliabilityMode: cfg.reliabilityMode,
    worktreeEnabled: cfg.worktreeEnabled,
    worktreeLocation: cfg.worktreeLocation,
    env: cfg.env.map((item) => ({ ...item }))
  };
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatShortTime(iso: string, isZh: boolean): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return isZh ? "刚刚" : "just now";
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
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
  URL.revokeObjectURL(url);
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
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";
  const activeCwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const selectedPath = useDesktopStore((s) => s.settingsSelectedProject);
  const setSelectedPath = useDesktopStore((s) => s.setSettingsSelectedProject);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const syncProjectDefaultModel = useDesktopStore((s) => s.syncProjectDefaultModel);
  const addProject = useDesktopStore((s) => s.addProject);
  const updateProject = useDesktopStore((s) => s.updateProject);
  const removeProject = useDesktopStore((s) => s.removeProject);
  const pruneMissingProjects = useDesktopStore((s) => s.pruneMissingProjects);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);

  const selectedProject = useMemo(
    () =>
      registeredProjects.find((p) => p.path === selectedPath) ??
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

  const loadConfig = useCallback(async (projectPath: string) => {
    setLoading(true);
    setError(null);
    setSaveNotice(null);
    try {
      const data = await getDesktopClient().projectConfigGet({ projectPath });
      setConfig(data);
      setDraft(configToDraft(data));
    } catch (err) {
      setConfig(null);
      setDraft(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedProject) {
      setConfig(null);
      setDraft(null);
      setNameInput("");
      return;
    }
    setNameInput(selectedProject.name);
    if (selectedPath !== selectedProject.path) {
      setSelectedPath(selectedProject.path);
    }
    void loadConfig(selectedProject.path);
  }, [selectedProject?.path, loadConfig, selectedPath, setSelectedPath]);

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
        if (updated.defaultProvider && updated.defaultModel) {
          await syncProjectDefaultModel(
            { provider: updated.defaultProvider, id: updated.defaultModel },
            { applyToActive: true }
          );
        } else {
          await syncProjectDefaultModel(null, { applyToActive: false });
        }
      }
      setSaveNotice(isZh ? "已保存并校验项目配置 (.pi/equaxis.json)" : "Project config validated & saved");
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
      setSaveNotice(isZh ? "项目显示名称已更新" : "Project name updated");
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
      setSaveNotice(
        isZh ? `已将「${selectedProject.name}」移出列表` : `Removed "${selectedProject.name}" from list`
      );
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
      setSaveNotice(
        isZh
          ? `已清理 ${count} 个失效项目记录`
          : `Cleaned up ${count} missing project entries`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruningMissing(false);
    }
  };

  const sandboxed = Boolean(bootstrap?.sandboxed);

  const modelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: "", label: isZh ? "跟随全局默认模型" : "Follow global default" }
    ];
    for (const m of config?.availableModels ?? []) {
      const key = encodeModelKey(m.provider, m.id);
      opts.push({ value: key, label: `${m.provider} / ${m.name || m.id}` });
    }
    if (draft?.modelKey && !opts.some((o) => o.value === draft.modelKey)) {
      const { provider, model } = decodeModelKey(draft.modelKey);
      opts.push({
        value: draft.modelKey,
        label: `${provider} / ${model} (${isZh ? "已配置" : "configured"})`
      });
    }
    return opts;
  }, [config?.availableModels, draft?.modelKey, isZh]);

  const permissionOptions = useMemo(() => {
    const opts: Array<{ value: PermissionMode | ""; label: string }> = [
      { value: "", label: isZh ? "不覆盖（保持当前模式）" : "No override (keep current)" }
    ];
    for (const meta of PERMISSION_MODES) {
      if (meta.requiresSandbox && !sandboxed) {
        opts.push({
          value: meta.id,
          label: `${isZh ? meta.labelZh : meta.label} (${isZh ? "仅限沙箱" : "Sandbox only"})`
        });
      } else {
        opts.push({ value: meta.id, label: isZh ? meta.labelZh : meta.label });
      }
    }
    return opts;
  }, [isZh, sandboxed]);

  if (!selectedProject) {
    return (
      <div className="space-y-5">
        <SettingSection
          title={isZh ? "项目注册表与单项目配置" : "Project Registry & Overrides"}
          description={
            isZh
              ? "在左侧「项目列表」中添加或选中任意项目目录，即可单独配置项目指令、默认模型、权限与环境变量。"
              : "Add or select a project folder from the sidebar to configure per-project instructions, model, permission mode, and env vars."
          }
          action={
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={addingProject}
                onClick={() => void handlePickOrOpenManual()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                {isZh ? "选择项目目录" : "Add Folder"}
              </button>
              <button
                type="button"
                onClick={() => setManualPathOpen((v) => !v)}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {isZh ? "输入路径" : "Enter path"}
              </button>
            </div>
          }
        >
          <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
            {isZh ? "暂无已注册项目，点击右上角添加工作区目录。" : "No registered projects yet."}
          </div>
        </SettingSection>

        {manualPathOpen && (
          <form onSubmit={handleAddManualPath} className="flex gap-2">
            <input
              value={manualPathInput}
              onChange={(e) => setManualPathInput(e.target.value)}
              placeholder={
                isZh
                  ? "输入项目路径（不存在将自动创建目录）"
                  : "Enter project path (created automatically if missing)"
              }
              className="h-8 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="submit"
              disabled={addingProject || !manualPathInput.trim()}
              className="rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
            >
              {isZh ? "添加" : "Add"}
            </button>
          </form>
        )}

        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[12px] text-red-500">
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
          className="flex flex-col gap-3 rounded-xl border border-amber-500/45 bg-amber-500/10 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {isZh
                  ? `检测到 ${missingProjectsCount} 个失效项目（磁盘目录已不存在）`
                  : `${missingProjectsCount} missing project ${missingProjectsCount === 1 ? "entry" : "entries"} detected`}
              </div>
              <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                {isZh
                  ? "多由已清理的 git worktree 或移动/删除本地文件夹引起。一键清理仅从工作台列表移除失效项，不会删除历史会话记录。"
                  : "Likely caused by removed git worktrees or moved folders. Cleanup only removes stale entries from the workspace list and preserves session history."}
              </p>
              <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                {missingProjects
                  .slice(0, 3)
                  .map((p) => p.name || p.path)
                  .join(" · ")}
                {missingProjectsCount > 3
                  ? isZh
                    ? ` 等共 ${missingProjectsCount} 项`
                    : ` (+${missingProjectsCount - 3} more)`
                  : ""}
              </div>
            </div>
          </div>
          <button
            type="button"
            data-testid="project-prune-missing-btn"
            disabled={removing || pruningMissing}
            onClick={() => void handlePruneMissingProjects()}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-lg bg-red-600 px-3 py-1.5 text-[12px] font-semibold text-white shadow-xs transition-colors hover:bg-red-500 disabled:cursor-wait disabled:opacity-50 sm:self-center"
          >
            {pruningMissing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>
              {pruningMissing
                ? isZh
                  ? "清理中..."
                  : "Cleaning..."
                : isZh
                  ? `清理 ${missingProjectsCount} 个失效项目`
                  : `Clean Up ${missingProjectsCount} Missing`}
            </span>
          </button>
        </div>
      )}

      {/* Header summary card */}
      <SettingSection
        title={isZh ? `项目配置 · ${selectedProject.name}` : `Project · ${selectedProject.name}`}
        description={selectedProject.path}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void updateProject(selectedProject.path, { pinned: !selectedProject.pinned })}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
            >
              {selectedProject.pinned ? (
                <>
                  <PinOff className="h-3.5 w-3.5" />
                  <span>{isZh ? "取消置顶" : "Unpin"}</span>
                </>
              ) : (
                <>
                  <Pin className="h-3.5 w-3.5" />
                  <span>{isZh ? "置顶" : "Pin"}</span>
                </>
              )}
            </button>
            <button
              type="button"
              disabled={!selectedProject.exists}
              onClick={() => {
                void switchWorkspace(selectedProject.path);
                setOpen(false);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
            >
              <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{activeCwd === selectedProject.path ? (isZh ? "当前工作区" : "Active") : (isZh ? "切换工作区" : "Open")}</span>
            </button>
            <button
              type="button"
              data-testid="project-remove-btn"
              disabled={removing || pruningMissing}
              onClick={() => void handleRemoveProject()}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-muted)] hover:border-red-500/40 hover:text-red-500 disabled:cursor-wait disabled:opacity-50"
            >
              {removing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              <span>
                {removing
                  ? isZh
                    ? "移除中..."
                    : "Removing..."
                  : isZh
                    ? "移出列表"
                    : "Remove"}
              </span>
            </button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`rounded-full px-2 py-0.5 font-medium ${
                selectedProject.exists
                  ? "bg-emerald-500/12 text-emerald-500"
                  : "bg-red-500/12 text-red-500"
              }`}
            >
              {selectedProject.exists
                ? isZh
                  ? "目录可用"
                  : "Directory exists"
                : isZh
                  ? "目录缺失"
                  : "Missing on disk"}
            </span>
            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
              .pi/equaxis.json {selectedProject.hasEquaxisConfig ? "✓" : "–"}
            </span>
            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
              .pi/settings.json {selectedProject.hasPiSettings ? "✓" : "–"}
            </span>
            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
              {selectedProject.sessionCount} {isZh ? "个会话" : "sessions"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleRenameProject();
                }
              }}
              aria-label={isZh ? "项目显示名称" : "Project display name"}
              className="h-7 w-40 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="button"
              disabled={!nameInput.trim() || nameInput.trim() === selectedProject.name}
              onClick={() => void handleRenameProject()}
              className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] disabled:opacity-40"
            >
              {isZh ? "重命名" : "Rename"}
            </button>
          </div>
        </div>
      </SettingSection>

      {error && (
        <div
          data-testid="project-config-error"
          className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-[12px] text-red-500"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-all">{error}</span>
        </div>
      )}

      {saveNotice && (
        <div
          data-testid="project-config-saved"
          className="flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-[12px] text-emerald-500"
        >
          <Check className="h-4 w-4 shrink-0" />
          <span>{saveNotice}</span>
        </div>
      )}

      {config?.validationError && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-500">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-all">
            {isZh ? "现有配置文件存在异常：" : "Existing config warning: "}
            {config.validationError}
          </span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-8 text-[12.5px] text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{isZh ? "正在读取项目配置..." : "Loading project config..."}</span>
        </div>
      ) : !selectedProject.exists ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-4 text-[12.5px] text-[var(--text-secondary)]">
          <p>
            {isZh
              ? "该目录在磁盘上已不存在，无法编辑 .pi/equaxis.json。您可以前往「未归属项目 → 会话列表」迁移或清理其历史会话，或使用上方提示条一键清理失效项目。"
              : "This project directory no longer exists on disk. Reassign or delete its orphaned sessions in Unassigned → Sessions list, or clean up missing entries using the banner above."}
          </p>
        </div>
      ) : draft ? (
        <>
          <SettingSection
            title={isZh ? "项目指令与默认行为" : "Instructions & Defaults"}
            description={
              isZh
                ? "写入 .pi/equaxis.json 与 .pi/settings.json，仅对当前项目生效。"
                : "Stored in .pi/equaxis.json and .pi/settings.json."
            }
          >
            <div className="space-y-2 px-4 py-3">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="eq-project-instructions"
                  className="text-[13px] font-medium text-[var(--text-primary)]"
                >
                  {isZh ? "项目级系统指令" : "Project System Instructions"}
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
                placeholder={
                  isZh
                    ? "例如：代码变更必须附带 Vitest 单测；提交前运行 npm run typecheck..."
                    : "e.g., Always write tests alongside code edits..."
                }
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <SettingRow
              icon={<Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={isZh ? "项目默认模型" : "Project Default Model"}
              description={
                isZh ? "写入 .pi/settings.json (defaultProvider / defaultModel)" : "Written to .pi/settings.json"
              }
              control={
                <SelectControl
                  value={draft.modelKey}
                  options={modelOptions}
                  onChange={(val) => setDraft({ ...draft, modelKey: val })}
                  className="min-w-[220px]"
                />
              }
            />

            <SettingRow
              icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={isZh ? "切换工作区时的默认权限模式" : "Default Permission Mode on Open"}
              description={
                isZh
                  ? "切换到该项目时自动应用（非沙箱环境自动拦截 bypass）"
                  : "Auto-applied when switching to this project (bypass blocked off-sandbox)"
              }
              control={
                <SelectControl
                  value={draft.defaultPermissionMode}
                  options={permissionOptions}
                  onChange={(val) =>
                    setDraft({
                      ...draft,
                      defaultPermissionMode:
                        val === "bypass" && !sandboxed ? draft.defaultPermissionMode : val
                    })
                  }
                  className="min-w-[220px]"
                />
              }
            />
          </SettingSection>

          <SettingSection
            title={isZh ? "Equaxis 运行时与隔离策略" : "Runtime, Reliability & Worktree"}
            description={
              isZh
                ? "写入 .pi/equaxis.json，保存前自动经过核心 schema 校验。"
                : "Validated by core equaxis-config schema before writing."
            }
          >
            <SettingRow
              icon={<Layers className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={isZh ? "Runtime Profile" : "Runtime Profile"}
              description={
                isZh ? "控制内置扩展加载档位 (runtime.profile)" : "Extension profile for this repository"
              }
              control={
                <SegmentedControl<RuntimeProfileId>
                  value={draft.runtimeProfile}
                  options={[
                    { value: "raw", label: "raw" },
                    { value: "minimal", label: "minimal" },
                    { value: "standard", label: "standard" },
                    { value: "full", label: "full" }
                  ]}
                  onChange={(runtimeProfile) => setDraft({ ...draft, runtimeProfile })}
                />
              }
            />

            <SettingRow
              icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={isZh ? "Reliability Guard 模式" : "Reliability Mode"}
              description={
                isZh ? "高风险动作与路径护栏级别 (reliability.mode)" : "Determinism & safety enforcement level"
              }
              control={
                <SegmentedControl<ReliabilityMode>
                  value={draft.reliabilityMode}
                  options={[
                    { value: "enforce", label: isZh ? "强制 (enforce)" : "enforce" },
                    { value: "audit", label: isZh ? "审计 (audit)" : "audit" },
                    { value: "off", label: isZh ? "关闭 (off)" : "off" }
                  ]}
                  onChange={(reliabilityMode) => setDraft({ ...draft, reliabilityMode })}
                />
              }
            />

            <SettingRow
              icon={<GitBranch className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={isZh ? "启用子智能体 Worktree 隔离" : "Subagent Worktree Isolation"}
              description={
                isZh ? "控制 subagents.isolation.worktree" : "Controls subagents.isolation.worktree"
              }
              control={
                <ToggleSwitch
                  checked={draft.worktreeEnabled}
                  label={isZh ? "启用 Worktree 隔离" : "Worktree isolation"}
                  onChange={(worktreeEnabled) => setDraft({ ...draft, worktreeEnabled })}
                />
              }
            />

            <SettingRow
              title={isZh ? "Worktree 存放位置偏好" : "Worktree Location"}
              description={
                isZh ? "项目隔离分支工作树放置方式 (desktop.worktreeLocation)" : "Where isolated git worktrees are created"
              }
              indented
              control={
                <SegmentedControl<WorktreeLocationMode>
                  value={draft.worktreeLocation}
                  disabled={!draft.worktreeEnabled}
                  options={[
                    { value: "project-local", label: isZh ? "仓库同级" : "Project-local" },
                    { value: "global-root", label: isZh ? "全局集中目录" : "Global root" }
                  ]}
                  onChange={(worktreeLocation) => setDraft({ ...draft, worktreeLocation })}
                />
              }
            />
          </SettingSection>

          <SettingSection
            title={isZh ? "项目级环境变量" : "Project Environment Variables"}
            description={
              isZh
                ? "在启动该项目 Pi RPC 子进程时注入。为保障安全，PATH、NODE_OPTIONS、LD_*、DYLD_*、EQUAXIS_*、HOME 等系统控制变量禁止覆盖。"
                : "Injected into this project's Agent runtime. Dangerous host keys (PATH, NODE_OPTIONS, LD_*, DYLD_*, EQUAXIS_*, HOME) are blocked."
            }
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
                <span>{isZh ? "添加变量" : "Add Env Var"}</span>
              </button>
            }
          >
            {draft.env.length === 0 ? (
              <div className="px-4 py-4 text-[12px] text-[var(--text-muted)]">
                {isZh ? "尚未配置项目环境变量。" : "No project environment variables configured."}
              </div>
            ) : (
              <div className="space-y-2 p-3">
                {draft.env.map((item, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      value={item.key}
                      onChange={(e) => {
                        const next = [...draft.env];
                        next[idx] = { ...next[idx], key: e.target.value };
                        setDraft({ ...draft, env: next });
                      }}
                      placeholder="KEY_NAME"
                      className="h-8 w-44 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      value={item.value}
                      onChange={(e) => {
                        const next = [...draft.env];
                        next[idx] = { ...next[idx], value: e.target.value };
                        setDraft({ ...draft, env: next });
                      }}
                      placeholder="value"
                      className="h-8 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          env: draft.env.filter((_, i) => i !== idx)
                        })
                      }
                      aria-label={isZh ? "删除变量" : "Remove env var"}
                      className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-red-500"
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
              {isZh ? "重置修改" : "Reset"}
            </button>
            <button
              type="button"
              data-testid="project-config-save"
              disabled={!isDirty || saving}
              onClick={() => void handleSaveConfig()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12px] font-semibold text-[var(--accent-ink)] transition-opacity disabled:opacity-45"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{isZh ? "保存项目配置" : "Save Project Config"}</span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
};

export const SessionsGovernanceTab: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const archiveSession = useDesktopStore((s) => s.archiveSession);
  const deleteSession = useDesktopStore((s) => s.deleteSession);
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
      setNotice(isZh ? "已永久删除会话 JSONL 文件" : "Session JSONL permanently deleted");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchDelete = async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setBusyId("__batch__");
    setError(null);
    setNotice(null);
    try {
      const res = await getDesktopClient().sessionsDelete({ sessionIds: ids });
      setConfirmBatchDelete(false);
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      if (res.errors.length > 0) {
        setError(res.errors.map((e) => `${e.sessionId}: ${e.error}`).join("; "));
      }
      if (res.deletedIds.length > 0) {
        setNotice(
          isZh
            ? `已永久删除 ${res.deletedIds.length} 个会话`
            : `Permanently deleted ${res.deletedIds.length} sessions`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchArchive = async (archived: boolean) => {
    const ids = [...selectedIds];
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

  const handleReassign = async (entry: GlobalSessionEntry) => {
    const defaultTarget =
      availableTargetProjects.find((p) => p.path !== entry.cwd)?.path ??
      availableTargetProjects[0]?.path ??
      "";
    const targetCwd = reassignTargets[entry.id] || defaultTarget;
    if (!targetCwd) return;
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      const res = await getDesktopClient().sessionsReassign({
        sessionId: entry.id,
        targetCwd
      });
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      setNotice(
        isZh
          ? `已将会话迁移至 ${res.session.registeredProjectName || targetCwd}`
          : `Reassigned session to ${res.session.registeredProjectName || targetCwd}`
      );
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
      setNotice(isZh ? `已导出 ${res.fileName}` : `Exported ${res.fileName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5" data-testid="sessions-governance-panel">
      <SettingSection
        title={isZh ? "未归属项目 / 全量会话治理" : "Unassigned & Global Session Governance"}
        description={
          isZh
            ? "集中管理跨项目会话、无目录临时会话及目录已删除的孤立会话；支持归属迁移、Markdown/JSON 导出与永久删除。"
            : "Inspect cross-project, scratch unassigned, and orphaned sessions; reassign to projects, export JSON/Markdown, or permanently delete."
        }
        action={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>{isZh ? "刷新" : "Refresh"}</span>
            </button>
            <button
              type="button"
              data-testid="create-unassigned-session-btn"
              disabled={busyId === "__new_unassigned__"}
              onClick={() => void handleCreateUnassigned()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-semibold text-[var(--accent-ink)] disabled:opacity-50"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>{isZh ? "新建未归属会话" : "New Unassigned Session"}</span>
            </button>
          </div>
        }
      >
        <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={isZh ? "搜索会话标题、首句、项目路径或 ID..." : "Search sessions by title, path, or ID..."}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
          <SegmentedControl<"all" | "unassigned" | "archived">
            value={filter}
            options={[
              { value: "all", label: `${isZh ? "全部" : "All"} (${counts.all})` },
              {
                value: "unassigned",
                label: `${isZh ? "未归属 / 孤立" : "Unassigned"} (${counts.unassigned})`
              },
              { value: "archived", label: `${isZh ? "已归档" : "Archived"} (${counts.archived})` }
            ]}
            onChange={setFilter}
          />
        </div>
      </SettingSection>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-[12px] text-red-500">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-all">{error}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-[12px] text-emerald-500">
          <Check className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {selectedIds.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)]/35 px-3.5 py-2.5">
          <div className="flex items-center gap-3 text-[12px]">
            <span className="font-semibold text-[var(--text-primary)]">
              {isZh ? `已选中 ${selectedIds.size} 个会话` : `${selectedIds.size} selected`}
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedIds(new Set(visibleEntries.map((item) => item.id)))
              }
              className="text-[var(--accent-primary)] hover:underline"
            >
              {isZh ? "全选当前" : "Select all"}
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set());
                setConfirmBatchDelete(false);
              }}
              className="text-[var(--text-secondary)] hover:underline"
            >
              {isZh ? "清空选择" : "Clear"}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busyId === "__batch__"}
              onClick={() => void handleBatchArchive(true)}
              className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)]"
            >
              {isZh ? "批量归档" : "Archive"}
            </button>
            <button
              type="button"
              disabled={busyId === "__batch__"}
              onClick={() => void handleBatchArchive(false)}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]"
            >
              {isZh ? "取消归档" : "Unarchive"}
            </button>
            {confirmBatchDelete ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyId === "__batch__"}
                  onClick={() => void handleBatchDelete()}
                  className="rounded-md bg-red-600 px-2.5 py-1 text-[11.5px] font-semibold text-white"
                >
                  {isZh ? "确认永久删除" : "Confirm Delete"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmBatchDelete(false)}
                  className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)]"
                >
                  {isZh ? "取消" : "Cancel"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmBatchDelete(true)}
                className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11.5px] font-medium text-red-500"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{isZh ? "批量删除" : "Delete"}</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
        {loading && allEntries.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{isZh ? "正在扫描全部会话..." : "Scanning sessions..."}</span>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
            {isZh ? "当前筛选条件下没有会话记录。" : "No sessions match the current filter."}
          </div>
        ) : (
          visibleEntries.map((entry) => {
            const isChecked = selectedIds.has(entry.id);
            const targetDefault =
              availableTargetProjects.find((p) => p.path !== entry.cwd)?.path ??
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
                          {isZh ? "未归属临时会话" : "Scratch Unassigned"}
                        </span>
                      ) : !entry.cwdExists ? (
                        <span className="rounded-full bg-red-500/12 px-2 py-0.5 text-[10.5px] font-medium text-red-500">
                          {isZh ? "目录已失效" : "Missing Directory"}
                        </span>
                      ) : entry.registeredProjectName ? (
                        <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-500">
                          {entry.registeredProjectName}
                        </span>
                      ) : (
                        <span className="rounded-full bg-amber-500/12 px-2 py-0.5 text-[10.5px] font-medium text-amber-500">
                          {isZh ? "未加入项目列表" : "Unregistered Folder"}
                        </span>
                      )}
                      {entry.archived && (
                        <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                          {isZh ? "已归档" : "Archived"}
                        </span>
                      )}
                    </div>
                    {entry.firstMessage && (
                      <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-secondary)]">
                        {entry.firstMessage}
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                      <span className="max-w-[340px] truncate">{entry.cwd || "(none)"}</span>
                      <span>·</span>
                      <span>
                        {entry.messageCount} {isZh ? "条消息" : "msgs"}
                      </span>
                      <span>·</span>
                      <span>{formatFileSize(entry.fileSizeBytes)}</span>
                      <span>·</span>
                      <span>{formatShortTime(entry.updatedAt, isZh)}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                  {/* Reassign project selector */}
                  <div className="flex items-center gap-1.5">
                    {availableTargetProjects.length > 0 && (
                      <>
                        <FolderInput className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <EquaxisSelect
                          size="sm"
                          value={targetValue}
                          onChange={(val) =>
                            setReassignTargets((prev) => ({ ...prev, [entry.id]: val }))
                          }
                          ariaLabel={isZh ? "归属目标项目" : "Target project"}
                          className="w-[176px]"
                          options={availableTargetProjects.map((proj) => ({
                            value: proj.path,
                            label: proj.name
                          }))}
                        />
                        <button
                          type="button"
                          disabled={busyId === entry.id || !targetValue || targetValue === entry.cwd}
                          onClick={() => void handleReassign(entry)}
                          className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40"
                        >
                          {isZh ? "归属到此项目" : "Move"}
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
                      <span>{isZh ? "打开" : "Open"}</span>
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
                      disabled={busyId === entry.id}
                      onClick={async () => {
                        await archiveSession(entry.id, !entry.archived);
                        await loadAll();
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {entry.archived ? (
                        <>
                          <ArchiveRestore className="h-3 w-3" />
                          <span>{isZh ? "恢复" : "Restore"}</span>
                        </>
                      ) : (
                        <>
                          <Archive className="h-3 w-3" />
                          <span>{isZh ? "归档" : "Archive"}</span>
                        </>
                      )}
                    </button>
                    {confirmDeleteId === entry.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === entry.id}
                          onClick={() => void handleDeleteOne(entry.id)}
                          className="h-7 rounded-md bg-red-600 px-2 text-[11px] font-semibold text-white"
                        >
                          {isZh ? "确认删除" : "Confirm"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="h-7 rounded-md border border-[var(--border-subtle)] px-2 text-[11px] text-[var(--text-secondary)]"
                        >
                          {isZh ? "取消" : "Cancel"}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(entry.id)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-red-500 hover:border-red-500/40"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>{isZh ? "删除" : "Delete"}</span>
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
