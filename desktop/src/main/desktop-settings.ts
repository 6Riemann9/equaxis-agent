import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AccentColorOption,
  BrandThemeId,
  BrowserMode,
  CodeThemeDark,
  CodeThemeLight,
  ConnectorPolicyMap,
  DefaultTranscriptView,
  DesktopAppearanceSettings,
  DesktopBrowserSettings,
  DesktopCodeSettings,
  DesktopCoworkSettings,
  DesktopLayoutPresetsSettings,
  DesktopNotificationSettings,
  DesktopPrivacySettings,
  DesktopProfileSettings,
  DesktopSettings,
  DesktopSettingsPatch,
  DesktopShortcutBindings,
  DesktopSystemSettings,
  DesktopVoiceSettings,
  ExtensionPluginItem,
  ExtensionsListData,
  HookExecutionLogRecord,
  HookExecutionStatus,
  HookFailurePolicyId,
  HookLifecycleEventId,
  HookRuleRecord,
  HookRuleScope,
  HooksConfigData,
  InactiveArchivePolicy,
  InterfaceFontOption,
  McpConfigData,
  McpServerEntry,
  MotionPreference,
  NotificationSoundPreset,
  OutputStyleOption,
  PrivacyOverviewData,
  ProxyMode,
  ResponseFontOption,
  SettingsExportBundle,
  SettingsImportResult,
  SkillItem,
  SkillUpsertInput,
  StorageBucketItem,
  StorageStatsData,
  ThemePreference,
  TranscriptTextSize,
  TranscriptWidthOption,
  UsageDailyPoint,
  UsageModeBreakdown,
  UsageSummaryData,
  VoiceSttProvider,
  WindowCloseBehavior,
  WorkspaceLayoutPreset,
  WorkspacePaneId,
  WorkspaceSplitLayoutNode,
  WorktreeLocationOption
} from "../shared/protocol.js";
import {
  ALL_WORKBENCH_SHORTCUT_ACTIONS,
  DEFAULT_WORKBENCH_SHORTCUTS,
  normalizeShortcutCombo
} from "../shared/shortcuts.js";
import {
  atomicWriteJsonFile,
  defaultConnectorPoliciesPath,
  readConnectorPolicies,
  writeConnectorPolicies
} from "./desktop-extras.js";
import type { EquaxisServices } from "./equaxis-services.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  DEFAULT_VOICE_OPENAI_ENDPOINT,
  validateLocalWhisperBinary,
  validateVoiceApiKeyEnvVar,
  validateVoiceEndpointUrl
} from "./voice-stt-service.js";

const VALID_THEMES = new Set<ThemePreference>(["system", "light", "dark"]);
const VALID_BRAND_THEMES = new Set<BrandThemeId>(["obsidian", "celadon", "atelier"]);
const VALID_ACCENTS = new Set<AccentColorOption>(["teal", "cobalt", "emerald", "amber"]);
const VALID_LOCALES = new Set<"zh" | "en">(["zh", "en"]);
const VALID_INTERFACE_FONTS = new Set<InterfaceFontOption>(["sans", "system", "serif"]);
const VALID_RESPONSE_FONTS = new Set<ResponseFontOption>(["serif", "sans", "mono"]);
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
const VALID_PROFILES = new Set(["raw", "minimal", "standard", "full"]);
const VALID_CLOSE_BEHAVIORS = new Set<WindowCloseBehavior>(["tray", "quit"]);
const VALID_PROXY_MODES = new Set<ProxyMode>(["system", "direct", "custom"]);
const VALID_SOUND_PRESETS = new Set<NotificationSoundPreset>(["subtle", "bell", "none"]);
const VALID_BROWSER_MODES = new Set<BrowserMode>(["managed", "cdp", "disabled"]);
const VALID_VOICE_PROVIDERS = new Set<VoiceSttProvider>([
  "browser-speech",
  "local-whisper",
  "openai-compatible"
]);
const VALID_CDP_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const VALID_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);
const VALID_WORKSPACE_PANES = new Set<WorkspacePaneId>([
  "chat",
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector"
]);
const BUILTIN_LAYOUT_PRESET_IDS = new Set([
  "focus-chat",
  "code-review",
  "fullstack-workbench",
  "preview-debug",
  "editor-assistant"
]);
const SAFE_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const MCP_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function defaultEquaxisHomeDir(): string {
  return path.join(os.homedir(), ".equaxis");
}

export function defaultSettingsPath(): string {
  return path.join(defaultEquaxisHomeDir(), "desktop-settings.json");
}

export function defaultHooksConfigPath(homeDir: string = os.homedir()): string {
  return path.join(path.resolve(homeDir), ".equaxis", "hooks.json");
}

export function defaultMcpServersPath(): string {
  return path.join(defaultEquaxisHomeDir(), "mcp-servers.json");
}

export function defaultUserSkillsDir(): string {
  return path.join(defaultEquaxisHomeDir(), "skills");
}

export function defaultCoworkArtifactsDir(): string {
  return path.join(defaultEquaxisHomeDir(), "cowork");
}

export function defaultBrowserProfileDir(): string {
  return path.join(defaultEquaxisHomeDir(), "browser-profile");
}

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
      outputStyle: "default"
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
      proxyBypassRules: "localhost,127.0.0.1,::1"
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
    browser: {
      mode: "managed",
      executablePath: "",
      cdpEndpoint: "http://127.0.0.1:9222",
      headless: false,
      persistProfile: true,
      profileDir: defaultBrowserProfileDir(),
      allowLocalhost: true,
      allowedDomains: [],
      blockedDomains: [],
      useSystemProxy: true,
      timeoutMs: 15000,
      viewportWidth: 1280,
      viewportHeight: 800
    },
    voice: {
      enabled: true,
      provider: "browser-speech",
      endpoint: DEFAULT_VOICE_OPENAI_ENDPOINT,
      model: "whisper-1",
      language: "zh-CN",
      localBinary: "whisper",
      apiKeyEnvVar: "OPENAI_API_KEY"
    },
    layoutPresets: {
      customPresets: [],
      projectBindings: {},
      activePresetId: ""
    }
  };
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function clampString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== "string") return fallback;
  return value.slice(0, maxLen);
}

function sanitizeStringArray(value: unknown, maxItems: number, maxLen: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function isEnumValue<T extends string>(set: Set<T>, val: unknown): val is T {
  return typeof val === "string" && set.has(val as T);
}

function validateUrlWithProtocols(
  rawValue: unknown,
  allowedProtocols: Set<string>,
  fieldName: string,
  strict: boolean,
  fallback: string
): string {
  if (typeof rawValue !== "string") return fallback;
  const trimmed = rawValue.trim().slice(0, 512);
  if (!trimmed) return "";
  if (/[\r\n\0\s]/.test(trimmed)) {
    if (strict) {
      throw new Error(`${fieldName} cannot contain whitespace or control characters`);
    }
    return fallback;
  }
  try {
    const parsed = new URL(trimmed);
    if (!allowedProtocols.has(parsed.protocol)) {
      if (strict) {
        throw new Error(`${fieldName} uses unsupported protocol "${parsed.protocol}"`);
      }
      return fallback;
    }
    return parsed.toString().replace(/\/$/, trimmed.endsWith("/") ? "/" : "");
  } catch (err) {
    if (strict) {
      throw err instanceof Error && err.message.startsWith(fieldName)
        ? err
        : new Error(`${fieldName} must be a valid URL`);
    }
    return fallback;
  }
}

function stripProxyCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function isLoopbackHostForCdp(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
  const clean = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

function validateCdpEndpointField(rawValue: unknown, strict: boolean, fallback: string): string {
  if (typeof rawValue !== "string") return fallback;
  const trimmed = rawValue.trim().slice(0, 512);
  if (!trimmed) {
    if (strict) throw new Error("browser.cdpEndpoint cannot be empty");
    return fallback;
  }
  const normalized = validateUrlWithProtocols(
    trimmed,
    VALID_CDP_PROTOCOLS,
    "browser.cdpEndpoint",
    strict,
    fallback
  );
  if (!normalized) return fallback;
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) {
      if (strict) throw new Error("browser.cdpEndpoint cannot contain credentials");
      return fallback;
    }
    if (!isLoopbackHostForCdp(parsed.hostname)) {
      if (strict) {
        throw new Error(
          `browser.cdpEndpoint must target loopback (127.0.0.1 / localhost / ::1), got "${parsed.hostname}"`
        );
      }
      return fallback;
    }
    return normalized.replace(/\/+$/, "");
  } catch (err) {
    if (strict) throw err;
    return fallback;
  }
}

function sanitizeBrowserDomainList(
  rawList: unknown,
  fieldName: string,
  strict: boolean,
  fallback: string[]
): string[] {
  if (!Array.isArray(rawList)) return fallback;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase().replace(/\.$/, "").slice(0, 255);
    if (!trimmed) continue;
    const isWild = trimmed.startsWith("*.");
    const hostPart = isWild ? trimmed.slice(2) : trimmed;
    const bad =
      trimmed.includes("\0") ||
      /[\s/?#@\\:]/.test(trimmed) ||
      !hostPart ||
      hostPart.includes("*") ||
      !/^[a-z0-9.-]+$/.test(hostPart);
    if (bad) {
      if (strict) {
        throw new Error(`Invalid domain rule in ${fieldName}: "${item}"`);
      }
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    if (out.length >= 100) break;
  }
  return out;
}

function normalizeProjectPathKeyLocal(rawPath: string): string {
  const trimmed = rawPath.trim().slice(0, 512);
  if (!trimmed || trimmed.includes("\0")) return "";
  let norm = trimmed.replace(/\\/g, "/");
  if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, "");
  }
  if (/^[A-Za-z]:(?:\/|$)/.test(norm)) {
    norm = norm.toLowerCase();
  }
  return norm;
}

function collectSplitNodePanes(node: WorkspaceSplitLayoutNode): WorkspacePaneId[] {
  if (node.type === "leaf") return [node.pane];
  return [...collectSplitNodePanes(node.first), ...collectSplitNodePanes(node.second)];
}

function sanitizeSplitLayoutTree(raw: unknown): WorkspaceSplitLayoutNode | null {
  const seen = new Set<WorkspacePaneId>();
  const walk = (node: unknown): WorkspaceSplitLayoutNode | null => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return null;
    const rec = node as Record<string, unknown>;
    if (rec.type === "leaf") {
      if (typeof rec.pane !== "string" || !VALID_WORKSPACE_PANES.has(rec.pane as WorkspacePaneId)) {
        return null;
      }
      const pane = rec.pane as WorkspacePaneId;
      if (seen.has(pane)) return null;
      seen.add(pane);
      return {
        type: "leaf",
        id: `leaf:${pane}`,
        pane
      };
    }
    if (rec.type === "split") {
      const direction = rec.direction === "vertical" ? "vertical" : "horizontal";
      const ratioNum = typeof rec.ratio === "number" && Number.isFinite(rec.ratio) ? rec.ratio : 0.5;
      const ratio = Math.round(Math.min(0.88, Math.max(0.12, ratioNum)) * 10000) / 10000;
      const first = walk(rec.first);
      const second = walk(rec.second);
      if (first && second) {
        const id = `split:${direction}:${collectSplitNodePanes(first).join("+")}__${collectSplitNodePanes(second).join("+")}`;
        return { type: "split", id, direction, ratio, first, second };
      }
      return first ?? second;
    }
    return null;
  };
  return walk(raw);
}

function sanitizeCustomLayoutPresets(
  rawList: unknown,
  strict: boolean,
  fallback: WorkspaceLayoutPreset[]
): WorkspaceLayoutPreset[] {
  if (!Array.isArray(rawList)) {
    if (strict) throw new Error("layoutPresets.customPresets must be an array");
    return fallback;
  }
  const out: WorkspaceLayoutPreset[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawList.length && out.length < 32; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      if (strict) throw new Error(`layoutPresets.customPresets[${i}] must be an object`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id.includes("..") || !SAFE_PRESET_ID_RE.test(id) || BUILTIN_LAYOUT_PRESET_IDS.has(id)) {
      if (strict) throw new Error(`Invalid custom layout preset id: "${id}"`);
      continue;
    }
    if (seen.has(id)) {
      if (strict) throw new Error(`Duplicate custom layout preset id: "${id}"`);
      continue;
    }
    const name = typeof rec.name === "string" ? rec.name.replace(/[\0\r\n]+/g, " ").trim().slice(0, 64) : "";
    if (!name) {
      if (strict) throw new Error(`Custom layout preset "${id}" requires a non-empty name`);
      continue;
    }
    const layout = sanitizeSplitLayoutTree(rec.layout);
    if (!layout) {
      if (strict) throw new Error(`Custom layout preset "${id}" has an invalid split layout`);
      continue;
    }
    const openSet = new Set(collectSplitNodePanes(layout));
    const minimizedPanes = Array.isArray(rec.minimizedPanes)
      ? rec.minimizedPanes.filter(
          (p): p is Exclude<WorkspacePaneId, "chat"> =>
            typeof p === "string" &&
            p !== "chat" &&
            VALID_WORKSPACE_PANES.has(p as WorkspacePaneId) &&
            !openSet.has(p as WorkspacePaneId)
        )
      : undefined;
    seen.add(id);
    out.push({
      id,
      name,
      ...(typeof rec.description === "string" && rec.description.trim()
        ? { description: rec.description.trim().slice(0, 200) }
        : {}),
      builtin: false,
      layout,
      ...(minimizedPanes && minimizedPanes.length > 0 ? { minimizedPanes } : {}),
      ...(typeof rec.updatedAt === "string" && rec.updatedAt.trim()
        ? { updatedAt: rec.updatedAt.trim().slice(0, 64) }
        : {})
    });
  }
  return out;
}

function sanitizeSettingsWithBase(
  raw: Record<string, unknown> | null,
  base: DesktopSettings,
  strict = false
): DesktopSettings {
  const defaultVoice: DesktopVoiceSettings = base.voice
    ? { ...base.voice }
    : {
        enabled: true,
        provider: "browser-speech",
        endpoint: DEFAULT_VOICE_OPENAI_ENDPOINT,
        model: "whisper-1",
        language: "zh-CN",
        localBinary: "whisper",
        apiKeyEnvVar: "OPENAI_API_KEY"
      };
  const defaultLayoutPresets: DesktopLayoutPresetsSettings = base.layoutPresets
    ? {
        customPresets: base.layoutPresets.customPresets.map((p) => ({ ...p })),
        projectBindings: { ...base.layoutPresets.projectBindings },
        activePresetId: base.layoutPresets.activePresetId ?? ""
      }
    : {
        customPresets: [],
        projectBindings: {},
        activePresetId: ""
      };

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
    browser: {
      ...base.browser,
      allowedDomains: [...base.browser.allowedDomains],
      blockedDomains: [...base.browser.blockedDomains]
    },
    voice: defaultVoice,
    layoutPresets: defaultLayoutPresets
  };
  if (!raw) return out;

  if (raw.profile && typeof raw.profile === "object" && !Array.isArray(raw.profile)) {
    const p = raw.profile as Record<string, unknown>;
    if (typeof p.displayName === "string") out.profile.displayName = p.displayName.trim().slice(0, 80);
    if (typeof p.avatar === "string") out.profile.avatar = p.avatar.trim().slice(0, 16);
    if (typeof p.workRole === "string") out.profile.workRole = p.workRole.trim().slice(0, 64);
    if (typeof p.globalInstructions === "string") {
      out.profile.globalInstructions = clampString(p.globalInstructions, out.profile.globalInstructions, 8000);
    }
  }

  if (raw.appearance && typeof raw.appearance === "object" && !Array.isArray(raw.appearance)) {
    const a = raw.appearance as Record<string, unknown>;
    if (isEnumValue(VALID_THEMES, a.theme)) out.appearance.theme = a.theme;
    if (isEnumValue(VALID_BRAND_THEMES, a.brandTheme)) out.appearance.brandTheme = a.brandTheme;
    if (isEnumValue(VALID_ACCENTS, a.accentColor)) out.appearance.accentColor = a.accentColor;
    if (isEnumValue(VALID_LOCALES, a.locale)) out.appearance.locale = a.locale;
    if (isEnumValue(VALID_INTERFACE_FONTS, a.interfaceFont)) out.appearance.interfaceFont = a.interfaceFont;
    if (isEnumValue(VALID_RESPONSE_FONTS, a.responseFont)) out.appearance.responseFont = a.responseFont;
    if (isEnumValue(VALID_TRANSCRIPT_SIZES, a.transcriptTextSize)) {
      out.appearance.transcriptTextSize = a.transcriptTextSize;
    }
    if (isEnumValue(VALID_MOTIONS, a.motion)) out.appearance.motion = a.motion;
  }

  if (raw.privacy && typeof raw.privacy === "object" && !Array.isArray(raw.privacy)) {
    const pr = raw.privacy as Record<string, unknown>;
    if (typeof pr.redactDiagnostics === "boolean") out.privacy.redactDiagnostics = pr.redactDiagnostics;
    if (typeof pr.localTelemetryEnabled === "boolean") {
      out.privacy.localTelemetryEnabled = pr.localTelemetryEnabled;
    }
    if (typeof pr.checkUpdatesOnStart === "boolean") {
      out.privacy.checkUpdatesOnStart = pr.checkUpdatesOnStart;
    }
  }

  if (raw.code && typeof raw.code === "object" && !Array.isArray(raw.code)) {
    const c = raw.code as Record<string, unknown>;
    if (isEnumValue(VALID_LIGHT_CODE_THEMES, c.lightCodeTheme)) out.code.lightCodeTheme = c.lightCodeTheme;
    if (isEnumValue(VALID_DARK_CODE_THEMES, c.darkCodeTheme)) out.code.darkCodeTheme = c.darkCodeTheme;
    if (typeof c.codeFont === "string") out.code.codeFont = c.codeFont.trim().slice(0, 120);
    if (typeof c.codeFontSize === "number" && Number.isFinite(c.codeFontSize)) {
      const clamped = Math.round(c.codeFontSize);
      out.code.codeFontSize = Math.max(11, Math.min(18, clamped));
    }
    if (isEnumValue(VALID_TRANSCRIPT_WIDTHS, c.transcriptWidth)) {
      out.code.transcriptWidth = c.transcriptWidth;
    }
    if (isEnumValue(VALID_TRANSCRIPT_VIEWS, c.defaultTranscriptView)) {
      out.code.defaultTranscriptView = c.defaultTranscriptView;
    }
    if (typeof c.allowBypassInSandbox === "boolean") out.code.allowBypassInSandbox = c.allowBypassInSandbox;
    if (typeof c.parallelWorkflows === "boolean") out.code.parallelWorkflows = c.parallelWorkflows;
    if (typeof c.notifyAttention === "boolean") out.code.notifyAttention = c.notifyAttention;
    if (typeof c.keepAwakeWhileWorking === "boolean") out.code.keepAwakeWhileWorking = c.keepAwakeWhileWorking;
    if (typeof c.keepAwakeOnBattery === "boolean") out.code.keepAwakeOnBattery = c.keepAwakeOnBattery;
    if (typeof c.promptSuggestions === "boolean") out.code.promptSuggestions = c.promptSuggestions;
    if (typeof c.summaryAndNextSteps === "boolean") out.code.summaryAndNextSteps = c.summaryAndNextSteps;
    if (isEnumValue(VALID_ARCHIVE_POLICIES, c.archiveInactiveSessions)) {
      out.code.archiveInactiveSessions = c.archiveInactiveSessions;
    }
    if (isEnumValue(VALID_WORKTREE_LOCATIONS, c.worktreeLocation)) {
      out.code.worktreeLocation = c.worktreeLocation;
    }
    if (typeof c.autoSwitchModels === "boolean") out.code.autoSwitchModels = c.autoSwitchModels;
    if (typeof c.fallbackProvider === "string") {
      out.code.fallbackProvider = c.fallbackProvider.trim().slice(0, 120);
    }
    if (typeof c.fallbackModel === "string") {
      out.code.fallbackModel = c.fallbackModel.trim().slice(0, 120);
    }
    if (isEnumValue(VALID_OUTPUT_STYLES, c.outputStyle)) out.code.outputStyle = c.outputStyle;
  }

  if (raw.cowork && typeof raw.cowork === "object" && !Array.isArray(raw.cowork)) {
    const cw = raw.cowork as Record<string, unknown>;
    if (typeof cw.artifactsDir === "string" && cw.artifactsDir.trim() && !cw.artifactsDir.includes("\0")) {
      out.cowork.artifactsDir = path.resolve(cw.artifactsDir.trim().slice(0, 512));
    }
    const folders = sanitizeStringArray(cw.trustedFolders, 64, 512);
    if (folders) {
      out.cowork.trustedFolders = folders
        .filter((f) => !f.includes("\0"))
        .map((f) => path.resolve(f));
    }
    if (typeof cw.globalInstructions === "string") {
      out.cowork.globalInstructions = clampString(cw.globalInstructions, out.cowork.globalInstructions, 8000);
    }
  }

  if (raw.system && typeof raw.system === "object" && !Array.isArray(raw.system)) {
    const sys = raw.system as Record<string, unknown>;
    if (typeof sys.runOnStartup === "boolean") out.system.runOnStartup = sys.runOnStartup;
    if (typeof sys.quickEntryShortcut === "string") {
      out.system.quickEntryShortcut = sys.quickEntryShortcut.trim().slice(0, 48);
    }
    if (typeof sys.systemTray === "boolean") out.system.systemTray = sys.systemTray;
    if (typeof sys.keepComputerAwake === "boolean") out.system.keepComputerAwake = sys.keepComputerAwake;
    if (isEnumValue(VALID_CLOSE_BEHAVIORS, sys.closeBehavior)) {
      out.system.closeBehavior = sys.closeBehavior;
    }
    if ("hubDaemonManaged" in sys) {
      if (typeof sys.hubDaemonManaged === "boolean") {
        out.system.hubDaemonManaged = sys.hubDaemonManaged;
      } else if (strict) {
        throw new Error("system.hubDaemonManaged must be a boolean");
      }
    }
    if ("detachOnQuit" in sys) {
      if (typeof sys.detachOnQuit === "boolean") {
        out.system.detachOnQuit = sys.detachOnQuit;
      } else if (strict) {
        throw new Error("system.detachOnQuit must be a boolean");
      }
    }
    if (isEnumValue(VALID_PROXY_MODES, sys.proxyMode)) {
      out.system.proxyMode = sys.proxyMode;
    }
    if ("proxyUrl" in sys) {
      out.system.proxyUrl = validateUrlWithProtocols(
        sys.proxyUrl,
        VALID_PROXY_PROTOCOLS,
        "system.proxyUrl",
        strict,
        out.system.proxyUrl
      );
    }
    if (typeof sys.proxyBypassRules === "string" && !sys.proxyBypassRules.includes("\0")) {
      out.system.proxyBypassRules = sys.proxyBypassRules.trim().slice(0, 512);
    }
    if (strict && out.system.proxyMode === "custom" && !out.system.proxyUrl.trim()) {
      throw new Error("system.proxyUrl is required when proxyMode is 'custom'");
    }
  }

  let hasExplicitCodeNotify = false;
  if (raw.code && typeof raw.code === "object" && !Array.isArray(raw.code)) {
    hasExplicitCodeNotify = "notifyAttention" in (raw.code as Record<string, unknown>);
  }

  let hasExplicitFlashTaskbar = false;
  if (
    raw.notifications &&
    typeof raw.notifications === "object" &&
    !Array.isArray(raw.notifications)
  ) {
    const n = raw.notifications as Record<string, unknown>;
    if (typeof n.enabled === "boolean") out.notifications.enabled = n.enabled;
    if (typeof n.nativeBanner === "boolean") out.notifications.nativeBanner = n.nativeBanner;
    if (typeof n.soundEnabled === "boolean") out.notifications.soundEnabled = n.soundEnabled;
    if (isEnumValue(VALID_SOUND_PRESETS, n.soundPreset)) {
      out.notifications.soundPreset = n.soundPreset;
    }
    if (typeof n.onlyWhenUnfocused === "boolean") {
      out.notifications.onlyWhenUnfocused = n.onlyWhenUnfocused;
    }
    if (typeof n.flashTaskbar === "boolean") {
      out.notifications.flashTaskbar = n.flashTaskbar;
      hasExplicitFlashTaskbar = true;
    }
    if (n.events && typeof n.events === "object" && !Array.isArray(n.events)) {
      const ev = n.events as Record<string, unknown>;
      if (typeof ev.agentCompleted === "boolean") {
        out.notifications.events.agentCompleted = ev.agentCompleted;
      }
      if (typeof ev.approvalRequested === "boolean") {
        out.notifications.events.approvalRequested = ev.approvalRequested;
      }
      if (typeof ev.agentError === "boolean") {
        out.notifications.events.agentError = ev.agentError;
      }
      if (typeof ev.scheduleCompleted === "boolean") {
        out.notifications.events.scheduleCompleted = ev.scheduleCompleted;
      }
    }
    if (n.channels && typeof n.channels === "object" && !Array.isArray(n.channels)) {
      const ch = n.channels as Record<string, unknown>;
      const httpProtocols = new Set(["http:", "https:"]);
      if ("webhookUrl" in ch) {
        out.notifications.channels.webhookUrl = validateUrlWithProtocols(
          ch.webhookUrl,
          httpProtocols,
          "notifications.channels.webhookUrl",
          strict,
          out.notifications.channels.webhookUrl
        );
      }
      if ("ntfyUrl" in ch) {
        out.notifications.channels.ntfyUrl = validateUrlWithProtocols(
          ch.ntfyUrl,
          httpProtocols,
          "notifications.channels.ntfyUrl",
          strict,
          out.notifications.channels.ntfyUrl
        );
      }
      if (typeof ch.telegramBotToken === "string" && !ch.telegramBotToken.includes("\0")) {
        const cleanTok = ch.telegramBotToken.trim().slice(0, 256);
        if (cleanTok && /[\r\n\s]/.test(cleanTok)) {
          if (strict) {
            throw new Error("notifications.channels.telegramBotToken cannot contain whitespace");
          }
        } else {
          out.notifications.channels.telegramBotToken = cleanTok;
        }
      }
      if (typeof ch.telegramChatId === "string" && !ch.telegramChatId.includes("\0")) {
        out.notifications.channels.telegramChatId = ch.telegramChatId.trim().slice(0, 128);
      }
    }
  }

  // 双向同步 legacy `code.notifyAttention` 与 `notifications.flashTaskbar`
  if (hasExplicitFlashTaskbar && !hasExplicitCodeNotify) {
    out.code.notifyAttention = out.notifications.flashTaskbar;
  } else if (hasExplicitCodeNotify && !hasExplicitFlashTaskbar) {
    out.notifications.flashTaskbar = out.code.notifyAttention;
  } else if (!raw.notifications && out.code.notifyAttention) {
    out.notifications.flashTaskbar = true;
  }

  if (
    raw.shortcuts &&
    typeof raw.shortcuts === "object" &&
    !Array.isArray(raw.shortcuts)
  ) {
    const sc = raw.shortcuts as Record<string, unknown>;
    for (const meta of ALL_WORKBENCH_SHORTCUT_ACTIONS) {
      if (!(meta.id in sc)) continue;
      const normalized = normalizeShortcutCombo(sc[meta.id]);
      if (normalized === null) {
        if (strict) {
          throw new Error(`Invalid shortcut binding for "${meta.id}": "${String(sc[meta.id])}"`);
        }
        continue;
      }
      out.shortcuts[meta.id] = normalized;
    }
  }

  if (raw.browser && typeof raw.browser === "object" && !Array.isArray(raw.browser)) {
    const b = raw.browser as Record<string, unknown>;
    if (isEnumValue(VALID_BROWSER_MODES, b.mode)) out.browser.mode = b.mode;
    if (typeof b.executablePath === "string" && !b.executablePath.includes("\0")) {
      const trimmed = b.executablePath.trim().slice(0, 512);
      if (trimmed && /[\r\n]/.test(trimmed)) {
        if (strict) throw new Error("browser.executablePath contains invalid line breaks");
      } else {
        out.browser.executablePath = trimmed;
      }
    }
    if ("cdpEndpoint" in b) {
      out.browser.cdpEndpoint = validateCdpEndpointField(
        b.cdpEndpoint,
        strict,
        out.browser.cdpEndpoint
      );
    }
    if (typeof b.headless === "boolean") out.browser.headless = b.headless;
    if (typeof b.persistProfile === "boolean") out.browser.persistProfile = b.persistProfile;
    if (typeof b.profileDir === "string" && b.profileDir.trim() && !b.profileDir.includes("\0")) {
      const resolved = path.resolve(b.profileDir.trim().slice(0, 512));
      const rootDir = path.parse(resolved).root;
      const homeDir = path.resolve(os.homedir());
      const sameAsRoot = resolved === rootDir;
      const sameAsHome =
        process.platform === "win32"
          ? resolved.toLowerCase() === homeDir.toLowerCase()
          : resolved === homeDir;
      if (sameAsRoot || sameAsHome) {
        if (strict) {
          throw new Error(`Refusing unsafe browser.profileDir path: ${resolved}`);
        }
      } else {
        out.browser.profileDir = resolved;
      }
    }
    if (typeof b.allowLocalhost === "boolean") out.browser.allowLocalhost = b.allowLocalhost;
    if ("allowedDomains" in b) {
      out.browser.allowedDomains = sanitizeBrowserDomainList(
        b.allowedDomains,
        "browser.allowedDomains",
        strict,
        out.browser.allowedDomains
      );
    }
    if ("blockedDomains" in b) {
      out.browser.blockedDomains = sanitizeBrowserDomainList(
        b.blockedDomains,
        "browser.blockedDomains",
        strict,
        out.browser.blockedDomains
      );
    }
    if (typeof b.useSystemProxy === "boolean") out.browser.useSystemProxy = b.useSystemProxy;
    if (typeof b.timeoutMs === "number" && Number.isFinite(b.timeoutMs)) {
      out.browser.timeoutMs = Math.min(120_000, Math.max(3_000, Math.trunc(b.timeoutMs)));
    }
    if (typeof b.viewportWidth === "number" && Number.isFinite(b.viewportWidth)) {
      out.browser.viewportWidth = Math.min(3840, Math.max(320, Math.trunc(b.viewportWidth)));
    }
    if (typeof b.viewportHeight === "number" && Number.isFinite(b.viewportHeight)) {
      out.browser.viewportHeight = Math.min(2160, Math.max(240, Math.trunc(b.viewportHeight)));
    }
  }

  if (raw.voice && typeof raw.voice === "object" && !Array.isArray(raw.voice) && out.voice) {
    const v = raw.voice as Record<string, unknown>;
    if (typeof v.enabled === "boolean") out.voice.enabled = v.enabled;
    if ("provider" in v) {
      if (isEnumValue(VALID_VOICE_PROVIDERS, v.provider)) {
        out.voice.provider = v.provider;
      } else if (strict) {
        throw new Error(`Invalid voice.provider: "${String(v.provider)}"`);
      }
    }
    if ("endpoint" in v) {
      if (typeof v.endpoint === "string" && !v.endpoint.trim()) {
        out.voice.endpoint = "";
      } else {
        try {
          out.voice.endpoint = validateVoiceEndpointUrl(v.endpoint);
        } catch (err) {
          if (strict) throw err;
        }
      }
    }
    if (typeof v.model === "string" && !/[\0\r\n]/.test(v.model)) {
      out.voice.model = v.model.trim().slice(0, 128);
    }
    if (typeof v.language === "string" && !/[\0\r\n]/.test(v.language)) {
      const cleanLang = v.language.trim().slice(0, 32);
      if (!cleanLang || /^[A-Za-z0-9_-]+$/.test(cleanLang)) {
        out.voice.language = cleanLang;
      } else if (strict) {
        throw new Error(`Invalid voice.language: "${cleanLang}"`);
      }
    }
    if ("localBinary" in v) {
      if (typeof v.localBinary === "string" && !v.localBinary.trim()) {
        if (strict && out.voice.provider === "local-whisper") {
          throw new Error("voice.localBinary cannot be empty when provider is local-whisper");
        }
        out.voice.localBinary = "";
      } else {
        try {
          out.voice.localBinary = validateLocalWhisperBinary(v.localBinary);
        } catch (err) {
          if (strict) throw err;
        }
      }
    }
    if ("apiKeyEnvVar" in v) {
      try {
        out.voice.apiKeyEnvVar = validateVoiceApiKeyEnvVar(v.apiKeyEnvVar);
      } catch (err) {
        if (strict) throw err;
      }
    }
  }

  if (
    raw.layoutPresets &&
    typeof raw.layoutPresets === "object" &&
    !Array.isArray(raw.layoutPresets) &&
    out.layoutPresets
  ) {
    const lp = raw.layoutPresets as Record<string, unknown>;
    if ("customPresets" in lp) {
      out.layoutPresets.customPresets = sanitizeCustomLayoutPresets(
        lp.customPresets,
        strict,
        out.layoutPresets.customPresets
      );
    }
    const validPresetIds = new Set<string>([
      ...BUILTIN_LAYOUT_PRESET_IDS,
      ...out.layoutPresets.customPresets.map((p) => p.id)
    ]);
    if (lp.projectBindings && typeof lp.projectBindings === "object" && !Array.isArray(lp.projectBindings)) {
      const nextBindings: Record<string, string> = {};
      for (const [rawKey, rawVal] of Object.entries(lp.projectBindings as Record<string, unknown>)) {
        if (Object.keys(nextBindings).length >= 200) break;
        const normKey = normalizeProjectPathKeyLocal(rawKey);
        if (!normKey) continue;
        if (typeof rawVal !== "string") continue;
        const presetId = rawVal.trim();
        if (!presetId) continue;
        if (!validPresetIds.has(presetId)) {
          if (strict) {
            throw new Error(`Unknown layout preset id in projectBindings: "${presetId}"`);
          }
          continue;
        }
        nextBindings[normKey] = presetId;
      }
      out.layoutPresets.projectBindings = nextBindings;
    }
    if ("activePresetId" in lp) {
      if (typeof lp.activePresetId === "string") {
        const cleanId = lp.activePresetId.trim();
        if (!cleanId) {
          out.layoutPresets.activePresetId = "";
        } else if (validPresetIds.has(cleanId)) {
          out.layoutPresets.activePresetId = cleanId;
        } else if (strict) {
          throw new Error(`Unknown activePresetId: "${cleanId}"`);
        }
      }
    }
  }

  return out;
}

export function readDesktopSettings(filePath: string = defaultSettingsPath()): DesktopSettings {
  const defaults = createDefaultDesktopSettings();
  const parsed = readJsonObjectSafe(filePath);
  return sanitizeSettingsWithBase(parsed, defaults, false);
}

export function updateDesktopSettings(
  patch: DesktopSettingsPatch | unknown,
  filePath: string = defaultSettingsPath()
): DesktopSettings {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Settings patch must be a JSON object");
  }
  const current = readDesktopSettings(filePath);
  const next = sanitizeSettingsWithBase(patch as Record<string, unknown>, current, true);
  atomicWriteJsonFile(filePath, next);
  return next;
}

function sanitizeEndpointUrl(rawUrl: string): { host: string; url: string; isLocal: boolean } {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { host: "", url: "", isLocal: false };
  }
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    const host = parsed.host;
    const hostname = parsed.hostname.toLowerCase();
    const isLocal =
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]";
    return {
      host,
      url: parsed.origin + (parsed.pathname !== "/" ? parsed.pathname : ""),
      isLocal
    };
  } catch {
    return { host: "", url: "", isLocal: false };
  }
}

const DEFAULT_PROVIDER_ENDPOINTS: Record<string, string> = {
  deepseek: "https://api.deepseek.com",
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com",
  gemini: "https://generativelanguage.googleapis.com",
  openrouter: "https://openrouter.ai/api",
  groq: "https://api.groq.com/openai",
  xai: "https://api.x.ai",
  mistral: "https://api.mistral.ai",
  ollama: "http://127.0.0.1:11434"
};

const PROVIDER_ENDPOINT_ENV_MAP: Record<string, string[]> = {
  deepseek: ["DEEPSEEK_BASE_URL", "DEEPSEEK_API_BASE"],
  openai: ["OPENAI_BASE_URL", "OPENAI_API_BASE"],
  anthropic: ["ANTHROPIC_BASE_URL"],
  google: ["GEMINI_API_BASE", "GOOGLE_GEMINI_BASE_URL"],
  gemini: ["GEMINI_API_BASE"],
  ollama: ["OLLAMA_HOST"]
};

export async function getPrivacyOverview(
  cwd: string,
  services: EquaxisServices,
  options: { repoRoot?: string; globalConfigPath?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<PrivacyOverviewData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();
  const env = options.env ?? process.env;

  const [configMod, snapshot] = await Promise.all([
    importRepoModule<{
      loadEquaxisConfigLayers: (
        targetCwd: string,
        opts?: { globalConfigPath?: string }
      ) => {
        effective: Record<string, any>;
        globalPath: string;
        projectPath: string;
      };
    }>("src/equaxis-config.mjs", repoRoot),
    services.harnessSnapshot(resolvedCwd)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const config = layers.effective ?? {};
  const defaultProvider = String(config?.providers?.default ?? "deepseek").trim().toLowerCase() || "deepseek";
  const providerEntry =
    config?.providers?.[defaultProvider] && typeof config.providers[defaultProvider] === "object"
      ? (config.providers[defaultProvider] as Record<string, unknown>)
      : {};

  // 绝不读取 providerEntry.apiKey，仅读取端点 URL 并剥离任何凭据
  const configBaseUrl =
    typeof providerEntry.baseUrl === "string"
      ? providerEntry.baseUrl
      : typeof providerEntry.url === "string"
        ? providerEntry.url
        : typeof providerEntry.endpoint === "string"
          ? providerEntry.endpoint
          : "";

  let envBaseUrl = "";
  for (const envName of PROVIDER_ENDPOINT_ENV_MAP[defaultProvider] ?? []) {
    const val = env[envName]?.trim();
    if (val) {
      envBaseUrl = val;
      break;
    }
  }

  let piModelBaseUrl = "";
  if (!configBaseUrl && !envBaseUrl) {
    const piModelsDoc = readJsonObjectSafe(path.join(os.homedir(), ".pi", "agent", "models.json"));
    const piProviders =
      piModelsDoc?.providers && typeof piModelsDoc.providers === "object" && !Array.isArray(piModelsDoc.providers)
        ? (piModelsDoc.providers as Record<string, unknown>)
        : null;
    const piProv =
      piProviders?.[defaultProvider] && typeof piProviders[defaultProvider] === "object"
        ? (piProviders[defaultProvider] as Record<string, unknown>)
        : null;
    if (piProv && typeof piProv.baseUrl === "string") {
      piModelBaseUrl = piProv.baseUrl;
    }
  }

  const rawEndpoint =
    configBaseUrl || envBaseUrl || piModelBaseUrl || DEFAULT_PROVIDER_ENDPOINTS[defaultProvider] || "";
  const sanitized = sanitizeEndpointUrl(rawEndpoint);

  return {
    defaultProvider,
    endpointHost: sanitized.host || `${defaultProvider}.provider`,
    endpointUrl: sanitized.url || rawEndpoint,
    isLocalEndpoint: sanitized.isLocal,
    telemetryFile: String(snapshot?.observability?.telemetryFile ?? ""),
    otlpEnabled: Boolean(snapshot?.observability?.otlpEnabled),
    ...(snapshot?.observability?.otlpEndpoint
      ? { otlpEndpoint: snapshot.observability.otlpEndpoint }
      : {}),
    sandboxed: services.isSandboxed(),
    globalConfigPath: layers.globalPath,
    projectConfigPath: layers.projectPath
  };
}

function emptyUsageBreakdown(): UsageModeBreakdown {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    webSearches: 0,
    costUsd: 0
  };
}

function formatDateDayUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function extractDayKey(tsValue: unknown): string | null {
  if (typeof tsValue === "number" && Number.isFinite(tsValue) && tsValue > 0) {
    return formatDateDayUtc(new Date(tsValue));
  }
  if (typeof tsValue === "string" && tsValue.trim()) {
    const ms = Date.parse(tsValue.trim());
    if (Number.isFinite(ms)) {
      return formatDateDayUtc(new Date(ms));
    }
  }
  return null;
}

function addIntoBreakdown(
  target: UsageModeBreakdown,
  src: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
    costUsd?: number;
    webSearches?: number;
  }
): number {
  const inp = Math.max(0, Number(src.inputTokens ?? 0) || 0);
  const out = Math.max(0, Number(src.outputTokens ?? 0) || 0);
  const cr = Math.max(0, Number(src.cacheReadTokens ?? 0) || 0);
  const cw = Math.max(0, Number(src.cacheWriteTokens ?? 0) || 0);
  const explicitTotal = Number(src.totalTokens ?? 0) || 0;
  const computedTotal = explicitTotal > 0 ? explicitTotal : inp + out + cr + cw;

  target.inputTokens += inp;
  target.outputTokens += out;
  target.cacheReadTokens += cr;
  target.cacheWriteTokens += cw;
  target.totalTokens += computedTotal;
  target.webSearches += Math.max(0, Number(src.webSearches ?? 0) || 0);
  target.costUsd += Math.max(0, Number(src.costUsd ?? 0) || 0);
  return computedTotal;
}

function detectModeFromTelemetryEvent(ev: Record<string, any>): "chat" | "cowork" | "code" {
  const rawMode = String(ev?.data?.mode ?? ev?.data?.topMode ?? ev?.mode ?? "")
    .trim()
    .toLowerCase();
  if (rawMode === "chat") return "chat";
  if (rawMode === "cowork") return "cowork";
  return "code";
}

function extractTokenFields(usageObj: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
} | null {
  if (!usageObj || typeof usageObj !== "object") return null;
  const u = usageObj as Record<string, unknown>;
  const inputTokens = Math.max(0, Number(u.inputTokens ?? u.input ?? 0) || 0);
  const outputTokens = Math.max(0, Number(u.outputTokens ?? u.output ?? 0) || 0);
  const cacheReadTokens = Math.max(0, Number(u.cacheReadTokens ?? u.cacheRead ?? 0) || 0);
  const cacheWriteTokens = Math.max(
    0,
    Number(u.cacheCreationTokens ?? u.cacheWriteTokens ?? u.cacheWrite ?? 0) || 0
  );
  const totalRaw = Number(u.totalTokens ?? 0) || 0;
  const totalTokens = totalRaw > 0 ? totalRaw : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalTokens <= 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
}

function collectJsonlFilesBounded(rootDir: string, maxFiles: number): string[] {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const results: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < 3) {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  }
  return results;
}

export async function getUsageSummary(
  cwd: string,
  daysInput: unknown,
  services: EquaxisServices,
  options: {
    repoRoot?: string;
    piSessionsDir?: string;
    now?: Date;
  } = {}
): Promise<UsageSummaryData> {
  const days: 7 | 30 | 90 = daysInput === 7 || daysInput === 90 ? daysInput : 30;
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();
  const now = options.now ?? new Date();

  const dailyList: UsageDailyPoint[] = [];
  const dailyMap = new Map<string, UsageDailyPoint>();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 86_400_000);
    const key = formatDateDayUtc(d);
    const point: UsageDailyPoint = { date: key, chat: 0, cowork: 0, code: 0, total: 0 };
    dailyList.push(point);
    dailyMap.set(key, point);
  }

  const byMode = {
    chat: emptyUsageBreakdown(),
    cowork: emptyUsageBreakdown(),
    code: emptyUsageBreakdown()
  };

  const sessionsSeenInTelemetry = new Set<string>();
  let telemetryUsed = false;

  try {
    const [config, obsMod] = await Promise.all([
      services.loadConfigSafe(resolvedCwd),
      importRepoModule<{
        openProjectTelemetryReadOnly: (opts: {
          cwd?: string;
          storage?: string;
          rootDir?: string;
          env?: NodeJS.ProcessEnv;
          limit?: number;
          includeArchives?: boolean;
        }) => { exists: boolean; events: Array<Record<string, any>> };
      }>("packages/observability/index.mjs", repoRoot)
    ]);

    const obsCfg = config?.observability ?? {};
    const telemetry = obsMod.openProjectTelemetryReadOnly({
      cwd: resolvedCwd,
      storage: obsCfg.storage,
      rootDir: obsCfg.rootDir,
      env: process.env,
      limit: 10000,
      includeArchives: true
    });

    if (telemetry.exists && Array.isArray(telemetry.events) && telemetry.events.length > 0) {
      telemetryUsed = true;
      const cumulativeBySession = new Map<
        string,
        {
          mode: "chat" | "cowork" | "code";
          day: string;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          totalTokens: number;
          costUsd: number;
        }
      >();

      for (const ev of telemetry.events) {
        if (!ev || typeof ev !== "object") continue;
        const day = extractDayKey(ev.timestamp);
        if (!day || !dailyMap.has(day)) continue;
        const mode = detectModeFromTelemetryEvent(ev);
        const data = ev.data && typeof ev.data === "object" ? ev.data : {};

        if (
          (ev.event === "tool_result" || ev.event === "tool_execution_end") &&
          /^(web_crawl|web_fetch|web_search|search)$/i.test(String(data.toolName ?? ev.target ?? ""))
        ) {
          byMode[mode].webSearches += 1;
        }

        const usage = extractTokenFields(data.sessionUsage ?? data.usage);
        if (!usage) continue;

        const sessionId = typeof ev.sessionId === "string" && ev.sessionId.trim() ? ev.sessionId.trim() : "";
        const isCumulative =
          ev.event === "turn_end" ||
          Boolean(data.sessionUsage) ||
          (typeof data.costUsd === "number" && data.incremental !== true);

        if (isCumulative && sessionId) {
          sessionsSeenInTelemetry.add(sessionId);
          const prev = cumulativeBySession.get(sessionId);
          if (!prev || usage.totalTokens >= prev.totalTokens) {
            cumulativeBySession.set(sessionId, {
              mode,
              day,
              ...usage,
              costUsd: Math.max(prev?.costUsd ?? 0, Number(data.costUsd ?? 0) || 0)
            });
          }
        } else {
          const added = addIntoBreakdown(byMode[mode], {
            ...usage,
            costUsd: Number(data.costUsd ?? 0) || 0
          });
          const bucket = dailyMap.get(day);
          if (bucket && added > 0) {
            bucket[mode] += added;
            bucket.total += added;
          }
        }
      }

      for (const entry of cumulativeBySession.values()) {
        const added = addIntoBreakdown(byMode[entry.mode], entry);
        const bucket = dailyMap.get(entry.day);
        if (bucket && added > 0) {
          bucket[entry.mode] += added;
          bucket.total += added;
        }
      }
    }
  } catch {
    // 遥测模块不可用时退回会话日志扫描
  }

  // 补充扫描 Pi 本地会话 JSONL（忽略已在遥测中聚合的 sessionId，避免双倍计算）
  const piSessionsDir =
    options.piSessionsDir ?? path.join(os.homedir(), ".pi", "agent", "sessions");
  const sessionFiles = collectJsonlFilesBounded(piSessionsDir, 120);
  let sessionLogsUsed = false;

  for (const file of sessionFiles) {
    try {
      const stat = fs.statSync(file);
      if (stat.size > 6 * 1024 * 1024) continue;
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/);
      let fileSessionId = path.basename(file, ".jsonl");

      for (const line of lines) {
        if (!line.trim()) continue;
        let rec: Record<string, any>;
        try {
          rec = JSON.parse(line) as Record<string, any>;
        } catch {
          continue;
        }
        if (rec.type === "session" && typeof rec.id === "string" && rec.id.trim()) {
          fileSessionId = rec.id.trim();
          continue;
        }
        if (sessionsSeenInTelemetry.has(fileSessionId)) {
          continue;
        }

        const msg = rec.type === "message" && rec.message ? rec.message : rec;
        if (!msg || msg.role !== "assistant") continue;
        const fields = extractTokenFields(msg.usage);
        if (!fields) continue;
        const day = extractDayKey(rec.timestamp ?? msg.timestamp ?? stat.mtimeMs);
        if (!day || !dailyMap.has(day)) continue;

        sessionLogsUsed = true;
        const costTotal = Number(msg.usage?.cost?.total ?? 0) || 0;
        const added = addIntoBreakdown(byMode.code, { ...fields, costUsd: costTotal });
        const bucket = dailyMap.get(day);
        if (bucket && added > 0) {
          bucket.code += added;
          bucket.total += added;
        }
      }
    } catch {
      // 损坏或无权限的会话文件安全跳过
    }
  }

  const totalTokens =
    byMode.chat.totalTokens + byMode.cowork.totalTokens + byMode.code.totalTokens;

  const sourceLabel = telemetryUsed && sessionLogsUsed
    ? "Equaxis Telemetry + Local Pi Sessions"
    : telemetryUsed
      ? "Equaxis Local Telemetry"
      : sessionLogsUsed
        ? "Local Pi Sessions"
        : "No recorded usage yet";

  return {
    days,
    byMode,
    daily: dailyList,
    totalTokens,
    sourceLabel
  };
}

function measureDirectoryStats(
  targetDir: string,
  options: { maxDepth?: number; maxEntries?: number } = {}
): { bytes: number; files: number } {
  const maxDepth = options.maxDepth ?? 8;
  const maxEntries = options.maxEntries ?? 6000;
  if (!targetDir || !fs.existsSync(targetDir)) return { bytes: 0, files: 0 };

  try {
    const rootStat = fs.lstatSync(targetDir);
    if (rootStat.isFile()) return { bytes: rootStat.size, files: 1 };
    if (!rootStat.isDirectory()) return { bytes: 0, files: 0 };
  } catch {
    return { bytes: 0, files: 0 };
  }

  let bytes = 0;
  let files = 0;
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: targetDir, depth: 0 }];

  while (stack.length > 0 && visited < maxEntries) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          files += 1;
        } catch {
          // ignore
        }
      }
    }
  }

  return { bytes, files };
}

export async function getStorageStats(
  cwd: string,
  services: EquaxisServices,
  options: {
    equaxisHomeDir?: string;
    settingsFile?: string;
    piSessionsDir?: string;
    userSkillsDir?: string;
  } = {}
): Promise<StorageStatsData> {
  const resolvedCwd = path.resolve(cwd);
  const equaxisHome = options.equaxisHomeDir ?? defaultEquaxisHomeDir();
  const piSessionsDir =
    options.piSessionsDir ?? path.join(os.homedir(), ".pi", "agent", "sessions");
  const userSkillsDir = options.userSkillsDir ?? path.join(equaxisHome, "skills");
  const settings = readDesktopSettings(
    options.settingsFile ?? path.join(equaxisHome, "desktop-settings.json")
  );
  const config = await services.loadConfigSafe(resolvedCwd);
  const repoRoot = services.getRepoRoot();

  let telemetryDir = path.join(resolvedCwd, ".pi", "runtime", "telemetry");
  try {
    const obsMod = await importRepoModule<{
      resolveTelemetryRoot: (opts: {
        cwd?: string;
        storage?: string;
        rootDir?: string;
        env?: NodeJS.ProcessEnv;
      }) => string;
    }>("packages/observability/index.mjs", repoRoot);
    telemetryDir = obsMod.resolveTelemetryRoot({
      cwd: resolvedCwd,
      storage: config?.observability?.storage,
      rootDir: config?.observability?.rootDir,
      env: process.env
    });
  } catch {
    // fallback above
  }

  const runtimeCacheDir = path.join(resolvedCwd, ".pi", "runtime", "cache");
  const coworkArtifactsDir = settings.cowork.artifactsDir || path.join(equaxisHome, "cowork");

  const homeStat = measureDirectoryStats(equaxisHome, { maxDepth: 2 });
  const skillsStat = measureDirectoryStats(userSkillsDir);
  const coworkStat = measureDirectoryStats(coworkArtifactsDir);
  const telemetryStat = measureDirectoryStats(telemetryDir);
  const cacheStat = measureDirectoryStats(runtimeCacheDir);
  const sessionsStat = measureDirectoryStats(piSessionsDir);

  const buckets: StorageBucketItem[] = [
    {
      id: "settings-meta",
      label: "Desktop Settings & Policies",
      path: equaxisHome,
      bytes: Math.max(0, homeStat.bytes - skillsStat.bytes - coworkStat.bytes),
      files: Math.max(0, homeStat.files - skillsStat.files - coworkStat.files),
      clearable: false
    },
    {
      id: "sessions",
      label: "Session Transcripts",
      path: piSessionsDir,
      bytes: sessionsStat.bytes,
      files: sessionsStat.files,
      clearable: false
    },
    {
      id: "telemetry-logs",
      label: "Telemetry & Diagnostic Logs",
      path: telemetryDir,
      bytes: telemetryStat.bytes,
      files: telemetryStat.files,
      clearable: true
    },
    {
      id: "runtime-cache",
      label: "Runtime Cache",
      path: runtimeCacheDir,
      bytes: cacheStat.bytes,
      files: cacheStat.files,
      clearable: true
    },
    {
      id: "skills",
      label: "User Skills",
      path: userSkillsDir,
      bytes: skillsStat.bytes,
      files: skillsStat.files,
      clearable: false
    },
    {
      id: "cowork",
      label: "Cowork Artifacts",
      path: coworkArtifactsDir,
      bytes: coworkStat.bytes,
      files: coworkStat.files,
      clearable: false
    }
  ];

  const totalBytes = buckets.reduce((acc, b) => acc + b.bytes, 0);
  return {
    totalBytes,
    dataDir: equaxisHome,
    buckets
  };
}

export async function clearStorageTarget(
  cwd: string,
  target: "logs" | "cache",
  services: EquaxisServices,
  options: {
    equaxisHomeDir?: string;
    settingsFile?: string;
    piSessionsDir?: string;
    userSkillsDir?: string;
  } = {}
): Promise<StorageStatsData> {
  if (target !== "logs" && target !== "cache") {
    throw new Error(`Invalid clear storage target: ${String(target)}`);
  }

  const resolvedCwd = path.resolve(cwd);
  const config = await services.loadConfigSafe(resolvedCwd);
  const repoRoot = services.getRepoRoot();

  if (target === "logs") {
    let telemetryDir = path.join(resolvedCwd, ".pi", "runtime", "telemetry");
    try {
      const obsMod = await importRepoModule<{
        resolveTelemetryRoot: (opts: {
          cwd?: string;
          storage?: string;
          rootDir?: string;
          env?: NodeJS.ProcessEnv;
        }) => string;
      }>("packages/observability/index.mjs", repoRoot);
      telemetryDir = obsMod.resolveTelemetryRoot({
        cwd: resolvedCwd,
        storage: config?.observability?.storage,
        rootDir: config?.observability?.rootDir,
        env: process.env
      });
    } catch {
      // fallback above
    }

    if (fs.existsSync(telemetryDir)) {
      for (const entry of fs.readdirSync(telemetryDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name.endsWith(".jsonl") || entry.name.endsWith(".gz") || entry.name.endsWith(".log")) {
          try {
            fs.unlinkSync(path.join(telemetryDir, entry.name));
          } catch {
            // ignore locked files
          }
        }
      }
    }
  } else if (target === "cache") {
    const cacheDirs = [
      path.join(resolvedCwd, ".pi", "runtime", "cache"),
      path.join(resolvedCwd, ".pi", "runtime", "tmp")
    ];
    for (const dir of cacheDirs) {
      if (!fs.existsSync(dir)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return await getStorageStats(resolvedCwd, services, options);
}

function parseMcpServerRecord(
  name: string,
  raw: unknown,
  scope: "user" | "project"
): McpServerEntry | null {
  if (!MCP_NAME_RE.test(name)) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const url = typeof rec.url === "string" ? rec.url.trim() : "";
  const command = typeof rec.command === "string" ? rec.command.trim() : "";
  const transport: "stdio" | "http" = url && /^https?:\/\//i.test(url) ? "http" : "stdio";
  if (transport === "stdio" && !command) return null;
  if (transport === "http" && !/^https?:\/\//i.test(url)) return null;

  const args = Array.isArray(rec.args)
    ? rec.args.filter((a): a is string => typeof a === "string").slice(0, 64)
    : undefined;

  let env: Record<string, string> | undefined;
  if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) {
    env = {};
    for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim()) {
        env[k.trim()] = v;
      }
    }
    if (Object.keys(env).length === 0) env = undefined;
  }

  return {
    name,
    transport,
    ...(transport === "stdio" ? { command, ...(args ? { args } : {}) } : { url }),
    ...(env ? { env } : {}),
    enabled: rec.disabled === true ? false : rec.enabled !== false,
    scope
  };
}

function readMcpFile(filePath: string, scope: "user" | "project"): McpServerEntry[] {
  const doc = readJsonObjectSafe(filePath);
  if (!doc) return [];

  if (Array.isArray(doc.servers)) {
    return doc.servers
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const name = String((item as Record<string, unknown>).name ?? "").trim();
        return parseMcpServerRecord(name, item, scope);
      })
      .filter((item): item is McpServerEntry => item !== null);
  }

  const mapObj =
    doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
      ? (doc.mcpServers as Record<string, unknown>)
      : {};

  const out: McpServerEntry[] = [];
  for (const [rawName, entry] of Object.entries(mapObj)) {
    const parsed = parseMcpServerRecord(rawName.trim(), entry, scope);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function readMcpConfig(
  cwd: string,
  userMcpFile: string = defaultMcpServersPath()
): McpConfigData {
  const resolvedCwd = path.resolve(cwd);
  const projectCandidates = [
    path.join(resolvedCwd, ".pi", "mcp.json"),
    path.join(resolvedCwd, ".mcp.json")
  ];
  const projectConfigPath = projectCandidates.find((p) => fs.existsSync(p));

  const userServers = readMcpFile(userMcpFile, "user");
  const projectServers = projectConfigPath ? readMcpFile(projectConfigPath, "project") : [];

  return {
    userConfigPath: userMcpFile,
    ...(projectConfigPath ? { projectConfigPath } : {}),
    servers: [...userServers, ...projectServers]
  };
}

function validateAndSanitizeMcpServer(entry: McpServerEntry): McpServerEntry {
  const name = String(entry?.name ?? "").trim();
  if (!MCP_NAME_RE.test(name) || name.length > 64) {
    throw new Error(`Invalid MCP server name "${name}": expected letters, digits, ., _, -`);
  }
  const transport = entry.transport === "http" ? "http" : "stdio";
  if (transport === "http") {
    const url = String(entry.url ?? "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      throw new Error(`MCP server "${name}" with HTTP transport requires a valid http(s) URL`);
    }
    return {
      name,
      transport: "http",
      url,
      enabled: entry.enabled !== false,
      scope: "user"
    };
  }

  const command = String(entry.command ?? "").trim();
  if (!command) {
    throw new Error(`MCP server "${name}" with stdio transport requires a command`);
  }
  const args = Array.isArray(entry.args)
    ? entry.args.map((a) => String(a)).filter((a) => a.length > 0).slice(0, 64)
    : undefined;
  let env: Record<string, string> | undefined;
  if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
    env = {};
    for (const [k, v] of Object.entries(entry.env)) {
      const key = k.trim();
      if (key && typeof v === "string") env[key] = v;
    }
    if (Object.keys(env).length === 0) env = undefined;
  }

  return {
    name,
    transport: "stdio",
    command,
    ...(args && args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    enabled: entry.enabled !== false,
    scope: "user"
  };
}

export function saveMcpServers(
  cwd: string,
  params: { servers?: McpServerEntry[]; rawJson?: string },
  userMcpFile: string = defaultMcpServersPath()
): McpConfigData {
  let listToSave: McpServerEntry[] = [];

  if (typeof params?.rawJson === "string" && params.rawJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(params.rawJson);
    } catch (err) {
      throw new Error(
        `Invalid MCP JSON syntax: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("MCP config JSON must be an object with mcpServers");
    }
    const rec = parsed as Record<string, unknown>;
    const rawMap =
      rec.mcpServers && typeof rec.mcpServers === "object" && !Array.isArray(rec.mcpServers)
        ? (rec.mcpServers as Record<string, unknown>)
        : !("mcpServers" in rec)
          ? rec
          : null;
    if (!rawMap) {
      throw new Error("mcpServers must be an object keyed by server name");
    }
    for (const [rawName, val] of Object.entries(rawMap)) {
      if (rawName === "version") continue;
      const name = rawName.trim();
      const obj = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
      const candidate: McpServerEntry = {
        name,
        transport: typeof obj.url === "string" && obj.url.trim() ? "http" : "stdio",
        command: typeof obj.command === "string" ? obj.command : undefined,
        args: Array.isArray(obj.args) ? obj.args.map(String) : undefined,
        url: typeof obj.url === "string" ? obj.url : undefined,
        env:
          obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
            ? (obj.env as Record<string, string>)
            : undefined,
        enabled: obj.disabled === true ? false : obj.enabled !== false,
        scope: "user"
      };
      listToSave.push(validateAndSanitizeMcpServer(candidate));
    }
  } else {
    const incoming = Array.isArray(params?.servers) ? params.servers : [];
    const seen = new Set<string>();
    for (const item of incoming) {
      if (item?.scope === "project") continue;
      const cleaned = validateAndSanitizeMcpServer(item);
      if (seen.has(cleaned.name)) {
        throw new Error(`Duplicate MCP server name: "${cleaned.name}"`);
      }
      seen.add(cleaned.name);
      listToSave.push(cleaned);
    }
  }

  const mcpServersMap: Record<string, Record<string, unknown>> = {};
  for (const s of listToSave) {
    mcpServersMap[s.name] = {
      ...(s.transport === "http"
        ? { url: s.url }
        : { command: s.command, ...(s.args ? { args: s.args } : {}) }),
      ...(s.env ? { env: s.env } : {}),
      ...(s.enabled ? {} : { disabled: true })
    };
  }

  atomicWriteJsonFile(userMcpFile, {
    version: 1,
    mcpServers: mcpServersMap
  });

  return readMcpConfig(cwd, userMcpFile);
}

function isSameOrInsidePath(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

function resolveRealPathBestEffort(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent !== abs) {
      try {
        return path.join(fs.realpathSync.native(parent), path.basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

function parseSkillMarkdownLocal(
  content: string,
  filePath: string,
  scope: "user" | "project"
): SkillItem | null {
  const text = String(content ?? "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fallbackName = path.basename(path.dirname(filePath)) || "untitled";
  let updatedAt = new Date().toISOString();
  try {
    updatedAt = fs.statSync(filePath).mtime.toISOString();
  } catch {
    // ignore
  }

  if (!match) {
    return {
      name: fallbackName,
      description: "",
      triggers: [],
      category: "",
      scope,
      filePath,
      updatedAt,
      body: text.trim()
    };
  }

  const meta: Record<string, unknown> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const val = line.slice(sep + 1).trim();
    if (key === "triggers") {
      meta[key] = val
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (key === "retired") {
      meta[key] = val.toLowerCase() === "true";
    } else {
      meta[key] = val;
    }
  }
  if (meta.retired === true) return null;

  return {
    name: typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : fallbackName,
    description: typeof meta.description === "string" ? meta.description : "",
    triggers: Array.isArray(meta.triggers) ? (meta.triggers as string[]) : [],
    category: typeof meta.category === "string" ? meta.category : "",
    scope,
    filePath,
    updatedAt,
    body: (match[2] ?? "").trim()
  };
}

function loadSkillsFromDirectoryLocal(dir: string, scope: "user" | "project"): SkillItem[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const items: SkillItem[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase() === "skill.md") {
        try {
          const parsed = parseSkillMarkdownLocal(fs.readFileSync(full, "utf8"), full, scope);
          if (parsed) items.push(parsed);
        } catch {
          // ignore malformed skill file
        }
      }
    }
  };
  walk(dir, 0);
  return items;
}

export async function listDesktopSkills(
  cwd: string,
  _repoRoot: string = resolveRepoRoot(),
  userSkillsDir: string = defaultUserSkillsDir()
): Promise<SkillItem[]> {
  const resolvedCwd = path.resolve(cwd);
  const projectSkillsDir = path.join(resolvedCwd, ".pi", "skills");

  const userItems = loadSkillsFromDirectoryLocal(userSkillsDir, "user");
  const projectItems =
    resolveRealPathBestEffort(projectSkillsDir) !== resolveRealPathBestEffort(userSkillsDir)
      ? loadSkillsFromDirectoryLocal(projectSkillsDir, "project")
      : [];

  return [...userItems, ...projectItems].sort((a, b) => a.name.localeCompare(b.name));
}

export async function upsertDesktopSkill(
  cwd: string,
  skill: SkillUpsertInput,
  repoRoot: string = resolveRepoRoot(),
  userSkillsDir: string = defaultUserSkillsDir()
): Promise<SkillItem[]> {
  const name = String(skill?.name ?? "").trim();
  if (!SKILL_SLUG_RE.test(name)) {
    throw new Error(
      `Invalid skill name "${name}": expected lowercase slug matching ^[a-z0-9][a-z0-9_-]{0,63}$`
    );
  }
  const body = String(skill?.body ?? "").trim();
  if (!body) {
    throw new Error("Skill body content cannot be empty");
  }

  const scope: "user" | "project" = skill.scope === "project" ? "project" : "user";
  const baseDir =
    scope === "project" ? path.join(path.resolve(cwd), ".pi", "skills") : path.resolve(userSkillsDir);
  fs.mkdirSync(baseDir, { recursive: true });

  const targetDir = path.join(baseDir, name);
  const realBase = resolveRealPathBestEffort(baseDir);
  const realTargetDir = resolveRealPathBestEffort(targetDir);
  if (!isSameOrInsidePath(realBase, realTargetDir) || realTargetDir === realBase) {
    throw new Error(`Unsafe skill directory rejected: ${targetDir}`);
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, "SKILL.md");

  const description = String(skill.description ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 400);
  const category = String(skill.category ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 80);
  const triggers = Array.isArray(skill.triggers)
    ? skill.triggers.map((t) => String(t).replace(/[\r\n,]+/g, "").trim()).filter(Boolean)
    : [];

  const frontmatter = [
    "---",
    `name: ${name}`,
    `description: ${description || `${name} procedural skill`}`,
    ...(category ? [`category: ${category}`] : []),
    ...(triggers.length > 0 ? [`triggers: [${triggers.join(", ")}]`] : []),
    "---"
  ].join("\n");

  const content = `${frontmatter}\n\n${body}\n`;
  fs.writeFileSync(targetFile, content, "utf8");

  return await listDesktopSkills(cwd, repoRoot, userSkillsDir);
}

export async function deleteDesktopSkill(
  cwd: string,
  filePath: string,
  repoRoot: string = resolveRepoRoot(),
  userSkillsDir: string = defaultUserSkillsDir()
): Promise<SkillItem[]> {
  const raw = String(filePath ?? "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("Skill filePath is required");
  }
  const abs = path.resolve(raw);
  if (path.basename(abs).toLowerCase() !== "skill.md") {
    throw new Error(`Refusing to delete non-SKILL.md file: ${raw}`);
  }

  const allowedRoots = [
    resolveRealPathBestEffort(userSkillsDir),
    resolveRealPathBestEffort(path.join(path.resolve(cwd), ".pi", "skills"))
  ];
  const realTarget = resolveRealPathBestEffort(abs);
  const matchedRoot = allowedRoots.find(
    (root) => realTarget !== root && isSameOrInsidePath(root, realTarget)
  );
  if (!matchedRoot) {
    throw new Error(`Refusing to delete skill outside allowed skill directories: ${raw}`);
  }

  if (fs.existsSync(abs)) {
    fs.unlinkSync(abs);
    const parent = path.dirname(abs);
    const realParent = resolveRealPathBestEffort(parent);
    if (realParent !== matchedRoot && isSameOrInsidePath(matchedRoot, realParent)) {
      try {
        if (fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
        }
      } catch {
        // ignore non-empty or race
      }
    }
  }

  return await listDesktopSkills(cwd, repoRoot, userSkillsDir);
}

export async function listExtensionsAndProfile(
  cwd: string,
  services: EquaxisServices,
  options: { repoRoot?: string; globalConfigPath?: string } = {}
): Promise<ExtensionsListData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();

  const [configMod, profilesMod] = await Promise.all([
    importRepoModule<{
      loadEquaxisConfigLayers: (
        targetCwd: string,
        opts?: { globalConfigPath?: string }
      ) => {
        effective: Record<string, any>;
        globalPath: string;
      };
    }>("src/equaxis-config.mjs", repoRoot),
    importRepoModule<{
      profileExtensionSelection: (
        profile: string,
        selection?: { enabled?: string[]; disabled?: string[] }
      ) => { enabled: string[] } | null;
    }>("src/runtime-profiles.mjs", repoRoot)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const effective = layers.effective ?? {};
  const rawProfile = String(effective?.runtime?.profile ?? "standard");
  const profile: ExtensionsListData["profile"] = VALID_PROFILES.has(rawProfile)
    ? (rawProfile as ExtensionsListData["profile"])
    : "standard";

  const manifestRel = String(effective?.extensions?.manifest ?? ".pi/extensions/contracts.json");
  const manifestPath = path.resolve(repoRoot, manifestRel);
  const manifest = readJsonObjectSafe(manifestPath) ?? { extensions: [] };
  const rawList = Array.isArray(manifest.extensions) ? manifest.extensions : [];

  const selection = profilesMod.profileExtensionSelection(profile, effective?.extensions ?? {});
  const disabledSet = new Set<string>(
    Array.isArray(effective?.extensions?.disabled) ? effective.extensions.disabled.map(String) : []
  );
  const enabledSet = selection ? new Set<string>(selection.enabled.map(String)) : null;

  const extensions: ExtensionPluginItem[] = rawList
    .filter((ext): ext is Record<string, any> => Boolean(ext && typeof ext === "object" && ext.id))
    .map((ext) => {
      const id = String(ext.id);
      const failureMode: "fatal" | "degrade" = ext.failureMode === "fatal" ? "fatal" : "degrade";
      const explicitlyDisabled = disabledSet.has(id);
      const active =
        !explicitlyDisabled &&
        (failureMode === "fatal"
          ? true
          : selection === null
            ? false
            : profile === "full" || !enabledSet || enabledSet.has(id));

      return {
        id,
        entry: String(ext.entry ?? ""),
        failureMode,
        enabled: !explicitlyDisabled,
        active,
        provides: Array.isArray(ext.provides) ? ext.provides.map(String) : [],
        requires: Array.isArray(ext.requires) ? ext.requires.map(String) : [],
        ...(ext.promptImpact?.notes ? { notes: String(ext.promptImpact.notes) } : {})
      };
    });

  return {
    profile,
    globalConfigPath: layers.globalPath,
    extensions
  };
}

export async function updateExtensionsOrProfile(
  cwd: string,
  params: {
    profile?: "raw" | "minimal" | "standard" | "full";
    extensionId?: string;
    enabled?: boolean;
  },
  services: EquaxisServices,
  options: { repoRoot?: string; globalConfigPath?: string } = {}
): Promise<ExtensionsListData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();

  const configMod = await importRepoModule<{
    DEFAULT_EQUAXIS_CONFIG: Record<string, any>;
    EQUAXIS_CONFIG_SCHEMA_VERSION: number;
    loadEquaxisConfigLayers: (
      targetCwd: string,
      opts?: { globalConfigPath?: string }
    ) => {
      effective: Record<string, any>;
      global: Record<string, any>;
      globalPath: string;
    };
    mergeConfig: (base: Record<string, any>, custom: Record<string, any>, cfgPath: string) => Record<string, any>;
    validateEquaxisConfig: (cfg: unknown, cfgPath: string) => Record<string, any>;
  }>("src/equaxis-config.mjs", repoRoot);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const globalPath = options.globalConfigPath ?? layers.globalPath;
  const globalDoc = readJsonObjectSafe(globalPath) ?? {};
  const nextGlobal: Record<string, any> = {
    ...globalDoc,
    schemaVersion: Number(globalDoc.schemaVersion ?? configMod.EQUAXIS_CONFIG_SCHEMA_VERSION ?? 1),
    runtime: { ...(globalDoc.runtime && typeof globalDoc.runtime === "object" ? globalDoc.runtime : {}) },
    extensions: {
      ...(globalDoc.extensions && typeof globalDoc.extensions === "object" ? globalDoc.extensions : {})
    }
  };

  if (params.profile !== undefined) {
    if (!VALID_PROFILES.has(params.profile)) {
      throw new Error(`Invalid runtime profile: "${String(params.profile)}"`);
    }
    nextGlobal.runtime.profile = params.profile;
  }

  if (params.extensionId !== undefined) {
    const extId = String(params.extensionId).trim();
    const currentList = await listExtensionsAndProfile(resolvedCwd, services, options);
    const meta = currentList.extensions.find((e) => e.id === extId);
    if (!meta) {
      throw new Error(`Unknown Equaxis extension: "${extId}"`);
    }
    if (meta.failureMode === "fatal" && params.enabled === false) {
      throw new Error(`Cannot disable fatal core extension "${extId}"`);
    }

    const enabledList = new Set<string>(
      Array.isArray(nextGlobal.extensions.enabled) ? nextGlobal.extensions.enabled.map(String) : []
    );
    const disabledList = new Set<string>(
      Array.isArray(nextGlobal.extensions.disabled) ? nextGlobal.extensions.disabled.map(String) : []
    );

    if (params.enabled) {
      disabledList.delete(extId);
      enabledList.add(extId);
    } else {
      enabledList.delete(extId);
      disabledList.add(extId);
    }

    nextGlobal.extensions.enabled = [...enabledList];
    nextGlobal.extensions.disabled = [...disabledList];
  }

  // 先以默认配置合并验证合法性，再原子写回稀疏全局覆盖层
  const mergedForValidation = configMod.mergeConfig(
    configMod.DEFAULT_EQUAXIS_CONFIG,
    nextGlobal,
    globalPath
  );
  configMod.validateEquaxisConfig(mergedForValidation, globalPath);
  atomicWriteJsonFile(globalPath, nextGlobal);

  return await listExtensionsAndProfile(resolvedCwd, services, options);
}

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

/* -------------------------------------------------------------------------- */
/* Hooks Schema Protocol Bridge (~/.equaxis/hooks.json) & Execution Logs     */
/* -------------------------------------------------------------------------- */

const HOOKS_SCHEMA_PROTOCOL_REL = ["packages", "protocol", "hooks-schema.mjs"] as const;

interface HooksSchemaProtocolModule {
  HOOKS_CONFIG_SCHEMA_VERSION?: number;
  HOOK_LIFECYCLE_EVENTS?: readonly HookLifecycleEventId[];
  HOOK_FAILURE_POLICIES?: readonly HookFailurePolicyId[];
  HOOK_RULE_SCOPES?: readonly HookRuleScope[];
  HOOK_EXECUTION_STATUSES?: readonly HookExecutionStatus[];
  validateHooksConfig: (
    rawConfig: unknown,
    options?: {
      throwOnError?: boolean;
      source?: string;
      defaultScope?: HookRuleScope;
      locale?: "zh" | "en";
    }
  ) => {
    ok: boolean;
    valid: boolean;
    errors: string[];
    config: { version: number; hooks: HookRuleRecord[] } | null;
  };
  normalizeHookExecutionLogRecord?: (rawRecord: unknown) => HookExecutionLogRecord | null;
}

const hooksSchemaProtocolCache = new Map<string, HooksSchemaProtocolModule>();

function resolveEffectiveHooksRepoRoot(explicitRepoRoot?: string): string | null {
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }
  const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
  if (envRoot) {
    // 显式指定 EQUAXIS_REPO_ROOT 但路径不存在时，禁止回退向上查找源码仓，确保脱离根仓兜底可验证
    const resolved = path.resolve(envRoot);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const resolved = resolveRepoRoot();
  return resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
}

function resolveHooksSchemaProtocolFilePath(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  const repoRoot = resolveEffectiveHooksRepoRoot(explicitRepoRoot);
  if (!repoRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(repoRoot, ...HOOKS_SCHEMA_PROTOCOL_REL);
  if (!fs.existsSync(modulePath)) {
    return { repoRoot, modulePath: null };
  }
  return { repoRoot, modulePath };
}

function isValidHooksSchemaProtocolModule(
  mod: Partial<HooksSchemaProtocolModule> | null | undefined
): mod is HooksSchemaProtocolModule {
  return Boolean(mod && typeof mod.validateHooksConfig === "function");
}

function tryLoadHooksSchemaProtocolSync(
  explicitRepoRoot?: string
): HooksSchemaProtocolModule | null {
  const { repoRoot, modulePath } = resolveHooksSchemaProtocolFilePath(explicitRepoRoot);
  if (!repoRoot || !modulePath) {
    return null;
  }
  const cached = hooksSchemaProtocolCache.get(repoRoot);
  if (cached) {
    return cached;
  }
  try {
    const baseUrl =
      typeof import.meta?.url === "string" && import.meta.url
        ? import.meta.url
        : pathToFileURL(process.argv[1] || process.cwd()).href;
    const req = createRequire(baseUrl);
    const loaded = req(modulePath) as Partial<HooksSchemaProtocolModule> | null;
    if (isValidHooksSchemaProtocolModule(loaded)) {
      hooksSchemaProtocolCache.set(repoRoot, loaded);
      return loaded;
    }
  } catch {
    // 脱离根仓或运行环境不支持同步加载 ESM 时安全回退本地兜底校验
  }
  return null;
}

/**
 * 异步预热 `packages/protocol/hooks-schema.mjs` 单一事实源并写入同步校验缓存。
 * 脱离根仓打包态无法加载时返回 `false`，由本地兜底逻辑无缝接管。
 */
export async function preloadHooksSchemaProtocol(repoRoot?: string): Promise<boolean> {
  const { repoRoot: effectiveRoot, modulePath } = resolveHooksSchemaProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  if (hooksSchemaProtocolCache.has(effectiveRoot)) {
    return true;
  }
  try {
    const loaded = await importRepoModule<Partial<HooksSchemaProtocolModule>>(
      "packages/protocol/hooks-schema.mjs",
      effectiveRoot
    );
    if (isValidHooksSchemaProtocolModule(loaded)) {
      hooksSchemaProtocolCache.set(effectiveRoot, loaded);
      return true;
    }
  } catch {
    // 脱离根仓时忽略异常，回退本地兜底实现
  }
  return false;
}

/**
 * 只读检查当前有效工作区是否已命中并缓存 `packages/protocol/hooks-schema.mjs`。
 */
export function isHooksSchemaProtocolLoaded(repoRoot?: string): boolean {
  const { repoRoot: effectiveRoot, modulePath } = resolveHooksSchemaProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  return hooksSchemaProtocolCache.has(effectiveRoot);
}

/**
 * 返回当前 Hooks Schema 校验命中的来源标识（`"packages/protocol/hooks-schema.mjs"` 或 `"fallback"`）。
 */
export function getHooksSchemaProtocolSource(
  repoRoot?: string
): "packages/protocol/hooks-schema.mjs" | "fallback" {
  return isHooksSchemaProtocolLoaded(repoRoot)
    ? "packages/protocol/hooks-schema.mjs"
    : "fallback";
}

/**
 * 返回 Hooks Schema 单一事实源诊断详情，便于互操作与脱离根仓兜底测试校验。
 */
export function getHooksSchemaProtocolDiagnostics(repoRoot?: string): {
  loaded: boolean;
  source: "packages/protocol/hooks-schema.mjs" | "fallback";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveHooksSchemaProtocolFilePath(repoRoot);
  const loaded = Boolean(
    effectiveRoot && modulePath && hooksSchemaProtocolCache.has(effectiveRoot)
  );
  return {
    loaded,
    source: loaded ? "packages/protocol/hooks-schema.mjs" : "fallback",
    repoRoot: effectiveRoot,
    modulePath
  };
}

const HOOK_EVENTS_SET = new Set<HookLifecycleEventId>([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SessionShutdown"
]);
const HOOK_POLICIES_SET = new Set<HookFailurePolicyId>(["block", "warn", "ignore"]);
const HOOK_SCOPES_SET = new Set<HookRuleScope>(["project", "global"]);
const HOOK_LOG_STATUS_SET = new Set<HookExecutionStatus>([
  "ok",
  "blocked",
  "warn",
  "error",
  "timeout"
]);
const HOOK_ALLOWED_ROOT_KEYS = new Set(["version", "schemaVersion", "hooks"]);
const HOOK_ALLOWED_RULE_KEYS = new Set([
  "id",
  "name",
  "event",
  "enabled",
  "matcher",
  "command",
  "args",
  "timeoutMs",
  "onFailure",
  "description",
  "scope"
]);
const HOOK_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isValidHookMatcherLocal(rawMatcher: unknown): boolean {
  if (typeof rawMatcher !== "string") return false;
  if (/[\0\r\n]/.test(rawMatcher)) return false;
  const trimmed = rawMatcher.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed === "*") return true;
  const starIdx = trimmed.indexOf("*");
  if (starIdx === -1) return true;
  return starIdx === trimmed.length - 1 && starIdx > 0;
}

function clampHookTimeoutLocal(rawTimeoutMs: unknown): number {
  if (rawTimeoutMs === undefined || rawTimeoutMs === null) return 5000;
  const num = Number(rawTimeoutMs);
  if (!Number.isFinite(num)) return 5000;
  return Math.min(60_000, Math.max(500, Math.trunc(num)));
}

/**
 * 打包态脱离根仓时的 Hooks 配置本地安全兜底校验（与 `#protocol/hooks-schema` 保持同等规则）。
 */
function validateHooksConfigDocumentFallback(
  rawConfig: unknown,
  options: { throwOnError?: boolean; source?: string; defaultScope?: HookRuleScope } = {}
): { ok: boolean; errors: string[]; hooks: HookRuleRecord[] } {
  const errors: string[] = [];
  const sourceLabel = options.source ? ` (${options.source})` : "";

  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    const msg = `Hooks config root must be a JSON object${sourceLabel}`;
    if (options.throwOnError) throw new Error(msg);
    return { ok: false, errors: [msg], hooks: [] };
  }

  const root = rawConfig as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    if (!HOOK_ALLOWED_ROOT_KEYS.has(key)) {
      errors.push(`Hooks config contains unknown root key "${key}"${sourceLabel}`);
    }
  }
  if (root.version !== undefined && root.version !== 1) {
    errors.push(`Hooks config version must be 1${sourceLabel}`);
  }
  if (root.schemaVersion !== undefined && root.schemaVersion !== 1) {
    errors.push(`Hooks config schemaVersion must be 1${sourceLabel}`);
  }
  if (!Array.isArray(root.hooks)) {
    errors.push(`Hooks config missing valid hooks array${sourceLabel}`);
    if (options.throwOnError) throw new Error(errors.join("; "));
    return { ok: false, errors, hooks: [] };
  }
  if (root.hooks.length > 200) {
    errors.push(`Hooks config exceeds maximum 200 rules${sourceLabel}`);
  }

  const normalized: HookRuleRecord[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < root.hooks.length; i += 1) {
    const item = root.hooks[i];
    const prefix = `hooks[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${prefix} must be a JSON object`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!HOOK_ALLOWED_RULE_KEYS.has(key)) {
        errors.push(`${prefix} contains unsupported field "${key}"`);
      }
    }

    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id.includes("..") || !HOOK_SAFE_ID_RE.test(id)) {
      errors.push(`${prefix}.id must be a valid identifier (alphanumeric/._- without '..')`);
    } else if (seenIds.has(id)) {
      errors.push(`${prefix}.id "${id}" is duplicated`);
    } else {
      seenIds.add(id);
    }

    let name = id;
    if (rec.name !== undefined) {
      if (
        typeof rec.name !== "string" ||
        !rec.name.trim() ||
        /[\0\r\n]/.test(rec.name) ||
        rec.name.trim().length > 200
      ) {
        errors.push(`${prefix}.name must be a non-empty single-line string (<= 200 chars)`);
      } else {
        name = rec.name.trim();
      }
    }

    const event = typeof rec.event === "string" ? rec.event.trim() : "";
    if (!HOOK_EVENTS_SET.has(event as HookLifecycleEventId)) {
      errors.push(`${prefix}.event "${String(rec.event ?? "")}" is invalid`);
    }

    let enabled = true;
    if (rec.enabled !== undefined) {
      if (typeof rec.enabled !== "boolean") {
        errors.push(`${prefix}.enabled must be a boolean`);
      } else {
        enabled = rec.enabled;
      }
    }

    let matcher = "*";
    if (rec.matcher !== undefined) {
      if (!isValidHookMatcherLocal(rec.matcher)) {
        errors.push(`${prefix}.matcher is invalid (use exact name, '*', or prefix 'foo*')`);
      } else {
        matcher = (rec.matcher as string).trim();
      }
    }

    let command = "";
    if (typeof rec.command !== "string" || !rec.command.trim() || /[\0\r\n]/.test(rec.command)) {
      errors.push(`${prefix}.command cannot be empty or contain control characters`);
    } else {
      command = rec.command.trim();
    }

    let args: string[] = [];
    if (rec.args !== undefined) {
      if (
        !Array.isArray(rec.args) ||
        rec.args.some((a) => typeof a !== "string" || a.includes("\0"))
      ) {
        errors.push(`${prefix}.args must be a string array without NUL bytes`);
      } else {
        args = rec.args.map(String);
      }
    }

    let timeoutMs = 5000;
    if (rec.timeoutMs !== undefined) {
      if (typeof rec.timeoutMs !== "number" || !Number.isFinite(rec.timeoutMs)) {
        errors.push(`${prefix}.timeoutMs must be a finite number`);
      } else {
        timeoutMs = clampHookTimeoutLocal(rec.timeoutMs);
      }
    }

    let onFailure: HookFailurePolicyId = "warn";
    if (rec.onFailure !== undefined) {
      if (
        typeof rec.onFailure !== "string" ||
        !HOOK_POLICIES_SET.has(rec.onFailure as HookFailurePolicyId)
      ) {
        errors.push(`${prefix}.onFailure must be block, warn, or ignore`);
      } else {
        onFailure = rec.onFailure as HookFailurePolicyId;
      }
    }

    let description = "";
    if (rec.description !== undefined) {
      if (typeof rec.description !== "string" || rec.description.includes("\0")) {
        errors.push(`${prefix}.description must be a string without NUL bytes`);
      } else {
        description = rec.description.trim();
      }
    }

    let scope: HookRuleScope | undefined = options.defaultScope;
    if (rec.scope !== undefined) {
      if (typeof rec.scope !== "string" || !HOOK_SCOPES_SET.has(rec.scope as HookRuleScope)) {
        errors.push(`${prefix}.scope must be 'project' or 'global'`);
      } else {
        scope = rec.scope as HookRuleScope;
      }
    }

    if (errors.length === 0) {
      normalized.push({
        id,
        name: name || id,
        event: event as HookLifecycleEventId,
        enabled,
        matcher,
        command,
        args,
        timeoutMs,
        onFailure,
        ...(description ? { description } : {}),
        ...(scope ? { scope } : {})
      });
    }
  }

  if (errors.length > 0) {
    if (options.throwOnError) {
      throw new Error(`Invalid hooks config${sourceLabel}: ${errors.join("; ")}`);
    }
    return { ok: false, errors, hooks: [] };
  }

  return { ok: true, errors: [], hooks: normalized };
}

/**
 * 校验并规范化 Hooks 配置文档（优先命中 `packages/protocol/hooks-schema.mjs` 单一事实源，
 * 并在脱离根仓打包态无法加载时自动启用本地安全兜底；保持同步签名完全兼容）。
 */
export function validateHooksConfigDocument(
  rawConfig: unknown,
  options: { throwOnError?: boolean; source?: string; defaultScope?: HookRuleScope } = {}
): { ok: boolean; errors: string[]; hooks: HookRuleRecord[] } {
  const proto = tryLoadHooksSchemaProtocolSync();
  if (proto) {
    const res = proto.validateHooksConfig(rawConfig, {
      throwOnError: options.throwOnError,
      source: options.source,
      defaultScope: options.defaultScope,
      locale: "en"
    });
    return {
      ok: Boolean(res.ok),
      errors: Array.isArray(res.errors) ? res.errors : [],
      hooks: res.config?.hooks ?? []
    };
  }
  return validateHooksConfigDocumentFallback(rawConfig, options);
}

function readHooksFileSafe(
  filePath: string,
  defaultScope: HookRuleScope
): { hooks: HookRuleRecord[]; error?: string } {
  if (!fs.existsSync(filePath)) {
    return { hooks: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const checked = validateHooksConfigDocument(parsed, {
      source: filePath,
      defaultScope
    });
    if (!checked.ok) {
      return { hooks: [], error: checked.errors.join("; ") };
    }
    return { hooks: checked.hooks };
  } catch (err) {
    return {
      hooks: [],
      error: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function readRecentHooksLogSafe(logPath: string, limit: number = 200): HookExecutionLogRecord[] {
  if (!logPath || !fs.existsSync(logPath)) return [];
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size === 0) return [];
    const maxBytes = 2 * 1024 * 1024;
    let rawText = "";
    if (stat.size <= maxBytes) {
      rawText = fs.readFileSync(logPath, "utf8");
    } else {
      const fd = fs.openSync(logPath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        const raw = buf.toString("utf8");
        const firstNewline = raw.indexOf("\n");
        rawText = firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw;
      } finally {
        fs.closeSync(fd);
      }
    }

    const proto = tryLoadHooksSchemaProtocolSync();
    const lines = rawText.split(/\r?\n/);
    const entries: HookExecutionLogRecord[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as Record<string, unknown>;
        if (!rec || typeof rec !== "object") continue;
        if (proto && typeof proto.normalizeHookExecutionLogRecord === "function") {
          const normalized = proto.normalizeHookExecutionLogRecord(rec);
          if (normalized) {
            entries.push(normalized);
          }
          continue;
        }
        const event = typeof rec.event === "string" ? rec.event : "";
        const status = typeof rec.status === "string" ? rec.status : "";
        if (
          !HOOK_EVENTS_SET.has(event as HookLifecycleEventId) ||
          !HOOK_LOG_STATUS_SET.has(status as HookExecutionStatus) ||
          typeof rec.runId !== "string" ||
          typeof rec.ruleId !== "string"
        ) {
          continue;
        }
        entries.push({
          runId: rec.runId,
          timestamp: typeof rec.timestamp === "string" ? rec.timestamp : "",
          event: event as HookLifecycleEventId,
          ruleId: rec.ruleId,
          ruleName: typeof rec.ruleName === "string" ? rec.ruleName : rec.ruleId,
          matcher: typeof rec.matcher === "string" ? rec.matcher : "*",
          onFailure: HOOK_POLICIES_SET.has(rec.onFailure as HookFailurePolicyId)
            ? (rec.onFailure as HookFailurePolicyId)
            : "warn",
          ...(typeof rec.target === "string" ? { target: rec.target } : {}),
          ok: Boolean(rec.ok),
          status: status as HookExecutionStatus,
          exitCode: typeof rec.exitCode === "number" ? rec.exitCode : null,
          ...(rec.signal !== undefined ? { signal: rec.signal ? String(rec.signal) : null } : {}),
          timedOut: Boolean(rec.timedOut),
          blocked: Boolean(rec.blocked),
          durationMs:
            typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs)
              ? Math.max(0, Math.round(rec.durationMs))
              : 0,
          ...(typeof rec.stdout === "string" ? { stdout: rec.stdout } : {}),
          ...(typeof rec.stderr === "string" ? { stderr: rec.stderr } : {}),
          ...(typeof rec.stdoutTruncated === "boolean"
            ? { stdoutTruncated: rec.stdoutTruncated }
            : {}),
          ...(typeof rec.stderrTruncated === "boolean"
            ? { stderrTruncated: rec.stderrTruncated }
            : {}),
          ...(rec.error !== undefined ? { error: rec.error ? String(rec.error) : null } : {}),
          ...(rec.reason !== undefined ? { reason: rec.reason ? String(rec.reason) : null } : {})
        });
      } catch {
        // 忽略单条损坏的日志行
      }
    }
    return entries.slice(-limit);
  } catch {
    return [];
  }
}

export function readDesktopHooksConfig(
  cwd: string,
  options: {
    globalHooksFile?: string;
    projectHooksFile?: string;
    logFile?: string;
  } = {}
): HooksConfigData {
  const resolvedCwd = path.resolve(cwd);
  const globalConfigPath = path.resolve(options.globalHooksFile ?? defaultHooksConfigPath());
  const projectConfigPath = path.resolve(
    options.projectHooksFile ?? path.join(resolvedCwd, ".pi", "hooks.json")
  );
  const logPath = path.resolve(
    options.logFile ?? path.join(resolvedCwd, ".pi", "runtime", "hooks-log.jsonl")
  );

  const globalRes = readHooksFileSafe(globalConfigPath, "global");
  const projectRes =
    samePathForHooks(globalConfigPath, projectConfigPath)
      ? { hooks: [] }
      : readHooksFileSafe(projectConfigPath, "project");

  const errors = [globalRes.error, projectRes.error].filter(Boolean);
  const logs = readRecentHooksLogSafe(logPath);

  return {
    version: 1,
    globalConfigPath,
    projectConfigPath,
    logPath,
    hooks: globalRes.hooks,
    projectHooks: projectRes.hooks,
    logs,
    ...(errors.length > 0 ? { validationError: errors.join(" | ") } : {})
  };
}

function samePathForHooks(a: string, b: string): boolean {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

export function saveDesktopHooksConfig(
  cwd: string,
  hooks: HookRuleRecord[],
  options: {
    scope?: HookRuleScope;
    globalHooksFile?: string;
    projectHooksFile?: string;
    logFile?: string;
  } = {}
): HooksConfigData {
  const resolvedCwd = path.resolve(cwd);
  const scope: HookRuleScope = options.scope === "project" ? "project" : "global";
  const globalConfigPath = path.resolve(options.globalHooksFile ?? defaultHooksConfigPath());
  const projectConfigPath = path.resolve(
    options.projectHooksFile ?? path.join(resolvedCwd, ".pi", "hooks.json")
  );
  const targetPath = scope === "project" ? projectConfigPath : globalConfigPath;

  const checked = validateHooksConfigDocument(
    { version: 1, hooks },
    { throwOnError: true, source: targetPath, defaultScope: scope }
  );

  const persistedHooks = checked.hooks.map(({ scope: _scope, ...rest }) => rest);
  atomicWriteJsonFile(targetPath, {
    version: 1,
    hooks: persistedHooks
  });

  return readDesktopHooksConfig(resolvedCwd, {
    globalHooksFile: globalConfigPath,
    projectHooksFile: projectConfigPath,
    logFile: options.logFile
  });
}
