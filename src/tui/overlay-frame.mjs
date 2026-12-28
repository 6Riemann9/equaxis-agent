/**
 * Equaxis CLI 桌面级浮层共享视觉原语：
 * - 统一圆角发丝边框、满宽空格防透底填充、左锚线（▎）选中态与胶囊徽章
 * - 对齐桌面端 01 暮墨温玉 / 02 汝窑瓷青 / 03 宣纸墨石 克制低噪审美
 * - 严格基于 defaultThemeAdapter 映射 Pi 1.8.0 合法 ThemeColor，彻底规避非法 token 崩溃
 */
import { defaultThemeAdapter, truncateAnsiWidth, visibleTuiWidth } from "./equaxis-tui-view.mjs";

const SOURCE_META = Object.freeze({
  project: { label: "项目", tone: "accent" },
  global: { label: "全局", tone: "mdLink" },
  bundled: { label: "内置", tone: "muted" },
  settings: { label: "设置", tone: "warning" },
  default: { label: "默认", tone: "dim" }
});

/**
 * 将带 ANSI 序列的文本严格对齐到指定可见列宽（超出裁切，不足补空格以隔离背景防透底）。
 * @param {string} text
 * @param {number} targetWidth
 * @returns {string}
 */
export function fitOverlayWidth(text, targetWidth) {
  const safeWidth = Math.max(1, Math.floor(targetWidth));
  const clipped = truncateAnsiWidth(text, safeWidth);
  const gap = Math.max(0, safeWidth - visibleTuiWidth(clipped));
  return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

function alignEdgeText(left, right, width) {
  const safeWidth = Math.max(4, Math.floor(width));
  if (!right) return fitOverlayWidth(left, safeWidth);
  const lw = visibleTuiWidth(left);
  const rw = visibleTuiWidth(right);
  if (lw + 1 + rw <= safeWidth) {
    return `${left}${" ".repeat(safeWidth - lw - rw)}${right}`;
  }
  const rightBudget = Math.min(rw, Math.max(4, Math.floor(safeWidth * 0.42)));
  const fittedRight = truncateAnsiWidth(right, rightBudget);
  const leftBudget = Math.max(2, safeWidth - visibleTuiWidth(fittedRight) - 1);
  const fittedLeft = truncateAnsiWidth(left, leftBudget);
  return fitOverlayWidth(`${fittedLeft} ${fittedRight}`, safeWidth);
}

/**
 * 渲染桌面级圆角发丝浮层外框（含满宽空格铺底防止底层对话文字透出）。
 * @param {{ width?: number, title?: string, subtitle?: string, badge?: string, bodyLines?: string[], footerHint?: string, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderOverlayBox({
  width = 80,
  title = "",
  subtitle = "",
  badge = "",
  bodyLines = [],
  footerHint = "",
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const border = (s) => t.fg("borderMuted", s);

  const titleHead = `${border("╭─")} ${t.fg("accent", "◈")} ${t.bold(title)}${subtitle ? ` ${t.fg("muted", subtitle)}` : ""} `;
  let titleTail = badge ? ` ${badge} ${border("─╮")}` : border("─╮");
  if (badge && visibleTuiWidth(titleTail) > Math.floor(safeWidth * 0.5)) {
    titleTail = border("─╮");
  }
  const headW = visibleTuiWidth(titleHead);
  const tailW = visibleTuiWidth(titleTail);

  let topLine;
  if (headW + tailW + 1 <= safeWidth) {
    topLine = `${titleHead}${border("─".repeat(safeWidth - headW - tailW))}${titleTail}`;
  } else {
    const cleanHead = truncateAnsiWidth(titleHead, Math.max(4, safeWidth - tailW - 1));
    const fill = Math.max(0, safeWidth - visibleTuiWidth(cleanHead) - tailW);
    topLine = `${cleanHead}${border("─".repeat(fill))}${titleTail}`;
  }

  const out = [fitOverlayWidth(topLine, safeWidth)];
  const vSep = border("│");
  for (const rawLine of bodyLines) {
    out.push(`${vSep} ${fitOverlayWidth(String(rawLine ?? ""), innerWidth)} ${vSep}`);
  }

  if (footerHint) {
    out.push(border(`├${"─".repeat(safeWidth - 2)}┤`));
    out.push(`${vSep} ${fitOverlayWidth(t.fg("dim", footerHint), innerWidth)} ${vSep}`);
  }
  out.push(border(`╰${"─".repeat(safeWidth - 2)}╯`));
  return out;
}

/**
 * 渲染宽屏左右双栏布局（>=72 列并排带极细竖分割线；窄屏自动退化为单栏上下堆叠）。
 * @param {{ width?: number, leftWidth?: number, leftLines?: string[], rightLines?: string[], theme?: any }} [options]
 * @returns {string[]}
 */
export function renderTwoPaneLayout({
  width = 76,
  leftWidth = 22,
  leftLines = [],
  rightLines = [],
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(8, Math.floor(width));

  if (safeWidth < 72 || safeWidth < leftWidth + 32) {
    const out = [];
    for (const line of leftLines) {
      out.push(fitOverlayWidth(String(line ?? ""), safeWidth));
    }
    if (leftLines.length > 0 && rightLines.length > 0) {
      out.push(t.fg("borderMuted", "─".repeat(safeWidth)));
    }
    for (const line of rightLines) {
      out.push(fitOverlayWidth(String(line ?? ""), safeWidth));
    }
    return out;
  }

  const safeLeft = Math.max(16, Math.min(Math.floor(leftWidth), safeWidth - 34));
  const safeRight = safeWidth - safeLeft - 3;
  const sep = t.fg("borderMuted", "│");
  const rows = Math.max(leftLines.length, rightLines.length, 1);
  const out = [];

  for (let i = 0; i < rows; i += 1) {
    const lCell = fitOverlayWidth(String(leftLines[i] ?? ""), safeLeft);
    const rCell = fitOverlayWidth(String(rightLines[i] ?? ""), safeRight);
    out.push(`${lCell} ${sep} ${rCell}`);
  }
  return out;
}

/**
 * 渲染桌面同源左侧 `▎` 主题色锚条选中行（未选中平滑留白，选中附柔光底色）。
 * @param {{ text?: string, rightText?: string, selected?: boolean, width?: number, theme?: any }} [options]
 * @returns {string}
 */
export function renderActiveAnchorRow({
  text = "",
  rightText = "",
  selected = false,
  width = 50,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(8, Math.floor(width));
  const marker = selected ? t.fg("accent", "▎ ") : "  ";
  const contentWidth = Math.max(4, safeWidth - 2);
  const line = `${marker}${alignEdgeText(text, rightText, contentWidth)}`;
  const fitted = fitOverlayWidth(line, safeWidth);
  return selected ? t.bg("selectedBg", fitted) : fitted;
}

/**
 * 渲染可视化布尔开关胶囊：`[● 开启]` / `[○ 关闭]`。
 * @param {boolean} enabled
 * @param {any} [theme]
 * @returns {string}
 */
export function renderTogglePill(enabled, theme) {
  const t = defaultThemeAdapter(theme);
  return enabled ? t.fg("success", "[● 开启]") : t.fg("dim", "[○ 关闭]");
}

/**
 * 渲染配置作用域来源微徽章：`[项目]` / `[全局]` / `[内置]` / `[Pi]` / `[默认]`。
 * @param {string} source
 * @param {any} [theme]
 * @returns {string}
 */
export function renderSourceBadge(source, theme) {
  const t = defaultThemeAdapter(theme);
  const meta = SOURCE_META[String(source ?? "default")] ?? SOURCE_META.default;
  return t.fg(meta.tone, `[${meta.label}]`);
}

/**
 * 渲染紧凑中文分段标签条（支持选中高亮与命中数量角标）。
 * @param {{ tabs?: Array<{ id: string, label: string, count?: number }>, activeId?: string, width?: number, theme?: any }} [options]
 * @returns {string}
 */
export function renderTabStrip({ tabs = [], activeId = "", width = 76, theme } = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(8, Math.floor(width));
  const parts = tabs.map((tab) => {
    const isActive = tab.id === activeId;
    const countSuffix = typeof tab.count === "number" ? `(${tab.count})` : "";
    const raw = `${tab.label}${countSuffix}`;
    return isActive ? t.fg("accent", t.bold(`▸ ${raw}`)) : t.fg("muted", `  ${raw}`);
  });
  return fitOverlayWidth(parts.join(t.fg("borderMuted", " · ")), safeWidth);
}

/**
 * 渲染低饱和度量/状态徽章。
 * @param {string} label
 * @param {string | number} value
 * @param {string} [tone]
 * @param {any} [theme]
 * @returns {string}
 */
export function renderMetricBadge(label, value, tone = "muted", theme) {
  const t = defaultThemeAdapter(theme);
  const labelPart = label ? `${t.fg("dim", `${label}:`)} ` : "";
  return `${labelPart}${t.fg(tone, String(value ?? ""))}`;
}

/**
 * 渲染简洁中文空态提示与操作引导行。
 * @param {string} message
 * @param {string} [hint]
 * @param {number} [width]
 * @param {any} [theme]
 * @returns {string[]}
 */
export function renderEmptyState(message, hint = "", width = 50, theme) {
  const t = defaultThemeAdapter(theme);
  const out = [fitOverlayWidth(`  ${t.fg("muted", message)}`, width)];
  if (hint) {
    out.push(fitOverlayWidth(`  ${t.fg("dim", hint)}`, width));
  }
  return out;
}
