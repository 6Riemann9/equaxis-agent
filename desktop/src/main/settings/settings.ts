import path from "node:path";
import type {
  AccentColorOption,
  BrandThemeId,
  CodeThemeDark,
  CodeThemeLight,
  ConnectorPolicyMap,
  DefaultTranscriptView,
  DesktopSettings,
  DesktopSettingsPatch,
  ExternalIdePreference,
  InactiveArchivePolicy,
  MidTurnSendMode,
  MotionPreference,
  NetworkProfile,
  NotificationSoundPreset,
  OutputStyleOption,
  PermissionMode,
  ProxyMode,
  SettingsExportBundle,
  SettingsImportResult,
  ThemePreference,
  TranscriptTextSize,
  TranscriptWidthOption,
  WindowCloseBehavior,
  WorktreeLocationOption
} from "../../shared/protocol.js";
import { isDesktopFontChoice, isFontFamily } from "../../shared/fonts.js";
import { DEFAULT_MASCOT, mergeMascotSettings } from "../../shared/mascot.js";
import {
  ALL_WORKBENCH_SHORTCUT_ACTIONS,
  DEFAULT_WORKBENCH_SHORTCUTS,
  normalizeShortcutCombo
} from "../../shared/shortcuts.js";
import {
  atomicWriteJsonFile,
  defaultConnectorPoliciesPath,
  readConnectorPolicies,
  writeConnectorPolicies
} from "../desktop-extras.js";
import { createDefaultBrowserSettings, sanitizeBrowserSettings } from "./browser.js";
import { createDefaultLayoutPresetsSettings, sanitizeLayoutPresetsSettings } from "./layout-presets.js";
import {
  clampString,
  defaultCoworkArtifactsDir,
  defaultSettingsPath,
  isEnumValue,
  readJsonObjectSafe,
  sanitizeStringArray,
  stripProxyCredentials,
  validateUrlWithProtocols
} from "./shared.js";
import { createDefaultVoiceSettings, sanitizeVoiceSettings } from "./voice.js";
import { createDefaultTtsSettings, sanitizeTtsSettings } from "./tts.js";

const VALID_THEMES = new Set<ThemePreference>(["system", "light", "dark"]);
const VALID_BRAND_THEMES = new Set<BrandThemeId>(["obsidian", "celadon", "atelier"]);
const VALID_ACCENTS = new Set<AccentColorOption>(["teal", "cobalt", "emerald", "amber"]);
const VALID_LOCALES = new Set<"zh" | "en">(["zh", "en"]);
const VALID_TRANSCRIPT_SIZES = new Set<TranscriptTextSize>(["small", "medium", "large"]);
const VALID_MOTIONS = new Set<MotionPreference>(["system", "full", "reduced"]);
const VALID_LIGHT_CODE_THEMES = new Set<CodeThemeLight>([
  "github-light-default",
  "vitesse-light",
  "one-light",
  "catppuccin-latte",
  "min-light"
]);
const VALID_DARK_CODE_THEMES = new Set<CodeThemeDark>([
  "github-dark-default",
  "vitesse-dark",
  "one-dark-pro",
  "tokyo-night",
  "catppuccin-mocha"
]);
const VALID_TRANSCRIPT_WIDTHS = new Set<TranscriptWidthOption>(["narrow", "wide", "full"]);
const VALID_TRANSCRIPT_VIEWS = new Set<DefaultTranscriptView>(["normal", "thinking", "verbose"]);
const VALID_MID_TURN_SEND_MODES = new Set<MidTurnSendMode>(["queue", "steer"]);
const VALID_ARCHIVE_POLICIES = new Set<InactiveArchivePolicy>(["never", "7d", "14d", "30d"]);
const VALID_WORKTREE_LOCATIONS = new Set<WorktreeLocationOption>([
  "inside-project",
  "global-equaxis"
]);
const VALID_OUTPUT_STYLES = new Set<OutputStyleOption>([
  "default",
  "concise",
  "detailed",
  "technical"
]);
const VALID_EXTERNAL_IDE_PREFS = new Set<ExternalIdePreference>([
  "auto",
  "vscode",
  "vscode-insiders",
  "cursor",
  "windsurf",
  "antigravity",
  "zed",
  "trae",
  "webstorm",
  "terminal",
  "git-bash",
  "wsl",
  "custom"
]);
const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypass",
  "zen"
]);
const VALID_CLOSE_BEHAVIORS = new Set<WindowCloseBehavior>(["tray", "quit"]);
const VALID_PROXY_MODES = new Set<ProxyMode>(["system", "direct", "custom"]);
const VALID_NETWORK_PROFILES = new Set<NetworkProfile>(["online", "low-bandwidth", "offline"]);
const VALID_SOUND_PRESETS = new Set<NotificationSoundPreset>(["subtle", "bell", "none"]);
const SAFE_AVATAR_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_AVATAR_DATA_URL_LENGTH = 131_072;

/**
 * 校验并规范化用户头像字段：
 * - 允许空字符串或最多 16 个可见字符的文字/Emoji 缩写；
 * - 允许不超过 128 KB 的安全栅格图片 Data URL（PNG/JPEG/WebP/GIF），拒绝 SVG 与超大载荷。
 */
export function sanitizeAvatarValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().startsWith("data:")) {
    if (trimmed.length > MAX_AVATAR_DATA_URL_LENGTH || !SAFE_AVATAR_DATA_URL_RE.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
  return Array.from(trimmed).slice(0, 16).join("");
}
const VALID_PROXY_PROTOCOLS = new Set([
  "http:",
  "https:",
  "socks:",
  "socks4:",
  "socks4a:",
  "socks5:",
  "socks5h:"
]);

/** 生成完整桌面端设置默认快照。 */
export function createDefaultDesktopSettings(): DesktopSettings {
  return {
    version: 1,
    profile: {
      displayName: "",
      avatar: "",
      workRole: "",
      globalInstructions: ""
    },
    appearance: {
      theme: "dark",
      brandTheme: "obsidian",
      accentColor: "teal",
      locale: "zh",
      interfaceFont: "sans",
      responseFont: "sans",
      transcriptTextSize: "medium",
      motion: "system"
    },
    privacy: {
      redactDiagnostics: true,
      localTelemetryEnabled: true,
      checkUpdatesOnStart: false
    },
    code: {
      lightCodeTheme: "github-light-default",
      darkCodeTheme: "github-dark-default",
      codeFont: "",
      codeFontSize: 13,
      transcriptWidth: "narrow",
      defaultTranscriptView: "normal",
      midTurnSendMode: "queue",
      recoverTextQueueOnReload: true,
      defaultPermissionMode: "default",
      allowBypassInSandbox: false,
      parallelWorkflows: false,
      notifyAttention: false,
      keepAwakeWhileWorking: true,
      keepAwakeOnBattery: true,
      promptSuggestions: true,
      summaryAndNextSteps: true,
      archiveInactiveSessions: "never",
      worktreeLocation: "inside-project",
      autoSwitchModels: true,
      fallbackProvider: "",
      fallbackModel: "",
      outputStyle: "default",
      preferredExternalIde: "auto",
      customExternalIdeCommand: ""
    },
    cowork: {
      artifactsDir: defaultCoworkArtifactsDir(),
      trustedFolders: [],
      globalInstructions: ""
    },
    system: {
      runOnStartup: false,
      quickEntryShortcut: "Ctrl+Alt+Space",
      systemTray: true,
      keepComputerAwake: false,
      closeBehavior: "tray",
      hubDaemonManaged: false,
      detachOnQuit: true,
      proxyMode: "system",
      proxyUrl: "",
      proxyBypassRules: "localhost,127.0.0.1,::1",
      networkProfile: "online"
    },
    notifications: {
      enabled: true,
      nativeBanner: true,
      soundEnabled: true,
      soundPreset: "subtle",
      onlyWhenUnfocused: true,
      flashTaskbar: false,
      events: {
        agentCompleted: true,
        approvalRequested: true,
        agentError: true,
        scheduleCompleted: true
      },
      channels: {
        webhookUrl: "",
        ntfyUrl: "",
        telegramBotToken: "",
        telegramChatId: ""
      }
    },
    shortcuts: { ...DEFAULT_WORKBENCH_SHORTCUTS },
    browser: createDefaultBrowserSettings(),
    mascot: { ...DEFAULT_MASCOT },
    voice: createDefaultVoiceSettings(),
    tts: createDefaultTtsSettings(),
    layoutPresets: createDefaultLayoutPresetsSettings()
  };
}

function asObjectRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function sanitizeProfileSection(rawProfile: unknown, out: DesktopSettings["profile"]): void {
  const p = asObjectRecord(rawProfile);
  if (!p) return;
  if (typeof p.displayName === "string") out.displayName = p.displayName.trim().slice(0, 80);
  if (typeof p.avatar === "string") {
    const cleanAvatar = sanitizeAvatarValue(p.avatar);
    if (cleanAvatar !== null) {
      out.avatar = cleanAvatar;
    }
  }
  if (typeof p.workRole === "string") out.workRole = p.workRole.trim().slice(0, 64);
  if (typeof p.globalInstructions === "string") {
    out.globalInstructions = clampString(p.globalInstructions, out.globalInstructions, 8000);
  }
}

function sanitizeAppearanceSection(rawAppearance: unknown, out: DesktopSettings["appearance"]): void {
  const a = asObjectRecord(rawAppearance);
  if (!a) return;
  if (isEnumValue(VALID_THEMES, a.theme)) out.theme = a.theme;
  if (isEnumValue(VALID_BRAND_THEMES, a.brandTheme)) out.brandTheme = a.brandTheme;
  if (isEnumValue(VALID_ACCENTS, a.accentColor)) out.accentColor = a.accentColor;
  if (isEnumValue(VALID_LOCALES, a.locale)) out.locale = a.locale;
  if (isDesktopFontChoice(a.interfaceFont)) out.interfaceFont = a.interfaceFont;
  if (isDesktopFontChoice(a.responseFont)) out.responseFont = a.responseFont;
  if (isEnumValue(VALID_TRANSCRIPT_SIZES, a.transcriptTextSize)) {
    out.transcriptTextSize = a.transcriptTextSize;
  }
  if (isEnumValue(VALID_MOTIONS, a.motion)) out.motion = a.motion;
}

function sanitizePrivacySection(rawPrivacy: unknown, out: DesktopSettings["privacy"]): void {
  const pr = asObjectRecord(rawPrivacy);
  if (!pr) return;
  if (typeof pr.redactDiagnostics === "boolean") out.redactDiagnostics = pr.redactDiagnostics;
  if (typeof pr.localTelemetryEnabled === "boolean") {
    out.localTelemetryEnabled = pr.localTelemetryEnabled;
  }
  if (typeof pr.checkUpdatesOnStart === "boolean") {
    out.checkUpdatesOnStart = pr.checkUpdatesOnStart;
  }
}

function sanitizeCodeSection(rawCode: unknown, out: DesktopSettings["code"]): boolean {
  const c = asObjectRecord(rawCode);
  if (!c) return false;
  if (isEnumValue(VALID_LIGHT_CODE_THEMES, c.lightCodeTheme)) out.lightCodeTheme = c.lightCodeTheme;
  if (isEnumValue(VALID_DARK_CODE_THEMES, c.darkCodeTheme)) out.darkCodeTheme = c.darkCodeTheme;
  if (typeof c.codeFont === "string") {
    const font = c.codeFont.trim();
    if (!font || isFontFamily(font)) out.codeFont = font;
  }
  if (typeof c.codeFontSize === "number" && Number.isFinite(c.codeFontSize)) {
    out.codeFontSize = Math.max(11, Math.min(18, Math.round(c.codeFontSize)));
  }
  if (isEnumValue(VALID_TRANSCRIPT_WIDTHS, c.transcriptWidth)) {
    out.transcriptWidth = c.transcriptWidth;
  }
  if (isEnumValue(VALID_TRANSCRIPT_VIEWS, c.defaultTranscriptView)) {
    out.defaultTranscriptView = c.defaultTranscriptView;
  }
  if (isEnumValue(VALID_MID_TURN_SEND_MODES, c.midTurnSendMode)) {
    out.midTurnSendMode = c.midTurnSendMode;
  }
  if (typeof c.recoverTextQueueOnReload === "boolean") out.recoverTextQueueOnReload = c.recoverTextQueueOnReload;
  if (isEnumValue(VALID_PERMISSION_MODES, c.defaultPermissionMode)) {
    out.defaultPermissionMode = c.defaultPermissionMode === "zen" ? "default" : c.defaultPermissionMode;
  }
  if (typeof c.allowBypassInSandbox === "boolean") out.allowBypassInSandbox = c.allowBypassInSandbox;
  if (typeof c.parallelWorkflows === "boolean") out.parallelWorkflows = c.parallelWorkflows;
  if (typeof c.notifyAttention === "boolean") out.notifyAttention = c.notifyAttention;
  if (typeof c.keepAwakeWhileWorking === "boolean") out.keepAwakeWhileWorking = c.keepAwakeWhileWorking;
  if (typeof c.keepAwakeOnBattery === "boolean") out.keepAwakeOnBattery = c.keepAwakeOnBattery;
  if (typeof c.promptSuggestions === "boolean") out.promptSuggestions = c.promptSuggestions;
  if (typeof c.summaryAndNextSteps === "boolean") out.summaryAndNextSteps = c.summaryAndNextSteps;
  if (isEnumValue(VALID_ARCHIVE_POLICIES, c.archiveInactiveSessions)) {
    out.archiveInactiveSessions = c.archiveInactiveSessions;
  }
  if (isEnumValue(VALID_WORKTREE_LOCATIONS, c.worktreeLocation)) {
    out.worktreeLocation = c.worktreeLocation;
  }
  if (typeof c.autoSwitchModels === "boolean") out.autoSwitchModels = c.autoSwitchModels;
  if (typeof c.fallbackProvider === "string") {
    out.fallbackProvider = c.fallbackProvider.trim().slice(0, 120);
  }
  if (typeof c.fallbackModel === "string") {
    out.fallbackModel = c.fallbackModel.trim().slice(0, 120);
  }
  if (isEnumValue(VALID_OUTPUT_STYLES, c.outputStyle)) out.outputStyle = c.outputStyle;
  if (isEnumValue(VALID_EXTERNAL_IDE_PREFS, c.preferredExternalIde)) {
    out.preferredExternalIde = c.preferredExternalIde;
  }
  if (
    typeof c.customExternalIdeCommand === "string" &&
    !c.customExternalIdeCommand.includes("\0") &&
    !/[\r\n]/.test(c.customExternalIdeCommand)
  ) {
    out.customExternalIdeCommand = c.customExternalIdeCommand.trim().slice(0, 512);
  }
  return "notifyAttention" in c;
}

function sanitizeCoworkSection(rawCowork: unknown, out: DesktopSettings["cowork"]): void {
  const cw = asObjectRecord(rawCowork);
  if (!cw) return;
  if (typeof cw.artifactsDir === "string" && cw.artifactsDir.trim() && !cw.artifactsDir.includes("\0")) {
    out.artifactsDir = path.resolve(cw.artifactsDir.trim().slice(0, 512));
  }
  const folders = sanitizeStringArray(cw.trustedFolders, 64, 512);
  if (folders) {
    out.trustedFolders = folders.filter((f) => !f.includes("\0")).map((f) => path.resolve(f));
  }
  if (typeof cw.globalInstructions === "string") {
    out.globalInstructions = clampString(cw.globalInstructions, out.globalInstructions, 8000);
  }
}

function sanitizeSystemSection(
  rawSystem: unknown,
  out: DesktopSettings["system"],
  strict: boolean
): void {
  const sys = asObjectRecord(rawSystem);
  if (!sys) return;
  if (typeof sys.runOnStartup === "boolean") out.runOnStartup = sys.runOnStartup;
  if (typeof sys.quickEntryShortcut === "string") {
    out.quickEntryShortcut = sys.quickEntryShortcut.trim().slice(0, 48);
  }
  if (typeof sys.systemTray === "boolean") out.systemTray = sys.systemTray;
  if (typeof sys.keepComputerAwake === "boolean") out.keepComputerAwake = sys.keepComputerAwake;
  if (isEnumValue(VALID_CLOSE_BEHAVIORS, sys.closeBehavior)) {
    out.closeBehavior = sys.closeBehavior;
  }
  if ("hubDaemonManaged" in sys) {
    if (typeof sys.hubDaemonManaged === "boolean") {
      out.hubDaemonManaged = sys.hubDaemonManaged;
    } else if (strict) {
      throw new Error("system.hubDaemonManaged must be a boolean");
    }
  }
  if ("detachOnQuit" in sys) {
    if (typeof sys.detachOnQuit === "boolean") {
      out.detachOnQuit = sys.detachOnQuit;
    } else if (strict) {
      throw new Error("system.detachOnQuit must be a boolean");
    }
  }
  if (isEnumValue(VALID_PROXY_MODES, sys.proxyMode)) {
    out.proxyMode = sys.proxyMode;
  }
  if ("proxyUrl" in sys) {
    out.proxyUrl = validateUrlWithProtocols(
      sys.proxyUrl,
      VALID_PROXY_PROTOCOLS,
      "system.proxyUrl",
      strict,
      out.proxyUrl
    );
  }
  if (typeof sys.proxyBypassRules === "string" && !sys.proxyBypassRules.includes("\0")) {
    out.proxyBypassRules = sys.proxyBypassRules.trim().slice(0, 512);
  }
  if ("networkProfile" in sys) {
    if (isEnumValue(VALID_NETWORK_PROFILES, sys.networkProfile)) {
      out.networkProfile = sys.networkProfile;
    } else if (strict) {
      throw new Error("system.networkProfile must be one of: online, low-bandwidth, offline");
    }
  }
  if (strict && out.proxyMode === "custom" && !out.proxyUrl.trim()) {
    throw new Error("system.proxyUrl is required when proxyMode is 'custom'");
  }
}

function sanitizeNotificationsSection(
  rawNotifications: unknown,
  out: DesktopSettings["notifications"],
  strict: boolean
): boolean {
  const n = asObjectRecord(rawNotifications);
  if (!n) return false;
  let hasExplicitFlashTaskbar = false;
  if (typeof n.enabled === "boolean") out.enabled = n.enabled;
  if (typeof n.nativeBanner === "boolean") out.nativeBanner = n.nativeBanner;
  if (typeof n.soundEnabled === "boolean") out.soundEnabled = n.soundEnabled;
  if (isEnumValue(VALID_SOUND_PRESETS, n.soundPreset)) {
    out.soundPreset = n.soundPreset;
  }
  if (typeof n.onlyWhenUnfocused === "boolean") {
    out.onlyWhenUnfocused = n.onlyWhenUnfocused;
  }
  if (typeof n.flashTaskbar === "boolean") {
    out.flashTaskbar = n.flashTaskbar;
    hasExplicitFlashTaskbar = true;
  }
  const ev = asObjectRecord(n.events);
  if (ev) {
    if (typeof ev.agentCompleted === "boolean") out.events.agentCompleted = ev.agentCompleted;
    if (typeof ev.approvalRequested === "boolean") out.events.approvalRequested = ev.approvalRequested;
    if (typeof ev.agentError === "boolean") out.events.agentError = ev.agentError;
    if (typeof ev.scheduleCompleted === "boolean") out.events.scheduleCompleted = ev.scheduleCompleted;
  }
  const ch = asObjectRecord(n.channels);
  if (ch) {
    const httpProtocols = new Set(["http:", "https:"]);
    if ("webhookUrl" in ch) {
      out.channels.webhookUrl = validateUrlWithProtocols(
        ch.webhookUrl,
        httpProtocols,
        "notifications.channels.webhookUrl",
        strict,
        out.channels.webhookUrl
      );
    }
    if ("ntfyUrl" in ch) {
      out.channels.ntfyUrl = validateUrlWithProtocols(
        ch.ntfyUrl,
        httpProtocols,
        "notifications.channels.ntfyUrl",
        strict,
        out.channels.ntfyUrl
      );
    }
    if (typeof ch.telegramBotToken === "string" && !ch.telegramBotToken.includes("\0")) {
      const cleanTok = ch.telegramBotToken.trim().slice(0, 256);
      if (cleanTok && /[\r\n\s]/.test(cleanTok)) {
        if (strict) {
          throw new Error("notifications.channels.telegramBotToken cannot contain whitespace");
        }
      } else {
        out.channels.telegramBotToken = cleanTok;
      }
    }
    if (typeof ch.telegramChatId === "string" && !ch.telegramChatId.includes("\0")) {
      out.channels.telegramChatId = ch.telegramChatId.trim().slice(0, 128);
    }
  }
  return hasExplicitFlashTaskbar;
}

function sanitizeShortcutsSection(
  rawShortcuts: unknown,
  out: DesktopSettings["shortcuts"],
  strict: boolean
): void {
  const sc = asObjectRecord(rawShortcuts);
  if (!sc) return;
  for (const meta of ALL_WORKBENCH_SHORTCUT_ACTIONS) {
    if (!(meta.id in sc)) continue;
    const normalized = normalizeShortcutCombo(sc[meta.id]);
    if (normalized === null) {
      if (strict) {
        throw new Error(`Invalid shortcut binding for "${meta.id}": "${String(sc[meta.id])}"`);
      }
      continue;
    }
    out[meta.id] = normalized;
  }
}

function sanitizeSettingsWithBase(
  raw: Record<string, unknown> | null,
  base: DesktopSettings,
  strict = false
): DesktopSettings {
  const out: DesktopSettings = {
    version: 1,
    profile: { ...base.profile },
    appearance: { ...base.appearance },
    privacy: { ...base.privacy },
    code: { ...base.code },
    cowork: { ...base.cowork, trustedFolders: [...base.cowork.trustedFolders] },
    system: { ...base.system },
    notifications: {
      ...base.notifications,
      events: { ...base.notifications.events },
      channels: { ...base.notifications.channels }
    },
    shortcuts: { ...base.shortcuts },
    browser: sanitizeBrowserSettings(raw?.browser, base.browser, strict),
    mascot: mergeMascotSettings(raw?.mascot, base.mascot),
    voice: sanitizeVoiceSettings(raw?.voice, base.voice, strict),
    tts: sanitizeTtsSettings(raw?.tts, base.tts, strict),
    layoutPresets: sanitizeLayoutPresetsSettings(raw?.layoutPresets, base.layoutPresets, strict)
  };
  if (!raw) return out;

  sanitizeProfileSection(raw.profile, out.profile);
  sanitizeAppearanceSection(raw.appearance, out.appearance);
  sanitizePrivacySection(raw.privacy, out.privacy);
  const hasExplicitCodeNotify = sanitizeCodeSection(raw.code, out.code);
  sanitizeCoworkSection(raw.cowork, out.cowork);
  sanitizeSystemSection(raw.system, out.system, strict);
  const hasExplicitFlashTaskbar = sanitizeNotificationsSection(
    raw.notifications,
    out.notifications,
    strict
  );

  // 双向同步 legacy `code.notifyAttention` 与 `notifications.flashTaskbar`
  if (hasExplicitFlashTaskbar && !hasExplicitCodeNotify) {
    out.code.notifyAttention = out.notifications.flashTaskbar;
  } else if (hasExplicitCodeNotify && !hasExplicitFlashTaskbar) {
    out.notifications.flashTaskbar = out.code.notifyAttention;
  } else if (!raw.notifications && out.code.notifyAttention) {
    out.notifications.flashTaskbar = true;
  }

  sanitizeShortcutsSection(raw.shortcuts, out.shortcuts, strict);
  return out;
}

/** 读取并规范化桌面端全局设置，文件缺失或部分字段损坏时以默认值安全补全。 */
export function readDesktopSettings(filePath: string = defaultSettingsPath()): DesktopSettings {
  const defaults = createDefaultDesktopSettings();
  const parsed = readJsonObjectSafe(filePath);
  return sanitizeSettingsWithBase(parsed, defaults, false);
}

/** 按增量补丁严格校验并原子写回桌面端全局设置。 */
export function updateDesktopSettings(
  patch: DesktopSettingsPatch | unknown,
  filePath: string = defaultSettingsPath()
): DesktopSettings {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Settings patch must be a JSON object");
  }
  const defaults = createDefaultDesktopSettings();
  const parsed = readJsonObjectSafe(filePath, { backupCorrupt: true, throwOnIoError: true });
  const current = sanitizeSettingsWithBase(parsed, defaults, false);
  const next = sanitizeSettingsWithBase(patch as Record<string, unknown>, current, true);
  atomicWriteJsonFile(filePath, next);
  return next;
}

/** 导出脱敏后的桌面设置、连接器策略及可选会话元数据快照。 */
export async function exportSettingsBundle(
  cwd: string,
  options: {
    includeSessions?: boolean;
    settingsFile?: string;
    connectorPoliciesFile?: string;
    listSessionsImpl?: () => Promise<
      Array<{
        id: string;
        name: string;
        cwd: string;
        createdAt: string;
        updatedAt: string;
        messageCount: number;
      }>
    >;
  } = {}
): Promise<SettingsExportBundle> {
  const rawSettings = readDesktopSettings(options.settingsFile ?? defaultSettingsPath());
  const settings: DesktopSettings = {
    ...rawSettings,
    system: {
      ...rawSettings.system,
      proxyUrl: stripProxyCredentials(rawSettings.system.proxyUrl)
    },
    notifications: {
      ...rawSettings.notifications,
      events: { ...rawSettings.notifications.events },
      channels: {
        ...rawSettings.notifications.channels,
        telegramBotToken: ""
      }
    },
    browser: {
      ...rawSettings.browser,
      allowedDomains: [...rawSettings.browser.allowedDomains],
      blockedDomains: [...rawSettings.browser.blockedDomains]
    }
  };
  const connectorPolicies = readConnectorPolicies(
    options.connectorPoliciesFile ?? defaultConnectorPoliciesPath()
  );

  const bundle: SettingsExportBundle = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    settings,
    connectorPolicies
  };

  if (options.includeSessions && options.listSessionsImpl) {
    const sessions = await options.listSessionsImpl();
    bundle.sessions = sessions
      .filter((s) => !cwd || path.resolve(s.cwd) === path.resolve(cwd))
      .slice(0, 200)
      .map((s) => ({
        id: s.id,
        name: s.name,
        cwd: s.cwd,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount
      }));
  }

  return bundle;
}

/** 校验并导入设置备份包至桌面设置与连接器权限策略文件。 */
export function importSettingsBundle(
  rawBundle: unknown,
  options: {
    settingsFile?: string;
    connectorPoliciesFile?: string;
  } = {}
): SettingsImportResult {
  if (!rawBundle || typeof rawBundle !== "object" || Array.isArray(rawBundle)) {
    throw new Error("Import bundle must be a valid JSON object");
  }
  const rec = rawBundle as Record<string, unknown>;
  if ("schemaVersion" in rec && rec.schemaVersion !== 1) {
    throw new Error(`Unsupported export bundle schemaVersion: ${String(rec.schemaVersion)}`);
  }

  const settingsFile = options.settingsFile ?? defaultSettingsPath();
  const policiesFile = options.connectorPoliciesFile ?? defaultConnectorPoliciesPath();
  const warnings: string[] = [];

  let settingsUpdated = false;
  let importedSettings = readDesktopSettings(settingsFile);
  if (rec.settings && typeof rec.settings === "object" && !Array.isArray(rec.settings)) {
    importedSettings = updateDesktopSettings(rec.settings as DesktopSettingsPatch, settingsFile);
    settingsUpdated = true;
  } else if ("settings" in rec) {
    warnings.push("Ignored invalid settings section in bundle");
  }

  let policiesUpdated = false;
  let importedPolicies: ConnectorPolicyMap = readConnectorPolicies(policiesFile);
  if (
    rec.connectorPolicies &&
    typeof rec.connectorPolicies === "object" &&
    !Array.isArray(rec.connectorPolicies)
  ) {
    const existing = readConnectorPolicies(policiesFile);
    const merged: Record<string, unknown> = { ...existing };
    for (const [k, v] of Object.entries(rec.connectorPolicies as Record<string, unknown>)) {
      merged[k] = v;
    }
    importedPolicies = writeConnectorPolicies(merged, policiesFile);
    policiesUpdated = true;
  }

  if (!settingsUpdated && !policiesUpdated) {
    throw new Error("Import bundle contained neither valid settings nor connectorPolicies");
  }

  return {
    ok: true,
    settingsUpdated,
    policiesUpdated,
    importedSettings,
    importedPolicies,
    warnings
  };
}
