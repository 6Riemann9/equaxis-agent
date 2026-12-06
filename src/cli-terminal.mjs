/**
 * CLI 终端能力检测、Twilight Ink 配色表及自适应宽字符排版工具。
 * 设计目标：
 * - 自动识别 NO_COLOR / FORCE_COLOR / TERM=dumb / Windows legacy conhost 与现代终端（WT_SESSION / VSCode / Truecolor）。
 * - 提供严格的 ANSI 剥离与 CJK 双宽字符测量，确保中英文混排表格与提示框不折行错位。
 */

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

/** Twilight Ink 配色板（Truecolor RGB 与 ANSI-256 双轨同步） */
export const TWILIGHT_PALETTE = Object.freeze({
  accent: Object.freeze({ rgb: [125, 207, 182], ansi256: 115 }),
  brand: Object.freeze({ rgb: [154, 199, 186], ansi256: 109 }),
  success: Object.freeze({ rgb: [110, 231, 183], ansi256: 114 }),
  warning: Object.freeze({ rgb: [230, 184, 125], ansi256: 180 }),
  error: Object.freeze({ rgb: [229, 122, 122], ansi256: 174 }),
  info: Object.freeze({ rgb: [136, 184, 230], ansi256: 110 }),
  text: Object.freeze({ rgb: [236, 233, 226], ansi256: 254 }),
  muted: Object.freeze({ rgb: [139, 149, 168], ansi256: 245 }),
  dim: Object.freeze({ rgb: [94, 103, 122], ansi256: 240 }),
  borderMuted: Object.freeze({ rgb: [58, 65, 84], ansi256: 239 })
});

export const GLYPHS_UNICODE = Object.freeze({
  ok: "✓",
  warn: "!",
  error: "✕",
  info: "›",
  arrow: "→",
  dot: "·",
  rule: "─",
  vbar: "│",
  bullet: "•",
  diamond: "◈",
  diamondHollow: "◇"
});

export const GLYPHS_ASCII = Object.freeze({
  ok: "+",
  warn: "!",
  error: "x",
  info: ">",
  arrow: "->",
  dot: ".",
  rule: "-",
  vbar: "|",
  bullet: "*",
  diamond: "<*>",
  diamondHollow: "<>"
});

function hasTruecolorEnv(env) {
  const forceColor = String(env.FORCE_COLOR ?? "").trim();
  if (forceColor === "3") return true;
  const colorterm = String(env.COLORTERM ?? "").toLowerCase();
  if (colorterm.includes("truecolor") || colorterm.includes("24bit")) return true;
  if (env.WT_SESSION || env.KITTY_WINDOW_ID) return true;
  const termProgram = String(env.TERM_PROGRAM ?? "");
  if (/^(iTerm\.app|WezTerm|vscode|Ghostty|Alacritty|Hyper|WarpTerminal)$/i.test(termProgram)) {
    return true;
  }
  const term = String(env.TERM ?? "").toLowerCase();
  return term.includes("truecolor") || term.includes("direct");
}

function detectUnicodeSupport(env, platform, term) {
  if (term === "dumb" || String(env.EQUAXIS_ASCII ?? "") === "1") {
    return false;
  }
  if (platform !== "win32") {
    return true;
  }
  if (
    env.WT_SESSION ||
    env.ConEmuTask ||
    env.MSYSTEM ||
    env.TERMINUS_PLUGINS ||
    String(env.TERM_PROGRAM ?? "").toLowerCase() === "vscode" ||
    String(env.FORCE_UNICODE ?? "") === "1"
  ) {
    return true;
  }
  return /xterm|kitty|alacritty|wezterm|vt100|cygwin/i.test(term);
}

/**
 * 检测输出流与环境变量对应的颜色、Unicode 与终端列宽能力。
 */
export function detectTerminalCapabilities({
  env = process.env,
  stream = process.stdout,
  platform = process.platform,
  forceColor
} = {}) {
  const safeEnv = env ?? {};
  const term = String(safeEnv.TERM ?? "").trim().toLowerCase();
  const isTTY = Boolean(stream?.isTTY);
  const rawColumns = Number(stream?.columns || safeEnv.COLUMNS || 80);
  const columns = Number.isFinite(rawColumns) && rawColumns >= 40 ? Math.floor(rawColumns) : 80;
  const unicode = detectUnicodeSupport(safeEnv, platform, term);
  const glyphs = unicode ? GLYPHS_UNICODE : GLYPHS_ASCII;

  let color = false;
  if (forceColor === true || forceColor === "truecolor" || forceColor === "256") {
    color = forceColor === "256" ? "256" : "truecolor";
  } else if (forceColor === false) {
    color = false;
  } else {
    const noColor = safeEnv.NO_COLOR !== undefined && String(safeEnv.NO_COLOR) !== "";
    const forceEnv = safeEnv.FORCE_COLOR !== undefined ? String(safeEnv.FORCE_COLOR).trim() : "";
    if (noColor || forceEnv === "0" || term === "dumb") {
      color = false;
    } else if (forceEnv !== "" || isTTY) {
      let depth = 8;
      if (typeof stream?.getColorDepth === "function") {
        try {
          depth = stream.getColorDepth(safeEnv);
        } catch {
          // catch-ok: 部分自定义测试 stream mock 可能抛出 getColorDepth 异常，安全回退 8-bit。
          depth = 8;
        }
      }
      if (hasTruecolorEnv(safeEnv) || depth >= 24) {
        color = "truecolor";
      } else if (forceEnv !== "" || depth >= 4 || stream?.hasColors?.(256) || stream?.hasColors?.()) {
        color = "256";
      }
    }
  }

  return {
    isTTY,
    color,
    unicode,
    columns,
    glyphs
  };
}

export function stripAnsi(value) {
  return String(value ?? "").replace(ANSI_ESCAPE_RE, "");
}

function isZeroWidthCodePoint(cp) {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d
  );
}

function isDoubleWidthCodePoint(cp) {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

/** 计算移除 ANSI 序列后的实际终端显示宽度（识别全角 / CJK 字符为 2 列）。 */
export function visibleLength(value) {
  const plain = stripAnsi(value);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f || isZeroWidthCodePoint(cp)) {
      continue;
    }
    width += isDoubleWidthCodePoint(cp) ? 2 : 1;
  }
  return width;
}

export function padDisplay(text, targetWidth, align = "left") {
  const str = String(text ?? "");
  const gap = Math.max(0, targetWidth - visibleLength(str));
  if (gap === 0) return str;
  return align === "right" ? `${" ".repeat(gap)}${str}` : `${str}${" ".repeat(gap)}`;
}

export function truncateDisplay(text, maxWidth) {
  const str = String(text ?? "");
  if (maxWidth <= 0) return "";
  if (visibleLength(str) <= maxWidth) return str;
  const plain = stripAnsi(str);
  const ellipsis = maxWidth >= 3 ? "..." : "";
  const limit = maxWidth - ellipsis.length;
  let acc = "";
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    const cw = isZeroWidthCodePoint(cp) ? 0 : isDoubleWidthCodePoint(cp) ? 2 : 1;
    if (w + cw > limit) break;
    acc += ch;
    w += cw;
  }
  return `${acc}${ellipsis}`;
}

/** 构造与当前终端能力绑定的 Twilight Ink 着色器与字符集。 */
export function createTerminalStyle(caps = detectTerminalCapabilities()) {
  const colorMode = caps.color;
  const paint = (token, text) => {
    const str = String(text ?? "");
    if (!colorMode) return str;
    const entry = TWILIGHT_PALETTE[token];
    if (!entry) return str;
    if (colorMode === "truecolor") {
      const [r, g, b] = entry.rgb;
      return `\x1b[38;2;${r};${g};${b}m${str}\x1b[0m`;
    }
    return `\x1b[38;5;${entry.ansi256}m${str}\x1b[0m`;
  };
  const bold = (text) => (colorMode ? `\x1b[1m${String(text ?? "")}\x1b[0m` : String(text ?? ""));
  return {
    caps,
    glyphs: caps.glyphs ?? (caps.unicode ? GLYPHS_UNICODE : GLYPHS_ASCII),
    paint,
    bold,
    accent: (text) => paint("accent", text),
    brand: (text) => paint("brand", text),
    success: (text) => paint("success", text),
    warning: (text) => paint("warning", text),
    error: (text) => paint("error", text),
    info: (text) => paint("info", text),
    text: (text) => paint("text", text),
    muted: (text) => paint("muted", text),
    dim: (text) => paint("dim", text),
    borderMuted: (text) => paint("borderMuted", text)
  };
}

export function renderSectionHeader(title, { caps = detectTerminalCapabilities(), subtitle = "", width } = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const targetWidth = Math.min(width ?? caps.columns, 76);
  const head = `${s.accent(g.rule.repeat(2))} ${s.bold(title)}`;
  const sub = subtitle ? ` ${s.dim(g.dot)} ${s.muted(subtitle)}` : "";
  const used = 3 + visibleLength(title) + (subtitle ? 3 + visibleLength(subtitle) : 0);
  const tailLen = Math.max(4, targetWidth - used - 1);
  return `${head}${sub} ${s.borderMuted(g.rule.repeat(tailLen))}`;
}

export function renderKeyValue(rows, { caps = detectTerminalCapabilities(), keyWidth, indent = "  " } = {}) {
  const s = createTerminalStyle(caps);
  const normalized = (rows ?? []).filter(Boolean).map(([k, v]) => [String(k), String(v ?? "")]);
  if (normalized.length === 0) return "";
  const computedKeyWidth =
    keyWidth ?? Math.min(28, Math.max(...normalized.map(([k]) => visibleLength(k))) + 2);
  return normalized
    .map(([k, v]) => `${indent}${s.muted(padDisplay(k, computedKeyWidth))} ${v}`)
    .join("\n");
}

export function renderStatusPill(status, label, caps = detectTerminalCapabilities()) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const normalized = String(status ?? "info").toLowerCase();
  if (normalized === "ok" || normalized === "pass" || normalized === "ready") {
    return `${s.success(g.ok)} ${label ?? "PASS"}`;
  }
  if (normalized === "warn" || normalized === "warning" || normalized === "degraded") {
    return `${s.warning(g.warn)} ${label ?? "WARN"}`;
  }
  if (normalized === "error" || normalized === "fail" || normalized === "blocked") {
    return `${s.error(g.error)} ${label ?? "FAIL"}`;
  }
  return `${s.info(g.info)} ${label ?? status}`;
}

export function renderCallout({
  tone = "info",
  title,
  lines = [],
  nextSteps = [],
  caps = detectTerminalCapabilities()
} = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const toneColor = tone === "error" ? s.error : tone === "warning" ? s.warning : tone === "success" ? s.success : s.info;
  const icon = tone === "error" ? g.error : tone === "warning" ? g.warn : tone === "success" ? g.ok : g.info;
  const bar = toneColor(g.vbar);
  const out = [`${bar} ${toneColor(icon)} ${s.bold(title)}`];
  for (const line of lines) {
    if (line !== undefined && line !== null && line !== "") {
      out.push(`${bar}   ${s.text(line)}`);
    }
  }
  if (nextSteps.length > 0) {
    out.push(`${bar}   ${s.muted("Next steps:")}`);
    for (const step of nextSteps) {
      out.push(`${bar}     ${s.accent(g.arrow)} ${step}`);
    }
  }
  return out.join("\n");
}

export function renderErrorBox(title, detail, nextSteps = [], caps = detectTerminalCapabilities()) {
  return renderCallout({
    tone: "error",
    title,
    lines: detail ? [detail] : [],
    nextSteps,
    caps
  });
}

export const STATUS_SYMBOLS = Object.freeze({ ok: "✓", warn: "!", error: "✗", info: "›" });

/** 终端与 Pi TUI 共用的语义色名称表。 */
export const SEMANTIC_COLORS = Object.freeze([
  "accent", "success", "warning", "error", "info", "dim", "borderMuted"
]);

const PI_VALID_FG_TOKENS = new Set([
  "accent", "border", "borderAccent", "borderMuted", "success", "error", "warning",
  "muted", "dim", "text", "thinkingText", "toolTitle", "toolOutput",
  "mdHeading", "mdLink", "mdLinkUrl", "mdCode", "mdCodeBlock", "mdQuote",
  "toolDiffAdded", "toolDiffRemoved", "toolDiffContext", "bashMode"
]);
const PI_FG_TOKEN_ALIAS = Object.freeze({ info: "mdLink", brand: "accent" });

function resolveSafeThemeToken(name) {
  const key = String(name ?? "");
  const mapped = PI_FG_TOKEN_ALIAS[key] ?? key;
  return PI_VALID_FG_TOKENS.has(mapped) ? mapped : "text";
}

function uiSymbolFor(level) {
  return STATUS_SYMBOLS[String(level ?? "")] ?? STATUS_SYMBOLS.info;
}

function uiColorFor(level) {
  return level === "ok" ? "success" : level === "warn" ? "warning" : level === "error" ? "error" : "info";
}

/**
 * 构建统一终端 UI 样式工具包（同时兼容 ANSI-256 彩色输出与 Pi TUI Theme）。
 */
export function makeUiKit({ color = true, theme = null } = {}) {
  const ansi = (name, text) => `\x1b[38;5;${TWILIGHT_PALETTE[name]?.ansi256 ?? TWILIGHT_PALETTE.info.ansi256}m${text}\x1b[0m`;
  const paint = (name, text) => {
    if (theme) {
      const safeToken = resolveSafeThemeToken(name);
      try {
        return theme.fg(safeToken, String(text ?? ""));
      } catch {
        // catch-ok: 当上游 Pi Theme 缺少或拒绝某语义色令牌时降级输出纯文本，防止整屏崩溃
        return String(text ?? "");
      }
    }
    return color ? ansi(name, text) : String(text);
  };
  return {
    colored: color,
    theme: theme ?? null,
    paint,
    bold: (text) => (theme ? theme.bold(text) : color ? `\x1b[1m${text}\x1b[0m` : String(text)),
    section: (title) => paint("accent", `── ${title}`),
    badge: (label, level) => paint(uiColorFor(level), `[ ${label} ]`),
    status: (level, text) => `${paint(uiColorFor(level), uiSymbolFor(level))} ${text}`,
    symbol: uiSymbolFor,
    kv: (key, value) => `${String(key).padEnd(12)}${value}`,
    rule: (char, width) => String(char).repeat(Math.max(0, Number(width) || 0)),
    onOff: (enabled) => `[ ${enabled ? "ON" : "OFF"} ]`,
    healthBadge: (ok) => `[ ${ok ? "READY" : "FAIL"} ]`
  };
}

/** 快捷构造 ANSI 终端 UI 工具包。 */
export function ansiKit(colored) {
  return makeUiKit({ color: Boolean(colored) });
}
