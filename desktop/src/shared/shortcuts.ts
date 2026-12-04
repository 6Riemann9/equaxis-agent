import type { DesktopShortcutBindings, WorkbenchShortcutActionId } from "./protocol.js";

export interface WorkbenchShortcutMeta {
  id: WorkbenchShortcutActionId;
  defaultCombo: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export const WORKBENCH_SHORTCUT_ACTIONS: readonly WorkbenchShortcutMeta[] = [
  {
    id: "commandPalette",
    defaultCombo: "Mod+K",
    labelZh: "命令面板与文件检索",
    labelEn: "Command Palette & File Search",
    descZh: "打开命令面板并检索工作区文件与斜杠命令",
    descEn: "Open Command Palette, file search, and commands"
  },
  {
    id: "toggleSidebar",
    defaultCombo: "Mod+B",
    labelZh: "展开 / 收起左侧边栏",
    labelEn: "Toggle Sidebar",
    descZh: "折叠或恢复左侧会话与导航边栏",
    descEn: "Show or hide the left navigation sidebar"
  },
  {
    id: "newSession",
    defaultCombo: "Mod+N",
    labelZh: "新建会话",
    labelEn: "New Session",
    descZh: "在当前工作区快速开启一段新对话",
    descEn: "Start a fresh conversation in active workspace"
  },
  {
    id: "cyclePermissionMode",
    defaultCombo: "Shift+Tab",
    labelZh: "循环切换权限模式",
    labelEn: "Cycle Permission Mode",
    descZh: "在安全审批、自动编辑、规划与自治模式间切换",
    descEn: "Rotate through Default, Accept Edits, Plan, and Auto"
  },
  {
    id: "toggleTerminal",
    defaultCombo: "Mod+`",
    labelZh: "展开 / 关闭集成终端",
    labelEn: "Toggle Integrated Terminal",
    descZh: "打开或收起底部 Equaxis 原生终端面板",
    descEn: "Open or hide the integrated terminal pane"
  },
  {
    id: "toggleSideChat",
    defaultCombo: "Mod+;",
    labelZh: "展开 / 关闭 Side Chat",
    labelEn: "Toggle Side Chat",
    descZh: "打开或关闭不污染主上下文的旁路便签对话",
    descEn: "Open or close ephemeral Side Chat pane"
  },
  {
    id: "cycleVerbosity",
    defaultCombo: "Mod+O",
    labelZh: "切换消息详略模式",
    labelEn: "Cycle Verbosity Mode",
    descZh: "在标准、完整推理与摘要模式之间循环切换",
    descEn: "Cycle between Normal, Verbose, and Summary view"
  },
  {
    id: "openSettings",
    defaultCombo: "Mod+,",
    labelZh: "打开设置中心",
    labelEn: "Open Settings",
    descZh: "直接打开或关闭桌面端设置中心弹窗",
    descEn: "Open or toggle the desktop Settings modal"
  }
] as const;

export const DEFAULT_WORKBENCH_SHORTCUTS: DesktopShortcutBindings = {
  commandPalette: "Mod+K",
  toggleSidebar: "Mod+B",
  newSession: "Mod+N",
  cyclePermissionMode: "Shift+Tab",
  toggleTerminal: "Mod+`",
  toggleSideChat: "Mod+;",
  cycleVerbosity: "Mod+O",
  openSettings: "Mod+,"
};

const MODIFIER_ALIASES = new Map<string, "Mod" | "Ctrl" | "Alt" | "Shift">([
  ["mod", "Mod"],
  ["cmdorctrl", "Mod"],
  ["commandorcontrol", "Mod"],
  ["cmd", "Mod"],
  ["command", "Mod"],
  ["meta", "Mod"],
  ["ctrl", "Mod"],
  ["control", "Mod"],
  ["alt", "Alt"],
  ["option", "Alt"],
  ["shift", "Shift"]
]);

const SPECIAL_KEY_ALIASES = new Map<string, string>([
  ["`", "`"],
  ["backquote", "`"],
  ["~", "`"],
  [";", ";"],
  ["semicolon", ";"],
  [",", ","],
  ["comma", ","],
  [".", "."],
  ["period", "."],
  ["/", "/"],
  ["slash", "/"],
  ["\\", "\\"],
  ["backslash", "\\"],
  ["-", "-"],
  ["minus", "-"],
  ["=", "="],
  ["equal", "="],
  ["[", "["],
  ["bracketleft", "["],
  ["]", "]"],
  ["bracketright", "]"],
  ["'", "'"],
  ["quote", "'"],
  ["tab", "Tab"],
  ["space", "Space"],
  [" ", "Space"],
  ["enter", "Enter"],
  ["return", "Enter"],
  ["backspace", "Backspace"],
  ["delete", "Delete"],
  ["arrowup", "Up"],
  ["up", "Up"],
  ["arrowdown", "Down"],
  ["down", "Down"],
  ["arrowleft", "Left"],
  ["left", "Left"],
  ["arrowright", "Right"],
  ["right", "Right"]
]);

const NON_PRINTABLE_KEYS = new Set([
  "Tab",
  "Space",
  "Enter",
  "Backspace",
  "Delete",
  "Up",
  "Down",
  "Left",
  "Right"
]);

function normalizePrimaryKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  const special = SPECIAL_KEY_ALIASES.get(lower);
  if (special) return special;

  if (/^key([a-z])$/.test(lower)) {
    return lower.slice(3).toUpperCase();
  }
  if (/^digit([0-9])$/.test(lower)) {
    return lower.slice(5);
  }
  if (/^[a-z0-9]$/.test(lower)) {
    return lower.toUpperCase();
  }
  if (/^f([1-9]|1[0-2])$/.test(lower)) {
    return lower.toUpperCase();
  }

  return null;
}

function isFunctionKey(key: string): boolean {
  return /^F([1-9]|1[0-2])$/.test(key);
}

/**
 * 规范化快捷键字符串：
 * - `""` 表示明确禁用该动作；
 * - 修饰键统一按 `Mod + Alt + Shift` 排序；
 * - 拒绝纯单字母/数字或仅有 Shift 修饰的可打印字符，避免污染正常输入。
 */
export function normalizeShortcutCombo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return "";

  const tokens = trimmed.split("+").map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return "";

  let hasMod = false;
  let hasAlt = false;
  let hasShift = false;
  let primaryKey: string | null = null;

  for (const token of tokens) {
    const mod = MODIFIER_ALIASES.get(token.toLowerCase());
    if (mod === "Mod") {
      hasMod = true;
      continue;
    }
    if (mod === "Alt") {
      hasAlt = true;
      continue;
    }
    if (mod === "Shift") {
      hasShift = true;
      continue;
    }
    if (primaryKey !== null) {
      return null;
    }
    const normalizedKey = normalizePrimaryKey(token);
    if (!normalizedKey) {
      return null;
    }
    primaryKey = normalizedKey;
  }

  if (!primaryKey) return null;

  const hasControlOrAlt = hasMod || hasAlt;
  const isPrintableWithoutMod =
    !hasControlOrAlt && !isFunctionKey(primaryKey) && !(hasShift && NON_PRINTABLE_KEYS.has(primaryKey));
  if (isPrintableWithoutMod) {
    return null;
  }

  const ordered: string[] = [];
  if (hasMod) ordered.push("Mod");
  if (hasAlt) ordered.push("Alt");
  if (hasShift) ordered.push("Shift");
  ordered.push(primaryKey);
  return ordered.join("+");
}

export interface ShortcutKeyboardLikeEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

function extractKeyFromEvent(e: ShortcutKeyboardLikeEvent): string | null {
  if (e.code) {
    const byCode = normalizePrimaryKey(e.code);
    if (byCode) return byCode;
  }
  return normalizePrimaryKey(e.key ?? "");
}

/**
 * 将键盘按键事件转换为规范组合键；按下 `Escape` 返回 `"__CANCEL__"`，仅按修饰键或无效单键返回 `null`。
 */
export function keyEventToShortcutCombo(e: ShortcutKeyboardLikeEvent): string | null {
  const key = e.key ?? "";
  if (key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    return "__CANCEL__";
  }
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return null;
  }

  const primaryKey = extractKeyFromEvent(e);
  if (!primaryKey) return null;

  const hasMod = Boolean(e.ctrlKey || e.metaKey);
  const parts: string[] = [];
  if (hasMod) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(primaryKey);

  return normalizeShortcutCombo(parts.join("+"));
}

/**
 * 判断键盘事件是否命中配置中的某个快捷组合键。
 */
export function matchesShortcutEvent(
  comboRaw: string | undefined,
  e: ShortcutKeyboardLikeEvent
): boolean {
  const normalized = normalizeShortcutCombo(comboRaw ?? "");
  if (!normalized) return false;

  const tokens = normalized.split("+");
  const wantMod = tokens.includes("Mod");
  const wantAlt = tokens.includes("Alt");
  const wantShift = tokens.includes("Shift");
  const wantKey = tokens[tokens.length - 1];

  const hasMod = Boolean(e.ctrlKey || e.metaKey);
  if (hasMod !== wantMod) return false;
  if (Boolean(e.altKey) !== wantAlt) return false;
  if (Boolean(e.shiftKey) !== wantShift) return false;

  const actualKey = extractKeyFromEvent(e);
  return actualKey === wantKey;
}

/**
 * 匹配多会话全局快速切换组合键 `Mod+Alt+1..9`（Mac 为 `⌘+⌥+1..9`，Win/Linux 为 `Ctrl+Alt+1..9`），
 * 优先依据物理键码 `e.code` 识别数字键，兼容 macOS `Option` 死键字符映射。命中时返回 `0..8` 槽位索引。
 */
export function matchSessionSlotShortcut(e: ShortcutKeyboardLikeEvent): number | null {
  if (!(e.ctrlKey || e.metaKey) || !e.altKey || e.shiftKey) {
    return null;
  }
  const primary = extractKeyFromEvent(e);
  if (!primary || !/^[1-9]$/.test(primary)) {
    return null;
  }
  return Number(primary) - 1;
}

function isDarwinClient(): boolean {
  if (typeof navigator !== "undefined" && typeof navigator.platform === "string") {
    return /mac/i.test(navigator.platform);
  }
  if (typeof process !== "undefined" && process.platform) {
    return process.platform === "darwin";
  }
  return false;
}

/**
 * 将规范组合键渲染为贴合操作系统的展示文案（Windows/Linux 为 `Ctrl+K`，macOS 为 `⌘+K`）。
 */
export function formatShortcutForDisplay(
  comboRaw: string | undefined,
  platformOverride?: "darwin" | "win32" | "linux"
): string {
  const normalized = normalizeShortcutCombo(comboRaw ?? "");
  if (!normalized) return "";
  const isMac = platformOverride ? platformOverride === "darwin" : isDarwinClient();
  const tokens = normalized.split("+");
  return tokens
    .map((tok) => {
      if (tok === "Mod") return isMac ? "⌘" : "Ctrl";
      if (tok === "Alt") return isMac ? "⌥" : "Alt";
      if (tok === "Shift") return isMac ? "⇧" : "Shift";
      return tok;
    })
    .join("+");
}

/**
 * 检测工作台快捷绑定中是否存在相同组合键冲突，返回 `combo -> [actionIds]` 映射。
 */
export function findShortcutConflicts(
  bindings: Partial<DesktopShortcutBindings>
): Record<string, WorkbenchShortcutActionId[]> {
  const groups = new Map<string, WorkbenchShortcutActionId[]>();
  for (const meta of WORKBENCH_SHORTCUT_ACTIONS) {
    const raw = bindings[meta.id];
    const normalized = normalizeShortcutCombo(raw ?? "");
    if (!normalized) continue;
    const list = groups.get(normalized) ?? [];
    list.push(meta.id);
    groups.set(normalized, list);
  }

  const conflicts: Record<string, WorkbenchShortcutActionId[]> = {};
  for (const [combo, actions] of groups.entries()) {
    if (actions.length > 1) {
      conflicts[combo] = actions;
    }
  }
  return conflicts;
}
