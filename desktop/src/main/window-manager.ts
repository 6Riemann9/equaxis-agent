import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import type {
  DeepLinkActionPayload,
  DesktopAppAction,
  ManagedWindowSummary,
  WindowOpenSessionInput,
  WindowOpenSessionResult,
  WindowSetScopeInput
} from "../shared/protocol.js";
import {
  attachWindowBoundsController,
  clampWindowBoundsToWorkArea,
  loadWindowBoundsState,
  resolveWorkAreaForBounds,
  type ScreenLike,
  type WindowBoundsConstraints
} from "./window-bounds.js";
import { handleTrayToggleWindow } from "./window-shell-helpers.js";
import {
  bringManagedWindowToFront,
  buildWindowEntryUrl,
  extractAgentEventScope,
  extractPreviewEventScope,
  extractPtyEventScope,
  isE2eBackgroundMode,
  matchesWindowScope,
  normalizeScopeProjectRoot,
  resolveBoundsFileForWindow,
  sanitizeWindowBoundsId,
  sendWhenMainFrameReady,
  type WindowEmitScope,
  type WindowEntryTarget
} from "./window-scope.js";

export {
  bringManagedWindowToFront,
  buildWindowEntryUrl,
  extractAgentEventScope,
  extractPreviewEventScope,
  extractPtyEventScope,
  isE2eBackgroundMode,
  matchesWindowScope,
  normalizeScopeProjectRoot,
  resolveBoundsFileForWindow,
  sanitizeWindowBoundsId,
  type WindowEmitScope,
  type WindowEntryTarget
};

export interface ManagedWindowRecord {
  windowId: string;
  win: BrowserWindow;
  isPrimary: boolean;
  sessionId?: string;
  projectRoot?: string;
  compact?: boolean;
  boundsFilePath: string | null;
  createdAt: number;
  pendingMaximizeOnShow: boolean;
}

export interface WebContentsContextMenuParamsLike {
  isEditable?: boolean;
  selectionText?: string;
  editFlags?: {
    canCut?: boolean;
    canCopy?: boolean;
    canPaste?: boolean;
    canSelectAll?: boolean;
  };
}

export interface WebContentsContextMenuItemTemplate {
  label?: string;
  role?: "cut" | "copy" | "paste" | "selectAll";
  type?: "separator";
  enabled?: boolean;
}

export interface NativeContextMenuLike {
  popup?: (options?: { window?: BrowserWindow }) => void;
}

const registeredContextMenuWebContents = new WeakSet<object>();

/**
 * 按选区与可编辑态动态生成中/英原生编辑上下文菜单模板；非可编辑且无选中文本时返回空数组以避让自定义右键区域。
 */
export function buildWebContentsContextMenuTemplate(
  params: WebContentsContextMenuParamsLike | null | undefined,
  locale?: string | null
): WebContentsContextMenuItemTemplate[] {
  const isEn = locale === "en";
  const selection = typeof params?.selectionText === "string" ? params.selectionText.trim() : "";
  const hasSelection = selection.length > 0;
  const isEditable = Boolean(params?.isEditable);
  const flags = params?.editFlags ?? {};

  if (isEditable) {
    return [
      { label: isEn ? "Cut" : "剪切", role: "cut", enabled: flags.canCut ?? hasSelection },
      { label: isEn ? "Copy" : "复制", role: "copy", enabled: flags.canCopy ?? hasSelection },
      { label: isEn ? "Paste" : "粘贴", role: "paste", enabled: flags.canPaste ?? true },
      { type: "separator" },
      { label: isEn ? "Select All" : "全选", role: "selectAll", enabled: flags.canSelectAll ?? true }
    ];
  }

  if (hasSelection) {
    return [{ label: isEn ? "Copy" : "复制", role: "copy", enabled: flags.canCopy ?? true }];
  }

  return [];
}

/**
 * 为受管窗口的 webContents 幂等挂载原生 `context-menu` 处理器，遵循 `event.defaultPrevented` 避让内部自定义右键菜单。
 */
export function registerWebContentsContextMenu(
  win: BrowserWindow | null | undefined,
  options: {
    buildMenu: (template: WebContentsContextMenuItemTemplate[]) => NativeContextMenuLike | null | undefined;
    getLocale?: () => string | null | undefined;
  }
): boolean {
  const wc = (win as unknown as {
    webContents?: {
      on?: (
        event: string,
        listener: (event: { defaultPrevented?: boolean } | undefined, params: WebContentsContextMenuParamsLike) => void
      ) => unknown;
      isDestroyed?: () => boolean;
    };
  } | null | undefined)?.webContents;
  if (!win || !wc || typeof wc.on !== "function") return false;
  if (registeredContextMenuWebContents.has(wc)) return false;
  registeredContextMenuWebContents.add(wc);

  wc.on("context-menu", (event, params) => {
    if (event?.defaultPrevented) return;
    if (win.isDestroyed?.() || wc.isDestroyed?.()) return;
    const template = buildWebContentsContextMenuTemplate(params, options.getLocale?.());
    if (template.length === 0) return;
    const menu = options.buildMenu(template);
    menu?.popup?.({ window: win });
  });
  return true;
}

export interface WindowManagerOptions {
  getUserDataDir: () => string | null;
  isE2e?: boolean;
  isBackgroundE2e?: boolean;
  constraints?: Partial<WindowBoundsConstraints>;
  getScreenApi: () => ScreenLike | null;
  shouldCloseToTray: () => boolean;
  buildWindowOptions: (initialBounds: {
    x?: number;
    y?: number;
    width: number;
    height: number;
    minWidth: number;
    minHeight: number;
  }) => BrowserWindowConstructorOptions;
  createBrowserWindow: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  getEntryTarget: () => WindowEntryTarget;
  configureWebContents?: (win: BrowserWindow, record: ManagedWindowRecord) => void;
  buildContextMenu?: (template: WebContentsContextMenuItemTemplate[]) => NativeContextMenuLike | null | undefined;
  getContextMenuLocale?: () => string | null | undefined;
  applyWindowChrome?: (win: BrowserWindow) => void;
  onPrimaryWindowReady?: (win: BrowserWindow) => void;
  onWindowSessionEnd?: () => void;
  onWindowListChanged?: () => void;
}

const DEFAULT_CONSTRAINTS: WindowBoundsConstraints = {
  defaultWidth: 1440,
  defaultHeight: 920,
  minWidth: 1024,
  minHeight: 680
};

export class WindowManager {
  private readonly windows = new Map<string, ManagedWindowRecord>();
  private readonly constraints: WindowBoundsConstraints;
  private primaryWindowId: string | null = null;
  private nextSecondarySeq = 1;

  constructor(private readonly options: WindowManagerOptions) {
    this.constraints = { ...DEFAULT_CONSTRAINTS, ...options.constraints };
  }

  private isWindowAlive(win: BrowserWindow | null | undefined): win is BrowserWindow {
    return Boolean(win && !win.isDestroyed?.() && !win.webContents?.isDestroyed?.());
  }

  private toSummary(record: ManagedWindowRecord): ManagedWindowSummary {
    let focused = false;
    let visible = false;
    try {
      focused = Boolean(record.win.isFocused?.());
      visible = Boolean(record.win.isVisible?.());
    } catch {
      // catch-ok: window focus/visibility state may be unavailable during teardown
    }
    return {
      windowId: record.windowId,
      isPrimary: record.isPrimary,
      sessionId: record.sessionId,
      projectRoot: record.projectRoot,
      compact: Boolean(record.compact),
      focused,
      visible
    };
  }

  private allocateSecondaryWindowId(sessionId: string): string {
    const slug = sanitizeWindowBoundsId(sessionId).slice(0, 40) || "session";
    const candidate = `session-${slug}`;
    if (!this.windows.has(candidate)) return candidate;
    while (this.windows.has(`session-${slug}-${this.nextSecondarySeq}`)) {
      this.nextSecondarySeq += 1;
    }
    const allocated = `session-${slug}-${this.nextSecondarySeq}`;
    this.nextSecondarySeq += 1;
    return allocated;
  }

  private isBackgroundMode(): boolean {
    return this.options.isBackgroundE2e ?? isE2eBackgroundMode(Boolean(this.options.isE2e));
  }

  private revealWindow(record: ManagedWindowRecord): void {
    if (record.win.isDestroyed?.()) return;
    bringManagedWindowToFront(record.win, Boolean(this.options.isE2e), this.isBackgroundMode());
    if (record.pendingMaximizeOnShow && !record.win.isDestroyed?.()) {
      record.pendingMaximizeOnShow = false;
      record.win.maximize?.();
    }
  }

  private async createManagedWindow(opts: {
    windowId: string;
    isPrimary: boolean;
    startHidden?: boolean;
    sessionId?: string;
    projectRoot?: string;
    compact?: boolean;
  }): Promise<ManagedWindowRecord> {
    const userDataDir = this.options.getUserDataDir();
    const boundsFilePath = userDataDir ? resolveBoundsFileForWindow(userDataDir, opts.windowId, opts.isPrimary) : null;
    const savedBounds = boundsFilePath ? loadWindowBoundsState(boundsFilePath) : null;
    const screenApi = this.options.getScreenApi();
    const workArea = resolveWorkAreaForBounds(screenApi, savedBounds);
    const initialBounds = clampWindowBoundsToWorkArea(
      savedBounds ?? { width: this.constraints.defaultWidth, height: this.constraints.defaultHeight },
      workArea,
      this.constraints
    );
    const startHidden = Boolean(opts.startHidden);
    const rawWinOptions = this.options.buildWindowOptions(initialBounds);
    // 后台 E2E 创建窗口时强制初始隐藏，随后通过 revealWindow -> showInactive 保持可交互且不抢系统前台焦点
    const winOptions =
      this.isBackgroundMode() && rawWinOptions.show !== false
        ? { ...rawWinOptions, show: false }
        : rawWinOptions;
    const win = this.options.createBrowserWindow(winOptions);

    const record: ManagedWindowRecord = {
      windowId: opts.windowId,
      win,
      isPrimary: opts.isPrimary,
      sessionId: opts.sessionId,
      projectRoot: opts.projectRoot,
      compact: Boolean(opts.compact),
      boundsFilePath,
      createdAt: Date.now(),
      pendingMaximizeOnShow: Boolean(savedBounds?.isMaximized)
    };
    this.windows.set(opts.windowId, record);
    if (opts.isPrimary) this.primaryWindowId = opts.windowId;

    this.options.configureWebContents?.(win, record);
    if (this.options.buildContextMenu) {
      registerWebContentsContextMenu(win, {
        buildMenu: this.options.buildContextMenu,
        getLocale: this.options.getContextMenuLocale
      });
    }
    attachWindowBoundsController({
      win,
      screenApi,
      stateFile: boundsFilePath,
      initialBounds,
      initialIsMaximized: record.pendingMaximizeOnShow,
      constraints: this.constraints
    });

    if (typeof win.on === "function") {
      win.on("focus", () => { win.flashFrame?.(false); });
      win.on("close", (event: { preventDefault?: () => void }) => {
        if (record.isPrimary && this.options.shouldCloseToTray()) {
          event.preventDefault?.();
          win.hide?.();
        }
      });
      win.on("session-end", () => { this.options.onWindowSessionEnd?.(); });
      win.on("closed", () => {
        record.pendingMaximizeOnShow = false;
        this.windows.delete(record.windowId);
        if (record.isPrimary && this.primaryWindowId === record.windowId) this.primaryWindowId = null;
        this.options.onWindowListChanged?.();
      });
      win.once?.("ready-to-show", () => {
        if (record.isPrimary) this.options.onPrimaryWindowReady?.(win);
        if (!startHidden) this.revealWindow(record);
      });
    }

    const entryTarget = this.options.getEntryTarget();
    const hasLaunchQuery = Boolean(opts.sessionId || opts.projectRoot || opts.compact);
    if (hasLaunchQuery || entryTarget.entryUrl) {
      const scopeParams = {
        sessionId: opts.sessionId,
        projectRoot: opts.projectRoot,
        compact: opts.compact
      };
      const targetUrl = hasLaunchQuery
        ? buildWindowEntryUrl(entryTarget, scopeParams)
        : entryTarget.entryUrl!;
      try {
        await win.loadURL(targetUrl);
      } catch (err) {
        const fallbackBase = entryTarget.fallbackEntryUrl?.trim();
        const fallbackUrl = fallbackBase
          ? hasLaunchQuery
            ? buildWindowEntryUrl({ entryUrl: fallbackBase }, scopeParams)
            : fallbackBase
          : "";
        if (fallbackUrl && fallbackUrl !== targetUrl && !win.isDestroyed?.()) {
          console.warn(
            `[Equaxis WindowManager] Failed to load URL (${targetUrl}); falling back to ${fallbackUrl}:`,
            err instanceof Error ? err.message : String(err)
          );
          await win.loadURL(fallbackUrl);
        } else {
          throw err;
        }
      }
    } else if (entryTarget.htmlFilePath) {
      await win.loadFile(entryTarget.htmlFilePath);
    }

    if (record.isPrimary) this.options.onPrimaryWindowReady?.(win);
    if (!startHidden && !win.isDestroyed?.() && !win.isVisible?.()) this.revealWindow(record);
    this.options.onWindowListChanged?.();
    return record;
  }

  async createPrimaryWindow(options: { startHidden?: boolean } = {}): Promise<BrowserWindow> {
    const existing = this.getPrimaryWindow();
    if (existing) return existing;
    const record = await this.createManagedWindow({ windowId: "primary", isPrimary: true, startHidden: options.startHidden });
    return record.win;
  }

  async showOrCreatePrimaryWindow(): Promise<BrowserWindow> {
    const existing = this.getPrimaryWindow();
    if (existing) {
      const record = this.windows.get(this.primaryWindowId ?? "primary");
      if (record) this.revealWindow(record);
      else bringManagedWindowToFront(existing, Boolean(this.options.isE2e), this.isBackgroundMode());
      return existing;
    }
    return await this.createPrimaryWindow({ startHidden: false });
  }

  togglePrimaryFromTray(): "shown" | "hidden" | "noop" {
    const primary = this.getPrimaryWindow();
    const res = handleTrayToggleWindow(primary);
    if (res === "noop") {
      void this.showOrCreatePrimaryWindow();
      return res;
    }
    if (res === "shown" && primary && !primary.isDestroyed?.()) this.applyPendingMaximize(primary);
    return res;
  }

  async openSessionWindow(input: WindowOpenSessionInput): Promise<WindowOpenSessionResult> {
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) throw new Error("sessionId is required to open a session window");
    const projectRoot = typeof input.projectRoot === "string" && input.projectRoot.trim() ? input.projectRoot.trim() : undefined;
    const compact = Boolean(input.compact);

    for (const record of this.windows.values()) {
      if (!this.isWindowAlive(record.win)) continue;
      if (record.sessionId === sessionId) {
        if (projectRoot && !record.projectRoot) record.projectRoot = projectRoot;
        this.revealWindow(record);
        return { windowId: record.windowId, reused: true };
      }
    }

    const windowId = this.allocateSecondaryWindowId(sessionId);
    await this.createManagedWindow({ windowId, isPrimary: false, startHidden: false, sessionId, projectRoot, compact });
    return { windowId, reused: false };
  }

  setWindowScope(target: { windowId?: string; webContents?: unknown }, patch: WindowSetScopeInput): ManagedWindowSummary | null {
    const record = target.windowId
      ? this.windows.get(target.windowId) ?? null
      : target.webContents ? this.getWindowByWebContents(target.webContents) : null;
    if (!record || !this.isWindowAlive(record.win)) return null;
    if ("sessionId" in patch) {
      record.sessionId = typeof patch.sessionId === "string" && patch.sessionId.trim() ? patch.sessionId.trim() : undefined;
    }
    if ("projectRoot" in patch) {
      record.projectRoot = typeof patch.projectRoot === "string" && patch.projectRoot.trim() ? patch.projectRoot.trim() : undefined;
    }
    if (typeof patch.compact === "boolean") record.compact = patch.compact;
    this.options.onWindowListChanged?.();
    return this.toSummary(record);
  }

  listWindows(): ManagedWindowSummary[] {
    const result: ManagedWindowSummary[] = [];
    for (const record of this.windows.values()) {
      if (this.isWindowAlive(record.win)) result.push(this.toSummary(record));
    }
    return result;
  }

  getWindowByWebContents(wc: unknown): ManagedWindowRecord | null {
    if (!wc) return null;
    for (const record of this.windows.values()) {
      if (this.isWindowAlive(record.win) && record.win.webContents === wc) return record;
    }
    return null;
  }

  isManagedWebContents(wc: unknown): boolean {
    return this.getWindowByWebContents(wc) !== null;
  }

  isAnyFocused(): boolean {
    for (const record of this.windows.values()) {
      if (!this.isWindowAlive(record.win)) continue;
      try {
        if (record.win.isFocused?.()) return true;
      } catch {
        // catch-ok: window focus check may throw while closing
      }
    }
    return false;
  }

  getPrimaryWindow(): BrowserWindow | null {
    if (this.primaryWindowId) {
      const primary = this.windows.get(this.primaryWindowId);
      if (primary && this.isWindowAlive(primary.win)) return primary.win;
    }
    for (const record of this.windows.values()) {
      if (record.isPrimary && this.isWindowAlive(record.win)) {
        this.primaryWindowId = record.windowId;
        return record.win;
      }
    }
    return null;
  }

  getManagedWindows(): BrowserWindow[] {
    return Array.from(this.windows.values())
      .filter((record) => this.isWindowAlive(record.win))
      .map((record) => record.win);
  }

  applyPendingMaximize(win: BrowserWindow | null | undefined): void {
    if (!win) return;
    for (const record of this.windows.values()) {
      if (record.win === win && record.pendingMaximizeOnShow) {
        record.pendingMaximizeOnShow = false;
        win.maximize?.();
        return;
      }
    }
  }

  emitToRenderer(channel: string, payload: unknown, scope?: WindowEmitScope): void {
    for (const record of this.windows.values()) {
      if (!this.isWindowAlive(record.win) || !matchesWindowScope(record, scope)) continue;
      try {
        record.win.webContents.send(channel, payload);
      } catch {
        // catch-ok: renderer webContents may close between check and send
      }
    }
  }

  async dispatchAppAction(
    action: DesktopAppAction,
    preferredWindow?: BrowserWindow | null,
    deepLinkPayload?: DeepLinkActionPayload
  ): Promise<void> {
    const target = preferredWindow && this.isWindowAlive(preferredWindow) ? preferredWindow : await this.showOrCreatePrimaryWindow();
    if (!target || target.isDestroyed?.()) return;
    if (action.type === "quick_entry") target.webContents.focus?.();
    if (deepLinkPayload) sendWhenMainFrameReady(target, "equaxis:event:deep-link", deepLinkPayload);
    sendWhenMainFrameReady(target, "equaxis:event:app.action", action);
  }

  applyThemeChromeAll(): void {
    if (!this.options.applyWindowChrome) return;
    for (const record of this.windows.values()) {
      if (this.isWindowAlive(record.win)) this.options.applyWindowChrome(record.win);
    }
  }

  flashAttention(targetWindow?: BrowserWindow | null): void {
    const target = targetWindow && this.isWindowAlive(targetWindow) ? targetWindow : this.getPrimaryWindow();
    if (!target || target.isDestroyed?.()) return;
    try {
      if (!target.isFocused?.()) target.flashFrame?.(true);
    } catch {
      // catch-ok: flashFrame unsupported on some headless platforms
    }
  }

  dispose(): void {
    this.windows.clear();
    this.primaryWindowId = null;
  }
}
