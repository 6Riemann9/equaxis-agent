import React from "react";
import { Check, FolderPlus, Pin, Settings } from "lucide-react";
import type { RegisteredProjectItem } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";

export interface TopNavProjectMenuProps {
  availableProjects: readonly RegisteredProjectItem[];
  cwd: string;
  isSameProjectPath: (a: string, b: string) => boolean;
  t: TranslatorFn;
  onSelectProject: (path: string) => void;
  onNewOrOpenProject: () => void;
  onManageProjects: () => void;
}

/** 顶栏项目快捷切换浮层（仅点击展开时随 SessionRowMenus 惰性加载） */
export const TopNavProjectMenu: React.FC<TopNavProjectMenuProps> = ({
  availableProjects,
  cwd,
  isSameProjectPath,
  t,
  onSelectProject,
  onNewOrOpenProject,
  onManageProjects
}) => (
  <div
    data-testid="topbar-project-menu"
    role="menu"
    aria-label={t("vm.topNav.registeredProjectsAria")}
    className="app-no-drag eq-modal-enter absolute left-0 top-[34px] z-50 w-[308px] max-w-[calc(100vw-24px)] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12px] text-[var(--text-primary)]"
    style={{ boxShadow: "var(--shadow-popover)" }}
  >
    <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
      <span>{t("vm.topNav.registeredProjects")}</span>
      <span className="font-mono tabular-nums">{availableProjects.length}</span>
    </div>

    {availableProjects.length === 0 ? (
      <div className="px-2.5 py-3 text-center text-[11.5px] text-[var(--text-muted)]">
        {t("vm.topNav.noRegisteredProjects")}
      </div>
    ) : (
      <div className="max-h-[260px] space-y-0.5 overflow-y-auto">
        {availableProjects.map((project) => {
          const isCurrent = Boolean(cwd && isSameProjectPath(project.path, cwd));
          return (
            <button
              key={project.id}
              type="button"
              role="menuitem"
              data-testid={`topbar-project-item-${project.id}`}
              onClick={() => onSelectProject(project.path)}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                isCurrent
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {project.pinned && (
                    <Pin
                      className="h-3 w-3 shrink-0 text-[var(--accent-primary)]"
                      aria-label={t("vm.topNav.pinnedAria")}
                    />
                  )}
                  <span
                    className={`truncate text-[12px] ${
                      isCurrent
                        ? "font-semibold text-[var(--text-primary)]"
                        : "font-medium text-[var(--text-primary)]"
                    }`}
                  >
                    {project.name}
                  </span>
                  {isCurrent && (
                    <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                      {t("vm.topNav.activeBadge")}
                    </span>
                  )}
                </div>
                <div
                  className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                  title={project.path}
                >
                  {project.path}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <span
                  className="rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]"
                  title={t("vm.topNav.sessionsCountTitle", { count: project.sessionCount })}
                >
                  {project.sessionCount}
                </span>
                {isCurrent && (
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                )}
              </div>
            </button>
          );
        })}
      </div>
    )}

    <div className="my-1 border-t border-[var(--border-subtle)]" />

    <button
      type="button"
      role="menuitem"
      data-testid="topbar-new-or-open-project-btn"
      onClick={onNewOrOpenProject}
      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
    >
      <FolderPlus className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
      <span>{t("vm.topNav.newOrOpenProject")}</span>
    </button>

    <button
      type="button"
      role="menuitem"
      data-testid="topbar-manage-projects-btn"
      onClick={onManageProjects}
      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    >
      <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
      <span>{t("vm.topNav.manageAllProjects")}</span>
    </button>
  </div>
);
