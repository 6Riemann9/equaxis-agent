import React, { useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, Check, LayoutTemplate, Pencil, Plus, RotateCcw, StickyNote, Trash2 } from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { BUILTIN_LAYOUT_PRESETS, getPresetPaneSummary, normalizeProjectPathKey } from "../../lib/layout-presets";
import { createTranslator, selectByLocale, useT, type Locale } from "../../lib/i18n";
import { useDesktopStore, type SecondaryPaneId } from "../../store/useDesktopStore";
import {
  EqChatIcon,
  EqDiffIcon,
  EqFilesIcon,
  EqPreviewIcon,
  EqTerminalIcon
} from "../EquaxisIcons";
import { NerdInspectorLayersIcon } from "../NerdIcons";
import { PixelBeeAvatar } from "../swarm/PixelBeeAvatar";

export interface WorkspaceRightMenuProps {
  cwd: string;
  projectName: string;
  locale?: Locale;
  openPanes: WorkspacePaneId[];
  minimizedPanes: SecondaryPaneId[];
  hasSecondaryOpen: boolean;
  isMultiPane: boolean;
  hasDiffChanges: boolean;
  addedCount: number;
  removedCount: number;
  previewRunning: boolean;
  swarmWorkingCount: number;
  swarmTotalCount: number;
  togglePane: (pane: WorkspacePaneId) => void;
  resetPaneLayout: () => void;
}

type MenuSection = "panes" | "presets";

/**
 * 工作区右上角统一二级菜单：
 * 将原本平铺在右上角的「Swarm 开关」「布局预设」与「工作区面板」全部收纳为单一触发按钮 + 内部分段菜单，
 * 显著降低顶部视觉拥挤度。
 */
export const WorkspaceRightMenu: React.FC<WorkspaceRightMenuProps> = ({
  cwd,
  projectName,
  locale,
  openPanes,
  minimizedPanes,
  hasSecondaryOpen,
  isMultiPane,
  hasDiffChanges,
  addedCount,
  removedCount,
  previewRunning,
  swarmWorkingCount,
  swarmTotalCount,
  togglePane,
  resetPaneLayout
}) => {
  const storeT = useT();
  const effectiveLocale: Locale = locale ?? storeT.locale;
  const t = createTranslator(effectiveLocale);
  const shortcuts = useDesktopStore((s) => s.settings?.shortcuts);
  const customLayoutPresets = useDesktopStore((s) => s.customLayoutPresets);
  const projectLayoutBindings = useDesktopStore((s) => s.projectLayoutBindings);
  const activeLayoutPresetId = useDesktopStore((s) => s.activeLayoutPresetId);
  const applyLayoutPreset = useDesktopStore((s) => s.applyLayoutPreset);
  const saveLayoutPreset = useDesktopStore((s) => s.saveLayoutPreset);
  const renameLayoutPreset = useDesktopStore((s) => s.renameLayoutPreset);
  const deleteLayoutPreset = useDesktopStore((s) => s.deleteLayoutPreset);
  const bindProjectLayoutPreset = useDesktopStore((s) => s.bindProjectLayoutPreset);
  const resetWorkspaceLayoutPresets = useDesktopStore((s) => s.resetWorkspaceLayoutPresets);

  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [section, setSection] = useState<MenuSection>("panes");
  const [newPresetName, setNewPresetName] = useState("");
  const [renamingPresetId, setRenamingPresetId] = useState<string | null>(null);
  const [renamePresetDraft, setRenamePresetDraft] = useState("");
  const presetInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renamingPresetId) presetInput.current?.select();
  }, [renamingPresetId]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setRenamingPresetId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setRenamingPresetId(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const projectPathKey = normalizeProjectPathKey(cwd);
  const boundPresetId = projectPathKey ? projectLayoutBindings[projectPathKey] ?? "" : "";
  const allPresets = useMemo(
    () => [...BUILTIN_LAYOUT_PRESETS, ...customLayoutPresets],
    [customLayoutPresets]
  );

  const terminalShortcut = formatShortcutForDisplay(shortcuts?.toggleTerminal || "Mod+`");
  const sideChatShortcut = formatShortcutForDisplay(shortcuts?.toggleSideChat || "Mod+;");

  const paneMenuItems: Array<{
    id: WorkspacePaneId;
    label: string;
    icon: React.ReactNode;
    shortcut?: string;
  }> = [
    { id: "chat", label: t("vm.pane.chat"), icon: <EqChatIcon active={openPanes.includes("chat")} className="h-3.5 w-3.5" /> },
    { id: "diff", label: t("vm.pane.diff"), icon: <EqDiffIcon active={openPanes.includes("diff")} className="h-3.5 w-3.5" /> },
    { id: "files", label: t("vm.pane.files"), icon: <EqFilesIcon active={openPanes.includes("files")} className="h-3.5 w-3.5" /> },
    { id: "terminal", label: t("vm.pane.terminal"), icon: <EqTerminalIcon active={openPanes.includes("terminal")} className="h-3.5 w-3.5" />, shortcut: terminalShortcut },
    { id: "preview", label: t("vm.pane.preview"), icon: <EqPreviewIcon active={openPanes.includes("preview")} className="h-3.5 w-3.5" /> },
    { id: "sidechat", label: t("vm.pane.sidechat"), icon: <StickyNote className="h-3.5 w-3.5" />, shortcut: sideChatShortcut },
    { id: "inspector", label: t("vm.pane.inspector"), icon: <NerdInspectorLayersIcon className="h-3.5 w-3.5" /> },
    {
      id: "swarm",
      label: t("vm.pane.swarm"),
      icon: <PixelBeeAvatar name="coordinator" state={swarmWorkingCount > 0 ? "active" : "waiting"} size={14} />
    }
  ];

  const rightPanelActive = menuOpen || hasSecondaryOpen;

  return (
    <div ref={menuRef} className="relative flex items-center">
      <button
        type="button"
        data-testid="workspace-panes-menu-btn"
        onClick={() => setMenuOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t("a11y.workspacePanesPresets")}
        title={t("a11y.workspacePanesPresets")}
        className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-all duration-150 active:scale-[0.90] ${
          rightPanelActive
            ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-3.5 w-3.5">
          <rect width="18" height="18" x="3" y="3" rx="2" />
          <rect
            x="15"
            y="4"
            width="5"
            height="16"
            rx="1"
            fill="currentColor"
            stroke="none"
            className="transition-[transform,opacity] duration-[220ms] ease-[var(--ease-out-quint)]"
            style={{
              transformOrigin: "20px 12px",
              transform: rightPanelActive ? "scaleX(1)" : "scaleX(0)",
              opacity: rightPanelActive ? 0.22 : 0
            }}
          />
          <line
            x1="15"
            y1="3"
            x2="15"
            y2="21"
            data-testid="panes-icon-divider"
            className="transition-transform duration-[220ms] ease-[var(--ease-out-quint)]"
            style={{ transform: rightPanelActive ? "translateX(0px)" : "translateX(2.5px)" }}
          />
        </svg>
        <span
          className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)] transition-[transform,opacity] duration-[200ms] ease-[var(--ease-out-quint)] ${
            hasSecondaryOpen ? "scale-100 opacity-100" : "scale-0 opacity-0"
          }`}
        />
      </button>

      <div
        role="menu"
        data-testid="workspace-panes-menu"
        data-state={menuOpen ? "open" : "closed"}
        aria-hidden={!menuOpen}
        inert={!menuOpen || undefined}
        aria-label={t("vm.rightMenu.menuAria")}
        className="eq-popover-panel absolute right-0 top-full z-40 mt-1.5 max-h-[calc(100vh-80px)] w-76 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        {/* 顶部分段：工作区面板 | 布局预设 */}
        <div className="mb-2 grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setSection("panes")}
            className={`rounded-md py-1 font-medium transition-colors ${
              section === "panes"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t("vm.rightMenu.panesTab")}
          </button>
          <button
            type="button"
            data-testid="workspace-layout-presets-btn"
            onClick={() => setSection("presets")}
            className={`inline-flex items-center justify-center gap-1 rounded-md py-1 font-medium transition-colors ${
              section === "presets"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <LayoutTemplate className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>{t("vm.rightMenu.presetsTab")}</span>
            {boundPresetId && <Bookmark className="h-2.5 w-2.5 fill-current text-[var(--accent-primary)]" />}
          </button>
        </div>

        {section === "panes" ? (
          <div>
            <div className="space-y-0.5">
              {paneMenuItems.map((item) => {
                const active = openPanes.includes(item.id);
                const isMinimized = item.id !== "chat" && minimizedPanes.includes(item.id as SecondaryPaneId);
                const isLastOpenChat = item.id === "chat" && active && openPanes.length <= 1;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`pane-menu-item-${item.id}`}
                    role="menuitemcheckbox"
                    aria-checked={active}
                    disabled={isLastOpenChat}
                    onClick={() => {
                      if (isLastOpenChat) return;
                      togglePane(item.id);
                      setMenuOpen(false);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-all duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60 ${
                      active
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <span className={active || isMinimized ? "text-[var(--accent-primary)]" : ""}>{item.icon}</span>
                      <span className="font-medium">{item.label}</span>
                      {item.id === "preview" && previewRunning && (
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                      )}
                      {item.id === "swarm" && swarmTotalCount > 0 && (
                        <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--accent-primary)]">
                          {swarmWorkingCount}/{swarmTotalCount}
                        </span>
                      )}
                    </span>

                    <span className="flex items-center gap-1.5">
                      {isMinimized && (
                        <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--accent-primary)]">
                          {t("vm.rightMenu.floating")}
                        </span>
                      )}
                      {item.id === "diff" && hasDiffChanges && (
                        <span className="font-mono text-[10.5px] tabular-nums">
                          <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
                          <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
                        </span>
                      )}
                      {item.shortcut && !isMinimized && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">{item.shortcut}</span>
                      )}
                      {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
                    </span>
                  </button>
                );
              })}
            </div>

            {(isMultiPane || !openPanes.includes("chat")) && (
              <div className="mt-1.5 border-t border-[var(--border-subtle)] pt-1.5">
                <button
                  type="button"
                  data-testid="reset-pane-layout-btn"
                  role="menuitem"
                  onClick={() => {
                    resetPaneLayout();
                    setMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.98]"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{t("vm.rightMenu.resetSplit")}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <div data-testid="workspace-layout-presets-menu" className="text-[12px]">
            {cwd && (
              <div className="mb-1.5 flex items-center justify-between px-1 text-[10.5px] text-[var(--text-muted)]">
                <span>{t("vm.rightMenu.projectLabel")}</span>
                <span className="max-w-[165px] truncate font-mono">{projectName}</span>
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newPresetName.trim()) return;
                if (saveLayoutPreset(newPresetName)) setNewPresetName("");
              }}
              className="mb-2 flex items-center gap-1.5"
            >
              <input
                data-testid="layout-preset-name-input"
                value={newPresetName}
                onChange={(e) => setNewPresetName(e.target.value)}
                placeholder={t("vm.rightMenu.savePresetPlaceholder")}
                className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 text-[11.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
              <button
                type="submit"
                data-testid="layout-preset-save-btn"
                disabled={!newPresetName.trim()}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                <Plus className="h-3 w-3" />
                <span>{t("vm.rightMenu.save")}</span>
              </button>
            </form>

            <div className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
              {allPresets.map((preset) => {
                const isActive = activeLayoutPresetId === preset.id;
                const isBound = boundPresetId === preset.id;
                const panes = getPresetPaneSummary(preset);
                const isRenaming = renamingPresetId === preset.id;
                return (
                  <div
                    key={preset.id}
                    className={`rounded-lg border px-2 py-1.5 transition-colors ${
                      isActive
                        ? "border-[var(--accent-primary)]/45 bg-[var(--bg-active)]"
                        : "border-transparent bg-[var(--bg-elevated)]/50 hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {isRenaming ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (renamePresetDraft.trim()) {
                            renameLayoutPreset(preset.id, renamePresetDraft);
                            setRenamingPresetId(null);
                          }
                        }}
                        className="flex items-center gap-1"
                      >
                        <input
                          ref={presetInput}
                          aria-label={t("a11y.rename")}
                          value={renamePresetDraft}
                          onChange={(e) => setRenamePresetDraft(e.target.value)}
                          className="h-6 min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1.5 text-[11px] text-[var(--text-primary)] outline-none"
                        />
                        <button type="submit" className="rounded bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent-ink)]">
                          {t("vm.rightMenu.ok")}
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-center justify-between gap-1.5">
                        <button
                          type="button"
                          data-testid={`layout-preset-apply-${preset.id}`}
                          onClick={() => {
                            applyLayoutPreset(preset.id);
                            setMenuOpen(false);
                          }}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {selectByLocale(t.locale, preset.nameZh ?? preset.name, preset.name)}
                            </span>
                            <span className="rounded bg-[var(--bg-canvas)] px-1 py-0.2 text-[9.5px] text-[var(--text-muted)]">
                              {preset.builtin ? t("vm.rightMenu.builtin") : t("vm.rightMenu.custom")}
                            </span>
                            {isActive && <Check className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {panes.join(" · ")}
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {cwd && (
                            <button
                              type="button"
                              data-testid={`layout-preset-bind-${preset.id}`}
                              onClick={() => bindProjectLayoutPreset(cwd, isBound ? null : preset.id)}
                              aria-label={isBound ? t("a11y.unbindPreset") : t("a11y.bindPreset")}
                              title={isBound ? t("a11y.unbindPreset") : t("a11y.bindPreset")}
                              className={`rounded p-1 transition-colors ${isBound ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)] hover:bg-[var(--bg-surface)]"}`}
                            >
                              <Bookmark className={`h-3 w-3 ${isBound ? "fill-current" : ""}`} />
                            </button>
                          )}
                          {!preset.builtin && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingPresetId(preset.id);
                                  setRenamePresetDraft(preset.name);
                                }}
                                aria-label={t("a11y.rename")}
                                title={t("a11y.rename")}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)]"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => deleteLayoutPreset(preset.id)}
                                aria-label={t("a11y.delete")}
                                title={t("a11y.delete")}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
              <button
                type="button"
                data-testid="layout-preset-reset-btn"
                onClick={() => {
                  resetWorkspaceLayoutPresets(cwd ? { projectPath: cwd } : undefined);
                  setMenuOpen(false);
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t("vm.rightMenu.resetProjectLayout")}</span>
              </button>
              {boundPresetId && (
                <span className="text-[10px] text-[var(--accent-primary)]">{t("vm.rightMenu.bound")}</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
