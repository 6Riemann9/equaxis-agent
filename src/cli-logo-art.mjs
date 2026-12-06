/**
 * Equaxis CLI / TUI 公共终端 Logo 艺术字与实心象限图标渲染模块：
 * - 官方双拱翡翠核图标 17×8（旗舰版，方案 3）与 14×6（均衡版，方案 2）
 * - 2 号 3D 立体阴影大字（53×6）与斜切纯 ASCII 字标（47×5）
 * - 支持 TUI Theme 语义令牌、Truecolor 四段渐变、ANSI-256 与无色文本自动适配
 * 设计原则：按连续同色段合并转义码以减小输出体积，保持零外部依赖与严格列宽对齐。
 */

export const EQUAXIS_SHADOW_WORDMARK = Object.freeze([
  "███████╗ ██████╗ ██╗   ██╗ █████╗ ██╗  ██╗██╗███████╗",
  "██╔════╝██╔═══██╗██║   ██║██╔══██╗╚██╗██╔╝██║██╔════╝",
  "█████╗  ██║   ██║██║   ██║███████║ ╚███╔╝ ██║███████╗",
  "██╔══╝  ██║▄▄ ██║██║   ██║██╔══██║ ██╔██╗ ██║╚════██║",
  "███████╗╚██████╔╝╚██████╔╝██║  ██║██╔╝ ██╗██║███████║",
  "╚══════╝ ╚══▀▀═╝  ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚══════╝"
]);

export const EQUAXIS_QUAD_ICON_14x6 = Object.freeze({
  chars: Object.freeze([
    " ▗▄███▙▄  ▜██▌",
    "▗█▛ ▗▖ ▜█▖ ▜█▌",
    "▐█  ▀▀  ▀▘ ▝▀▘",
    "▐█  ▗▄  ▄▄ ▗▄▖",
    "▐█  ▝█▄ ▀▘▗▟█▘",
    "▝▀    ▀▜███▀▘ "
  ]),
  colors: Object.freeze([
    ".WWWWWWW..GGGG",
    "WWW.DD.WWW.GGG",
    "WW..DD..WW.GGG",
    "WW..SS..GG.SSS",
    "WW..SSS.GGSSSS",
    "WW....SSSSSSS."
  ])
});

export const EQUAXIS_QUAD_ICON_17x8 = Object.freeze({
  chars: Object.freeze([
    "  ▗▄███▙▄▖  ▜███▖",
    " ▟█▛▀  ▀▜█▙  ▜██▌",
    "▐██  ▗▄▖ ▜█▖  ██▌",
    "▐█▌  ▝▀▘ ▝▀▘  ▝▀ ",
    "▐█▌  ▗▄  ▗▄▖  ▗▄▖",
    "▐█▌  ▐█▌ ▝▀▘  ██▌",
    "▐█▌   ▜█▄▄ ▗▄██▛ ",
    "▝▀▘    ▝▀▜███▀▘  "
  ]),
  colors: Object.freeze([
    "..WWWWWWWW..GGGGG",
    ".WWWW..WWWW..GGGG",
    "WWW..DDD.WWW..GGG",
    "WWW..DDD.WWW..GG.",
    "WWW..SS..GGG..SSS",
    "WWW..SSS.GGG..SSS",
    "WWW...SSSS.SSSSS.",
    "WWW....SSSSSSSS.."
  ])
});

export const EQUAXIS_ASCII_SLANT_WORDMARK = Object.freeze([
  "    ______ ____   __  __ ___   _  __ ____ _____",
  "   / ____// __ \\ / / / //   | | |/ //  _// ___/",
  "  / __/  / / / // / / // /| | |   / / /  \\__ \\ ",
  " / /___ / /_/ // /_/ // ___ |/   |_/ /  ___/ / ",
  "/_____/ \\___\\_\\\\____//_/  |_/_/|_/___/ /____/  "
]);

export const EQUAXIS_MARK_COLORS = Object.freeze({
  W: Object.freeze({ rgb: [244, 246, 249], ansi256: 255, themeToken: "text" }),
  S: Object.freeze({ rgb: [148, 163, 184], ansi256: 145, themeToken: "muted" }),
  D: Object.freeze({ rgb: [100, 116, 139], ansi256: 103, themeToken: "dim" }),
  G: Object.freeze({ rgb: [34, 197, 94], ansi256: 77, themeToken: "success" })
});

const SHADOW_CHARS = new Set(["╔", "╗", "╚", "╝", "═", "║", "▀", "▄"]);

function paintAnsiRgb(rgb, text) {
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[0m`;
}

function paintAnsi256(code, text) {
  return `\x1b[38;5;${code}m${text}\x1b[0m`;
}

/**
 * 按连续相同的样式标识合并片段后再着色，减少冗余 ANSI 复位转义符。
 * @param {string[]} chars
 * @param {(ch: string, colIdx: number) => string | null} getKey
 * @param {(key: string, segment: string) => string} paintRun
 * @returns {string}
 */
function renderMergedSegments(chars, getKey, paintRun) {
  let out = "";
  let activeKey = null;
  let buffer = "";

  const flush = () => {
    if (!buffer) return;
    out += activeKey ? paintRun(activeKey, buffer) : buffer;
    buffer = "";
  };

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const nextKey = getKey(ch, i);
    if (nextKey === activeKey) {
      buffer += ch;
    } else {
      flush();
      activeKey = nextKey;
      buffer = ch;
    }
  }
  flush();
  return out;
}

/**
 * 渲染官方双拱翡翠核实心象限图标（支持 17×8 旗舰版与 14×6 均衡版）。
 * @param {{ variant?: "17x8" | "14x6", colorMode?: false | "256" | "truecolor", theme?: any }} [options]
 * @returns {string[]}
 */
export function renderOfficialQuadIconLines({ variant = "17x8", colorMode = false, theme = null } = {}) {
  const spec = variant === "14x6" ? EQUAXIS_QUAD_ICON_14x6 : EQUAXIS_QUAD_ICON_17x8;
  const hasTheme = Boolean(theme && typeof theme.fg === "function");

  if (!hasTheme && !colorMode) {
    return [...spec.chars];
  }

  return spec.chars.map((lineStr, rIdx) => {
    const chars = Array.from(lineStr);
    const colorLine = spec.colors[rIdx] || "";
    return renderMergedSegments(
      chars,
      (ch, colIdx) => {
        if (ch === " ") return null;
        const key = colorLine[colIdx] || ".";
        return key !== "." && EQUAXIS_MARK_COLORS[key] ? key : null;
      },
      (key, segment) => {
        const entry = EQUAXIS_MARK_COLORS[key];
        if (hasTheme) return theme.fg(entry.themeToken, segment);
        if (colorMode === "truecolor") return paintAnsiRgb(entry.rgb, segment);
        return paintAnsi256(entry.ansi256, segment);
      }
    );
  });
}

const SHADOW_SOLID_STOPS = Object.freeze([
  { key: "s0", maxRatio: 0.35, rgb: [244, 246, 249], ansi256: 255 },
  { key: "s1", maxRatio: 0.65, rgb: [206, 232, 226], ansi256: 255 },
  { key: "s2", maxRatio: 0.88, rgb: [164, 219, 203], ansi256: 115 },
  { key: "s3", maxRatio: 1.01, rgb: [125, 207, 182], ansi256: 115 }
]);

const SHADOW_OUTLINE_STYLE = Object.freeze({ rgb: [74, 168, 142], ansi256: 72 });

/**
 * 渲染 2 号 3D 立体阴影字标 `EQUAXIS`（53×6）。
 * @param {{ colorMode?: false | "256" | "truecolor", theme?: any }} [options]
 * @returns {string[]}
 */
export function renderShadowWordmarkLines({ colorMode = false, theme = null } = {}) {
  const hasTheme = Boolean(theme && typeof theme.fg === "function");
  if (!hasTheme && !colorMode) {
    return [...EQUAXIS_SHADOW_WORDMARK];
  }

  return EQUAXIS_SHADOW_WORDMARK.map((lineStr) => {
    const chars = Array.from(lineStr);
    const denom = Math.max(1, chars.length - 1);
    return renderMergedSegments(
      chars,
      (ch, colIdx) => {
        if (ch === " ") return null;
        if (SHADOW_CHARS.has(ch)) return "shadow";
        if (hasTheme) return "solid";
        const ratio = colIdx / denom;
        const stop = SHADOW_SOLID_STOPS.find((item) => ratio < item.maxRatio) ?? SHADOW_SOLID_STOPS[3];
        return stop.key;
      },
      (key, segment) => {
        if (hasTheme) {
          return theme.fg(key === "shadow" ? "accent" : "text", segment);
        }
        if (key === "shadow") {
          return colorMode === "truecolor"
            ? paintAnsiRgb(SHADOW_OUTLINE_STYLE.rgb, segment)
            : paintAnsi256(SHADOW_OUTLINE_STYLE.ansi256, segment);
        }
        const stop = SHADOW_SOLID_STOPS.find((item) => item.key === key) ?? SHADOW_SOLID_STOPS[3];
        return colorMode === "truecolor" ? paintAnsiRgb(stop.rgb, segment) : paintAnsi256(stop.ansi256, segment);
      }
    );
  });
}

/**
 * 渲染纯 ASCII 斜切几何大字（47×5，用于无 Unicode 支持的终端降级）。
 * @param {{ colorMode?: false | "256" | "truecolor" }} [options]
 * @returns {string[]}
 */
export function renderAsciiSlantLines({ colorMode = false } = {}) {
  if (!colorMode) return [...EQUAXIS_ASCII_SLANT_WORDMARK];
  return EQUAXIS_ASCII_SLANT_WORDMARK.map((lineStr) =>
    colorMode === "truecolor" ? paintAnsiRgb([125, 207, 182], lineStr) : paintAnsi256(115, lineStr)
  );
}

/**
 * 将官方图标与 3D 阴影大字组合成 8 行旗舰版（方案 3）或 6 行均衡版（方案 2）。
 * @param {{ variant?: "flagship" | "balanced", iconLines: string[], wordmarkLines: string[], topLine?: string, bottomLine?: string, leftPad?: string, gap?: string }} options
 * @returns {string[]}
 */
export function composeLogoLockupLines({
  variant = "flagship",
  iconLines = [],
  wordmarkLines = [],
  topLine = "",
  bottomLine = "",
  leftPad = " ",
  gap = "   "
} = {}) {
  if (variant === "balanced") {
    const rowCount = Math.max(iconLines.length, wordmarkLines.length);
    const out = [];
    for (let i = 0; i < rowCount; i += 1) {
      const iconPart = iconLines[i] ?? "";
      const wordPart = wordmarkLines[i] ?? "";
      out.push(`${leftPad}${iconPart}${wordPart ? `${gap}${wordPart}` : ""}`);
    }
    return out;
  }

  const rightRows = [topLine, ...wordmarkLines, bottomLine];
  const rowCount = Math.max(iconLines.length, rightRows.length);
  const out = [];
  for (let i = 0; i < rowCount; i += 1) {
    const iconPart = iconLines[i] ?? "";
    const rightPart = rightRows[i] ?? "";
    out.push(`${leftPad}${iconPart}${rightPart ? `${gap}${rightPart}` : ""}`);
  }
  return out;
}
