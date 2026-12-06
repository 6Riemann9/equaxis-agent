import { useCallback, useMemo, useRef } from "react";
import type React from "react";

export interface ImeKeyEventLike {
  key?: string;
  keyCode?: number;
  which?: number;
  isComposing?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
    which?: number;
    key?: string;
  } | null;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface EscapeBlurGuard {
  /** 与 React ref 兼容的取消状态标记 */
  readonly escapeCancelledRef: { current: boolean };
  /** 标记当前交互由 Escape 键取消，后续紧邻的 blur 不应再次提交 */
  markEscapeCancelled: () => void;
  /** 检查是否刚发生 Escape 取消并立即消费重置标记 */
  consumeEscapeCancelled: () => boolean;
  /** 主动重置取消标记（用于开启新编辑会话） */
  reset: () => void;
  /** 只读判断当前是否处于 Escape 取消状态 */
  isEscapeCancelled: () => boolean;
}

export interface UseImeSafeEnterOptions<TKeyEvent extends ImeKeyEventLike = ImeKeyEventLike, TBlurEvent = unknown> {
  /** 按下非组合输入 Enter 时触发 */
  onEnter?: (event: TKeyEvent) => void;
  /** 按下 Escape 时触发（并自动标记阻止随后 blur 二次提交） */
  onEscape?: (event: TKeyEvent) => void;
  /** 非 Escape 取消后的正常失焦回调 */
  onBlur?: (event: TBlurEvent) => void;
  /** 是否允许 Shift+Enter 透传（例如多行输入换行而不触发提交），默认 true */
  allowShiftEnter?: boolean;
  /** 是否在键盘事件上阻止冒泡，默认 false */
  stopPropagation?: boolean;
  /** 触发 onEnter 前是否调用 preventDefault，默认 true */
  preventDefaultOnEnter?: boolean;
}

export interface ImeSafeEnterHandlers<TKeyEvent extends ImeKeyEventLike = ImeKeyEventLike, TBlurEvent = unknown> {
  handleKeyDown: (event: TKeyEvent) => void;
  handleBlur: (event: TBlurEvent) => void;
  onKeyDown: (event: TKeyEvent) => void;
  onBlur: (event: TBlurEvent) => void;
  reset: () => void;
  isEscapeCancelled: () => boolean;
}

/**
 * 判断键盘事件是否处于 IME 输入法组合态（中文/日文/韩文等选词阶段）。
 * 同时覆盖标准 `isComposing`、`nativeEvent.isComposing`、Chromium/Windows 常见的 `keyCode === 229` 与 `key === "Process"`。
 */
export function isImeComposingKeyEvent(event: ImeKeyEventLike | null | undefined): boolean {
  if (!event) return false;
  if (Boolean(event.isComposing)) return true;
  if (Boolean(event.nativeEvent?.isComposing)) return true;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return true;
  if (event.key === "Process" || event.nativeEvent?.key === "Process") return true;
  return false;
}

/**
 * 创建可独立于 React DOM 运行的 Escape-Blur 防护器：
 * 按下 Esc 取消编辑时置位，随后触发的 onBlur 消费该标记并阻止二次提交。
 */
export function createEscapeBlurGuard(): EscapeBlurGuard {
  const escapeCancelledRef = { current: false };
  return {
    escapeCancelledRef,
    markEscapeCancelled: () => {
      escapeCancelledRef.current = true;
    },
    consumeEscapeCancelled: () => {
      if (!escapeCancelledRef.current) return false;
      escapeCancelledRef.current = false;
      return true;
    },
    reset: () => {
      escapeCancelledRef.current = false;
    },
    isEscapeCancelled: () => escapeCancelledRef.current
  };
}

/**
 * 构建纯逻辑 IME 安全回车与 Esc-Blur 防护事件处理器，便于 React Hook 与 Node 单元测试复用。
 */
export function createImeSafeEnterHandlers<
  TKeyEvent extends ImeKeyEventLike = ImeKeyEventLike,
  TBlurEvent = unknown
>(
  getOptions: () => UseImeSafeEnterOptions<TKeyEvent, TBlurEvent>,
  guard: EscapeBlurGuard = createEscapeBlurGuard()
): ImeSafeEnterHandlers<TKeyEvent, TBlurEvent> {
  const handleKeyDown = (event: TKeyEvent) => {
    const opts = getOptions();
    if (opts.stopPropagation) {
      event.stopPropagation?.();
    }

    if (isImeComposingKeyEvent(event)) {
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault?.();
      guard.markEscapeCancelled();
      opts.onEscape?.(event);
      return;
    }

    if (event.key === "Enter") {
      const allowShiftEnter = opts.allowShiftEnter ?? true;
      if (allowShiftEnter && event.shiftKey) {
        return;
      }
      if (opts.preventDefaultOnEnter !== false) {
        event.preventDefault?.();
      }
      opts.onEnter?.(event);
    }
  };

  const handleBlur = (event: TBlurEvent) => {
    if (guard.consumeEscapeCancelled()) {
      return;
    }
    const opts = getOptions();
    opts.onBlur?.(event);
  };

  return {
    handleKeyDown,
    handleBlur,
    onKeyDown: handleKeyDown,
    onBlur: handleBlur,
    reset: guard.reset,
    isEscapeCancelled: guard.isEscapeCancelled
  };
}

/**
 * 统一封装 IME 组合输入保护与 Esc 取消后防 blur 误提交的 React Hook。
 */
export function useImeSafeEnter<
  TElement extends HTMLElement = HTMLElement,
  TKeyEvent extends ImeKeyEventLike = React.KeyboardEvent<TElement>,
  TBlurEvent = React.FocusEvent<TElement>
>(
  options: UseImeSafeEnterOptions<TKeyEvent, TBlurEvent>
): ImeSafeEnterHandlers<TKeyEvent, TBlurEvent> {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const guardRef = useRef<EscapeBlurGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = createEscapeBlurGuard();
  }

  return useMemo(
    () =>
      createImeSafeEnterHandlers<TKeyEvent, TBlurEvent>(
        () => optionsRef.current,
        guardRef.current!
      ),
    []
  );
}

/** 中文/CJK 输入法选词结束后的短暂宽限窗口（毫秒） */
export const IME_COMPOSITION_GRACE_MS = 80;

/**
 * 判断键盘事件是否处于 IME 组合态或 `compositionend` 后的短暂宽限窗口内。
 */
export function isImeEventActive(
  event: ImeKeyEventLike | null | undefined,
  lastCompositionEndAt: number,
  now: number = Date.now()
): boolean {
  if (isImeComposingKeyEvent(event)) return true;
  return lastCompositionEndAt > 0 && now - lastCompositionEndAt < IME_COMPOSITION_GRACE_MS;
}

/**
 * 轻量 `onCompositionEnd` 宽限守卫 Hook：配合列表检索框、快捷表单等不需要完整 Esc-Blur 状态的控件使用。
 */
export function useImeCompositionGuard() {
  const lastCompositionEndRef = useRef(0);

  const onCompositionEnd = useCallback(() => {
    lastCompositionEndRef.current = Date.now();
  }, []);

  const isComposingOrGrace = useCallback(
    (event: ImeKeyEventLike | null | undefined): boolean =>
      isImeEventActive(event, lastCompositionEndRef.current),
    []
  );

  return { onCompositionEnd, isComposingOrGrace };
}
