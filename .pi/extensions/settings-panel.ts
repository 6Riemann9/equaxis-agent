/**
 * Equaxis 设置中心扩展薄入口：
 * - 注册一等无前缀命令 /config、兼容命令 /equaxis-settings、F2 快捷键与只读工具 settings_panel
 * - 严格通过 createLazyService 懒加载设置中心实现，避免启动期静态引入重型配置与 UI 模块
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface ConfigKeyMetaLike {
  key: string;
  label?: string;
  labelZh?: string;
  description?: string;
  descriptionZh?: string;
  keywords?: string[] | string;
  file?: "equaxis" | "settings";
  type?: string;
  hotReload?: boolean;
}

interface ConfigSectionLike {
  id: string;
  label: string;
  titleZh?: string;
  subtitleZh?: string;
  description?: string;
  icon?: string;
  order?: number;
  file?: "equaxis" | "settings";
  keys: ConfigKeyMetaLike[];
}

interface ConfigLayersLike {
  defaults: Record<string, unknown>;
  bundled: Record<string, unknown>;
  global: Record<string, unknown>;
  project: Record<string, unknown>;
  effective: Record<string, unknown>;
}

interface PiSettingsLayersLike {
  global: Record<string, unknown>;
  project: Record<string, unknown>;
  effective: Record<string, unknown>;
  globalPath: string;
  projectPath: string;
}

interface LazySettingsDeps {
  CONFIG_SECTIONS: ConfigSectionLike[];
  getAtPath: (obj: Record<string, unknown>, dotPath: string) => unknown;
  resolveSectionKeyPath: (section: ConfigSectionLike, meta: ConfigKeyMetaLike) => string;
  matchSettingsSections: (
    sections: ConfigSectionLike[],
    query: string
  ) => Array<{ section: ConfigSectionLike; keys: ConfigKeyMetaLike[] }>;
  loadSettingsCenterState: (cwd: string) => {
    equaxisLayers: ConfigLayersLike;
    piSettingsLayers: PiSettingsLayersLike;
  };
  sourceOf: (
    layers: ConfigLayersLike,
    dotPath: string,
    file?: string,
    piSettingsLayers?: PiSettingsLayersLike | null
  ) => string;
  formatSettingsText: (
    equaxisLayers: ConfigLayersLike,
    piSettingsLayers: PiSettingsLayersLike,
    sectionId?: string,
    search?: string
  ) => string;
  createSettingsCenter: (options: Record<string, unknown>) => Component;
}

interface ParsedArgs {
  section?: string;
  search?: string;
  scope?: "project" | "global";
  json: boolean;
}

const KNOWN_SECTION_IDS = new Set([
  "appearance",
  "models",
  "governance",
  "memory",
  "tasks",
  "extensions",
  "monitoring"
]);

function tokenizeArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  for (const match of String(rawArgs ?? "").matchAll(pattern)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    if (raw) tokens.push(raw.replace(/\\(["'])/g, "$1"));
  }
  return tokens;
}

function parseSettingsArgs(rawArgs: string): ParsedArgs {
  const tokens = tokenizeArgs(rawArgs);
  const parsed: ParsedArgs = { json: false };
  const freeTerms: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "--json") {
      parsed.json = true;
    } else if (tok === "--section" && tokens[i + 1]) {
      parsed.section = tokens[++i];
    } else if (tok.startsWith("--section=")) {
      parsed.section = tok.slice("--section=".length);
    } else if (tok === "--search" && tokens[i + 1]) {
      parsed.search = tokens[++i];
    } else if (tok.startsWith("--search=")) {
      parsed.search = tok.slice("--search=".length);
    } else if (tok === "--scope" && (tokens[i + 1] === "project" || tokens[i + 1] === "global")) {
      parsed.scope = tokens[++i] as "project" | "global";
    } else if (tok === "--scope=project" || tok === "--scope=global") {
      parsed.scope = tok.slice("--scope=".length) as "project" | "global";
    } else if (!parsed.section && KNOWN_SECTION_IDS.has(tok)) {
      parsed.section = tok;
    } else {
      freeTerms.push(tok);
    }
  }
  if (!parsed.search && freeTerms.length > 0) parsed.search = freeTerms.join(" ");
  return parsed;
}

function buildSettingsSnapshot(
  deps: LazySettingsDeps,
  equaxisLayers: ConfigLayersLike,
  piSettingsLayers: PiSettingsLayersLike,
  sectionId?: string,
  search?: string
) {
  const query = String(search ?? "").trim();
  const targetSections = sectionId
    ? deps.CONFIG_SECTIONS.filter((s) => s.id === sectionId)
    : deps.CONFIG_SECTIONS;

  const matchedGroups = query
    ? deps.matchSettingsSections(targetSections, query)
    : targetSections.map((section) => ({ section, keys: section.keys }));

  return matchedGroups
    .filter(({ keys }) => !query || keys.length > 0)
    .map(({ section, keys }) => {
      const entries = keys.map((meta) => {
        const file = meta.file ?? section.file ?? "equaxis";
        const dotPath = deps.resolveSectionKeyPath(section, meta);
        const root = file === "settings" ? piSettingsLayers.effective : equaxisLayers.effective;
        return {
          key: meta.key,
          dotPath,
          labelZh: meta.labelZh ?? meta.label ?? meta.key,
          descriptionZh: meta.descriptionZh ?? meta.description ?? "",
          file,
          type: meta.type ?? "string",
          hotReload: meta.hotReload !== false,
          value: deps.getAtPath(root, dotPath),
          source: deps.sourceOf(equaxisLayers, dotPath, file, piSettingsLayers)
        };
      });
      return {
        id: section.id,
        label: section.label,
        titleZh: section.titleZh ?? section.label,
        subtitleZh: section.subtitleZh ?? section.description ?? "",
        icon: section.icon ?? "",
        order: section.order ?? 0,
        file: section.file ?? "equaxis",
        entries
      };
    });
}

export default function settingsPanelExtension(pi: ExtensionAPI) {
  const services = createExtensionRuntimeServices({ pi, extensionId: "settings-panel" });
  const lazyDeps = createLazyService({
    name: "settings-panel",
    owner: pi,
    load: async (): Promise<LazySettingsDeps> => {
      const [sectionsMod, centerMod] = await Promise.all([
        import("../../src/config-sections.mjs"),
        import("../../src/tui/settings-center.mjs")
      ]);
      return {
        CONFIG_SECTIONS: sectionsMod.CONFIG_SECTIONS as ConfigSectionLike[],
        getAtPath: sectionsMod.getAtPath as LazySettingsDeps["getAtPath"],
        resolveSectionKeyPath: sectionsMod.resolveSectionKeyPath as LazySettingsDeps["resolveSectionKeyPath"],
        matchSettingsSections: sectionsMod.matchSettingsSections as LazySettingsDeps["matchSettingsSections"],
        loadSettingsCenterState: centerMod.loadSettingsCenterState as LazySettingsDeps["loadSettingsCenterState"],
        sourceOf: centerMod.sourceOf as LazySettingsDeps["sourceOf"],
        formatSettingsText: centerMod.formatSettingsText as LazySettingsDeps["formatSettingsText"],
        createSettingsCenter: centerMod.createSettingsCenter as LazySettingsDeps["createSettingsCenter"]
      };
    }
  });

  async function openSettingsPanel(rawArgs: string, ctx: ExtensionContext): Promise<void> {
    const init = await lazyDeps.tryEnsure();
    if (!init.ok) {
      ctx.ui?.notify?.(`设置中心加载失败: ${init.reason ?? "未知错误"}`, "error");
      return;
    }
    const deps = init.value as LazySettingsDeps;
    const parsed = parseSettingsArgs(rawArgs);
    const cwd = ctx.cwd || process.cwd();
    services.configure(cwd);
    const { equaxisLayers, piSettingsLayers } = deps.loadSettingsCenterState(cwd);

    services.trace.record(ctx, "settings_panel_open", {
      mode: (ctx as { mode?: string }).mode ?? "unknown",
      section: parsed.section ?? null,
      hasSearch: Boolean(parsed.search),
      json: parsed.json
    });

    if (parsed.json) {
      const snapshot = buildSettingsSnapshot(deps, equaxisLayers, piSettingsLayers, parsed.section, parsed.search);
      ctx.ui?.notify?.(JSON.stringify(snapshot, null, 2), "info");
      return;
    }

    const isTui = (ctx as { mode?: string }).mode === "tui" && ctx.hasUI;
    if (isTui && typeof ctx.ui?.custom === "function") {
      const cmdCtx = ctx as ExtensionContext & { reload?: () => Promise<void> };
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) =>
          deps.createSettingsCenter({
            cwd,
            layers: equaxisLayers,
            piSettingsLayers,
            tui,
            theme,
            done,
            requestRender: () => tui.requestRender(),
            ui: ctx.ui,
            pi,
            initialSection: parsed.section,
            initialSearch: parsed.search,
            initialScope: parsed.scope,
            onReload: typeof cmdCtx.reload === "function" ? () => cmdCtx.reload!() : undefined
          }),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "90%",
            minWidth: 68,
            maxHeight: "88%"
          }
        }
      );
      return;
    }

    const text = deps.formatSettingsText(equaxisLayers, piSettingsLayers, parsed.section, parsed.search);
    ctx.ui?.notify?.(text, "info");
  }

  pi.registerCommand("config", {
    description: "打开 Equaxis 设置中心（支持 --section / --search / --scope / --json）",
    handler: async (args, ctx) => openSettingsPanel(args ?? "", ctx)
  });

  pi.registerCommand("equaxis-settings", {
    description: "打开 Equaxis 设置中心",
    handler: async (args, ctx) => openSettingsPanel(args ?? "", ctx)
  });

  pi.registerCommand("models", {
    description: "打开 Equaxis 5 槽位模型与服务商凭据中心",
    handler: async (_args, ctx) => {
      if ((ctx as { mode?: string }).mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
        const { openModelsCenterOverlay } = await import("../../src/tui/models-center.mjs");
        await openModelsCenterOverlay(ctx, pi);
        return;
      }
      ctx.ui?.notify?.("当前为非交互模式，请使用 `equaxis model list` 或 `/equaxis-model list` 查看槽位配置。", "info");
    }
  });

  pi.registerCommand("customize", {
    description: "打开扩展、技能、连接器与 Hooks 工作台（--tab plugins|skills|connectors|hooks）",
    handler: async (args, ctx) => {
      const tokens = tokenizeArgs(args ?? "");
      let initialTab = "plugins";
      for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i] === "--tab" && tokens[i + 1]) initialTab = tokens[++i];
        else if (tokens[i].startsWith("--tab=")) initialTab = tokens[i].slice("--tab=".length);
        else if (["plugins", "skills", "connectors", "hooks"].includes(tokens[i])) initialTab = tokens[i];
      }
      if ((ctx as { mode?: string }).mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
        const { openCustomizeCenterOverlay } = await import("../../src/tui/customize-center.mjs");
        await openCustomizeCenterOverlay(ctx, pi, { initialTab });
        return;
      }
      ctx.ui?.notify?.("当前为非交互模式，可在 TUI 下运行 `/customize` 管理扩展、Skills、连接器与 Hooks。", "info");
    }
  });

  pi.registerCommand("search", {
    description: "交互式全文检索历史会话与上下文摘要（支持 --cwd / --all / --json）",
    handler: async (args, ctx) => {
      const { handleSearchCommand } = await import("../../src/tui/session-search-panel.mjs");
      await handleSearchCommand(args ?? "", ctx);
    }
  });

  pi.registerCommand("export", {
    description: "安全脱敏导出当前会话（支持 md / json / html，强制脱敏敏感凭据）",
    getArgumentCompletions: (prefix) => {
      const q = String(prefix ?? "").trim().toLowerCase();
      return [
        { value: "md", label: "md", description: "脱敏导出 Markdown (.md)" },
        { value: "json", label: "json", description: "脱敏导出结构化 JSON (.json)" },
        { value: "html", label: "html", description: "脱敏导出自包含网页报告 (.html)" }
      ].filter((item) => !q || item.value.startsWith(q));
    },
    handler: async (args, ctx) => {
      const { handleExportCommand } = await import("../../src/tui/session-export.mjs");
      await handleExportCommand(args ?? "", ctx);
    }
  });

  pi.registerCommand("rewind", {
    description: "浏览检查点时间线、预览 Diff 并安全确认回滚工作区（list | diff | <id>）",
    handler: async (args, ctx) => {
      const { handleRewindCommand } = await import("../../src/tui/checkpoint-panel.mjs");
      await handleRewindCommand(args ?? "", ctx);
    }
  });

  if (typeof pi.registerShortcut === "function") {
    pi.registerShortcut("f2", {
      description: "打开 Equaxis 设置中心",
      handler: async (ctx) => openSettingsPanel("", ctx)
    });
  }

  pi.registerTool({
    name: "settings_panel",
    label: "设置中心",
    description: "只读检视 Equaxis 7 大分组及 Pi settings.json 的生效配置与 4 层来源。",
    defaultActive: false,
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal("list-sections"), Type.Literal("view")])),
      section: Type.Optional(Type.String({ description: "分组 ID（appearance/models/governance/memory/tasks/extensions/monitoring）" })),
      search: Type.Optional(Type.String({ description: "关键词过滤（支持中英文）" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const init = await lazyDeps.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text", text: `settings-panel unavailable: ${init.reason ?? "unknown"}` }],
          details: { degraded: true, reason: init.reason }
        };
      }
      const deps = init.value as LazySettingsDeps;
      const cwd = ctx.cwd || process.cwd();
      services.configure(cwd);
      const { equaxisLayers, piSettingsLayers } = deps.loadSettingsCenterState(cwd);
      const action = params.action ?? (params.section || params.search ? "view" : "list-sections");

      if (action === "list-sections") {
        const sections = deps.CONFIG_SECTIONS.map((s) => ({
          id: s.id,
          label: s.label,
          titleZh: s.titleZh ?? s.label,
          subtitleZh: s.subtitleZh ?? s.description ?? "",
          file: s.file ?? "equaxis",
          keyCount: s.keys.length
        }));
        services.trace.record(ctx, "settings_panel_tool", { action, count: sections.length });
        return {
          content: [{ type: "text", text: JSON.stringify({ sections }, null, 2) }],
          details: { action, sections }
        };
      }

      const sections = buildSettingsSnapshot(deps, equaxisLayers, piSettingsLayers, params.section, params.search);
      services.trace.record(ctx, "settings_panel_tool", { action: "view", sectionCount: sections.length });
      const payload =
        sections.length > 0
          ? { sections }
          : {
              sections,
              availableSections: deps.CONFIG_SECTIONS.map((s) => s.id),
              hint: "未命中匹配项；可省略 search 或改用单一关键词（如 'sandbox'、'network'、'tun'），或传 action='list-sections' 浏览全部 7 大分组。"
            };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: { action: "view", ...payload }
      };
    }
  });
}
