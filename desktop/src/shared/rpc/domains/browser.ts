import type {
  BrowserConnectionTestResult,
  BrowserNavigateResult,
  BrowserRuntimeStatus,
  BrowserScreenshotResult,
  DesktopBrowserSettings,
  DetectedBrowserEntry
} from "../../protocol.js";

/** 托管浏览器与 CDP 探测领域 RPC 方法列表 */
export const BROWSER_RPC_METHODS = [
  "browserStatus",
  "browserDetect",
  "browserTestConnection",
  "browserLaunch",
  "browserStop",
  "browserNavigate",
  "browserScreenshot",
  "browserClearProfile"
] as const;

/** 浏览器控制领域 RPC 参数与返回类型契约 */
export interface BrowserRpcSchema {
  browserStatus: {
    params: void;
    result: BrowserRuntimeStatus;
  };
  browserDetect: {
    params: void;
    result: DetectedBrowserEntry[];
  };
  browserTestConnection: {
    params?: {
      override?: Partial<DesktopBrowserSettings>;
    };
    result: BrowserConnectionTestResult;
  };
  browserLaunch: {
    params: void;
    result: BrowserRuntimeStatus;
  };
  browserStop: {
    params: void;
    result: BrowserRuntimeStatus;
  };
  browserNavigate: {
    params: { url: string };
    result: BrowserNavigateResult;
  };
  browserScreenshot: {
    params?: { fullPage?: boolean };
    result: BrowserScreenshotResult;
  };
  browserClearProfile: {
    params: void;
    result: { cleared: boolean; profileDir: string };
  };
}
