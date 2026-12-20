import { appendMentionAttachment, appendQuoteAttachment } from "../../lib/composer-attachments";
import { useDesktopStore } from "../../store/useDesktopStore";

/** 轻量自定义 DOM 事件名：通知主对话 ComposerBox 立即聚焦输入框并将光标移至末尾 */
export const FOCUS_COMPOSER_EVENT = "equaxis:focus-composer";

const PENDING_FOCUS_TTL_MS = 1500;
let pendingFocusRequestAt = 0;

export interface FocusComposerDetail {
  reason?: string;
  moveCursorToEnd?: boolean;
}

/** 将焦点移入输入框并将光标置于末尾 */
export function focusComposerInput(
  input: HTMLTextAreaElement | null | undefined,
  moveCursorToEnd = true
): boolean {
  if (!input) return false;
  input.focus();
  if (moveCursorToEnd && typeof input.setSelectionRange === "function") {
    const end = typeof input.value === "string" ? input.value.length : 0;
    input.setSelectionRange(end, end);
  }
  return true;
}

/** 消费尚未被刚挂载 ComposerBox 处理的待聚焦请求（防止 openPane("chat") 首帧挂载丢失聚焦信号） */
export function consumePendingFocusComposer(now = Date.now()): boolean {
  if (pendingFocusRequestAt <= 0) return false;
  const fresh = now - pendingFocusRequestAt <= PENDING_FOCUS_TTL_MS;
  pendingFocusRequestAt = 0;
  return fresh;
}

/** 仅用于测试重置模块级待聚焦状态 */
export function resetPendingFocusComposerForTest(): void {
  pendingFocusRequestAt = 0;
}

/** 派发轻量聚焦信号通知主 ComposerBox 立即聚焦并移动光标到末尾 */
export function dispatchFocusComposer(detail: FocusComposerDetail = {}): void {
  pendingFocusRequestAt = Date.now();
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  const payload: FocusComposerDetail = { moveCursorToEnd: true, ...detail };
  const event =
    typeof CustomEvent === "function"
      ? new CustomEvent<FocusComposerDetail>(FOCUS_COMPOSER_EVENT, { detail: payload })
      : ({ type: FOCUS_COMPOSER_EVENT, detail: payload } as unknown as Event);
  window.dispatchEvent(event);
}

/** 确保对话面板处于可见状态（切回 sessions 视图，Chat 模式下解除遮挡最大化窗格，Code 模式下打开 chat 窗格） */
export function ensureChatPaneVisible(): void {
  const state = useDesktopStore.getState();
  if (state.sidebarView !== "sessions") {
    state.setSidebarView?.("sessions");
  }
  if (state.topMode === "chat") {
    if (state.chatMaximizedPane && state.chatMaximizedPane !== "chat") {
      state.setChatMaximizedPane?.(null);
    }
    return;
  }
  if (state.topMode !== "code") {
    state.setTopMode?.("code");
  }
  state.openPane?.("chat");
  const latest = useDesktopStore.getState();
  if (latest.maximizedPane && latest.maximizedPane !== "chat") {
    latest.setMaximizedPane?.(null);
  }
}

/**
 * 统一「引用到对话」联动入口（覆盖编辑器选区、编辑器光标行与 Diff Hunk）：
 * 1. 将结构化引用追加为 Composer quote 附件；
 * 2. 确保对话窗格可见（openPane("chat")）；
 * 3. 派发 `equaxis:focus-composer` 聚焦输入框并将光标移至末尾。
 */
export function quoteToChatAndFocusComposer(
  quoteText: string,
  opts?: { reason?: string }
): boolean {
  const normalized = String(quoteText ?? "").trim();
  if (!normalized) return false;
  const state = useDesktopStore.getState();
  state.setComposerAttachments((prev) => appendQuoteAttachment(prev, normalized));
  ensureChatPaneVisible();
  dispatchFocusComposer({ reason: opts?.reason ?? "quote", moveCursorToEnd: true });
  return true;
}

/** 将文件路径作为 @mention 追加到对话输入框并确保对话面板可见与聚焦 */
export function mentionFileInChatAndFocusComposer(filePath: string): boolean {
  const normalized = String(filePath ?? "").trim();
  if (!normalized) return false;
  const state = useDesktopStore.getState();
  state.setComposerAttachments((prev) => appendMentionAttachment(prev, normalized));
  ensureChatPaneVisible();
  dispatchFocusComposer({ reason: "mention", moveCursorToEnd: true });
  return true;
}

/** 在 ComposerBox 中订阅 `equaxis:focus-composer` 事件及挂载后补发聚焦 */
export function subscribeFocusComposer(
  getInput: () => HTMLTextAreaElement | null,
  enabled: boolean,
  canFocus: () => boolean
): () => void {
  if (!enabled || typeof window === "undefined") {
    return () => undefined;
  }
  let rafId: number | null = null;
  const cancelPendingRaf = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
  const applyFocus = (moveCursorToEnd = true) => {
    if (!canFocus()) return;
    const input = getInput();
    if (!input) return;
    pendingFocusRequestAt = 0;
    focusComposerInput(input, moveCursorToEnd);
    if (typeof requestAnimationFrame === "function") {
      cancelPendingRaf();
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!canFocus()) return;
        const latest = getInput();
        if (latest && typeof document !== "undefined" && document.activeElement !== latest) {
          focusComposerInput(latest, moveCursorToEnd);
        }
      });
    }
  };

  const onFocusEvent = (ev: Event) => {
    const detail = (ev as CustomEvent<FocusComposerDetail> | undefined)?.detail;
    applyFocus(detail?.moveCursorToEnd !== false);
  };

  window.addEventListener(FOCUS_COMPOSER_EVENT, onFocusEvent);
  if (consumePendingFocusComposer()) {
    applyFocus(true);
  }

  return () => {
    cancelPendingRaf();
    window.removeEventListener(FOCUS_COMPOSER_EVENT, onFocusEvent);
  };
}
