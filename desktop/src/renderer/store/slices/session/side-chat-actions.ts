import type { SideChatMessage } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { makeLocalId, type DesktopSliceCreator, type SessionSlice } from "../types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

export type SideChatActions = Pick<
  SessionSlice,
  | "askSideChat"
  | "clearSideChat"
  | "openSideChatWithQuote"
  | "clearSideChatQuote"
  | "setSideChatDrawerOpen"
>;

/**
 * 构造 Side Chat 侧边只读便签的提问、引用、抽屉开关与清空 Actions。
 */
export function createSideChatActions(set: SliceSet, get: SliceGet): SideChatActions {
  let sideChatEpoch = 0;

  return {
    openSideChatWithQuote: (quote) => {
      const cleanQuote = typeof quote === "string" ? quote.trim() : "";
      const state = get();
      set({
        ...(cleanQuote ? { sideChatQuotedText: cleanQuote } : {}),
        ...(state.topMode !== "code" ? { sideChatDrawerOpen: true } : {})
      });
      if (state.topMode === "code") {
        if (state.sidebarView !== "sessions") {
          state.setSidebarView("sessions");
        }
        state.openPane("sidechat");
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("equaxis:focus-sidechat"));
      }
    },

    clearSideChatQuote: () => set({ sideChatQuotedText: null }),

    setSideChatDrawerOpen: (sideChatDrawerOpen) => set({ sideChatDrawerOpen }),

    askSideChat: async (question) => {
      const trimmed = question.trim();
      if (!trimmed || get().sideChatLoading) return;
      const { cwd, activeSessionId, messagesBySession, gitStatus, sideChatQuotedText } = get();
      const quoted = sideChatQuotedText?.trim() || "";
      const userMsg: SideChatMessage = {
        id: makeLocalId("sc-u"),
        role: "user",
        text: trimmed,
        ...(quoted ? { quotedText: quoted } : {}),
        timestamp: Date.now()
      };

      const mainMessages = activeSessionId ? messagesBySession[activeSessionId] ?? [] : [];
      const recentSnippets = mainMessages
        .slice(-5)
        .map((m) => `${m.role}: ${m.text.slice(0, 220)}`)
        .join("\n");
      const mainContextSummary = [
        `cwd=${cwd || "(none)"}`,
        gitStatus?.isRepo ? `branch=${gitStatus.branch}` : "non-git",
        quoted ? `quoted_selection:\n${quoted.slice(0, 1200)}` : "",
        recentSnippets ? `recent:\n${recentSnippets}` : ""
      ]
        .filter(Boolean)
        .join(" | ");

      set((state) => ({
        sideChatMessages: [...state.sideChatMessages, userMsg],
        sideChatLoading: true,
        sideChatQuotedText: null
      }));

      const requestEpoch = sideChatEpoch;
      try {
        const res = await getDesktopClient().sideChatAsk({
          cwd,
          question: trimmed,
          mainContextSummary
        });
        if (sideChatEpoch !== requestEpoch) return;
        const fallbackTag = get().locale === "zh" ? "只读降级提示" : "Read-only fallback";
        const replyText =
          res.degraded && res.reason
            ? `${res.reply}\n\n---\n> [${fallbackTag}] ${res.reason}`
            : res.reply;
        const replyMsg: SideChatMessage = {
          id: makeLocalId("sc-a"),
          role: "assistant",
          text: replyText,
          timestamp: Date.now()
        };
        set((state) => ({
          sideChatMessages: [...state.sideChatMessages, replyMsg],
          sideChatLoading: false
        }));
      } catch (err) {
        if (sideChatEpoch !== requestEpoch) return;
        const errMsg: SideChatMessage = {
          id: makeLocalId("sc-e"),
          role: "assistant",
          text: err instanceof Error ? err.message : String(err),
          timestamp: Date.now()
        };
        set((state) => ({
          sideChatMessages: [...state.sideChatMessages, errMsg],
          sideChatLoading: false
        }));
      }
    },

    clearSideChat: () => {
      sideChatEpoch += 1;
      set({ sideChatMessages: [], sideChatLoading: false });
    }
  };
}
