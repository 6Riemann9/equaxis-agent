import { useEffect, useRef } from "react";
import type React from "react";
import { isImeComposingKeyEvent, type ImeKeyEventLike } from "./useImeSafeEnter";

/** 标准可聚焦元素 CSS 选择器 */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "object",
  "embed",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])"
].join(", ");

export interface FocusableElementLike {
  disabled?: boolean;
  hidden?: boolean;
  tabIndex?: number;
  isConnected?: boolean;
  focus?(options?: FocusOptions): void;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  closest?(selector: string): unknown;
  contains?(other: unknown): boolean;
  ownerDocument?: Document | null;
}

export interface FocusableContainerLike<T extends FocusableElementLike = FocusableElementLike> {
  querySelectorAll?(selector: string): ArrayLike<T> | Iterable<T>;
  querySelector?(selector: string): T | null;
  contains?(other: unknown): boolean;
  hasAttribute?(name: string): boolean;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  focus?(options?: FocusOptions): void;
  tabIndex?: number;
}

export interface FocusTrapKeyEventLike extends ImeKeyEventLike {
  defaultPrevented?: boolean;
  target?: unknown;
}

export interface UseFocusTrapOptions<T extends HTMLElement = HTMLElement> {
  /** 是否激活焦点陷阱（默认 true） */
  active?: boolean;
  /** 按下 Escape 时的回调（例如关闭弹窗） */
  onEscape?: () => void;
  /** 打开时优先聚焦的目标元素；未指定时优先匹配 `[autofocus]` 或首个可聚焦元素 */
  initialFocusRef?: React.RefObject<T | null>;
  /** 退出/失活时是否自动归还焦点给打开前的触发元素（默认 true） */
  restoreFocus?: boolean;
  /** 当焦点意外落在容器外时是否仍由本陷阱接管 Tab/Esc（模态弹窗默认 true，嵌入式抽屉可设为 false） */
  containFocusOutside?: boolean;
  /** 自定义忽略键盘事件的守卫函数（例如快捷键录制态） */
  shouldIgnoreKeyDown?: (event: KeyboardEvent) => boolean;
}

/** 维护嵌套弹窗焦点陷阱栈，确保多层弹窗/抽屉叠加时仅栈顶陷阱响应 Tab/Esc */
const activeTrapStack: symbol[] = [];

function registerTrapToken(token: symbol): void {
  const existingIdx = activeTrapStack.indexOf(token);
  if (existingIdx >= 0) {
    activeTrapStack.splice(existingIdx, 1);
  }
  activeTrapStack.push(token);
}

function unregisterTrapToken(token: symbol): void {
  const existingIdx = activeTrapStack.indexOf(token);
  if (existingIdx >= 0) {
    activeTrapStack.splice(existingIdx, 1);
  }
}

function isTopmostTrapToken(token: symbol): boolean {
  return activeTrapStack.length === 0 || activeTrapStack[activeTrapStack.length - 1] === token;
}

interface OverlayElementLike extends FocusableElementLike {
  inert?: boolean;
  matches?: (selector: string) => boolean;
  style?: {
    display?: string;
    visibility?: string;
    opacity?: string;
  };
  getBoundingClientRect?: () => { width: number; height: number };
}

export interface OverlayDocumentLike {
  querySelectorAll?: (selectors: string) => Iterable<unknown> | ArrayLike<unknown>;
}

function isHiddenOrInertElement(el: OverlayElementLike, includeClosedState: boolean): boolean {
  if (el.hidden === true || el.inert === true) return true;
  if (el.hasAttribute?.("hidden") && el.getAttribute?.("hidden") !== "false") return true;
  if (el.hasAttribute?.("inert") && el.getAttribute?.("inert") !== "false") return true;
  if (el.getAttribute?.("aria-hidden") === "true") return true;
  if (includeClosedState && el.getAttribute?.("data-state") === "closed") return true;
  const closestSelector = includeClosedState
    ? "[hidden], [inert], [aria-hidden='true'], [data-state='closed']"
    : "[hidden], [inert], [aria-hidden='true']";
  return Boolean(el.closest?.(closestSelector));
}

function getElementComputedStyle(el: FocusableElementLike): CSSStyleDeclaration | null {
  const win =
    el.ownerDocument?.defaultView ??
    (typeof window !== "undefined" ? window : undefined);
  if (
    win &&
    typeof win.getComputedStyle === "function" &&
    typeof Element !== "undefined" &&
    el instanceof Element
  ) {
    return win.getComputedStyle(el);
  }
  return null;
}

/**
 * 判断单个阻塞浮层元素是否真实可见且可交互（过滤 `inert`/`aria-hidden`/`hidden`/`data-state="closed"`、不可见或零尺寸元素）。
 */
export function isBlockingOverlayVisible(element: unknown): boolean {
  if (!element || typeof element !== "object") return false;
  const el = element as OverlayElementLike;
  if (isHiddenOrInertElement(el, true)) return false;

  const inlineStyle = el.style;
  if (inlineStyle && typeof inlineStyle === "object") {
    if (
      inlineStyle.display === "none" ||
      inlineStyle.visibility === "hidden" ||
      inlineStyle.visibility === "collapse" ||
      inlineStyle.opacity === "0"
    ) {
      return false;
    }
  }

  const style = getElementComputedStyle(el);
  if (style) {
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
    // 允许 .eq-modal-enter 首帧从 opacity: 0 渐显，仅拦截静态/不可交互的零透明面板
    if (
      style.opacity === "0" &&
      (style.pointerEvents === "none" || !style.animationName || style.animationName === "none")
    ) {
      return false;
    }
  }

  if (style?.display !== "contents" && typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    if (rect && (rect.width <= 0 || rect.height <= 0)) {
      return false;
    }
  }

  return true;
}

/**
 * 判断文档中是否存在当前真正可见的阻塞浮层，避免常驻隐藏 DOM（如收起的 `WorkspaceRightMenu`）误屏蔽全局快捷键。
 */
export function hasVisibleBlockingOverlay(
  doc: OverlayDocumentLike | null | undefined,
  selectors: string,
  predicate?: (el: OverlayElementLike) => boolean
): boolean {
  if (!doc || typeof doc.querySelectorAll !== "function") return false;
  const matches = Array.from(doc.querySelectorAll(selectors) ?? []);
  return matches.some(
    (el) => isBlockingOverlayVisible(el) && (!predicate || predicate(el as OverlayElementLike))
  );
}

/**
 * 判断单个元素（真实 DOM 或测试轻量模拟对象）是否当前可参与键盘聚焦。
 */
export function isElementFocusable(element: unknown): element is FocusableElementLike {
  if (!element || typeof element !== "object") return false;
  const el = element as FocusableElementLike;
  if (el.disabled === true || isHiddenOrInertElement(el, false)) return false;
  if (el.hasAttribute?.("disabled")) return false;
  if (el.getAttribute?.("tabindex") === "-1") return false;
  if (typeof el.tabIndex === "number" && el.tabIndex < 0) return false;

  const style = getElementComputedStyle(el);
  if (
    style &&
    (style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse")
  ) {
    return false;
  }

  return true;
}

/**
 * 收集容器内按 DOM 顺序排列的所有可聚焦元素；在 SSR 或空容器场景下安全返回空数组。
 */
export function getFocusableElements<T extends FocusableElementLike = HTMLElement>(
  container: FocusableContainerLike<T> | null | undefined
): T[] {
  if (!container || typeof container.querySelectorAll !== "function") {
    return [];
  }
  const raw = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR));
  return raw.filter((item): item is T => isElementFocusable(item));
}

/**
 * 计算循环焦点下标：支持正向 Tab 尾→首回绕与反向 Shift+Tab 首→尾回绕。
 */
export function computeNextFocusIndex(
  total: number,
  currentIndex: number,
  shiftKey: boolean
): number {
  if (!Number.isFinite(total) || total <= 0) return -1;
  if (shiftKey) {
    if (currentIndex <= 0 || currentIndex >= total) {
      return total - 1;
    }
    return currentIndex - 1;
  }
  if (currentIndex < 0 || currentIndex >= total - 1) {
    return 0;
  }
  return currentIndex + 1;
}

/**
 * 根据当前焦点元素与 Tab 方向解析下一个应聚焦的目标元素。
 */
export function resolveTabNavigationTarget<T extends FocusableElementLike = HTMLElement>(
  focusables: readonly T[],
  activeElement: unknown,
  shiftKey: boolean
): T | null {
  if (focusables.length === 0) return null;
  const currentIndex = focusables.indexOf(activeElement as T);
  const nextIndex = computeNextFocusIndex(focusables.length, currentIndex, shiftKey);
  return nextIndex >= 0 ? focusables[nextIndex] : null;
}

/**
 * 集中处理焦点陷阱内的 `Tab` / `Shift+Tab` / `Escape` 键盘事件，便于纯逻辑单元测试。
 * 返回值表示本次事件是否已被焦点陷阱消费。
 */
export function handleFocusTrapKeyDown<T extends FocusableElementLike = HTMLElement>(options: {
  event: FocusTrapKeyEventLike;
  container: FocusableContainerLike<T> | null | undefined;
  activeElement: unknown;
  onEscape?: () => void;
  containFocusOutside?: boolean;
}): boolean {
  const {
    event,
    container,
    activeElement,
    onEscape,
    containFocusOutside = true
  } = options;

  if (!container || event.defaultPrevented) return false;
  if (isImeComposingKeyEvent(event)) return false;

  const targetEl = event.target as FocusableElementLike | null | undefined;
  if (
    targetEl?.closest?.('[data-shortcut-recorder="true"]') ||
    targetEl?.closest?.('[data-equaxis-select-portal="true"]')
  ) {
    return false;
  }

  const focusInside =
    activeElement === container || Boolean(container.contains?.(activeElement));
  if (!containFocusOutside && !focusInside) {
    return false;
  }

  if (event.key === "Escape") {
    const doc =
      targetEl?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const matchesOverlayAttr = (
      el: OverlayElementLike,
      selector: string,
      attrName: string,
      attrVal: string
    ): boolean => {
      if (typeof el.matches === "function") return el.matches(selector);
      return el.getAttribute?.(attrName) === attrVal;
    };
    // 仅检测全文档 Portal 下拉（EquaxisSelect）及当前弹窗内部的 listbox，避免背景输入框 / 或 @ 补全菜单引起 Esc 死锁
    const portalBlocking = Boolean(
      doc &&
        hasVisibleBlockingOverlay(doc, '[data-equaxis-select-portal="true"]', (el) =>
          matchesOverlayAttr(el, '[data-equaxis-select-portal="true"]', "data-equaxis-select-portal", "true")
        )
    );
    const localListboxBlocking = hasVisibleBlockingOverlay(
      container as unknown as OverlayDocumentLike,
      '[role="listbox"]',
      (el) => matchesOverlayAttr(el, '[role="listbox"]', "role", "listbox")
    );
    if (portalBlocking || localListboxBlocking) {
      return false;
    }
    if (!onEscape) return false;
    event.preventDefault?.();
    event.stopPropagation?.();
    onEscape();
    return true;
  }

  if (event.key !== "Tab") {
    return false;
  }

  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault?.();
    container.focus?.({ preventScroll: true });
    return true;
  }

  const nextTarget = resolveTabNavigationTarget(
    focusables,
    focusInside ? activeElement : null,
    Boolean(event.shiftKey)
  );
  if (nextTarget && typeof nextTarget.focus === "function") {
    event.preventDefault?.();
    // Let keyboard navigation reveal off-screen controls in long dialogs.
    nextTarget.focus();
    return true;
  }

  return false;
}

/**
 * 通用焦点陷阱 Hook：
 * 1. 打开时记录打开前 `document.activeElement` 并将焦点移入容器；
 * 2. 激活期间锁定 `Tab` / `Shift+Tab` 在容器首尾可聚焦元素间循环；
 * 3. 支持 `Escape` 关闭回调（自动跳过 IME 输入法组合态）；
 * 4. 关闭或卸载时自动把焦点归还至打开前的触发元素，非 DOM/SSR 环境安全降级。
 */
export function useFocusTrap<T extends HTMLElement = HTMLElement>(
  containerRef: React.RefObject<T | null>,
  options: UseFocusTrapOptions<HTMLElement> = {}
): void {
  const {
    active = true,
    onEscape,
    initialFocusRef,
    restoreFocus = true,
    containFocusOutside = true,
    shouldIgnoreKeyDown
  } = options;

  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  const shouldIgnoreRef = useRef(shouldIgnoreKeyDown);
  shouldIgnoreRef.current = shouldIgnoreKeyDown;

  const initialFocusRefHolder = useRef(initialFocusRef);
  initialFocusRefHolder.current = initialFocusRef;

  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  const containOutsideRef = useRef(containFocusOutside);
  containOutsideRef.current = containFocusOutside;

  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    const container = containerRef.current;
    if (!container) return;

    const trapToken = Symbol("focus-trap");
    registerTrapToken(trapToken);

    const previousActive =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    let addedTempTabIndex = false;
    const ensureInitialFocus = () => {
      const explicitTarget = initialFocusRefHolder.current?.current ?? null;
      if (explicitTarget && isElementFocusable(explicitTarget)) {
        if (document.activeElement !== explicitTarget) {
          explicitTarget.focus({ preventScroll: true });
        }
        return;
      }

      // 若子元素已通过 React autoFocus 取得焦点且位于容器内，则保留其焦点
      if (document.activeElement && container.contains(document.activeElement)) {
        return;
      }

      const autofocusEl = container.querySelector<HTMLElement>("[autofocus]");
      if (autofocusEl && isElementFocusable(autofocusEl)) {
        autofocusEl.focus({ preventScroll: true });
        return;
      }

      const focusables = getFocusableElements<HTMLElement>(container);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
        return;
      }

      if (!container.hasAttribute("tabindex")) {
        container.setAttribute("tabindex", "-1");
        addedTempTabIndex = true;
      }
      container.focus({ preventScroll: true });
    };

    ensureInitialFocus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostTrapToken(trapToken)) return;
      if (shouldIgnoreRef.current?.(event)) return;

      handleFocusTrapKeyDown({
        event,
        container,
        activeElement: document.activeElement,
        onEscape: onEscapeRef.current,
        containFocusOutside: containOutsideRef.current
      });
    };

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      unregisterTrapToken(trapToken);

      if (addedTempTabIndex && container.getAttribute("tabindex") === "-1") {
        container.removeAttribute("tabindex");
      }

      if (restoreFocusRef.current && previousActive && previousActive.isConnected) {
        const currentActive = document.activeElement;
        const shouldRestore =
          !currentActive ||
          currentActive === document.body ||
          currentActive === document.documentElement ||
          container.contains(currentActive);
        if (shouldRestore) {
          try {
            previousActive.focus({ preventScroll: true });
          } catch {
            // catch-ok: 触发元素若在异步状态变更后不可聚焦则安全忽略
          }
        }
      }
    };
  }, [active, containerRef]);
}
