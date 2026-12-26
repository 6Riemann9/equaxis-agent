/**
 * Equaxis CLI 桌面同源统一中文命令面板（Ctrl+K / /cmd）与 `/tui` 外观快捷开关浮层：
 * - 内嵌 Pi `Input` + `fuzzyFilter` 实时中英文检索与左侧 `▎` 主题锚条高亮
 * - 内置 11 个桌面端工作台核心中文入口并动态聚合 `pi.getCommands()`，去重并后置兼容别名
 * - `/tui` 交互开关浮层持久化修改 `.pi/equaxis.json`（保留其余配置）并广播热更新事件
 */
import fs from "node:fs";
import path from "node:path";
import { Input, fuzzyFilter, matchesKey } from "@earendil-works/pi-tui";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfigLayers, mergeConfig, migrateEquaxisConfig, validateEquaxisConfig } from "../equaxis-config.mjs";
import { resolveProjectConfigReadPath, resolveProjectConfigWritePath } from "#protocol/equaxis-paths";
import { defaultThemeAdapter, truncateAnsiWidth, visibleTuiWidth } from "./equaxis-tui-view.mjs";
import { SLASH_ZH_DESC_MAP } from "./footer-hygiene.mjs";
import { fitOverlayWidth, renderActiveAnchorRow, renderEmptyState, renderOverlayBox, renderTogglePill } from "./overlay-frame.mjs";

export const BUILTIN_INTERACTIVE_COMMANDS = new Set([
  "settings", "model", "tree", "thinking", "scoped-models", "export", "import", "share", "bug",
  "copy", "name", "session", "changelog", "hotkeys", "fork", "clone", "trust", "login",
  "logout", "new", "compact", "resume", "reload", "quit"
]);

const REQUIRE_ARG_COMMANDS = new Set(["memory-search", "name", "bug", "import", "equaxis-goal", "equaxis-refine"]);

/** 对齐桌面端的一等工作台中文快捷入口 */
export const WORKBENCH_COMMAND_ENTRIES = Object.freeze([
  { id: "config", primaryName: "config", fallbackCommands: ["equaxis-settings"], aliases: ["equaxis-settings"], titleZh: "设置中心", command: "/config", descriptionZh: "外观、模型、安全治理与记忆分层配置", shortcut: "F2", keywords: "config settings 设置 配置 规则" },
  { id: "models", primaryName: "models", fallbackCommands: ["model"], aliases: ["equaxis-model"], titleZh: "模型与槽位", command: "/models", descriptionZh: "主对话/规划/Swarm/Dream 模型槽位与凭据", shortcut: "Ctrl+L", keywords: "models model provider 模型 槽位 思考" },
  { id: "theme", primaryName: "theme", fallbackCommands: ["equaxis-theme"], aliases: ["equaxis-theme"], titleZh: "外观与主题", command: "/theme", descriptionZh: "6 套桌面同源高定皮肤实时预览切换", shortcut: "", keywords: "theme skin 主题 皮肤 外观 配色" },
  { id: "tui", primaryName: "tui", fallbackCommands: ["equaxis-tui"], aliases: ["equaxis-tui"], titleZh: "TUI 界面快捷开关", command: "/tui", descriptionZh: "切换标准圆角/极简无框与工具卡片开关", shortcut: "", keywords: "tui style minimal rounded 工具卡片 界面" },
  { id: "customize", primaryName: "customize", fallbackCommands: ["skills"], aliases: [], titleZh: "扩展与生态", command: "/customize", descriptionZh: "管理扩展插件、技能、连接器与 Hooks", shortcut: "", keywords: "customize plugins skills mcp hooks 扩展 技能" },
  { id: "mode", primaryName: "mode", fallbackCommands: ["equaxis-mode"], aliases: ["equaxis-mode"], titleZh: "权限模式", command: "/mode", descriptionZh: "7 档审批与沙箱安全边界快速切换", shortcut: "", keywords: "mode permission enforce plan bypass 权限 模式" },
  { id: "swarm", primaryName: "swarm", fallbackCommands: [], aliases: [], titleZh: "Swarm 蜂巢看板", command: "/swarm", descriptionZh: "查看多智能体名册、状态与公共消息板", shortcut: "", keywords: "swarm agent worker board 蜂巢 多智能体" },
  { id: "memory", primaryName: "memory", fallbackCommands: [], aliases: [], titleZh: "记忆与知识", command: "/memory", descriptionZh: "检索项目笔记、Wiki 与长期记忆归并", shortcut: "", keywords: "memory wiki dream notes 记忆 知识" },
  { id: "tasks", primaryName: "tasks", fallbackCommands: [], aliases: [], titleZh: "任务清单", command: "/tasks", descriptionZh: "查看结构化任务进度条与依赖 DAG", shortcut: "", keywords: "tasks todo plan checklist 任务 清单" },
  { id: "dashboard", primaryName: "dashboard", fallbackCommands: [], aliases: [], titleZh: "运行时体检", command: "/dashboard", descriptionZh: "查看扩展真实就绪状态、Doctor 与费用", shortcut: "", keywords: "dashboard status doctor cost 体检 状态 费用" },
  { id: "hotkeys", primaryName: "help", fallbackCommands: ["hotkeys"], aliases: ["equaxis-help"], titleZh: "快捷键与速查", command: "/help", descriptionZh: "查看全部键盘快捷键与命令速查卡", shortcut: "", keywords: "hotkeys help keys 快捷键 速查 帮助" }
]);

const WORKBENCH_PRIMARY_SET = new Set(WORKBENCH_COMMAND_ENTRIES.map((e) => e.primaryName));
const WORKBENCH_FOLDED_ALIASES = new Set(WORKBENCH_COMMAND_ENTRIES.flatMap((e) => e.aliases));
const GROUP_LABELS = Object.freeze({ workbench: "工作台快捷入口", session: "常用会话与工具命令", legacy: "兼容别名与扩展技能" });

function resolveAvailableTarget(entry, liveMap) {
  const candidates = [entry.primaryName, ...(entry.fallbackCommands ?? [])];
  for (const name of candidates) {
    if (liveMap.has(name) || BUILTIN_INTERACTIVE_COMMANDS.has(name)) {
      return { execName: name, available: true };
    }
  }
  return { execName: entry.primaryName, available: false };
}

/**
 * 聚合工作台核心入口与 `pi.getCommands()` 动态命令，去重并后置冗余别名。
 * @param {Array<{ name?: string, description?: string, source?: string }>} [commands]
 * @returns {Array<Record<string, any>>}
 */
export function buildCommandPaletteItems(commands = []) {
  const liveMap = new Map();
  for (const cmd of Array.isArray(commands) ? commands : []) {
    const name = String(cmd?.name ?? "").trim();
    if (name && !liveMap.has(name)) liveMap.set(name, cmd);
  }
  const seenNames = new Set(["cmd"]);
  const workbenchItems = WORKBENCH_COMMAND_ENTRIES.map((entry) => {
    seenNames.add(entry.primaryName);
    for (const alias of entry.aliases) seenNames.add(alias);
    const { execName, available } = resolveAvailableTarget(entry, liveMap);
    return {
      id: entry.id,
      group: "workbench",
      titleZh: entry.titleZh,
      command: entry.command,
      primaryName: entry.primaryName,
      execName,
      fallbackCommands: entry.fallbackCommands,
      descriptionZh: entry.descriptionZh,
      shortcut: entry.shortcut,
      source: "workbench",
      available,
      requiresArg: false,
      searchText: `${entry.titleZh} ${entry.command} ${entry.aliases.join(" ")} ${entry.descriptionZh} ${entry.keywords}`
    };
  });

  const sessionItems = [];
  const legacyItems = [];
  const candidates = [...liveMap.values()].filter((c) => {
    const name = String(c?.name ?? "").trim();
    return name && !seenNames.has(name) && !WORKBENCH_FOLDED_ALIASES.has(name) && !WORKBENCH_PRIMARY_SET.has(name);
  });
  for (const builtin of BUILTIN_INTERACTIVE_COMMANDS) {
    if (!seenNames.has(builtin) && !liveMap.has(builtin)) {
      candidates.push({ name: builtin, description: SLASH_ZH_DESC_MAP[builtin] ?? builtin, source: "builtin" });
    }
  }

  for (const cmd of candidates) {
    const name = String(cmd.name).trim();
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    const isLegacy = name.startsWith("equaxis-") || name.startsWith("skill:") || cmd.source === "skill";
    const zh = SLASH_ZH_DESC_MAP[name];
    const titleZh = zh ? zh.split("·")[0].trim() : name;
    const descZh = zh ? (zh.includes("·") ? zh.split("·").slice(1).join("·").trim() : zh) : String(cmd.description ?? "").trim();
    const bucket = isLegacy ? legacyItems : sessionItems;
    bucket.push({
      id: `cmd:${name}`,
      group: isLegacy ? "legacy" : "session",
      titleZh,
      command: `/${name}`,
      primaryName: name,
      execName: name,
      fallbackCommands: [],
      descriptionZh: descZh || (isLegacy ? "兼容旧前缀或技能命令" : "扩展命令"),
      shortcut: "",
      source: cmd.source ?? (BUILTIN_INTERACTIVE_COMMANDS.has(name) ? "builtin" : "extension"),
      available: true,
      requiresArg: REQUIRE_ARG_COMMANDS.has(name) || name.startsWith("skill:"),
      searchText: `${titleZh} /${name} ${descZh} ${cmd.description ?? ""}`
    });
  }

  sessionItems.sort((a, b) => (SLASH_ZH_DESC_MAP[a.primaryName] ? 0 : 1) - (SLASH_ZH_DESC_MAP[b.primaryName] ? 0 : 1) || a.primaryName.localeCompare(b.primaryName));
  legacyItems.sort((a, b) => a.primaryName.localeCompare(b.primaryName));
  return [...workbenchItems, ...sessionItems, ...legacyItems];
}

/** 使用 Pi `fuzzyFilter` 过滤命令面板条目，空查询保持预设分组顺序。 */
export function filterCommandPaletteItems(items, query = "") {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim();
  if (!q) return list;
  return fuzzyFilter(list, q, (item) => item.searchText ?? `${item.titleZh} ${item.command}`);
}

/** 渲染命令面板行数组（支持分组标题、滚动视口、`▎` 选中锚条与底栏提示）。 */
export function renderCommandPaletteLines({
  items = [],
  selectedIndex = 0,
  scrollOffset = 0,
  maxListRows = 12,
  query = "",
  inputLines = [],
  width = 76,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const rows = [];
  const searchLine = Array.isArray(inputLines) && inputLines.length > 0 ? inputLines[0] : `${t.fg("accent", "⌕ ")} ${query}`;
  rows.push(fitOverlayWidth(searchLine, innerWidth));
  rows.push(t.fg("borderMuted", "─".repeat(innerWidth)));

  const displayRows = [];
  let lastGroup = "";
  const showGroups = !String(query ?? "").trim();
  items.forEach((item, idx) => {
    if (showGroups && item.group !== lastGroup) {
      lastGroup = item.group;
      displayRows.push({ kind: "header", label: GROUP_LABELS[item.group] ?? item.group });
    }
    displayRows.push({ kind: "item", item, index: idx });
  });

  if (items.length === 0) {
    rows.push(...renderEmptyState("未找到匹配命令", "尝试输入中文关键词（如 主题 / 设置 / Swarm）或清空检索词", innerWidth, t));
  } else {
    const maxRows = Math.max(4, Math.floor(maxListRows));
    const selDisplayIdx = Math.max(0, displayRows.findIndex((r) => r.kind === "item" && r.index === selectedIndex));
    let start = Math.max(0, Math.min(scrollOffset, Math.max(0, displayRows.length - maxRows)));
    if (selDisplayIdx < start) start = selDisplayIdx;
    if (selDisplayIdx >= start + maxRows) start = selDisplayIdx - maxRows + 1;
    const slice = displayRows.slice(start, start + maxRows);
    for (const row of slice) {
      if (row.kind === "header") {
        rows.push(fitOverlayWidth(t.fg("dim", `  ${row.label}`), innerWidth));
        continue;
      }
      const { item, index } = row;
      const isSel = index === selectedIndex;
      const titlePart = isSel ? t.bold(t.fg("accent", item.titleZh)) : t.fg("text", item.titleZh);
      const descBudget = Math.max(8, innerWidth - visibleTuiWidth(item.titleZh) - visibleTuiWidth(item.command) - 14);
      const shortDesc = item.descriptionZh ? ` ${t.fg(isSel ? "muted" : "dim", truncateAnsiWidth(item.descriptionZh, descBudget))}` : "";
      const keyBadge = item.shortcut ? ` ${t.fg("dim", `[${item.shortcut}]`)}` : !item.available ? ` ${t.fg("warning", "[未加载]")}` : "";
      const rightPart = `${t.fg(isSel ? "accent" : "mdLink", item.command)}${keyBadge}`;
      rows.push(renderActiveAnchorRow({ text: `${titlePart}${shortDesc}`, rightText: rightPart, selected: isSel, width: innerWidth, theme: t }));
    }
    if (displayRows.length > maxRows) {
      rows.push(fitOverlayWidth(t.fg("dim", `  显示 ${start + 1}-${Math.min(displayRows.length, start + maxRows)} / ${displayRows.length} 行`), innerWidth));
    }
  }

  return renderOverlayBox({
    width: safeWidth,
    title: "Equaxis 命令面板",
    subtitle: "Ctrl+K",
    badge: items.length > 0 ? t.fg("muted", `${selectedIndex + 1}/${items.length}`) : t.fg("dim", "0 项"),
    bodyLines: rows,
    footerHint: "↑↓ 选择 · Enter 执行 · Tab 填入编辑器 · Esc 关闭",
    theme: t
  });
}

/** 居中打开统一中文命令面板浮层，返回 `{ action: "run" | "prefill", item } | undefined`。 */
export async function openCommandPaletteOverlay(ctx, pi) {
  if (!ctx?.hasUI || typeof ctx.ui?.custom !== "function") return undefined;
  const allItems = buildCommandPaletteItems(pi?.getCommands?.() ?? []);
  return ctx.ui.custom(
    (tui, theme, kb, done) => {
      const t = defaultThemeAdapter(theme);
      const searchInput = new Input({ prompt: `${t.fg("accent", "⌕")} `, placeholder: "输入中文入口、/命令或关键词…", placeholderStyle: (s) => t.fg("dim", s) });
      searchInput.focused = true;
      let filtered = allItems;
      let selectedIndex = 0;
      const move = (delta) => {
        if (filtered.length === 0) return;
        selectedIndex = (selectedIndex + delta + filtered.length) % filtered.length;
        tui.requestRender();
      };
      return {
        get focused() { return searchInput.focused; },
        set focused(val) { searchInput.focused = Boolean(val); },
        invalidate() {},
        handleInput(data) {
          if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "escape")) { done(undefined); return; }
          if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
            const picked = filtered[selectedIndex];
            done(picked ? { action: "run", item: picked } : undefined);
            return;
          }
          if (matchesKey(data, "tab")) {
            const picked = filtered[selectedIndex];
            if (picked) done({ action: "prefill", item: picked });
            return;
          }
          if (kb.matches(data, "tui.select.up")) { move(-1); return; }
          if (kb.matches(data, "tui.select.down")) { move(1); return; }
          if (kb.matches(data, "tui.select.pageUp")) { selectedIndex = Math.max(0, selectedIndex - 6); tui.requestRender(); return; }
          if (kb.matches(data, "tui.select.pageDown")) { selectedIndex = Math.min(Math.max(0, filtered.length - 1), selectedIndex + 6); tui.requestRender(); return; }
          const prev = searchInput.getValue();
          searchInput.handleInput(data);
          if (searchInput.getValue() !== prev) {
            filtered = filterCommandPaletteItems(allItems, searchInput.getValue());
            selectedIndex = 0;
          }
          tui.requestRender();
        },
        handleMouse: (event) => (event.type === "wheel" ? (move((event.wheelDelta ?? 0) < 0 ? -1 : 1), { handled: true }) : undefined),
        render(width) {
          const boxWidth = Math.min(Math.max(16, Math.floor(width)), 76);
          const inputLines = searchInput.render(Math.max(8, boxWidth - 4));
          return renderCommandPaletteLines({ items: filtered, selectedIndex, maxListRows: 13, query: searchInput.getValue(), inputLines, width: boxWidth, theme: ctx.ui.theme ?? theme });
        }
      };
    },
    { overlay: true, overlayOptions: { anchor: "center", width: 76, maxHeight: "82%" } }
  );
}

/**
 * 安全执行命令面板选中项（自动解析主命令/兜底命令，绝不向模型误发未知斜杠文本）。
 * @param {{ action?: string, item?: any, ctx?: any, pi?: any, activeEditor?: any, localHandlers?: Record<string, (ctx: any) => any> }} [opts]
 * @returns {Promise<boolean>}
 */
export async function executePaletteSelection(opts = {}) {
  const { action, item, ctx, pi, activeEditor, localHandlers = {} } = opts;
  if (!item) return false;
  const liveMap = new Map((pi?.getCommands?.() ?? []).map((c) => [String(c?.name ?? ""), c]));
  const { execName, available } = resolveAvailableTarget(item, liveMap);
  const slashText = `/${execName}`;

  if (action === "prefill" || item.requiresArg) {
    ctx?.ui?.setEditorText?.(`${slashText} `);
    if (item.requiresArg) ctx?.ui?.notify?.(`已填入 ${slashText} ，请补充参数后按 Enter 执行`, "info");
    return true;
  }
  if (typeof localHandlers[execName] === "function") {
    await localHandlers[execName](ctx);
    return true;
  }
  if (!available) {
    ctx?.ui?.notify?.(`当前运行档位未启用 ${slashText}，请先在设置中心调整 runtime.profile。`, "warning");
    return false;
  }
  if (activeEditor && typeof activeEditor.onSubmit === "function") {
    await activeEditor.onSubmit(slashText);
    return true;
  }
  if (liveMap.has(execName) && typeof pi?.sendUserMessage === "function") {
    pi.sendUserMessage(slashText, { expandPromptTemplates: true });
    return true;
  }
  ctx?.ui?.setEditorText?.(slashText);
  ctx?.ui?.notify?.(`已填入 ${slashText}，按 Enter 执行`, "info");
  return true;
}

/** 将 ui 配置增量持久化写入项目 `.equaxis/equaxis.json`（完整保留已有配置并兼容 `.pi/equaxis.json`）。 */
export function persistEquaxisUiPatch(cwd, patch = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const readPath = resolveProjectConfigReadPath(resolvedCwd, "equaxis.json");
  const projectPath = resolveProjectConfigWritePath(resolvedCwd, "equaxis.json");
  try {
    let rawProject = {};
    const sourceFile = fs.existsSync(projectPath) ? projectPath : fs.existsSync(readPath) ? readPath : "";
    if (sourceFile) {
      const parsed = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rawProject = parsed;
    }
    const nextProject = {
      schemaVersion: rawProject.schemaVersion ?? 1,
      ...rawProject,
      ui: { ...(rawProject.ui && typeof rawProject.ui === "object" ? rawProject.ui : {}), ...patch }
    };
    const layers = loadEquaxisConfigLayers(resolvedCwd);
    const mergedCandidate = validateEquaxisConfig(
      mergeConfig(
        mergeConfig(mergeConfig(DEFAULT_EQUAXIS_CONFIG, migrateEquaxisConfig(layers.bundled ?? {}) ?? {}), migrateEquaxisConfig(layers.global ?? {}) ?? {}),
        migrateEquaxisConfig(nextProject, projectPath) ?? {}
      ),
      projectPath
    );
    fs.mkdirSync(path.dirname(projectPath), { recursive: true });
    fs.writeFileSync(projectPath, `${JSON.stringify(nextProject, null, 2)}\n`, "utf8");
    return { ok: true, path: projectPath, config: mergedCandidate };
  } catch (error) {
    return { ok: false, path: projectPath, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 渲染 `/tui` 外观快捷开关浮层行数组（供测试与实时渲染共用）。 */
export function renderTuiQuickOverlayLines({ style = "rounded", toolCards = true, themeName = "", externalCount = 0, selectedIndex = 0, message = "", width = 66, theme } = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const styleLabel = style === "minimal" ? t.fg("warning", "极简无框 (minimal)") : t.fg("accent", "标准圆角 (rounded)");
  const rows = [
    { text: `${t.fg("text", "界面视觉风格")} ${t.fg("dim", "(Enter / Space 切换)")}`, rightText: styleLabel },
    { text: `${t.fg("text", "紧凑工具卡片")} ${t.fg("dim", "(toolCards)")}`, rightText: renderTogglePill(Boolean(toolCards), t) },
    { text: `${t.fg("text", "外观与高定主题")} ${t.fg("dim", "(实时预览)")}`, rightText: `${t.fg("accent", themeName || "equaxis-twilight")} ${t.fg("dim", "→")}` }
  ];
  const body = rows.map((row, idx) => renderActiveAnchorRow({ ...row, selected: idx === selectedIndex, width: innerWidth, theme: t }));
  body.push(t.fg("borderMuted", "─".repeat(innerWidth)));
  body.push(fitOverlayWidth(t.fg("dim", `  外部插件：${externalCount} 个 · 修改自动写入 .equaxis/equaxis.json`), innerWidth));
  if (message) body.push(fitOverlayWidth(t.fg("success", `  ${message}`), innerWidth));
  return renderOverlayBox({
    width: safeWidth,
    title: "TUI 外观快捷开关",
    subtitle: "/tui",
    badge: t.fg("muted", style === "minimal" ? "minimal" : "rounded"),
    bodyLines: body,
    footerHint: "↑↓ 选择 · Space/Enter 切换或跳转 · Esc 关闭",
    theme: t
  });
}

/**
 * 弹出 `/tui` 可视化外观快捷开关浮层并即时持久化/热更新。
 * @param {any} ctx
 * @param {any} pi
 * @param {{ getStyle: () => string, getToolCards: () => boolean, externalCount?: number }} state
 * @returns {Promise<string | undefined>}
 */
export async function openTuiQuickOverlay(ctx, pi, state) {
  if (!ctx?.hasUI || typeof ctx.ui?.custom !== "function") return undefined;
  let curStyle = state.getStyle();
  let curToolCards = state.getToolCards();
  const applyPatch = (patch, changedKey) => {
    const res = persistEquaxisUiPatch(ctx.cwd, patch);
    if (!res.ok) {
      ctx.ui.notify(`保存 .equaxis/equaxis.json 失败: ${res.error}`, "error");
      return `保存失败: ${res.error}`;
    }
    pi?.events?.emit?.("equaxis:config-updated", { scope: "project", key: changedKey, value: patch[changedKey.split(".")[1]], config: res.config });
    return "已即时生效并写入 .equaxis/equaxis.json";
  };

  return ctx.ui.custom(
    (tui, theme, kb, done) => {
      let cursor = 0;
      let statusMsg = "";
      const activate = () => {
        if (cursor === 0) {
          curStyle = curStyle === "minimal" ? "rounded" : "minimal";
          statusMsg = applyPatch({ style: curStyle }, "ui.style");
          tui.requestRender();
        } else if (cursor === 1) {
          curToolCards = !curToolCards;
          statusMsg = applyPatch({ toolCards: curToolCards }, "ui.toolCards");
          tui.requestRender();
        } else {
          done("open-theme");
        }
      };
      return {
        invalidate() {},
        handleInput(data) {
          if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || data === "q" || data === "Q") { done(undefined); return; }
          if (kb.matches(data, "tui.select.up") || data === "k") { cursor = (cursor + 2) % 3; tui.requestRender(); return; }
          if (kb.matches(data, "tui.select.down") || data === "j") { cursor = (cursor + 1) % 3; tui.requestRender(); return; }
          if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter") || data === " ") activate();
        },
        render(width) {
          const curTheme = String(ctx.ui.theme?.name ?? "equaxis-twilight");
          return renderTuiQuickOverlayLines({
            style: curStyle,
            toolCards: curToolCards,
            themeName: curTheme,
            externalCount: state.externalCount ?? 0,
            selectedIndex: cursor,
            message: statusMsg,
            width: Math.min(width, 66),
            theme: ctx.ui.theme ?? theme
          });
        }
      };
    },
    { overlay: true, overlayOptions: { anchor: "center", width: 66, maxHeight: "82%" } }
  );
}
