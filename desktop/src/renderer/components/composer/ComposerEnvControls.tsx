import React, { useEffect, useState } from "react";
import {
  Check,
  Cloud,
  Laptop,
  RefreshCw,
  Server,
  Trash2
} from "lucide-react";
import { getDesktopClient } from "../../lib/client";
import { translate } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  NerdFolderIcon,
  NerdGitBranchIcon,
  NerdGitWorktreeIcon
} from "../NerdIcons";

export type ComposerEnvMenuKind = "env" | "dir" | "branch";

/** 底部运行环境、工作目录与 Git 分支/Worktree 弹层集合 */
export const ComposerEnvPopovers: React.FC<{
  showEnvBar: boolean;
  activeMenu: ComposerEnvMenuKind | null;
  onClose: () => void;
}> = ({ showEnvBar, activeMenu, onClose }) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const worktrees = useDesktopStore((s) => s.worktrees);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const setExecutionEnv = useDesktopStore((s) => s.setExecutionEnv);
  const setSelectedSshHost = useDesktopStore((s) => s.setSelectedSshHost);
  const refreshSshHosts = useDesktopStore((s) => s.refreshSshHosts);
  const pickWorkspaceDirectory = useDesktopStore((s) => s.pickWorkspaceDirectory);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const removeWorktree = useDesktopStore((s) => s.removeWorktree);

  const isZh = locale === "zh";
  const [pathDraft, setPathDraft] = useState(cwd);
  const [wtBranch, setWtBranch] = useState("");
  const [wtIncludeSync, setWtIncludeSync] = useState(true);
  const [creatingWt, setCreatingWt] = useState(false);
  const [wtResultNote, setWtResultNote] = useState<string | null>(null);

  useEffect(() => {
    setPathDraft(cwd);
  }, [cwd]);

  const handleCreateWorktree = async (e: React.FormEvent) => {
    e.preventDefault();
    const branch = wtBranch.trim();
    if (!branch || !cwd || creatingWt) return;
    setCreatingWt(true);
    setWtResultNote(null);
    try {
      const res = await getDesktopClient().gitWorktreeCreate({
        cwd,
        branch,
        includeSync: wtIncludeSync
      });
      setWtBranch("");
      if (res.copiedIncludes.length > 0) {
        setWtResultNote(
          isZh
            ? `已同步 ${res.copiedIncludes.join(", ")}`
            : `Synced ${res.copiedIncludes.join(", ")}`
        );
      }
      if (res.path) {
        await switchWorkspace(res.path);
      } else {
        await refreshGit(cwd);
      }
      onClose();
    } catch (err) {
      setWtResultNote(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingWt(false);
    }
  };

  if (!showEnvBar || !activeMenu) return null;

  return (
    <>
      {activeMenu === "env" && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2 text-[var(--text-primary)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="mb-1 px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            {isZh ? "运行环境" : "Execution Environment"}
          </div>

          <button
            type="button"
            onClick={() => {
              setExecutionEnv("local");
              onClose();
            }}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
              executionEnv === "local"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <div className="flex items-center gap-2">
              <Laptop className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <div>
                <div className="text-[12px] font-medium text-[var(--text-primary)]">Local</div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  {isZh ? "本机 Rust 原生引擎与沙箱" : "Local workspace & Rust engine"}
                </div>
              </div>
            </div>
            {executionEnv === "local" && (
              <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setExecutionEnv("cloud");
              onClose();
            }}
            className={`mt-0.5 flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
              executionEnv === "cloud"
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <div className="flex items-center gap-2">
              <Cloud className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <div>
                <div className="text-[12px] font-medium text-[var(--text-primary)]">
                  Cloud (Managed/Self-hosted)
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  {isZh
                    ? "托管容器 / 远端 Equaxis 节点"
                    : "Managed or self-hosted Equaxis runner"}
                </div>
              </div>
            </div>
            {executionEnv === "cloud" && (
              <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            )}
          </button>

          <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                SSH (~/.ssh/config)
              </span>
              <button
                type="button"
                onClick={() => void refreshSshHosts()}
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                aria-label={translate(locale, "settingsSshRefresh")}
                title={translate(locale, "settingsSshRefresh")}
              >
                <RefreshCw className="h-3 w-3" />
              </button>
            </div>

            {sshHosts.length === 0 ? (
              <div className="px-2 py-1.5 text-[11px] text-[var(--text-muted)]">
                {translate(locale, "settingsSshEmpty")}
              </div>
            ) : (
              <div className="max-h-36 space-y-0.5 overflow-y-auto">
                {sshHosts.map((host) => {
                  const selected = executionEnv === "ssh" && selectedSshHost === host.alias;
                  return (
                    <button
                      key={host.alias}
                      type="button"
                      onClick={() => {
                        setSelectedSshHost(host.alias);
                        setExecutionEnv("ssh");
                        onClose();
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                        selected
                          ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                          {host.alias}
                        </div>
                        {(host.hostName || host.user) && (
                          <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {host.user ? `${host.user}@` : ""}
                            {host.hostName || ""}
                            {host.port ? `:${host.port}` : ""}
                          </div>
                        )}
                      </div>
                      {selected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {activeMenu === "dir" && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-[360px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {translate(locale, "switchWorkspace")}
            </span>
            <button
              type="button"
              onClick={async () => {
                await pickWorkspaceDirectory();
                onClose();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
            >
              <NerdFolderIcon open className="h-3 w-3 text-[var(--accent-primary)]" />
              {translate(locale, "pickDirectory")}
            </button>
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!pathDraft.trim()) return;
              await switchWorkspace(pathDraft);
              onClose();
            }}
            className="flex items-center gap-1.5"
          >
            <input
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              placeholder={translate(locale, "enterPathPlaceholder")}
              className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="submit"
              className="h-8 rounded-lg bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              {translate(locale, "applyPath")}
            </button>
          </form>

          {recentWorkspaces.length > 0 && (
            <div className="mt-3">
              <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                {translate(locale, "recentWorkspaces")}
              </div>
              <div className="max-h-40 space-y-0.5 overflow-y-auto">
                {recentWorkspaces.map((item) => (
                  <button
                    key={item}
                    type="button"
                    onClick={async () => {
                      await switchWorkspace(item);
                      onClose();
                    }}
                    className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left font-mono text-[11px] transition-colors ${
                      item === cwd
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="truncate">{item}</span>
                    {item === cwd && (
                      <Check className="ml-2 h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {activeMenu === "branch" && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-[380px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <form
            onSubmit={handleCreateWorktree}
            className="mb-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-2.5"
          >
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
              <NerdGitWorktreeIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>
                {isZh ? "创建新分支隔离 Worktree" : "Create isolated branch worktree"}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                value={wtBranch}
                onChange={(e) => setWtBranch(e.target.value)}
                placeholder={translate(locale, "branchNamePlaceholder")}
                className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <button
                type="submit"
                disabled={creatingWt || !wtBranch.trim() || !cwd}
                className="h-7 shrink-0 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                {creatingWt ? "..." : translate(locale, "createBtn")}
              </button>
            </div>
            <label className="mt-2 flex cursor-pointer items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={wtIncludeSync}
                onChange={(e) => setWtIncludeSync(e.target.checked)}
                className="accent-[var(--accent-primary)]"
              />
              <span>
                {isZh
                  ? "自动按 .worktreeinclude 同步 .env 等忽略文件"
                  : "Auto-sync .env via .worktreeinclude"}
              </span>
            </label>
            {wtResultNote && (
              <div className="mt-1.5 text-[10.5px] text-[var(--accent-primary)]">{wtResultNote}</div>
            )}
          </form>

          <div className="mb-1 flex items-center justify-between px-1">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {translate(locale, "worktreesTitle")} ({worktrees.length})
            </span>
          </div>

          {worktrees.length === 0 ? (
            <div className="px-2 py-2 text-[11px] text-[var(--text-muted)]">
              {translate(locale, "noWorktrees")}
            </div>
          ) : (
            <div className="max-h-44 space-y-1 overflow-y-auto">
              {worktrees.map((wt) => {
                const isCurrent = wt.path.toLowerCase() === cwd.toLowerCase();
                return (
                  <div
                    key={wt.path}
                    className={`group flex items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-[11.5px] transition-colors ${
                      isCurrent
                        ? "border-[var(--accent-primary)]/40 bg-[var(--bg-active)]"
                        : "border-transparent hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={async () => {
                        await switchWorkspace(wt.path);
                        onClose();
                      }}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <span
                        title={
                          wt.dirty ? translate(locale, "dirty") : translate(locale, "clean")
                        }
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          wt.dirty ? "bg-[var(--status-warn)]" : "bg-[var(--status-ok)]"
                        }`}
                      />
                      <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                        {wt.branch || wt.head.slice(0, 7)}
                      </span>
                      {wt.isMain && (
                        <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                          {translate(locale, "mainWorktree")}
                        </span>
                      )}
                      {wt.changedCount > 0 && (
                        <span className="tabular-nums font-mono text-[10px] text-[var(--status-warn)]">
                          ({wt.changedCount})
                        </span>
                      )}
                    </button>

                    {!wt.isMain && (
                      <button
                        type="button"
                        onClick={() => void removeWorktree(wt.path, wt.dirty)}
                        aria-label={translate(locale, "removeWorktree")}
                        title={translate(locale, "removeWorktree")}
                        className="rounded p-1 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] group-hover:opacity-100"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
};

/** 输入框左下角运行环境、目录与 Git 分支触发栏 */
export const ComposerEnvBar: React.FC<{
  showEnvBar: boolean;
  onToggleMenu: (menu: ComposerEnvMenuKind) => void;
}> = ({ showEnvBar, onToggleMenu }) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const isZh = locale === "zh";

  if (!showEnvBar) return <div />;

  const folderName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Workspace";
  const branchLabel = gitStatus?.isRepo ? gitStatus.branch || "HEAD" : isZh ? "非 Git" : "No Git";
  const envLabel =
    executionEnv === "cloud"
      ? "Cloud"
      : executionEnv === "ssh"
        ? `SSH: ${selectedSshHost || "host"}`
        : "Local";

  return (
    <div className="flex flex-wrap items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
      <button
        type="button"
        onClick={() => onToggleMenu("env")}
        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        {executionEnv === "cloud" ? (
          <Cloud className="h-3 w-3 text-[var(--accent-primary)]" />
        ) : executionEnv === "ssh" ? (
          <Server className="h-3 w-3 text-[var(--accent-primary)]" />
        ) : (
          <Laptop className="h-3 w-3" />
        )}
        <span>{envLabel}</span>
      </button>

      <span className="opacity-50">·</span>

      <button
        type="button"
        onClick={() => onToggleMenu("dir")}
        title={cwd || translate(locale, "switchWorkspace")}
        className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded-md px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <NerdFolderIcon className="h-3 w-3" useSemanticColor={false} />
        <span className="truncate">{folderName}</span>
      </button>

      <span className="opacity-50">·</span>

      <button
        type="button"
        onClick={() => onToggleMenu("branch")}
        className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded-md px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <NerdGitBranchIcon className="h-3 w-3" />
        <span className="truncate font-mono text-[11px]">{branchLabel}</span>
        {gitStatus?.dirty && (
          <span
            title={translate(locale, "dirty")}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-warn)]"
          />
        )}
      </button>
    </div>
  );
};
