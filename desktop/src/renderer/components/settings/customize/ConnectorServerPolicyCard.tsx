import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Plug, Plus, Trash2 } from "lucide-react";
import type { ToolPolicyDecision } from "@shared/protocol";
import { useT } from "../../../lib/i18n";
import { SegmentedControl } from "../SettingsPrimitives";
import {
  normalizeServerToolRuleInput,
  type ConnectorCardDescriptor,
  type ParsedToolOverride
} from "./connector-policy-helpers";

export const ConnectorServerPolicyCard: React.FC<{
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
