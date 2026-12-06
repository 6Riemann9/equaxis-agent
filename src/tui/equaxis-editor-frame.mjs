/**
 * Equaxis 圆角边框编辑器纯拼装模块。
 * 在完全保留 Pi 原生 CURSOR_MARKER（输入法光标锚点）与 renderFakeCursor 序列的前提下，
 * 为编辑器内容行与自动补全下拉菜单添加精致圆角边框、上下状态元数据与空态占位符。
 */
import { truncateAnsiWidth, visibleTuiWidth } from "./equaxis-tui-view.mjs";

export const EQUAXIS_EDITOR_TOP_SENTINEL = "\u0000__EQX_ED_TOP__";
export const EQUAXIS_EDITOR_BOT_SENTINEL = "\u0000__EQX_ED_BOT__";

// Pi TUI 硬件光标 APC 标记与反白空白光标序列，必须原样保留。
const HARDWARE_CURSOR_RE = /\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SGR_OR_SPACE_RE = /\x1b\[[0-9;]*m|\s/g;

function buildBorderLine({
  leftGlyph,
  rightGlyph,
  leftText,
  rightText,
  width,
  borderColor,
  ellipsis = "…"
}) {
  const safeWidth = Math.max(4, Math.floor(width));
  const fixedEdgeW = visibleTuiWidth(leftGlyph) + visibleTuiWidth(rightGlyph);
  const avail = Math.max(0, safeWidth - fixedEdgeW);
  if (avail === 0) {
    return truncateAnsiWidth(`${borderColor(leftGlyph)}${borderColor(rightGlyph)}`, safeWidth);
  }

  let lSeg = leftText ? ` ${leftText} ` : "";
  let rSeg = rightText ? ` ${rightText} ` : "";

  if (visibleTuiWidth(lSeg) + visibleTuiWidth(rSeg) + 1 > avail) {
    if (lSeg && rSeg) {
      const rBudget = Math.max(4, Math.floor(avail * 0.45));
      if (visibleTuiWidth(rSeg) > rBudget) {
        rSeg = `${truncateAnsiWidth(rSeg.trim(), Math.max(1, rBudget - 2), ellipsis)} `;
        rSeg = ` ${rSeg.trim()} `;
      }
      const lBudget = Math.max(4, avail - visibleTuiWidth(rSeg) - 1);
      if (visibleTuiWidth(lSeg) > lBudget) {
        lSeg = ` ${truncateAnsiWidth(lSeg.trim(), Math.max(1, lBudget - 2), ellipsis)} `;
      }
    } else if (lSeg) {
      lSeg = ` ${truncateAnsiWidth(lSeg.trim(), Math.max(1, avail - 2), ellipsis)} `;
    } else if (rSeg) {
      rSeg = ` ${truncateAnsiWidth(rSeg.trim(), Math.max(1, avail - 2), ellipsis)} `;
    }
  }

  const used = visibleTuiWidth(lSeg) + visibleTuiWidth(rSeg);
  if (used > avail) {
    // 极限窄宽保护：放弃右段优先保留左段与边角。
    rSeg = "";
    lSeg = visibleTuiWidth(lSeg) > avail ? truncateAnsiWidth(lSeg, avail, ellipsis) : lSeg;
  }

  const fillCount = Math.max(0, avail - visibleTuiWidth(lSeg) - visibleTuiWidth(rSeg));
  return `${borderColor(leftGlyph)}${lSeg}${borderColor("─".repeat(fillCount))}${rSeg}${borderColor(rightGlyph)}`;
}

function isEditorContentBlank(contentLines) {
  if (contentLines.length !== 1) return false;
  const stripped = contentLines[0]
    .replace(HARDWARE_CURSOR_RE, "")
    .replace(SGR_OR_SPACE_RE, "");
  return stripped.length === 0;
}

function injectPlaceholderAfterCursor(rawLine, innerWidth, placeholder, dimColor) {
  const hint = truncateAnsiWidth(placeholder, Math.max(0, innerWidth - 3));
  if (!hint) return rawLine;
  const lineW = visibleTuiWidth(rawLine);
  if (lineW + 1 + visibleTuiWidth(hint) > innerWidth) return rawLine;
  // 若尾部为反白假光标 \x1b[7m \x1b[27m，在其后追加提示；否则直接截断空白后附加。
  const fakeCursorEnd = "\x1b[7m \x1b[27m";
  const markerIdx = rawLine.indexOf(fakeCursorEnd);
  if (markerIdx !== -1) {
    const endPos = markerIdx + fakeCursorEnd.length;
    return `${rawLine.slice(0, endPos)} ${dimColor(hint)}`;
  }
  const trimmedRight = rawLine.replace(/[ ]+$/, "");
  const sep = trimmedRight.length > 0 ? " " : "";
  return `${trimmedRight}${sep}${dimColor(hint)}`;
}

/**
 * 将 `CustomEditor.render(innerWidth)` 的行数组拼装成圆角输入框帧。
 * @param {{
 *   width: number,
 *   rawLines: string[],
 *   topIndex?: number,
 *   bottomIndex?: number,
 *   hiddenUp?: number,
 *   hiddenDown?: number,
 *   topLeft?: string,
 *   topRight?: string,
 *   bottomLeft?: string,
 *   bottomRight?: string,
 *   borderColor?: (s: string) => string,
 *   dimColor?: (s: string) => string,
 *   placeholder?: string,
 *   isFocused?: boolean
 * }} options
 * @returns {string[]}
 */
export function renderRoundedEditorFrame({
  width,
  rawLines,
  topIndex = -1,
  bottomIndex = -1,
  hiddenUp = 0,
  hiddenDown = 0,
  topLeft = "",
  topRight = "",
  bottomLeft = "",
  bottomRight = "",
  borderColor = (s) => s,
  dimColor = (s) => s,
  placeholder = "",
  isFocused = true
} = {}) {
  const safeWidth = Math.max(4, Math.floor(width || 80));
  const lines = Array.isArray(rawLines) ? rawLines : [];
  if (safeWidth < 12 || topIndex < 0 || bottomIndex <= topIndex || bottomIndex >= lines.length) {
    return lines.map((line) => truncateAnsiWidth(line, safeWidth));
  }

  const innerWidth = Math.max(1, safeWidth - 4);
  const effectiveTopRight = [
    topRight,
    hiddenUp > 0 ? dimColor(`↑ ${hiddenUp}`) : ""
  ]
    .filter(Boolean)
    .join(dimColor(" · "));
  const effectiveBottomRight = [
    bottomRight,
    hiddenDown > 0 ? dimColor(`↓ ${hiddenDown}`) : ""
  ]
    .filter(Boolean)
    .join(dimColor(" · "));

  const out = [];
  out.push(
    buildBorderLine({
      leftGlyph: "╭─",
      rightGlyph: "─╮",
      leftText: topLeft,
      rightText: effectiveTopRight,
      width: safeWidth,
      borderColor
    })
  );

  const contentLines = lines.slice(topIndex + 1, bottomIndex);
  const showPlaceholder = Boolean(placeholder && isFocused && isEditorContentBlank(contentLines));
  const bar = borderColor("│");

  for (let i = 0; i < contentLines.length; i += 1) {
    let body = contentLines[i];
    if (i === 0 && showPlaceholder) {
      body = injectPlaceholderAfterCursor(body, innerWidth, placeholder, dimColor);
    }
    const fitted = visibleTuiWidth(body) > innerWidth ? truncateAnsiWidth(body, innerWidth, "") : body;
    const pad = " ".repeat(Math.max(0, innerWidth - visibleTuiWidth(fitted)));
    out.push(`${bar} ${fitted}${pad} ${bar}`);
  }

  out.push(
    buildBorderLine({
      leftGlyph: "╰─",
      rightGlyph: "─╯",
      leftText: bottomLeft,
      rightText: effectiveBottomRight,
      width: safeWidth,
      borderColor
    })
  );

  const autocompleteLines = lines.slice(bottomIndex + 1);
  if (autocompleteLines.length > 0 && safeWidth >= 14) {
    const acInner = Math.max(1, safeWidth - 6);
    const acLeft = borderColor("  │ ");
    const acRight = borderColor(" │");
    for (const acLine of autocompleteLines) {
      const fitted = truncateAnsiWidth(acLine, acInner, "…");
      const pad = " ".repeat(Math.max(0, acInner - visibleTuiWidth(fitted)));
      out.push(`${acLeft}${fitted}${pad}${acRight}`);
    }
    out.push(borderColor(`  ╰${"─".repeat(Math.max(1, safeWidth - 4))}╯`));
  }

  return out;
}
