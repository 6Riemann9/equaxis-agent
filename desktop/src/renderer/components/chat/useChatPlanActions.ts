import { useCallback, type RefObject } from "react";
import type { PermissionMode } from "@shared/protocol";
import { appendQuoteAttachment, type ComposerAttachment } from "../../lib/composer-attachments";
import { translate } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";

export interface UseChatPlanActionsOptions {
  draftTargetArg?: string;
  composerTextareaRef: RefObject<HTMLTextAreaElement | null>;
  setPermissionMode: (mode: PermissionMode, opts?: { markExplicit?: boolean }) => Promise<void>;
  setComposerAttachments: (
    updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[]),
    sessionId?: string
  ) => void;
}

/** 封装对话流中的计划执行模式切换、Swarm 派发与划词引用/规划动作。 */
export function useChatPlanActions(options: UseChatPlanActionsOptions) {
  const { draftTargetArg, composerTextareaRef, setPermissionMode, setComposerAttachments } = options;

  const handleExecuteAuto = useCallback(async () => {
    const st = useDesktopStore.getState();
    await st.setPermissionMode("auto");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请按照以上确认的计划，在 Auto 模式下开始执行。"
        : "Proceed with executing the confirmed plan under Auto mode.",
      undefined,
      draftTargetArg ? { targetSessionId: draftTargetArg } : undefined
    );
  }, [draftTargetArg]);

  const handleExecuteStep = useCallback(async () => {
    const st = useDesktopStore.getState();
    await st.setPermissionMode("default");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请按照以上计划开始执行，关键变更前逐步请求确认。"
        : "Proceed step-by-step under Default approval mode.",
      undefined,
      draftTargetArg ? { targetSessionId: draftTargetArg } : undefined
    );
  }, [draftTargetArg]);

  const handleExecuteSwarm = useCallback(async () => {
    const st = useDesktopStore.getState();
    st.setTopMode("code");
    st.openPane("swarm");
    await st.setPermissionMode("acceptEdits");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请将以上已确认的计划拆分为互不冲突的任务，使用 Equaxis Swarm（`swarm` / `post_message` / `swarm_wait`）拉起多智能体并行协同执行；代码写者 Worker 请强制使用 `workspace: \"worktree\"` 隔离并在完成后通知审阅与合并。"
        : "Execute the confirmed plan concurrently using Equaxis Swarm (`swarm` / `post_message` / `swarm_wait`): decompose into non-overlapping tasks, isolate code writers with `workspace: \"worktree\"`, and notify when ready for diff review and merge.",
      undefined,
      draftTargetArg ? { targetSessionId: draftTargetArg } : undefined
    );
  }, [draftTargetArg]);

  const handleQuoteSelection = useCallback(
    (selectedText: string) => {
      if (!selectedText.trim()) return;
      setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText), draftTargetArg);
      window.requestAnimationFrame(() => {
        composerTextareaRef.current?.focus();
      });
    },
    [setComposerAttachments, draftTargetArg, composerTextareaRef]
  );

  const handlePlanFromSelection = useCallback(
    async (selectedText: string) => {
      await setPermissionMode("plan");
      if (selectedText.trim()) {
        setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText), draftTargetArg);
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
      }
    },
    [setPermissionMode, setComposerAttachments, draftTargetArg, composerTextareaRef]
  );

  const handleRefinePlan = useCallback(() => {
    const st = useDesktopStore.getState();
    st.setComposerDraft(translate(st.locale, "ccs.chat.planRefinePrefix"), draftTargetArg);
    composerTextareaRef.current?.focus();
  }, [draftTargetArg, composerTextareaRef]);

  return {
    handleExecuteAuto,
    handleExecuteStep,
    handleExecuteSwarm,
    handleQuoteSelection,
    handlePlanFromSelection,
    handleRefinePlan
  };
}
