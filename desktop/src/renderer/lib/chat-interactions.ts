import { selectByLocale, type Locale, type TranslatorFn } from "./i18n";

/**
 * 将对话选区文本格式化为 Markdown 引用块，方便插入 Composer 续写提问。
 */
export function formatQuoteForComposer(rawSelection: string): string {
  const normalized = rawSelection.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const quotedLines = normalized
    .split("\n")
    .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"));
  return `${quotedLines.join("\n")}\n\n`;
}

/**
 * 将选区文本压缩为单行并在超出上限时截断，供右键菜单顶部预览展示。
 */
export function truncateSelectionPreview(rawSelection: string, maxChars = 28): string {
  const collapsed = rawSelection.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 将时间戳格式化为紧凑日期/时间：当日显示 `HH:mm`，跨天显示简短月日（如 `Nov 16` / `11月16日`）。
 */
export function formatCompactMessageDate(
  timestamp: number,
  locale: Locale,
  nowMs: number = Date.now()
): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const d = new Date(timestamp);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const intlLocale = selectByLocale(locale, "zh-CN", "en-US");
  if (sameDay) {
    return new Intl.DateTimeFormat(intlLocale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(d);
  }
  return new Intl.DateTimeFormat(intlLocale, {
    month: "short",
    day: "numeric"
  }).format(d);
}

/**
 * 将历史消息时间戳格式化为相对时间（如 `刚刚` / `3 weeks ago`），悬停可展示精确完整时间。
 */
export function formatRelativeMessageTime(
  timestamp: number,
  t: TranslatorFn,
  nowMs: number = Date.now()
): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSec < 60) {
    return t("ccs.chat.timeJustNow");
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return t("ccs.chat.timeMinutesAgo", { count: diffMin });
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return t("ccs.chat.timeHoursAgo", { count: diffHours });
  }
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) {
    return t("ccs.chat.timeDaysAgo", { count: diffDays });
  }
  const diffWeeks = Math.max(1, Math.floor(diffDays / 7));
  return t("ccs.chat.timeWeeksAgo", { count: diffWeeks });
}

const EXPLICIT_SHELL_LANGUAGES = new Set([
  "bash",
  "sh",
  "shell",
  "zsh",
  "fish",
  "powershell",
  "ps1",
  "pwsh",
  "cmd",
  "bat",
  "console",
  "terminal",
  "shellsession"
]);

const NEUTRAL_LANGUAGES = new Set(["", "text", "txt", "plain", "plaintext"]);

const UNRUNNABLE_OUTPUT_LINE_RE = /^(?:[├└│]──|\s*(?:M|A|D|R|C|U|\?\?|!!)\s+\S|Traceback\s*\(|[\w.]+(?:Error|Exception):\s|File ".*", line \d+)/;

const RUNNABLE_COMMAND_PREFIX_RE =
  /^(?:[$>]\s*)?(?:python3?|node|npm|npx|pnpm|yarn|bun|git|cargo|go|pytest|uv|pip3?|docker|kubectl|make|curl|wget|dotnet|bash|sh|pwsh|powershell|equaxis|claude|codex|rustc|tsc|vite|eslint|vitest|ctest|cmake|gradle|mvn|\.\/|\.\\)/i;

/**
 * 判定代码块是否为可在内置终端执行的安全命令片段：
 * 排除目录树、Git 状态列表、异常堆栈与非 Shell 代码块。
 */
export function isRunnableShellCodeBlock(language: string | undefined, code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length === 0) return false;

  if (lines.some((line) => UNRUNNABLE_OUTPUT_LINE_RE.test(line))) {
    return false;
  }

  const normalizedLang = (language ?? "").trim().toLowerCase();
  if (EXPLICIT_SHELL_LANGUAGES.has(normalizedLang)) {
    return lines.length <= 12;
  }

  if (NEUTRAL_LANGUAGES.has(normalizedLang)) {
    return lines.length <= 3 && lines.every((line) => RUNNABLE_COMMAND_PREFIX_RE.test(line));
  }

  return false;
}

/**
 * 清洗待发送给终端 PTY 的命令文本：去掉前导提示符（`$ ` / `> `）并规整换行符。
 */
export function sanitizeRunnableCommand(code: string): string {
  return code
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim().replace(/^[$>]\s+/, ""))
    .filter((line) => line.length > 0)
    .join("; ");
}

/**
 * 计算浮层或右键菜单的视口防溢出坐标。
 */
export function clampFloatingPosition(
  anchor: { x: number; y: number },
  box: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 12
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewport.width - box.width - margin);
  const maxTop = Math.max(margin, viewport.height - box.height - margin);
  const left = Math.min(Math.max(anchor.x, margin), maxLeft);
  const top = Math.min(Math.max(anchor.y, margin), maxTop);
  return { left, top };
}
