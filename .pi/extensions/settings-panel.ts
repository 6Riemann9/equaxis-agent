import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface SettingsLayer {
  global?: Record<string, unknown>;
  project?: Record<string, unknown>;
  effective: Record<string, unknown>;
  defaults: Record<string, unknown>;
  projectPath?: string;
}

interface SettingsKeyMeta {
  key: string;
  path?: string;
  file?: string;
  label?: string;
  type?: string;
  options?: string[];
  description?: string;
}

interface SettingsSectionMeta {
  id: string;
  label: string;
  description: string;
  icon: string;
  file: string;
  keys: SettingsKeyMeta[];
}

interface SettingsPanelDeps {
  CONFIG_SECTIONS: SettingsSectionMeta[];
  getAtPath: (obj: Record<string, unknown>, dotPath: string) => unknown;
  setAtPath: (obj: Record<string, unknown>, dotPath: string, value: unknown) => Record<string, unknown>;
  sectionMetadataById: (id: string) => SettingsSectionMeta | null;
  loadEquaxisConfigLayers: (cwd: string) => SettingsLayer;
  DEFAULT_EQUAXIS_CONFIG: Record<string, unknown>;
  mergeConfig: (base: Record<string, unknown>, patch: Record<string, unknown>) => Record<string, unknown>;
  migrateEquaxisConfig: (raw: Record<string, unknown>, filePath?: string) => Record<string, unknown>;
  validateEquaxisConfig: (config: Record<string, unknown>, filePath?: string) => void;
  makeUiKit: (opts: { theme: ExtensionContext["ui"]["theme"] }) => {
    paint: (role: string, text: string) => string;
    bold: (text: string) => string;
    kv: (label: string, val: string) => string;
  };
  matchesKey: typeof import("@earendil-works/pi-tui").matchesKey;
  truncateToWidth: typeof import("@earendil-works/pi-tui").truncateToWidth;
}

function commandCwd(ctx: { cwd?: unknown } | undefined, fallbackCwd: string): string {
  return typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : fallbackCwd;
}

function sourceOf(layers: SettingsLayer, key: string, getAtPath: SettingsPanelDeps["getAtPath"]): string {
  if (getAtPath(layers.project ?? {}, key) !== undefined) return "project";
  if (getAtPath(layers.global ?? {}, key) !== undefined) return "global";
  return "default";
}

function keyPath(section: { id: string; file: string }, key: SettingsKeyMeta): string {
  if (key.path) return key.path;
  const file = key.file ?? section.file;
  if (file === "settings") return key.key;
  return key.key.includes(".") ? key.key : `${section.id}.${key.key}`;
}

/**
 * 进程内直接读写并校验 `.pi/equaxis.json`（与 CLI 复用同一 merge/migrate/validate 管线，免除子进程冷启动延迟）。
 */
function persistKeyInProcess(
  cwd: string,
  dotPath: string,
  value: unknown | null,
  deps: SettingsPanelDeps
): { error: string | null; layers?: SettingsLayer } {
  try {
    const layers = deps.loadEquaxisConfigLayers(cwd);
    const filePath = layers.projectPath ?? path.join(cwd, ".pi", "equaxis.json");
    const next = value === null
      ? deps.setAtPath(layers.project ?? {}, dotPath, undefined)
      : deps.setAtPath(layers.project ?? {}, dotPath, value);
    const candidate = deps.mergeConfig(
      deps.DEFAULT_EQUAXIS_CONFIG,
      deps.migrateEquaxisConfig(next ?? {}, filePath) ?? {}
    );
    deps.validateEquaxisConfig(candidate, filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(next ?? {}, null, 2)}\n`, "utf8");
    return { error: null, layers: deps.loadEquaxisConfigLayers(cwd) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export default function settingsPanelExtension(pi: ExtensionAPI) {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "settings-panel", pi });

  // 严格保持懒加载，仅在执行 /settings 或 settings_panel 工具时才按需载入模块
  const settingsService = createLazyService({
    name: "settings-panel",
    owner: pi,
    load: async (): Promise<SettingsPanelDeps> => {
      const [sections, config, uiKit, tui] = await Promise.all([
        import("../../src/config-sections.mjs"),
        import("../../src/equaxis-config.mjs"),
        import("../../src/ui-kit.mjs"),
        import("@earendil-works/pi-tui")
      ]);
      return {
        CONFIG_SECTIONS: sections.CONFIG_SECTIONS as SettingsSectionMeta[],
        getAtPath: sections.getAtPath as SettingsPanelDeps["getAtPath"],
        setAtPath: sections.setAtPath as SettingsPanelDeps["setAtPath"],
        sectionMetadataById: sections.sectionMetadataById as SettingsPanelDeps["sectionMetadataById"],
        loadEquaxisConfigLayers: config.loadEquaxisConfigLayers as SettingsPanelDeps["loadEquaxisConfigLayers"],
        DEFAULT_EQUAXIS_CONFIG: config.DEFAULT_EQUAXIS_CONFIG as Record<string, unknown>,
        mergeConfig: config.mergeConfig as SettingsPanelDeps["mergeConfig"],
        migrateEquaxisConfig: config.migrateEquaxisConfig as SettingsPanelDeps["migrateEquaxisConfig"],
        validateEquaxisConfig: config.validateEquaxisConfig as SettingsPanelDeps["validateEquaxisConfig"],
        makeUiKit: uiKit.makeUiKit as unknown as SettingsPanelDeps["makeUiKit"],
        matchesKey: tui.matchesKey,
        truncateToWidth: tui.truncateToWidth
      };
    }
  });

  function resolveCwd(ctx?: { cwd?: unknown }): string {
    const cwd = commandCwd(ctx, services.cwd);
    if (path.resolve(cwd) !== services.cwd) {
      services.configure(cwd);
    }
    return cwd;
  }

  pi.on("session_start", (_event, ctx) => {
    resolveCwd(ctx);
  });

  pi.on("session_shutdown", async () => {
    await settingsService.dispose();
  });

  pi.registerCommand("settings", {
    description: "Open interactive Equaxis settings overlay (--section <id> | --search <query> | --json)",
    getArgumentCompletions: (prefix) => {
      if (prefix.startsWith("--section ")) {
        const loaded = settingsService.instance as SettingsPanelDeps | undefined;
        if (!loaded) {
          void settingsService.tryEnsure();
          return [];
        }
        const query = prefix.slice(10).toLowerCase();
        return loaded.CONFIG_SECTIONS
          .map((s) => ({ value: s.id, label: s.label }))
          .filter((s) => s.value.startsWith(query));
      }
      if (prefix.startsWith("--search ")) return [];
      return [
        { value: "--section", label: "Jump to section" },
        { value: "--search", label: "Search settings" },
        { value: "--json", label: "Output as JSON" }
      ];
    },
    handler: async (rawArgs, ctx) => {
      const text = typeof rawArgs === "string" ? rawArgs : "";
      const args = text.trim().split(/\s+/).filter(Boolean);
      const sectionIdx = args.indexOf("--section");
      const searchIdx = args.indexOf("--search");
      const sectionArg = sectionIdx >= 0 ? args[sectionIdx + 1] : undefined;
      const searchArg = searchIdx >= 0 ? args[searchIdx + 1] : undefined;
      const wantJson = args.includes("--json");
      const cwd = resolveCwd(ctx);
      const deps = (await settingsService.ensure()) as SettingsPanelDeps;
      const layers = deps.loadEquaxisConfigLayers(cwd);

      if (wantJson) {
        const sections = deps.CONFIG_SECTIONS.map((section) => ({
          id: section.id,
          label: section.label,
          description: section.description,
          icon: section.icon,
          keys: section.keys.map((key) => {
            const meta = key as SettingsKeyMeta;
            const dotPath = keyPath(section, meta);
            return {
              key: meta.key,
              path: dotPath,
              file: meta.file ?? section.file,
              label: meta.label,
              type: meta.type,
              description: meta.description,
              value: deps.getAtPath(layers.effective, dotPath),
              default: deps.getAtPath(layers.defaults, dotPath)
            };
          })
        }));
        ctx.ui.notify(JSON.stringify(sections, null, 2), "info");
        return;
      }

      if ((ctx as { mode?: string }).mode === "tui" && ctx.hasUI) {
        await ctx.ui.custom<void>(
          (tui, theme, _keybindings, done) =>
            new SettingsViewer(layers, theme, done, () => tui.requestRender(), ctx.ui, deps, cwd, sectionArg, searchArg),
          { overlay: true }
        );
        return;
      }

      ctx.ui.notify(formatSettingsText(deps, layers, sectionArg, searchArg), "info");
    }
  });

  pi.registerTool({
    name: "settings_panel",
    label: "Settings Panel",
    description: "View Equaxis settings. Use action=list-sections to list categories, or action=view with a section id.",
    parameters: Type.Object({
      action: Type.Optional(Type.String({ description: "Action: view, list-sections" })),
      section: Type.Optional(Type.String({ description: "Section ID to view" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = resolveCwd(ctx);
      const deps = (await settingsService.ensure()) as SettingsPanelDeps;
      const layers = deps.loadEquaxisConfigLayers(cwd);
      const details: Record<string, unknown> = { action: params.action ?? "list" };
      let text: string;

      if (params.action === "view") {
        const section = params.section ? deps.sectionMetadataById(params.section) : null;
        if (!section) {
          text = `Unknown section "${params.section ?? ""}". Available: ${deps.CONFIG_SECTIONS.map((s) => s.id).join(", ")}`;
          details.error = "unknown section";
        } else {
          const keys = section.keys.map((key) => {
            const meta = key as SettingsKeyMeta;
            const pathKey = keyPath(section, meta);
            return {
              key: meta.key,
              path: pathKey,
              file: meta.file ?? section.file,
              label: meta.label,
              type: meta.type,
              description: meta.description,
              value: deps.getAtPath(layers.effective, pathKey),
              default: deps.getAtPath(layers.defaults, pathKey),
              source: sourceOf(layers, pathKey, deps.getAtPath)
            };
          });
          details.section = section.id;
          details.keys = keys;
          text = JSON.stringify(keys, null, 2);
        }
      } else {
        const sections = deps.CONFIG_SECTIONS.map((s) => ({
          id: s.id,
          label: s.label,
          description: s.description,
          icon: s.icon,
          keyCount: s.keys.length
        }));
        details.sections = sections;
        text = JSON.stringify(sections, null, 2);
      }

      services.trace.record(ctx ?? ({} as ExtensionContext), "settings_panel_queried", {
        action: params.action ?? "list",
        section: params.section ?? null
      });

      return { content: [{ type: "text" as const, text }], details };
    }
  });

  function formatSettingsText(deps: SettingsPanelDeps, layers: SettingsLayer, sectionId?: string, search?: string): string {
    const sections = sectionId ? deps.CONFIG_SECTIONS.filter((s) => s.id === sectionId) : deps.CONFIG_SECTIONS;
    if (search) {
      const query = search.toLowerCase();
      const hits = sections.flatMap((section) =>
        section.keys
          .filter((key) =>
            (key.label ?? key.key).toLowerCase().includes(query) ||
            (key.description ?? "").toLowerCase().includes(query) ||
            key.key.toLowerCase().includes(query)
          )
          .map((key) => `[${section.label}] ${key.label ?? key.key}: ${JSON.stringify(deps.getAtPath(layers.effective, keyPath(section, key as SettingsKeyMeta)))}`)
      );
      return hits.length ? hits.join("\n") : `No settings matching "${search}"`;
    }
    return sections
      .map((section) => {
        const keys = section.keys
          .map((key) => {
            const meta = key as SettingsKeyMeta;
            const pathKey = keyPath(section, meta);
            return `  ${meta.label ?? meta.key}: ${JSON.stringify(deps.getAtPath(layers.effective, pathKey))} (${sourceOf(layers, pathKey, deps.getAtPath)})`;
          })
          .join("\n");
        return `${section.icon} ${section.label}\n${keys}`;
      })
      .join("\n\n");
  }
}

class SettingsViewer {
  private offset = 0;
  private selectedIndex = 0;
  private editing = false;
  private revision = 0;
  private searchQuery = "";
  private cachedKey = "";
  private cachedLines: string[] = [];
  private selectedSection = 0;
  private readonly sections: SettingsSectionMeta[];

  constructor(
    private layers: SettingsLayer,
    private readonly theme: ExtensionContext["ui"]["theme"],
    private readonly done: () => void,
    private readonly requestRender: () => void,
    private readonly ui: ExtensionContext["ui"],
    private readonly deps: SettingsPanelDeps,
    private readonly cwd: string,
    initialSection?: string,
    initialSearch?: string
  ) {
    this.sections = deps.CONFIG_SECTIONS;
    this.searchQuery = String(initialSearch ?? "");
    if (initialSection) {
      const idx = this.sections.findIndex((s) => s.id === initialSection);
      if (idx >= 0) this.selectedSection = idx;
    }
  }

  private visibleKeys(section: SettingsSectionMeta): SettingsKeyMeta[] {
    const all = section.keys.map((key) => key as SettingsKeyMeta);
    const query = this.searchQuery.trim().toLowerCase();
    if (!query) return all;
    return all.filter(
      (key) =>
        (key.label ?? key.key).toLowerCase().includes(query) ||
        (key.description ?? "").toLowerCase().includes(query) ||
        key.key.toLowerCase().includes(query)
    );
  }

  handleInput(data: string): void {
    const { matchesKey } = this.deps;
    if (this.editing) return;
    if (matchesKey(data, "escape") || data === "q" || data === "Q") {
      if (this.searchQuery && matchesKey(data, "escape")) {
        this.searchQuery = "";
        this.selectedIndex = 0;
        this.offset = 0;
        this.invalidate();
        this.requestRender();
        return;
      }
      this.done();
      return;
    }

    if (data === "/") {
      void this.promptSearch();
      return;
    }
    if (data === "r" || data === "R") {
      void this.resetSelectedKey();
      return;
    }
    if (matchesKey(data, "enter")) {
      void this.beginEdit();
      return;
    }

    const keys = this.visibleKeys(this.sections[this.selectedSection]);
    if (matchesKey(data, "up") || data === "k") {
      this.selectedIndex = Math.max(0, Math.min(keys.length - 1, this.selectedIndex - 1));
    } else if (matchesKey(data, "down") || data === "j") {
      this.selectedIndex = Math.max(0, Math.min(keys.length - 1, this.selectedIndex + 1));
    } else if (matchesKey(data, "left") || data === "h") {
      this.selectedSection = Math.max(0, this.selectedSection - 1);
      this.selectedIndex = 0;
      this.offset = 0;
    } else if (matchesKey(data, "right") || data === "l") {
      this.selectedSection = Math.min(this.sections.length - 1, this.selectedSection + 1);
      this.selectedIndex = 0;
      this.offset = 0;
    } else if (matchesKey(data, "pageUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 4);
    } else if (matchesKey(data, "pageDown")) {
      this.selectedIndex = Math.max(0, Math.min(keys.length - 1, this.selectedIndex + 4));
    } else if (matchesKey(data, "home")) {
      this.selectedIndex = 0;
    } else if (matchesKey(data, "end")) {
      this.selectedIndex = Math.max(0, keys.length - 1);
    } else {
      return;
    }
    this.invalidate();
    this.requestRender();
  }

  private async promptSearch(): Promise<void> {
    this.editing = true;
    const next = await this.ui.input("搜索配置项 / Filter settings (留空清除)", this.searchQuery);
    this.editing = false;
    if (next !== undefined) {
      this.searchQuery = next.trim();
      this.selectedIndex = 0;
      this.offset = 0;
      this.invalidate();
      this.requestRender();
    }
  }

  private async resetSelectedKey(): Promise<void> {
    const section = this.sections[this.selectedSection];
    const meta = this.visibleKeys(section)[this.selectedIndex];
    if (!meta) return;
    if ((meta.file ?? section.file) === "settings") {
      this.ui.notify(`${meta.label ?? meta.key} 由 .pi/settings.json 管理，请使用 /equaxis-model`, "info");
      return;
    }
    this.save(keyPath(section, meta), null, meta.label ?? meta.key);
  }

  private async beginEdit(): Promise<void> {
    const section = this.sections[this.selectedSection];
    const meta = this.visibleKeys(section)[this.selectedIndex];
    if (!meta) return;
    const pathKey = keyPath(section, meta);
    if ((meta.file ?? section.file) === "settings") {
      this.ui.notify(`${meta.label ?? meta.key} 由 .pi/settings.json 管理 — 可运行 /equaxis-model`, "info");
      return;
    }
    const current = this.deps.getAtPath(this.layers.effective, pathKey);
    if (meta.type === "boolean") {
      this.save(pathKey, !Boolean(current), meta.label ?? meta.key);
      return;
    }
    if (meta.type === "enum" && meta.options && meta.options.length > 0) {
      const idx = meta.options.indexOf(String(current));
      this.save(pathKey, meta.options[(idx + 1) % meta.options.length], meta.label ?? meta.key);
      return;
    }
    this.editing = true;
    const result = await this.ui.editor(`编辑 ${meta.label ?? meta.key} (${pathKey})`, current === undefined ? "" : JSON.stringify(current));
    this.editing = false;
    if (result !== undefined) {
      const trimmed = result.trim();
      if (!trimmed) {
        this.save(pathKey, null, meta.label ?? meta.key);
      } else {
        let parsed: unknown = trimmed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // catch-ok: 非 JSON 文本保留原始字符串写入。
        }
        this.save(pathKey, parsed, meta.label ?? meta.key);
      }
    }
  }

  private save(pathKey: string, value: unknown | null, label: string): void {
    const res = persistKeyInProcess(this.cwd, pathKey, value, this.deps);
    if (res.error) {
      this.ui.notify(`保存失败 (${label}): ${res.error}`, "error");
    } else {
      if (res.layers) this.layers = res.layers;
      this.revision += 1;
      this.invalidate();
      this.ui.notify(`${label} ${value === null ? "已重置为默认" : `已设为 ${JSON.stringify(value)}`} (project)`, "info");
    }
    this.requestRender();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(24, Math.floor(width));
    const section = this.sections[this.selectedSection];
    const keys = this.visibleKeys(section);
    const cacheSignature = `${safeWidth}:${this.selectedSection}:${this.selectedIndex}:${this.offset}:${this.searchQuery}:${this.revision}`;
    if (this.cachedKey === cacheSignature && this.cachedLines.length > 0) {
      return this.cachedLines;
    }

    const kit = this.deps.makeUiKit({ theme: this.theme });
    const { lines, selectedSpan } = this.renderSection(section, keys, kit);

    const maxVisibleRows = Math.min(24, Math.max(8, lines.length));
    if (selectedSpan) {
      if (selectedSpan.start < this.offset) this.offset = selectedSpan.start;
      else if (selectedSpan.end >= this.offset + maxVisibleRows) this.offset = selectedSpan.end - maxVisibleRows + 1;
    }
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, lines.length - maxVisibleRows)));
    const page = lines.slice(this.offset, this.offset + maxVisibleRows);

    const sectionNav = this.sections
      .map((s, i) => (i === this.selectedSection ? kit.paint("accent", kit.bold(`[${s.label}]`)) : kit.paint("dim", s.label)))
      .join(kit.paint("dim", " · "));

    const searchBadge = this.searchQuery ? kit.paint("warning", `  [filter: ${this.searchQuery}]`) : "";
    const topLines = [
      kit.paint("accent", kit.bold(`◈ Equaxis 设置面板 — ${section.label}`)) + searchBadge,
      kit.paint("dim", "↑↓ 选择 · Enter 编辑/切换 · r 重置 · / 搜索 · ←→ 切换分组 · Q/Esc 关闭"),
      sectionNav
    ];
    const rule = kit.paint("borderMuted", "─".repeat(safeWidth));
    const footerLine = kit.paint(
      "dim",
      `项 ${keys.length ? this.selectedIndex + 1 : 0}/${keys.length} · 行 ${page.length ? this.offset + 1 : 0}-${this.offset + page.length}/${lines.length}`
    );

    const out = [...topLines, rule, ...page, rule, footerLine].map((line) => this.deps.truncateToWidth(line, safeWidth));
    this.cachedKey = cacheSignature;
    this.cachedLines = out;
    return out;
  }

  private renderSection(
    section: SettingsSectionMeta,
    keys: SettingsKeyMeta[],
    kit: ReturnType<SettingsPanelDeps["makeUiKit"]>
  ): { lines: string[]; selectedSpan: { start: number; end: number } | null } {
    const lines: string[] = [
      kit.paint("accent", kit.bold(`${section.icon} ${section.label}`)),
      kit.paint("dim", section.description),
      ""
    ];
    let selectedSpan: { start: number; end: number } | null = null;

    if (keys.length === 0) {
      lines.push(kit.paint("dim", "未找到匹配的配置项。按 / 修改搜索词或按 Esc 清除过滤。"));
      return { lines, selectedSpan };
    }

    keys.forEach((meta, index) => {
      const start = lines.length;
      const pathKey = keyPath(section, meta);
      const isSettingsFile = (meta.file ?? section.file) === "settings";
      const value = this.deps.getAtPath(this.layers.effective, pathKey);
      const defaultValue = this.deps.getAtPath(this.layers.defaults, pathKey);
      const source = sourceOf(this.layers, pathKey, this.deps.getAtPath);
      const valueStr = value !== undefined ? JSON.stringify(value) : "(default)";
      const selected = index === this.selectedIndex;
      const marker = selected ? kit.paint("accent", "› ") : "  ";
      const titleText = selected ? kit.paint("accent", kit.bold(meta.label ?? meta.key)) : kit.bold(meta.label ?? meta.key);
      const tag = isSettingsFile ? kit.paint("dim", " [settings.json]") : "";

      lines.push(`${marker}${titleText}  ${kit.paint("info", valueStr)}${tag}`);
      if (meta.description) lines.push(kit.paint("dim", `    ${meta.description}`));
      const defNote = value !== undefined && value !== defaultValue ? ` · 默认 ${JSON.stringify(defaultValue)}` : "";
      lines.push(kit.paint("dim", `    来源: ${source} · ${pathKey}${defNote}`));
      lines.push("");
      if (selected) selectedSpan = { start, end: lines.length - 1 };
    });

    return { lines, selectedSpan };
  }

  invalidate(): void {
    this.cachedKey = "";
  }
}
