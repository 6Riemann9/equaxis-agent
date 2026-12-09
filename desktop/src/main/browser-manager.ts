import os from "node:os";
import path from "node:path";
import type {
  BrowserConnectionTestResult,
  BrowserNavigateResult,
  BrowserRuntimeStatus,
  BrowserScreenshotResult,
  DesktopBrowserSettings,
  DesktopSettings,
  DetectedBrowserEntry
} from "../shared/protocol.js";
import { defaultSettingsPath, readDesktopSettings } from "./desktop-settings.js";
import { importRepoModule } from "./paths.js";
import { defaultBrowserProfileDir, defaultEquaxisHomeDir } from "./settings/shared.js";

interface BrowserControllerInstance {
  configure(browserConfig: Partial<DesktopBrowserSettings>, proxyConfig?: { mode: string; proxyUrl: string; noProxy: string }): void;
  detectBrowsers(): DetectedBrowserEntry[];
  testConnection(overrideConfig?: Partial<DesktopBrowserSettings>): Promise<BrowserConnectionTestResult>;
  getStatus(): BrowserRuntimeStatus;
  launch(): Promise<BrowserRuntimeStatus>;
  stop(): Promise<BrowserRuntimeStatus>;
  navigate(url: string): Promise<BrowserNavigateResult>;
  screenshot(opts?: { fullPage?: boolean }): Promise<BrowserScreenshotResult>;
  dispose(): Promise<void>;
}

interface BrowserRuntimeModule {
  BrowserController: new (options?: Record<string, unknown>) => BrowserControllerInstance;
  clearManagedBrowserProfile(
    profileDir: string,
    options?: { allowedParentDir?: string; allowedParentDirs?: string[]; allowedDirs?: string[] }
  ): Promise<{ cleared: boolean; profileDir: string }>;
}

function buildProxyConfig(settings: DesktopSettings): {
  mode: string;
  proxyUrl: string;
  noProxy: string;
} {
  const noProxy = String(settings.system?.proxyBypassRules ?? "")
    .split(/[;\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",");
  return {
    mode: settings.system?.proxyMode ?? "system",
    proxyUrl: String(settings.system?.proxyUrl ?? "").trim(),
    noProxy
  };
}

/**
 * 桌面端浏览器生命周期管理器：按需惰性桥接 `src/browser-runtime.mjs`，并同步系统设置与代理。
 */
export class BrowserManager {
  private readonly repoRoot: string;
  private readonly settingsFile: string;
  private readonly controllerOptions: Record<string, unknown>;
  private modulePromise: Promise<BrowserRuntimeModule> | null = null;
  private controller: BrowserControllerInstance | null = null;

  constructor(options: {
    repoRoot: string;
    settingsFile?: string;
    controllerOptions?: Record<string, unknown>;
  }) {
    this.repoRoot = options.repoRoot;
    this.settingsFile = options.settingsFile ?? defaultSettingsPath();
    this.controllerOptions = options.controllerOptions ?? {};
  }

  private async loadModule(): Promise<BrowserRuntimeModule> {
    if (!this.modulePromise) {
      this.modulePromise = importRepoModule<BrowserRuntimeModule>(
        "src/browser-runtime.mjs",
        this.repoRoot
      );
    }
    return await this.modulePromise;
  }

  private async getController(settings?: DesktopSettings): Promise<BrowserControllerInstance> {
    const mod = await this.loadModule();
    const effective = settings ?? readDesktopSettings(this.settingsFile);
    if (!this.controller) {
      this.controller = new mod.BrowserController({
        ...this.controllerOptions,
        browserConfig: effective.browser,
        proxyConfig: buildProxyConfig(effective)
      });
    } else {
      this.controller.configure(effective.browser, buildProxyConfig(effective));
    }
    return this.controller;
  }

  syncFromSettings(settings: DesktopSettings): void {
    if (this.controller) {
      this.controller.configure(settings.browser, buildProxyConfig(settings));
    }
  }

  async getStatus(): Promise<BrowserRuntimeStatus> {
    const settings = readDesktopSettings(this.settingsFile);
    if (this.controller) {
      this.controller.configure(settings.browser, buildProxyConfig(settings));
      return this.controller.getStatus();
    }
    return {
      running: false,
      mode: settings.browser.mode,
      ownedProcess: false,
      ...(settings.browser.mode === "cdp" ? { cdpEndpoint: settings.browser.cdpEndpoint } : {}),
      ...(settings.browser.executablePath ? { executablePath: settings.browser.executablePath } : {}),
      profileDir: settings.browser.profileDir,
      activeUrl: "",
      activeTitle: "",
      tabs: [],
      consoleCount: 0,
      networkCount: 0
    };
  }

  async detectBrowsers(): Promise<DetectedBrowserEntry[]> {
    const controller = await this.getController();
    return controller.detectBrowsers();
  }

  async testConnection(
    override?: Partial<DesktopBrowserSettings>
  ): Promise<BrowserConnectionTestResult> {
    const settings = readDesktopSettings(this.settingsFile);
    const controller = await this.getController(settings);
    const mergedOverride = override
      ? { ...settings.browser, ...override }
      : undefined;
    return await controller.testConnection(mergedOverride);
  }

  async launch(): Promise<BrowserRuntimeStatus> {
    const controller = await this.getController();
    return await controller.launch();
  }

  async stop(): Promise<BrowserRuntimeStatus> {
    if (!this.controller) {
      return await this.getStatus();
    }
    return await this.controller.stop();
  }

  async navigate(url: string): Promise<BrowserNavigateResult> {
    const controller = await this.getController();
    return await controller.navigate(url);
  }

  async screenshot(fullPage?: boolean): Promise<BrowserScreenshotResult> {
    const controller = await this.getController();
    return await controller.screenshot({ fullPage });
  }

  async clearProfile(): Promise<{ cleared: boolean; profileDir: string }> {
    const settings = readDesktopSettings(this.settingsFile);
    if (this.controller) {
      await this.controller.stop();
    }
    const mod = await this.loadModule();
    const normKey = (p: string): string => {
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const settingsDir = path.resolve(path.dirname(path.resolve(this.settingsFile)));
    const homeDir = path.resolve(os.homedir());
    const tmpRoot = path.resolve(os.tmpdir());
    const rootOfSettings = path.parse(settingsDir).root;
    const isIsolatedSettingsDir =
      normKey(settingsDir) !== normKey(rootOfSettings) &&
      normKey(settingsDir) !== normKey(homeDir) &&
      normKey(settingsDir) !== normKey(tmpRoot);

    const allowedDirs = [defaultBrowserProfileDir()];
    const rawTarget = String(settings.browser.profileDir ?? "").trim();
    if (rawTarget && isIsolatedSettingsDir) {
      const resolvedTarget = path.resolve(rawTarget);
      const rel = path.relative(normKey(settingsDir), normKey(resolvedTarget));
      if (
        rel &&
        rel !== "." &&
        rel !== ".." &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel) &&
        path.basename(resolvedTarget).toLowerCase().startsWith("browser-prof")
      ) {
        allowedDirs.push(resolvedTarget);
      }
    }

    const allowedParentDirs = [
      ...new Set([
        path.join(defaultEquaxisHomeDir(), "browser-profiles"),
        path.join(settingsDir, "browser-profiles")
      ])
    ];

    return await mod.clearManagedBrowserProfile(settings.browser.profileDir, {
      allowedDirs,
      allowedParentDirs
    });
  }

  async dispose(): Promise<void> {
    if (this.controller) {
      await this.controller.dispose().catch(() => undefined);
    }
  }
}
