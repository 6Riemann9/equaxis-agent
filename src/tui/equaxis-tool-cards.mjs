/**
 * Equaxis 无脏底色紧凑工具卡片纯视图渲染模块。
 * 通过 Pi 1.8.0 `pi.registerToolRenderer` (`renderShell: "self"`) 接管高频核心工具，
 * 彻底移除整块深色涂鸦背景与冗长原始输出，采用极简引导线卡片与行内 Diff 高亮。
 * 注：本模块仅负责只读展示，不注册或替换任何工具的 execute()，100% 保护 sandbox 5 层执行安全。
 */
import os from "node:os";
import path from "node:path";
import { defaultThemeAdapter, formatTuiDirectory, truncateAnsiWidth, wrapAnsiWidth } from "./equaxis-tui-view.mjs";

/** 默认美化渲染的内置/Equaxis 工具集合 */
export const EQUAXIS_STYLED_TOOLS = new Set([
  "bash",
  "powershell",
  "read",
  "edit",
  "write",
  "multi_edit",
  "grep",
  "grep_batch",
  "find",
  "ls",
  "todo_write",
  "task_update",
  "task_list",
  "swarm",
  "post_message",
  "read_board"
]);

function shortPath(rawPath, cwd = "") {
  const p = String(rawPath ?? "").trim();
  if (!p) return "";
  if (!path.isAbsolute(p)) {
    return p.replace(/\\/g, "/");
  }
  if (cwd) {
    const rel = path.relative(cwd, p).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && rel.length < p.length) return rel;
  }
  return formatTuiDirectory(p, os.homedir());
}

/** 格式化工具执行耗时为人类易读短标签。 */
export function formatToolDuration(durationMs) {
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s`;
}

function summarizeToolArgs(toolName, args = {}, cwd = "") {
  const safe = args && typeof args === "object" ? args : {};
  switch (toolName) {
    case "bash":
    case "powershell": {
      const cmd = String(safe.command ?? "").replace(/\s+/g, " ").trim();
      return cmd ? truncateAnsiWidth(cmd, 68) : "";
    }
    case "read": {
      const file = shortPath(safe.path ?? safe.filePath, cwd);
      const range = [];
      if (safe.offset !== undefined) range.push(`L${safe.offset}`);
      if (safe.limit !== undefined) range.push(`+${safe.limit}`);
      return `${file}${range.length ? ` (${range.join("")})` : ""}`;
    }
    case "edit":
    case "write":
      return shortPath(safe.path ?? safe.filePath, cwd);
    case "multi_edit": {
      const file = shortPath(safe.path ?? safe.filePath, cwd);
      const count = Array.isArray(safe.edits) ? safe.edits.length : 0;
      return count > 0 ? `${file} · ${count} edits` : file;
    }
    case "grep": {
      const pat = safe.pattern ? `/${safe.pattern}/` : "";
      const target = safe.path ? ` in ${shortPath(safe.path, cwd)}` : "";
      return `${pat}${target}`;
    }
    case "grep_batch": {
      const count = Array.isArray(safe.queries) ? safe.queries.length : 0;
      const preview = Array.isArray(safe.queries)
        ? safe.queries.slice(0, 3).map((q) => q?.pattern).filter(Boolean).join(", ")
        : "";
      return count > 0 ? `${count} queries${preview ? ` (${truncateAnsiWidth(preview, 44)})` : ""}` : "批量内容搜索";
    }
    case "find":
    case "ls": {
      const loc = shortPath(safe.path || ".", cwd);
      return safe.pattern ? `${safe.pattern} in ${loc}` : loc;
    }
    case "todo_write": {
      const items = Array.isArray(safe.todos) ? safe.todos : Array.isArray(safe.items) ? safe.items : [];
      return items.length > 0 ? `${items.length} 项任务` : "更新待办";
    }
    case "task_update":
      return [safe.id ? `#${safe.id}` : "", safe.status ? `→ ${safe.status}` : ""].filter(Boolean).join(" ");
    case "task_list":
      return safe.status ? `filter=${safe.status}` : "查看任务图";
    case "swarm":
      return [safe.action ?? "", safe.name ? `@${safe.name}` : ""].filter(Boolean).join(" ");
    case "post_message":
      return safe.text ? truncateAnsiWidth(String(safe.text).replace(/\s+/g, " "), 48) : "公告板消息";
    case "read_board":
      return safe.status ? "成员花名册" : safe.since !== undefined ? `since #${safe.since}` : "最新消息";
    default:
      return "";
  }
}

/**
 * 渲染紧凑无脏底色工具调用标题行（返回行数组，支持在独立单测验证不溢出）。
 */
export function renderToolCallLines({
  toolName,
  args = {},
  cwd = "",
  width = 88,
  isPartial = false,
  isError = false,
  executionStarted = false,
  durationMs,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(24, Math.floor(width));

  let icon;
  let statusBadge = "";
  if (isPartial || !executionStarted) {
    icon = t.fg(executionStarted ? "warning" : "accent", "◌");
    statusBadge = executionStarted ? t.fg("warning", "执行中…") : t.fg("dim", "准备中…");
  } else if (isError) {
    icon = t.fg("error", "✗");
    const dur = formatToolDuration(durationMs);
    statusBadge = dur ? t.fg("error", `失败 · ${dur}`) : t.fg("error", "失败");
  } else {
    icon = t.fg("success", "✓");
    const dur = formatToolDuration(durationMs);
    statusBadge = dur ? t.fg("dim", dur) : "";
  }

  const label = toolName === "bash" ? "$" : toolName === "powershell" ? "PS>" : String(toolName ?? "tool");
  const summary = summarizeToolArgs(toolName, args, cwd);
  const head = `${t.fg("borderMuted", "╭─")} ${icon} ${t.bold(t.fg("toolTitle", label))}${summary ? `  ${t.fg("accent", summary)}` : ""}`;
  const full = statusBadge ? `${head} ${t.fg("dim", "·")} ${statusBadge}` : head;
  return [truncateAnsiWidth(full, safeWidth)];
}

function extractResultText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function countDiffChanges(diffText) {
  const lines = String(diffText ?? "").split(/\r?\n/);
  let additions = 0;
  let removals = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removals += 1;
  }
  return { lines, additions, removals };
}

function formatResultBodyLines({
  toolName,
  result,
  expanded = false,
  isPartial = false,
  isError = false,
  expandHint = "Ctrl+O 展开",
  theme
}) {
  const t = defaultThemeAdapter(theme);
  if (isPartial) {
    const partialText = extractResultText(result).trim();
    if (!partialText) return [t.fg("dim", "正在接收输出…")];
    const tail = partialText.split(/\r?\n/).filter((l) => l.trim()).slice(-3);
    return tail.map((l) => t.fg("toolOutput", l));
  }

  const output = extractResultText(result);
  const details = result?.details && typeof result.details === "object" ? result.details : {};
  const blocks = Array.isArray(result?.content) ? result.content : [];

  if (toolName === "read") {
    if (blocks[0]?.type === "image") {
      return [t.fg("success", "✓ 已载入图片资源")];
    }
    if (isError || output.startsWith("Error")) {
      return [t.fg("error", output.split(/\r?\n/)[0] || "读取失败")];
    }
    const allLines = output ? output.split(/\r?\n/) : [];
    const truncInfo = details?.truncation?.truncated
      ? t.fg("warning", ` (已截断，共 ${details.truncation.totalLines ?? "?"} 行)`)
      : "";
    const out = [`${t.fg("success", `${allLines.length} lines`)}${truncInfo}${!expanded && allLines.length > 0 ? t.fg("dim", ` · ${expandHint}`) : ""}`];
    if (expanded && allLines.length > 0) {
      const preview = allLines.slice(0, 40);
      for (const line of preview) out.push(t.fg("toolOutput", line));
      if (allLines.length > 40) out.push(t.fg("dim", `… 还有 ${allLines.length - 40} 行`));
    }
    return out;
  }

  if (toolName === "edit" || toolName === "multi_edit") {
    if (isError || output.startsWith("Error")) {
      return [t.fg("error", output.split(/\r?\n/)[0] || "编辑失败")];
    }
    const diffText = typeof details?.diff === "string" ? details.diff : "";
    if (!diffText) {
      const first = output.split(/\r?\n/).find((l) => l.trim()) || "已应用编辑";
      return [t.fg("success", first)];
    }
    const { lines: diffLines, additions, removals } = countDiffChanges(diffText);
    const statLine = `${t.fg("toolDiffAdded", `+${additions}`)} ${t.fg("dim", "/")} ${t.fg("toolDiffRemoved", `-${removals}`)}`;
    const nonMetaLines = diffLines.filter((l) => !l.startsWith("---") && !l.startsWith("+++") && l.length > 0);
    const maxPreview = expanded ? 100 : 4;
    const shown = (expanded ? diffLines : nonMetaLines).slice(0, maxPreview);
    const hintSuffix = !expanded && nonMetaLines.length > maxPreview ? t.fg("dim", `  (${nonMetaLines.length - maxPreview} 更多变更 · ${expandHint})`) : "";
    const out = [`${statLine}${hintSuffix}`];
    for (const line of shown) {
      if (line.startsWith("+") && !line.startsWith("+++")) out.push(t.fg("toolDiffAdded", line));
      else if (line.startsWith("-") && !line.startsWith("---")) out.push(t.fg("toolDiffRemoved", line));
      else if (line.startsWith("@@")) out.push(t.fg("mdLink", line));
      else out.push(t.fg("toolDiffContext", line));
    }
    if (expanded && diffLines.length > maxPreview) {
      out.push(t.fg("dim", `… 还有 ${diffLines.length - maxPreview} 行 diff`));
    }
    return out;
  }

  if (toolName === "write") {
    if (isError || output.startsWith("Error")) {
      return [t.fg("error", output.split(/\r?\n/)[0] || "写入失败")];
    }
    return [t.fg("success", output.split(/\r?\n/)[0] || "已写入文件")];
  }

  if (toolName === "bash" || toolName === "powershell") {
    const exitMatch = output.match(/exit code:\s*(\d+)/i);
    const exitCode = details?.exitCode ?? (exitMatch ? Number(exitMatch[1]) : isError ? 1 : 0);
    const rawLines = output ? output.split(/\r?\n/).filter((l) => l.trim().length > 0) : [];
    const ok = Number(exitCode) === 0 && !isError;
    const badge = ok ? t.fg("success", "exit 0") : t.fg("error", `exit ${exitCode}`);
    const countLabel = t.fg("dim", `(${rawLines.length} 行输出)`);
    const maxRows = expanded ? 120 : ok ? 3 : 8;
    const slice = expanded ? rawLines.slice(0, maxRows) : rawLines.slice(-maxRows);
    const hidden = rawLines.length - slice.length;
    const out = [
      `${badge} ${countLabel}${hidden > 0 && !expanded ? t.fg("dim", ` · 省略前 ${hidden} 行 · ${expandHint}`) : ""}`
    ];
    for (const line of slice) {
      out.push(t.fg(ok ? "toolOutput" : "warning", line));
    }
    if (expanded && rawLines.length > maxRows) {
      out.push(t.fg("dim", `… 还有 ${rawLines.length - maxRows} 行`));
    }
    return out;
  }

  if (toolName === "grep" || toolName === "grep_batch" || toolName === "find" || toolName === "ls") {
    if (isError) return [t.fg("error", output.split(/\r?\n/)[0] || "检索失败")];
    const lines = output ? output.split(/\r?\n/).filter((l) => l.trim().length > 0) : [];
    if (lines.length === 0) return [t.fg("dim", "无匹配结果")];
    const maxRows = expanded ? 60 : 4;
    const out = [
      `${t.fg("success", `${lines.length} 条结果`)}${!expanded && lines.length > maxRows ? t.fg("dim", ` · ${expandHint}`) : ""}`
    ];
    for (const line of lines.slice(0, maxRows)) {
      out.push(t.fg("toolOutput", line));
    }
    return out;
  }

  // Todos / Swarm 工具优先读取简洁首行，剥离大块 JSON 噪声
  const cleanLines = output
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (cleanLines.length === 0) {
    return [t.fg(isError ? "error" : "success", isError ? "执行异常" : "已完成")];
  }
  const limit = expanded ? 30 : 3;
  const shown = cleanLines.slice(0, limit).map((l) => t.fg(isError ? "error" : "toolOutput", l));
  if (!expanded && cleanLines.length > limit) {
    shown.push(t.fg("dim", `… 还有 ${cleanLines.length - limit} 行 · ${expandHint}`));
  }
  return shown;
}

/**
 * 渲染无脏背景、带柔和竖线与圆角收口的工具执行结果行数组。
 */
export function renderToolResultLines({
  toolName,
  result,
  expanded = false,
  isPartial = false,
  isError = false,
  width = 88,
  expandHint = "Ctrl+O 展开",
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(24, Math.floor(width));
  const body = formatResultBodyLines({
    toolName,
    result,
    expanded,
    isPartial,
    isError,
    expandHint,
    theme: t
  });
  const prefixMid = t.fg("borderMuted", "  │ ");
  const prefixEnd = t.fg("borderMuted", "  ╰─ ");
  if (expanded) {
    const innerLimit = Math.max(12, safeWidth - 4);
    const wrappedBody = [];
    for (const rawLine of body) {
      const wrapped = wrapAnsiWidth(rawLine, innerLimit);
      if (wrapped.length === 0) wrappedBody.push("");
      else wrappedBody.push(...wrapped);
    }
    return wrappedBody.map((line, idx) => {
      const prefix = idx === wrappedBody.length - 1 ? prefixEnd : prefixMid;
      return truncateAnsiWidth(`${prefix}${line}`, safeWidth);
    });
  }
  return body.map((line, idx) => {
    const prefix = idx === body.length - 1 ? prefixEnd : prefixMid;
    return truncateAnsiWidth(`${prefix}${line}`, safeWidth);
  });
}

function createResponsiveLineComponent(buildLines) {
  let cachedWidth;
  let cachedLines;
  return {
    invalidate() {
      cachedWidth = undefined;
      cachedLines = undefined;
    },
    render(width) {
      if (cachedLines && cachedWidth === width) return cachedLines;
      cachedWidth = width;
      cachedLines = buildLines(width);
      return cachedLines;
    }
  };
}

/**
 * 构建供 Pi 1.8.0 `pi.registerToolRenderer` 使用的解析器，完全复用原工具执行器与沙箱边界。
 * 返回组件按传入终端宽度实时适配并在 invalidate() 时失效缓存，不造成固定宽度硬折行。
 * @param {() => boolean} isEnabled
 * @returns {(toolName: string, next: () => any) => any}
 */
export function createEquaxisToolRendererResolver(isEnabled) {
  return (toolName, next) => {
    if (!isEnabled() || !EQUAXIS_STYLED_TOOLS.has(toolName)) {
      return next();
    }
    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        return createResponsiveLineComponent((width) =>
          renderToolCallLines({
            toolName,
            args,
            cwd: context.cwd,
            width,
            isPartial: context.isPartial,
            isError: context.isError,
            executionStarted: context.executionStarted,
            durationMs: context.durationMs,
            theme
          })
        );
      },
      renderResult(result, options, theme, context) {
        const hint = typeof context.keyText === "function" ? `${context.keyText("app.tools.expand") || "Ctrl+O"} 展开` : "Ctrl+O 展开";
        return createResponsiveLineComponent((width) =>
          renderToolResultLines({
            toolName,
            result,
            expanded: options.expanded,
            isPartial: options.isPartial,
            isError: context.isError,
            width,
            expandHint: hint,
            theme
          })
        );
      }
    };
  };
}
