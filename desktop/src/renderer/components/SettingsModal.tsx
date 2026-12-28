import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { translate, useT } from "../lib/i18n";
import { normalizeProjectPathKey } from "../lib/layout-presets";
import { sanitizeUserFacingError } from "../lib/sanitize-notice";
import { useSpringIndicator } from "../lib/spring";
import { useFocusTrap } from "../lib/useFocusTrap";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { useDesktopStore } from "../store/useDesktopStore";
import { EquaxisMark } from "./EquaxisMark";
import { EqIcon } from "./EquaxisIcons";
import {
  SETTINGS_NAV_GROUPS,
  buildSettingsSearchEntries,
  countSearchMatchesByPrimaryTab,
  filterSettingsSearchEntries,
  getPrimarySettingsNavMeta,
  getSettingsSubSections,
  getSettingsSubtitleKey,
  resolveSettingsTabTarget,
  type PrimarySettingsNavMeta,
  type PrimarySettingsTabId,
  type ResolvedSettingsTabTarget,
  type SettingsSearchIndexEntry,
  type SettingsSubSectionId,
  type SettingsSubSectionItem,
  type SettingsTabId
} from "./settings/settings-nav-config";

export { resolveSettingsTabTarget };
export type {
  PrimarySettingsTabId,
  ResolvedSettingsTabTarget,
  SettingsSubSectionId,
  SettingsTabId
};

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
const MascotTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.MascotTab }))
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
const ImportExportTab = React.lazy(() =>
  import("./settings/PreferencesTabs").then((m) => ({ default: m.ImportExportTab }))
);
const VoiceTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.VoiceTab }))
);
const StorageTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.StorageTab }))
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
const RemoteControlTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.RemoteControlTab }))
);
const DeveloperTab = React.lazy(() =>
  import("./settings/SystemAndDevTabs").then((m) => ({ default: m.DeveloperTab }))
);

function renderSettingsNavIcon(item: PrimarySettingsNavMeta, active: boolean, className: string) {
  return <EqIcon name={item.eqIcon} size={18} active={active} className={className} />;
}

const navRow = "flex min-h-[34px] w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[14px] md:px-3 leading-5 text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-primary)]";
const navGroupTitle = "px-2 pb-1 md:px-3 text-[13px] font-medium leading-5 text-[var(--text-muted)]";

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchIndexEntry[] = [
  { id: "avatar", tab: "general", titleKey: "sx.settings.search.avatar", keywords: "profile name avatar 个人资料 头像 昵称" },
  { id: "work-role", tab: "general", titleKey: "sx.settings.search.workRole", keywords: "role work engineering 职业 角色" },
  { id: "global-instr", tab: "general", titleKey: "sx.settings.search.globalInstr", keywords: "prompt system instructions 全局指令 偏好" },
  { id: "language", tab: "general", titleKey: "sx.settings.search.language", keywords: "locale chinese english 语言 中文 英文" },
  { id: "mascot-display", tab: "mascot", titleKey: "mascot.enabled", keywords: "mascot companion outfit jade office animation size floating drag reset 看板娘 角色 换装 服装 青玉 通勤 大小 动画 悬浮 无边框 位置 拖动" },
  { id: "mascot-behavior", tab: "mascot", titleKey: "mascot.behavior", keywords: "mascot action pose expression follow automatic 动作 表情 会话 联动 固定 挥手 捧杯 休息" },
  { id: "mascot-chatter", tab: "mascot", titleKey: "mascot.chatter", keywords: "mascot chatter speech bubble tips reminders desktop pet 插嘴 气泡 桌宠 提醒 说话 任务 频率" },
  { id: "sys-version", tab: "system", titleKey: "sx.settings.search.sysVersion", keywords: "version update check close tray quit startup awake 应用设置 版本 检查更新 关闭 托盘 自启 唤醒" },
  { id: "sys-proxy", tab: "system", titleKey: "sx.settings.search.sysProxy", keywords: "proxy http https socks bypass network 代理 网络 直连 端口" },
  { id: "sys-storage", tab: "storage", titleKey: "sx.settings.search.sysStorage", keywords: "storage disk clear logs cache 存储 磁盘 清理 缓存 日志" },
  { id: "sys-voice", tab: "voice", titleKey: "sx.settings.search.sysVoice", keywords: "voice stt whisper microphone dictation speech audio 语音 听写 麦克风 转写" },
  { id: "sys-tts", tab: "voice", titleKey: "sx.settings.search.sysTts", keywords: "tts speech read aloud voice synthesis audio 朗读 语音合成 播报 自动朗读" },
  { id: "sys-network", tab: "system", titleKey: "sx.settings.search.sysNetwork", keywords: "offline airgap network profile mode cloud local 离线 断网 网络模式" },
  { id: "theme", tab: "appearance", titleKey: "sx.settings.search.theme", keywords: "dark light system obsidian twilight ink ru celadon atelier stone 深色主题 浅色主题 暗色模式 黑色 夜间模式 跟随系统 暮墨温玉 汝窑瓷青 宣纸墨石" },
  { id: "accent", tab: "appearance", titleKey: "sx.settings.search.accent", keywords: "accent color teal cobalt emerald amber 强调色 配色 外观" },
  { id: "interface-zoom", tab: "appearance", titleKey: "sx.settings.search.zoom", keywords: "zoom scale dpi ctrl+0 reset 缩放 界面大小 放大 缩小 重置 清晰度" },
  { id: "fonts", tab: "appearance", titleKey: "sx.settings.search.fonts", keywords: "font family serif sans mono system local installed size motion reduced 字体 本机字体 中文字体 系统字体 字号 大小 动画 外观" },
  { id: "quick-entry", tab: "shortcuts", titleKey: "sx.settings.search.quickEntry", keywords: "shortcut hotkey quick entry 快捷键 全局 唤起 输入 ctrl+alt+space" },
  { id: "sys-shortcuts", tab: "shortcuts", titleKey: "sx.settings.search.sysShortcuts", keywords: "shortcuts keybindings custom reset conflict cheatsheet voice ctrl+k ctrl+n ctrl+/ ctrl+shift+m shift+tab 快捷键 速查 自定义 冲突 重置 语音" },
  { id: "notify-attention", tab: "notifications", titleKey: "sx.settings.search.notifyAttention", keywords: "notifications alert flash chime sound subtle bell unfocused 通知 提醒 声音 提示音 失焦 闪烁" },
  { id: "notify-events", tab: "notifications", titleKey: "sx.notif.eventsTitle", keywords: "events approval error schedule 事件 审批 错误 定时" },
  { id: "notify-channels", tab: "notifications", titleKey: "sx.settings.search.notifyChannels", keywords: "webhook ntfy telegram 远程 通知 推送 渠道 测试" },
  { id: "model-providers", tab: "models", titleKey: "sx.settings.search.modelProviders", keywords: "models provider api key base url openai anthropic deepseek ollama magpie gateway 服务商配置 模型 配置 服务商 密钥 中转" },
  { id: "model-slots", tab: "models", titleKey: "sx.settings.search.modelSlots", keywords: "slots main dream advisor fallback worker planner critic challenge review routing preset 预设 路由 独立审查 反例 双盲 分工 本机端点 模型槽位 默认模型 备用" },
  { id: "browser-mode", tab: "browser", titleKey: "sx.settings.search.browserMode", keywords: "browser cdp chrome edge playwright preview headless profile allowlist localhost 浏览器 网页 截图 调试" },
  { id: "privacy-endpoint", tab: "privacy", titleKey: "sx.settings.search.privacyEndpoint", keywords: "privacy endpoint provider telemetry otlp 隐私 端点 遥测" },
  { id: "cross-project-memory", tab: "privacy", titleKey: "sx.cross.title", keywords: "memory sharing project authorization forget 跨项目 记忆 共享 授权 遗忘" },
  { id: "privacy-toggles", tab: "privacy", titleKey: "sx.settings.search.privacyToggles", keywords: "redact telemetry updates 脱敏 更新" },
  { id: "sandbox-write", tab: "privacy", titleKey: "prefs.privacy.writeConditions", keywords: "windows sandbox write permissions folder access 沙箱 写入 目录 权限 检查" },
  { id: "permissions", tab: "privacy", titleKey: "sx.settings.search.permissions", keywords: "permission plan acceptEdits auto dontAsk bypass sandbox 权限 沙箱" },
  { id: "usage-summary", tab: "usage", titleKey: "sx.settings.search.usageSummary", keywords: "usage tokens cost cache csv 导出 缓存 input output 7d 30d 90d 用量 费用 统计" },
  { id: "usage-chart", tab: "usage", titleKey: "sx.settings.search.usageChart", keywords: "chart table daily tokens 图表 每日" },
  { id: "code-themes", tab: "code", titleKey: "sx.settings.search.codeThemes", keywords: "shiki theme github vitesse tokyo-night catppuccin diff 语法 主题 高亮" },
  { id: "code-font", tab: "code", titleKey: "sx.settings.search.codeFont", keywords: "monospace font size terminal codeblock 代码字体 字号 终端" },
  { id: "transcript-layout", tab: "code", titleKey: "sx.settings.search.transcriptLayout", keywords: "narrow wide full thinking verbose 宽度 思考过程" },
  { id: "code-queue", tab: "code", titleKey: "queue.recoveryTitle", keywords: "queue pause restore reload recovery 排队 队列 暂停 恢复 刷新" },
  { id: "code-bypass", tab: "code", titleKey: "sx.settings.search.codeBypass", keywords: "bypass sandbox permissions 跳过" },
  { id: "code-parallel", tab: "code", titleKey: "sx.settings.search.codeParallel", keywords: "battery awake 电池 休眠 唤醒" },
  { id: "code-sessions", tab: "code", titleKey: "sx.settings.search.codeSessions", keywords: "archive output style concise technical 归档 输出风格" },
  { id: "export", tab: "import-export", titleKey: "sx.settings.search.export", keywords: "export backup json 导出 备份" },
  { id: "import", tab: "import-export", titleKey: "sx.settings.search.import", keywords: "import restore json 导入 恢复" },
  { id: "ssh-env", tab: "ssh", titleKey: "sx.settings.search.sshEnv", keywords: "ssh host local cloud remote 远程 主机" },
  { id: "pa-remote-control", tab: "remote-control", titleKey: "sx.settings.search.remoteControl", keywords: "pa remote control mobile qr token relay fleet uplink node 远程控制 手机 二维码 舰队 协同" },
  { id: "dev-mcp", tab: "developer", titleKey: "sx.settings.search.devMcp", keywords: "mcp server stdio http json config 开发者" },
  { id: "dev-profile", tab: "developer", titleKey: "sx.settings.search.devProfile", keywords: "profile full minimal raw doctor 诊断" },
  { id: "hooks-orchestrator", tab: "hooks", titleKey: "sx.settings.search.hooksOrchestrator", keywords: "hooks lifecycle sessionstart userpromptsubmit pretooluse posttooluse sessionshutdown jsonl 生命周期 钩子 编排 日志 阻断" },
  { id: "skills-manage", tab: "skills", titleKey: "sx.settings.search.skillsManage", keywords: "skill markdown slash command 技能 斜杠" },
  { id: "connectors-builtin", tab: "connectors", titleKey: "sx.settings.search.connectorsBuiltin", keywords: "connectors web search fetch shell allow ask block 连接器 工具策略" },
  { id: "plugins-ext", tab: "plugins", titleKey: "sx.settings.search.pluginsExt", keywords: "plugins extensions contracts fatal 插件 扩展" },
  { id: "projects-list", tab: "projects", titleKey: "sx.settings.search.projectsList", keywords: "projects workspace folder equaxis.json settings.json instructions env worktree runtime externalEditRoots multi-root 项目 工作区 指令 环境变量 权限 附加工作路径 外部目录 添加项目" },
  { id: "unassigned-sessions", tab: "unassigned", titleKey: "sx.settings.search.unassignedSessions", keywords: "history removed unassigned orphan sessions delete reassign export batch 会话历史 历史记录 已移除 未归属 删除 迁移 导出 批量" }
];

const settingsSearchEntries = buildSettingsSearchEntries(SETTINGS_SEARCH_INDEX, translate);

const SettingsSubtabSegmentedControl: React.FC<{
  value: SettingsSubSectionId;
  sections: readonly SettingsSubSectionItem[];
  onChange: (next: SettingsSubSectionId) => void;
  ariaLabel: string;
}> = ({ value, sections, onChange, ariaLabel }) => {
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const containerRef = useRef<HTMLDivElement>(null);
  const pillRef = useSpringIndicator<SettingsSubSectionId>({
    containerRef,
    activeKey: value,
    itemSelector: (val) => `[data-seg-val="${val}"]`,
    axis: "x",
    brandTheme,
    layoutDeps: [locale, sections.length]
  });

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={ariaLabel}
      data-testid="settings-subtab-bar"
      className="relative inline-flex max-w-full overflow-x-auto rounded-lg bg-[var(--bg-input)] p-[3px] ring-1 ring-inset ring-[var(--border-strong)]"
    >
      <div
        ref={pillRef}
        aria-hidden="true"
        className="eq-spring-pill pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md opacity-0 transition-opacity duration-150"
      />
      {sections.map((section) => {
        const active = value === section.id;
        return (
          <button
            key={section.id}
            type="button"
            data-testid={`settings-subtab-${section.id}`}
            data-seg-val={section.id}
            aria-pressed={active}
            onClick={() => onChange(section.id)}
            className={`relative z-10 inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[13px] font-medium transition-colors active:scale-[0.97] ${
              active
                ? "font-semibold text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t(section.labelKey)}
          </button>
        );
      })}
    </div>
  );
};

export const SettingsModal: React.FC = () => {
  const open = useDesktopStore((s) => s.settingsOpen);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);
  const hasWindowsProject = useDesktopStore((s) =>
    Boolean(s.cwd && s.bootstrap?.sandboxProfile?.backend.startsWith("windows-"))
  );
  const rawActiveTab = useDesktopStore((s) => s.settingsActiveTab);
  const setSettingsActiveTab = useDesktopStore((s) => s.setSettingsActiveTab);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const settingsSelectedProject = useDesktopStore((s) => s.settingsSelectedProject);
  const setSettingsSelectedProject = useDesktopStore((s) => s.setSettingsSelectedProject);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const addProject = useDesktopStore((s) => s.addProject);
  const settingsSaveError = useDesktopStore((s) => s.settingsSaveError);
  const clearSettingsSaveError = useDesktopStore((s) => s.clearSettingsSaveError);
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const dialogRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [resultIndex, setResultIndex] = useState(0);
  const [jumpTarget, setJumpTarget] = useState("");
  useEffect(() => {
    if (!open) return;
    const focusSearch = (event: KeyboardEvent) => {
      if (isImeComposingKeyEvent(event)) return;
      if ((event.target as HTMLElement | null)?.closest?.('[data-shortcut-recorder="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", focusSearch, true);
    return () => window.removeEventListener("keydown", focusSearch, true);
  }, [open]);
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

  const resolvedTarget = resolveSettingsTabTarget(rawActiveTab);
  const activeTab = resolvedTarget.primaryTab;
  const activeSubSection = resolvedTarget.subSection;
  const activeViewId = resolvedTarget.viewId;
  const activeNavMeta = getPrimarySettingsNavMeta(activeTab);
  const activeSubSections = getSettingsSubSections(activeTab);

  useEffect(() => {
    if (!open) {
      clearSettingsSaveError();
      return;
    }
    void refreshProjects();
  }, [open, refreshProjects, clearSettingsSaveError]);

  useFocusTrap(dialogRef, {
    active: open,
    onEscape: () => (searchQuery ? setSearchQuery("") : setOpen(false))
  });

  const searchMatches = useMemo(
    () => filterSettingsSearchEntries(settingsSearchEntries, searchQuery, { hasWindowsProject }),
    [searchQuery, hasWindowsProject]
  );

  const selectMatch = (item: SettingsSearchIndexEntry) => {
    setSettingsActiveTab(item.tab);
    setSearchQuery("");
    setResultIndex(0);
    setJumpTarget(item.id);
  };

  useEffect(() => {
    if (!jumpTarget || !open) return;
    const panel = rightPanelRef.current;
    if (!panel) return;
    const jump = () => {
      const target = panel.querySelector<HTMLElement>("#" + jumpTarget);
      if (!target || !target.getClientRects().length) return false;
      // Move focus out of the disappearing results. A subsequent Tab reaches
      // the matching control, even after the lazy panel finishes mounting.
      if (!target.hasAttribute("tabindex")) {
        // The dialog trap navigates only tabbable elements. Keep the anchor
        // in that list until focus moves to the next or previous control.
        target.tabIndex = 0;
        target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start", inline: "nearest" });
      setJumpTarget("");
      return true;
    };
    const frame = requestAnimationFrame(jump);
    const observer = new MutationObserver(() => {
      if (jump()) observer.disconnect();
    });
    observer.observe(panel, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => setJumpTarget(""), 1800);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.clearTimeout(timeout);
    };
  }, [jumpTarget, open, activeViewId]);

  const matchCountByTab = useMemo(
    () => countSearchMatchesByPrimaryTab(searchMatches),
    [searchMatches]
  );

  const selectedProjectKey = settingsSelectedProject
    ? normalizeProjectPathKey(settingsSelectedProject)
    : "";

  useEffect(() => {
    rightPanelRef.current?.scrollTo({ top: 0 });
  }, [activeViewId, selectedProjectKey, searchQuery]);
  useEffect(() => {
    if (open) {
      dialogRef.current?.querySelector('nav [aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeTab, selectedProjectKey, registeredProjects.length]);

  const selectedProjectItem = useMemo(
    () =>
      registeredProjects.find((p) => normalizeProjectPathKey(p.path) === selectedProjectKey) ??
      registeredProjects[0] ??
      null,
    [registeredProjects, selectedProjectKey]
  );

  const activeTabSubtitle = t(getSettingsSubtitleKey(resolvedTarget));

  if (!open) return null;

  const renderTabContent = () => {
    switch (activeViewId) {
      case "general":
        return <GeneralTab />;
      case "voice":
        return <VoiceTab />;
      case "storage":
        return <StorageTab />;
      case "system":
        return <SystemTab />;
      case "appearance":
        return <AppearanceTab />;
      case "mascot":
        return <MascotTab />;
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
      case "import-export":
        return <ImportExportTab />;
      case "ssh":
        return <SshRemoteTab />;
      case "remote-control":
        return <RemoteControlTab />;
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
      role="presentation"
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-2 sm:p-5 dark:bg-black/55"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        data-shortcuts-settings={activeTab === "shortcuts" ? "true" : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={translate(locale, "settingsTitle")}
        className="eq-modal-enter flex h-[min(920px,96vh)] max-h-full w-full max-w-[1180px] flex-col overflow-hidden rounded-2xl bg-[var(--bg-canvas)] ring-1 ring-[var(--border-strong)]/80"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        {/* Settings navigation and detail panel */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-[172px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] md:w-[208px] lg:w-[228px] xl:w-[248px]">
            <div className="flex h-16 shrink-0 items-center gap-2.5 px-5">
              <EquaxisMark className="h-6 w-6" />
              <h2 className="font-display-equaxis text-[18px] leading-6">{t("settingsTitle")}</h2>
            </div>
            {/* Search Box */}
            <div className="px-3 pb-2">
              <div className="relative">
                <EqIcon
                  name="search"
                  size={16}
                  className="pointer-events-none absolute top-2.5 left-2.5 h-4 w-4 text-[var(--text-muted)]"
                />
                <input
                  ref={searchRef}
                  aria-keyshortcuts="Control+F Meta+F"
                  title={t("sx.settings.jumpHint") + " · Ctrl+F"}
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setResultIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e)) return;
                    if (searchMatches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                      e.preventDefault();
                      const next =
                        (resultIndex + (e.key === "ArrowDown" ? 1 : -1) + searchMatches.length) %
                        searchMatches.length;
                      setResultIndex(next);
                      rightPanelRef.current
                        ?.querySelector('[data-result-index="' + next + '"]')
                        ?.scrollIntoView({ block: "nearest" });
                    }
                    if (e.key === "Enter" && searchMatches.length > 0) {
                      e.preventDefault();
                      selectMatch(searchMatches[resultIndex] ?? searchMatches[0]);
                    }
                  }}
                  placeholder={t("sx.settings.jumpHint")}
                  aria-label={translate(locale, "settingsSearchPlaceholder")}
                  className="h-9 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] pr-8 pl-9 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)] md:pr-14"
                />
                {!searchQuery && (
                  <kbd
                    aria-hidden="true"
                    className="pointer-events-none absolute top-2 right-2 hidden rounded border border-[var(--border-subtle)] px-1 text-[11px] leading-[18px] text-[var(--text-muted)] md:block"
                  >
                    Ctrl F
                  </kbd>
                )}
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label={t("sx.settings.clearSearch")}
                    className="absolute top-2 right-2 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <EqIcon name="x" size={16} className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>

            {/* Navigation Groups (4 groups, 16 primary items + bottom Projects) */}
            <nav
              aria-label={t("settingsTitle")}
              className="eq-settings-nav min-h-0 flex-1 space-y-4 scroll-py-2 overflow-y-auto overscroll-contain px-2.5 pt-2 pb-4"
            >
              {SETTINGS_NAV_GROUPS.map((group) => (
                <div key={group.groupKey}>
                  <div className={navGroupTitle}>{t(group.groupKey)}</div>
                  {group.items.map((item) => {
                    const active = activeTab === item.id;
                    const hits = matchCountByTab[item.id] ?? 0;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={active ? "page" : undefined}
                        data-testid={`settings-tab-${item.id}`}
                        onClick={() => {
                          setSearchQuery("");
                          setSettingsActiveTab(item.id);
                        }}
                        className={navRow}
                      >
                        <span className="flex min-w-0 items-center gap-2 md:gap-3">
                          {renderSettingsNavIcon(
                            item,
                            active,
                            active ? "shrink-0 text-[var(--accent-primary)]" : "shrink-0"
                          )}
                          <span className="min-w-0 break-words">{t(item.labelKey)}</span>
                        </span>
                        {hits > 0 && (
                          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-primary)] tabular-nums">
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
                <div className="flex items-center justify-between pr-1.5">
                  <span className={navGroupTitle}>{t("sx.settings.projectsHeading")}</span>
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
                    className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <EqIcon name="plus" size={16} />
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
                      <EqIcon name="files" size={16} active className="shrink-0" />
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
                          aria-label={t("sx.settings.quickAddPlaceholder")}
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
                        <div className="break-all text-[10.5px] text-[var(--status-danger)]">
                          {quickAddError}
                        </div>
                      )}
                    </form>
                  </div>
                )}

                {registeredProjects.length === 0 ? (
                  <button
                    type="button"
                    data-testid="settings-tab-projects"
                    aria-current={activeTab === "projects" ? "page" : undefined}
                    onClick={() => {
                      setSearchQuery("");
                      setSettingsActiveTab("projects");
                    }}
                    className={navRow}
                  >
                    <span className="flex min-w-0 items-center gap-2 md:gap-3">
                      <EqIcon name="files" size={18} className="shrink-0" />
                      <span className="truncate">{t("sx.settings.noProjectsYet")}</span>
                    </span>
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
                          setSearchQuery("");
                          setSettingsSelectedProject(proj.path);
                          setSettingsActiveTab("projects");
                        }}
                        aria-current={isSelected ? "page" : undefined}
                        className={navRow}
                      >
                        <span className="flex min-w-0 items-center gap-2 md:gap-3">
                          <EqIcon name="files" size={18} active={isSelected} className="shrink-0" />
                          <span className="truncate">{proj.name}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {proj.pinned && (
                            <EqIcon
                              name="pin"
                              size={10}
                              active
                              className="h-2.5 w-2.5 text-[var(--accent-primary)]"
                            />
                          )}
                          {!proj.exists && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-[var(--status-danger)]"
                              title={t("sx.settings.dirMissing")}
                            />
                          )}
                          {hits > 0 && isSelected && (
                            <span className="rounded-full bg-[var(--accent-soft)] px-1.5 font-mono text-[10px] font-semibold text-[var(--accent-primary)] tabular-nums">
                              {hits}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </nav>
          </aside>

          {/* Right Panel */}
          <div
            ref={rightPanelRef}
            className={`@container min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] ${
              activeSubSections.length > 1 ? "scroll-pt-36" : "scroll-pt-24"
            } [&_[id][tabindex]:focus]:outline-2 [&_section[id][tabindex]:focus]:outline-offset-4 [&_div[id][tabindex]:focus]:-outline-offset-2 [&_[id][tabindex]:focus]:outline-[var(--accent-primary)]`}
          >
            <div className="sticky top-0 z-20 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-4 @2xl:px-7">
              <div className="flex items-center gap-3">
                <div className="min-w-0">
                  <h1 className="truncate text-[20px] leading-7 font-semibold text-[var(--text-primary)]">
                    {activeTab === "projects" && selectedProjectItem
                      ? `${translate(locale, "settingsTabProjects")} · ${selectedProjectItem.name}`
                      : translate(locale, activeNavMeta.labelKey)}
                  </h1>
                  <p className="mt-1 truncate text-[13px] leading-5 text-[var(--text-secondary)]">
                    {activeTabSubtitle}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label={translate(locale, "settingsClose")}
                  className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <EqIcon name="x" size={20} className="h-5 w-5" />
                </button>
              </div>
              {activeSubSections.length > 1 && activeSubSection && (
                <div className="mt-3">
                  <SettingsSubtabSegmentedControl
                    value={activeSubSection}
                    sections={activeSubSections}
                    ariaLabel={t("sx.settings.subtabAriaLabel")}
                    onChange={(nextSub) => {
                      setSearchQuery("");
                      setSettingsActiveTab(nextSub);
                    }}
                  />
                </div>
              )}
            </div>

            <div className="p-5 @2xl:p-7">
              {settingsSaveError && (
                <div
                  role="alert"
                  data-testid="settings-save-error-banner"
                  className="mb-4 flex items-start justify-between gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[13px] text-[var(--status-danger)]"
                >
                  <span className="min-w-0 break-words">{settingsSaveError}</span>
                  <button
                    type="button"
                    onClick={clearSettingsSaveError}
                    aria-label={t("ccs.composer.dismissError")}
                    className="shrink-0 rounded p-0.5 text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15"
                  >
                    <EqIcon name="x" size={14} className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              {/* Search Results Quick Jump Banner */}
              {searchQuery.trim().length > 0 && (
                <div className="mb-5 rounded-xl bg-[var(--bg-surface)] p-3.5 ring-1 ring-[var(--accent-primary)]/35">
                  <div className="mb-2.5 flex items-center justify-between text-[13px] font-medium text-[var(--text-secondary)]">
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
                    <div className="grid grid-cols-1 gap-1.5 @[580px]:grid-cols-2">
                      {searchMatches.map((m, index) => (
                        <button
                          key={m.id}
                          type="button"
                          data-setting-target={m.id}
                          data-result-index={index}
                          data-highlighted={index === resultIndex}
                          onClick={() => selectMatch(m)}
                          className="flex scroll-mt-20 items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/70 px-3 py-2 text-left text-[13px] ring-1 ring-[var(--border-subtle)]/70 transition-colors hover:bg-[var(--bg-active)] hover:ring-[var(--accent-primary)]/50 data-[highlighted=true]:bg-[var(--accent-soft)] data-[highlighted=true]:ring-[var(--accent-primary)]"
                        >
                          {renderSettingsNavIcon(m.nav, false, "shrink-0 text-[var(--text-secondary)]")}
                          <div className="min-w-0 flex-1">
                            <div className="break-words font-medium text-[var(--text-primary)]">
                              {t(m.titleKey)}
                            </div>
                            <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                              {m.sub
                                ? `${t(m.nav.labelKey)} · ${t(m.sub.labelKey)}`
                                : t(m.nav.labelKey)}
                            </div>
                          </div>
                          <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div key={activeViewId} className="eq-view-enter">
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
