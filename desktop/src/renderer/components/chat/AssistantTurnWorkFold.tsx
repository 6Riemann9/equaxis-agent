/**
 * 助手多步过程融合折叠组件：
 * 运行/审批期间展开展示每步思考、过渡文案与工具卡片；
 * 出完最终答案结束回合后自动折叠为单行「已运行 X 秒 >」时间线开关，支持点击展开回看完整过程。
 */
import React, { useEffect, useRef, useState } from "react";
import type { DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { findMatchesInMessages, type ChatFindSection } from "../../lib/chat-find";
import { formatWorkedDurationLabel, type AssistantTurnGroup } from "../../lib/chat-turn-groups";
import { useT, type Locale } from "../../lib/i18n";
import { ChatMarkdownContent } from "../ChatMarkdownContent";
import { NerdChevronIcon } from "../NerdIcons";
import { SharedThinkingFold, SharedToolCard } from "./ChatMessageShared";

export const AssistantTurnWorkFold: React.FC<{
  group: AssistantTurnGroup;
  locale: Locale;
  verbosity: VerbosityMode;
  defaultView: DefaultTranscriptView;
  highlightQuery?: string;
  activeHitMessageId?: string | null;
  activeFindSection?: ChatFindSection | null;
}> = ({
  group,
  locale,
  verbosity,
  defaultView,
  highlightQuery = "",
  activeHitMessageId = null,
  activeFindSection = null
}) => {
  const t = useT(locale);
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
      setUserOpen(null);
    }
    wasActiveRef.current = group.isActive;
  }, [group.isActive, group.finalMessage]);

  if (!group.hasProcess) return null;

  const expanded =
    group.hasPendingApproval || hasProcessFindHit || (userOpen !== null ? userOpen : defaultOpen);
  const summaryTooltip =
    group.toolCount > 0
      ? t("chatTools.workedStepToolSummary", { steps: group.stepCount, tools: group.toolCount })
      : t("chatTools.workedStepSummary", { steps: group.stepCount });
  const toggleLabel = group.isActive
    ? t("chatTools.workingInProgress")
    : formatWorkedDurationLabel(group.elapsedMs, t);

  return (
    <div data-testid="assistant-work-fold" className="mb-2">
      <button
        type="button"
        data-testid="assistant-work-fold-toggle"
        aria-expanded={expanded}
        aria-label={t("chatTools.toggleWorkLog")}
        title={summaryTooltip}
        onClick={() => setUserOpen(!expanded)}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-secondary)] focus-visible:border-[var(--accent-primary)]/70 ${
          expanded ? "border-[var(--border-subtle)] bg-[var(--bg-surface)]/45" : "border-transparent"
        }`}
      >
        {group.isActive && (
          <span className="animate-equaxis-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
        )}
        <span>{toggleLabel}</span>
        <NerdChevronIcon
          direction={expanded ? "down" : "right"}
          className="h-3 w-3 shrink-0 transition-transform duration-150"
        />
      </button>

      {expanded && (
        <div
          data-testid="assistant-work-fold-body"
          className="mt-1.5 mb-2.5 ml-1 space-y-2.5 border-l-2 border-[var(--border-subtle)]/80 pl-3.5 py-0.5"
        >
          {group.processSteps.map((step) => {
            const stepHasTools = Boolean(step.tools && step.tools.length > 0);
            const isStepActive = Boolean(
              activeHitMessageId &&
                (step.id === activeHitMessageId || step.id === `${activeHitMessageId}__thinking`)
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
                  />
                )}
                {step.text && (
                  <div className={`${stepHasTools ? "mb-1.5" : ""} text-[var(--text-secondary)]`}>
                    <ChatMarkdownContent
                      text={step.text}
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
