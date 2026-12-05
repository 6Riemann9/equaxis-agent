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

export type WindowsTerminalKeyAction = "copy" | "paste" | "passthrough";

const VALID_SHELL_IDS = new Set<string>(TERMINAL_SHELL_OPTIONS.map((item) => item.value));

/** 规范化终端默认 Shell 偏好，非白名单值回退为空字符串（自动选择）。 */
export function normalizeTerminalShell(raw: unknown): TerminalShellId {
  if (typeof raw !== "string") return "";
  const normalized = raw.trim().toLowerCase();
  return VALID_SHELL_IDS.has(normalized) ? (normalized as TerminalShellId) : "";
}

/** 清理历史输出回放缓冲中的 ConPTY DSR 查询（`\x1b[6n`）与残留 CPR 光标报告（`\x1b[row;colR`）。 */
export function sanitizeTerminalReplayOutput(raw: string): string {
  if (!raw) return "";
  return raw.replace(/\u001b\[\??6n/g, "").replace(/\u001b\[\??\d+;\d+R/g, "");
}

/**
 * 分类 Windows 终端下的快捷键动作：
 * - 有选区时 `Ctrl+C` / `Ctrl+Shift+C` 返回 `"copy"`，无选区返回 `"passthrough"` 以保留 SIGINT（`^C`）；
 * - `Ctrl+V` / `Ctrl+Shift+V` 返回 `"paste"` 以便阻止原生按键并防止 `cmd.exe` 收到 `^V` 控制符；
 * - 非 Windows 或非 `keydown` 阶段直接返回 `"passthrough"`，避免重复触发剪贴板操作。
 */
export function classifyWindowsTerminalKey(
  input: TerminalKeyEventLike,
  hasSelection: boolean,
  isWindows: boolean
): WindowsTerminalKeyAction {
  if (!isWindows) {
    return "passthrough";
  }
  if (input.type !== undefined && input.type !== "keydown") {
    return "passthrough";
  }
  if (!input.ctrlKey || input.altKey || input.metaKey) {
    return "passthrough";
  }
  const key = input.key.toLowerCase();
  if (key === "c") {
    return hasSelection ? "copy" : "passthrough";
  }
  if (key === "v") {
    return "paste";
  }
  return "passthrough";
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
    // ignore storage quota errors
  }
}
