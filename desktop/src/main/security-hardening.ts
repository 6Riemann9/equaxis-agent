import fs from "node:fs";
import path from "node:path";

const DEFAULT_APP_SCHEME = "equaxis";
const DEFAULT_APP_HOST = "app";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_MAIN_ORIGIN_PERMISSIONS = new Set([
  "notifications",
  "clipboard-sanitized-write",
  "clipboard-read"
]);

export interface TrustedOriginOptions {
  isPackaged?: boolean;
  env?: NodeJS.ProcessEnv;
  appScheme?: string;
}

export interface ResolveIsTrulyPackagedOptions {
  appIsPackaged?: boolean;
  execPath?: string;
  resourcesPath?: string;
  fsExistsSync?: (targetPath: string) => boolean;
}

/**
 * 判定当前进程是否为真实生产打包态（Fail-Closed，不受任何环境变量影响）：
 * Windows 开发模式在 `node_modules/electron/dist/` 下运行品牌化副本 `equaxis-desktop.exe` 时，
 * Electron 仅因可执行文件名非 `electron.exe` 会将 `app.isPackaged` 误判为 true。
 * 仅当二进制位于开发目录 `node_modules/electron/dist/`，或资源目录仅含 `default_app.asar`
 * 且不存在 `app.asar` / `app/package.json` 时，才判定为未打包开发态。
 */
export function resolveIsTrulyPackaged(options: ResolveIsTrulyPackagedOptions = {}): boolean {
  if (!options.appIsPackaged) return false;
  const execPath = typeof options.execPath === "string" ? options.execPath : "";
  const normalizedExec = execPath.replace(/\\/g, "/").toLowerCase();
  if (normalizedExec.includes("/node_modules/electron/dist/")) {
    return false;
  }
  const resourcesPath =
    typeof options.resourcesPath === "string" && options.resourcesPath.trim()
      ? options.resourcesPath.trim()
      : execPath
        ? path.join(path.dirname(execPath), "resources")
        : "";
  if (resourcesPath) {
    const exists = options.fsExistsSync ?? fs.existsSync;
    try {
      const hasDefaultApp = exists(path.join(resourcesPath, "default_app.asar"));
      const hasPackagedApp =
        exists(path.join(resourcesPath, "app.asar")) ||
        exists(path.join(resourcesPath, "app", "package.json"));
      if (hasDefaultApp && !hasPackagedApp) {
        return false;
      }
    } catch {
      // catch-ok: 资源探测异常时按 Fail-Closed 视为生产打包态
    }
  }
  return true;
}

export interface WindowOpenRateLimitOptions {
  maxPerMinute?: number;
  now?: () => number;
  openExternal: (url: string) => void | Promise<void>;
  isAllowedOrigin?: (url: string) => boolean;
}

export interface IpcSenderEventLike {
  sender?: unknown;
  senderFrame?: { url?: string | null } | null;
}

export interface AssertIpcSenderOptions extends TrustedOriginOptions {
  getMainWindow?: () => {
    isDestroyed?: () => boolean;
    webContents?: { mainFrame?: unknown };
  } | null;
  getManagedWindows?: () => Array<{
    isDestroyed?: () => boolean;
    webContents?: { mainFrame?: unknown };
  }>;
}

/**
 * 校验给定 URL 是否为合法本地开发服务器环回地址（仅限 http/https + loopback 主机）。
 */
export function isAllowedLoopbackDevUrl(rawUrl: string | undefined | null): string | null {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // catch-ok: 开发 URL 解析失败时 Fail-Closed 返回 null。
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const cleanHost = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!LOOPBACK_HOSTS.has(cleanHost)) return null;
  return parsed.toString();
}

/**
 * 解析主窗口入口 URL：
 * - 打包态（`isPackaged === true`）彻底忽略一切 DEV_URL 环境变量，强制加载 `equaxis://app/index.html`；
 * - 未打包开发态仅接受经环回地址校验的开发服务器 URL，异常值一律安全回退。
 */
export function resolveMainWindowEntryUrl(options: TrustedOriginOptions = {}): string {
  const appScheme = options.appScheme || DEFAULT_APP_SCHEME;
  const packagedEntry = `${appScheme}://${DEFAULT_APP_HOST}/index.html`;
  if (options.isPackaged) {
    return packagedEntry;
  }
  const env = options.env ?? process.env;
  const rawDevUrl = env.EQUAXIS_DEV_URL?.trim() || env.VITE_DEV_SERVER_URL?.trim() || "";
  const safeDevUrl = isAllowedLoopbackDevUrl(rawDevUrl);
  if (safeDevUrl) {
    return safeDevUrl;
  }
  if (rawDevUrl) {
    console.warn(`[Equaxis Security] Rejected unsafe dev server URL; falling back to ${packagedEntry}`);
  }
  return packagedEntry;
}

/**
 * 判断 URL 是否归属于受信任的 Equaxis 桌面应用主源（`equaxis://app/` 或开发态允许的 loopback dev origin）。
 */
export function isTrustedAppOrigin(rawUrl: string | undefined | null, options: TrustedOriginOptions = {}): boolean {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // catch-ok: 非法 URL 一律视为不可信来源。
    return false;
  }
  const appScheme = (options.appScheme || DEFAULT_APP_SCHEME).toLowerCase();
  if (parsed.protocol === `${appScheme}:` && parsed.hostname.toLowerCase() === DEFAULT_APP_HOST) {
    return true;
  }
  if (!options.isPackaged) {
    const env = options.env ?? process.env;
    const rawDevUrl = env.EQUAXIS_DEV_URL?.trim() || env.VITE_DEV_SERVER_URL?.trim() || "";
    const safeDevUrl = isAllowedLoopbackDevUrl(rawDevUrl);
    if (safeDevUrl && parsed.origin === new URL(safeDevUrl).origin) {
      return true;
    }
  }
  return false;
}

/**
 * 安装会话级权限请求与权限检查拦截器（Fail-Closed）。
 */
export function installSessionPermissionHandlers(
  targetSession: {
    setPermissionRequestHandler?: (
      handler: (webContents: unknown, permission: string, callback: (granted: boolean) => void, details: any) => void
    ) => void;
    setPermissionCheckHandler?: (
      handler: (webContents: unknown, permission: string, requestingOrigin: string, details: any) => boolean
    ) => void;
  } | null | undefined,
  options: TrustedOriginOptions & {
    isVoiceMediaAllowed?: () => boolean;
    isManagedWebContents?: (webContents: unknown) => boolean;
  } = {}
): void {
  if (!targetSession) return;

  const isPermissionPermitted = (
    originUrl: string | undefined | null, permission: string, webContents: unknown, isMainFrame?: boolean
  ): boolean => {
    if (isMainFrame === false) return false;
    if (!isTrustedAppOrigin(originUrl, options)) {
      return false;
    }
    if (permission === "local-fonts") {
      return isMainFrame === true && Boolean(options.isManagedWebContents?.(webContents));
    }
    if (ALLOWED_MAIN_ORIGIN_PERMISSIONS.has(permission)) {
      return true;
    }
    if (permission === "media") {
      return Boolean(options.isVoiceMediaAllowed?.());
    }
    return false;
  };

  if (typeof targetSession.setPermissionCheckHandler === "function") {
    targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      const origin =
        requestingOrigin ||
        details?.securityOrigin ||
        details?.requestingUrl ||
        (webContents as { getURL?: () => string })?.getURL?.() ||
        "";
      return isPermissionPermitted(origin, permission, webContents, details?.isMainFrame);
    });
  }

  if (typeof targetSession.setPermissionRequestHandler === "function") {
    targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const origin =
        details?.securityOrigin ||
        details?.requestingUrl ||
        (webContents as { getURL?: () => string })?.getURL?.() ||
        "";
      callback(isPermissionPermitted(origin, permission, webContents, details?.isMainFrame));
    });
  }
}

/**
 * 创建带可信来源校验与每分钟频率上限的 `setWindowOpenHandler`，阻止预览页弹窗泛滥或外域劫持。
 */
export function createRateLimitedWindowOpenHandler(
  options: WindowOpenRateLimitOptions
): (details: { url: string; referrer?: { url?: string }; frameName?: string }) => { action: "deny" } {
  const maxPerMinute = options.maxPerMinute ?? 10;
  const now = options.now ?? (() => Date.now());
  const recentTimestamps: number[] = [];

  return (details) => {
    const rawUrl = typeof details?.url === "string" ? details.url.trim() : "";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      // catch-ok: 非法 window.open 目标 URL 直接拒绝。
      return { action: "deny" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { action: "deny" };
    }
    if (parsed.username || parsed.password) {
      return { action: "deny" };
    }
    const referrerUrl = typeof details?.referrer?.url === "string" ? details.referrer.url.trim() : "";
    if (options.isAllowedOrigin && (!referrerUrl || !options.isAllowedOrigin(referrerUrl))) {
      return { action: "deny" };
    }

    const currentMs = now();
    while (recentTimestamps.length > 0 && currentMs - recentTimestamps[0] >= 60_000) {
      recentTimestamps.shift();
    }
    if (recentTimestamps.length >= maxPerMinute) {
      console.warn(`[Equaxis Security] Rate-limited excessive window.open (${maxPerMinute}/min): ${parsed.origin}`);
      return { action: "deny" };
    }
    recentTimestamps.push(currentMs);
    void Promise.resolve(options.openExternal(parsed.toString())).catch((err) => {
      console.warn(
        "[Equaxis Security] window.open openExternal failed:",
        err instanceof Error ? err.message : String(err)
      );
    });
    return { action: "deny" };
  };
}

/**
 * 安装全局 WebContents 导航/重定向隔离守卫，阻断主文档劫持跳转至非应用主源。
 */
export function installWebContentsNavigationGuards(
  targetApp: { on?: (...args: any[]) => any } | null | undefined,
  options: TrustedOriginOptions = {}
): void {
  if (!targetApp || typeof targetApp.on !== "function") return;

  targetApp.on("web-contents-created", (_event: unknown, contents: {
    getType?: () => string;
    on?: (...args: any[]) => any;
  }) => {
    if (!contents || typeof contents.on !== "function") return;
    if (typeof contents.getType === "function" && contents.getType() !== "window") {
      return;
    }
    const guardNav = (navEvent: { preventDefault?: () => void }, targetUrl: string) => {
      if (!isTrustedAppOrigin(targetUrl, options)) {
        navEvent?.preventDefault?.();
      }
    };
    const isAllowedSubframeUrl = (targetUrl: string): boolean => {
      if (isTrustedAppOrigin(targetUrl, options)) return true;
      if (targetUrl === "about:blank" || targetUrl === "about:srcdoc") return true;
      let parsed: URL;
      try {
        parsed = new URL(String(targetUrl ?? ""));
      } catch {
        return false;
      }
      if (parsed.protocol === "equaxis-sandbox:") return true;
      if (parsed.protocol === "blob:") {
        return Boolean(parsed.origin && parsed.origin !== "null" && isTrustedAppOrigin(parsed.origin, options));
      }
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password &&
        LOOPBACK_HOSTS.has(parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase())
      ) {
        return true;
      }
      return false;
    };
    const guardFrameNav = (
      firstArg: { url?: string; isMainFrame?: boolean; preventDefault?: () => void } | undefined,
      secondUrl?: string,
      _isInPlace?: boolean,
      fourthIsMainFrame?: boolean
    ) => {
      const targetUrl =
        typeof firstArg?.url === "string"
          ? firstArg.url
          : typeof secondUrl === "string"
            ? secondUrl
            : "";
      const isMainFrame =
        typeof firstArg?.isMainFrame === "boolean"
          ? firstArg.isMainFrame
          : typeof fourthIsMainFrame === "boolean"
            ? fourthIsMainFrame
            : true;
      if (isMainFrame ? !isTrustedAppOrigin(targetUrl, options) : !isAllowedSubframeUrl(targetUrl)) {
        firstArg?.preventDefault?.();
      }
    };
    contents.on("will-navigate", guardNav);
    contents.on("will-redirect", guardNav);
    contents.on("will-frame-navigate", guardFrameNav);
    contents.on("will-attach-webview", (attachEvent: { preventDefault?: () => void }) => {
      attachEvent?.preventDefault?.();
    });
  });
}

/**
 * IPC 调用方来源帧强校验：拦截任何来自外域、预览页、MCP 沙箱或非主窗口主帧的 `equaxis:*` 调用。
 */
export function assertTrustedIpcSender(
  event: IpcSenderEventLike | undefined | null,
  options: AssertIpcSenderOptions = {}
): void {
  const frameUrl = event?.senderFrame?.url;
  if (!isTrustedAppOrigin(frameUrl, options)) {
    throw new Error(`Untrusted IPC sender blocked: ${String(frameUrl ?? "<missing-sender-frame>")}`);
  }

  const candidateWindows: Array<{ webContents: { mainFrame?: unknown } }> = [];
  const seenWebContents = new Set<unknown>();
  const addCandidate = (
    win: { isDestroyed?: () => boolean; webContents?: { mainFrame?: unknown } } | null | undefined
  ) => {
    if (!win || win.isDestroyed?.() || !win.webContents) return;
    if (seenWebContents.has(win.webContents)) return;
    seenWebContents.add(win.webContents);
    candidateWindows.push({ webContents: win.webContents });
  };

  if (options.getManagedWindows) {
    for (const win of options.getManagedWindows()) {
      addCandidate(win);
    }
  }
  addCandidate(options.getMainWindow?.());

  if (candidateWindows.length === 0) {
    throw new Error("Untrusted IPC sender blocked: no active managed window");
  }

  if (event?.sender) {
    const matched = candidateWindows.find((win) => event.sender === win.webContents);
    if (!matched) {
      throw new Error("Untrusted IPC sender blocked: non-main WebContents");
    }
    if (matched.webContents.mainFrame && event?.senderFrame !== matched.webContents.mainFrame) {
      throw new Error("Untrusted IPC sender blocked: non-main frame");
    }
    return;
  }

  const frameMatched = candidateWindows.some(
    (win) => !win.webContents.mainFrame || event?.senderFrame === win.webContents.mainFrame
  );
  if (!frameMatched) {
    throw new Error("Untrusted IPC sender blocked: non-main frame");
  }
}
