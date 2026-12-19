import type { I18nKey } from "../../lib/i18n";
import type { EquaxisIconName } from "../EquaxisIcons";

/**
 * 全部对外兼容的设置 Tab ID（包含已收敛为子分段的历史 Tab ID 与已停用旧 ID 兜底）。
 * 外部调用 `openSettingsAt(...)` 或 `setSettingsActiveTab(...)` 可继续传入任意历史 ID。
 */
export type SettingsTabId =
  | "general"
  | "system"
  | "voice"
  | "storage"
  | "appearance"
  | "mascot"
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
  | "remote-control"
  | "developer"
  | "hooks"
  | "skills"
  | "connectors"
  | "plugins"
  | "projects"
  | "unassigned";

/** 瘦身收敛后的左侧一级导航主 Tab ID（4 组 16 项 + 底部 projects） */
export type PrimarySettingsTabId =
  | "general"
  | "appearance"
  | "notifications"
  | "voice"
  | "shortcuts"
  | "models"
  | "usage"
  | "browser"
  | "skills"
  | "connectors"
  | "plugins"
  | "privacy"
  | "storage"
  | "code"
  | "remote-control"
  | "system"
  | "projects";

/** 合并主 Tab 下的子分段 ID（与原始懒加载子 Tab 一一对应） */
export type SettingsSubSectionId =
  | "appearance"
  | "mascot"
  | "storage"
  | "unassigned"
  | "import-export"
  | "remote-control"
  | "ssh"
  | "system"
  | "developer"
  | "hooks";

/** 实际渲染的叶子设置视图 ID（排除已停用的 cowork 死路由） */
export type SettingsRenderViewId = Exclude<SettingsTabId, "cowork">;

export interface SettingsSubSectionItem {
  id: SettingsSubSectionId;
  labelKey: I18nKey;
  subtitleKey: I18nKey;
}

export interface SettingsNavItem {
  id: Exclude<PrimarySettingsTabId, "projects">;
  labelKey: Extract<I18nKey, `settingsTab${string}`>;
  subtitleKey: I18nKey;
  eqIcon: EquaxisIconName;
  subSections?: readonly SettingsSubSectionItem[];
}

export interface SettingsNavGroup {
  groupKey: I18nKey;
  items: readonly SettingsNavItem[];
}

export interface ResolvedSettingsTabTarget {
  primaryTab: PrimarySettingsTabId;
  subSection?: SettingsSubSectionId;
  viewId: SettingsRenderViewId;
}

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    groupKey: "sx.settings.groupPersonal",
    items: [
      {
        id: "general",
        labelKey: "settingsTabGeneral",
        subtitleKey: "sx.settings.sub.general",
        eqIcon: "settings"
      },
      {
        id: "appearance",
        labelKey: "settingsTabAppearance",
        subtitleKey: "sx.settings.sub.appearance",
        eqIcon: "sun",
        subSections: [
          {
            id: "appearance",
            labelKey: "sx.settings.subtab.appearanceTheme",
            subtitleKey: "sx.settings.sub.appearance"
          },
          {
            id: "mascot",
            labelKey: "sx.settings.subtab.appearanceMascot",
            subtitleKey: "mascot.subtitle"
          }
        ]
      },
      {
        id: "notifications",
        labelKey: "settingsTabNotifications",
        subtitleKey: "sx.settings.sub.notifications",
        eqIcon: "bell"
      },
      {
        id: "voice",
        labelKey: "settingsTabVoice",
        subtitleKey: "sx.settings.sub.voice",
        eqIcon: "mic"
      },
      {
        id: "shortcuts",
        labelKey: "settingsTabShortcuts",
        subtitleKey: "sx.settings.sub.shortcuts",
        eqIcon: "keyboard"
      }
    ]
  },
  {
    groupKey: "sx.settings.groupConnect",
    items: [
      {
        id: "models",
        labelKey: "settingsTabModels",
        subtitleKey: "sx.settings.sub.models",
        eqIcon: "cpu"
      },
      {
        id: "usage",
        labelKey: "settingsTabUsage",
        subtitleKey: "sx.settings.sub.usage",
        eqIcon: "gauge"
      }
    ]
  },
  {
    groupKey: "sx.settings.groupTools",
    items: [
      {
        id: "browser",
        labelKey: "settingsTabBrowser",
        subtitleKey: "sx.settings.sub.browser",
        eqIcon: "globe"
      },
      {
        id: "skills",
        labelKey: "settingsTabSkills",
        subtitleKey: "sx.settings.sub.skills",
        eqIcon: "book-open"
      },
      {
        id: "connectors",
        labelKey: "settingsTabConnectors",
        subtitleKey: "sx.settings.sub.connectors",
        eqIcon: "plug"
      },
      {
        id: "plugins",
        labelKey: "settingsTabPlugins",
        subtitleKey: "sx.settings.sub.plugins",
        eqIcon: "puzzle"
      }
    ]
  },
  {
    groupKey: "sx.settings.groupDataSystem",
    items: [
      {
        id: "privacy",
        labelKey: "settingsTabPrivacy",
        subtitleKey: "sx.settings.sub.privacy",
        eqIcon: "sandbox"
      },
      {
        id: "storage",
        labelKey: "settingsTabStorage",
        subtitleKey: "sx.settings.sub.storage",
        eqIcon: "hard-drive",
        subSections: [
          {
            id: "storage",
            labelKey: "sx.settings.subtab.storageUsage",
            subtitleKey: "sx.settings.sub.storage"
          },
          {
            id: "unassigned",
            labelKey: "sx.settings.subtab.storageHistory",
            subtitleKey: "sx.settings.sub.unassigned"
          },
          {
            id: "import-export",
            labelKey: "sx.settings.subtab.storageImportExport",
            subtitleKey: "sx.settings.sub.importExport"
          }
        ]
      },
      {
        id: "code",
        labelKey: "settingsTabCode",
        subtitleKey: "sx.settings.sub.code",
        eqIcon: "code"
      },
      {
        id: "remote-control",
        labelKey: "settingsTabRemoteControl",
        subtitleKey: "sx.settings.sub.remoteControl",
        eqIcon: "smartphone",
        subSections: [
          {
            id: "remote-control",
            labelKey: "sx.settings.subtab.remotePa",
            subtitleKey: "sx.settings.sub.remoteControl"
          },
          {
            id: "ssh",
            labelKey: "sx.settings.subtab.remoteSsh",
            subtitleKey: "sx.settings.sub.ssh"
          }
        ]
      },
      {
        id: "system",
        labelKey: "settingsTabSystem",
        subtitleKey: "sx.settings.sub.system",
        eqIcon: "monitor",
        subSections: [
          {
            id: "system",
            labelKey: "sx.settings.subtab.systemApp",
            subtitleKey: "sx.settings.sub.system"
          },
          {
            id: "developer",
            labelKey: "sx.settings.subtab.systemDeveloper",
            subtitleKey: "sx.settings.sub.developer"
          },
          {
            id: "hooks",
            labelKey: "sx.settings.subtab.systemHooks",
            subtitleKey: "sx.settings.sub.hooks"
          }
        ]
      }
    ]
  }
];

export const PROJECTS_NAV_ITEM: {
  id: "projects";
  labelKey: "settingsTabProjects";
  subtitleKey: "sx.settings.sub.projects";
  eqIcon: EquaxisIconName;
} = {
  id: "projects",
  labelKey: "settingsTabProjects",
  subtitleKey: "sx.settings.sub.projects",
  eqIcon: "files"
};

export type PrimarySettingsNavMeta = SettingsNavItem | typeof PROJECTS_NAV_ITEM;

const PRIMARY_NAV_BY_ID = new Map<PrimarySettingsTabId, PrimarySettingsNavMeta>();
const ROUTE_TABLE = new Map<string, ResolvedSettingsTabTarget>();
const SUB_SECTION_BY_ID = new Map<SettingsSubSectionId, SettingsSubSectionItem>();

for (const group of SETTINGS_NAV_GROUPS) {
  for (const item of group.items) {
    PRIMARY_NAV_BY_ID.set(item.id, item);
    if (item.subSections && item.subSections.length > 0) {
      const defaultSub = item.subSections[0];
      ROUTE_TABLE.set(item.id, {
        primaryTab: item.id,
        subSection: defaultSub.id,
        viewId: defaultSub.id
      });
      for (const sub of item.subSections) {
        SUB_SECTION_BY_ID.set(sub.id, sub);
        ROUTE_TABLE.set(sub.id, {
          primaryTab: item.id,
          subSection: sub.id,
          viewId: sub.id
        });
      }
    } else {
      ROUTE_TABLE.set(item.id, {
        primaryTab: item.id,
        viewId: item.id
      });
    }
  }
}

PRIMARY_NAV_BY_ID.set("projects", PROJECTS_NAV_ITEM);
ROUTE_TABLE.set("projects", {
  primaryTab: "projects",
  viewId: "projects"
});
// 已停用的 Cowork 历史路由安全回退到通用设置
ROUTE_TABLE.set("cowork", {
  primaryTab: "general",
  viewId: "general"
});

const DEFAULT_RESOLVED_TARGET: ResolvedSettingsTabTarget = {
  primaryTab: "general",
  viewId: "general"
};

/**
 * 将任意历史或当前设置 Tab ID 解析为收敛后的主 Tab 与可选子分段。
 * 保证 100% 向后兼容：外部调用 `openSettingsAt("import-export" | "unassigned" | "mascot" | "ssh" | "developer" | "hooks" | "cowork")`
 * 及未知/空字符串均稳定落位到合法视图，绝不抛错或白屏。
 */
export function resolveSettingsTabTarget(
  tabId: SettingsTabId | string | null | undefined
): ResolvedSettingsTabTarget {
  if (typeof tabId !== "string") return DEFAULT_RESOLVED_TARGET;
  const key = tabId.trim();
  if (!key) return DEFAULT_RESOLVED_TARGET;
  return ROUTE_TABLE.get(key) ?? DEFAULT_RESOLVED_TARGET;
}

export function getPrimarySettingsNavMeta(primaryTab: PrimarySettingsTabId): PrimarySettingsNavMeta {
  return PRIMARY_NAV_BY_ID.get(primaryTab) ?? SETTINGS_NAV_GROUPS[0].items[0];
}

export function getSettingsSubSections(
  primaryTab: PrimarySettingsTabId
): readonly SettingsSubSectionItem[] {
  const meta = PRIMARY_NAV_BY_ID.get(primaryTab);
  return meta && "subSections" in meta && meta.subSections ? meta.subSections : [];
}

export function getSettingsSubSectionMeta(
  subSection: SettingsSubSectionId | undefined
): SettingsSubSectionItem | undefined {
  return subSection ? SUB_SECTION_BY_ID.get(subSection) : undefined;
}

export function getSettingsSubtitleKey(target: ResolvedSettingsTabTarget): I18nKey {
  const subMeta = getSettingsSubSectionMeta(target.subSection);
  if (subMeta) return subMeta.subtitleKey;
  return getPrimarySettingsNavMeta(target.primaryTab).subtitleKey;
}

export interface SettingsSearchIndexEntry {
  id: string;
  tab: SettingsRenderViewId;
  titleKey: I18nKey;
  keywords: string;
}

export interface IndexedSettingsSearchEntry extends SettingsSearchIndexEntry {
  target: ResolvedSettingsTabTarget;
  nav: PrimarySettingsNavMeta;
  sub?: SettingsSubSectionItem;
  text: string;
}

export function buildSettingsSearchEntries(
  entries: readonly SettingsSearchIndexEntry[],
  translateKey: (locale: "zh" | "en", key: I18nKey) => string
): IndexedSettingsSearchEntry[] {
  return entries.map((entry) => {
    const target = resolveSettingsTabTarget(entry.tab);
    const nav = getPrimarySettingsNavMeta(target.primaryTab);
    const sub = getSettingsSubSectionMeta(target.subSection);
    const text = [
      translateKey("zh", entry.titleKey),
      translateKey("en", entry.titleKey),
      translateKey("zh", nav.labelKey),
      translateKey("en", nav.labelKey),
      sub ? translateKey("zh", sub.labelKey) : "",
      sub ? translateKey("en", sub.labelKey) : "",
      entry.keywords,
      entry.tab,
      target.primaryTab
    ]
      .join(" ")
      .toLowerCase();
    return { ...entry, target, nav, sub, text };
  });
}

export function filterSettingsSearchEntries(
  entries: readonly IndexedSettingsSearchEntry[],
  query: string,
  options: { hasWindowsProject?: boolean } = {}
): IndexedSettingsSearchEntry[] {
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!q) return [];
  const words = q.split(/\s+/);
  return entries.filter((item) => {
    if (item.id === "sandbox-write" && !options.hasWindowsProject) return false;
    return words.every((word) => item.text.includes(word));
  });
}

export function countSearchMatchesByPrimaryTab(
  matches: readonly IndexedSettingsSearchEntry[]
): Partial<Record<PrimarySettingsTabId, number>> {
  const counts: Partial<Record<PrimarySettingsTabId, number>> = {};
  for (const m of matches) {
    counts[m.target.primaryTab] = (counts[m.target.primaryTab] ?? 0) + 1;
  }
  return counts;
}
