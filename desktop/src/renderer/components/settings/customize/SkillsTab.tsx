import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Pencil, Play, Search, Sparkles, Terminal, Trash2, X } from "lucide-react";
import type { SkillItem, SlashCommandItem } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { ensureChatPaneVisible } from "../../files/editor-chat-link";
import { SegmentedControl } from "../SettingsPrimitives";
import { getCustomizeNextMessageNotice, SavedNoticeBanner } from "./SavedNoticeBanner";

export interface SkillsTabProps {
  /** 嵌入独立工作台视图（如 CustomizeView）时适配搜索占位符 */
  embedded?: boolean;
  /** 外部刷新序号（递增时重新拉取本地 SKILL.md 与工作区斜杠命令） */
  refreshNonce?: number;
}

export const SkillsTab: React.FC<SkillsTabProps> = ({
  embedded = false,
  refreshNonce = 0
}) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.locale ?? s.settings.appearance.locale);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const insertCommandInChat = useDesktopStore((s) => s.insertCommandInChat);

  const t = useT(locale);
  const api = getDesktopClient();

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | "user" | "project">("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | SlashCommandItem["source"]>("all");
  const [sortBy, setSortBy] = useState<"name" | "updated">("name");
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSkillPath, setEditingSkillPath] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = getCustomizeNextMessageNotice(t.locale === "zh");

  // Skill editor form state
  const [formName, setFormName] = useState("");
  const [formScope, setFormScope] = useState<"user" | "project">("user");
  const [formDesc, setFormDesc] = useState("");
  const [formCategory, setFormCategory] = useState("");
  const [formTriggers, setFormTriggers] = useState("");
  const [formBody, setFormBody] = useState("");

  const mountedRef = useRef(true);
  const commandsReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      commandsReqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const reqCwd = cwd;
    void api
      .skillsList({ cwd: reqCwd || "" })
      .then((list) => {
        if (!cancelled && mountedRef.current && useDesktopStore.getState().cwd === reqCwd) {
          setSkills(list);
        }
      })
      .catch(() => {
        // catch-ok: 桥接未就绪或读取技能列表失败时保留当前列表
      });
    if (refreshNonce > 0 && reqCwd) {
      const reqSeq = ++commandsReqSeqRef.current;
      void api
        .commandsList({ cwd: reqCwd })
        .then((nextCommands) => {
          if (
            !cancelled &&
            mountedRef.current &&
            commandsReqSeqRef.current === reqSeq &&
            useDesktopStore.getState().cwd === reqCwd
          ) {
            useDesktopStore.setState({ slashCommands: nextCommands });
          }
        })
        .catch(() => {
          // catch-ok: 刷新斜杠命令失败时保留现有命令缓存
        });
    }
    return () => {
      cancelled = true;
    };
  }, [cwd, api, refreshNonce]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = skills.filter((item) => {
      if (scopeFilter !== "all" && item.scope !== scopeFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
      );
    });
    return list.sort((a, b) => {
      if (sortBy === "updated") return b.updatedAt.localeCompare(a.updatedAt);
      return a.name.localeCompare(b.name);
    });
  }, [skills, query, scopeFilter, sortBy]);

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    return slashCommands.filter((c) => {
      if (sourceFilter !== "all" && c.source !== sourceFilter) return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q);
    });
  }, [slashCommands, query, sourceFilter]);

  const commandSourceCounts = useMemo(() => {
    const counts: Record<string, number> = {
      all: slashCommands.length,
      skill: 0,
      prompt: 0,
      extension: 0,
      builtin: 0
    };
    for (const c of slashCommands) {
      counts[c.source] = (counts[c.source] ?? 0) + 1;
    }
    return counts;
  }, [slashCommands]);

  const runImmediately = (cmd: SlashCommandItem) => {
    const before = useDesktopStore.getState();
    before.setSettingsOpen(false);
    ensureChatPaneVisible();
    const state = useDesktopStore.getState();
    void state.sendPrompt(`/${cmd.name}`, [], {
      targetSessionId: state.activeSessionId ?? undefined
    });
  };

  const refreshSlashCommands = (targetCwd = cwd) => {
    const reqCwd = targetCwd;
    if (!reqCwd) return;
    const reqSeq = ++commandsReqSeqRef.current;
    void api
      .commandsList({ cwd: reqCwd })
      .then((nextCommands) => {
        if (
          !mountedRef.current ||
          commandsReqSeqRef.current !== reqSeq ||
          useDesktopStore.getState().cwd !== reqCwd
        ) {
          return;
        }
        useDesktopStore.setState({ slashCommands: nextCommands });
      })
      .catch(() => {
        // catch-ok: 保存/删除技能后刷新斜杠命令失败不影响本地保存结果
      });
  };

  const openCreateForm = () => {
    setEditingSkillPath(null);
    setFormName("");
    setFormScope("user");
    setFormDesc("");
    setFormCategory("");
    setFormTriggers("");
    setFormBody("");
    setErrorMsg(null);
    setEditorOpen(true);
  };

  const openEditForm = (item: SkillItem) => {
    setEditingSkillPath(item.filePath);
    setFormName(item.name);
    setFormScope(item.scope);
    setFormDesc(item.description);
    setFormCategory(item.category);
    setFormTriggers(item.triggers.join(", "));
    setFormBody(item.body);
    setErrorMsg(null);
    setEditorOpen(true);
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!cwd && formScope === "project") {
      setErrorMsg(t("sx.skills.projectNeedsWorkspace"));
      return;
    }
    const targetName = formName.trim();
    const targetScope = formScope;
    const prevPath = editingSkillPath;
    const reqCwd = cwd;

    setSaving(true);
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      let nextList = await api.skillsUpsert({
        cwd: reqCwd || "",
        skill: {
          name: targetName,
          scope: targetScope,
          description: formDesc.trim(),
          category: formCategory.trim(),
          triggers: formTriggers
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          body: formBody.trim()
        }
      });
      const savedItem = nextList.find(
        (item) => item.name === targetName && item.scope === targetScope
      );
      if (prevPath && savedItem && savedItem.filePath !== prevPath) {
        nextList = await api.skillsDelete({ cwd: reqCwd || "", filePath: prevPath });
      }
      if (!mountedRef.current || useDesktopStore.getState().cwd !== reqCwd) return;
      setSkills(nextList);
      setSavedNotice(nextMessageNotice);
      setEditingSkillPath(null);
      setEditorOpen(false);
      refreshSlashCommands(reqCwd);
    } catch (err) {
      if (mountedRef.current && useDesktopStore.getState().cwd === reqCwd) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleDeleteSkill = async (filePath: string) => {
    const reqCwd = cwd;
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const nextList = await api.skillsDelete({ cwd: reqCwd || "", filePath });
      if (!mountedRef.current || useDesktopStore.getState().cwd !== reqCwd) return;
      setSkills(nextList);
      if (editingSkillPath === filePath) {
        setEditingSkillPath(null);
        setEditorOpen(false);
      }
      setSavedNotice(nextMessageNotice);
      setConfirmDeletePath(null);
      refreshSlashCommands(reqCwd);
    } catch (err) {
      if (mountedRef.current && useDesktopStore.getState().cwd === reqCwd) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  };

  return (
    <div className="space-y-5">
      <div id="skills-manage" className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(
              embedded ? "sx.customize.skillsFilterPlaceholder" : "sx.skills.searchPlaceholder"
            )}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <SegmentedControl<"all" | "user" | "project">
            value={scopeFilter}
            onChange={setScopeFilter}
            options={[
              { value: "all", label: t("sx.skills.scopeAll") },
              { value: "user", label: t("sx.skills.scopeUser") },
              { value: "project", label: t("sx.skills.scopeProject") }
            ]}
          />
          <SegmentedControl<"name" | "updated">
            value={sortBy}
            onChange={setSortBy}
            options={[
              { value: "name", label: t("sx.skills.sortName") },
              { value: "updated", label: t("sx.skills.sortUpdated") }
            ]}
          />
          <button
            type="button"
            onClick={openCreateForm}
            className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            <span>+ {t("sx.skills.addBtn")}</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SavedNoticeBanner message={savedNotice} testId="skills-saved-notice" />

      {editorOpen && (
        <form
          noValidate
          onSubmit={(e) => void handleSaveSkill(e)}
          className="@container space-y-3 rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)] p-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-[var(--text-primary)]">
              {t("sx.skills.editorTitle")}
            </span>
            <button
              type="button"
              aria-label={t("a11y.closeEditor")}
              onClick={() => {
                setEditorOpen(false);
                setEditingSkillPath(null);
              }}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @[680px]:items-center">
            <input
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="slug-name (e.g. api-audit)"
              className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <input
              value={formCategory}
              onChange={(e) => setFormCategory(e.target.value)}
              placeholder={t("sx.skills.categoryPlaceholder")}
              className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <div className="min-w-0 max-w-full justify-self-start">
              <SegmentedControl<"user" | "project">
                value={formScope}
                onChange={setFormScope}
                options={[
                  { value: "user", label: "~/.equaxis/skills" },
                  { value: "project", label: ".equaxis/skills" }
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
            <input
              value={formDesc}
              onChange={(e) => setFormDesc(e.target.value)}
              placeholder={t("sx.skills.descPlaceholder")}
              className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <input
              value={formTriggers}
              onChange={(e) => setFormTriggers(e.target.value)}
              placeholder={t("sx.skills.triggersPlaceholder")}
              className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          <textarea
            rows={5}
            value={formBody}
            onChange={(e) => setFormBody(e.target.value)}
            placeholder={t("sx.skills.bodyPlaceholder")}
            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setEditorOpen(false);
                setEditingSkillPath(null);
              }}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
            >
              {t("sx.skills.cancel")}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {t("sx.skills.saveBtn")}
            </button>
          </div>
        </form>
      )}

      {/* SKILL.md List */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between text-[12px] font-medium text-[var(--text-secondary)]">
          <span>
            {t("sx.skills.managedHeading")} ({filteredSkills.length})
          </span>
        </div>

        {filteredSkills.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
            {t("sx.skills.empty")}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
            {filteredSkills.map((item) => {
              const confirming = confirmDeletePath === item.filePath;
              return (
                <div
                  key={item.filePath}
                  className="flex items-start justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                      <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                        {item.name}
                      </span>
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {item.scope === "user" ? "~/.equaxis/skills" : ".equaxis/skills"}
                      </span>
                      {item.category && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-primary)]">
                          {item.category}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 truncate text-[12px] text-[var(--text-secondary)]">
                      {item.description || item.body.slice(0, 120)}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="hidden font-mono text-[10.5px] text-[var(--text-muted)] sm:inline">
                      {item.updatedAt.slice(0, 10)}
                    </span>
                    <button
                      type="button"
                      data-skill-insert={item.name}
                      onClick={() => insertCommandInChat(`skill:${item.name}`)}
                      aria-label={t("a11y.useInChat")}
                      title={t("a11y.useInChat")}
                      className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
                    >
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditForm(item)}
                      aria-label={t("a11y.edit")}
                      title={t("a11y.edit")}
                      className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    {confirming ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDeleteSkill(item.filePath)}
                          className="rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20"
                        >
                          {t("sx.skills.confirmDelete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePath(null)}
                          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {t("sx.skills.cancel")}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeletePath(item.filePath)}
                        aria-label={t("a11y.delete")}
                        title={t("a11y.delete")}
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
      </section>

      {/* Active Workspace Slash Commands */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
            {t("sx.skills.workspaceHeading")} ({filteredCommands.length})
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {(["all", "skill", "prompt", "extension", "builtin"] as const).map((src) => (
              <button
                key={src}
                type="button"
                data-testid={`skills-source-filter-${src}`}
                onClick={() => setSourceFilter(src)}
                className={`rounded-lg px-2 py-1 text-[11px] font-medium capitalize transition-colors ${
                  sourceFilter === src
                    ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                    : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {src}{" "}
                <span className="font-mono text-[10px] opacity-75 tabular-nums">
                  ({commandSourceCounts[src] ?? 0})
                </span>
              </button>
            ))}
          </div>
        </div>
        {filteredCommands.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-4 py-8 text-center">
            <Terminal className="mx-auto mb-2 h-6 w-6 text-[var(--text-muted)]" />
            <p className="text-[12px] text-[var(--text-muted)]">
              {t("sx.customize.noMatchingCommands")}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 @[540px]:grid-cols-2">
            {filteredCommands.map((cmd) => (
              <div
                key={`${cmd.source}-${cmd.name}`}
                className="flex min-w-0 items-stretch gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 transition-colors hover:border-[var(--accent-primary)]/55"
              >
                <button
                  type="button"
                  data-command-insert={cmd.name}
                  title={t("sx.customize.tryHint")}
                  onClick={() => insertCommandInChat(cmd.name)}
                  className="flex min-w-0 flex-1 items-start justify-between gap-2 rounded-lg px-1.5 py-0.5 text-left transition-colors hover:bg-[var(--bg-hover)]/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                        /{cmd.name}
                      </span>
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {cmd.source}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                      {cmd.description || t("sx.skills.workspaceCommandFallback")}
                    </p>
                  </div>
                  <ArrowRight className="mt-1 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                </button>
                <button
                  type="button"
                  data-command-execute={cmd.name}
                  title={t("sx.customize.runBtn")}
                  onClick={() => runImmediately(cmd)}
                  className="inline-flex shrink-0 items-center gap-1 self-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <Play className="h-2.5 w-2.5 text-[var(--accent-primary)]" />
                  <span>{t("sx.customize.runBtn")}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
