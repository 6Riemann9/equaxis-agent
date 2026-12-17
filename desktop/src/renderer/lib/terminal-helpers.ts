import type { BrandThemeId } from "@shared/protocol";

export type TerminalShellId = "" | "pwsh" | "powershell" | "cmd" | "git-bash";

export interface TerminalShellOption {
  value: TerminalShellId;
  label: string;
  labelZh: string;
}

/** 集成终端可选 Shell 列表（内置自动探测 + Windows/跨平台常用别名） */
export const TERMINAL_SHELL_OPTIONS: readonly TerminalShellOption[] = [
  { value: "", label: "Auto (Default)", labelZh: "自动（默认）" },
  { value: "pwsh", label: "PowerShell 7 (pwsh)", labelZh: "PowerShell 7 (pwsh)" },
  { value: "powershell", label: "Windows PowerShell", labelZh: "Windows PowerShell" },
  { value: "cmd", label: "Command Prompt (cmd)", labelZh: "命令提示符 (cmd)" },
  { value: "git-bash", label: "Git Bash", labelZh: "Git Bash" }
] as const;

export interface TerminalPrefs {
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  copyOnSelect: boolean;
  scrollback: 1000 | 4000 | 10000 | 25000;
  defaultShell: TerminalShellId;
}

export const TERMINAL_PREFS_KEY = "equaxis.desktop.terminalPrefs.v1";

export const DEFAULT_TERMINAL_PREFS: TerminalPrefs = {
  cursorStyle: "block",
  cursorBlink: true,
  copyOnSelect: false,
  scrollback: 4000,
  defaultShell: ""
};

export interface TerminalKeyEventLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  type?: string;
}

export type TerminalKeyAction = "copy" | "paste" | "passthrough" | "noop";
export type WindowsTerminalKeyAction = TerminalKeyAction;
export type TerminalPlatform = "win32" | "darwin" | "linux" | (string & {});

const VALID_SHELL_IDS = new Set<string>(TERMINAL_SHELL_OPTIONS.map((item) => item.value));

function normalizeTerminalPlatform(platform: string): "win32" | "darwin" | "linux" {
  const normalized = platform.trim().toLowerCase();
  if (normalized === "win32" || normalized.startsWith("win")) return "win32";
  if (normalized === "darwin" || normalized.includes("mac")) return "darwin";
  return "linux";
}

const OBSIDIAN_XTERM_THEME = {
  background: "#191B20",
  foreground: "#ECE9E2",
  cursor: "#7DCFB6",
  cursorAccent: "#191B20",
  selectionBackground: "rgba(125, 207, 182, 0.22)",
  black: "#16181D",
  red: "#EE8488",
  green: "#5CD6A8",
  yellow: "#E8B86D",
  blue: "#8AB4E8",
  magenta: "#C49BF8",
  cyan: "#7DCFB6",
  white: "#ECE9E2",
  brightBlack: "#828A9E",
  brightRed: "#F9B2B5",
  brightGreen: "#86E6C3",
  brightYellow: "#F5D08A",
  brightBlue: "#A6C8F2",
  brightMagenta: "#D7B8FB",
  brightCyan: "#9CE0CC",
  brightWhite: "#FAF8F3"
};

const CELADON_XTERM_THEME = {
  background: "#FBFCFD",
  foreground: "#16222E",
  cursor: "#2E6485",
  cursorAccent: "#FBFCFD",
  selectionBackground: "rgba(46, 100, 133, 0.20)",
  black: "#16222E",
  red: "#B83B2D",
  green: "#2B7A62",
  yellow: "#9E6514",
  blue: "#2E6485",
  magenta: "#7C3AED",
  cyan: "#3A6E8C",
  white: "#E5ECF0",
  brightBlack: "#5E7284",
  brightRed: "#C44536",
  brightGreen: "#30A46C",
  brightYellow: "#B45309",
  brightBlue: "#24526E",
  brightMagenta: "#9333EA",
  brightCyan: "#2E6485",
  brightWhite: "#FFFFFF"
};

const ATELIER_XTERM_THEME = {
  background: "#F7F5EF",
  foreground: "#1B1916",
  cursor: "#C85A32",
  cursorAccent: "#F7F5EF",
  selectionBackground: "rgba(200, 90, 50, 0.18)",
  black: "#1B1916",
  red: "#B94227",
  green: "#2E7D5B",
  yellow: "#9C5B0A",
  blue: "#376D96",
  magenta: "#8B5CF6",
  cyan: "#376D96",
  white: "#EBE8E0",
  brightBlack: "#766E63",
  brightRed: "#C85A32",
  brightGreen: "#2E7D5B",
  brightYellow: "#B45309",
  brightBlue: "#2E6485",
  brightMagenta: "#9333EA",
  brightCyan: "#2E7D5B",
  brightWhite: "#FCFBF8"
};

/** 根据品牌主题返回 xterm 配色表。 */
export function getXtermTheme(brandTheme: BrandThemeId) {
  if (brandTheme === "celadon") return CELADON_XTERM_THEME;
  if (brandTheme === "atelier") return ATELIER_XTERM_THEME;
  return OBSIDIAN_XTERM_THEME;
}

/** 结合客户端接口与浏览器 User-Agent 解析当前运行平台标识。 */
export function resolveTerminalPlatform(apiPlatform?: string): "win32" | "darwin" | "linux" {
  if (apiPlatform && apiPlatform.trim()) {
    return normalizeTerminalPlatform(apiPlatform);
  }
  if (typeof navigator !== "undefined") {
    if (/win/i.test(navigator.userAgent)) return "win32";
    if (/mac/i.test(navigator.userAgent)) return "darwin";
  }
  return "linux";
}

/** 返回贴合操作系统的终端复制/粘贴快捷键展示文案。 */
export function getTerminalShortcutLabels(platform: TerminalPlatform = "linux"): {
  copy: string;
  paste: string;
} {
  const resolved = normalizeTerminalPlatform(platform);
  if (resolved === "darwin") {
    return { copy: "⌘+C", paste: "⌘+V" };
  }
  if (resolved === "win32") {
    return { copy: "Ctrl+C", paste: "Ctrl+V" };
  }
  return { copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V" };
}

/** 规范化终端默认 Shell 偏好，非白名单值回退为空字符串（自动选择）。 */
export function normalizeTerminalShell(raw: unknown): TerminalShellId {
  if (typeof raw !== "string") return "";
  const normalized = raw.trim().toLowerCase();
  return VALID_SHELL_IDS.has(normalized) ? (normalized as TerminalShellId) : "";
}

const REPLAY_CURSOR_JUMP_SENTINEL = "\u0002";
const syncedPtySizes = new Map<string, { cols: number; rows: number }>();

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface TerminalBufferLike {
  readonly length: number;
  getLine(y: number): TerminalBufferLineLike | undefined;
}

interface TerminalReplaySnapshotEntry {
  text: string;
  savedCursor: number;
}

const terminalReplaySnapshots = new Map<string, TerminalReplaySnapshotEntry>();

/**
 * 清理独立 DSR/CPR 探测序列并仅折叠同一物理行内因 `\x1b[row;1H` / `\x9b row;1H` 反复重绘导致的重复片段，
 * 严格禁止跨越换行、C1 控制序列或其他行光标定位指令（以免误删其他行文本）。
 */
export function collapseSameRowConptyRedraw(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/(?:\u001b\[|\u009b)(?:\??6n|\d+;\d+R)/g, "")
    .replace(
      /(?:\u001b\[|\u009b)(\d+);1[Hf](?:[^\r\n\u001b\u009b]|(?:\u001b\[|\u009b)(?:[0-9;]*[mKCDG]|\1(?:;\d+)?[Hf]))*?(?=(?:\u001b\[|\u009b)\1;1[Hf])/g,
      ""
    );
}

/**
 * 线性状态机识别跨物理行定位（`H/f/d`）、清屏（`2J/3J`）与相对垂直行移动（`A/B/E/F`，含省略参数默认 1），
 * 在换行推进递增物理行号（严禁清零 `currentRow`），插入 `\u0002` 物理行分隔哨兵；
 * 同行或行首首次定位不插入额外空行，保持 PSReadLine 行内重绘紧凑语义。
 */
function markCrossRowCursorJumps(input: string): string {
  if (!input) return "";
  let currentRow: number | null = null;
  let lineHasVisibleContent = false;
  let crossedNewline = false;
  let out = "";
  let lastIndex = 0;

  const tokenRe = /(\r?\n)|(?:\u001b\[|\u009b)([0-9;?<>!=]*)([ -/]*)([@-~])/g;
  const markPlainSegment = (plain: string): void => {
    if (!plain) return;
    if (/[^\r\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(plain)) {
      lineHasVisibleContent = true;
    }
    out += plain;
  };

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(input)) !== null) {
    markPlainSegment(input.slice(lastIndex, m.index));
    lastIndex = tokenRe.lastIndex;

    const newline = m[1];
    if (newline !== undefined) {
      if (currentRow !== null) {
        currentRow += 1;
      } else {
        // 即使前导换行前无可见内容，也说明后续输出已不在初始行，防止后续 H/f/d 跳过跨行边界
        crossedNewline = true;
      }
      lineHasVisibleContent = false;
      out += newline;
      continue;
    }

    const rawParams = m[2] ?? "";
    const inter = m[3] ?? "";
    const finalByte = m[4] ?? "";
    const isPrivateOrInter = Boolean(inter) || /[?<>!=]/.test(rawParams);

    if (!isPrivateOrInter && finalByte === "J" && (rawParams === "2" || rawParams === "3")) {
      if (lineHasVisibleContent || currentRow !== null) {
        out += REPLAY_CURSOR_JUMP_SENTINEL;
      }
      currentRow = null;
      lineHasVisibleContent = false;
      crossedNewline = false;
      continue;
    }

    if (!isPrivateOrInter && (finalByte === "H" || finalByte === "f" || finalByte === "d")) {
      const rowToken = finalByte === "d" ? rawParams : (rawParams.split(";", 1)[0] ?? "");
      const parsedRow = rowToken === "" ? 1 : Number(rowToken);
      const nextRow = Number.isFinite(parsedRow) ? (parsedRow <= 0 ? 1 : Math.floor(parsedRow)) : 1;
      const crossedRow =
        (currentRow !== null && nextRow !== currentRow) ||
        (currentRow === null && crossedNewline && lineHasVisibleContent);
      currentRow = nextRow;
      crossedNewline = false;
      if (crossedRow) {
        out += REPLAY_CURSOR_JUMP_SENTINEL;
        lineHasVisibleContent = false;
      }
      continue;
    }

    if (
      !isPrivateOrInter &&
      (finalByte === "A" || finalByte === "B" || finalByte === "E" || finalByte === "F")
    ) {
      const parsedStep = rawParams === "" ? 1 : Number(rawParams);
      const step = Number.isFinite(parsedStep) ? (parsedStep <= 0 ? 1 : Math.floor(parsedStep)) : 1;
      const delta = finalByte === "A" || finalByte === "F" ? -step : step;
      if (currentRow !== null) {
        currentRow = Math.max(1, currentRow + delta);
      }
      if (lineHasVisibleContent || currentRow !== null) {
        out += REPLAY_CURSOR_JUMP_SENTINEL;
        lineHasVisibleContent = false;
      }
      continue;
    }

    out += m[0];
  }

  markPlainSegment(input.slice(lastIndex));
  return out;
}

function hasVisibleTerminalText(segment: string): boolean {
  if (!segment) return false;
  const plain = segment
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
    .replace(/\u009d[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c|$)/g, "")
    .replace(/\u001b[PX^_][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
    .replace(/\u001b[()*+][0-9A-Za-z]/g, "")
    .replace(/(?:\u001b\[|\u009b)[0-9;?<>!=]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_=>78c]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return plain.length > 0;
}

function mergeCarriageReturnSegments(physicalLine: string): string {
  if (!physicalLine.includes("\r")) return physicalLine;
  const segments = physicalLine.split("\r");
  let current = segments[0] ?? "";
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i] ?? "";
    if (hasVisibleTerminalText(seg)) {
      current = seg;
    } else if (seg) {
      current += seg;
    }
  }
  return current;
}

/**
 * 按物理行与 `\r` 分段状态机收敛跨行边界：
 * - `\r` 分片仅在剥离 ANSI CSI/SGR 控制码后仍含可见字符时覆写当前物理行，纯 SGR/控制码只追加样式不抹除前文；
 * - `\u0002` 仅在当前物理行已有可见正文时换出 `\r\n`，避免行首纯控制码后产生多余空行。
 */
function applyCursorJumpLineBoundaries(text: string): string {
  if (!text) return "";
  const boundaryRe = /(\r?\n|\u0002+)/g;
  let out = "";
  let pendingLine = "";
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = boundaryRe.exec(text)) !== null) {
    const rawChunk = text.slice(lastIndex, m.index);
    lastIndex = boundaryRe.lastIndex;
    if (rawChunk) {
      pendingLine += mergeCarriageReturnSegments(rawChunk);
    }

    const boundary = m[1] ?? "";
    if (boundary.charCodeAt(0) === 0x02) {
      if (hasVisibleTerminalText(pendingLine)) {
        out += `${pendingLine}\r\n`;
        pendingLine = "";
      }
    } else {
      out += `${pendingLine}${boundary}`;
      pendingLine = "";
    }
  }

  const tail = text.slice(lastIndex);
  if (tail) {
    pendingLine += mergeCarriageReturnSegments(tail);
  }
  return out + pendingLine;
}

/**
 * 清理历史输出回放缓冲中的 ConPTY 噪点：
 * - 移除 OSC（`\x1b]...\x07` / `\x1b]...\x1b\\`）与 DCS/PM/APC 控制串；
 * - 识别全屏清屏、行跳转（`\x1b[2J`、`\x1b[nE/F`）与跨行光标定位（`row1 !== row2` 的 `H/f`），建立 `\u0002` 物理行边界防孤立 `\r` 跨行误擦，并保持首次或同行定位不膨胀；
 * - 移除 DSR 查询、CPR 光标报告、私有模式设置序列与其它非 SGR CSI 序列（兼容 ESC [ 与 C1 \x9b）；
 * - 保留可读文本与常用 SGR 颜色序列（`\x1b[...m`），折叠 3 个以上连续空行并裁去末尾连续多余空行。
 */
export function sanitizeTerminalReplayOutput(raw: string): string {
  if (!raw) return "";
  const collapsedRowRedraw = collapseSameRowConptyRedraw(raw)
    .replace(/[\u0000\u0002]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
    .replace(/\u009d[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c|$)/g, "")
    .replace(/\u001b[PX^_][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
    .replace(/\u001b[()*+][0-9A-Za-z]/g, "");
  const marked = markCrossRowCursorJumps(collapsedRowRedraw)
    .replace(/\u001b\[[0-9;?<>!=]*[ -/]*(?:[@-ln-~]|$)/g, "")
    .replace(/\u009b[0-9;?<>!=]*[ -/]*(?:[@-ln-~]|$)/g, "")
    .replace(/\u001b[@-Z\\-_=>78c]/g, "")
    .replace(/[\u0000\u0007]/g, "")
    .replace(/\u001b(?!\[[0-9;]*m)/g, "");
  return applyCursorJumpLineBoundaries(marked)
    .replace(/(?:[ \t]*\r?\n){3,}/g, "\r\n\r\n")
    .replace(/(?:[ \t]*\r?\n){2,}$/, "");
}

/**
 * 从 xterm `buffer.active` 提取整洁的逻辑行快照：
 * - 合并 `isWrapped` 折行；
 * - 剥离前导与末尾所有空行/纯空白行，并将正文内部连续 2 行以上纯空白行折叠为最多 1 个空行；
 * - 截取最后 `maxLines` 行并以 `\r\n` 连接。
 */
export function extractTerminalBufferSnapshot(
  buffer: TerminalBufferLike | null | undefined,
  maxLines = 300
): string {
  if (!buffer || buffer.length <= 0) return "";
  const rawLines: string[] = [];
  for (let i = 0; i < buffer.length; i += 1) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && rawLines.length > 0) {
      rawLines[rawLines.length - 1] += text;
    } else {
      rawLines.push(text);
    }
  }
  const logicalLines: string[] = [];
  let blankRun = 0;
  for (const rawLine of rawLines) {
    if (rawLine.trim().length === 0) {
      blankRun += 1;
      if (blankRun <= 1 && logicalLines.length > 0) {
        logicalLines.push("");
      }
    } else {
      blankRun = 0;
      logicalLines.push(rawLine);
    }
  }
  while (logicalLines.length > 0 && logicalLines[logicalLines.length - 1]!.trim().length === 0) {
    logicalLines.pop();
  }
  if (logicalLines.length === 0) return "";
  const limit = Math.max(1, Math.floor(maxLines));
  const sliced = logicalLines.slice(-limit);
  while (sliced.length > 0 && sliced[0]!.trim().length === 0) {
    sliced.shift();
  }
  return sliced.join("\r\n");
}

/** 缓存指定终端标签页卸载前的屏幕缓冲快照及其对应的单调输出游标。 */
export function saveTerminalReplaySnapshot(
  tabId: string,
  text: string,
  savedCursor: number
): void {
  if (!tabId) return;
  const normalizedCursor =
    Number.isFinite(savedCursor) && savedCursor > 0 ? Math.floor(savedCursor) : 0;
  terminalReplaySnapshots.set(tabId, { text, savedCursor: normalizedCursor });
}

/** 检查指定终端标签页是否已有已保存的缓冲回放快照。 */
export function hasTerminalReplaySnapshot(tabId: string): boolean {
  return terminalReplaySnapshots.has(tabId);
}

/** 读取指定标签页回放快照，并结合单调输出游标（或兼容长度）无损追回卸载期间新增输出。 */
export function readTerminalReplaySnapshot(
  tabId: string,
  currentRecentOutput = "",
  currentOutputCursor?: number
): string {
  const entry = terminalReplaySnapshots.get(tabId);
  if (!entry) return "";
  let result = entry.text;
  let rawDelta = "";
  if (typeof currentOutputCursor === "number" && Number.isFinite(currentOutputCursor)) {
    const deltaLen = Math.max(0, Math.floor(currentOutputCursor) - entry.savedCursor);
    const takeLen = Math.min(deltaLen, currentRecentOutput.length);
    if (takeLen > 0) {
      rawDelta = currentRecentOutput.slice(currentRecentOutput.length - takeLen);
    }
  } else if (currentRecentOutput.length > entry.savedCursor) {
    rawDelta = currentRecentOutput.slice(entry.savedCursor);
  }
  if (rawDelta) {
    const cleanedDelta = sanitizeTerminalReplayOutput(rawDelta).replace(/(?:[ \t]*\r?\n)+$/, "");
    if (cleanedDelta.trim().length > 0) {
      const normalizedDelta = cleanedDelta.replace(/\r?\n/g, "\r\n");
      if (!result) {
        result = normalizedDelta.replace(/^(?:[ \t]*\r?\n)+/, "");
      } else if (/^\r?\n/.test(normalizedDelta)) {
        result = `${result}${normalizedDelta}`;
      } else {
        result = `${result}\r\n${normalizedDelta}`;
      }
    }
  }
  return result;
}

/** 清理单个标签页的终端回放快照缓存（清屏或重置时调用）。 */
export function clearTerminalReplaySnapshot(tabId: string): void {
  terminalReplaySnapshots.delete(tabId);
}

/** 仅保留活跃标签页对应的终端回放快照，释放已关闭标签页的内存引用。 */
export function pruneTerminalReplaySnapshots(activeTabIds: Iterable<string>): void {
  const activeSet = activeTabIds instanceof Set ? activeTabIds : new Set(activeTabIds);
  for (const key of terminalReplaySnapshots.keys()) {
    if (!activeSet.has(key)) {
      terminalReplaySnapshots.delete(key);
    }
  }
}

/** 剥离 ConPTY 在恢复/重绘窗口内发出的清屏序列、跨行定位（保留物理行边界）、DSR 与 CPR，兼容 ESC [ 与 C1 \x9b 并保留 SGR 颜色码与普通文本。 */
export function stripConptyReplayClear(text: string): string {
  if (!text) return "";
  const marked = markCrossRowCursorJumps(text.replace(/\u0002/g, "")).replace(
    /(?:\u001b\[|\u009b)(?:[0-3]?J|(?:\d+(?:;\d+)?)?[Hf]|(?:\d*)?[ABEFd]|\??6n|\d+;\d+R)/g,
    ""
  );
  return applyCursorJumpLineBoundaries(marked);
}

/** 判断帧文本是否为 ConPTY 恢复/尺寸重绘产生的清屏、绝对/相对行定位、DSR/CPR 或大段空行冗余帧（兼容 ESC [ 与 C1 \x9b）。 */
export function isConptyReplayRedrawFrame(text: string): boolean {
  if (!text) return false;
  return (
    /(?:\u001b\[|\u009b)(?:[0-3]?J|(?:\d+(?:;\d+)?)?[Hf]|(?:\d*)?[ABEFd]|\??6n|\d+;\d+R)/.test(text) ||
    /(?:[ \t]*\r?\n){4,}/.test(text)
  );
}

/**
 * 过滤恢复保护窗口内的 ConPTY 帧：先消重同 row 重复重绘，纯清屏/DSR/CPR/空行重绘帧返回空串跳过；
 * 若同一帧混入了真实文本或报错，剥离控制序列并完整保留跨行可读内容。
 */
export function filterConptyReplayFrame(text: string): string {
  if (!text) return "";
  const collapsed = collapseSameRowConptyRedraw(text);
  if (!isConptyReplayRedrawFrame(collapsed)) return collapsed;
  const cleaned = stripConptyReplayClear(collapsed);
  const meaningful = sanitizeTerminalReplayOutput(cleaned)
    .replace(/\u001b\[[0-9;]*m/g, "")
    .trim();
  if (!meaningful) return "";
  return cleaned.replace(/(?:[ \t]*\r?\n){3,}/g, "\r\n\r\n");
}

/** 将历史回放输出格式化为 xterm 恢复挂载可直接写入的文本（裁去尾部所有空行并统一 CRLF）。 */
export function formatTerminalReplayForWrite(raw: string): string {
  if (!raw) return "";
  return sanitizeTerminalReplayOutput(raw)
    .replace(/(?:[ \t]*\r?\n)+$/, "")
    .replace(/\r?\n/g, "\r\n");
}

/** 记录指定 PTY 最近一次已同步的终端尺寸。 */
export function recordSyncedPtySize(ptyId: string, cols: number, rows: number): void {
  syncedPtySizes.set(ptyId, { cols, rows });
}

/** 清理已退出 PTY 的尺寸缓存。 */
export function clearSyncedPtySize(ptyId: string): void {
  syncedPtySizes.delete(ptyId);
}

/** 仅当尺寸发生变化时下发 ptyResize，避免同尺寸重挂载触发 ConPTY 冗余清屏；返回是否执行了 resize。 */
export function syncPtySizeIfNeeded(
  ptyId: string,
  cols: number,
  rows: number,
  resizeFn: (payload: { id: string; cols: number; rows: number }) => Promise<unknown>
): boolean {
  const prev = syncedPtySizes.get(ptyId);
  if (prev && prev.cols === cols && prev.rows === rows) {
    return false;
  }
  syncedPtySizes.set(ptyId, { cols, rows });
  void resizeFn({ id: ptyId, cols, rows }).catch(() => undefined);
  return true;
}

/**
 * 跨平台分类终端快捷键动作（Windows / macOS / Linux）：
 * - Windows：`Ctrl+C` 有选区 `"copy"`、无选区 `"passthrough"`（保留 `^C`）；`Ctrl+Shift+C` 有选区 `"copy"`、无选区 `"noop"`（防误杀进程）；
 *   `Ctrl+V` / `Ctrl+Shift+V` → `"paste"`；`Ctrl+Insert` 有选区 `"copy"`、无选区 `"noop"`；`Shift+Insert` → `"paste"`；
 * - macOS：`Meta+C` 有选区 `"copy"`、无选区 `"noop"`；`Meta+V` → `"paste"`；保留 `Ctrl+C` 作为 `^C`；
 * - Linux：`Ctrl+Shift+C` 有选区 `"copy"`、无选区 `"noop"`；`Ctrl+Shift+V` → `"paste"`；`Ctrl+Insert` / `Shift+Insert` 同上；
 * - 非 `keydown` 阶段或含 `Alt`（防劫持 `AltGr`）统一返回 `"passthrough"`。
 */
export function classifyTerminalKey(
  input: TerminalKeyEventLike,
  hasSelection: boolean,
  platform: TerminalPlatform = "linux"
): TerminalKeyAction {
  if (input.type !== undefined && input.type !== "keydown") {
    return "passthrough";
  }

  const key = input.key.toLowerCase();
  const resolved = normalizeTerminalPlatform(platform);

  if (resolved === "darwin") {
    if (input.metaKey && !input.ctrlKey && !input.altKey && !input.shiftKey) {
      if (key === "c") return hasSelection ? "copy" : "noop";
      if (key === "v") return "paste";
    }
    return "passthrough";
  }

  if (input.altKey || input.metaKey) {
    return "passthrough";
  }

  if (key === "insert") {
    if (input.ctrlKey && !input.shiftKey) {
      return hasSelection ? "copy" : "noop";
    }
    if (!input.ctrlKey && input.shiftKey) {
      return "paste";
    }
    return "passthrough";
  }

  if (!input.ctrlKey) {
    return "passthrough";
  }

  if (resolved === "win32") {
    if (key === "c") {
      if (input.shiftKey) {
        return hasSelection ? "copy" : "noop";
      }
      return hasSelection ? "copy" : "passthrough";
    }
    if (key === "v") {
      return "paste";
    }
    return "passthrough";
  }

  if (input.shiftKey) {
    if (key === "c") return hasSelection ? "copy" : "noop";
    if (key === "v") return "paste";
  }
  return "passthrough";
}

/**
 * 分类 Windows 终端下的快捷键动作（复用跨平台 `classifyTerminalKey`；非 Windows 保持 `"passthrough"` 兼容既有契约）。
 */
export function classifyWindowsTerminalKey(
  input: TerminalKeyEventLike,
  hasSelection: boolean,
  isWindows: boolean
): WindowsTerminalKeyAction {
  if (!isWindows) {
    return "passthrough";
  }
  return classifyTerminalKey(input, hasSelection, "win32");
}

/** 从存储读取终端偏好（含 `defaultShell`），异常或缺失字段安全回退默认值。 */
export function readTerminalPrefs(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null
): TerminalPrefs {
  try {
    const raw = storage?.getItem(TERMINAL_PREFS_KEY);
    if (!raw) return { ...DEFAULT_TERMINAL_PREFS };
    const parsed = JSON.parse(raw) as Partial<TerminalPrefs>;
    const cursorStyle =
      parsed.cursorStyle === "bar" || parsed.cursorStyle === "underline"
        ? parsed.cursorStyle
        : "block";
    const scrollback =
      parsed.scrollback === 1000 ||
      parsed.scrollback === 4000 ||
      parsed.scrollback === 10000 ||
      parsed.scrollback === 25000
        ? parsed.scrollback
        : 4000;
    return {
      cursorStyle,
      cursorBlink: typeof parsed.cursorBlink === "boolean" ? parsed.cursorBlink : true,
      copyOnSelect: Boolean(parsed.copyOnSelect),
      scrollback,
      defaultShell: normalizeTerminalShell(parsed.defaultShell)
    };
  } catch {
    return { ...DEFAULT_TERMINAL_PREFS };
  }
}

/** 将终端偏好（含 `defaultShell`）写入持久化存储，静默容忍配额或禁用异常。 */
export function writeTerminalPrefs(
  prefs: TerminalPrefs,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null
): void {
  try {
    storage?.setItem(
      TERMINAL_PREFS_KEY,
      JSON.stringify({
        ...prefs,
        defaultShell: normalizeTerminalShell(prefs.defaultShell)
      })
    );
  } catch {
    // catch-ok: 忽略 localStorage 终端偏好写入配额或隐私模式异常
  }
}
