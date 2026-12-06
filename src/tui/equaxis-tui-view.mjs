/**
 * Equaxis 交互式 TUI 纯视图渲染模块（无边框 Twilight/Celadon 风格、响应式 Header/Footer、状态降噪与思考动效帧）。
 * 设计原则：不直接依赖运行中 TTY，便于纯单元测试在不同列宽与 CJK 路径下验证不越界与零协议 JSON 泄漏。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripAnsi, visibleLength } from "../cli-terminal.mjs";

export const EQUAXIS_WORKING_FRAMES = Object.freeze(["◈ ", "◇ ", "◆ ", "◇ "]);

/**
 * 在保留 ANSI SGR 转义序列的前提下按终端显示宽度安全截断文本。
 */
export function truncateAnsiWidth(input, maxWidth, ellipsis = "…") {
  const str = String(input ?? "");
  const limit = Math.max(1, Math.floor(maxWidth));
  if (visibleLength(str) <= limit) return str;

  const ellipsisWidth = ellipsis ? visibleLength(ellipsis) : 0;
  const targetWidth = Math.max(0, limit - ellipsisWidth);
  let width = 0;
  let out = "";
  let i = 0;
  let hadAnsi = false;

  while (i < str.length) {
    if (str[i] === "\x1b" && str[i + 1] === "[") {
      const mIdx = str.indexOf("m", i + 2);
      if (mIdx !== -1) {
        out += str.slice(i, mIdx + 1);
        hadAnsi = true;
        i = mIdx + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const w = visibleLength(ch);
    if (width + w > targetWidth) break;
    out += ch;
    width += w;
    i += ch.length;
  }

  const suffix = limit > ellipsisWidth ? ellipsis : "";
  return hadAnsi ? `${out}\x1b[0m${suffix}` : `${out}${suffix}`;
}

function defaultThemeAdapter(theme) {
  if (theme && typeof theme.fg === "function" && typeof theme.bold === "function") {
    return theme;
  }
  return {
    fg: (_color, text) => String(text ?? ""),
    bold: (text) => String(text ?? "")
  };
}

/**
 * 跨平台主目录路径缩写为 `~`（修复 Windows 反斜杠与盘符大小写导致不折叠的问题）。
 */
export function formatTuiDirectory(cwd, homeDir = os.homedir()) {
  const safeCwd = String(cwd ?? "").trim();
  if (!safeCwd) return ".";
  const resolvedCwd = path.resolve(safeCwd);
  const resolvedHome = path.resolve(String(homeDir || os.homedir()));
  const winCase = process.platform === "win32";
  const normCwd = winCase ? resolvedCwd.toLowerCase() : resolvedCwd;
  const normHome = winCase ? resolvedHome.toLowerCase() : resolvedHome;

  if (normCwd === normHome) return "~";
  const homePrefix = normHome.endsWith(path.sep) ? normHome : `${normHome}${path.sep}`;
  if (normCwd.startsWith(homePrefix)) {
    const rel = resolvedCwd.slice(resolvedHome.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
    return rel ? `~/${rel}` : "~";
  }
  return resolvedCwd.replace(/\\/g, "/");
}

/**
 * 轻量读取当前目录或祖先目录的 `.git/HEAD`，零子进程阻塞获取当前分支名。
 */
export function readGitBranchSync(cwd) {
  let current = path.resolve(String(cwd || process.cwd()));
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const dotGit = path.join(current, ".git");
      if (fs.existsSync(dotGit)) {
        const stat = fs.statSync(dotGit);
        let gitDir = dotGit;
        if (stat.isFile()) {
          const pointer = fs.readFileSync(dotGit, "utf8").trim();
          const m = pointer.match(/^gitdir:\s*(.+)$/i);
          if (m) gitDir = path.resolve(current, m[1].trim());
        }
        const headPath = path.join(gitDir, "HEAD");
        if (fs.existsSync(headPath)) {
          const head = fs.readFileSync(headPath, "utf8").trim();
          const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/);
          if (refMatch) return refMatch[1].trim();
          return head ? head.slice(0, 7) : null;
        }
      }
    } catch {
      // catch-ok: 不可读的 .git 文件直接静默降级为无分支展示，避免影响 TUI 渲染。
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * 过滤掉内部结构化协议事件与裸 JSON 状态文本，只保留对人类可读的状态胶囊。
 */
export function filterHumanExtensionStatuses(statuses) {
  if (!statuses) return [];
  const entries = statuses instanceof Map ? [...statuses.entries()] : Array.isArray(statuses) ? statuses : Object.entries(statuses);
  const out = [];
  for (const [rawKey, rawVal] of entries.sort(([a], [b]) => String(a).localeCompare(String(b)))) {
    const key = String(rawKey ?? "");
    const text = stripAnsi(String(rawVal ?? "")).split(/\r?\n/)[0].trim();
    if (!text) continue;
    if (key.startsWith("equaxis.event") || text.startsWith("equaxis.event:v1:")) continue;
    if (text.startsWith("{") && text.endsWith("}")) continue;
    out.push(String(rawVal).split(/\r?\n/)[0].trim());
  }
  return out;
}

function alignColumns(left, right, width) {
  const safeWidth = Math.max(10, Math.floor(width));
  if (!right) return truncateAnsiWidth(left, safeWidth);
  const gap = safeWidth - visibleLength(left) - visibleLength(right);
  if (gap >= 1) return `${left}${" ".repeat(gap)}${right}`;
  const leftBudget = Math.max(8, Math.floor(safeWidth * 0.55));
  const fittedLeft = truncateAnsiWidth(left, leftBudget);
  const rem = Math.max(4, safeWidth - visibleLength(fittedLeft) - 1);
  const fittedRight = truncateAnsiWidth(right, rem);
  const pad = Math.max(1, safeWidth - visibleLength(fittedLeft) - visibleLength(fittedRight));
  return truncateAnsiWidth(`${fittedLeft}${" ".repeat(pad)}${fittedRight}`, safeWidth);
}

/**
 * 渲染无边框、自适应宽度的 Equaxis TUI 顶部 Header（宽终端 3 行、窄终端 2 行）。
 * @param {{ width?: number, cwd?: string, homeDir?: string, gitBranch?: string | null, modelLabel?: string, thinkingLevel?: string, permissionMode?: string, profile?: string, version?: string, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisHeaderLines({
  width = 80,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  gitBranch = null,
  modelLabel = "",
  thinkingLevel = "",
  permissionMode = "",
  profile = "standard",
  version = "",
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(20, Math.floor(width));
  const dir = formatTuiDirectory(cwd, homeDir);
  const branchText = gitBranch ? ` (${gitBranch})` : "";
  const rule = t.fg("borderMuted", "─".repeat(safeWidth));

  if (safeWidth < 72) {
    const compactLeft = `${t.fg("accent", "◈")} ${t.bold("EQUAXIS")}`;
    const compactRight = t.fg("muted", `${dir}${branchText}`);
    return [alignColumns(compactLeft, compactRight, safeWidth), rule];
  }

  const brand =
    `${t.fg("muted", "◇")}${t.fg("borderMuted", "─")}${t.fg("accent", "◈")}${t.fg("borderMuted", "─")}${t.fg("muted", "◇")}  ` +
    t.bold("E Q U A X I S");
  const verMeta = [version ? `v${version}` : "", profile].filter(Boolean).join(" · ");
  const line1 = alignColumns(`  ${brand}`, verMeta ? t.fg("dim", verMeta) : "", safeWidth);

  const leftMeta = `         ${t.fg("text", dir)}${branchText ? t.fg("accent", branchText) : ""}`;
  const rightBits = [];
  if (modelLabel) {
    rightBits.push(thinkingLevel && thinkingLevel !== "off" ? `${modelLabel} [${thinkingLevel}]` : modelLabel);
  }
  if (permissionMode) rightBits.push(permissionMode);
  const line2 = alignColumns(leftMeta, rightBits.length ? t.fg("muted", rightBits.join(" · ")) : "", safeWidth);

  return [line1, line2, rule];
}

function formatCompactTokens(tokens) {
  const n = Number(tokens ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return `${(n / 1_000_000).toFixed(1)}m`;
}

/**
 * 渲染干净透明的底部状态栏：自动剔除内部协议 JSON，展示路径/分支、模型上下文用量与快捷指令。
 * @param {{ width?: number, cwd?: string, homeDir?: string, gitBranch?: string | null, modelLabel?: string, thinkingLevel?: string, contextPercent?: number | null, contextWindow?: number, costUsd?: number, totalTokens?: number, statuses?: any, permissionMode?: string, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisFooterLines({
  width = 80,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  gitBranch = null,
  modelLabel = "",
  thinkingLevel = "",
  contextPercent = null,
  contextWindow = 0,
  costUsd = 0,
  totalTokens = 0,
  statuses = null,
  permissionMode = "",
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(20, Math.floor(width));
  const dir = formatTuiDirectory(cwd, homeDir);
  const leftTop = `${t.fg("muted", dir)}${gitBranch ? t.fg("accent", ` (${gitBranch})`) : ""}`;

  const metrics = [];
  if (modelLabel) metrics.push(modelLabel);
  if (thinkingLevel && thinkingLevel !== "off") metrics.push(thinkingLevel);
  if (contextPercent !== null && contextPercent !== undefined && contextWindow > 0) {
    metrics.push(`${Math.round(contextPercent)}%/${formatCompactTokens(contextWindow)}`);
  } else if (totalTokens > 0) {
    metrics.push(`${formatCompactTokens(totalTokens)} tok`);
  }
  if (costUsd > 0) metrics.push(`$${Number(costUsd).toFixed(3)}`);
  if (permissionMode) metrics.push(permissionMode);

  const row1 = alignColumns(leftTop, metrics.length ? t.fg("muted", metrics.join(" · ")) : "", safeWidth);

  const cleanStatuses = filterHumanExtensionStatuses(statuses);
  const hints = safeWidth >= 68 ? "^O 思考 · Esc 中止 · /settings · /equaxis-help" : "/equaxis-help";
  const statusCombined = cleanStatuses.join(t.fg("dim", " · "));
  const row2 = alignColumns(statusCombined || t.fg("dim", "ready"), t.fg("dim", hints), safeWidth);

  return [row1, row2];
}

/**
 * @param {{ width?: number, hasCredentials?: boolean, theme?: any }} [options]
 * @returns {string[] | undefined}
 */
export function renderOnboardingWidgetLines({ width = 80, hasCredentials = true, theme } = {}) {
  if (hasCredentials) return undefined;
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(24, Math.floor(width));
  return [
    truncateAnsiWidth(`  ${t.fg("warning", "!")} ${t.bold("尚未检测到模型 API Key / OAuth 凭据")}`, safeWidth),
    truncateAnsiWidth(
      `    ${t.fg("muted", "执行")} ${t.fg("accent", "/login")} ${t.fg("muted", "登录或运行")} ${t.fg("accent", "equaxis model catalog")} ${t.fg("muted", "查看可用模型（/equaxis-theme 切换主题）")}`,
      safeWidth
    )
  ];
}

/**
 * @param {{ width?: number, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisHelpOverlayLines({ width = 72, theme } = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(36, Math.floor(width));
  const rule = t.fg("borderMuted", "─".repeat(safeWidth));
  const rows = [
    `${t.fg("accent", "◈")} ${t.bold("Equaxis 交互快捷键与常用命令")}`,
    rule,
    `  ${t.fg("accent", "/login")}              登录模型提供商（OAuth / API Key）`,
    `  ${t.fg("accent", "/model")} / ${t.fg("accent", "/equaxis-model")}  查看或切换当前主/辅模型槽位`,
    `  ${t.fg("accent", "/mode <tier>")}        切换安全治理档位（enforce / audit / off 等）`,
    `  ${t.fg("accent", "/settings")}           打开交互式配置面板（←/→ 分类 · Enter 编辑 · / 搜索）`,
    `  ${t.fg("accent", "/dashboard")}          打开运行时观测与体检面板`,
    `  ${t.fg("accent", "/harness-panel")}      显示或隐藏底部 Harness Telemetry 实时事件流`,
    `  ${t.fg("accent", "/equaxis-theme")}      切换 Twilight 深色 / Celadon 浅色主题`,
    `  ${t.fg("accent", "Ctrl+O / Esc / Ctrl+C")} 展开思考 · 中止本轮响应 · 退出对话`,
    rule,
    t.fg("dim", "  按 Q / Esc 关闭此速查卡片")
  ];
  return rows.map((line) => truncateAnsiWidth(line, safeWidth));
}

const THEME_SKIP_FLAGS = ["--no-themes", "--pi-help", "--export", "-h", "--help", "-v", "--version"];
const THEME_ALIAS_MAP = new Map([
  ["celadon", "equaxis-celadon"],
  ["equaxis-celadon", "equaxis-celadon"],
  ["light", "equaxis-celadon"],
  ["twilight", "equaxis-twilight"],
  ["equaxis-twilight", "equaxis-twilight"],
  ["dark", "equaxis-twilight"]
]);

/**
 * 解析交互式启动时直传给 Pi CLI 的首帧主题参数，避免启动首帧使用 Pi 内置默认主题造成边框与配色闪烁。
 * @param {{ runtimeRoot?: string, cliArgs?: string[], loadsEquaxisTui?: boolean, isStructuredLaunch?: boolean, env?: Record<string, string | undefined>, agentDir?: string }} [options]
 * @returns {string[]}
 */
export function resolveCliThemeArgs({
  runtimeRoot = "",
  cliArgs = [],
  loadsEquaxisTui = false,
  isStructuredLaunch = false,
  env = process.env,
  agentDir = ""
} = {}) {
  if (!loadsEquaxisTui || isStructuredLaunch) return [];
  const hasFlag = (flag) => cliArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (THEME_SKIP_FLAGS.some((flag) => hasFlag(flag))) return [];

  if (!runtimeRoot) return [];
  const themesDir = path.join(runtimeRoot, ".pi", "themes");
  if (!fs.existsSync(themesDir)) return [];

  const args = ["--theme", themesDir];
  if (hasFlag("--use-theme")) return args;

  const rawEnvTheme = String(env?.EQUAXIS_THEME ?? "").trim();
  if (rawEnvTheme) {
    const resolvedTheme = THEME_ALIAS_MAP.get(rawEnvTheme.toLowerCase()) ?? rawEnvTheme;
    args.push("--use-theme", resolvedTheme);
    return args;
  }

  let savedTheme = "";
  if (agentDir) {
    try {
      const rawSettings = fs.readFileSync(path.join(agentDir, "settings.json"), "utf8");
      const parsed = JSON.parse(rawSettings);
      savedTheme = typeof parsed?.theme === "string" ? parsed.theme.trim() : "";
    } catch {
      // catch-ok: settings.json 不存在或解析失败时回退至默认主题 equaxis-twilight
    }
  }

  if (!savedTheme || ["dark", "system", "default"].includes(savedTheme.toLowerCase())) {
    args.push("--use-theme", "equaxis-twilight");
  }
  return args;
}
