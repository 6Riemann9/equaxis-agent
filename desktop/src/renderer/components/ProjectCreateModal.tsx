import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Check,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Pin,
  Search,
  X
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { useDesktopStore } from "../store/useDesktopStore";

const INVALID_FOLDER_CHARS_RE = /[:*?"<>|\u0000-\u001f]/;

/**
 * 规范化项目路径以支持跨平台一致比较（处理反斜杠、末尾分隔符与 Windows 盘符大小写）。
 */
function normalizeProjectPathKey(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized) return "";
  const trimmed =
    normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)
      ? normalized
      : normalized.replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(trimmed) || rawPath.includes("\\")) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/**
 * 判断两个项目路径是否指向同一目录。
 */
function isSameProjectPath(a: string, b: string): boolean {
  const ka = normalizeProjectPathKey(a);
  const kb = normalizeProjectPathKey(b);
  return Boolean(ka && kb && ka === kb);
}

/**
 * 基于当前工作区路径推导新项目的默认上级目录（例如 `D:\test\equaxis-agent` → `D:\test`）。
 */
export function deriveDefaultParentDir(cwd: string): string {
  const raw = typeof cwd === "string" ? cwd.trim() : "";
  if (!raw) return "";

  const isWin = /^[A-Za-z]:/.test(raw) || raw.includes("\\");
  const rootMatch = raw.match(/^[A-Za-z]:[\\/]?$/);
  if (rootMatch) {
    return `${raw.slice(0, 2)}\\`;
  }

  const trimmed = raw.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return isWin ? "" : "/";
  }

  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash < 0) {
    return "";
  }
  if (lastSlash === 0) {
    return "/";
  }
  if (lastSlash === 2 && /^[A-Za-z]:/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}\\`;
  }
  return trimmed.slice(0, lastSlash);
}

/**
 * 校验并清洗用户输入的空白项目文件夹名称，拦截路径分隔符、相对跳转与非法文件系统字符。
 */
export function sanitizeNewFolderName(
  raw: string,
  isZh = true
): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) {
    return { ok: false, error: isZh ? "项目文件夹名称不能为空" : "Project folder name cannot be empty" };
  }
  if (name === "." || name === "..") {
    return { ok: false, error: isZh ? "项目名称不能为 . 或 .." : "Project name cannot be . or .." };
  }
  if (name.includes("/") || name.includes("\\")) {
    return { ok: false, error: isZh ? "项目名称不能包含路径分隔符（/ 或 \\）" : "Project name cannot contain path separators (/ or \\)" };
  }
  if (INVALID_FOLDER_CHARS_RE.test(name)) {
    return { ok: false, error: isZh ? "项目名称包含非法字符（: * ? \" < > |）" : "Project name contains invalid characters (: * ? \" < > |)" };
  }
  if (name.endsWith(".")) {
    return { ok: false, error: isZh ? "项目名称不能以点号结尾" : "Project name cannot end with a dot" };
  }
  return { ok: true, name };
}

/**
 * 安全拼接上级目录与子文件夹名，自动适配 Windows 反斜杠与 POSIX 正斜杠。
 */
export function joinProjectPath(parentDir: string, folderName: string): string {
  const parent = typeof parentDir === "string" ? parentDir.trim() : "";
  const child = typeof folderName === "string" ? folderName.trim() : "";
  if (!parent) return child;
  if (!child) return parent;

  const useBackslash = parent.includes("\\") || /^[A-Za-z]:/.test(parent);
  const sep = useBackslash ? "\\" : "/";
  const isWinRoot = /^[A-Za-z]:[\\/]*$/.test(parent);
  if (isWinRoot) {
    return `${parent.slice(0, 2)}\\${child}`;
  }
  if (parent === "/") {
    return `/${child}`;
  }
  const cleanParent = parent.replace(/[\\/]+$/, "");
  return `${cleanParent}${sep}${child}`;
}

export interface ProjectCreateModalProps {
  open: boolean;
  initialMode?: "create" | "open";
  switchOnSuccess?: boolean;
  onClose: () => void;
}

/**
 * 统一「新建空白项目 / 打开已有项目」弹窗：支持自动建目录、选择本地目录及快捷切换已注册项目。
 */
export const ProjectCreateModal: React.FC<ProjectCreateModalProps> = ({
  open,
  initialMode = "create",
  switchOnSuccess = true,
  onClose
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const addProject = useDesktopStore((s) => s.addProject);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const isZh = locale === "zh";

  const [mode, setMode] = useState<"create" | "open">(initialMode);
  const [folderName, setFolderName] = useState("");
  const [parentDir, setParentDir] = useState("");
  const [manualOpenPath, setManualOpenPath] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setFolderName("");
    setParentDir(deriveDefaultParentDir(cwd));
    setManualOpenPath("");
    setProjectFilter("");
    setError(null);
    setSubmitting(false);
    if (typeof useDesktopStore.getState === "function") {
      const maybeRefresh = useDesktopStore.getState()?.refreshProjects;
      if (typeof maybeRefresh === "function") {
        Promise.resolve(maybeRefresh()).catch(() => undefined);
      }
    }
  }, [open, initialMode, cwd]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape" && !submitting) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, submitting, onClose]);

  // 仅保留磁盘存在的有效已注册项目，并按「置顶优先 → 最近打开时间倒序 → 名称」排序
  const existingProjects = useMemo(() => {
    return registeredProjects
      .filter((p) => p.exists)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (b.lastOpenedAt !== a.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt;
        return a.name.localeCompare(b.name);
      });
  }, [registeredProjects]);

  const filteredExistingProjects = useMemo(() => {
    const q = projectFilter.trim().toLowerCase();
    if (!q) return existingProjects;
    return existingProjects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
    );
  }, [existingProjects, projectFilter]);

  const previewTargetPath = useMemo(() => {
    const cleanName = folderName.trim();
    const cleanParent = parentDir.trim();
    if (!cleanParent || !cleanName) return cleanParent || cleanName;
    return joinProjectPath(cleanParent, cleanName);
  }, [parentDir, folderName]);

  if (!open || typeof document === "undefined") return null;

  const handleBrowseParent = async () => {
    setError(null);
    try {
      const picked = await getDesktopClient().pickDirectory();
      if (picked) {
        setParentDir(picked);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const cleanParent = parentDir.trim();
    if (!cleanParent) {
      setError(isZh ? "请选择或输入存放目录" : "Please specify a parent directory");
      return;
    }
    const nameCheck = sanitizeNewFolderName(folderName, isZh);
    if (!nameCheck.ok) {
      setError(nameCheck.error);
      return;
    }
    const targetFullPath = joinProjectPath(cleanParent, nameCheck.name);

    setSubmitting(true);
    setError(null);
    try {
      await addProject(targetFullPath, nameCheck.name, {
        createIfMissing: true,
        switchToProject: switchOnSuccess
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBrowseExisting = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const added = await addProject(undefined, undefined, {
        switchToProject: switchOnSuccess
      });
      if (added) {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenManualPath = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = manualOpenPath.trim();
    if (!target || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await addProject(target, undefined, {
        createIfMissing: false,
        switchToProject: switchOnSuccess
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickSwitchProject = async (projectPath: string) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await switchWorkspace(projectPath);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      data-testid="project-create-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isZh ? "新建或打开项目" : "New or Open Project"}
        className="eq-modal-enter flex max-h-[88vh] w-full max-w-[520px] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              <FolderPlus className="h-3.5 w-3.5" />
            </span>
            <h3 className="text-[14px] font-semibold">
              {isZh ? "新建或打开项目" : "New or Open Project"}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={isZh ? "关闭" : "Close"}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 px-5 py-2.5">
          <div className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1">
            <button
              type="button"
              data-testid="project-modal-tab-create"
              onClick={() => {
                setMode("create");
                setError(null);
              }}
              className={`h-7 rounded-lg text-[12px] font-medium transition-colors ${
                mode === "create"
                  ? "bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {isZh ? "新建空白项目" : "New Blank Project"}
            </button>
            <button
              type="button"
              data-testid="project-modal-tab-open"
              onClick={() => {
                setMode("open");
                setError(null);
              }}
              className={`h-7 rounded-lg text-[12px] font-medium transition-colors ${
                mode === "open"
                  ? "bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {isZh ? "打开已有项目" : "Open Existing"}
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {mode === "create" ? (
            <form
              onSubmit={(e) => void handleCreateSubmit(e)}
              onKeyDown={(e) => {
                if (isImeComposingKeyEvent(e) && e.key === "Enter") {
                  e.preventDefault();
                }
              }}
              className="space-y-3.5"
            >
              <div>
                <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "项目文件夹名称" : "Project folder name"}
                </label>
                <input
                  data-testid="project-create-name-input"
                  autoFocus
                  value={folderName}
                  onChange={(e) => setFolderName(e.target.value)}
                  placeholder={isZh ? "例如：my-next-app" : "e.g. my-next-app"}
                  className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "存放目录" : "Location"}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    data-testid="project-create-parent-input"
                    value={parentDir}
                    onChange={(e) => setParentDir(e.target.value)}
                    placeholder={isZh ? "例如：D:\\test" : "e.g. /workspace"}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleBrowseParent()}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span>{isZh ? "浏览…" : "Browse…"}</span>
                  </button>
                </div>
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 py-2">
                <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
                  {isZh ? "将创建并切换到目标目录" : "Target project path"}
                </div>
                <div className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--text-primary)]">
                  {previewTargetPath || (isZh ? "等待输入目录与项目名…" : "Waiting for path & name…")}
                </div>
              </div>

              {error && (
                <div className="flex items-start gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="flex-1 break-all">{error}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onClose}
                  className="h-8 rounded-lg border border-[var(--border-subtle)] px-3.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {isZh ? "取消" : "Cancel"}
                </button>
                <button
                  type="submit"
                  data-testid="project-create-submit-btn"
                  disabled={submitting || !folderName.trim() || !parentDir.trim()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 text-[12px] font-semibold text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-45"
                >
                  {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{isZh ? "创建并打开项目" : "Create & Open"}</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              {/* 突出展示已注册有效项目列表，支持超过 5 项时实时过滤与一键切换 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {isZh ? "已注册项目" : "Registered Projects"}
                  </span>
                  <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                    {existingProjects.length}
                  </span>
                </div>

                {existingProjects.length > 5 && (
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <input
                      data-testid="project-open-filter-input"
                      value={projectFilter}
                      onChange={(e) => setProjectFilter(e.target.value)}
                      placeholder={
                        isZh ? "按项目名或路径快速筛选…" : "Filter projects by name or path…"
                      }
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-7 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    {projectFilter && (
                      <button
                        type="button"
                        onClick={() => setProjectFilter("")}
                        aria-label={isZh ? "清空筛选" : "Clear filter"}
                        className="absolute top-2 right-2 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                {existingProjects.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-chrome)]/40 px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">
                    {isZh
                      ? "暂无已注册项目，请在下方浏览本地文件夹或输入项目路径。"
                      : "No registered projects yet. Browse or enter a folder path below."}
                  </div>
                ) : filteredExistingProjects.length === 0 ? (
                  <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)]/45 px-3 py-3 text-[12px] text-[var(--text-muted)]">
                    <span>{isZh ? "未找到匹配的已注册项目" : "No matching projects found"}</span>
                    <button
                      type="button"
                      onClick={() => setProjectFilter("")}
                      className="rounded-md bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      {isZh ? "清空筛选" : "Reset"}
                    </button>
                  </div>
                ) : (
                  <div
                    data-testid="project-open-registered-list"
                    className="max-h-60 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 p-1.5"
                  >
                    {filteredExistingProjects.map((proj) => {
                      const isCurrent = Boolean(cwd && isSameProjectPath(proj.path, cwd));
                      return (
                        <button
                          key={proj.id}
                          type="button"
                          data-testid={`project-open-item-${proj.id}`}
                          disabled={submitting}
                          onClick={() => void handleQuickSwitchProject(proj.path)}
                          className={`group flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:opacity-50 ${
                            isCurrent
                              ? "bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]/35"
                              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-2">
                            <Folder
                              className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                                isCurrent
                                  ? "text-[var(--accent-primary)]"
                                  : "text-[var(--text-muted)] group-hover:text-[var(--accent-primary)]"
                              }`}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {proj.pinned && (
                                  <Pin
                                    className="h-3 w-3 shrink-0 text-[var(--accent-primary)]"
                                    aria-label={isZh ? "已置顶" : "Pinned"}
                                  />
                                )}
                                <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                  {proj.name}
                                </span>
                                {isCurrent && (
                                  <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-primary)]">
                                    {isZh ? "当前" : "Current"}
                                  </span>
                                )}
                              </div>
                              <div
                                className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                                title={proj.path}
                              >
                                {proj.path}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <span
                              className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]"
                              title={
                                isZh
                                  ? `${proj.sessionCount} 个会话`
                                  : `${proj.sessionCount} sessions`
                              }
                            >
                              {isZh ? `${proj.sessionCount} 会话` : `${proj.sessionCount}s`}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                                isCurrent
                                  ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                                  : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] group-hover:border-[var(--accent-primary)] group-hover:bg-[var(--accent-primary)] group-hover:text-[var(--accent-ink)]"
                              }`}
                            >
                              {isCurrent && <Check className="h-3 w-3 shrink-0" />}
                              <span>{isZh ? "切换 / 打开" : "Switch / Open"}</span>
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 从本机浏览或手动输入尚未注册的目录 */}
              <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">
                  {isZh ? "打开其他本地目录" : "Open Another Local Folder"}
                </div>

                <button
                  type="button"
                  data-testid="project-open-browse-btn"
                  disabled={submitting}
                  onClick={() => void handleBrowseExisting()}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)]/30 disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-primary)]" />
                  ) : (
                    <FolderOpen className="h-4 w-4 text-[var(--accent-primary)]" />
                  )}
                  <span>{isZh ? "浏览本地文件夹…" : "Browse Local Folder…"}</span>
                </button>

                <form onSubmit={(e) => void handleOpenManualPath(e)} className="flex items-center gap-2">
                  <input
                    value={manualOpenPath}
                    onChange={(e) => setManualOpenPath(e.target.value)}
                    placeholder={isZh ? "或输入已有项目目录路径…" : "Or enter existing folder path…"}
                    className="h-8.5 min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="submit"
                    disabled={submitting || !manualOpenPath.trim()}
                    className="h-8.5 shrink-0 rounded-lg bg-[var(--accent-primary)] px-3.5 text-[12px] font-semibold text-[var(--accent-ink)] disabled:opacity-45"
                  >
                    {isZh ? "打开" : "Open"}
                  </button>
                </form>
              </div>

              {error && (
                <div className="flex items-start gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="flex-1 break-all">{error}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
