/**
 * Equaxis 交互式 TUI 2.0 纯视图渲染模块：
 * - 官方双拱翡翠核图标 + 2 号 3D 立体阴影大字顶部 Header（宽屏 9 行方案 3 / 标准 8 行方案 2 / 极简 3 行）
 * - 去重与语义分级的上下文进度条状态栏（含 Git 变更、Todos/Swarm 徽章、速率与费用）
 * - 6 套高定主题别名解析与系统主题保护
 * 设计原则：纯函数且不依赖运行中 TTY，便于在全列宽与 CJK 路径下做精确不越界与零协议泄漏验证。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  composeLogoLockupLines,
  renderOfficialQuadIconLines,
  renderShadowWordmarkLines
} from "../cli-logo-art.mjs";
import { padDisplay, visibleLength } from "../cli-terminal.mjs";
import { readSavedPiThemeSetting, resolveEquaxisThemeName } from "./equaxis-tui-themes.mjs";
import { FOOTER_HINT_CANDIDATES, filterFooterAmbientStatuses, pickFooterShortcutHint } from "./footer-hygiene.mjs";

export { filterFooterAmbientStatuses };

export const EQUAXIS_WORKING_FRAMES = Object.freeze(["◈ ", "◇ ", "◆ ", "◇ "]);

const ESC_SEQ_RE = /(?:\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** 计算终端可见宽度（安全剔除 CSI、OSC 8 超链接与 Pi 硬件光标 APC 标记）。 */
export function visibleTuiWidth(value) {
  const plain = String(value ?? "").replace(ESC_SEQ_RE, "");
  return visibleLength(plain);
}

/** 从头部读取任意 CSI/OSC/APC 控制序列，返回跳过长度。 */
function matchEscapeSequenceAt(str, idx) {
  if (str[idx] !== "\x1b") return 0;
  const next = str[idx + 1];
  if (next === "[") {
    const rest = str.slice(idx);
    const m = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(rest);
    return m ? m[0].length : 0;
  }
  if (next === "]" || next === "_") {
    const rest = str.slice(idx);
    const m = /^\x1b[\]_][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(rest);
    return m ? m[0].length : 0;
  }
  return 0;
}

/**
 * 在保留 ANSI SGR、OSC 与 CURSOR_MARKER 序列的前提下按终端显示宽度安全截断文本。
 */
export function truncateAnsiWidth(input, maxWidth, ellipsis = "…") {
  const str = String(input ?? "");
  const limit = Math.max(1, Math.floor(maxWidth));
  if (visibleTuiWidth(str) <= limit) return str;

  const ellipsisWidth = ellipsis ? visibleTuiWidth(ellipsis) : 0;
  const targetWidth = Math.max(0, limit - ellipsisWidth);
  let width = 0;
  let out = "";
  let i = 0;
  let hadSgr = false;

  while (i < str.length) {
    const seqLen = matchEscapeSequenceAt(str, i);
    if (seqLen > 0) {
      const seq = str.slice(i, i + seqLen);
      out += seq;
      if (seq.startsWith("\x1b[")) hadSgr = true;
      i += seqLen;
      continue;
    }
    const cp = str.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const w = visibleTuiWidth(ch);
    if (width + w > targetWidth) break;
    out += ch;
    width += w;
    i += ch.length;
  }

  const suffix = limit > ellipsisWidth ? ellipsis : "";
  return hadSgr ? `${out}\x1b[0m${suffix}` : `${out}${suffix}`;
}

/**
 * 在保留 ANSI SGR 样式的前提下按最大可见列宽折行（零外部依赖）。
 */
export function wrapAnsiWidth(input, maxWidth) {
  const safeMax = Math.max(4, Math.floor(maxWidth));
  const rawLines = String(input ?? "").split(/\r?\n/);
  const result = [];
  for (const raw of rawLines) {
    if (visibleTuiWidth(raw) <= safeMax) {
      result.push(raw);
      continue;
    }
    let current = "";
    let width = 0;
    let activeSgr = "";
    let i = 0;
    while (i < raw.length) {
      const seqLen = matchEscapeSequenceAt(raw, i);
      if (seqLen > 0) {
        const seq = raw.slice(i, i + seqLen);
        current += seq;
        if (seq.startsWith("\x1b[") && seq.endsWith("m")) {
          activeSgr = seq === "\x1b[0m" || seq === "\x1b[m" ? "" : `${activeSgr}${seq}`;
        }
        i += seqLen;
        continue;
      }
      const cp = raw.codePointAt(i);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      const w = visibleTuiWidth(ch);
      if (width > 0 && width + w > safeMax) {
        result.push(activeSgr ? `${current}\x1b[0m` : current);
        current = `${activeSgr}${ch}`;
        width = w;
      } else {
        current += ch;
        width += w;
      }
      i += ch.length;
    }
    if (current || result.length === 0) {
      result.push(activeSgr ? `${current}\x1b[0m` : current);
    }
  }
  return result;
}

const PI_FG_ALIAS = Object.freeze({ info: "mdLink", brand: "accent" });

export function defaultThemeAdapter(theme) {
  if (theme && typeof theme.fg === "function" && typeof theme.bold === "function") {
    return {
      fg(color, text) {
        const mapped = PI_FG_ALIAS[String(color ?? "")] ?? String(color ?? "text");
        try {
          return theme.fg(mapped, String(text ?? ""));
        } catch {
          // catch-ok: 上游 Pi 主题不含特定前景色令牌时回退 text 或纯文本，避免 TUI 崩溃。
          try {
            return theme.fg("text", String(text ?? ""));
          } catch {
            // catch-ok: theme.fg 完全不可用时降级返回原始字符串。
            return String(text ?? "");
          }
        }
      },
      bold: (text) => theme.bold(String(text ?? "")),
      bg(color, text) {
        if (typeof theme.bg !== "function") return String(text ?? "");
        try {
          return theme.bg(color, String(text ?? ""));
        } catch {
          // catch-ok: 上游 Pi 主题不支持该背景令牌时直接透传文本。
          return String(text ?? "");
        }
      }
    };
  }
  return {
    fg: (_color, text) => String(text ?? ""),
    bold: (text) => String(text ?? ""),
    bg: (_color, text) => String(text ?? "")
  };
}

/**
 * 跨平台主目录路径缩写为 `~`（兼容 Windows 反斜杠与盘符大小写）。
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
      // catch-ok: 不可读的 .git 文件静默降级为无分支展示，避免阻塞 TUI 渲染。
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function toStatusEntries(statuses) {
  if (!statuses) return [];
  if (statuses instanceof Map) return [...statuses.entries()];
  if (Array.isArray(statuses)) return statuses;
  return Object.entries(statuses);
}

/**
 * 解析扩展上报的内部结构化事件（如 Todos/Swarm 快照）为人类紧凑状态徽章，
 * 绝不暴露任何原始协议头或 JSON 文本。
 */
export function parseWorkspaceStatusBadges(statuses) {
  const out = {
    todos: null,
    swarm: null,
    sandbox: null
  };
  for (const [rawKey, rawVal] of toStatusEntries(statuses)) {
    const key = String(rawKey ?? "");
    const plain = String(rawVal ?? "").replace(ESC_SEQ_RE, "").trim();
    if (!plain) continue;
    if (key === "sandbox" && plain.startsWith("sbx:")) {
      out.sandbox = plain;
      continue;
    }
    if (key.startsWith("equaxis.event") || plain.startsWith("equaxis.event:v1:")) {
      const jsonIdx = plain.indexOf("{");
      if (jsonIdx === -1) continue;
      try {
        const payload = JSON.parse(plain.slice(jsonIdx));
        if (payload?.kind === "todo.snapshot" && Array.isArray(payload.graph?.items)) {
          const items = payload.graph.items;
          const total = items.length;
          const completed = items.filter((item) => item?.status === "completed").length;
          const active = items.find((item) => item?.status === "in_progress");
          out.todos = {
            total,
            completed,
            activeTitle: active?.title ? String(active.title) : ""
          };
        } else if (payload?.kind === "swarm.update") {
          const workers = Array.isArray(payload.workers) ? payload.workers : [];
          const working = workers.filter((w) => w?.state === "working").length;
          const total = workers.filter((w) => w?.state !== "killed").length;
          out.swarm = { working, total };
        }
      } catch {
        // catch-ok: 状态栏事件快照解析异常时安全忽略，绝不透传原始协议文本。
      }
    }
  }
  return out;
}

/**
 * 过滤掉内部结构化协议事件与裸 JSON 状态文本，只保留对人类可读的状态胶囊。
 */
export function filterHumanExtensionStatuses(statuses) {
  const entries = toStatusEntries(statuses);
  const out = [];
  for (const [rawKey, rawVal] of entries.sort(([a], [b]) => String(a).localeCompare(String(b)))) {
    const key = String(rawKey ?? "");
    const rawStr = String(rawVal ?? "").split(/\r?\n/)[0].trim();
    const text = rawStr.replace(ESC_SEQ_RE, "").trim();
    if (!text) continue;
    if (key.startsWith("equaxis.event") || text.startsWith("equaxis.event:v1:")) continue;
    if (text.startsWith("{") && text.endsWith("}")) continue;
    out.push(rawStr);
  }
  return out;
}

function fitCellWidth(text, cellWidth, ellipsis = "…") {
  const fitted = truncateAnsiWidth(text, Math.max(1, cellWidth), ellipsis);
  const gap = Math.max(0, cellWidth - visibleTuiWidth(fitted));
  return `${fitted}${" ".repeat(gap)}`;
}

function alignColumns(left, right, width) {
  const safeWidth = Math.max(10, Math.floor(width));
  if (!right) return truncateAnsiWidth(left, safeWidth);
  const leftW = visibleTuiWidth(left);
  const rightW = visibleTuiWidth(right);
  const gap = safeWidth - leftW - rightW;
  if (gap >= 1) return `${left}${" ".repeat(gap)}${right}`;
  const rightBudget = Math.min(rightW, Math.max(6, Math.floor(safeWidth * 0.42)));
  const fittedRight = truncateAnsiWidth(right, rightBudget);
  const leftBudget = Math.max(4, safeWidth - visibleTuiWidth(fittedRight) - 1);
  const fittedLeft = truncateAnsiWidth(left, leftBudget);
  const pad = Math.max(1, safeWidth - visibleTuiWidth(fittedLeft) - visibleTuiWidth(fittedRight));
  return truncateAnsiWidth(`${fittedLeft}${" ".repeat(pad)}${fittedRight}`, safeWidth);
}

/** 格式化紧凑 token 数量（如 12k / 1.5m）。 */
export function formatCompactTokens(tokens) {
  const n = Number(tokens ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return `${(n / 1_000_000).toFixed(1)}m`;
}

/** 格式化 Git 脏文件增删胶囊（如 +2 ~3 ?1）。 */
function formatGitDiffBadge(gitStats, t) {
  if (!gitStats || typeof gitStats !== "object") return "";
  const parts = [];
  if (gitStats.staged > 0) parts.push(t.fg("success", `+${gitStats.staged}`));
  if (gitStats.modified > 0) parts.push(t.fg("warning", `~${gitStats.modified}`));
  if (gitStats.untracked > 0) parts.push(t.fg("dim", `?${gitStats.untracked}`));
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

/**
 * 渲染柔和语义分级上下文进度条（<60% accent / 60-84% warning / >=85% error）。
 * @param {{ percent?: number | null, width?: number, theme?: any }} [options]
 * @returns {string}
 */
export function renderContextProgressBar({ percent = null, width = 8, theme } = {}) {
  const t = defaultThemeAdapter(theme);
  const barLen = Math.max(4, Math.floor(width));
  if (percent === null || percent === undefined || !Number.isFinite(Number(percent))) {
    return `${t.fg("borderMuted", "─".repeat(barLen))} ${t.fg("dim", "?%")}`;
  }
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent))));
  const filled = Math.max(pct > 0 ? 1 : 0, Math.min(barLen, Math.round((pct / 100) * barLen)));
  const tone = pct >= 85 ? "error" : pct >= 60 ? "warning" : "accent";
  const filledPart = filled > 0 ? t.fg(tone, "━".repeat(filled)) : "";
  const emptyPart = barLen - filled > 0 ? t.fg("borderMuted", "─".repeat(barLen - filled)) : "";
  return `${filledPart}${emptyPart} ${t.fg(tone, `${pct}%`)}`;
}

/**
 * 渲染 Equaxis TUI 顶部 Header（宽屏 >=88 渲染方案 3 旗舰 9 行 / 72..87 渲染方案 2 8 行 / 56..71 纯 3D 大字 8 行 / <56 极窄 2 行 / minimal 无框 3 行）。
 * @param {{ width?: number, cwd?: string, homeDir?: string, gitBranch?: string | null, gitStats?: { staged?: number, modified?: number, untracked?: number } | null, modelLabel?: string, thinkingLevel?: string, permissionMode?: string, sandboxTier?: string, profile?: string, version?: string, style?: string, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisHeaderLines({
  width = 80,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  gitBranch = null,
  gitStats = null,
  modelLabel = "",
  thinkingLevel = "",
  permissionMode = "",
  sandboxTier = "",
  profile = "full",
  version = "",
  style = "rounded",
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(20, Math.floor(width));
  const dir = formatTuiDirectory(cwd, homeDir);
  const branchText = gitBranch ? ` (${gitBranch})` : "";
  const gitStatsStr = formatGitDiffBadge(gitStats, t);
  const rule = t.fg("borderMuted", "─".repeat(safeWidth));

  // 极窄终端（<56 列）回退至 2 行超紧凑栏
  if (safeWidth < 56) {
    const compactLeft = `${t.fg("accent", "◈")} ${t.bold("EQUAXIS")}`;
    const compactRight = `${t.fg("muted", `${dir}${branchText}`)}${gitStatsStr}`;
    return [alignColumns(compactLeft, compactRight, safeWidth), rule];
  }

  const verMeta = [version ? `v${version}` : "", profile].filter(Boolean).join(" · ");
  const modelText = modelLabel
    ? `${t.fg("text", modelLabel)}${thinkingLevel && thinkingLevel !== "off" ? t.fg("accent", ` [${thinkingLevel}]`) : ""}`
    : t.fg("warning", "未配置模型 (/model)");
  const govBits = [
    permissionMode ? t.fg(permissionMode === "enforce" ? "accent" : "warning", permissionMode) : "",
    sandboxTier ? t.fg("muted", `sbx:${sandboxTier}`) : ""
  ].filter(Boolean);
  const rightBits = [];
  if (modelLabel) {
    rightBits.push(thinkingLevel && thinkingLevel !== "off" ? `${modelLabel} [${thinkingLevel}]` : modelLabel);
  }
  if (permissionMode) rightBits.push(permissionMode);
  if (sandboxTier) rightBits.push(`sbx:${sandboxTier}`);

  // 用户选择 minimal 无框极简模式时，渲染无边框 3 行横线样式
  if (style === "minimal") {
    const brand = `${t.fg("success", "◈")} ${t.bold("E Q U A X I S")}`;
    const line1 = alignColumns(` ${brand}`, verMeta ? t.fg("dim", verMeta) : "", safeWidth);
    const leftMeta = `   ${t.fg("text", dir)}${branchText ? t.fg("accent", branchText) : ""}${gitStatsStr}`;
    const line2 = alignColumns(leftMeta, rightBits.length ? t.fg("muted", rightBits.join(" · ")) : "", safeWidth);
    return [line1, line2, rule];
  }

  const wordmarkLines = renderShadowWordmarkLines({ theme: t });

  // 宽终端（>= 88 列）：方案 3 · 17×8 官方超清象限图标 + 天头 + 2 号 3D 立体阴影大字 + 脚注（共 9 行）
  if (safeWidth >= 88) {
    const iconLines = renderOfficialQuadIconLines({ variant: "17x8", theme: t });
    const rightWidth = Math.min(Math.max(53, safeWidth - 21), 68);
    const topLeft = `${t.bold("E Q U A X I S")}${verMeta ? `  ${t.fg("dim", verMeta)}` : ""}`;
    const topLine = alignColumns(topLeft, modelText, rightWidth);
    const botLeft = `${t.fg("text", dir)}${branchText ? t.fg("accent", branchText) : ""}${gitStatsStr}`;
    const botRight = govBits.length ? govBits.join(t.fg("dim", " · ")) : t.fg("muted", profile || "full");
    const bottomLine = alignColumns(botLeft, botRight, rightWidth);
    const lockup = composeLogoLockupLines({
      variant: "flagship",
      iconLines,
      wordmarkLines,
      topLine,
      bottomLine,
      leftPad: " ",
      gap: "   "
    });
    return [...lockup.map((line) => truncateAnsiWidth(line, safeWidth)), rule];
  }

  const dirMeta = `${t.fg("text", dir)}${branchText ? t.fg("accent", branchText) : ""}${gitStatsStr}`;
  const metaRight = rightBits.length ? t.fg("muted", rightBits.join(" · ")) : t.fg("dim", verMeta);
  const metaRow = alignColumns(` ${t.fg("dim", "E Q U A X I S")} · ${dirMeta}`, metaRight, safeWidth);

  // 标准宽终端（72..87 列）：方案 2 · 14×6 官方象限图标 + 2 号 3D 立体阴影大字 + 紧凑元数据条（共 8 行）
  if (safeWidth >= 72) {
    const iconLines = renderOfficialQuadIconLines({ variant: "14x6", theme: t });
    const lockup = composeLogoLockupLines({
      variant: "balanced",
      iconLines,
      wordmarkLines,
      leftPad: " ",
      gap: "  "
    });
    return [...lockup.map((line) => truncateAnsiWidth(line, safeWidth)), truncateAnsiWidth(metaRow, safeWidth), rule];
  }

  // 中窄终端（56..71 列）：纯 2 号 3D 阴影大字 + 紧凑元数据条（共 8 行）
  const wordRows = wordmarkLines.map((line) => truncateAnsiWidth(` ${line}`, safeWidth));
  return [...wordRows, truncateAnsiWidth(metaRow, safeWidth), rule];
}

/**
 * 渲染底部高密度可读观测状态栏（共 2 行，剥离协议 JSON，展示进度条、Git、Todos/Swarm 与快捷键）。
 * @param {{ width?: number, cwd?: string, homeDir?: string, gitBranch?: string | null, gitStats?: { staged?: number, modified?: number, untracked?: number } | null, modelLabel?: string, thinkingLevel?: string, contextPercent?: number | null, contextWindow?: number, costUsd?: number, totalTokens?: number, tokensPerSecond?: number, lastTurnMs?: number, statuses?: any, permissionMode?: string, sandboxTier?: string, showModelInFooter?: boolean, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisFooterLines({
  width = 80,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  gitBranch = null,
  gitStats = null,
  modelLabel = "",
  thinkingLevel = "",
  contextPercent = null,
  contextWindow = 0,
  costUsd = 0,
  totalTokens = 0,
  tokensPerSecond = 0,
  lastTurnMs = 0,
  statuses = null,
  permissionMode = "",
  sandboxTier = "",
  showModelInFooter = true,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(20, Math.floor(width));
  const dir = formatTuiDirectory(cwd, homeDir);
  const leftTop = `${t.fg("muted", dir)}${gitBranch ? t.fg("accent", ` (${gitBranch})`) : ""}${formatGitDiffBadge(gitStats, t)}`;

  const metrics = [];
  if (showModelInFooter && modelLabel) {
    metrics.push(t.fg("muted", thinkingLevel && thinkingLevel !== "off" ? `${modelLabel} [${thinkingLevel}]` : modelLabel));
  }
  const barWidth = safeWidth >= 88 ? 8 : 5;
  if (contextPercent !== null && contextPercent !== undefined && contextWindow > 0) {
    metrics.push(`${renderContextProgressBar({ percent: contextPercent, width: barWidth, theme: t })}${t.fg("dim", `/${formatCompactTokens(contextWindow)}`)}`);
  } else if (totalTokens > 0) {
    metrics.push(t.fg("muted", `${formatCompactTokens(totalTokens)} tok`));
  }
  if (tokensPerSecond > 0) {
    metrics.push(t.fg("muted", `${Math.round(tokensPerSecond)} tok/s`));
  } else if (lastTurnMs > 0) {
    metrics.push(t.fg("dim", `${(lastTurnMs / 1000).toFixed(1)}s`));
  }
  if (costUsd > 0) {
    metrics.push(t.fg("muted", `$${Number(costUsd).toFixed(3)}`));
  }

  const row1 = alignColumns(leftTop, metrics.join(t.fg("dim", " · ")), safeWidth);

  const parsedBadges = parseWorkspaceStatusBadges(statuses);
  const effectiveSandbox = parsedBadges.sandbox || (sandboxTier ? `sbx:${sandboxTier}` : null);
  const cleanStatuses = filterFooterAmbientStatuses(statuses, { theme: t }).filter((s) => {
    const plain = s.replace(ESC_SEQ_RE, "").trim();
    if (effectiveSandbox && plain === effectiveSandbox) return false;
    return true;
  });

  const leftCapsules = [];
  if (permissionMode) {
    const tone = permissionMode === "enforce" ? "accent" : permissionMode === "audit" ? "warning" : "error";
    leftCapsules.push(t.fg(tone, permissionMode));
  }
  if (effectiveSandbox) {
    leftCapsules.push(t.fg("muted", effectiveSandbox));
  }
  if (parsedBadges.todos && parsedBadges.todos.total > 0) {
    const td = parsedBadges.todos;
    const focus = td.activeTitle ? ` ${truncateAnsiWidth(td.activeTitle, 18)}` : "";
    leftCapsules.push(t.fg("accent", `✓ ${td.completed}/${td.total}${focus}`));
  }
  if (parsedBadges.swarm && (parsedBadges.swarm.working > 0 || parsedBadges.swarm.total > 0)) {
    const sw = parsedBadges.swarm;
    leftCapsules.push(t.fg(sw.working > 0 ? "accent" : "muted", `◈ swarm:${sw.working > 0 ? sw.working : sw.total}`));
  }
  for (const s of cleanStatuses) {
    leftCapsules.push(s);
  }

  const statusCombined = leftCapsules.join(t.fg("dim", " · "));
  const leftText = statusCombined || t.fg("dim", "ready");
  const pickedHint = pickFooterShortcutHint(
    visibleTuiWidth(leftText),
    safeWidth,
    visibleTuiWidth,
    FOOTER_HINT_CANDIDATES
  );
  const row2 = alignColumns(leftText, t.fg("dim", pickedHint), safeWidth);

  return [row1, row2];
}

/**
 * 未检测到凭据时的紧凑入驻提示（严格保持 2 行以适配轻量布局并兼容现有断言）。
 * @param {{ width?: number, hasCredentials?: boolean, theme?: any }} [options]
 * @returns {string[] | undefined}
 */
export function renderOnboardingWidgetLines({ width = 80, hasCredentials = true, theme } = {}) {
  if (hasCredentials) return undefined;
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(24, Math.floor(width));
  return [
    truncateAnsiWidth(`  ${t.fg("borderMuted", "╭")} ${t.fg("warning", "!")} ${t.bold("尚未检测到模型 API Key / OAuth 凭据")}`, safeWidth),
    truncateAnsiWidth(
      `  ${t.fg("borderMuted", "╰")} ${t.fg("muted", "执行")} ${t.fg("accent", "/login")} ${t.fg("muted", "登录，或运行")} ${t.fg("accent", "equaxis model catalog")} ${t.fg("muted", "查看模型（/equaxis-theme 切换主题）")}`,
      safeWidth
    )
  ];
}

/**
 * 渲染 Equaxis 圆角交互快捷键与斜杠命令速查卡。
 * @param {{ width?: number, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisHelpOverlayLines({ width = 76, theme } = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const inner = Math.max(1, safeWidth - 4);
  const b = (text) => t.fg("borderMuted", text);
  const wrap = (content) => `${b("│")} ${fitCellWidth(content, inner)} ${b("│")}`;
  const rawHead = `${b("╭─")} ${t.fg("accent", "◈")} ${t.bold("Equaxis 交互快捷键与命令速查")} `;
  const titleHead = visibleTuiWidth(rawHead) > safeWidth - 2
    ? truncateAnsiWidth(rawHead, Math.max(4, safeWidth - 2))
    : rawHead;
  const tailFill = Math.max(0, safeWidth - visibleTuiWidth(titleHead) - 2);
  const rows = [
    `${titleHead}${b(`${"─".repeat(tailFill)}─╮`)}`,
    wrap(`${t.fg("accent", "Ctrl+K")} / ${t.fg("accent", "/cmd")}          打开统一中文命令面板（检索并执行全部工作台）`),
    wrap(`${t.fg("accent", "F2")} / ${t.fg("accent", "/config")}           打开可视化 7 大分组设置中心`),
    wrap(`${t.fg("accent", "/models")} / ${t.fg("accent", "/customize")}   管理 7 槽位模型服务商 与 插件/Skills/连接器/Hooks`),
    wrap(`${t.fg("accent", "/theme")} (/equaxis-theme)  实时切换桌面同源 6 套皮肤`),
    wrap(`${t.fg("accent", "/tui")} (/equaxis-tui)      切换标准圆角/极简无框与工具卡片`),
    wrap(`${t.fg("accent", "/mode")} / ${t.fg("accent", "/swarm")} / ${t.fg("accent", "/memory")} 切换 7 档权限 / Swarm 蜂巢 / 记忆检索`),
    wrap(`${t.fg("accent", "/tasks")} / ${t.fg("accent", "/dashboard")}   打开任务进度看板 与 运行时健康体检`),
    wrap(`${t.fg("accent", "/search")} / ${t.fg("accent", "/export")} / ${t.fg("accent", "/rewind")} 全文检索 / 脱敏导出 / 回滚快照`),
    wrap(`${t.fg("accent", "Ctrl+O")} / ${t.fg("accent", "Alt+S")}         展开思考与输出详情 / 暂存恢复草稿`),
    wrap(`${t.fg("accent", "Esc / Ctrl+C")}           中止当前生成 / 退出 CLI（/settings 为基础设置）`),
    b(`├${"─".repeat(safeWidth - 2)}┤`),
    wrap(t.fg("dim", "按 Q / Esc / Enter 关闭此速查卡片")),
    b(`╰${"─".repeat(safeWidth - 2)}╯`)
  ];
  return rows.map((line) => truncateAnsiWidth(line, safeWidth));
}

const THEME_SKIP_FLAGS = ["--no-themes", "--pi-help", "--export", "-h", "--help", "-v", "--version"];

/**
 * 列出主题目录下所有 JSON 主题文件路径（按文件名排序），避免目录与单文件混合传参引发重复冲突。
 * @param {string} themesDir
 * @returns {string[]}
 */
export function listThemeJsonFiles(themesDir) {
  if (!themesDir || !fs.existsSync(themesDir)) return [];
  try {
    return fs
      .readdirSync(themesDir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => path.join(themesDir, name));
  } catch {
    // catch-ok: 读取主题目录失败时安全回退空数组，不阻断启动。
    return [];
  }
}

/**
 * 解析交互式启动时直传给 Pi CLI 的首帧主题参数：
 * 1. 优先尊重命令行 --use-theme / --no-themes；
 * 2. 其次解析环境变量 EQUAXIS_THEME；
 * 3. 若用户 settings.json 已显式保存 "system" 或自定义主题则尊重不覆盖；
 * 4. 仅在无主题设置或仍为旧默认 "dark"/"default" 时注入 configTheme 或 "equaxis-twilight"。
 */
export function resolveCliThemeArgs({
  runtimeRoot = "",
  cliArgs = [],
  loadsEquaxisTui = false,
  isStructuredLaunch = false,
  env = process.env,
  agentDir = "",
  configTheme = ""
} = {}) {
  if (!loadsEquaxisTui || isStructuredLaunch) return [];
  const hasFlag = (flag) => cliArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (THEME_SKIP_FLAGS.some((flag) => hasFlag(flag))) return [];

  if (!runtimeRoot) return [];
  const themesDir = path.join(runtimeRoot, ".pi", "themes");
  const themeFiles = listThemeJsonFiles(themesDir);
  if (themeFiles.length === 0) return [];

  const args = themeFiles.flatMap((filePath) => ["--theme", filePath]);
  if (hasFlag("--use-theme")) return args;

  const rawEnvTheme = String(env?.EQUAXIS_THEME ?? "").trim();
  if (rawEnvTheme) {
    args.push("--use-theme", resolveEquaxisThemeName(rawEnvTheme));
    return args;
  }

  const savedTheme = readSavedPiThemeSetting(agentDir);
  if (savedTheme.toLowerCase() === "system") {
    return args;
  }
  if (!savedTheme || ["dark", "default"].includes(savedTheme.toLowerCase())) {
    const fallbackTheme = configTheme ? resolveEquaxisThemeName(configTheme) : "equaxis-twilight";
    args.push("--use-theme", fallbackTheme);
  }
  return args;
}

/**
 * 判断当前渲染是否处于全屏退出时向主屏转储 transcript 的阶段。
 * @param {any} tui
 * @returns {boolean}
 */
export function isExitTranscriptRender(tui) {
  return Boolean(tui && tui.mode === "regular" && tui.ownsTerminal === false);
}

/**
 * 渲染全屏退出时写入主屏的单行简洁分隔栏，避免将整套交互界面复写进终端历史。
 * @param {{ width?: number, cwd?: string, homeDir?: string, gitBranch?: string | null, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderEquaxisExitDivider({
  width = 80,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  gitBranch = null,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(20, Math.floor(width));
  const dir = formatTuiDirectory(cwd, homeDir);
  const branchText = gitBranch ? ` (${gitBranch})` : "";
  const line = `${t.fg("borderMuted", "─")} ${t.fg("accent", "◈")} ${t.fg("muted", `Equaxis · ${dir}${branchText}`)} ${t.fg("borderMuted", "─")}`;
  return [truncateAnsiWidth(line, safeWidth)];
}

const DEFAULT_STARTUP_LISTING_HEADERS = new Set([
  "[Context]",
  "[Skills]",
  "[Prompts]",
  "[Extensions]",
  "[Themes]"
]);

function readRenderableFirstNonEmptyLine(node) {
  if (!node || typeof node.render !== "function") return null;
  try {
    const rendered = node.render(200);
    if (!Array.isArray(rendered)) return null;
    for (const rawLine of rendered) {
      const cleaned = String(rawLine ?? "").replace(ESC_SEQ_RE, "").trim();
      if (cleaned) return cleaned;
    }
    return "";
  } catch {
    // catch-ok: 读取未知节点文本失败时安全跳过，不影响启动渲染。
    return null;
  }
}

/**
 * 裁剪 Pi 启动期挂载到容器中的静态资源清单（仅移除 [Context]/[Skills]/[Prompts]/[Extensions]/[Themes] 列表及其尾部空行），
 * 完整保留真实警告（如 [Extension issues] / [Skill warnings] / [Theme conflicts]）与自定义 Header。
 * @param {any} rootNode
 * @param {{ headers?: Set<string>, invalidate?: boolean, skipNodes?: Set<any>, inspectedLeaves?: WeakSet<object> }} [options]
 * @returns {boolean}
 */
export function pruneStartupListingNodes(
  rootNode,
  { headers = DEFAULT_STARTUP_LISTING_HEADERS, invalidate = true, skipNodes, inspectedLeaves } = {}
) {
  if (!rootNode || !Array.isArray(rootNode.children)) return false;
  let changed = false;
  let i = 0;
  while (i < rootNode.children.length) {
    const child = rootNode.children[i];
    if (skipNodes?.has(child)) {
      i += 1;
      continue;
    }
    if (Array.isArray(child?.children)) {
      if (pruneStartupListingNodes(child, { headers, invalidate, skipNodes, inspectedLeaves })) {
        changed = true;
      }
      i += 1;
      continue;
    }
    if (child && typeof child === "object" && inspectedLeaves?.has(child)) {
      i += 1;
      continue;
    }
    const firstLine = readRenderableFirstNonEmptyLine(child);
    if (firstLine !== null && headers.has(firstLine)) {
      const nextNode = rootNode.children[i + 1];
      const nextIsBlankLeaf =
        nextNode &&
        !Array.isArray(nextNode?.children) &&
        !skipNodes?.has(nextNode) &&
        readRenderableFirstNonEmptyLine(nextNode) === "";
      const removeCount = nextIsBlankLeaf ? 2 : 1;
      rootNode.children.splice(i, removeCount);
      changed = true;
      continue;
    }
    if (child && typeof child === "object") {
      inspectedLeaves?.add(child);
    }
    i += 1;
  }
  if (invalidate && changed && typeof rootNode.invalidate === "function") {
    rootNode.invalidate();
  }
  return changed;
}
