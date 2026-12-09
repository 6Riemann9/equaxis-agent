import { expect, type Page } from "@playwright/test";

export interface UiInvariantViolation {
  kind: "horizontal_overflow" | "dialog_clipped" | "collapsed_control";
  detail: string;
}

/**
 * 断言核心交互视图在当前视口下满足基础布局与可访问性不变量：
 * 1. 页面根文档不存在非预期横向溢出；
 * 2. 所有可见 dialog/alertdialog 边界完整落在当前视口内且尺寸非零；
 * 3. 可见交互按钮/输入框不发生零宽高坍塌。
 */
export async function assertUiInvariants(page: Page, label = "screen"): Promise<void> {
  const violations = await page.evaluate<UiInvariantViolation[]>(() => {
    const found: UiInvariantViolation[] = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tolerance = 2;

    const docEl = document.documentElement;
    if (docEl && vw > 0 && docEl.scrollWidth > vw + tolerance) {
      found.push({
        kind: "horizontal_overflow",
        detail: `scrollWidth=${docEl.scrollWidth} > innerWidth=${vw}`
      });
    }

    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    for (const el of dialogs) {
      if (!(el instanceof HTMLElement)) continue;
      const style = window.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        el.hasAttribute("hidden") ||
        el.getAttribute("aria-hidden") === "true" ||
        el.getAttribute("data-state") === "closed"
      ) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        found.push({
          kind: "dialog_clipped",
          detail: `dialog has non-positive size (${Math.round(rect.width)}x${Math.round(rect.height)})`
        });
        continue;
      }
      if (
        rect.left < -tolerance ||
        rect.top < -tolerance ||
        rect.right > vw + tolerance ||
        rect.bottom > vh + tolerance
      ) {
        found.push({
          kind: "dialog_clipped",
          detail: `dialog rect (${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.right)},${Math.round(rect.bottom)}) exceeds viewport ${vw}x${vh}`
        });
      }
    }

    const controls = document.querySelectorAll(
      'button[data-testid], input[data-testid], textarea[data-testid], [role="combobox"][data-testid]'
    );
    for (const el of controls) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.offsetParent === null) continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.hasAttribute("hidden")) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        found.push({
          kind: "collapsed_control",
          detail: `${el.dataset.testid ?? el.tagName} collapsed to ${Math.round(rect.width)}x${Math.round(rect.height)}`
        });
      }
    }

    return found;
  });

  expect(
    violations,
    `UI layout invariants violated at [${label}]: ${JSON.stringify(violations)}`
  ).toEqual([]);
}
