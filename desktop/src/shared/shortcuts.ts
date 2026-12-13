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

/** M6 收官扩展工作台快捷键（保持 WORKBENCH_SHORTCUT_ACTIONS 为 8 项基础动作以兼容已有契约测试） */
export const WORKBENCH_EXTENDED_SHORTCUT_ACTIONS: readonly WorkbenchShortcutMeta[] = [
  {
    id: "openShortcutCheatsheet",
    defaultCombo: "Mod+/",
    labelZh: "打开快捷键速查表",
    labelEn: "Open Shortcut Cheatsheet",
    descZh: "打开可搜索的分组快捷键速查与快速跳转自定义面板",
    descEn: "Open the searchable grouped shortcut reference modal"
  },
  {
    id: "toggleVoiceDictation",
    defaultCombo: "Mod+Shift+M",
    labelZh: "开始 / 停止语音听写",
    labelEn: "Toggle Voice Dictation",
    descZh: "在当前活跃输入框启动或停止 STT 语音转写",
    descEn: "Start or stop voice dictation in the active composer"
  }
] as const;

/** 全量可自定义工作台快捷键动作目录 */
export const ALL_WORKBENCH_SHORTCUT_ACTIONS: readonly WorkbenchShortcutMeta[] = [
  ...WORKBENCH_SHORTCUT_ACTIONS,
  ...WORKBENCH_EXTENDED_SHORTCUT_ACTIONS
] as const;

export const DEFAULT_WORKBENCH_SHORTCUTS: DesktopShortcutBindings = {
  commandPalette: "Mod+K",
  toggleSidebar: "Mod+B",
  newSession: "Mod+N",
  cyclePermissionMode: "Shift+Tab",
  toggleTerminal: "Mod+`",
  toggleSideChat: "Mod+;",
  cycleVerbosity: "Mod+O",
  openSettings: "Mod+,",
  openShortcutCheatsheet: "Mod+/",
  toggleVoiceDictation: "Mod+Shift+M"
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
  if (rawKey === " ") return "Space";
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
  if (
    key === "Control" ||
    key === "Shift" ||
    key === "Alt" ||
    key === "Meta" ||
    key === "Process" ||
    key === "Unidentified" ||
    (key === "Dead" && !e.code)
  ) {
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

export type ShortcutConflictTargetId =
  | WorkbenchShortcutActionId
  | "__quickEntry__"
  | `builtin:${string}`;

const BUILTIN_LOCAL_SHORTCUT_COMBOS: ReadonlyArray<{ id: `builtin:${string}`; combo: string }> = [
  { id: "builtin:saveFile", combo: "Mod+S" },
  { id: "builtin:attachFile", combo: "Mod+U" },
  { id: "builtin:zoomIn", combo: "Mod+=" },
  { id: "builtin:zoomIn", combo: "Mod+Shift+=" },
  { id: "builtin:zoomOut", combo: "Mod+-" },
  { id: "builtin:zoomOut", combo: "Mod+Shift+-" },
  { id: "builtin:zoomReset", combo: "Mod+0" },
  { id: "builtin:newline", combo: "Shift+Enter" },
  ...Array.from({ length: 9 }, (_, i) => ({
    id: "builtin:quickSwitch" as const,
    combo: `Mod+Alt+${i + 1}`
  }))
];

/**
 * 检测工作台快捷键、Quick Entry 全局热键与内置局部快捷键之间的全部绑定冲突。
 */
export function findAllShortcutConflicts(
  bindings: Partial<DesktopShortcutBindings>,
  quickEntryShortcut?: string
): Record<string, ShortcutConflictTargetId[]> {
  const groups = new Map<string, ShortcutConflictTargetId[]>();
  const addEntry = (comboRaw: string | undefined, targetId: ShortcutConflictTargetId) => {
    const normalized = normalizeShortcutCombo(comboRaw ?? "");
    if (!normalized) return;
    const list = groups.get(normalized) ?? [];
    list.push(targetId);
    groups.set(normalized, list);
  };

  for (const meta of ALL_WORKBENCH_SHORTCUT_ACTIONS) {
    addEntry(bindings[meta.id], meta.id);
  }
  if (quickEntryShortcut) {
    addEntry(quickEntryShortcut, "__quickEntry__");
  }
  for (const builtin of BUILTIN_LOCAL_SHORTCUT_COMBOS) {
    addEntry(builtin.combo, builtin.id);
  }

  const conflicts: Record<string, ShortcutConflictTargetId[]> = {};
  for (const [combo, targets] of groups.entries()) {
    const hasEditable = targets.some((t) => !t.startsWith("builtin:"));
    if (targets.length > 1 && hasEditable) {
      conflicts[combo] = targets;
    }
  }
  return conflicts;
}

/** Resolve all peers, including built-ins with several bindings, without listing the target itself. */
export function shortcutConflictPeers(
  conflicts: ReturnType<typeof findAllShortcutConflicts>,
  target: ShortcutConflictTargetId
): ShortcutConflictTargetId[] {
  const peers = Object.values(conflicts).filter((ids) => ids.includes(target)).flat();
  return [...new Set(peers.filter((id) => id !== target))];
}

/**
 * 检测工作台快捷绑定中是否存在相同组合键冲突，返回 `combo -> [actionIds]` 映射。
 */
export function findShortcutConflicts(
  bindings: Partial<DesktopShortcutBindings>
): Record<string, WorkbenchShortcutActionId[]> {
  const groups = new Map<string, WorkbenchShortcutActionId[]>();
  for (const meta of ALL_WORKBENCH_SHORTCUT_ACTIONS) {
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

export type ShortcutCatalogGroupId =
  | "workbench"
  | "sessions"
  | "workspace"
  | "panes"
  | "voice";

export interface ShortcutCatalogItem {
  id: string;
  group: ShortcutCatalogGroupId;
  comboDisplay: string;
  rawCombo: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  keywords: string;
  customizable: boolean;
  actionId?: WorkbenchShortcutActionId;
  conflictId?: ShortcutConflictTargetId;
  settingsTab?: "shortcuts" | "system";
}

export interface ShortcutCatalogGroup {
  id: ShortcutCatalogGroupId;
  titleZh: string;
  titleEn: string;
  items: ShortcutCatalogItem[];
}

/**
 * 构建完整分组快捷键速查目录（结合用户当前自定义绑定与内置多场景手势）。
 */
export function buildShortcutCatalog(
  bindings: Partial<DesktopShortcutBindings> = DEFAULT_WORKBENCH_SHORTCUTS,
  quickEntryShortcut: string = "Ctrl+Alt+Space",
  platformOverride?: "darwin" | "win32" | "linux"
): ShortcutCatalogGroup[] {
  const modLabel =
    (platformOverride ? platformOverride === "darwin" : isDarwinClient()) ? "⌘" : "Ctrl";
  const resolveActionDisplay = (id: WorkbenchShortcutActionId, fallbackCombo: string) => {
    const raw = bindings[id] !== undefined ? String(bindings[id]) : fallbackCombo;
    const formatted = formatShortcutForDisplay(raw, platformOverride);
    return { raw, display: formatted };
  };

  const makeActionItem = (
    meta: WorkbenchShortcutMeta,
    group: ShortcutCatalogGroupId,
    keywords: string
  ): ShortcutCatalogItem => {
    const resolved = resolveActionDisplay(meta.id, meta.defaultCombo);
    return {
      id: meta.id,
      group,
      comboDisplay: resolved.display,
      rawCombo: resolved.raw,
      labelZh: meta.labelZh,
      labelEn: meta.labelEn,
      descZh: meta.descZh,
      descEn: meta.descEn,
      keywords,
      customizable: true,
      actionId: meta.id,
      conflictId: meta.id,
      settingsTab: "shortcuts"
    };
  };

  const byId = new Map<WorkbenchShortcutActionId, WorkbenchShortcutMeta>(
    ALL_WORKBENCH_SHORTCUT_ACTIONS.map((a) => [a.id, a])
  );

  const slotCombo = (formatShortcutForDisplay("Mod+Alt+1", platformOverride) || "Ctrl+Alt+1").replace(
    /1$/,
    "1–9"
  );

  return [
    {
      id: "workbench",
      titleZh: "工作台与全局导航",
      titleEn: "Workbench & Global",
      items: [
        makeActionItem(byId.get("commandPalette")!, "workbench", "palette search files commands 命令 检索"),
        makeActionItem(byId.get("openShortcutCheatsheet")!, "workbench", "cheatsheet help keys 速查 帮助 快捷键"),
        makeActionItem(byId.get("toggleSidebar")!, "workbench", "sidebar nav 侧栏 折叠"),
        makeActionItem(byId.get("newSession")!, "workbench", "session create 新建 会话"),
        makeActionItem(byId.get("openSettings")!, "workbench", "settings preferences 设置 偏好"),
        {
          id: "quick-entry",
          conflictId: "__quickEntry__",
          group: "workbench",
          comboDisplay: formatShortcutForDisplay(quickEntryShortcut, platformOverride) || quickEntryShortcut.trim(),
          rawCombo: quickEntryShortcut.trim(),
          labelZh: "唤起并输入",
          labelEn: "Quick Entry",
          descZh: "唤起主窗口并聚焦当前会话的输入框",
          descEn: "Bring Equaxis forward and focus the current conversation’s input",
          keywords: "quick entry global system tray 唤起 全局 输入",
          customizable: true,
          settingsTab: "shortcuts"
        },
        {
          id: "zoom-in",
          conflictId: "builtin:zoomIn",
          group: "workbench",
          comboDisplay: (formatShortcutForDisplay("Mod+=", platformOverride) || "Ctrl+=").replace(/=$/, "+"),
          rawCombo: "Mod+=",
          labelZh: "放大界面",
          labelEn: "Zoom In",
          descZh: "按预设刻度放大桌面端界面（也可使用 Ctrl+滚轮）",
          descEn: "Zoom in desktop UI (also supports Ctrl/Cmd+Wheel)",
          keywords: "zoom in scale font larger 放大 缩放",
          customizable: false
        },
        {
          id: "zoom-out",
          conflictId: "builtin:zoomOut",
          group: "workbench",
          comboDisplay: formatShortcutForDisplay("Mod+-", platformOverride) || "Ctrl+-",
          rawCombo: "Mod+-",
          labelZh: "缩小界面",
          labelEn: "Zoom Out",
          descZh: "按预设刻度缩小桌面端界面（也可使用 Ctrl+滚轮）",
          descEn: "Zoom out desktop UI (also supports Ctrl/Cmd+Wheel)",
          keywords: "zoom out scale smaller 缩小 缩放",
          customizable: false
        },
        {
          id: "zoom-reset",
          conflictId: "builtin:zoomReset",
          group: "workbench",
          comboDisplay: formatShortcutForDisplay("Mod+0", platformOverride) || "Ctrl+0",
          rawCombo: "Mod+0",
          labelZh: "重置为实际大小 (100%)",
          labelEn: "Reset Zoom (Actual Size)",
          descZh: "恢复桌面端默认 100% 缩放比例",
          descEn: "Reset desktop UI zoom back to 100%",
          keywords: "zoom reset actual size 100% 实际大小 重置 缩放",
          customizable: false
        }
      ]
    },
    {
      id: "sessions",
      titleZh: "会话速切与权限详略",
      titleEn: "Sessions & Permissions",
      items: [
        {
          id: "session-quick-switch",
          conflictId: "builtin:quickSwitch",
          group: "sessions",
          comboDisplay: slotCombo,
          rawCombo: "Mod+Alt+1..9",
          labelZh: "会话槽位速切 (1–9)",
          labelEn: "Quick-Switch Sessions (1–9)",
          descZh: "按当前会话排序快速切换到第 1 至第 9 个活跃会话",
          descEn: "Jump directly to active sessions 1 through 9",
          keywords: "session switch tab slot 1-9 会话 切换 槽位",
          customizable: false
        },
        {
          id: "session-split-compare",
          group: "sessions",
          comboDisplay: `${modLabel}+Click`,
          rawCombo: "Mod+Click",
          labelZh: "分屏并排对比会话",
          labelEn: "Compare Sessions Side-by-Side",
          descZh: "在左侧会话列表中按住修饰键点击另一会话进行双栏对比",
          descEn: "Modifier-click another session in the sidebar to compare side-by-side",
          keywords: "split compare diff session 分屏 对比",
          customizable: false
        },
        makeActionItem(byId.get("cyclePermissionMode")!, "sessions", "permission plan auto bypass 权限 模式"),
        makeActionItem(byId.get("cycleVerbosity")!, "sessions", "verbosity summary thinking 详略 思考")
      ]
    },
    {
      id: "workspace",
      titleZh: "工作区预设、编辑器与输入",
      titleEn: "Workspace Presets, Editor & Composer",
      items: [
        {
          id: "workspace-layout-presets",
          group: "workspace",
          comboDisplay: "Toolbar · Presets",
          rawCombo: "",
          labelZh: "工作区多栏布局预设切换与项目绑定",
          labelEn: "Workspace Layout Presets & Project Binding",
          descZh: "在 Code 工作区顶栏一键切换双栏审查/三栏全栈/预览调试或保存自定义预设",
          descEn: "Switch, save, or bind multi-pane presets per project from the Code toolbar",
          keywords: "layout preset workspace split project 布局 预设 工作区 分屏",
          customizable: false
        },
        {
          id: "editor-save-file",
          conflictId: "builtin:saveFile",
          group: "workspace",
          comboDisplay: formatShortcutForDisplay("Mod+S", platformOverride),
          rawCombo: "Mod+S",
          labelZh: "保存编辑器当前文件",
          labelEn: "Save Active Editor File",
          descZh: "将 Files 编辑器面板中的未保存修改写入磁盘",
          descEn: "Write active buffer changes in Files editor to disk",
          keywords: "save editor file write 保存 编辑 文件",
          customizable: false
        },
        {
          id: "composer-attach",
          conflictId: "builtin:attachFile",
          group: "workspace",
          comboDisplay: formatShortcutForDisplay("Mod+U", platformOverride),
          rawCombo: "Mod+U",
          labelZh: "添加文件或图片附件",
          labelEn: "Attach Files or Photos",
          descZh: "打开系统文件选择器并将图片或文件附加到当前对话",
          descEn: "Open file picker to attach images or files to the composer",
          keywords: "upload attach file image 附件 图片 上传",
          customizable: false
        },
        {
          id: "composer-mention-file",
          group: "workspace",
          comboDisplay: "@",
          rawCombo: "@",
          labelZh: "Rust 极速引用工作区文件",
          labelEn: "Mention Workspace File (@)",
          descZh: "输入 @ 触发原生模糊检索并插入相对路径引用",
          descEn: "Type @ to fuzzy-search files via Rust engine",
          keywords: "mention @ file search rust 引用 文件",
          customizable: false
        },
        {
          id: "composer-slash-cmd",
          group: "workspace",
          comboDisplay: "/",
          rawCombo: "/",
          labelZh: "调用斜杠命令 (/code-review, /compact, /plan)",
          labelEn: "Slash Commands (/)",
          descZh: "在空输入框输入 / 浏览内置与扩展斜杠命令",
          descEn: "Type / to browse built-in and extension commands",
          keywords: "slash command code-review compact plan 斜杠 命令",
          customizable: false
        },
        {
          id: "composer-submit",
          conflictId: "builtin:newline",
          group: "workspace",
          comboDisplay: "Enter / Shift+Enter",
          rawCombo: "Enter",
          labelZh: "发送提示词 / 插入换行",
          labelEn: "Send Message / Newline",
          descZh: "Enter 提交当前消息，Shift+Enter 在输入框插入多行文本",
          descEn: "Press Enter to send or Shift+Enter for a newline",
          keywords: "enter send submit newline 发送 换行",
          customizable: false
        }
      ]
    },
    {
      id: "panes",
      titleZh: "浏览器、集成终端与面板编排",
      titleEn: "Browser, Terminal & Panes",
      items: [
        makeActionItem(byId.get("toggleTerminal")!, "panes", "terminal pty shell 终端"),
        makeActionItem(byId.get("toggleSideChat")!, "panes", "sidechat note 侧聊 便签"),
        {
          id: "pane-drag-dock",
          group: "panes",
          comboDisplay: "Drag Header",
          rawCombo: "",
          labelZh: "拖拽窗格标题栏自由停靠与换位",
          labelEn: "Drag Pane Header to Dock or Swap",
          descZh: "拖动任意面板标题栏到四边、中心或外框实现分屏重组",
          descEn: "Drag any pane header to split, swap, or dock at workspace edges",
          keywords: "drag dock pane preview browser 拖拽 停靠 浏览器 预览",
          customizable: false
        },
        {
          id: "splitter-reset",
          group: "panes",
          comboDisplay: "Double-Click Splitter",
          rawCombo: "",
          labelZh: "双击分屏分隔条恢复 50% / 50%",
          labelEn: "Double-Click Splitter to Reset 50/50",
          descZh: "快速将相邻分栏比例复位至均分状态",
          descEn: "Reset split ratio back to an even 50/50 split",
          keywords: "splitter resize reset 分隔条 比例 重置",
          customizable: false
        }
      ]
    },
    {
      id: "voice",
      titleZh: "语音听写与系统设置",
      titleEn: "Voice Dictation & Settings",
      items: [
        makeActionItem(byId.get("toggleVoiceDictation")!, "voice", "voice mic dictation stt whisper 语音 听写 麦克风"),
        {
          id: "modal-escape",
          group: "voice",
          comboDisplay: "Esc",
          rawCombo: "Escape",
          labelZh: "关闭弹窗或取消录制",
          labelEn: "Dismiss Modal or Cancel Recording",
          descZh: "关闭设置中心、命令面板、快捷键速查或取消按键录制",
          descEn: "Close active dialog or abort keybinding recording",
          keywords: "escape close modal cancel 关闭 取消",
          customizable: false
        }
      ]
    }
  ];
}

/**
 * 按关键字与分类过滤快捷键速查目录。
 */
export function filterShortcutCatalog(
  groups: readonly ShortcutCatalogGroup[],
  query: string,
  groupFilter: ShortcutCatalogGroupId | "all" = "all"
): ShortcutCatalogGroup[] {
  const q = query.trim().toLowerCase();
  const out: ShortcutCatalogGroup[] = [];
  for (const group of groups) {
    if (groupFilter !== "all" && group.id !== groupFilter) continue;
    const matchedItems = !q
      ? group.items
      : group.items.filter((item) =>
          [
            item.id,
            item.comboDisplay,
            item.rawCombo,
            item.labelZh,
            item.labelEn,
            item.descZh,
            item.descEn,
            item.keywords
          ]
            .join(" ")
            .toLowerCase()
            .includes(q)
        );
    if (matchedItems.length > 0) {
      out.push({ ...group, items: matchedItems });
    }
  }
  return out;
}
