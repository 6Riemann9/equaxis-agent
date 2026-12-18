import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface TooltipRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipSizeLike {
  width: number;
  height: number;
}

export interface TooltipPlacementResult {
  left: number;
  top: number;
  placement: "top" | "bottom";
}

export type TooltipContentSegments =
  | { kind: "chips"; items: string[] }
  | { kind: "lines"; lines: string[] };

const OPEN_DELAY_MS = 300;
const WARM_DELAY_MS = 60;
const SKIP_DELAY_MS = 360;
const DEFAULT_GAP_PX = 8;
const DEFAULT_MARGIN_PX = 10;

const IGNORED_TAGS = new Set(["IFRAME", "OPTION", "OPTGROUP"]);

/**
 * 计算 Tooltip 的安全视口坐标：
 * 优先置于目标正上方水平居中；上方空间不足且下方更宽裕时自动翻至正下方，并钳制在视口安全边距内。
 */
export function computeTooltipPosition(
  anchor: TooltipRectLike,
  tip: TooltipSizeLike,
  viewport: TooltipSizeLike,
  gap = DEFAULT_GAP_PX,
  margin = DEFAULT_MARGIN_PX
): TooltipPlacementResult {
  const spaceAbove = anchor.top - margin;
  const spaceBelow = viewport.height - anchor.bottom - margin;
  const fitsAbove = spaceAbove >= tip.height + gap;
  const fitsBelow = spaceBelow >= tip.height + gap;

  const placement: "top" | "bottom" =
    fitsAbove || (!fitsBelow && spaceAbove >= spaceBelow) ? "top" : "bottom";

  const rawTop = placement === "top" ? anchor.top - tip.height - gap : anchor.bottom + gap;
  const maxTop = Math.max(margin, viewport.height - tip.height - margin);
  const top = Math.min(Math.max(Math.round(rawTop), margin), Math.round(maxTop));

  const rawLeft = anchor.left + anchor.width / 2 - tip.width / 2;
  const maxLeft = Math.max(margin, viewport.width - tip.width - margin);
  const left = Math.min(Math.max(Math.round(rawLeft), margin), Math.round(maxLeft));

  return { left, top, placement };
}

/**
 * 解析提示文本为单/多行或不可断裂的分段遥测串（如 `in 1,200 · out 200 · cache_read 4,500 (79%)`），
 * 避免长细节文本在数字或字段中间被强行截断。
 */
export function parseTooltipContent(rawText: string): TooltipContentSegments {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  const lines = normalized.split("\n");
  if (lines.length === 1 && normalized.length >= 40 && normalized.includes(" · ")) {
    const items = normalized
      .split(" · ")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (items.length >= 3) {
      return { kind: "chips", items };
    }
  }
  return { kind: "lines", lines };
}

function isElementNode(node: unknown): node is Element {
  return Boolean(node && typeof node === "object" && (node as Node).nodeType === 1);
}

function findTooltipTarget(
  start: EventTarget | null,
  activeTarget: Element | null,
  stashed: WeakMap<Element, string>
): Element | null {
  let cur: Node | null = isElementNode(start) ? start : null;
  while (cur && isElementNode(cur)) {
    if (IGNORED_TAGS.has(cur.tagName)) return null;
    if (cur.getAttribute("data-native-title") === "true") return null;
    if (cur === activeTarget && stashed.has(cur)) return cur;
    if (cur.hasAttribute("title")) {
      const val = cur.getAttribute("title");
      if (val && val.trim().length > 0) return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function isClickTriggerTarget(el: Element): boolean {
  return el.getAttribute("data-tooltip-trigger") === "click";
}

/** 仅对显式声明 `data-tooltip-trigger="click"` 的目标同步 DOM `aria-expanded`，避免与 React props 漂移。 */
function syncAriaExpanded(el: Element, expanded: boolean): void {
  if (!isClickTriggerTarget(el) || !el.isConnected) return;
  const next = expanded ? "true" : "false";
  if (el.getAttribute("aria-expanded") !== next) {
    el.setAttribute("aria-expanded", next);
  }
}

function matchesFocusVisible(el: Element): boolean {
  try {
    return typeof el.matches === "function" ? el.matches(":focus-visible") : true;
  } catch {
    return true;
  }
}

interface ActiveTipView {
  id: number;
  text: string;
  target: Element;
  left: number;
  top: number;
  placement: "top" | "bottom";
  measured: boolean;
}

/**
 * 全局主题化 Tooltip 层（通过事件委托无缝接管全站原生 `title` 属性）：
 * - 悬停或键盘 `focus-visible` 时暂存并移除原生 `title`（彻底抑制 Windows/Chromium 默认系统框），
 *   离开、点击、滚动或失焦时自动无损还原，且不覆写 React 期间写入的新值；
 * - 支持热启动连续扫视延迟（300ms / 60ms）、自动上下翻转与视口边界钳制；
 * - 通过 `createPortal` 渲染至 `document.body`，不受祖先 `overflow: hidden` 裁切；
 * - 需保留原生提示的个别节点可添加 `data-native-title="true"`；
 * - 需支持点击 / `Enter` / `Space` 主动切换浮层的按钮可添加 `data-tooltip-trigger="click"`（同步维护 `aria-expanded`）。
 */
export const GlobalTooltipLayer: React.FC = () => {
  const [tip, setTip] = useState<ActiveTipView | null>(null);
  const tipElRef = useRef<HTMLDivElement | null>(null);
  const stashedRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const activeTargetRef = useRef<Element | null>(null);
  const activeModeRef = useRef<"idle" | "pending" | "visible" | "suppressed">("idle");
  const triggerKindRef = useRef<"pointer" | "focus" | "click" | null>(null);
  const timerRef = useRef<number | null>(null);
  const observerRef = useRef<MutationObserver | null>(null);
  const mutatingSelfRef = useRef(false);
  const lastClosedAtRef = useRef(0);
  const isVisibleRef = useRef(false);
  const nextIdRef = useRef(1);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const disconnectObserver = useCallback(() => {
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }
  }, []);

  const restoreTitle = useCallback((el: Element) => {
    const saved = stashedRef.current.get(el);
    stashedRef.current.delete(el);
    if (saved === undefined || !el.isConnected) return;
    // 若 React 在接管期间已写入新的 title，切勿用旧值覆盖
    if (el.getAttribute("title") !== null) return;
    mutatingSelfRef.current = true;
    try {
      el.setAttribute("title", saved);
    } finally {
      mutatingSelfRef.current = false;
    }
  }, []);

  const releaseActive = useCallback(
    (recordClose: boolean) => {
      clearTimer();
      disconnectObserver();
      const prev = activeTargetRef.current;
      activeTargetRef.current = null;
      activeModeRef.current = "idle";
      triggerKindRef.current = null;
      if (prev) {
        restoreTitle(prev);
        syncAriaExpanded(prev, false);
      }
      if (isVisibleRef.current) {
        isVisibleRef.current = false;
        if (recordClose) {
          lastClosedAtRef.current = Date.now();
        }
        setTip(null);
      }
    },
    [clearTimer, disconnectObserver, restoreTitle]
  );

  /** 点击后立即隐藏浮层，但继续抑制当前元素的原生 title 直至指针离开，避免原地晃动弹出系统框 */
  const suppressUntilLeave = useCallback(() => {
    clearTimer();
    const current = activeTargetRef.current;
    if (!current) return;
    activeModeRef.current = "suppressed";
    syncAriaExpanded(current, false);
    if (isVisibleRef.current) {
      isVisibleRef.current = false;
      setTip(null);
    }
  }, [clearTimer]);

  const commitVisible = useCallback(
    (el: Element) => {
      if (activeTargetRef.current !== el || !el.isConnected) {
        if (activeModeRef.current !== "suppressed") releaseActive(false);
        return;
      }
      const currentText = stashedRef.current.get(el) ?? "";
      if (!currentText.trim()) {
        releaseActive(false);
        return;
      }
      activeModeRef.current = "visible";
      isVisibleRef.current = true;
      syncAriaExpanded(el, true);
      setTip({
        id: nextIdRef.current++,
        text: currentText,
        target: el,
        left: -9999,
        top: -9999,
        placement: "top",
        measured: false
      });
    },
    [releaseActive]
  );

  const engageTarget = useCallback(
    (el: Element, kind: "pointer" | "focus" | "click") => {
      if (activeTargetRef.current === el) return;
      releaseActive(true);

      const rawTitle = el.getAttribute("title");
      if (!rawTitle || rawTitle.trim().length === 0) return;

      stashedRef.current.set(el, rawTitle);
      mutatingSelfRef.current = true;
      try {
        el.removeAttribute("title");
      } finally {
        mutatingSelfRef.current = false;
      }

      activeTargetRef.current = el;
      activeModeRef.current = "pending";
      triggerKindRef.current = kind;

      if (typeof MutationObserver !== "undefined") {
        const observer = new MutationObserver(() => {
          if (mutatingSelfRef.current || activeTargetRef.current !== el) return;
          if (!el.isConnected) {
            releaseActive(false);
            return;
          }
          const updated = el.getAttribute("title");
          if (updated === null) return;
          if (updated.trim().length === 0) {
            stashedRef.current.set(el, "");
            releaseActive(false);
            return;
          }
          stashedRef.current.set(el, updated);
          mutatingSelfRef.current = true;
          try {
            el.removeAttribute("title");
          } finally {
            mutatingSelfRef.current = false;
          }
          setTip((prev) => (prev && prev.target === el ? { ...prev, text: updated } : prev));
        });
        observer.observe(el, { attributes: true, attributeFilter: ["title"] });
        observerRef.current = observer;
      }

      if (kind === "click") {
        commitVisible(el);
        return;
      }

      const now = Date.now();
      const delay = now - lastClosedAtRef.current <= SKIP_DELAY_MS ? WARM_DELAY_MS : OPEN_DELAY_MS;

      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (
          activeTargetRef.current !== el ||
          activeModeRef.current !== "pending" ||
          !el.isConnected
        ) {
          if (activeModeRef.current !== "suppressed") releaseActive(false);
          return;
        }
        commitVisible(el);
      }, delay);
    },
    [commitVisible, releaseActive]
  );

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    const handlePointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const found = findTooltipTarget(e.target, activeTargetRef.current, stashedRef.current);
      if (found) {
        engageTarget(found, "pointer");
      } else if (activeTargetRef.current && triggerKindRef.current === "pointer") {
        releaseActive(true);
      }
    };

    const handlePointerOut = (e: PointerEvent) => {
      const current = activeTargetRef.current;
      if (!current) return;
      if (triggerKindRef.current !== "pointer" && activeModeRef.current !== "suppressed") return;
      if (typeof Node !== "undefined" && e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) {
        return;
      }
      releaseActive(activeModeRef.current !== "suppressed");
    };

    const handlePointerDown = (e: PointerEvent) => {
      const current = activeTargetRef.current;
      if (!current) return;
      const isNonPrimaryButton = typeof e.button === "number" && e.button !== 0;
      const pressedTarget = findTooltipTarget(e.target, current, stashedRef.current);
      if (!isNonPrimaryButton && pressedTarget === current && isClickTriggerTarget(current)) {
        // 取消按住期间尚未到期的 hover/focus 延迟定时器，避免松手触发 click 时意外先弹后关
        if (activeModeRef.current === "pending") {
          clearTimer();
        }
        return;
      }
      if (triggerKindRef.current === "pointer") {
        suppressUntilLeave();
      } else {
        releaseActive(false);
      }
    };

    const handleClick = (e: MouseEvent) => {
      const current = activeTargetRef.current;
      const found = findTooltipTarget(e.target, current, stashedRef.current);
      if (!found || !isClickTriggerTarget(found)) return;

      if (current === found && activeModeRef.current === "visible") {
        const pointerType = (e as PointerEvent).pointerType;
        const keepSuppressed = pointerType
          ? pointerType === "mouse" || pointerType === "pen"
          : e.detail > 0;
        if (keepSuppressed) {
          suppressUntilLeave();
        } else {
          releaseActive(false);
        }
        return;
      }

      if (current === found) {
        clearTimer();
        triggerKindRef.current = "click";
        commitVisible(found);
        return;
      }

      engageTarget(found, "click");
    };

    const handleFocusIn = (e: FocusEvent) => {
      const found = findTooltipTarget(e.target, activeTargetRef.current, stashedRef.current);
      if (found && matchesFocusVisible(found)) {
        engageTarget(found, "focus");
      }
    };

    const handleFocusOut = (e: FocusEvent) => {
      const current = activeTargetRef.current;
      if (!current) return;
      if (triggerKindRef.current !== "focus" && triggerKindRef.current !== "click") return;
      if (typeof Node !== "undefined" && e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) {
        return;
      }
      releaseActive(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!activeTargetRef.current) return;
      if (e.key === "Escape" || e.key === "Tab") {
        releaseActive(false);
      }
    };

    const handleDismiss = () => {
      if (activeTargetRef.current) releaseActive(false);
    };

    const handleVisibility = () => {
      if (document.hidden && activeTargetRef.current) releaseActive(false);
    };

    document.addEventListener("pointerover", handlePointerOver, true);
    document.addEventListener("pointerout", handlePointerOut, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("click", handleClick, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("focusout", handleFocusOut, true);
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("scroll", handleDismiss, true);
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("wheel", handleDismiss, { passive: true });
    window.addEventListener("resize", handleDismiss, { passive: true });
    window.addEventListener("blur", handleDismiss);

    return () => {
      document.removeEventListener("pointerover", handlePointerOver, true);
      document.removeEventListener("pointerout", handlePointerOut, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("click", handleClick, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("focusout", handleFocusOut, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("scroll", handleDismiss, true);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("wheel", handleDismiss);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
      releaseActive(false);
    };
  }, [clearTimer, commitVisible, engageTarget, releaseActive, suppressUntilLeave]);

  useLayoutEffect(() => {
    if (!tip) return;
    const tipEl = tipElRef.current;
    if (!tipEl || !tip.target.isConnected) {
      releaseActive(false);
      return;
    }
    const anchorRect = tip.target.getBoundingClientRect();
    if (anchorRect.width === 0 && anchorRect.height === 0) {
      releaseActive(false);
      return;
    }
    const tipRect = tipEl.getBoundingClientRect();
    const pos = computeTooltipPosition(anchorRect, tipRect, {
      width: window.innerWidth,
      height: window.innerHeight
    });
    setTip((prev) => {
      if (!prev || prev.id !== tip.id) return prev;
      if (
        prev.measured &&
        prev.left === pos.left &&
        prev.top === pos.top &&
        prev.placement === pos.placement
      ) {
        return prev;
      }
      return { ...prev, ...pos, measured: true };
    });
  }, [tip, releaseActive]);

  if (!tip || typeof document === "undefined" || !document.body) return null;

  const parsed = parseTooltipContent(tip.text);
  const inlineStyle = {
    left: `${tip.left}px`,
    top: `${tip.top}px`,
    visibility: tip.measured ? "visible" : "hidden",
    boxShadow: "var(--specular-top), var(--shadow-mini-pane)",
    "--eq-tip-shift": tip.placement === "top" ? "3px" : "-3px"
  } as React.CSSProperties;

  return createPortal(
    <div
      key={tip.id}
      ref={tipElRef}
      role="tooltip"
      data-testid="equaxis-global-tooltip"
      data-placement={tip.placement}
      style={inlineStyle}
      className={`pointer-events-none fixed z-[99999] max-w-[320px] select-none rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] font-normal leading-[1.45] text-[var(--text-primary)] tabular-nums backdrop-blur-md ${
        tip.measured ? "eq-tooltip-enter" : ""
      }`}
    >
      {parsed.kind === "chips" ? (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {parsed.items.map((item, idx) => (
            <React.Fragment key={`${idx}-${item}`}>
              {idx > 0 && (
                <span aria-hidden="true" className="text-[var(--text-muted)] opacity-60">
                  ·
                </span>
              )}
              <span className="whitespace-nowrap">{item}</span>
            </React.Fragment>
          ))}
        </div>
      ) : (
        <div className="whitespace-pre-wrap break-words">
          {parsed.lines.map((line, idx) => (
            <React.Fragment key={idx}>
              {idx > 0 && <br />}
              {line}
            </React.Fragment>
          ))}
        </div>
      )}
    </div>,
    document.body
  );
};
