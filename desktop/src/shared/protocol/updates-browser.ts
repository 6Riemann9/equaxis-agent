/**
 * 应用更新检查/下载/安装、交互式浏览器与本地预览服务器协议类型。
 */

export interface PreviewScriptOption {
  name: string;
  command: string;
}

export interface PreviewLogEntry {
  id: string;
  stream: "stdout" | "stderr" | "system";
  text: string;
  timestamp: number;
}

export interface PreviewServerState {
  cwd: string;
  status: "stopped" | "starting" | "running" | "error";
  mode?: "script" | "static" | "url";
  scriptName?: string;
  targetPath?: string;
  revision?: number;
  url?: string;
  pid?: number;
  scripts: PreviewScriptOption[];
  logs: PreviewLogEntry[];
  error?: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseUrl?: string;
  publishedAt?: string;
  releaseNotes?: string;
  checkedAt: string;
  error?: string;
  channel?: "stable" | "beta";
  artifactUrl?: string;
  artifactName?: string;
  blockmapAvailable?: boolean;
  expectedSha512Base64?: string;
  expectedSha256Hex?: string;
  releaseDate?: string;
}

export interface UpdateDownloadResult {
  ok: boolean;
  version: string;
  channel: "stable" | "beta";
  filePath: string;
  byteLength: number;
  sha256Hex: string;
  sha512Base64: string;
  differentialUsed: boolean;
  reusedBytes: number;
  downloadedBytes: number;
  error?: string;
}

export interface UpdateInstallResult {
  ok: boolean;
  version: string;
  channel: "stable" | "beta";
  filePath: string;
  launched: boolean;
  willQuit: boolean;
  mode?: string;
  error?: string;
}

export type BrowserMode = "managed" | "cdp" | "disabled";

export interface DetectedBrowserEntry {
  id: string;
  name: string;
  channel: string;
  executablePath: string;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  type: string;
  webSocketDebuggerUrl?: string;
}

export interface BrowserRuntimeStatus {
  running: boolean;
  mode: BrowserMode;
  ownedProcess: boolean;
  browserVersion?: string;
  cdpEndpoint?: string;
  executablePath?: string;
  profileDir: string;
  activeUrl: string;
  activeTitle: string;
  tabs: BrowserTabInfo[];
  consoleCount: number;
  networkCount: number;
  lastError?: string;
}

export interface BrowserConnectionTestResult {
  ok: boolean;
  mode: BrowserMode;
  cdpEndpoint?: string;
  executablePath?: string;
  browserVersion?: string;
  tabs: BrowserTabInfo[];
  latencyMs?: number;
  detectedBrowsers: DetectedBrowserEntry[];
  error?: string;
}
