import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowRight,
  Bell,
  Gauge,
  Keyboard,
  MessageSquare,
  Monitor,
  Palette,
  Pin,
  Plus,
  Puzzle,
  Search,
  Server,
  Settings,
  X
} from "lucide-react";
import { COWORK_ENABLED } from "@shared/protocol";
import { translate, useT, type I18nKey } from "../lib/i18n";
import { normalizeProjectPathKey } from "../lib/layout-presets";
import { sanitizeUserFacingError } from "../lib/sanitize-notice";
import { useFocusTrap } from "../lib/useFocusTrap";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { useDesktopStore } from "../store/useDesktopStore";
import { EquaxisMark } from "./EquaxisMark";
import {
  NerdCodeWorkspaceIcon,
  NerdCoworkMeshIcon,
  NerdFolderIcon,
  NerdHooksBoltIcon,
  NerdMcpPlugIcon,
  NerdModelChipIcon,
  NerdPreviewGlobeIcon,
  NerdSandboxShieldIcon,
  NerdSkillBookIcon,
  NerdTerminalIcon
} from "./NerdIcons";
const BrowserTab = React.lazy(() =>
  import("./settings/BrowserTab").then((m) => ({ default: m.BrowserTab }))
);
const SkillsTab = React.lazy(() =>
  import("./settings/CustomizeTabs").then((m) => ({ default: m.SkillsTab }))
);
const ConnectorsTab = React.lazy(() =>
  import("./settings/CustomizeTabs").then((m) => ({ default: m.ConnectorsTab }))
);
const PluginsTab = React.lazy(() =>
  import("./settings/CustomizeTabs").then((m) => ({ default: m.PluginsTab }))
);
const HooksOrchestratorPanel = React.lazy(() =>
  import("./settings/HooksOrchestratorPanel").then((m) => ({
    default: m.HooksOrchestratorPanel
  }))
);
const ModelsTab = React.lazy(() =>
  import("./settings/ModelsTab").then((m) => ({ default: m.ModelsTab }))
);
const NotificationsTab = React.lazy(() =>
  import("./settings/NotificationsTab").then((m) => ({ default: m.NotificationsTab }))
);
const ProjectDetailTab = React.lazy(() =>
  import("./settings/ProjectsAndSessionsTabs").then((m) => ({
    default: m.ProjectDetailTab
  }))
);
const SessionsGovernanceTab = React.lazy(() =>
  import("./settings/ProjectsAndSessionsTabs").then((m) => ({
    default: m.SessionsGovernanceTab
  }))
);
const GeneralTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.GeneralTab }))
);
const AppearanceTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.AppearanceTab }))
);
const PrivacyTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.PrivacyTab }))
);
const UsageTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.UsageTab }))
);
const CodeTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.CodeTab }))
);
const CoworkTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.CoworkTab }))
);
const ImportExportTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.ImportExportTab }))
);
const SystemTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.SystemTab }))
);
const ShortcutsTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.ShortcutsTab }))
);
const SshRemoteTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.SshRemoteTab }))
);
const DeveloperTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.DeveloperTab }))
);

export type SettingsTabId =
  | "general"
  | "system"
  | "appearance"
  | "shortcuts"
  | "notifications"
  | "models"
  | "browser"
  | "privacy"
  | "usage"
  | "code"
  | "cowork"
  | "import-export"
  | "ssh"
  | "developer"
  | "hooks"
  | "skills"
  | "connectors"
  | "plugins"
  | "projects"
  | "unassigned";

interface NavItem {
  id: SettingsTabId;
  labelKey:
    | "settingsTabGeneral"
    | "settingsTabSystem"
    | "settingsTabAppearance"
    | "settingsTabShortcuts"
    | "settingsTabNotifications"
    | "settingsTabModels"
    | "settingsTabBrowser"
    | "settingsTabPrivacy"
    | "settingsTabUsage"
    | "settingsTabCode"
    | "settingsTabCowork"
    | "settingsTabImportExport"
    | "settingsTabSsh"
    | "settingsTabDeveloper"
    | "settingsTabHooks"
    | "settingsTabSkills"
    | "settingsTabConnectors"
    | "settingsTabPlugins"
    | "settingsTabProjects"
    | "settingsTabUnassigned";
  icon: React.ReactNode;
}

interface SearchIndexEntry {
  id: string;
  tab: SettingsTabId;
  titleKey: I18nKey;
  keywords: string;
}

const SETTINGS_SEARCH_INDEX: readonly SearchIndexEntry[] = [
  { id: "avatar", tab: "general", titleKey: "sx.settings.search.avatar", keywords: "profile name avatar 个人资料 头像 昵称" },
  { id: "work-role", tab: "general", titleKey: "sx.settings.search.workRole", keywords: "role work engineering 职业 角色" },
  { id: "global-instr", tab: "general", titleKey: "sx.settings.search.globalInstr", keywords: "prompt system instructions 全局指令 偏好" },
  { id: "language", tab: "general", titleKey: "sx.settings.search.language", keywords: "locale chinese english 语言 中文 英文" },
  { id: "sys-version", tab: "system", titleKey: "sx.settings.search.sysVersion", keywords: "version update check close tray quit startup awake 应用设置 版本 检查更新 关闭 托盘 自启 唤醒" },
  { id: "sys-proxy", tab: "system", titleKey: "sx.settings.search.sysProxy", keywords: "proxy http https socks bypass network 代理 网络 直连 端口" },
  { id: "sys-storage", tab: "system", titleKey: "sx.settings.search.sysStorage", keywords: "storage disk clear logs cache 存储 磁盘 清理 缓存 日志" },
  { id: "sys-voice", tab: "system", titleKey: "sx.settings.search.sysVoice", keywords: "voice stt whisper microphone dictation speech audio 语音 听写 麦克风 转写" },
  { id: "sys-tts", tab: "system", titleKey: "sx.settings.search.sysTts", keywords: "tts speech read aloud voice synthesis audio 朗读 语音合成 播报 自动朗读" },
  { id: "sys-network", tab: "system", titleKey: "sx.settings.search.sysNetwork", keywords: "offline airgap network profile mode cloud local 离线 断网 网络模式" },
  { id: "theme", tab: "appearance", titleKey: "sx.settings.search.theme", keywords: "dark light system obsidian twilight celadon atelier 主题 外观 暗色 浅色 暮墨" },
  { id: "accent", tab: "appearance", titleKey: "sx.settings.search.accent", keywords: "accent color teal cobalt emerald amber 强调色 配色 外观" },
  { id: "fonts", tab: "appearance", titleKey: "sx.settings.search.fonts", keywords: "font serif sans mono size motion reduced 字体 大小 动画 外观" },
  { id: "quick-entry", tab: "shortcuts", titleKey: "sx.settings.search.quickEntry", keywords: "shortcut hotkey quick entry 快捷键 全局" },
  { id: "sys-shortcuts", tab: "shortcuts", titleKey: "sx.settings.search.sysShortcuts", keywords: "shortcuts keybindings custom reset conflict cheatsheet voice ctrl+k ctrl+n ctrl+/ ctrl+shift+m shift+tab 快捷键 速查 自定义 冲突 重置 语音" },
  { id: "notify-attention", tab: "notifications", titleKey: "sx.settings.search.notifyAttention", keywords: "notifications alert flash chime sound subtle bell unfocused 通知 提醒 声音 提示音 失焦 闪烁" },
  { id: "notify-channels", tab: "notifications", titleKey: "sx.settings.search.notifyChannels", keywords: "events approval error schedule webhook ntfy telegram 事件 审批 推送 测试" },
  { id: "model-providers", tab: "models", titleKey: "sx.settings.search.modelProviders", keywords: "models provider api key base url openai anthropic deepseek ollama gateway 模型 配置 服务商 密钥 中转" },
  { id: "model-slots", tab: "models", titleKey: "sx.settings.search.modelSlots", keywords: "slots main dream advisor fallback 模型槽位 默认模型 备用" },
  { id: "browser-mode", tab: "browser", titleKey: "sx.settings.search.browserMode", keywords: "browser cdp chrome edge playwright preview headless profile allowlist localhost 浏览器 网页 截图 调试" },
  { id: "privacy-endpoint", tab: "privacy", titleKey: "sx.settings.search.privacyEndpoint", keywords: "privacy endpoint provider telemetry otlp 隐私 端点 遥测" },
  { id: "privacy-toggles", tab: "privacy", titleKey: "sx.settings.search.privacyToggles", keywords: "redact telemetry updates 脱敏 更新" },
  { id: "permissions", tab: "privacy", titleKey: "sx.settings.search.permissions", keywords: "permission plan acceptEdits auto dontAsk bypass sandbox 权限 沙箱" },
  { id: "usage-summary", tab: "usage", titleKey: "sx.settings.search.usageSummary", keywords: "usage tokens cost cache input output 7d 30d 90d 用量 费用 统计" },
  { id: "usage-chart", tab: "usage", titleKey: "sx.settings.search.usageChart", keywords: "chart table daily tokens 图表 每日" },
  { id: "code-themes", tab: "code", titleKey: "sx.settings.search.codeThemes", keywords: "shiki theme github vitesse tokyo-night catppuccin diff 语法 主题 高亮" },
  { id: "code-font", tab: "code", titleKey: "sx.settings.search.codeFont", keywords: "monospace font size terminal codeblock 代码字体 字号 终端" },
  { id: "transcript-layout", tab: "code", titleKey: "sx.settings.search.transcriptLayout", keywords: "narrow wide full thinking verbose 宽度 思考过程" },
  { id: "code-bypass", tab: "code", titleKey: "sx.settings.search.codeBypass", keywords: "bypass sandbox permissions 跳过" },
  { id: "code-parallel", tab: "code", titleKey: "sx.settings.search.codeParallel", keywords: "parallel battery awake 并行 电池 休眠" },
  { id: "code-sessions", tab: "code", titleKey: "sx.settings.search.codeSessions", keywords: "archive worktree output style concise technical 归档 输出风格" },
  ...(COWORK_ENABLED
    ? [
        { id: "cowork-dir", tab: "cowork" as const, titleKey: "sx.settings.search.coworkDir" as const, keywords: "artifacts directory folder 目录 产物" },
        { id: "cowork-trust", tab: "cowork" as const, titleKey: "sx.settings.search.coworkTrust" as const, keywords: "trusted folders whitelist 信任 文件夹" },
        { id: "cowork-instr", tab: "cowork" as const, titleKey: "sx.settings.search.coworkInstr" as const, keywords: "cowork instructions 协同指令" }
      ]
    : []),
  { id: "export", tab: "import-export", titleKey: "sx.settings.search.export", keywords: "export backup json 导出 备份" },
  { id: "import", tab: "import-export", titleKey: "sx.settings.search.import", keywords: "import restore json 导入 恢复" },
  { id: "ssh-env", tab: "ssh", titleKey: "sx.settings.search.sshEnv", keywords: "ssh host local cloud remote 远程 主机" },
  { id: "dev-mcp", tab: "developer", titleKey: "sx.settings.search.devMcp", keywords: "mcp server stdio http json config 开发者" },
  { id: "dev-profile", tab: "developer", titleKey: "sx.settings.search.devProfile", keywords: "profile full minimal raw doctor 诊断" },
  { id: "hooks-orchestrator", tab: "hooks", titleKey: "sx.settings.search.hooksOrchestrator", keywords: "hooks lifecycle sessionstart userpromptsubmit pretooluse posttooluse sessionshutdown jsonl 生命周期 钩子 编排 日志 阻断" },
  { id: "skills-manage", tab: "skills", titleKey: "sx.settings.search.skillsManage", keywords: "skill markdown slash command 技能 斜杠" },
  { id: "connectors-builtin", tab: "connectors", titleKey: "sx.settings.search.connectorsBuiltin", keywords: "connectors web search fetch shell allow ask block 连接器 工具策略" },
  { id: "plugins-ext", tab: "plugins", titleKey: "sx.settings.search.pluginsExt", keywords: "plugins extensions contracts fatal 插件 扩展" },
  { id: "projects-list", tab: "projects", titleKey: "sx.settings.search.projectsList", keywords: "projects workspace folder equaxis.json settings.json instructions env worktree runtime externalEditRoots multi-root 项目 工作区 指令 环境变量 权限 附加工作路径 外部目录 添加项目" },
  { id: "unassigned-sessions", tab: "unassigned", titleKey: "sx.settings.search.unassignedSessions", keywords: "unassigned orphan sessions delete reassign export batch 会话 未归属 删除 迁移 导出 批量" }
];

const TAB_SUBTITLE_KEYS: Record<SettingsTabId, I18nKey> = {
  general: "sx.settings.sub.general",
  system: "sx.settings.sub.system",
  appearance: "sx.settings.sub.appearance",
  shortcuts: "sx.settings.sub.shortcuts",
  notifications: "sx.settings.sub.notifications",
  models: "sx.settings.sub.models",
  browser: "sx.settings.sub.browser",
  code: "sx.settings.sub.code",
  cowork: "sx.settings.sub.cowork",
  privacy: "sx.settings.sub.privacy",
  usage: "sx.settings.sub.usage",
  ssh: "sx.settings.sub.ssh",
  developer: "sx.settings.sub.developer",
  hooks: "sx.settings.sub.hooks",
  skills: "sx.settings.sub.skills",
  connectors: "sx.settings.sub.connectors",
  plugins: "sx.settings.sub.plugins",
  "import-export": "sx.settings.sub.importExport",
  projects: "sx.settings.sub.projects",
  unassigned: "sx.settings.sub.unassigned"
};

const VALID_TAB_IDS = new Set<SettingsTabId>([
  "general",
  "system",
  "appearance",
  "shortcuts",
  "notifications",
  "models",
  "browser",
  "privacy",
  "usage",
  "code",
  "cowork",
  "import-export",
  "ssh",
  "developer",
  "hooks",
  "skills",
  "connectors",
  "plugins",
  "projects",
  "unassigned"
]);

export const SettingsModal: React.FC = () => {
  const open = useDesktopStore((s) => s.settingsOpen);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);
  const rawActiveTab = useDesktopStore((s) => s.settingsActiveTab);
  const setSettingsActiveTab = useDesktopStore((s) => s.setSettingsActiveTab);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const settingsSelectedProject = useDesktopStore((s) => s.settingsSelectedProject);
  const setSettingsSelectedProject = useDesktopStore((s) => s.setSettingsSelectedProject);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const addProject = useDesktopStore((s) => s.addProject);
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const dialogRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddPath, setQuickAddPath] = useState("");
  const [quickAddError, setQuickAddError] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeTab: SettingsTabId =
    VALID_TAB_IDS.has(rawActiveTab as SettingsTabId) && (COWORK_ENABLED || rawActiveTab !== "cowork")
      ? (rawActiveTab as SettingsTabId)
      : "general";

  useEffect(() => {
    if (!open) return;
    void refreshProjects();
  }, [open, refreshProjects]);

  useFocusTrap(dialogRef, {
    active: open,
    onEscape: () => setOpen(false)
  });

  const navGroups = useMemo<Array<{ groupKey: I18nKey; items: NavItem[] }>>(
    () => [
      {
        groupKey: "sx.settings.groupGlobal",
        items: [
          { id: "general", labelKey: "settingsTabGeneral", icon: <Settings className="h-3.5 w-3.5" /> },
          { id: "system", labelKey: "settingsTabSystem", icon: <Monitor className="h-3.5 w-3.5" /> },
          { id: "appearance", labelKey: "settingsTabAppearance", icon: <Palette className="h-3.5 w-3.5" /> },
          { id: "shortcuts", labelKey: "settingsTabShortcuts", icon: <Keyboard className="h-3.5 w-3.5" /> },
          { id: "notifications", labelKey: "settingsTabNotifications", icon: <Bell className="h-3.5 w-3.5" /> },
          { id: "models", labelKey: "settingsTabModels", icon: <NerdModelChipIcon className="h-3.5 w-3.5" /> },
          { id: "browser", labelKey: "settingsTabBrowser", icon: <NerdPreviewGlobeIcon className="h-3.5 w-3.5" /> }
        ]
      },
      {
        groupKey: "sx.settings.groupWorkbench",
        items: [
          { id: "code", labelKey: "settingsTabCode", icon: <NerdCodeWorkspaceIcon className="h-3.5 w-3.5" /> },
          ...(COWORK_ENABLED
            ? [{ id: "cowork" as const, labelKey: "settingsTabCowork" as const, icon: <NerdCoworkMeshIcon className="h-3.5 w-3.5" /> }]
            : []),
          { id: "privacy", labelKey: "settingsTabPrivacy", icon: <NerdSandboxShieldIcon className="h-3.5 w-3.5" /> },
          { id: "usage", labelKey: "settingsTabUsage", icon: <Gauge className="h-3.5 w-3.5" /> },
          { id: "ssh", labelKey: "settingsTabSsh", icon: <Server className="h-3.5 w-3.5" /> },
          { id: "developer", labelKey: "settingsTabDeveloper", icon: <NerdTerminalIcon className="h-3.5 w-3.5" /> },
          { id: "hooks", labelKey: "settingsTabHooks", icon: <NerdHooksBoltIcon className="h-3.5 w-3.5" /> },
          { id: "skills", labelKey: "settingsTabSkills", icon: <NerdSkillBookIcon className="h-3.5 w-3.5" /> },
          { id: "connectors", labelKey: "settingsTabConnectors", icon: <NerdMcpPlugIcon className="h-3.5 w-3.5" /> },
          { id: "plugins", labelKey: "settingsTabPlugins", icon: <Puzzle className="h-3.5 w-3.5" /> },
          { id: "import-export", labelKey: "settingsTabImportExport", icon: <ArrowDownToLine className="h-3.5 w-3.5" /> }
        ]
      }
    ],
    []
  );

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (item) =>
        translate("zh", item.titleKey).toLowerCase().includes(q) ||
        translate("en", item.titleKey).toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.tab.toLowerCase().includes(q)
    );
  }, [searchQuery]);

  const matchCountByTab = useMemo(() => {
    const counts: Partial<Record<SettingsTabId, number>> = {};
    for (const m of searchMatches) {
      counts[m.tab] = (counts[m.tab] ?? 0) + 1;
    }
    return counts;
  }, [searchMatches]);

  const selectedProjectKey = settingsSelectedProject
    ? normalizeProjectPathKey(settingsSelectedProject)
    : "";

  useEffect(() => {
    rightPanelRef.current?.scrollTo({ top: 0 });
  }, [activeTab, selectedProjectKey]);
  const selectedProjectItem = useMemo(
    () =>
      registeredProjects.find((p) => normalizeProjectPathKey(p.path) === selectedProjectKey) ??
      registeredProjects[0] ??
      null,
    [registeredProjects, selectedProjectKey]
  );

  const tabLabelById = useMemo(() => {
    const map = new Map<SettingsTabId, string>();
    for (const group of navGroups) {
      for (const item of group.items) {
        map.set(item.id, t(item.labelKey));
      }
    }
    map.set("projects", t("settingsTabProjects"));
    map.set("unassigned", t("settingsTabUnassigned"));
    return map;
  }, [navGroups, t]);

  const activeTabSubtitle = t(TAB_SUBTITLE_KEYS[activeTab] ?? "sx.settings.sub.general");

  if (!open) return null;

  const activeNavMeta =
    activeTab === "projects"
      ? {
          id: "projects" as SettingsTabId,
          labelKey: "settingsTabProjects" as const,
          icon: <NerdFolderIcon open className="h-3.5 w-3.5" />
        }
      : activeTab === "unassigned"
        ? {
            id: "unassigned" as SettingsTabId,
            labelKey: "settingsTabUnassigned" as const,
            icon: <MessageSquare className="h-3.5 w-3.5" />
          }
        : navGroups.flatMap((g) => g.items).find((item) => item.id === activeTab) ??
          navGroups[0].items[0];

  const renderTabContent = () => {
    switch (activeTab) {
      case "general":
        return <GeneralTab />;
      case "system":
        return <SystemTab />;
      case "appearance":
        return <AppearanceTab />;
      case "shortcuts":
        return <ShortcutsTab />;
      case "notifications":
        return <NotificationsTab />;
      case "models":
        return <ModelsTab />;
      case "browser":
        return <BrowserTab />;
      case "privacy":
        return <PrivacyTab />;
      case "usage":
        return <UsageTab />;
      case "code":
        return <CodeTab />;
      case "cowork":
        return COWORK_ENABLED ? <CoworkTab /> : <GeneralTab />;
      case "import-export":
        return <ImportExportTab />;
      case "ssh":
        return <SshRemoteTab />;
      case "developer":
        return <DeveloperTab />;
      case "hooks":
        return <HooksOrchestratorPanel connectRpc />;
      case "skills":
        return <SkillsTab />;
      case "connectors":
        return <ConnectorsTab />;
      case "plugins":
        return <PluginsTab />;
      case "projects":
        return <ProjectDetailTab />;
      case "unassigned":
        return <SessionsGovernanceTab />;
    }
  };

  return (
    <div
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/48 p-3 backdrop-blur-[3px] sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={translate(locale, "settingsTitle")}
        className="eq-modal-enter flex h-[740px] max-h-[90vh] w-full max-w-[1120px] flex-col overflow-hidden rounded-2xl bg-[var(--bg-canvas)] ring-1 ring-[var(--border-strong)]/80"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)]/70 bg-[var(--bg-chrome)] px-5 py-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--text-primary)]">
              <EquaxisMark className="h-4.5 w-4.5" />
            </span>
            <div>
              <h2 className="font-display-equaxis text-[15px] leading-tight font-semibold text-[var(--text-primary)]">
                {translate(locale, "settingsTitle")}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={translate(locale, "settingsClose")}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body: Left Search + 3-Group Nav, Right Panel */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-48 shrink-0 flex-col border-r border-[var(--border-subtle)]/70 bg-[var(--bg-sidebar)] md:w-56">
            {/* Search Box */}
            <div className="p-3 pb-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e)) return;
                    if (e.key === "Enter" && searchMatches.length > 0) {
                      e.preventDefault();
                      setSettingsActiveTab(searchMatches[0].tab);
                      setSearchQuery("");
                    }
                  }}
                  placeholder={translate(locale, "settingsSearchPlaceholder")}
                  aria-label={translate(locale, "settingsSearchPlaceholder")}
                  className="h-8 w-full rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-input)] pr-7 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label={t("sx.settings.clearSearch")}
                    className="absolute top-2 right-2 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            {/* Navigation Groups */}
            <nav className="flex-1 space-y-4 overflow-y-auto px-2.5 py-2">
              {navGroups.map((group) => (
                <div key={group.groupKey} className="space-y-0.5">
                  <div className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)]">
                    {t(group.groupKey)}
                  </div>
                  {group.items.map((item) => {
                    const active = activeTab === item.id;
                    const hits = matchCountByTab[item.id] ?? 0;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={`settings-tab-${item.id}`}
                        onClick={() => {
                          setSettingsActiveTab(item.id);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] transition-all active:scale-[0.985] ${
                          active
                            ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={
                              active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                            }
                          >
                            {item.icon}
                          </span>
                          <span className="truncate">{translate(locale, item.labelKey)}</span>
                        </span>
                        {hits > 0 && (
                          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-primary)]">
                            {hits}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}

              {/* Project List Section */}
              <div className="space-y-0.5 pt-1">
                <div className="flex items-center justify-between px-2.5 pb-1">
                  <span className="text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)]">
                    {t("sx.settings.projectsHeading")}
                  </span>
                  <button
                    type="button"
                    data-testid="settings-add-project-btn"
                    title={translate(locale, "a11y.addProject")}
                    aria-label={translate(locale, "a11y.addProject")}
                    disabled={addingProject}
                    onClick={() => {
                      setQuickAddError(null);
                      setQuickAddOpen((v) => !v);
                    }}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>

                {quickAddOpen && (
                  <div className="space-y-1.5 px-1.5 pb-2">
                    <button
                      type="button"
                      disabled={addingProject}
                      onClick={async () => {
                        setQuickAddError(null);
                        setAddingProject(true);
                        try {
                          const picked = await addProject();
                          if (!mountedRef.current) return;
                          if (picked) {
                            setSettingsSelectedProject(picked.path);
                            setSettingsActiveTab("projects");
                            setQuickAddOpen(false);
                          }
                        } catch (err) {
                          if (!mountedRef.current) return;
                          setQuickAddError(sanitizeUserFacingError(err));
                        } finally {
                          if (mountedRef.current) setAddingProject(false);
                        }
                      }}
                      className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)] disabled:opacity-45"
                    >
                      <NerdFolderIcon className="h-3 w-3 text-[var(--accent-primary)]" />
                      <span>{t("sx.settings.browseExistingFolder")}</span>
                    </button>

                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const val = quickAddPath.trim();
                        if (!val) return;
                        setQuickAddError(null);
                        setAddingProject(true);
                        try {
                          const created = await addProject(val, undefined, {
                            createIfMissing: true
                          });
                          if (!mountedRef.current) return;
                          if (created) {
                            setSettingsSelectedProject(created.path);
                            setSettingsActiveTab("projects");
                          }
                          setQuickAddPath("");
                          setQuickAddOpen(false);
                        } catch (err) {
                          if (!mountedRef.current) return;
                          setQuickAddError(sanitizeUserFacingError(err));
                        } finally {
                          if (mountedRef.current) setAddingProject(false);
                        }
                      }}
                      className="space-y-1"
                    >
                      <div className="flex items-center gap-1">
                        <input
                          data-testid="settings-add-project-input"
                          value={quickAddPath}
                          onChange={(e) => setQuickAddPath(e.target.value)}
                          placeholder={t("sx.settings.quickAddPlaceholder")}
                          className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                        />
                        <button
                          type="submit"
                          disabled={addingProject || !quickAddPath.trim()}
                          className="h-7 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] disabled:opacity-45"
                        >
                          {t("sx.settings.quickAddConfirm")}
                        </button>
                      </div>
                      {quickAddError && (
                        <div className="break-all text-[10.5px] text-red-500">{quickAddError}</div>
                      )}
                    </form>
                  </div>
                )}

                {registeredProjects.length === 0 ? (
                  <button
                    type="button"
                    data-testid="settings-tab-projects"
                    onClick={() => setSettingsActiveTab("projects")}
                    className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] ${
                      activeTab === "projects"
                        ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <NerdFolderIcon className="h-3.5 w-3.5" useSemanticColor={false} />
                    <span className="truncate">{t("sx.settings.noProjectsYet")}</span>
                  </button>
                ) : (
                  registeredProjects.map((proj) => {
                    const isSelected =
                      activeTab === "projects" &&
                      Boolean(
                        selectedProjectItem &&
                          normalizeProjectPathKey(selectedProjectItem.path) ===
                            normalizeProjectPathKey(proj.path)
                      );
                    const hits = matchCountByTab.projects ?? 0;
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        data-testid={`settings-project-${proj.id}`}
                        title={proj.path}
                        onClick={() => {
                          setSettingsSelectedProject(proj.path);
                          setSettingsActiveTab("projects");
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] transition-all active:scale-[0.985] ${
                          isSelected
                            ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <NerdFolderIcon
                            open={isSelected}
                            useSemanticColor={false}
                            className={`h-3.5 w-3.5 ${
                              isSelected ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                            }`}
                          />
                          <span className="truncate">{proj.name}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {proj.pinned && <Pin className="h-2.5 w-2.5 text-[var(--accent-primary)]" />}
                          {!proj.exists && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-red-500"
                              title={t("sx.settings.dirMissing")}
                            />
                          )}
                          {hits > 0 && isSelected && (
                            <span className="rounded-full bg-[var(--accent-soft)] px-1.5 font-mono text-[10px] font-semibold text-[var(--accent-primary)]">
                              {hits}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              {/* Unassigned / Global Sessions Section */}
              <div className="space-y-0.5 pt-1">
                <div className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)]">
                  {t("sx.settings.unassignedHeading")}
                </div>
                <button
                  type="button"
                  data-testid="settings-tab-unassigned"
                  onClick={() => setSettingsActiveTab("unassigned")}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] transition-all active:scale-[0.985] ${
                    activeTab === "unassigned"
                      ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={
                        activeTab === "unassigned"
                          ? "text-[var(--accent-primary)]"
                          : "text-[var(--text-muted)]"
                      }
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                    </span>
                    <span className="truncate">{t("sx.settings.sessionsList")}</span>
                  </span>
                  {(matchCountByTab.unassigned ?? 0) > 0 && (
                    <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-primary)]">
                      {matchCountByTab.unassigned}
                    </span>
                  )}
                </button>
              </div>
            </nav>
          </aside>

          {/* Right Panel */}
          <div ref={rightPanelRef} className="@container min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)]">
            {/* 吸顶毛玻璃页眉：滚动长设置页时始终保持上下文清晰 */}
            <div className="sticky top-0 z-20 border-b border-[var(--border-subtle)]/65 bg-[var(--bg-canvas)]/90 px-6 pt-4.5 pb-3.5 backdrop-blur-md">
              <div className="flex items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                  {activeNavMeta.icon}
                </span>
                <div className="min-w-0">
                  <h1 className="font-display-equaxis truncate text-[17px] leading-snug font-semibold text-[var(--text-primary)]">
                    {activeTab === "projects" && selectedProjectItem
                      ? `${translate(locale, "settingsTabProjects")} · ${selectedProjectItem.name}`
                      : translate(locale, activeNavMeta.labelKey)}
                  </h1>
                  <p className="truncate text-[11.5px] text-[var(--text-muted)]">
                    {activeTabSubtitle}
                  </p>
                </div>
              </div>
            </div>

            <div className="px-6 py-5">
              {/* Search Results Quick Jump Banner */}
              {searchQuery.trim().length > 0 && (
                <div className="mb-5 rounded-xl bg-[var(--bg-surface)]/88 p-3.5 ring-1 ring-[var(--accent-primary)]/35">
                  <div className="mb-2.5 flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
                    <span>
                      {t("sx.settings.searchMatchSummary", { count: searchMatches.length })}
                    </span>
                    <button
                      type="button"
                      onClick={() => setSearchQuery("")}
                      className="rounded px-1.5 py-0.5 text-[11px] text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
                    >
                      {t("sx.settings.exitFilter")}
                    </button>
                  </div>
                  {searchMatches.length === 0 ? (
                    <div className="flex items-center justify-between py-1.5 text-[12px] text-[var(--text-muted)]">
                      <span>{t("sx.settings.noSearchMatches")}</span>
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        className="rounded-md bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        {t("sx.settings.resetKeywords")}
                      </button>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {searchMatches.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setSettingsActiveTab(m.tab);
                            setSearchQuery("");
                          }}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/70 px-3 py-2 text-left text-[12px] ring-1 ring-[var(--border-subtle)]/70 transition-colors hover:bg-[var(--bg-active)] hover:ring-[var(--accent-primary)]/50"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium text-[var(--text-primary)]">
                              {t(m.titleKey)}
                            </div>
                            <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                              {tabLabelById.get(m.tab) ?? m.tab}
                            </div>
                          </div>
                          <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div key={activeTab} className="eq-view-enter">
                <Suspense
                  fallback={
                    <div
                      data-testid="settings-tab-loading"
                      className="flex min-h-[240px] items-center justify-center text-[12px] text-[var(--text-muted)]"
                    >
                      {translate(locale, "a11y.loadingSettings")}
                    </div>
                  }
                >
                  {renderTabContent()}
                </Suspense>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
