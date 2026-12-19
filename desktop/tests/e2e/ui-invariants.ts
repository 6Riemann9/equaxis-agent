import { expect, type Page } from "@playwright/test";

export interface UiInvariantViolation {
  kind:
    | "horizontal_overflow"
    | "dialog_clipped"
    | "collapsed_control"
    | "global_error_banner"
    | "bootstrap_error_banner";
  detail: string;
}

export interface AssertUiInvariantsOptions {
  allowGlobalErrorBanner?: boolean;
  allowBootstrapErrorBanner?: boolean;
}

/**
 * 断言核心交互视图在当前视口下满足基础布局、错误横幅与可访问性不变量：
 * 1. 页面根文档不存在非预期横向溢出；
 * 2. 所有可见 dialog/alertdialog 边界完整落在当前视口内且尺寸非零；
 * 3. 可见交互按钮/输入框不发生零宽高坍塌；
 * 4. 默认不存在可见的全局错误横幅或初始化失败横幅（故意注错用例可通过 options 显式豁免）。
 */
export async function assertUiInvariants(
  page: Page,
  label = "screen",
  options: AssertUiInvariantsOptions = {}
): Promise<void> {
  const evalOptions = {
    allowGlobalErrorBanner: Boolean(options.allowGlobalErrorBanner),
    allowBootstrapErrorBanner: Boolean(options.allowBootstrapErrorBanner)
  };
  const violations = await page.evaluate<UiInvariantViolation[], typeof evalOptions>(
    ({ allowGlobalErrorBanner, allowBootstrapErrorBanner }) => {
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

      const isBannerVisible = (el: HTMLElement): boolean => {
        if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") {
          return false;
        }
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const truncateBannerText = (el: HTMLElement): string => {
        const normalized = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (!normalized) return "(empty)";
        return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
      };
      if (!allowBootstrapErrorBanner) {
        for (const el of document.querySelectorAll('[data-testid="bootstrap-error-banner"]')) {
          if (el instanceof HTMLElement && isBannerVisible(el)) {
            found.push({
              kind: "bootstrap_error_banner",
              detail: truncateBannerText(el)
            });
          }
        }
      }
      if (!allowGlobalErrorBanner) {
        for (const el of document.querySelectorAll('[data-testid="global-error-banner"]')) {
          if (el instanceof HTMLElement && isBannerVisible(el)) {
            found.push({
              kind: "global_error_banner",
              detail: truncateBannerText(el)
            });
          }
        }
      }

      return found;
    },
    evalOptions
  );

  expect(
    violations,
    `UI layout invariants violated at [${label}]: ${JSON.stringify(violations)}`
  ).toEqual([]);
}
