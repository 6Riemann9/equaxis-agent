import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, Pencil, Search, Sparkles, Trash2, X } from "lucide-react";
import type { SkillItem } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { translate } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SegmentedControl } from "../SettingsPrimitives";
import { getCustomizeNextMessageNotice, SavedNoticeBanner } from "./SavedNoticeBanner";

export const SkillsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const openPane = useDesktopStore((s) => s.openPane);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);

  const isZh = locale === "zh";
  const api = getDesktopClient();

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | "user" | "project">("all");
  const [sortBy, setSortBy] = useState<"name" | "updated">("name");
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = getCustomizeNextMessageNotice(isZh);

  // Skill editor form state
  const [formName, setFormName] = useState("");
  const [formScope, setFormScope] = useState<"user" | "project">("user");
  const [formDesc, setFormDesc] = useState("");
  const [formCategory, setFormCategory] = useState("");
  const [formTriggers, setFormTriggers] = useState("");
  const [formBody, setFormBody] = useState("");

  useEffect(() => {
    if (!cwd) return;
    void api
      .skillsList({ cwd })
      .then((list) => setSkills(list))
      .catch(() => undefined);
  }, [cwd, api]);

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
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q);
    });
  }, [slashCommands, query]);

  const openCreateForm = () => {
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
    if (!cwd) return;
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const nextList = await api.skillsUpsert({
        cwd,
        skill: {
          name: formName.trim(),
          scope: formScope,
          description: formDesc.trim(),
          category: formCategory.trim(),
          triggers: formTriggers
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          body: formBody.trim()
        }
      });
      setSkills(nextList);
      setSavedNotice(nextMessageNotice);
      setEditorOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSkill = async (filePath: string) => {
    if (!cwd) return;
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const nextList = await api.skillsDelete({ cwd, filePath });
      setSkills(nextList);
      setSavedNotice(nextMessageNotice);
      setConfirmDeletePath(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUseInChat = (snippet: string) => {
    setSidebarView("sessions");
    setTopMode("code");
    openPane("chat");
    setComposerDraft(snippet);
    setSettingsOpen(false);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isZh ? "搜索 Skills 与斜杠命令..." : "Search skills and slash commands..."}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <SegmentedControl<"all" | "user" | "project">
            value={scopeFilter}
            onChange={setScopeFilter}
            options={[
              { value: "all", label: isZh ? "全部" : "All" },
              { value: "user", label: isZh ? "用户" : "User" },
              { value: "project", label: isZh ? "项目" : "Project" }
            ]}
          />
          <SegmentedControl<"name" | "updated">
            value={sortBy}
            onChange={setSortBy}
            options={[
              { value: "name", label: isZh ? "按名称" : "Name" },
              { value: "updated", label: isZh ? "按更新" : "Updated" }
            ]}
          />
          <button
            type="button"
            onClick={openCreateForm}
            className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            <span>+ {isZh ? "新建 Skill" : "Add"}</span>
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
          onSubmit={(e) => void handleSaveSkill(e)}
          className="space-y-3 rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)] p-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-[var(--text-primary)]">
              {isZh ? "创建 / 编辑 SKILL.md" : "Create / Edit SKILL.md"}
            </span>
            <button
              type="button"
              aria-label={translate(locale, "a11y.closeEditor")}
              onClick={() => setEditorOpen(false)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              required
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="slug-name (e.g. api-audit)"
              className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <input
              value={formCategory}
              onChange={(e) => setFormCategory(e.target.value)}
              placeholder={isZh ? "分类 (如 engineering)" : "Category"}
              className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <SegmentedControl<"user" | "project">
              value={formScope}
              onChange={setFormScope}
              options={[
                { value: "user", label: "~/.equaxis/skills" },
                { value: "project", label: ".pi/skills" }
              ]}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <input
              value={formDesc}
              onChange={(e) => setFormDesc(e.target.value)}
              placeholder={isZh ? "一句话描述该 Skill 的触发场景" : "Concise description"}
              className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <input
              value={formTriggers}
              onChange={(e) => setFormTriggers(e.target.value)}
              placeholder={isZh ? "触发词（逗号分隔）" : "Triggers (comma-separated)"}
              className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          <textarea
            required
            rows={5}
            value={formBody}
            onChange={(e) => setFormBody(e.target.value)}
            placeholder={
              isZh
                ? "在此编写 SKILL.md 过程指引正文（Markdown）..."
                : "Write SKILL.md procedural instructions (Markdown)..."
            }
            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditorOpen(false)}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
            >
              {isZh ? "取消" : "Cancel"}
            </button>
            <button
              type="submit"
              className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              {isZh ? "写入 SKILL.md" : "Save SKILL.md"}
            </button>
          </div>
        </form>
      )}

      {/* SKILL.md List */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between text-[12px] font-medium text-[var(--text-secondary)]">
          <span>
            {isZh ? "本地与项目 SKILL.md" : "Managed SKILL.md files"} ({filteredSkills.length})
          </span>
        </div>

        {filteredSkills.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
            {isZh ? "暂无自定义 Skill" : "No custom skills yet"}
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
                        {item.scope === "user" ? "~/.equaxis/skills" : ".pi/skills"}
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
                      onClick={() => handleUseInChat(`/${item.name} `)}
                      aria-label={translate(locale, "a11y.useInChat")}
                      title={translate(locale, "a11y.useInChat")}
                      className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
                    >
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditForm(item)}
                      aria-label={translate(locale, "a11y.edit")}
                      title={translate(locale, "a11y.edit")}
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
                          {isZh ? "确认删除" : "Delete"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePath(null)}
                          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {isZh ? "取消" : "Cancel"}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeletePath(item.filePath)}
                        aria-label={translate(locale, "a11y.delete")}
                        title={translate(locale, "a11y.delete")}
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
        <div className="text-[12px] font-medium text-[var(--text-secondary)]">
          {isZh ? "工作区已激活斜杠命令" : "Workspace slash commands"} ({filteredCommands.length})
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {filteredCommands.map((cmd) => (
            <button
              key={`${cmd.source}-${cmd.name}`}
              type="button"
              onClick={() => handleUseInChat(`/${cmd.name} `)}
              className="flex items-start justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-left transition-colors hover:border-[var(--accent-primary)]/55"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                    /{cmd.name}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {cmd.source}
                  </span>
                </div>
                <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                  {cmd.description || "Workspace command"}
                </p>
              </div>
              <ArrowRight className="mt-1 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            </button>
          ))}
        </div>
      </section>
    </div>
  );
};
