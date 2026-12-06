import React, { Suspense, useEffect, useMemo, useState } from "react";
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
import { translate } from "../lib/i18n";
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
  titleZh: string;
  titleEn: string;
  keywords: string;
}

const SETTINGS_SEARCH_INDEX: readonly SearchIndexEntry[] = [
  { id: "avatar", tab: "general", titleZh: "头像与显示名称", titleEn: "Avatar & Display Name", keywords: "profile name avatar 个人资料 头像 昵称" },
  { id: "work-role", tab: "general", titleZh: "工作角色", titleEn: "Work Role", keywords: "role work engineering 职业 角色" },
  { id: "global-instr", tab: "general", titleZh: "全局给 Equaxis 的指令", titleEn: "Instructions for Equaxis", keywords: "prompt system instructions 全局指令 偏好" },
  { id: "language", tab: "general", titleZh: "界面语言 (简体中文 / English)", titleEn: "Language", keywords: "locale chinese english 语言 中文 英文" },

  { id: "sys-version", tab: "system", titleZh: "版本更新、关闭行为、开机自启与托盘", titleEn: "Updates, Close Behavior, Startup & Tray", keywords: "version update check close tray quit startup awake 应用设置 版本 检查更新 关闭 托盘 自启 唤醒" },
  { id: "sys-proxy", tab: "system", titleZh: "网络代理设置 (系统 / 直连 / 自定义)", titleEn: "Network Proxy (System / Direct / Custom)", keywords: "proxy http https socks bypass network 代理 网络 直连 端口" },
  { id: "sys-storage", tab: "system", titleZh: "本机存储空间分析与日志缓存清理", titleEn: "Storage Management & Cache Cleanup", keywords: "storage disk clear logs cache 存储 磁盘 清理 缓存 日志" },
  { id: "sys-voice", tab: "system", titleZh: "语音听写与 STT 引擎 (Whisper / 浏览器语音)", titleEn: "Voice Dictation & STT (Whisper / Web Speech)", keywords: "voice stt whisper microphone dictation speech audio 语音 听写 麦克风 转写" },

  { id: "theme", tab: "appearance", titleZh: "主题模式 (暮墨 / 瓷青 / 宣纸 / 系统)", titleEn: "Theme (Twilight / Celadon / Atelier / System)", keywords: "dark light system obsidian twilight celadon atelier 主题 外观 暗色 浅色 暮墨" },
  { id: "accent", tab: "appearance", titleZh: "品牌强调色 (原色 / 钴蓝 / 翡翠 / 琥珀)", titleEn: "Accent Color", keywords: "accent color teal cobalt emerald amber 强调色 配色 外观" },
  { id: "fonts", tab: "appearance", titleZh: "界面字体 / 回复字体 / 字号 / 动效", titleEn: "Interface & Response Fonts / Text Size / Motion", keywords: "font serif sans mono size motion reduced 字体 大小 动画 外观" },

  { id: "quick-entry", tab: "shortcuts", titleZh: "Quick Entry 全局唤起快捷键", titleEn: "Quick Entry Global Shortcut", keywords: "shortcut hotkey quick entry 快捷键 全局" },
  { id: "sys-shortcuts", tab: "shortcuts", titleZh: "工作台快捷键自定义、完整速查与冲突检测", titleEn: "Custom Workbench Shortcuts, Cheatsheet & Conflicts", keywords: "shortcuts keybindings custom reset conflict cheatsheet voice ctrl+k ctrl+n ctrl+/ ctrl+shift+m shift+tab 快捷键 速查 自定义 冲突 重置 语音" },

  { id: "notify-attention", tab: "notifications", titleZh: "系统通知、提示音、失焦过滤与任务栏闪烁", titleEn: "Notifications, Sound Cues, Focus & Flash", keywords: "notifications alert flash chime sound subtle bell unfocused 通知 提醒 声音 提示音 失焦 闪烁" },
  { id: "notify-channels", tab: "notifications", titleZh: "事件订阅与远程渠道 (Webhook / ntfy / Telegram)", titleEn: "Notification Events & Remote Channels", keywords: "events approval error schedule webhook ntfy telegram 事件 审批 推送 测试" },

  { id: "model-providers", tab: "models", titleZh: "模型服务商 (API Key / Base URL / 自定义模型)", titleEn: "Model Providers, API Keys & Custom Models", keywords: "models provider api key base url openai anthropic deepseek ollama gateway 模型 配置 服务商 密钥 中转" },
  { id: "model-slots", tab: "models", titleZh: "模型槽位 (main / dream / advisor) 与备用模型", titleEn: "Model Slots & Fallback Model", keywords: "slots main dream advisor fallback 模型槽位 默认模型 备用" },

  { id: "browser-mode", tab: "browser", titleZh: "浏览器模式（托管 Chromium / 本机 CDP / 域名白名单）", titleEn: "Browser Runtime (Managed Chromium / Local CDP / Allowlist)", keywords: "browser cdp chrome edge playwright preview headless profile allowlist localhost 浏览器 网页 截图 调试" },

  { id: "privacy-endpoint", tab: "privacy", titleZh: "推理端点与本地数据边界", titleEn: "Inference Endpoint & Data Boundary", keywords: "privacy endpoint provider telemetry otlp 隐私 端点 遥测" },
  { id: "privacy-toggles", tab: "privacy", titleZh: "脱敏 / 本地遥测 / 启动检查更新", titleEn: "Redact Diagnostics / Local Telemetry / Update Check", keywords: "redact telemetry updates 脱敏 更新" },
  { id: "permissions", tab: "privacy", titleZh: "6 档权限模式与沙箱护栏", titleEn: "6-Tier Permission Guardrails", keywords: "permission plan acceptEdits auto dontAsk bypass sandbox 权限 沙箱" },

  { id: "usage-summary", tab: "usage", titleZh: "Chat / Cowork / Code 用量统计", titleEn: "Token Usage Breakdown", keywords: "usage tokens cost cache input output 7d 30d 90d 用量 费用 统计" },
  { id: "usage-chart", tab: "usage", titleZh: "每日 Token 趋势柱状图与明细表", titleEn: "Tokens per Day Chart & Table", keywords: "chart table daily tokens 图表 每日" },

  { id: "code-themes", tab: "code", titleZh: "Code Light / Dark 语法高亮主题与 Diff 预览", titleEn: "Code Appearance & Shiki Themes", keywords: "shiki theme github vitesse tokyo-night catppuccin diff 语法 主题 高亮" },
  { id: "code-font", tab: "code", titleZh: "代码字体与字号 (终端 & Diff)", titleEn: "Code Font & Size", keywords: "monospace font size terminal codeblock 代码字体 字号 终端" },
  { id: "transcript-layout", tab: "code", titleZh: "对话宽度与默认思考展开视图", titleEn: "Transcript Width & Default View", keywords: "narrow wide full thinking verbose 宽度 思考过程" },
  { id: "code-bypass", tab: "code", titleZh: "允许沙箱内 Bypass 权限模式", titleEn: "Allow Bypass Permissions Mode", keywords: "bypass sandbox permissions 跳过" },
  { id: "code-parallel", tab: "code", titleZh: "多智能体并行工作流与防休眠", titleEn: "Parallel Workflows & Keep Awake", keywords: "parallel battery awake 并行 电池 休眠" },
  { id: "code-sessions", tab: "code", titleZh: "自动归档 / Worktree 位置 / 输出风格", titleEn: "Archive / Worktree Location / Output Style", keywords: "archive worktree output style concise technical 归档 输出风格" },

  { id: "cowork-dir", tab: "cowork", titleZh: "Cowork 文件与产物目录", titleEn: "Cowork Files Directory", keywords: "artifacts directory folder 目录 产物" },
  { id: "cowork-trust", tab: "cowork", titleZh: "受信任的 Cowork 文件夹", titleEn: "Trusted Cowork Folders", keywords: "trusted folders whitelist 信任 文件夹" },
  { id: "cowork-instr", tab: "cowork", titleZh: "Cowork 全局协同指令", titleEn: "Global Cowork Instructions", keywords: "cowork instructions 协同指令" },

  { id: "export", tab: "import-export", titleZh: "导出设置与策略 JSON 备份", titleEn: "Export Settings Bundle", keywords: "export backup json 导出 备份" },
  { id: "import", tab: "import-export", titleZh: "导入恢复本地 JSON 配置", titleEn: "Import Settings Bundle", keywords: "import restore json 导入 恢复" },

  { id: "ssh-env", tab: "ssh", titleZh: "执行环境 (Local / Cloud / SSH) 与主机配置", titleEn: "Execution Environment & SSH Hosts", keywords: "ssh host local cloud remote 远程 主机" },

  { id: "dev-mcp", tab: "developer", titleZh: "Local MCP Servers 添加与 JSON 配置", titleEn: "Local MCP Servers & Edit Config", keywords: "mcp server stdio http json config 开发者" },
  { id: "dev-profile", tab: "developer", titleZh: "Runtime Profile (raw/minimal/standard/full) & Doctor", titleEn: "Runtime Profile & Equaxis Doctor", keywords: "profile standard full minimal doctor 诊断" },
  { id: "hooks-orchestrator", tab: "hooks", titleZh: "Hooks 生命周期编排与执行日志 (.equaxis/hooks.json)", titleEn: "Hooks Lifecycle Orchestrator & Execution Logs", keywords: "hooks lifecycle sessionstart userpromptsubmit pretooluse posttooluse sessionshutdown jsonl 生命周期 钩子 编排 日志 阻断" },

  { id: "skills-manage", tab: "skills", titleZh: "SKILL.md 技能创建、编辑、删除与斜杠命令", titleEn: "Manage SKILL.md & Slash Commands", keywords: "skill markdown slash command 技能 斜杠" },
  { id: "connectors-builtin", tab: "connectors", titleZh: "Built-in tools 与 Equaxis 连接器权限策略", titleEn: "Built-in Tools & Connector Policies", keywords: "connectors web search fetch shell allow ask block 连接器 工具策略" },
  { id: "plugins-ext", tab: "plugins", titleZh: "Equaxis Extensions / Plugins 合约启停", titleEn: "Equaxis Extensions & Fatal Protection", keywords: "plugins extensions contracts fatal 插件 扩展" },

  { id: "projects-list", tab: "projects", titleZh: "项目配置、指令、默认模型、权限与环境变量", titleEn: "Projects, Instructions, Default Model, Permissions & Env", keywords: "projects workspace folder equaxis.json settings.json instructions env worktree runtime 项目 工作区 指令 环境变量 权限" },
  { id: "unassigned-sessions", tab: "unassigned", titleZh: "未归属项目与全量会话治理 (迁移/导出/批量删除)", titleEn: "Unassigned & Global Sessions Governance", keywords: "unassigned orphan sessions delete reassign export batch 会话 未归属 删除 迁移 导出 批量" }
];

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

  const isZh = locale === "zh";
  const [searchQuery, setSearchQuery] = useState("");
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddPath, setQuickAddPath] = useState("");
  const [quickAddError, setQuickAddError] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);

  const activeTab: SettingsTabId = VALID_TAB_IDS.has(rawActiveTab as SettingsTabId)
    ? (rawActiveTab as SettingsTabId)
    : "general";

  useEffect(() => {
    if (!open) return;
    void refreshProjects();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest?.('[data-shortcut-recorder="true"]')) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  const navGroups: Array<{ groupZh: string; groupEn: string; items: NavItem[] }> = [
    {
      groupZh: "全局设置",
      groupEn: "Global",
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
      groupZh: "工作台与定制",
      groupEn: "Workbench & Customize",
      items: [
        { id: "code", labelKey: "settingsTabCode", icon: <NerdCodeWorkspaceIcon className="h-3.5 w-3.5" /> },
        { id: "cowork", labelKey: "settingsTabCowork", icon: <NerdCoworkMeshIcon className="h-3.5 w-3.5" /> },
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
  ];

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (item) =>
        item.titleZh.toLowerCase().includes(q) ||
        item.titleEn.toLowerCase().includes(q) ||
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

  const selectedProjectItem = useMemo(
    () =>
      registeredProjects.find((p) => p.path === settingsSelectedProject) ??
      registeredProjects[0] ??
      null,
    [registeredProjects, settingsSelectedProject]
  );

  const tabLabelById = useMemo(() => {
    const map = new Map<SettingsTabId, string>();
    for (const group of navGroups) {
      for (const item of group.items) {
        map.set(item.id, translate(locale, item.labelKey));
      }
    }
    map.set("projects", translate(locale, "settingsTabProjects"));
    map.set("unassigned", translate(locale, "settingsTabUnassigned"));
    return map;
  }, [locale]);

  const activeTabSubtitle = useMemo(() => {
    const map: Record<SettingsTabId, [string, string]> = {
      general: ["个人身份、偏好角色、全局默认指令与语言区域", "Profile identity, role, instructions & region"],
      system: ["应用更新策略、窗口关闭行为、代理网络与本地存储语音", "Updates, close behavior, proxy, storage & speech"],
      appearance: ["三套主题气质、人文阅读字体栈与实时排印字号", "Themes, humanist typography & live reading scale"],
      shortcuts: ["全局快捷入口、工作台热键编排与冲突检测", "Global quick entry, workbench keybindings & conflicts"],
      notifications: ["系统通知横幅、提示音配色与远程推送渠道", "Desktop alerts, audio cues & remote channels"],
      models: ["服务商 API 凭据、自定义模型槽位与故障备用降级", "Providers, API keys, model slots & fallbacks"],
      browser: ["托管 Chromium、本机 CDP 调试与域名访问护栏", "Managed Chromium, local CDP & domain policies"],
      code: ["语法高亮主题、代码字体连字、对话视窗与工作树策略", "Syntax themes, monospace font, layout & worktree rules"],
      cowork: ["多智能体协作目录、受信任文件夹与协同指令", "Shared artifacts directory, trusted folders & guides"],
      privacy: ["推理端点透明度、诊断脱敏与六档确定性权限护栏", "Inference boundary, redaction & permission guardrails"],
      usage: ["跨 Chat / Cowork / Code 模式的本地消耗统计与走势", "Token & cost analytics across workbench modes"],
      ssh: ["执行环境切换（本机 / 云端 / SSH 远程工作区）", "Execution environment & SSH host profiles"],
      developer: ["本地 MCP Servers 接入、运行时配置文件与诊断工具", "Local MCP servers, runtime profile & diagnostics"],
      hooks: ["项目生命周期 Hooks 编排规则与 JSONL 执行日志", "Lifecycle hooks orchestrator & audit logs"],
      skills: ["管理与创建 SKILL.md 工作流技能及斜杠命令", "Manage SKILL.md workflows & slash commands"],
      connectors: ["内置工具与第三方连接器的允许/询问/拦截策略", "Built-in tools & connector guardrail policies"],
      plugins: ["Equaxis Extensions 扩展合约启停与容错保护", "Equaxis extensions lifecycle & fault isolation"],
      "import-export": ["导出或恢复设置与策略 JSON 备份（含安全脱敏）", "Backup & restore settings and policy bundles"],
      projects: ["单个项目的专属指令、默认模型、权限与环境变量", "Per-project instructions, model, permissions & env"],
      unassigned: ["全量与未归属会话筛选、迁移归属与安全清理", "Session governance, reassignment & cleanup"]
    };
    const entry = map[activeTab] ?? map.general;
    return isZh ? entry[0] : entry[1];
  }, [activeTab, isZh]);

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
        return <CoworkTab />;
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
        role="dialog"
        aria-modal="true"
        aria-label={translate(locale, "settingsTitle")}
        className="eq-modal-enter flex h-[710px] max-h-[89vh] w-full max-w-[1000px] flex-col overflow-hidden rounded-2xl bg-[var(--bg-canvas)] ring-1 ring-[var(--border-strong)]/80"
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
          <aside className="flex w-58 shrink-0 flex-col border-r border-[var(--border-subtle)]/70 bg-[var(--bg-sidebar)]">
            {/* Search Box */}
            <div className="p-3 pb-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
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
                    aria-label="Clear search"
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
                <div key={group.groupEn} className="space-y-0.5">
                  <div className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)]">
                    {isZh ? group.groupZh : group.groupEn}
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
                    {isZh ? "项目列表" : "Projects"}
                  </span>
                  <button
                    type="button"
                    data-testid="settings-add-project-btn"
                    title={isZh ? "新建或添加项目" : "Create or add project"}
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
                          if (picked) {
                            setSettingsSelectedProject(picked.path);
                            setSettingsActiveTab("projects");
                            setQuickAddOpen(false);
                          }
                        } catch (err) {
                          setQuickAddError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setAddingProject(false);
                        }
                      }}
                      className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)] disabled:opacity-45"
                    >
                      <NerdFolderIcon className="h-3 w-3 text-[var(--accent-primary)]" />
                      <span>{isZh ? "浏览已有文件夹…" : "Browse existing folder…"}</span>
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
                          if (created) {
                            setSettingsSelectedProject(created.path);
                            setSettingsActiveTab("projects");
                          }
                          setQuickAddPath("");
                          setQuickAddOpen(false);
                        } catch (err) {
                          setQuickAddError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setAddingProject(false);
                        }
                      }}
                      className="space-y-1"
                    >
                      <div className="flex items-center gap-1">
                        <input
                          data-testid="settings-add-project-input"
                          value={quickAddPath}
                          onChange={(e) => setQuickAddPath(e.target.value)}
                          placeholder={
                            isZh ? "输入路径（不存在自动新建）" : "Path (created if missing)"
                          }
                          className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                        />
                        <button
                          type="submit"
                          disabled={addingProject || !quickAddPath.trim()}
                          className="h-7 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] disabled:opacity-45"
                        >
                          {isZh ? "确定" : "Add"}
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
                    <span className="truncate">{isZh ? "暂无已保存项目" : "No projects yet"}</span>
                  </button>
                ) : (
                  registeredProjects.map((proj) => {
                    const isSelected =
                      activeTab === "projects" && selectedProjectItem?.path === proj.path;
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
                              title={isZh ? "目录不存在" : "Directory missing"}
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
                  {isZh ? "未归属项目" : "Unassigned"}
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
                    <span className="truncate">{isZh ? "会话列表" : "Sessions list"}</span>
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
          <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)]">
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
                      {isZh
                        ? `匹配到的设置项 (${searchMatches.length}) · 回车快捷跳转首项`
                        : `Matching settings (${searchMatches.length}) · Press Enter to jump`}
                    </span>
                    <button
                      type="button"
                      onClick={() => setSearchQuery("")}
                      className="rounded px-1.5 py-0.5 text-[11px] text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
                    >
                      {isZh ? "退出检索" : "Clear filter"}
                    </button>
                  </div>
                  {searchMatches.length === 0 ? (
                    <div className="flex items-center justify-between py-1.5 text-[12px] text-[var(--text-muted)]">
                      <span>
                        {isZh ? "未找到匹配的设置项，请尝试更换关键字" : "No matching settings found."}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        className="rounded-md bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        {isZh ? "清空关键词" : "Reset"}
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
                              {isZh ? m.titleZh : m.titleEn}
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
                      {isZh ? "正在加载设置面板…" : "Loading settings panel…"}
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
