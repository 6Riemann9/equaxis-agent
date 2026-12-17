/**
 * 主进程全局未捕获异常处理与异常文本密钥脱敏模块。
 * 提供幂等注册句柄与防递归保护，避免敏感凭据泄露到 stderr 或渲染层横幅。
 */

const PROCESS_ERROR_TOKEN_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /Bearer\s+[A-Za-z0-9._\-+/=]+/gi, replacement: "Bearer [REDACTED]" },
  {
    re: /(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,})/g,
    replacement: "[REDACTED]"
  },
  {
    re: /((?:api[-_]?key|secret|token|password|passwd|authorization|cookie|credential|private[-_]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    replacement: "$1[REDACTED]"
  },
  {
    re: /(https?:\/\/)[^/\s:@]+:[^@\s]+@/gi,
    replacement: "$1[REDACTED]@"
  }
];

/** 对主进程未捕获异常文本执行密钥脱敏并限制长度，避免敏感凭据泄露到 stderr 或前端横幅 */
export function sanitizeProcessErrorText(raw: unknown, maxLen = 2000): string {
  let text = "";
  if (raw instanceof Error) {
    text = raw.stack || raw.message || raw.name || "Unknown Error";
  } else if (typeof raw === "string") {
    text = raw;
  } else {
    try {
      text = JSON.stringify(raw) ?? String(raw);
    } catch {
      text = String(raw);
    }
  }
  for (const { re, replacement } of PROCESS_ERROR_TOKEN_PATTERNS) {
    text = text.replace(re, replacement);
  }
  const trimmed = text.trim() || "Unknown error";
  return trimmed.length > maxLen ? `${trimmed.slice(0, Math.max(0, maxLen - 3))}...` : trimmed;
}

export interface GlobalProcessErrorEvent {
  kind: "unhandledRejection" | "uncaughtException";
  message: string;
  detail: string;
}

export interface GlobalProcessErrorHandlerDeps {
  proc?: {
    on: (
      event: "unhandledRejection" | "uncaughtException",
      listener: (...args: any[]) => void
    ) => unknown;
    off?: (
      event: "unhandledRejection" | "uncaughtException",
      listener: (...args: any[]) => void
    ) => unknown;
    removeListener?: (
      event: "unhandledRejection" | "uncaughtException",
      listener: (...args: any[]) => void
    ) => unknown;
  };
  writeStderr?: (chunk: string) => void;
  notifyRenderer?: (event: GlobalProcessErrorEvent) => void;
  onError?: (event: GlobalProcessErrorEvent) => void;
  sanitize?: (raw: unknown, maxLen?: number) => string;
}

export interface GlobalProcessErrorHandlerHandle {
  installed: boolean;
  alreadyInstalled: boolean;
  dispose: () => void;
}

const installedProcessErrorHandlers = new WeakMap<object, GlobalProcessErrorHandlerHandle>();

/**
 * 幂等注册主进程 `unhandledRejection` 与 `uncaughtException` 兜底处理器：
 * 脱敏写入 stderr 并通知渲染层展示警告，避免静默崩溃或污染测试 runner。
 */
export function installGlobalProcessErrorHandlers(
  deps: GlobalProcessErrorHandlerDeps = {}
): GlobalProcessErrorHandlerHandle {
  const proc = deps.proc ?? process;
  const existing = installedProcessErrorHandlers.get(proc);
  if (existing) {
    return {
      installed: true,
      alreadyInstalled: true,
      dispose: existing.dispose
    };
  }

  const writeStderr = deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const sanitize = deps.sanitize ?? sanitizeProcessErrorText;
  const notify = deps.notifyRenderer ?? deps.onError;
  let handling = false;

  const handleFailure = (kind: GlobalProcessErrorEvent["kind"], rawErr: unknown) => {
    if (handling) return;
    handling = true;
    try {
      const detail = sanitize(rawErr, 2000);
      const rawMessage =
        rawErr instanceof Error ? rawErr.message || rawErr.name : typeof rawErr === "string" ? rawErr : detail;
      const message = sanitize(rawMessage, 280);
      try {
        writeStderr(`[Equaxis Main] ${kind}: ${detail}\n`);
      } catch {
        // catch-ok: avoid recursive throw if stderr stream itself is closed or unwritable
      }
      try {
        notify?.({ kind, message, detail });
      } catch {
        // catch-ok: prevent secondary throw if renderer notification callback fails during error handling
      }
    } finally {
      handling = false;
    }
  };

  const onUnhandledRejection = (reason: unknown) => {
    handleFailure("unhandledRejection", reason);
  };
  const onUncaughtException = (error: unknown) => {
    handleFailure("uncaughtException", error);
  };

  proc.on("unhandledRejection", onUnhandledRejection);
  proc.on("uncaughtException", onUncaughtException);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const remove = proc.off?.bind(proc) ?? proc.removeListener?.bind(proc);
    if (remove) {
      remove("unhandledRejection", onUnhandledRejection);
      remove("uncaughtException", onUncaughtException);
    }
    installedProcessErrorHandlers.delete(proc);
  };

  const handle: GlobalProcessErrorHandlerHandle = {
    installed: true,
    alreadyInstalled: false,
    dispose
  };
  installedProcessErrorHandlers.set(proc, handle);
  return handle;
}
