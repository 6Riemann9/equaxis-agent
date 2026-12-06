import path from "node:path";

const PROCESS_TITLE_GUARD_KEY = Symbol.for("equaxis.processTitleGuard");
const TERMINAL_TITLE_GUARD_KEY = Symbol.for("equaxis.terminalTitleGuard");

/**
 * 清洗终端标题中的控制字符（含 ESC / BEL / 换行），防止 OSC 注入或渲染异常。
 *
 * @param {unknown} text 待清洗的原始标题文本
 * @returns {string}
 */
export function sanitizeTerminalTitle(text) {
  return String(text ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim();
}

/**
 * 安全从扩展上下文的 sessionManager 中读取当前会话名称。
 *
 * @param {unknown} ctx 扩展上下文对象
 * @returns {string}
 */
export function readSessionNameFromContext(ctx) {
  try {
    const raw = ctx?.sessionManager?.getSessionName?.();
    return sanitizeTerminalTitle(raw);
  } catch {
    // catch-ok: 部分兼容运行时或桩对象未完整实现 sessionManager 时安全回退空会话名。
    return "";
  }
}

/**
 * 计算目录显示名称；对磁盘根路径回退清理尾部斜杠后的原始路径。
 *
 * @param {string} cwd 工作目录路径
 * @returns {string}
 */
function resolveDirectoryLabel(cwd) {
  const safeCwd = sanitizeTerminalTitle(cwd);
  if (!safeCwd) return "";
  // 同时兼容 POSIX (/) 与 Windows (\ 或盘符根如 D:\)，避免在 Linux CI 上误将反斜杠路径视为单段文件名
  const isWinStyle = /^[A-Za-z]:(?:[\\/]|$)/.test(safeCwd) || safeCwd.includes("\\");
  const base = sanitizeTerminalTitle(isWinStyle ? path.win32.basename(safeCwd) : path.posix.basename(safeCwd));
  if (base) return base;
  return safeCwd.replace(/[\\/]+$/g, "") || safeCwd;
}

/**
 * 格式化标准的 Equaxis 终端标题。
 * 格式：有会话名时为 `Equaxis · <sessionName> · <dirName>`，否则为 `Equaxis · <dirName>`。
 *
 * @param {{ cwd?: string, sessionName?: string }} [options]
 * @returns {string}
 */
export function formatEquaxisTerminalTitle({ cwd = process.cwd(), sessionName = "" } = {}) {
  const dirLabel = resolveDirectoryLabel(cwd);
  const safeSession = sanitizeTerminalTitle(sessionName);
  const parts = ["Equaxis"];
  if (safeSession) parts.push(safeSession);
  if (dirLabel) parts.push(dirLabel);
  return parts.join(" · ");
}

/**
 * 将 Pi 上游标题（如 `π - dir`、`pi - session - dir`、`pi`、`π`）或空标题重写为 Equaxis 品牌标题；
 * 已是 `Equaxis` 前缀的标题规范化分隔符与大小写；其他自定义非 Pi 标题保持原样。
 *
 * @param {unknown} rawTitle 原始终端标题
 * @param {{ cwd?: string, sessionName?: string }} [options]
 * @returns {string}
 */
export function rewriteTerminalTitleForEquaxis(rawTitle, { cwd = process.cwd(), sessionName = "" } = {}) {
  const cleaned = sanitizeTerminalTitle(rawTitle);
  const fallback = formatEquaxisTerminalTitle({ cwd, sessionName });
  if (!cleaned || /^(?:π|pi)$/i.test(cleaned)) {
    return fallback;
  }

  const piPrefixMatch = /^(?:π|pi)\s*[-·—:|]\s*(.*)$/i.exec(cleaned);
  if (piPrefixMatch) {
    const rest = piPrefixMatch[1].replace(/\s+-\s+/g, " · ").trim();
    return rest ? `Equaxis · ${rest}` : fallback;
  }

  const equaxisPrefixMatch = /^equaxis(?:\s*[-·—:|]\s*(.*))?$/i.exec(cleaned);
  if (equaxisPrefixMatch) {
    const rest = (equaxisPrefixMatch[1] ?? "").replace(/\s+-\s+/g, " · ").trim();
    return rest ? `Equaxis · ${rest}` : fallback;
  }

  return cleaned;
}

/**
 * 在启动命令行进入 Pi 之前预先设置进程标题与交互式 TTY 窗口标题；
 * 结构化启动模式（RPC / JSON / ACP / print）严禁写入 stdout，也不改动 process.title。
 *
 * @param {{
 *   cwd?: string,
 *   isTTY?: boolean,
 *   isStructuredLaunch?: boolean,
 *   stdout?: { write?: (chunk: string) => unknown },
 *   targetProcess?: { title?: string },
 *   applyProcessTitle?: boolean
 * }} [options]
 * @returns {string}
 */
export function applyInitialEquaxisTitle({
  cwd = process.cwd(),
  isTTY = Boolean(process.stdout.isTTY),
  isStructuredLaunch = false,
  stdout = process.stdout,
  targetProcess = process,
  applyProcessTitle = true
} = {}) {
  if (isStructuredLaunch) return "";
  const title = formatEquaxisTerminalTitle({ cwd });
  if (applyProcessTitle && targetProcess) {
    try {
      targetProcess.title = title;
    } catch {
      // catch-ok: 部分受限宿主环境若将 process.title 设为只读时安全忽略，保留 TTY OSC 输出。
    }
  }
  if (isTTY && typeof stdout?.write === "function") {
    try {
      stdout.write(`\x1b]0;${title}\x07`);
    } catch {
      // catch-ok: 终端流关闭或管道不可写时安全忽略初期标题控制序列写入失败。
    }
  }
  return title;
}

/**
 * 在目标进程对象上安装幂等的 `process.title` 属性拦截守卫，阻止 Pi `setupCli()` 将标题覆写为 `pi`。
 * 注意 setter 内部严禁写入 `stdout`，以避免破坏 TUI 同步块或非 TTY 输出协议。
 *
 * @param {{
 *   cwd?: string,
 *   isTTY?: boolean,
 *   stdout?: { write?: (chunk: string) => unknown },
 *   targetProcess?: Record<string | symbol, any>
 * }} [options]
 * @returns {string}
 */
export function installProcessTitleGuard({
  cwd = process.cwd(),
  isTTY = Boolean(process.stdout.isTTY),
  stdout = process.stdout,
  targetProcess = process
} = {}) {
  if (!targetProcess) return "";
  const existing = targetProcess[PROCESS_TITLE_GUARD_KEY];
  if (existing) {
    existing.cwd = cwd;
    return existing.currentTitle;
  }

  const initialTitle = applyInitialEquaxisTitle({
    cwd,
    isTTY,
    isStructuredLaunch: false,
    stdout,
    targetProcess,
    applyProcessTitle: true
  });

  const state = {
    cwd,
    currentTitle: initialTitle
  };

  Object.defineProperty(targetProcess, "title", {
    configurable: true,
    enumerable: true,
    get() {
      return state.currentTitle;
    },
    set(next) {
      state.currentTitle = rewriteTerminalTitleForEquaxis(next, { cwd: state.cwd });
    }
  });

  targetProcess[PROCESS_TITLE_GUARD_KEY] = state;
  return initialTitle;
}

/**
 * 拦截 Pi `tui.terminal.setTitle` 调用链，将启动期、扩展重载及异步包更新后的 `π - ...` 重写为 `Equaxis · ...`。
 * 支持幂等重复安装，并在关闭时通过返回的 `restore()` 完整还原原始实现。
 *
 * @param {{
 *   tui?: { terminal?: { setTitle?: (title: string) => unknown } },
 *   cwd?: string,
 *   getSessionName?: () => unknown,
 *   targetProcess?: { title?: string },
 *   applyProcessTitle?: boolean
 * }} [options]
 * @returns {() => void}
 */
export function installEquaxisTerminalTitleGuard({
  tui,
  cwd = process.cwd(),
  getSessionName,
  targetProcess = process,
  applyProcessTitle = true
} = {}) {
  /** @type {any} */
  const terminal = tui?.terminal;
  if (!terminal || typeof terminal.setTitle !== "function") {
    return () => {};
  }

  const readSafeSessionName = () => {
    try {
      return sanitizeTerminalTitle(state.getSessionName?.() ?? "");
    } catch {
      // catch-ok: 获取会话名回调异常时降级为空字符串，不影响标题守卫正常工作。
      return "";
    }
  };

  let state = terminal[TERMINAL_TITLE_GUARD_KEY];
  if (state) {
    state.cwd = cwd;
    state.getSessionName = getSessionName;
    state.targetProcess = targetProcess;
    state.applyProcessTitle = applyProcessTitle;
  } else {
    const origSetTitle = terminal.setTitle;
    state = {
      cwd,
      getSessionName,
      targetProcess,
      applyProcessTitle,
      origSetTitle,
      wrappedSetTitle: null
    };
    const wrappedSetTitle = function guardedSetTitle(rawTitle) {
      const finalTitle = rewriteTerminalTitleForEquaxis(rawTitle, {
        cwd: state.cwd,
        sessionName: readSafeSessionName()
      });
      if (state.applyProcessTitle && state.targetProcess) {
        try {
          state.targetProcess.title = finalTitle;
        } catch {
          // catch-ok: 进程对象只读时安全跳过同步 process.title。
        }
      }
      return state.origSetTitle.call(terminal, finalTitle);
    };
    state.wrappedSetTitle = wrappedSetTitle;
    terminal[TERMINAL_TITLE_GUARD_KEY] = state;
    terminal.setTitle = wrappedSetTitle;
  }

  const initialTitle = formatEquaxisTerminalTitle({
    cwd: state.cwd,
    sessionName: readSafeSessionName()
  });
  terminal.setTitle(initialTitle);

  return () => {
    if (terminal[TERMINAL_TITLE_GUARD_KEY] !== state) return;
    if (terminal.setTitle === state.wrappedSetTitle) {
      terminal.setTitle = state.origSetTitle;
    }
    delete terminal[TERMINAL_TITLE_GUARD_KEY];
  };
}
