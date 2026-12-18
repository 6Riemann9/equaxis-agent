/**
 * 助手多步过程融合折叠组件（Codex 式穿插时间线）：
 * 运行/审批期间按步骤穿插展开每步思考、阶段说明文字与工具卡片；
 * 出完最终答案结束回合后自动折叠隐藏为单行「已运行 X 秒 >」开关，支持点击展开回看完整穿插过程。
 */
import React, { useEffect, useRef, useState } from "react";
import type { DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { findMatchesInMessages, type ChatFindSection } from "../../lib/chat-find";
import {
  formatWorkedDurationLabel,
  isCompactInlineThinkingTurn,
  isShortCompactThinking,
  summarizeTurnWorkStats,
  type AssistantTurnGroup
} from "../../lib/chat-turn-groups";
import { useT, type Locale } from "../../lib/i18n";
import { sanitizeAssistantMessageText } from "../../lib/sanitize-leaked-tool-xml";
import { ChatMarkdownContent } from "../ChatMarkdownContent";
import { NerdChevronIcon } from "../NerdIcons";
import { SharedThinkingFold, SharedToolCard } from "./ChatMessageShared";

/** 共享助手过程折叠状态：供头部内联轻思考按钮与下方完整 AssistantTurnWorkFold 同步展开态 */
export function useAssistantTurnFoldState(params: {
  group: AssistantTurnGroup;
  verbosity: VerbosityMode;
  defaultView: DefaultTranscriptView;
  highlightQuery?: string;
}) {
  const { group, verbosity, defaultView, highlightQuery = "" } = params;
  const trimmedQuery = highlightQuery.trim();
  const hasProcessFindHit = Boolean(
    trimmedQuery && findMatchesInMessages(group.processSteps, trimmedQuery).length > 0
  );
  const defaultOpen =
    group.hasPendingApproval ||
    !group.finalMessage ||
    group.isActive ||
    verbosity === "verbose" ||
    defaultView === "verbose";

  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const wasActiveRef = useRef(group.isActive);

  useEffect(() => {
    if (wasActiveRef.current && !group.isActive && group.finalMessage) {
      // 尊重用户在运行期间手动点开/固定的展开态，仅在未手动操作时回归默认折叠
      setUserOpen((prev) => (prev === true ? true : null));
    }
    wasActiveRef.current = group.isActive;
  }, [group.isActive, group.finalMessage]);

  const expanded =
    group.hasPendingApproval || hasProcessFindHit || (userOpen !== null ? userOpen : defaultOpen);
  const canInlineInHeader = isCompactInlineThinkingTurn(group, {
    verbosity,
    defaultView,
    hasProcessFindHit
  });

  return {
    expanded,
    hasProcessFindHit,
    canInlineInHeader,
    showInlineToggle: canInlineInHeader && !expanded,
    setExpanded: (next: boolean) => setUserOpen(next),
    toggleExpanded: () => setUserOpen(!expanded)
  };
}

/** 内联在消息头中的轻量纯思考展开开关（仅用于已完成、无工具调用且折叠态的回合） */
export const CompactInlineThinkingToggle: React.FC<{
  group: AssistantTurnGroup;
  locale: Locale;
  onExpand: () => void;
}> = ({ group, locale, onExpand }) => {
  const t = useT(locale);
  const summaryTooltip = t("chatTools.workedStepSummary", { steps: group.stepCount });
  const label =
    group.elapsedMs >= 1000
      ? formatWorkedDurationLabel(group.elapsedMs, t)
      : t("ccs.chat.thinkingProcess");

  return (
    <button
      type="button"
      data-testid="assistant-work-fold-toggle"
      aria-expanded={false}
      aria-label={t("chatTools.toggleWorkLog")}
      title={summaryTooltip}
      onClick={onExpand}
      className="ml-0.5 inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-normal text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)]/65 hover:text-[var(--text-secondary)] focus-visible:text-[var(--text-secondary)]"
    >
      <span>{label}</span>
      <NerdChevronIcon
        direction="right"
        className="h-2.5 w-2.5 shrink-0 opacity-75 transition-transform duration-150"
      />
    </button>
  );
};

export const AssistantTurnWorkFold: React.FC<{
  group: AssistantTurnGroup;
  locale: Locale;
  verbosity: VerbosityMode;
  defaultView: DefaultTranscriptView;
  highlightQuery?: string;
  activeHitMessageId?: string | null;
  activeFindSection?: ChatFindSection | null;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  hideWhenCollapsed?: boolean;
}> = ({
  group,
  locale,
  verbosity,
  defaultView,
  highlightQuery = "",
  activeHitMessageId = null,
  activeFindSection = null,
  expanded: controlledExpanded,
  onToggleExpanded,
  hideWhenCollapsed = false
}) => {
  const t = useT(locale);
  const internalFold = useAssistantTurnFoldState({
    group,
    verbosity,
    defaultView,
    highlightQuery
  });
  const [bulkThinking, setBulkThinking] = useState<{ expanded: boolean; version: number } | null>(
    null
  );
  const wasActiveRef = useRef(group.isActive);

  useEffect(() => {
    if (wasActiveRef.current && !group.isActive && group.finalMessage) {
      setBulkThinking(null);
    }
    wasActiveRef.current = group.isActive;
  }, [group.isActive, group.finalMessage]);

  if (!group.hasProcess) return null;

  const expanded = controlledExpanded ?? internalFold.expanded;
  if (hideWhenCollapsed && !expanded) return null;
  const collapsibleThinkingCount = group.processSteps.filter(
    (step) => Boolean(step.thinking) && !isShortCompactThinking(step.thinking)
  ).length;
  const defaultThinkingOpen =
    verbosity === "verbose" || defaultView === "thinking" || defaultView === "verbose";
  const areAllThinkingExpanded = bulkThinking ? bulkThinking.expanded : defaultThinkingOpen;
  const workStats = summarizeTurnWorkStats(group);
  const joiner = t("chatTools.workJoiner");
  const actionParts: string[] = [];
  if (workStats.commandCount > 0) {
    actionParts.push(
      workStats.commandCount === 1
        ? t("chatTools.workCmdOne")
        : t("chatTools.workCmdMany", { count: workStats.commandCount })
    );
  }
  if (workStats.editedFileCount > 0) {
    actionParts.push(
      workStats.editedFileCount === 1
        ? t("chatTools.workEditOne")
        : t("chatTools.workEditMany", { count: workStats.editedFileCount })
    );
  }
  if (workStats.createdFileCount > 0) {
    actionParts.push(
      workStats.createdFileCount === 1
        ? t("chatTools.workCreateOne")
        : t("chatTools.workCreateMany", { count: workStats.createdFileCount })
    );
  }
  if (workStats.inspectCount > 0) {
    actionParts.push(
      workStats.inspectCount === 1
        ? t("chatTools.workInspectOne")
        : t("chatTools.workInspectMany", { count: workStats.inspectCount })
    );
  }
  if (workStats.failedCount > 0) {
    actionParts.push(t("chatTools.workFailedCount", { count: workStats.failedCount }));
  }
  if (workStats.deniedCount) {
    actionParts.push(t(workStats.deniedCount === 1 ? "chatTools.workDeniedOne" : "chatTools.workDeniedMany",
      { count: workStats.deniedCount }));
  }
  if (workStats.abortedCount) {
    actionParts.push(t(workStats.abortedCount === 1 ? "chatTools.workStoppedOne" : "chatTools.workStoppedMany",
      { count: workStats.abortedCount }));
  }
  const hasDiffStats = workStats.diffAdded > 0 || workStats.diffRemoved > 0;
  const actionSummaryText = actionParts.join(joiner);
  const activeWorkingLabel = workStats.activeToolName
    ? t("chatTools.workingStepTool", { step: Math.max(1, group.stepCount), tool: workStats.activeToolName })
    : group.stepCount > 1
      ? t("chatTools.workingStep", { step: group.stepCount })
      : t("chatTools.workingInProgress");
  const summaryTooltip =
    group.toolCount > 0
      ? t("chatTools.workedStepToolSummary", { steps: group.stepCount, tools: group.toolCount })
      : t("chatTools.workedStepSummary", { steps: group.stepCount });
  const durationLabel = formatWorkedDurationLabel(group.elapsedMs, t);
  const turnToolNames = group.messages.flatMap((m) => m.tools?.map((tool) => tool.name) ?? []);

  return (
    <div data-testid="assistant-work-fold" className="mb-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="assistant-work-fold-toggle"
          aria-expanded={expanded}
          aria-label={t("chatTools.toggleWorkLog")}
          title={summaryTooltip}
          onClick={() => (onToggleExpanded ? onToggleExpanded() : internalFold.setExpanded(!expanded))}
          className={`inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border px-2 py-0.5 text-left text-[11.5px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-secondary)] focus-visible:border-[var(--accent-primary)]/70 ${
            workStats.failedCount > 0
              ? "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)]/35"
              : expanded
                ? "border-[var(--border-subtle)] bg-[var(--bg-surface)]/45"
                : "-ml-2 border-transparent"
          }`}
        >
          {group.isActive ? (
            <span className="animate-equaxis-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
          ) : workStats.failedCount || workStats.deniedCount || workStats.abortedCount ? (
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-warn)]"
            />
          ) : null}
          {group.isActive ? (
            <span>{activeWorkingLabel}</span>
          ) : (
            <>
              {actionSummaryText && <span>{actionSummaryText}</span>}
              {hasDiffStats && (
                <span
                  className="inline-flex items-center gap-1.5 font-mono text-[11.5px]"
                  aria-label={t("chatTools.workCountAria", {
                    added: workStats.diffAdded,
                    removed: workStats.diffRemoved
                  })}
                >
                  {workStats.diffAdded > 0 && (
                    <span className="text-[var(--status-ok)]">+{workStats.diffAdded}</span>
                  )}
                  {workStats.diffRemoved > 0 && (
                    <span className="text-[var(--status-danger)]">-{workStats.diffRemoved}</span>
                  )}
                </span>
              )}
              {(actionSummaryText || hasDiffStats) && (
                <span aria-hidden="true" className="opacity-50">
                  ·
                </span>
              )}
              <span>{durationLabel}</span>
            </>
          )}
          <NerdChevronIcon
            direction={expanded ? "down" : "right"}
            className="h-3 w-3 shrink-0 transition-transform duration-150"
          />
        </button>

        {expanded && collapsibleThinkingCount >= 2 && (
          <button
            type="button"
            data-testid="work-fold-toggle-all-thinking"
            onClick={() =>
              setBulkThinking((prev) => ({
                expanded: !areAllThinkingExpanded,
                version: (prev?.version ?? 0) + 1
              }))
            }
            className="rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)]/75 hover:text-[var(--text-primary)]"
          >
            {areAllThinkingExpanded
              ? t("chatTools.collapseAllThinking")
              : t("chatTools.expandAllThinking", { count: collapsibleThinkingCount })}
          </button>
        )}
      </div>

      {expanded && (
        <div
          data-testid="assistant-work-fold-body"
          className={
            group.isActive
              ? "mt-2 mb-3 space-y-3"
              : "mt-1.5 mb-2.5 ml-1 space-y-2.5 border-l-2 border-[var(--border-subtle)]/80 pl-3.5 py-0.5"
          }
        >
          {group.processSteps.map((step) => {
            const stepHasTools = Boolean(step.tools && step.tools.length > 0);
            const stepDisplayText = sanitizeAssistantMessageText(step, turnToolNames);
            const isStepActive = Boolean(
              activeHitMessageId &&
                (step.id === activeHitMessageId ||
                  step.id === `${activeHitMessageId}__thinking` ||
                  step.id === `${activeHitMessageId}__process`)
            );
            return (
              <div key={step.id} className="space-y-1.5">
                {step.thinking && (
                  <SharedThinkingFold
                    thinking={step.thinking}
                    streaming={step.streaming}
                    verbosity={verbosity}
                    defaultView={defaultView}
                    highlightQuery={highlightQuery}
                    isActiveFindHit={isStepActive && activeFindSection === "thinking"}
                    titleText={t("ccs.chat.thinkingProcess")}
                    followText={t("ccs.chat.thinkingFollow")}
                    charsText={t("ccs.chat.thinkingChars", { count: step.thinking.length })}
                    compact
                    bulkExpanded={bulkThinking}
                  />
                )}
                {stepDisplayText && (
                  <div className={group.isActive ? "text-[var(--text-primary)]" : "text-[var(--text-secondary)]"}>
                    <ChatMarkdownContent
                      text={stepDisplayText}
                      highlightQuery={highlightQuery}
                      isActiveFindMatch={isStepActive && activeFindSection === "text"}
                    />
                  </div>
                )}
                {stepHasTools && (
                  <div className="space-y-0.5">
                    {step.tools!.map((tool) => (
                      <SharedToolCard
                        key={tool.id}
                        tool={tool}
                        verbosity={verbosity}
                        highlightQuery={highlightQuery}
                        activeFindSection={isStepActive ? activeFindSection : null}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
