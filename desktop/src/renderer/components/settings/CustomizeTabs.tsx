import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  Link2,
  Lock,
  Pencil,
  Plug,
  Plus,
  Puzzle,
  Search,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type {
  ConnectorPolicyMap,
  ExtensionPluginItem,
  ExtensionsListData,
  McpServerEntry,
  PermissionMode,
  SkillItem,
  ToolPolicyDecision
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { translate, useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SegmentedControl, ToggleSwitch } from "./SettingsPrimitives";

const SavedNoticeBanner: React.FC<{ message: string | null; testId: string }> = ({
  message,
  testId
}) => {
  if (!message) return null;
  return (
    <div
      data-testid={testId}
      className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]"
    >
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
      <span>{message}</span>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 10. Skills Tab                                                             */
/* -------------------------------------------------------------------------- */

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

  const nextMessageNotice = isZh
    ? "配置已保存，运行中会话将在下一条消息自动应用新配置"
    : "Saved. Active sessions will apply the new config on the next message.";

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

/* -------------------------------------------------------------------------- */
/* 11. Connectors Tab (Built-in Tools, MCP Servers & Per-Tool Overrides)      */
/* -------------------------------------------------------------------------- */

const POLICY_KEY_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:[:/](?:\*|[A-Za-z0-9_][A-Za-z0-9._-]*))?$/;
const SERVER_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

function isSafePolicyKey(key: string): boolean {
  if (!key || key.length > 140) return false;
  if (key.includes("..") || /[\s\u0000-\u001f\u007f]/.test(key)) return false;
  return POLICY_KEY_RE.test(key);
}

interface ParsedToolOverride {
  key: string;
  tool: string;
  separator: ":" | "/";
  decision: ToolPolicyDecision;
  isWildcard: boolean;
}

interface ConnectorCardDescriptor {
  id: string;
  name: string;
  status: string;
  subtitle?: string;
  tools: string[];
  isMcp?: boolean;
  isCustomPolicyOnly?: boolean;
}

function extractToolOverridesForServer(
  policies: ConnectorPolicyMap,
  serverId: string
): ParsedToolOverride[] {
  const out: ParsedToolOverride[] = [];
  for (const [key, decision] of Object.entries(policies)) {
    let sep: ":" | "/" | null = null;
    if (key.startsWith(`${serverId}:`)) sep = ":";
    else if (key.startsWith(`${serverId}/`)) sep = "/";
    if (!sep) continue;
    const tool = key.slice(serverId.length + 1);
    if (!tool) continue;
    out.push({
      key,
      tool,
      separator: sep,
      decision,
      isWildcard: tool === "*"
    });
  }
  return out.sort((a, b) => {
    if (a.isWildcard !== b.isWildcard) return a.isWildcard ? 1 : -1;
    return a.key.localeCompare(b.key);
  });
}

function normalizeServerToolRuleInput(
  serverId: string,
  rawInput: string,
  isZh: boolean
): { ok: true; key: string } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: isZh ? "请输入工具名或通配符 *" : "Please enter a tool name or *"
    };
  }
  let candidate = trimmed;
  if (trimmed === "*") {
    candidate = `${serverId}:*`;
  } else if (trimmed.includes(":") || trimmed.includes("/")) {
    const ownsRule =
      trimmed.startsWith(`${serverId}:`) || trimmed.startsWith(`${serverId}/`);
    if (!ownsRule) {
      return {
        ok: false,
        error: isZh
          ? `规则前缀必须归属当前 Server（${serverId}:tool 或 ${serverId}:*）`
          : `Rule must start with "${serverId}:" or "${serverId}/"`
      };
    }
  } else {
    candidate = `${serverId}:${trimmed}`;
  }

  if (!isSafePolicyKey(candidate)) {
    return {
      ok: false,
      error: isZh
        ? `规则键名非法（禁止 ..、空白与控制字符，且长度 <= 140）：${candidate}`
        : `Invalid policy key (no "..", whitespace or control chars, <= 140 chars): ${candidate}`
    };
  }
  return { ok: true, key: candidate };
}

function defaultDecisionForConnector(
  id: string,
  permissionMode: PermissionMode
): ToolPolicyDecision {
  if (permissionMode === "plan") {
    if (id === "rust-native" || id === "web-crawler" || id === "memory-mcp") return "allow";
    return "block";
  }
  if (permissionMode === "dontAsk") {
    return id === "web-crawler" || id === "companion" ? "block" : "allow";
  }
  if (id === "web-crawler" || id === "browser" || id === "dap-adapter") return "ask";
  return "allow";
}

const ConnectorServerPolicyCard: React.FC<{
  item: ConnectorCardDescriptor;
  serverDecision: ToolPolicyDecision;
  hasExplicitServerRule: boolean;
  toolOverrides: ParsedToolOverride[];
  expanded: boolean;
  saving: boolean;
  isZh: boolean;
  onToggleExpand: () => void;
  onChangeServerDecision: (decision: ToolPolicyDecision) => void;
  onUpsertToolRule: (ruleKey: string, decision: ToolPolicyDecision) => Promise<boolean>;
  onDeleteToolRule: (ruleKey: string) => void;
  onRemoveCustomServer?: (serverId: string) => void;
  onValidationError: (msg: string) => void;
}> = ({
  item,
  serverDecision,
  hasExplicitServerRule,
  toolOverrides,
  expanded,
  saving,
  isZh,
  onToggleExpand,
  onChangeServerDecision,
  onUpsertToolRule,
  onDeleteToolRule,
  onRemoveCustomServer,
  onValidationError
}) => {
  const tLabel = useT();
  const [newToolInput, setNewToolInput] = useState("");
  const [newToolDecision, setNewToolDecision] = useState<ToolPolicyDecision>("ask");

  const overrideByTool = useMemo(() => {
    const map = new Map<string, ParsedToolOverride>();
    for (const rule of toolOverrides) {
      map.set(rule.tool, rule);
    }
    return map;
  }, [toolOverrides]);

  const quickTools = useMemo(() => {
    const candidates = item.tools.filter((t) => !overrideByTool.has(t));
    if (!overrideByTool.has("*")) {
      candidates.push("*");
    }
    return candidates;
  }, [item.tools, overrideByTool]);

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeServerToolRuleInput(item.id, newToolInput, isZh);
    if (!normalized.ok) {
      onValidationError(normalized.error);
      return;
    }
    const ok = await onUpsertToolRule(normalized.key, newToolDecision);
    if (ok) {
      setNewToolInput("");
    }
  };

  return (
    <div className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onToggleExpand}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1.5 rounded-md py-0.5 pr-1 text-left transition-colors hover:text-[var(--accent-primary)]"
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
              <Plug className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
              <span className="text-[13px] font-medium text-[var(--text-primary)]">
                {item.name}
              </span>
            </button>
            {item.id !== item.name && (
              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                {item.id}
              </span>
            )}
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {item.status}
            </span>
            {toolOverrides.length > 0 && (
              <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                {toolOverrides.length} {isZh ? "条工具规则" : "overrides"}
              </span>
            )}
          </div>

          {item.subtitle && (
            <p className="mt-0.5 truncate pl-5 font-mono text-[11px] text-[var(--text-muted)]">
              {item.subtitle}
            </p>
          )}

          {item.tools.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1.5 pl-5">
              {item.tools.map((t) => {
                const rule = overrideByTool.get(t);
                return (
                  <span
                    key={t}
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                      rule
                        ? rule.decision === "block"
                          ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                          : rule.decision === "ask"
                            ? "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                            : "border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {t}
                    {rule ? ` (${rule.decision})` : ""}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <SegmentedControl<ToolPolicyDecision>
            disabled={saving}
            value={serverDecision}
            onChange={onChangeServerDecision}
            options={[
              { value: "allow", label: "Allow" },
              { value: "ask", label: "Ask" },
              { value: "block", label: "Block" }
            ]}
          />
          {item.isCustomPolicyOnly && onRemoveCustomServer && (hasExplicitServerRule || toolOverrides.length > 0) && (
            <button
              type="button"
              disabled={saving}
              onClick={() => onRemoveCustomServer(item.id)}
              aria-label={tLabel("a11y.removeAllServerPolicies")}
              title={tLabel("a11y.removeAllServerPolicies")}
              className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-45"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="mt-3 ml-5 space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
            <span>
              {isZh
                ? `工具级覆写（优先级：${item.id}:tool > ${item.id} > ${item.id}:*）`
                : `Tool-level overrides (priority: ${item.id}:tool > ${item.id} > ${item.id}:*)`}
            </span>
          </div>

          {toolOverrides.length === 0 ? (
            <div className="rounded-md border border-dashed border-[var(--border-subtle)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
              {isZh
                ? "暂未配置具体工具级覆写，所有工具将继承当前 Server 策略。"
                : "No per-tool overrides configured; tools inherit the server-level decision."}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              {toolOverrides.map((rule) => (
                <div
                  key={rule.key}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
                      {rule.key}
                    </span>
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                      {rule.isWildcard
                        ? isZh
                          ? "通配"
                          : "wildcard"
                        : isZh
                          ? "精确工具"
                          : "tool"}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <SegmentedControl<ToolPolicyDecision>
                      disabled={saving}
                      value={rule.decision}
                      onChange={(val) => void onUpsertToolRule(rule.key, val)}
                      options={[
                        { value: "allow", label: "Allow" },
                        { value: "ask", label: "Ask" },
                        { value: "block", label: "Block" }
                      ]}
                    />
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => onDeleteToolRule(rule.key)}
                      aria-label={tLabel("a11y.deleteToolRule")}
                      title={tLabel("a11y.deleteToolRule")}
                      className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-45"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {quickTools.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[var(--text-muted)]">
                {isZh ? "快速填入：" : "Quick fill:"}
              </span>
              {quickTools.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setNewToolInput(t === "*" ? `${item.id}:*` : `${item.id}:${t}`)}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent-primary)]/55 hover:text-[var(--accent-primary)]"
                >
                  + {t}
                </button>
              ))}
            </div>
          )}

          <form
            onSubmit={(e) => void handleAddRule(e)}
            className="flex flex-wrap items-center gap-2 pt-0.5"
          >
            <input
              value={newToolInput}
              onChange={(e) => setNewToolInput(e.target.value)}
              disabled={saving}
              placeholder={
                isZh
                  ? `输入工具名或 *（如 ${item.id}:tool 或 *）`
                  : `Tool name or * (e.g. ${item.id}:tool or *)`
              }
              className="h-8 min-w-[180px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
            />
            <SegmentedControl<ToolPolicyDecision>
              disabled={saving}
              value={newToolDecision}
              onChange={setNewToolDecision}
              options={[
                { value: "allow", label: "Allow" },
                { value: "ask", label: "Ask" },
                { value: "block", label: "Block" }
              ]}
            />
            <button
              type="submit"
              disabled={saving || !newToolInput.trim()}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{isZh ? "添加规则" : "Add"}</span>
            </button>
          </form>
        </div>
      )}
    </div>
  );
};

export const ConnectorsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const memoryStats = useDesktopStore((s) => s.memoryStats);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);

  const isZh = locale === "zh";
  const api = getDesktopClient();

  const [query, setQuery] = useState("");
  const [policies, setPolicies] = useState<ConnectorPolicyMap>({});
  const [mcpServers, setMcpServers] = useState<McpServerEntry[]>([]);
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>({});
  const [newServerName, setNewServerName] = useState("");
  const [newServerDecision, setNewServerDecision] = useState<ToolPolicyDecision>("ask");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = isZh
    ? "配置已保存，运行中会话将在下一条消息自动应用新配置"
    : "Saved. Active sessions will apply the new config on the next message.";

  useEffect(() => {
    void api
      .connectorPoliciesGet()
      .then((res) => setPolicies(res ?? {}))
      .catch(() => undefined);
  }, [api]);

  useEffect(() => {
    if (!cwd) return;
    void api
      .mcpServersGet({ cwd })
      .then((res) => setMcpServers(res?.servers ?? []))
      .catch(() => undefined);
  }, [api, cwd]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const persistPolicies = async (next: ConnectorPolicyMap): Promise<boolean> => {
    const prev = policies;
    setPolicies(next);
    setSaving(true);
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const saved = await api.connectorPoliciesSet({ policies: next });
      setPolicies(saved ?? next);
      setSavedNotice(nextMessageNotice);
      return true;
    } catch (err) {
      setPolicies(prev);
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const setBuiltinPolicy = async (key: string, decision: "default" | "ask" | "block") => {
    const next: ConnectorPolicyMap = { ...policies };
    if (decision === "default") {
      delete next[key];
    } else {
      next[key] = decision;
    }
    await persistPolicies(next);
  };

  const setConnectorDecision = async (id: string, decision: ToolPolicyDecision) => {
    await persistPolicies({ ...policies, [id]: decision });
  };

  const upsertToolRule = async (
    ruleKey: string,
    decision: ToolPolicyDecision
  ): Promise<boolean> => {
    return await persistPolicies({ ...policies, [ruleKey]: decision });
  };

  const deleteToolRule = async (ruleKey: string) => {
    const next: ConnectorPolicyMap = { ...policies };
    delete next[ruleKey];
    await persistPolicies(next);
  };

  const removeCustomServerRules = async (serverId: string) => {
    const next: ConnectorPolicyMap = {};
    for (const [k, v] of Object.entries(policies)) {
      if (k === serverId || k.startsWith(`${serverId}:`) || k.startsWith(`${serverId}/`)) {
        continue;
      }
      next[k] = v;
    }
    await persistPolicies(next);
  };

  const toggleExpand = (serverId: string) => {
    setExpandedServers((prev) => ({ ...prev, [serverId]: !prev[serverId] }));
  };

  const handleAddMcpServerPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const serverId = newServerName.trim();
    if (!serverId) return;
    if (!SERVER_ID_RE.test(serverId) || serverId.includes("..") || serverId.length > 140) {
      setErrorMsg(
        isZh
          ? `Server 名称非法：仅允许字母、数字、._-（禁止 .. 与空白）：${serverId}`
          : `Invalid server name (letters, digits, ._- only; no ".." or whitespace): ${serverId}`
      );
      return;
    }
    const ok = await persistPolicies({ ...policies, [serverId]: newServerDecision });
    if (ok) {
      setNewServerName("");
      setExpandedServers((prev) => ({ ...prev, [serverId]: true }));
    }
  };

  const builtinTools = [
    {
      key: "builtin:web-search",
      label: isZh ? "网页搜索" : "Web search",
      icon: <Globe className="h-4 w-4 text-[var(--accent-primary)]" />
    },
    {
      key: "builtin:web-fetch",
      label: isZh ? "网页抓取" : "Web fetch",
      icon: <Link2 className="h-4 w-4 text-[var(--accent-primary)]" />
    },
    {
      key: "builtin:shell",
      label: isZh ? "Shell 命令" : "Shell / Bash",
      icon: <Terminal className="h-4 w-4 text-[var(--accent-primary)]" />
    },
    {
      key: "builtin:file-write",
      label: isZh ? "工作区文件写入" : "File writes",
      icon: <Shield className="h-4 w-4 text-[var(--accent-primary)]" />
    }
  ].filter((item) => !query.trim() || item.label.toLowerCase().includes(query.trim().toLowerCase()));

  const connectorItems = useMemo(() => {
    const checks = harnessSnapshot?.doctor?.checks ?? [];
    const byId = new Map(checks.map((c) => [c.id, c]));
    const engineOk = Boolean(bootstrap?.engineHealth?.ok);
    const list: ConnectorCardDescriptor[] = [
      {
        id: "mcp-bridge",
        name: "MCP & Protocol Tools Bridge",
        status: byId.get("protocol-tools")?.ok === false ? "degraded" : "connected",
        tools: ["advisor_consult", "lsp_probe", "dap_probe"]
      },
      {
        id: "lsp-adapter",
        name: "LSP Language Server",
        status: byId.get("protocol-adapters")?.ok === false ? "degraded" : "configured",
        tools: ["lsp_probe", "diagnostics"]
      },
      {
        id: "dap-adapter",
        name: "DAP Debug Adapter",
        status: byId.get("protocol-adapters")?.ok === false ? "degraded" : "configured",
        tools: ["dap_probe", "breakpoints"]
      },
      {
        id: "memory-mcp",
        name: "File Memory & Wiki Store",
        status: byId.get("memory-port")?.ok === false ? "degraded" : "connected",
        subtitle: `${memoryStats?.totalMemories ?? 0} memories`,
        tools: ["memory"]
      },
      {
        id: "rust-native",
        name: "Equaxis Rust Native Engine",
        status: engineOk ? "connected" : "offline",
        tools: ["fs.tree", "fs.search", "git.diff", "pty.spawn"]
      },
      {
        id: "browser",
        name: "Managed / CDP Interactive Browser",
        status: "configured",
        tools: ["browser_action"]
      },
      {
        id: "web-crawler",
        name: "SSRF-Guarded Web Crawler",
        status: "configured",
        tools: ["web_crawl", "web_fetch"]
      },
      {
        id: "companion",
        name: "Equaxis Companion Extensions",
        status: byId.get("extension-contracts")?.ok === false ? "degraded" : "connected",
        tools: ["companion_submit_task", "tool_search"]
      }
    ];
    return list;
  }, [harnessSnapshot, bootstrap, memoryStats]);

  const builtinConnectorIds = useMemo(
    () => new Set(connectorItems.map((c) => c.id)),
    [connectorItems]
  );

  const mcpServerItems = useMemo(() => {
    const byId = new Map<string, ConnectorCardDescriptor>();
    for (const srv of mcpServers) {
      if (!srv?.name || builtinConnectorIds.has(srv.name) || byId.has(srv.name)) continue;
      const cmdLine =
        srv.transport === "http"
          ? srv.url ?? ""
          : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");
      byId.set(srv.name, {
        id: srv.name,
        name: srv.name,
        status: srv.enabled ? `${srv.scope} · ${srv.transport}` : "disabled",
        subtitle: cmdLine || undefined,
        tools: [],
        isMcp: true,
        isCustomPolicyOnly: false
      });
    }

    for (const key of Object.keys(policies)) {
      if (key.startsWith("builtin:")) continue;
      const colonIdx = key.indexOf(":");
      const slashIdx = key.indexOf("/");
      const sepIdx =
        colonIdx > 0 && slashIdx > 0
          ? Math.min(colonIdx, slashIdx)
          : Math.max(colonIdx, slashIdx);
      const serverId = sepIdx > 0 ? key.slice(0, sepIdx) : key;
      if (!serverId || serverId === "builtin" || builtinConnectorIds.has(serverId)) continue;
      if (!byId.has(serverId)) {
        byId.set(serverId, {
          id: serverId,
          name: serverId,
          status: "policy",
          tools: [],
          isMcp: true,
          isCustomPolicyOnly: true
        });
      }
    }

    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }, [mcpServers, policies, builtinConnectorIds]);

  const matchesSearch = (item: ConnectorCardDescriptor): boolean => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    if (item.id.toLowerCase().includes(q) || item.name.toLowerCase().includes(q)) return true;
    if (item.tools.some((t) => t.toLowerCase().includes(q))) return true;
    return extractToolOverridesForServer(policies, item.id).some((r) =>
      r.key.toLowerCase().includes(q)
    );
  };

  const filteredConnectors = connectorItems.filter(matchesSearch);
  const filteredMcpServers = mcpServerItems.filter(matchesSearch);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isZh
                ? "搜索内建工具、MCP Server 或工具规则..."
                : "Search built-in tools, MCP servers, or tool rules..."
            }
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
        <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
          mode: <strong className="text-[var(--accent-primary)]">{permissionMode}</strong>
        </span>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SavedNoticeBanner message={savedNotice} testId="connectors-saved-notice" />

      {/* Built-in tools section */}
      <section className="space-y-2.5">
        <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
          {isZh ? "内建工具" : "Built-in tools"}
        </h3>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
          {builtinTools.map((tool) => {
            const raw = policies[tool.key];
            const current: "default" | "ask" | "block" =
              raw === "ask" ? "ask" : raw === "block" ? "block" : "default";
            return (
              <div
                key={tool.key}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
              >
                <div className="flex items-center gap-2.5 text-[13px] font-medium text-[var(--text-primary)]">
                  {tool.icon}
                  <span>{tool.label}</span>
                </div>
                <SegmentedControl<"default" | "ask" | "block">
                  disabled={saving}
                  value={current}
                  onChange={(val) => void setBuiltinPolicy(tool.key, val)}
                  options={[
                    { value: "default", label: isZh ? "默认" : "Default" },
                    { value: "ask", label: isZh ? "总是询问" : "Always ask" },
                    { value: "block", label: isZh ? "禁止" : "Blocked" }
                  ]}
                />
              </div>
            );
          })}
        </div>
      </section>

      {/* MCP Servers (Server + per-tool overrides) */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
            {isZh
              ? "MCP Servers（支持按 Server 与按工具细粒度策略）"
              : "MCP Servers (Server & per-tool policies)"}
          </h3>
        </div>

        <form
          onSubmit={(e) => void handleAddMcpServerPolicy(e)}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-3.5 py-2.5"
        >
          <input
            value={newServerName}
            onChange={(e) => setNewServerName(e.target.value)}
            disabled={saving}
            placeholder={
              isZh
                ? "添加 MCP Server 策略（如 github、postgres）"
                : "Add MCP server policy (e.g. github, postgres)"
            }
            className="h-8 min-w-[200px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
          />
          <SegmentedControl<ToolPolicyDecision>
            disabled={saving}
            value={newServerDecision}
            onChange={setNewServerDecision}
            options={[
              { value: "allow", label: "Allow" },
              { value: "ask", label: "Ask" },
              { value: "block", label: "Block" }
            ]}
          />
          <button
            type="submit"
            disabled={saving || !newServerName.trim()}
            className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{isZh ? "添加 Server" : "Add Server"}</span>
          </button>
        </form>

        {filteredMcpServers.length > 0 && (
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
            {filteredMcpServers.map((srv) => {
              const explicit = policies[srv.id];
              const decision: ToolPolicyDecision = explicit ?? "ask";
              const toolOverrides = extractToolOverridesForServer(policies, srv.id);
              return (
                <ConnectorServerPolicyCard
                  key={srv.id}
                  item={srv}
                  serverDecision={decision}
                  hasExplicitServerRule={explicit !== undefined}
                  toolOverrides={toolOverrides}
                  expanded={Boolean(expandedServers[srv.id])}
                  saving={saving}
                  isZh={isZh}
                  onToggleExpand={() => toggleExpand(srv.id)}
                  onChangeServerDecision={(val) => void setConnectorDecision(srv.id, val)}
                  onUpsertToolRule={upsertToolRule}
                  onDeleteToolRule={(ruleKey) => void deleteToolRule(ruleKey)}
                  onRemoveCustomServer={(serverId) => void removeCustomServerRules(serverId)}
                  onValidationError={(msg) => setErrorMsg(msg)}
                />
              );
            })}
          </div>
        )}
      </section>

      {/* Equaxis Runtime Connectors */}
      <section className="space-y-2.5">
        <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
          {isZh ? "Equaxis 连接器与协议适配器" : "Equaxis Connectors & Protocol Bridges"}
        </h3>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
          {filteredConnectors.map((conn) => {
            const explicit = policies[conn.id];
            const decision = explicit ?? defaultDecisionForConnector(conn.id, permissionMode);
            const toolOverrides = extractToolOverridesForServer(policies, conn.id);
            return (
              <ConnectorServerPolicyCard
                key={conn.id}
                item={conn}
                serverDecision={decision}
                hasExplicitServerRule={explicit !== undefined}
                toolOverrides={toolOverrides}
                expanded={Boolean(expandedServers[conn.id])}
                saving={saving}
                isZh={isZh}
                onToggleExpand={() => toggleExpand(conn.id)}
                onChangeServerDecision={(val) => void setConnectorDecision(conn.id, val)}
                onUpsertToolRule={upsertToolRule}
                onDeleteToolRule={(ruleKey) => void deleteToolRule(ruleKey)}
                onValidationError={(msg) => setErrorMsg(msg)}
              />
            );
          })}
        </div>
      </section>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 12. Plugins Tab (Equaxis Extensions Contracts & Toggle Management)         */
/* -------------------------------------------------------------------------- */

export const PluginsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const isZh = locale === "zh";
  const api = getDesktopClient();

  const [query, setQuery] = useState("");
  const [data, setData] = useState<ExtensionsListData | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = isZh
    ? "配置已保存，运行中会话将在下一条消息自动应用新配置"
    : "Saved. Active sessions will apply the new config on the next message.";

  useEffect(() => {
    if (!cwd) return;
    void api
      .extensionsList({ cwd })
      .then((res) => setData(res))
      .catch(() => undefined);
  }, [cwd, api]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const filteredExtensions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.extensions ?? [];
    if (!q) return list;
    return list.filter(
      (ext) =>
        ext.id.toLowerCase().includes(q) ||
        ext.entry.toLowerCase().includes(q) ||
        ext.provides.some((p) => p.toLowerCase().includes(q))
    );
  }, [data, query]);

  const handleToggleExtension = async (ext: ExtensionPluginItem, nextEnabled: boolean) => {
    if (!cwd || savingId) return;
    setSavingId(ext.id);
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const updated = await api.extensionsUpdate({
        cwd,
        extensionId: ext.id,
        enabled: nextEnabled
      });
      setData(updated);
      setSavedNotice(nextMessageNotice);
      await refreshGovernance(cwd);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isZh ? "搜索插件或扩展 ID..." : "Search plugins & extensions..."}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        <div className="flex items-center gap-2 font-mono text-[11px]">
          <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[var(--text-secondary)]">
            profile: <strong className="text-[var(--accent-primary)]">{data?.profile ?? "standard"}</strong>
          </span>
          <span
            title={cwd}
            className="max-w-[180px] truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[var(--text-muted)]"
          >
            {cwd}
          </span>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SavedNoticeBanner message={savedNotice} testId="plugins-saved-notice" />

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
        {filteredExtensions.map((ext) => {
          const isFatal = ext.failureMode === "fatal";
          return (
            <div
              key={ext.id}
              className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Puzzle className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                    {ext.id}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    ({ext.entry})
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                      ext.active
                        ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                        : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                    }`}
                  >
                    {ext.active ? (isZh ? "已激活" : "active") : isZh ? "未激活" : "inactive"}
                  </span>
                  {isFatal && (
                    <span className="inline-flex items-center gap-1 rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                      <Lock className="h-2.5 w-2.5" />
                      fatal core
                    </span>
                  )}
                </div>

                {ext.notes && (
                  <p className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{ext.notes}</p>
                )}

                {ext.provides.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {ext.provides.slice(0, 6).map((cap) => (
                      <span
                        key={cap}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                      >
                        {cap}
                      </span>
                    ))}
                    {ext.provides.length > 6 && (
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        +{ext.provides.length - 6} more
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div className="shrink-0 pt-0.5">
                <ToggleSwitch
                  checked={ext.enabled}
                  disabled={isFatal || savingId === ext.id}
                  label={`Toggle extension ${ext.id}`}
                  onChange={(next) => void handleToggleExtension(ext, next)}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
