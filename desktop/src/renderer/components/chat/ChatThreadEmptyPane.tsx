import React, { Suspense, useMemo, useRef, useState } from "react";
import { useIsSessionAborting } from "../../lib/abort-state";
import { isSwarmWorkerSession } from "../../lib/swarm-sessions";
import { useDayPeriod } from "../../lib/useDayPeriod";
import { createFallbackGreetingSeed, pickSessionWelcomeGreeting } from "../../lib/welcome-copy";
import { getTranscriptWidthClass, useDesktopStore } from "../../store/useDesktopStore";
import type { ChatThreadPaneProps } from "../ChatThreadPane";
import { ComposerBox } from "../ComposerBox";
import { EquaxisMark } from "../EquaxisMark";
import { TodoProgressDock } from "../TodoProgressDock";

const LazyChatThreadPane = React.lazy(() =>
  import("../ChatThreadPane").then((m) => ({ default: m.ChatThreadPane }))
);

const ChatThreadEmptyBody: React.FC<{
  sessionIdProp?: string;
  targetSessionId: string | null;
  composerMode: "code" | "chat";
  onActivateFullPane: () => void;
}> = ({ sessionIdProp, targetSessionId, composerMode, onActivateFullPane }) => {
  const locale = useDesktopStore((s) => s.locale);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const widthClass = getTranscriptWidthClass(transcriptWidth);
  const fallbackGreetingSeedRef = useRef(createFallbackGreetingSeed("code"));
  const dayPeriod = useDayPeriod();
  const welcomeTitle = useMemo(
    () =>
      pickSessionWelcomeGreeting({
        mode: "code",
        locale: locale === "en" ? "en" : "zh",
        sessionId: targetSessionId,
        fallbackSeed: fallbackGreetingSeedRef.current,
        period: dayPeriod
      }),
    [locale, targetSessionId, dayPeriod]
  );

  return (
    <section
      data-chat-find-scope="true"
      className="relative flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]"
    >
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1 overflow-y-auto px-4 [container-type:inline-size] [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]">
          <div className={`mx-auto flex min-h-full ${widthClass} flex-col items-center justify-center py-8`}>
            <div
              data-testid="welcome-brand-logo"
              className="mb-3.5 flex items-center justify-center text-[var(--text-primary)]"
            >
              <EquaxisMark className="h-10 w-10" />
            </div>

            <h1 className="font-display-equaxis mb-6 text-center text-[clamp(18px,4.5cqw,30px)] font-semibold leading-tight tracking-tight text-[var(--text-primary)]">
              {welcomeTitle}
            </h1>

            <TodoProgressDock
              sessionId={targetSessionId}
              widthClass="w-full"
              className="mb-2"
            />
            <ComposerBox
              sessionId={sessionIdProp}
              mode={composerMode}
              showEnvBar={composerMode !== "chat"}
              onSubmitted={onActivateFullPane}
            />
          </div>
        </div>
      </div>
    </section>
  );
};

/**
 * 空会话冷启动门控：无消息、无分页、无运行态/审批/特殊护栏且非分屏对比时，
 * 仅渲染轻量欢迎壳与 ComposerBox，避免在首屏 FCP 前拉取完整 ChatThreadPane、
 * Markdown 解析栈、Shiki 与消息渲染依赖。
 */
export const ChatThreadPaneSlot: React.FC<ChatThreadPaneProps> = (props) => {
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const targetSessionId = props.sessionId ?? activeSessionId;
  const hasMessages = useDesktopStore((s) =>
    Boolean(targetSessionId && (s.messagesBySession[targetSessionId]?.length ?? 0) > 0)
  );
  const hasMoreBefore = useDesktopStore((s) => {
    const meta = targetSessionId ? s.messageWindowBySession?.[targetSessionId] : undefined;
    return Boolean(meta && (meta.hasMoreBefore || meta.windowStart > 0));
  });
  const isTargetRunning = useDesktopStore((s) =>
    Boolean(targetSessionId && s.sessions.find((item) => item.id === targetSessionId)?.isRunning)
  );
  const isSwarmWorker = useDesktopStore((s) => {
    if (props.isSplitCompare || !targetSessionId) return false;
    const session = s.sessions.find((item) => item.id === targetSessionId);
    return Boolean(session && isSwarmWorkerSession(session));
  });
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const hasPaneApprovals = useDesktopStore((s) => {
    if (targetSessionId === s.activeSessionId && s.sessionApprovalRules.length > 0) return true;
    return s.approvals.some((a) =>
      a.sessionId ? a.sessionId === targetSessionId : targetSessionId === s.activeSessionId
    );
  });
  const isTargetAborting = useIsSessionAborting(targetSessionId);

  const needsFullPane =
    Boolean(props.isSplitCompare) ||
    hasMessages ||
    hasMoreBefore ||
    isTargetRunning ||
    isTargetAborting ||
    isSwarmWorker ||
    hasPaneApprovals ||
    permissionMode === "plan" ||
    permissionMode === "bypass";

  const [hydrated, setHydrated] = useState(needsFullPane);
  if (needsFullPane && !hydrated) {
    setHydrated(true);
  }

  if (hydrated) {
    return (
      <Suspense fallback={<div className="flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]" />}>
        <LazyChatThreadPane {...props} />
      </Suspense>
    );
  }

  return (
    <ChatThreadEmptyBody
      sessionIdProp={props.sessionId}
      targetSessionId={targetSessionId}
      composerMode={props.composerMode ?? "code"}
      onActivateFullPane={() => setHydrated(true)}
    />
  );
};
