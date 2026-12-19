import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "@shared/protocol";
import { wrapPromptInstruction } from "@shared/prompt-instruction";
import { appendQuoteAttachment } from "../../lib/composer-attachments";
import type { TranslatorFn } from "../../lib/i18n";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { runInlineMessageEditSubmit } from "../../store/slices/session-helpers";
import { useDesktopStore } from "../../store/useDesktopStore";
import { buildDefaultChatFileMenuActions } from "./ChatFileContextMenu";

type DesktopState = ReturnType<typeof useDesktopStore.getState>;

interface UseChatModeMessageActionsParams {
  activeSessionId: string | null;
  messages: ChatMessage[];
  t: TranslatorFn;
  composerTextareaRef: React.RefObject<HTMLTextAreaElement | null>;
  setPermissionMode: DesktopState["setPermissionMode"];
  sendPrompt: DesktopState["sendPrompt"];
  setComposerDraft: DesktopState["setComposerDraft"];
  setComposerAttachments: DesktopState["setComposerAttachments"];
  compactSession: DesktopState["compactSession"];
  openSideChatWithQuote: DesktopState["openSideChatWithQuote"];
  forkSessionAtMessage: DesktopState["forkSessionAtMessage"];
  rewindAndResendMessage: DesktopState["rewindAndResendMessage"];
  togglePinMessage: DesktopState["togglePinMessage"];
}

export function useChatModeMessageActions({
  activeSessionId,
  messages,
  t,
  composerTextareaRef,
  setPermissionMode,
  sendPrompt,
  setComposerDraft,
  setComposerAttachments,
  compactSession,
  openSideChatWithQuote,
  forkSessionAtMessage,
  rewindAndResendMessage,
  togglePinMessage
}: UseChatModeMessageActionsParams) {
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [submittingEdit, setSubmittingEdit] = useState(false);
  const submittingEditRef = useRef(false);
  const editOpSeqRef = useRef(0);

  useEffect(() => {
    editOpSeqRef.current += 1;
    submittingEditRef.current = false;
    setSubmittingEdit(false);
    setEditingMessageId(null);
  }, [activeSessionId]);

  const chatFileMenuActions = useMemo(
    () =>
      buildDefaultChatFileMenuActions((text) => {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).catch(() => undefined);
        }
      }),
    []
  );

  const handlePlanAuto = useCallback(async () => {
    try {
      await setPermissionMode("acceptEdits");
      await sendPrompt(t("ccs.chat.planAutoPrompt"), []);
    } catch (err) {
      useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
    }
  }, [setPermissionMode, sendPrompt, t]);

  const handlePlanStep = useCallback(async () => {
    try {
      await setPermissionMode("default");
      await sendPrompt(t("ccs.chat.planStepPrompt"), []);
    } catch (err) {
      useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
    }
  }, [setPermissionMode, sendPrompt, t]);

  const handleRefinePlan = useCallback(() => {
    setComposerDraft(t("ccs.chat.planRefinePrefix"));
    composerTextareaRef.current?.focus();
  }, [composerTextareaRef, setComposerDraft, t]);

  const handleStartEdit = useCallback((msgId?: string) => {
    if (msgId) setEditingMessageId(msgId);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingMessageId(null);
  }, []);

  const handleSubmitEdit = useCallback(
    (nextText: string, msgId?: string) => {
      if (!activeSessionId || !msgId || submittingEditRef.current) return;
      const originSessionId = activeSessionId;
      const opSeq = ++editOpSeqRef.current;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void runInlineMessageEditSubmit({
        sessionId: originSessionId,
        messageId: msgId,
        nextText,
        rewindAndResendMessage,
        getMessagesForSession: (sid) => useDesktopStore.getState().messagesBySession[sid],
        setEditingMessageId,
        onSettled: () => {
          if (editOpSeqRef.current === opSeq) {
            submittingEditRef.current = false;
            setSubmittingEdit(false);
          }
        }
      });
    },
    [activeSessionId, rewindAndResendMessage]
  );

  const handleRetryMessage = useCallback(
    (msgId?: string, text?: string) => {
      if (!activeSessionId || !msgId || submittingEditRef.current) return;
      const targetMsg = messages.find((m) => m.id === msgId);
      const hasPayload = Boolean(
        text?.trim() ||
          targetMsg?.attachments?.length ||
          targetMsg?.reviewComments?.length ||
          targetMsg?.images?.length
      );
      if (!hasPayload) return;
      const opSeq = ++editOpSeqRef.current;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void rewindAndResendMessage(activeSessionId, msgId, text ?? targetMsg?.text ?? "").finally(() => {
        if (editOpSeqRef.current === opSeq) {
          submittingEditRef.current = false;
          setSubmittingEdit(false);
        }
      });
    },
    [activeSessionId, messages, rewindAndResendMessage]
  );

  const handleForkMessage = useCallback(
    (targetMsgId: string) => {
      if (!activeSessionId || submittingEditRef.current) return;
      const opSeq = ++editOpSeqRef.current;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void forkSessionAtMessage(activeSessionId, targetMsgId).finally(() => {
        if (editOpSeqRef.current === opSeq) {
          submittingEditRef.current = false;
          setSubmittingEdit(false);
        }
      });
    },
    [activeSessionId, forkSessionAtMessage]
  );

  const handleTogglePinMessage = useCallback(
    (targetMsgId: string) => {
      if (!activeSessionId) return;
      void togglePinMessage(activeSessionId, targetMsgId);
    },
    [activeSessionId, togglePinMessage]
  );

  const handleQuoteSelection = useCallback(
    (selectedText: string) => {
      if (!selectedText.trim()) return;
      setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText));
      window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [composerTextareaRef, setComposerAttachments]
  );

  const handlePlanFromSelection = useCallback(
    async (selectedText: string) => {
      await setPermissionMode("plan");
      if (selectedText.trim()) {
        setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText));
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
      }
    },
    [composerTextareaRef, setPermissionMode, setComposerAttachments]
  );

  const contextMenuActions = useMemo(
    () => ({
      onCopy: (text: string) => {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).catch(() => undefined);
        }
      },
      onSideAsk: (selected: string) => openSideChatWithQuote(selected),
      onPlanSelection: (selected: string) => void handlePlanFromSelection(selected),
      onCompact: () => void compactSession(),
      onLearn: () =>
        void sendPrompt("/learn", [], {
          promptPrefix: wrapPromptInstruction(t("ccs.composer.learnPromptTemplate"))
        }),
      onGrillMe: () =>
        void sendPrompt("/grill-me", [], {
          promptPrefix: wrapPromptInstruction(t("ccs.composer.grillMePromptTemplate"))
        })
    }),
    [compactSession, handlePlanFromSelection, openSideChatWithQuote, sendPrompt, t]
  );

  return {
    editingMessageId,
    submittingEdit,
    chatFileMenuActions,
    contextMenuActions,
    handlePlanAuto,
    handlePlanStep,
    handleRefinePlan,
    handleStartEdit,
    handleCancelEdit,
    handleSubmitEdit,
    handleRetryMessage,
    handleForkMessage,
    handleTogglePinMessage,
    handleQuoteSelection
  };
}
