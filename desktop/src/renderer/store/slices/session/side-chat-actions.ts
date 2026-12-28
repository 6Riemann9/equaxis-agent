import type { PromptImageAttachment, SideChatMessage } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { makeLocalId, type DesktopSliceCreator, type SessionSlice } from "../types";

export type SideChatMessageWithImages = SideChatMessage & {
  images?: PromptImageAttachment[];
};

export type AskSideChatFn = (
  question: string,
  images?: PromptImageAttachment[]
) => Promise<boolean | void>;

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

    askSideChat: async (question: string, images?: PromptImageAttachment[]) => {
      const trimmed = question.trim();
      const normalizedImages: PromptImageAttachment[] = Array.isArray(images)
        ? images
            .filter(
              (img): img is PromptImageAttachment =>
                Boolean(img && typeof img.data === "string" && img.data.trim() && typeof img.mimeType === "string" && img.mimeType.trim())
            )
            .map((img) => ({
              type: "image",
              data: img.data,
              mimeType: img.mimeType,
              ...(img.name ? { name: img.name } : {})
            }))
        : [];
      if ((!trimmed && normalizedImages.length === 0) || get().sideChatLoading) return false;
      const {
        cwd,
        activeSessionId,
        messagesBySession,
        taskGraphsBySession,
        sideChatMessages,
        gitStatus,
        sideChatQuotedText
      } = get();
      const quoted = sideChatQuotedText?.trim() || "";
      const userMsg: SideChatMessageWithImages = {
        id: makeLocalId("sc-u"),
        role: "user",
        text: trimmed,
        ...(quoted ? { quotedText: quoted } : {}),
        ...(normalizedImages.length > 0 ? { images: normalizedImages } : {}),
        timestamp: Date.now()
      };

      const mainMessages = activeSessionId ? messagesBySession[activeSessionId] ?? [] : [];
      const recentSnippets = mainMessages
        .slice(-6)
        .map((m) => {
          const toolList = Array.isArray(m.tools) && m.tools.length > 0
            ? ` [tools: ${m.tools.slice(-4).map((t) => `${t.name}(${t.status}${t.argsSummary ? `:${t.argsSummary.slice(0, 32)}` : ""})`).join(", ")}]`
            : "";
          const textPart = (m.text ?? "").trim().slice(0, 180);
          return `${m.role}:${toolList}${textPart ? ` ${textPart}` : ""}`;
        })
        .join("\n");
      const activeGraph = activeSessionId ? taskGraphsBySession[activeSessionId] : undefined;
      const taskSummary = activeGraph && activeGraph.items.length > 0
        ? `tasks(rev=${activeGraph.revision}): ${activeGraph.items.map((it) => `[${it.status}] ${it.title.slice(0, 40)}`).join("; ")}`
        : "";
      const recentSideHistory = (sideChatMessages as SideChatMessageWithImages[])
        .slice(-4)
        .map((m) => {
          const imgHint = m.images?.length ? ` [${m.images.length} image(s)]` : "";
          return `${m.role}:${imgHint} ${m.text.slice(0, 140)}`.trim();
        })
        .join("\n");
      const mainContextSummary = [
        `cwd=${cwd || "(none)"}`,
        gitStatus?.isRepo ? `branch=${gitStatus.branch}` : "non-git",
        quoted ? `quoted_selection:\n${quoted.slice(0, 700)}` : "",
        taskSummary,
        recentSnippets ? `recent_main:\n${recentSnippets}` : "",
        recentSideHistory ? `recent_sidechat:\n${recentSideHistory}` : ""
      ]
        .filter(Boolean)
        .join("\n");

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
          mainContextSummary,
          ...(normalizedImages.length > 0 ? { images: normalizedImages } : {})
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
        return true;
      } catch (err) {
        if (sideChatEpoch !== requestEpoch) return true;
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
        return true;
      }
    },

    clearSideChat: () => {
      sideChatEpoch += 1;
      set({ sideChatMessages: [], sideChatLoading: false });
    }
  };
}
