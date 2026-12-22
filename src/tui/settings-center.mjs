/**
 * Equaxis CLI 交互式设置中心（桌面同源双栏圆角浮层）：
 * - 7 大中文分组、跨分组实时模糊检索、项目/全局作用域切换与 4 层合并校验
 * - 全类型内联编辑（boolean 切换 / enum 候选列表 / number 微调与输入 / string 原值输入 / array 增删）
 * - 支持鼠标滚轮与点击、零嵌套 ctx.ui.input/editor/select、防锁死 try/finally 与热更新事件通知
 */
import fs from "node:fs";
import path from "node:path";
import { Input, fuzzyFilter, matchesKey } from "@earendil-works/pi-tui";
import {
  CONFIG_SECTIONS,
  buildSettingsSearchHaystack,
  getAtPath,
  matchSettingsSections,
  resolveSectionKeyPath,
  setAtPath
} from "../config-sections.mjs";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfigLayers, mergeConfig, migrateEquaxisConfig, validateEquaxisConfig } from "../equaxis-config.mjs";
import { resolveCliPiAgentDir } from "../cli-subcommands.mjs";
import { defaultThemeAdapter, truncateAnsiWidth, visibleTuiWidth, wrapAnsiWidth } from "./equaxis-tui-view.mjs";
import { fitOverlayWidth, renderActiveAnchorRow, renderEmptyState, renderOverlayBox, renderSourceBadge, renderTabStrip, renderTogglePill, renderTwoPaneLayout } from "./overlay-frame.mjs";

const THINKING_SET = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const FOOTER_HINTS = {
  enum: "↑↓ 选择选项 · Enter/Space 确认 · Esc 取消",
  array: "a 新增 · d/Backspace 删除 · ↑↓ 移动 · Esc 返回",
  input: "Enter 保存 · Esc 取消编辑",
  idle: "↑↓ 选择 · ←→/1-7 切栏 · Enter/Space 编辑 · +/- 调数值 · r 重置 · s 切作用域 · / 搜索 · R 重载 · Q/Esc 退出"
};

/** 深度比较两个 JSON 兼容值是否等价，用于判定配置是否偏离默认值。 */
export const deepEqual = (a, b) => Object.is(a, b) || (typeof a === typeof b && a !== null && b !== null && (
  Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
    : typeof a === "object" && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
));

function readJsonObject(filePath, fallbackOnError = false) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`配置文件 ${filePath} 必须是 JSON 对象`);
    return parsed;
  } catch (err) {
    if (fallbackOnError) return {};
    throw err;
  }
}

/** 计算配置项生效值来源（补齐 equaxis 4 层 bundled 与 Pi settings 2 层）。 */
export function sourceOf(layers, dotPath, file = "equaxis", piSettingsLayers = null) {
  if (file === "settings") {
    if (getAtPath(piSettingsLayers?.project ?? {}, dotPath) !== undefined) return "project";
    return getAtPath(piSettingsLayers?.global ?? {}, dotPath) !== undefined ? "global" : "default";
  }
  if (getAtPath(layers?.project ?? {}, dotPath) !== undefined) return "project";
  if (getAtPath(layers?.global ?? {}, dotPath) !== undefined) return "global";
  return getAtPath(layers?.bundled ?? {}, dotPath) !== undefined ? "bundled" : "default";
}

/** 读取项目与全局两层 Pi settings.json（支持测试注入沙箱路径）。 */
export function loadPiSettingsLayers(cwd, options = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const agentDir = options.agentDir ?? resolveCliPiAgentDir(options.env ?? process.env);
  const eqProjectPath = path.join(resolvedCwd, ".equaxis", "settings.json");
  const legacyProjectPath = path.join(resolvedCwd, ".pi", "settings.json");
  const readProjectPath = options.projectSettingsPath ?? (fs.existsSync(eqProjectPath) ? eqProjectPath : legacyProjectPath);
  const projectPath = options.projectSettingsPath ?? eqProjectPath;
  const primaryGlobalPath = path.join(path.resolve(agentDir), "settings.json");
  const globalPath = options.globalSettingsPath ?? primaryGlobalPath;
  const global = readJsonObject(globalPath, true);
  const project = readJsonObject(readProjectPath, true);
  return { global, project, effective: { ...global, ...project }, globalPath, projectPath, readProjectPath };
}

/** 一次加载设置中心所需的 equaxis 4 层与 Pi settings 2 层视图。 */
export function loadSettingsCenterState(cwd, options = {}) {
  return {
    equaxisLayers: loadEquaxisConfigLayers(cwd, options.globalConfigPath ? { globalConfigPath: options.globalConfigPath } : {}),
    piSettingsLayers: loadPiSettingsLayers(cwd, options)
  };
}

function validateSettingsEntry(dotPath, value) {
  if (value === null || value === undefined) return;
  if (dotPath === "defaultThinkingLevel" && !THINKING_SET.has(String(value))) throw new Error(`defaultThinkingLevel 必须为 ${[...THINKING_SET].join("/")}`);
  if ((dotPath === "defaultProvider" || dotPath === "defaultModel") && (typeof value !== "string" || value.includes("\0"))) throw new Error(`${dotPath} 必须为有效字符串`);
  if (dotPath === "enabledModels" && (!Array.isArray(value) || value.some((x) => typeof x !== "string" || !x.trim() || x.includes("\0")))) throw new Error("enabledModels 必须为非空字符串数组");
}

/** 进程内校验并持久化配置项（equaxis 执行 4 层合并校验，settings 保留其余字段）。 */
export function persistSettingValue({ cwd, scope = "project", section, meta, value, equaxisLayers, piSettingsLayers, options = {} }) {
  const file = meta?.file ?? section?.file ?? "equaxis";
  const dotPath = resolveSectionKeyPath(section, meta);
  const piLayers = piSettingsLayers ?? loadPiSettingsLayers(cwd, options);
  try {
    if (file === "settings") {
      validateSettingsEntry(dotPath, value);
      const targetPath = scope === "global" ? piLayers.globalPath : piLayers.projectPath;
      const seedPath = scope === "global" ? piLayers.globalPath : (fs.existsSync(targetPath) ? targetPath : (piLayers.readProjectPath ?? targetPath));
      const next = setAtPath(readJsonObject(seedPath, false), dotPath, value === null ? undefined : value);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      const nextPi = loadPiSettingsLayers(cwd, { ...options, projectSettingsPath: piLayers.projectPath, globalSettingsPath: piLayers.globalPath });
      return { error: null, file: "settings", dotPath, scope, equaxisLayers, piSettingsLayers: nextPi, effectiveValue: getAtPath(nextPi.effective, dotPath) };
    }
    const nextGlobal = scope === "global" ? setAtPath(equaxisLayers.global ?? {}, dotPath, value === null ? undefined : value) : (equaxisLayers.global ?? {});
    const nextProject = scope === "project" ? setAtPath(equaxisLayers.project ?? {}, dotPath, value === null ? undefined : value) : (equaxisLayers.project ?? {});
    const targetPath = scope === "global" ? equaxisLayers.globalPath : equaxisLayers.projectPath;
    const m1 = mergeConfig(DEFAULT_EQUAXIS_CONFIG, migrateEquaxisConfig(equaxisLayers.bundled ?? {}, equaxisLayers.bundledPath) ?? {});
    const m2 = mergeConfig(m1, migrateEquaxisConfig(nextGlobal ?? {}, equaxisLayers.globalPath) ?? {});
    validateEquaxisConfig(mergeConfig(m2, migrateEquaxisConfig(nextProject ?? {}, equaxisLayers.projectPath) ?? {}), targetPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, `${JSON.stringify((scope === "global" ? nextGlobal : nextProject) ?? {}, null, 2)}\n`, "utf8");
    const gPath = options.globalConfigPath ?? equaxisLayers.globalPath;
    const nextEquaxis = loadEquaxisConfigLayers(cwd, gPath ? { globalConfigPath: gPath } : {});
    return { error: null, file: "equaxis", dotPath, scope, equaxisLayers: nextEquaxis, piSettingsLayers: piLayers, effectiveValue: getAtPath(nextEquaxis.effective, dotPath) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const searchHaystack = buildSettingsSearchHaystack;

/** 生成纯文本摘要（非 TUI 回退输出或调试复用）。 */
export function formatSettingsText(equaxisLayers, piSettingsLayers, sectionId, search) {
  const sections = sectionId ? CONFIG_SECTIONS.filter((s) => s.id === sectionId) : CONFIG_SECTIONS;
  const query = String(search ?? "").trim();
  const fmt = (s, m, withSection) => {
    const file = m.file ?? s.file ?? "equaxis";
    const dp = resolveSectionKeyPath(s, m);
    const val = getAtPath(file === "settings" ? piSettingsLayers.effective : equaxisLayers.effective, dp);
    return `${withSection ? `[${s.titleZh ?? s.label}] ` : "  "}${m.labelZh ?? m.key}: ${JSON.stringify(val)} (${sourceOf(equaxisLayers, dp, file, piSettingsLayers)})`;
  };
  if (query) {
    let hits = sections.flatMap((s) => fuzzyFilter(s.keys, query, (k) => searchHaystack(s, k)).map((m) => fmt(s, m, true)));
    if (hits.length === 0) {
      hits = matchSettingsSections(sections, query).flatMap(({ section, keys }) =>
        keys.map((m) => fmt(section, m, true))
      );
    }
    return hits.length ? hits.join("\n") : `未找到匹配 "${query}" 的配置项`;
  }
  return sections.map((s) => `${s.icon} ${s.titleZh ?? s.label}\n${s.keys.map((m) => fmt(s, m, false)).join("\n")}`).join("\n\n");
}

function formatCompactValue(meta, value, t) {
  if (meta.type === "boolean") return renderTogglePill(Boolean(value), t);
  if (meta.type === "array") {
    const arr = Array.isArray(value) ? value : [];
    return t.fg(arr.length ? "text" : "dim", `[${arr.length}项] ${arr.length ? truncateAnsiWidth(arr.join(", "), 18) : "(空)"}`);
  }
  if (meta.type === "enum" || meta.type === "number") return t.fg("accent", value === undefined || value === "" ? (meta.type === "enum" ? "(默认)" : "(未设)") : String(value));
  const str = value === undefined ? "" : String(value);
  return str === "" ? t.fg("dim", "(空)") : t.fg("text", truncateAnsiWidth(str, 22));
}

const viewportStart = (cursor, total, cap) => (total <= cap ? 0 : Math.max(0, Math.min(cursor - Math.floor(cap / 2), total - cap)));

function makeBoundInput(prompt, placeholder, value, onSubmit, onEscape) {
  const input = new Input({ prompt, placeholder });
  input.focused = true;
  if (value !== undefined) input.setValue(value);
  input.onSubmit = onSubmit;
  input.onEscape = onEscape;
  return input;
}

/** Equaxis 设置中心交互式 Overlay 组件。 */
export class SettingsCenterOverlay {
  constructor(opts = {}) {
    const cwd = opts.cwd ?? process.cwd();
    Object.assign(this, {
      cwd, equaxisLayers: opts.layers ?? opts.equaxisLayers,
      piSettingsLayers: opts.piSettingsLayers ?? loadPiSettingsLayers(cwd, opts.storageOptions),
      theme: opts.theme, done: opts.done ?? (() => {}), requestRender: opts.requestRender ?? (() => {}),
      ui: opts.ui, pi: opts.pi, tui: opts.tui, onReload: opts.onReload,
      storageOptions: opts.storageOptions ?? {}, termRowsOverride: opts.termRows,
      sections: CONFIG_SECTIONS, scope: opts.initialScope === "global" ? "global" : "project",
      selectedSection: Math.max(0, opts.initialSection ? CONFIG_SECTIONS.findIndex((s) => s.id === opts.initialSection) : 0),
      selectedIndex: 0, offset: 0, searchQuery: String(opts.initialSearch ?? ""), searchActive: false,
      searchInput: new Input({ prompt: "/ ", placeholder: "输入关键词搜索全部分组…" }),
      editState: null, pendingReload: false, statusBanner: null, revision: 0, cachedKey: "", cachedLines: [], layout: null
    });
  }

  visibleKeys(section) {
    const keys = section?.keys ?? [];
    const q = this.searchQuery.trim();
    return q ? fuzzyFilter(keys, q, (k) => searchHaystack(section, k)) : keys;
  }

  readEffectiveValue(dotPath, file) { return getAtPath(file === "settings" ? this.piSettingsLayers.effective : this.equaxisLayers.effective, dotPath); }
  invalidate() { this.cachedKey = ""; }
  invalidateAndRender() { this.cachedKey = ""; this.requestRender(); }
  switchSection(idx) { this.selectedSection = Math.max(0, Math.min(this.sections.length - 1, idx)); this.selectedIndex = 0; this.offset = 0; }

  previewTheme(themeValue) {
    try { this.ui?.setTheme?.(themeValue ? String(themeValue) : "equaxis-twilight"); }
    catch { /* catch-ok: 测试桩或不支持动态切肤的终端静默忽略预览异常。 */ }
  }

  syncSearchSectionJump() {
    if (!this.searchQuery.trim() || this.visibleKeys(this.sections[this.selectedSection]).length > 0) return;
    const hitIdx = this.sections.findIndex((s) => this.visibleKeys(s).length > 0);
    if (hitIdx >= 0) this.switchSection(hitIdx);
  }

  toggleScope() {
    this.scope = this.scope === "project" ? "global" : "project";
    this.statusBanner = { tone: "accent", text: this.scope === "project" ? "已切至项目作用域 (.equaxis/equaxis.json)" : "已切至全局作用域 (~/.equaxis/config.json)" };
    this.revision += 1;
    this.invalidateAndRender();
  }

  openSearch() {
    this.searchActive = true;
    this.searchInput.focused = true;
    this.searchInput.setValue(this.searchQuery);
    this.searchInput.onSubmit = (val) => {
      this.searchQuery = String(val ?? "").trim(); this.searchActive = false; this.searchInput.focused = false;
      this.syncSearchSectionJump(); this.invalidateAndRender();
    };
    this.searchInput.onEscape = () => {
      this.searchActive = false; this.searchInput.focused = false;
      if (this.searchQuery) { this.searchQuery = ""; this.selectedIndex = 0; this.offset = 0; }
      this.invalidateAndRender();
    };
    this.invalidateAndRender();
  }

  commitValue(section, meta, nextValue) {
    try {
      const res = persistSettingValue({
        cwd: this.cwd, scope: this.scope, section, meta, value: nextValue,
        equaxisLayers: this.equaxisLayers, piSettingsLayers: this.piSettingsLayers, options: this.storageOptions
      });
      if (res.error) { this.statusBanner = { tone: "error", text: `保存失败 (${meta.labelZh ?? meta.key}): ${res.error}` }; return false; }
      this.equaxisLayers = res.equaxisLayers;
      this.piSettingsLayers = res.piSettingsLayers;
      if (res.dotPath === "ui.theme") this.previewTheme(res.effectiveValue ?? "");
      if (meta.hotReload === false) this.pendingReload = true;
      this.pi?.events?.emit?.("equaxis:config-updated", { scope: this.scope, key: res.dotPath, value: nextValue === null ? res.effectiveValue : nextValue, config: this.equaxisLayers.effective });
      this.statusBanner = { tone: "success", text: `${meta.labelZh ?? meta.key} ${nextValue === null ? "已重置为默认" : "已保存"} [${this.scope === "project" ? "项目" : "全局"}]` };
      return true;
    } finally {
      this.revision += 1; this.invalidateAndRender();
    }
  }

  beginEdit() {
    const section = this.sections[this.selectedSection];
    const meta = this.visibleKeys(section)[this.selectedIndex];
    if (!meta) return;
    const file = meta.file ?? section.file ?? "equaxis";
    const dotPath = resolveSectionKeyPath(section, meta);
    const current = this.readEffectiveValue(dotPath, file);
    if (meta.type === "boolean") return void this.commitValue(section, meta, !Boolean(current));
    if (meta.type === "enum" && meta.options?.length) {
      const originalTheme = dotPath === "ui.theme" ? String(this.ui?.theme?.name ?? "equaxis-twilight") : null;
      this.editState = { kind: "enum", section, meta, dotPath, file, options: meta.options, cursor: Math.max(0, meta.options.indexOf(current ?? "")), originalTheme };
      return this.invalidateAndRender();
    }
    if (meta.type === "array") {
      this.editState = { kind: "array", section, meta, dotPath, file, items: Array.isArray(current) ? current.map(String) : [], cursor: 0, addInput: null };
      return this.invalidateAndRender();
    }
    const ph = meta.type === "number" ? "输入数值 Enter 保存，Esc 取消" : "直接编辑原值（留空 Enter 写入空串），Esc 取消";
    const input = makeBoundInput("✎ ", ph, current === undefined ? "" : String(current), (raw) => this.submitScalarInput(raw), () => { this.editState = null; this.statusBanner = null; this.invalidateAndRender(); });
    this.editState = { kind: "input", valueType: meta.type === "number" ? "number" : "string", section, meta, dotPath, file, input };
    this.invalidateAndRender();
  }

  submitScalarInput(raw) {
    const st = this.editState;
    if (st?.kind !== "input") return;
    try {
      if (st.valueType === "number") {
        const num = String(raw ?? "").trim() ? Number(String(raw).trim()) : NaN;
        if (!Number.isFinite(num)) { this.statusBanner = { tone: "error", text: "请输入有效数字（或 Esc 取消 / 列表按 r 重置默认）" }; return; }
        if (this.commitValue(st.section, st.meta, num)) this.editState = null;
      } else if (this.commitValue(st.section, st.meta, String(raw ?? ""))) this.editState = null;
    } finally { this.invalidateAndRender(); }
  }

  stepNumber(dir) {
    const sec = this.sections[this.selectedSection];
    const meta = this.visibleKeys(sec)[this.selectedIndex];
    if (meta?.type !== "number") return;
    const cur = Number(this.readEffectiveValue(resolveSectionKeyPath(sec, meta), meta.file ?? sec.file ?? "equaxis") ?? meta.min ?? 0);
    const next = Math.max(meta.min ?? -Infinity, Math.min(meta.max ?? Infinity, cur + dir * Number(meta.step ?? 1)));
    this.commitValue(sec, meta, Number(next.toFixed(6)));
  }

  triggerReload() {
    try {
      this.done();
      if (typeof this.onReload === "function") Promise.resolve(this.onReload()).catch((err) => this.ui?.notify?.(`重载失败: ${err instanceof Error ? err.message : String(err)}`, "error"));
      else this.ui?.notify?.("配置已保存，请执行 /reload 应用需要重启的变更", "info");
    } catch (err) {
      this.statusBanner = { tone: "error", text: `重载失败: ${err instanceof Error ? err.message : String(err)}` };
      this.invalidateAndRender();
    }
  }

  handleInput(data) {
    if (this.searchActive) {
      this.searchInput.handleInput(data);
      if (this.searchActive && this.searchInput.getValue() !== this.searchQuery) {
        this.searchQuery = this.searchInput.getValue(); this.selectedIndex = 0; this.offset = 0; this.syncSearchSectionJump();
      }
      return this.invalidateAndRender();
    }
    if (this.editState) return this.handleEditInput(data);
    if (matchesKey(data, "escape") || data === "q" || data === "Q") {
      if (this.searchQuery && matchesKey(data, "escape")) { this.searchQuery = ""; this.selectedIndex = 0; this.offset = 0; return this.invalidateAndRender(); }
      return this.done();
    }
    if (data === "/") return this.openSearch();
    if (data === "s" || data === "S") return this.toggleScope();
    if (data === "R" || matchesKey(data, "shift+r")) return this.triggerReload();
    if (data === "r") { const sec = this.sections[this.selectedSection]; const m = this.visibleKeys(sec)[this.selectedIndex]; if (m) this.commitValue(sec, m, null); return; }
    if (data === "+" || data === "=") return this.stepNumber(1);
    if (data === "-" || data === "_") return this.stepNumber(-1);
    if (matchesKey(data, "enter") || data === " ") return this.beginEdit();

    const len = this.visibleKeys(this.sections[this.selectedSection]).length;
    const clamp = (n) => Math.max(0, Math.min(Math.max(0, len - 1), n));
    if (matchesKey(data, "up") || data === "k") this.selectedIndex = clamp(this.selectedIndex - 1);
    else if (matchesKey(data, "down") || data === "j") this.selectedIndex = clamp(this.selectedIndex + 1);
    else if (matchesKey(data, "left") || data === "h" || matchesKey(data, "shift+tab")) this.switchSection((this.selectedSection - 1 + this.sections.length) % this.sections.length);
    else if (matchesKey(data, "right") || data === "l" || matchesKey(data, "tab")) this.switchSection((this.selectedSection + 1) % this.sections.length);
    else if (matchesKey(data, "pageUp")) this.selectedIndex = clamp(this.selectedIndex - 5);
    else if (matchesKey(data, "pageDown")) this.selectedIndex = clamp(this.selectedIndex + 5);
    else if (matchesKey(data, "home")) this.selectedIndex = 0;
    else if (matchesKey(data, "end")) this.selectedIndex = clamp(len - 1);
    else if (/^[1-7]$/.test(data)) this.switchSection(Number(data) - 1);
    else return;
    this.invalidateAndRender();
  }

  handleEditInput(data) {
    const st = this.editState;
    if (!st) return;
    if (st.kind === "input") { st.input.handleInput(data); return this.invalidateAndRender(); }
    if (st.kind === "enum") {
      if (matchesKey(data, "escape") || data === "q" || data === "Q") { if (st.originalTheme !== null) this.previewTheme(st.originalTheme); this.editState = null; }
      else if (matchesKey(data, "up") || data === "k") { st.cursor = Math.max(0, st.cursor - 1); if (st.dotPath === "ui.theme") this.previewTheme(st.options[st.cursor]); }
      else if (matchesKey(data, "down") || data === "j") { st.cursor = Math.min(st.options.length - 1, st.cursor + 1); if (st.dotPath === "ui.theme") this.previewTheme(st.options[st.cursor]); }
      else if (matchesKey(data, "enter") || data === " ") { if (this.commitValue(st.section, st.meta, st.options[st.cursor])) this.editState = null; }
      else return;
      return this.invalidateAndRender();
    }
    if (st.kind === "array") {
      if (st.addInput) { st.addInput.handleInput(data); return this.invalidateAndRender(); }
      if (matchesKey(data, "escape") || data === "q" || data === "Q") { this.editState = null; this.statusBanner = null; }
      else if (matchesKey(data, "up") || data === "k") st.cursor = Math.max(0, st.cursor - 1);
      else if (matchesKey(data, "down") || data === "j") st.cursor = Math.min(Math.max(0, st.items.length - 1), st.cursor + 1);
      else if (data === "a" || data === "A" || matchesKey(data, "enter")) {
        st.addInput = makeBoundInput("+ 新增: ", "输入条目后 Enter 追加，Esc 取消", "", (raw) => {
          const item = String(raw ?? "").trim();
          if (!item) { this.statusBanner = { tone: "error", text: "新增条目不能为空" }; return; }
          const nextItems = [...st.items, item];
          if (this.commitValue(st.section, st.meta, nextItems)) { st.items = nextItems; st.cursor = nextItems.length - 1; st.addInput = null; }
        }, () => { st.addInput = null; this.statusBanner = null; this.invalidateAndRender(); });
      } else if ((data === "d" || data === "D" || matchesKey(data, "backspace") || matchesKey(data, "delete")) && st.items.length > 0) {
        const nextItems = st.items.filter((_, idx) => idx !== st.cursor);
        if (this.commitValue(st.section, st.meta, nextItems)) { st.items = nextItems; st.cursor = Math.max(0, Math.min(st.cursor, nextItems.length - 1)); }
      } else return;
      this.invalidateAndRender();
    }
  }

  handleMouse(event) {
    if (!event) return undefined;
    const ret = (render = true) => ({ handled: true, focus: true, render });
    if (event.type === "wheel") {
      const step = Number(event.wheelDelta ?? 0) < 0 ? -1 : Number(event.wheelDelta ?? 0) > 0 ? 1 : 0;
      if (!step) return undefined;
      const clampStep = (cur, len) => Math.max(0, Math.min(Math.max(0, len - 1), cur + step));
      if (this.editState?.kind === "enum") {
        this.editState.cursor = clampStep(this.editState.cursor, this.editState.options.length);
        if (this.editState.dotPath === "ui.theme") this.previewTheme(this.editState.options[this.editState.cursor]);
      } else if (this.editState?.kind === "array") this.editState.cursor = clampStep(this.editState.cursor, this.editState.items.length);
      else if (!this.searchActive && !this.editState) this.selectedIndex = clampStep(this.selectedIndex, this.visibleKeys(this.sections[this.selectedSection]).length);
      this.invalidateAndRender();
      return { handled: true, render: true };
    }
    if ((event.type !== "press" && event.type !== "click") || event.button !== "left" || !this.layout) return undefined;
    const { y, x } = event, lay = this.layout;
    if (y === lay.topBarRow) { if (x <= lay.scopeEndX) this.toggleScope(); else this.openSearch(); return ret(); }
    if (lay.leftSectionRows.has(y) && (lay.splitX === null || x < lay.splitX)) {
      this.editState = null; this.searchActive = false; this.searchInput.focused = false;
      this.switchSection(lay.leftSectionRows.get(y)); this.invalidateAndRender(); return ret();
    }
    if (this.editState?.kind === "enum" && lay.enumOptionRows.has(y)) {
      const i = lay.enumOptionRows.get(y), confirm = this.editState.cursor === i || (event.clickCount ?? 1) >= 2;
      this.editState.cursor = i;
      if (this.editState.dotPath === "ui.theme") this.previewTheme(this.editState.options[i]);
      if (confirm && this.commitValue(this.editState.section, this.editState.meta, this.editState.options[i])) this.editState = null;
      this.invalidateAndRender(); return ret();
    }
    if (this.editState?.kind === "array" && lay.arrayItemRows.has(y)) {
      this.editState.cursor = lay.arrayItemRows.get(y); this.invalidateAndRender(); return ret();
    }
    if (!this.editState && lay.rightItemRows.has(y) && (lay.splitX === null || x > lay.splitX)) {
      const idx = lay.rightItemRows.get(y);
      if (this.selectedIndex === idx) this.beginEdit(); else { this.selectedIndex = idx; this.invalidateAndRender(); }
      return ret();
    }
    return ret(false);
  }

  render(width) {
    const safeWidth = Math.max(40, Math.floor(width));
    const termRows = Math.max(18, Math.floor(Number(this.termRowsOverride ?? this.tui?.terminal?.rows ?? 30)));
    const st = this.editState;
    const editSig = st ? `${st.kind}:${st.cursor ?? ""}:${st.input?.getValue() ?? ""}:${st.addInput?.getValue() ?? ""}:${(st.items ?? []).length}` : "";
    const cacheSig = [safeWidth, termRows, this.scope, this.selectedSection, this.selectedIndex, this.offset, this.searchActive, this.searchQuery, this.searchInput.getValue(), editSig, this.pendingReload, this.statusBanner?.text ?? "", this.revision, this.theme?.name ?? this.ui?.theme?.name ?? ""].join("|");
    if (this.cachedKey === cacheSig && this.cachedLines.length > 0) return this.cachedLines;

    const t = defaultThemeAdapter(this.theme ?? this.ui?.theme), innerWidth = Math.max(32, safeWidth - 4), maxBodyLines = Math.max(12, Math.floor(termRows * 0.86) - 4);
    const layout = { topBarRow: 1, scopeEndX: 28, splitX: null, leftSectionRows: new Map(), rightItemRows: new Map(), enumOptionRows: new Map(), arrayItemRows: new Map() };
    const scopeLabel = innerWidth >= 60 ? (this.scope === "project" ? "作用域: 项目 (.equaxis/equaxis.json)" : "作用域: 全局 (~/.equaxis/config.json)") : (this.scope === "project" ? "项目" : "全局");
    const scopePill = t.fg(this.scope === "project" ? "accent" : "mdLink", `[${scopeLabel}]`);
    layout.scopeEndX = 2 + visibleTuiWidth(scopePill) + 1;
    const searchGap = Math.max(12, innerWidth - visibleTuiWidth(scopePill) - 2);
    const searchSlot = this.searchActive ? (this.searchInput.render(searchGap)[0] ?? "")
      : this.searchQuery ? t.fg("warning", `[过滤: ${this.searchQuery} · Esc 清除]`) : t.fg("dim", "[ / 搜索全部分组 ]");

    const bodyLines = [fitOverlayWidth(`${scopePill}  ${searchSlot}`, innerWidth)];
    if (this.pendingReload || this.statusBanner) {
      const msg = this.statusBanner ? t.fg(this.statusBanner.tone === "error" ? "error" : this.statusBanner.tone === "success" ? "success" : "accent", this.statusBanner.text) : "";
      const reloadMsg = this.pendingReload ? t.fg("warning", "⚠ 含需重启生效项，按 R 触发 ctx.reload()") : "";
      bodyLines.push(fitOverlayWidth([msg, reloadMsg].filter(Boolean).join(t.fg("dim", " · ")), innerWidth));
    }
    bodyLines.push(t.fg("borderMuted", "─".repeat(innerWidth)));

    const twoPaneTopRow = 1 + bodyLines.length, paneBudget = Math.max(8, maxBodyLines - bodyLines.length), wide = innerWidth >= 72, leftWidth = 22;
    if (wide) layout.splitX = 2 + leftWidth;
    const counts = this.sections.map((s) => ({ s, hits: this.visibleKeys(s).length }));
    const leftLines = wide
      ? [t.fg("muted", t.bold("  配置分组 (1-7)")), ...counts.map(({ s, hits }, idx) => {
          layout.leftSectionRows.set(twoPaneTopRow + 1 + idx, idx);
          return renderActiveAnchorRow({ text: `${idx + 1}.${s.titleZh ?? s.label}`, rightText: t.fg(hits > 0 ? "muted" : "dim", this.searchQuery.trim() ? `(${hits})` : `${s.keys.length}`), selected: idx === this.selectedSection, width: leftWidth, theme: t });
        })]
      : [renderTabStrip({ tabs: counts.map(({ s, hits }) => ({ id: s.id, label: s.titleZh ?? s.label, count: this.searchQuery.trim() ? hits : undefined })), activeId: this.sections[this.selectedSection].id, width: innerWidth, theme: t })];

    const section = this.sections[this.selectedSection], keys = this.visibleKeys(section);
    this.selectedIndex = keys.length ? Math.max(0, Math.min(keys.length - 1, this.selectedIndex)) : 0;
    const rightWidth = wide ? innerWidth - leftWidth - 3 : innerWidth, rightOffsetY = wide ? twoPaneTopRow : twoPaneTopRow + leftLines.length + 1;
    const rightBudget = wide ? paneBudget : Math.max(7, paneBudget - leftLines.length - 1);
    bodyLines.push(...renderTwoPaneLayout({ width: innerWidth, leftWidth, leftLines, rightLines: this.renderRightPane(section, keys, rightWidth, rightBudget, rightOffsetY, layout, t), theme: t }));

    const out = renderOverlayBox({
      width: safeWidth, title: "Equaxis 设置中心", subtitle: `${section.icon} ${section.titleZh ?? section.label}`,
      badge: renderSourceBadge(this.scope, t), bodyLines, footerHint: FOOTER_HINTS[st?.kind ?? "idle"], theme: t
    }).map((line) => truncateAnsiWidth(line, safeWidth));
    this.layout = layout; this.cachedKey = cacheSig; this.cachedLines = out;
    return out;
  }

  renderRightPane(section, keys, width, budget, baseRowY, layout, t) {
    const detailLines = this.renderDetailBlock(section, keys[this.selectedIndex] ?? null, width, t);
    const headerLine = fitOverlayWidth(`${t.fg("accent", t.bold(section.titleZh ?? section.label))}  ${t.fg("dim", section.subtitleZh ?? "")}`, width);
    const listBudget = Math.max(3, budget - 1 - detailLines.length), mainLines = [], st = this.editState;

    if (st?.kind === "enum") {
      mainLines.push(fitOverlayWidth(t.fg("accent", `选择 ${st.meta.labelZh ?? st.meta.key} (${st.dotPath})：`), width));
      const curVal = this.readEffectiveValue(st.dotPath, st.file), cap = Math.max(1, listBudget - 1), start = viewportStart(st.cursor, st.options.length, cap);
      st.options.slice(start, start + cap).forEach((opt, rel) => {
        const i = start + rel;
        layout.enumOptionRows.set(baseRowY + 1 + mainLines.length, i);
        mainLines.push(renderActiveAnchorRow({ text: `${opt === (curVal ?? "") ? t.fg("success", "✓ ") : "  "}${opt === "" ? "(默认空)" : opt}`, rightText: st.meta.optionLabels?.[opt] ? t.fg("muted", st.meta.optionLabels[opt]) : "", selected: i === st.cursor, width, theme: t }));
      });
    } else if (st?.kind === "array") {
      mainLines.push(fitOverlayWidth(t.fg("accent", `列表编辑 ${st.meta.labelZh ?? st.meta.key} (${st.items.length} 项)：`), width));
      const cap = Math.max(1, listBudget - (st.addInput ? 2 : 1));
      if (!st.items.length) mainLines.push(...renderEmptyState("当前列表为空", "按 a 新增条目 · Esc 返回", width, t).slice(0, cap));
      else {
        const start = viewportStart(st.cursor, st.items.length, cap);
        st.items.slice(start, start + cap).forEach((item, rel) => {
          const idx = start + rel;
          layout.arrayItemRows.set(baseRowY + 1 + mainLines.length, idx);
          mainLines.push(renderActiveAnchorRow({ text: `${idx + 1}. ${item}`, selected: idx === st.cursor, width, theme: t }));
        });
      }
      if (st.addInput) mainLines.push(fitOverlayWidth(st.addInput.render(width)[0] ?? "", width));
    } else if (!keys.length) {
      mainLines.push(...renderEmptyState("当前分组未命中搜索词", "按 ←→ 切换其他高亮分组或 Esc 清除过滤", width, t));
    } else {
      this.offset = Math.max(0, Math.min(this.offset, Math.max(0, keys.length - listBudget)));
      if (this.selectedIndex < this.offset) this.offset = this.selectedIndex;
      else if (this.selectedIndex >= this.offset + listBudget) this.offset = this.selectedIndex - listBudget + 1;
      keys.slice(this.offset, this.offset + listBudget).forEach((meta, rel) => {
        const idx = this.offset + rel, file = meta.file ?? section.file ?? "equaxis", dotPath = resolveSectionKeyPath(section, meta);
        layout.rightItemRows.set(baseRowY + 1 + mainLines.length, idx);
        if (st?.kind === "input" && idx === this.selectedIndex) { mainLines.push(fitOverlayWidth(`▎ ${st.input.render(Math.max(12, width - 2))[0] ?? ""}`, width)); return; }
        const tags = `${file === "settings" ? ` ${renderSourceBadge("settings", t)}` : ""}${meta.hotReload === false ? t.fg("warning", " ↻") : ""}`;
        mainLines.push(renderActiveAnchorRow({
          text: `${meta.labelZh ?? meta.key}${tags}`,
          rightText: `${formatCompactValue(meta, this.readEffectiveValue(dotPath, file), t)} ${renderSourceBadge(sourceOf(this.equaxisLayers, dotPath, file, this.piSettingsLayers), t)}`,
          selected: idx === this.selectedIndex, width, theme: t
        }));
      });
    }
    while (mainLines.length < listBudget) mainLines.push(" ".repeat(width));
    return [headerLine, ...mainLines.slice(0, listBudget), ...detailLines];
  }

  renderDetailBlock(section, meta, width, t) {
    const sep = t.fg("borderMuted", "─".repeat(width));
    if (!meta) return [sep, fitOverlayWidth(t.fg("dim", "未选中配置项"), width)];
    const file = meta.file ?? section.file ?? "equaxis", dotPath = resolveSectionKeyPath(section, meta), val = this.readEffectiveValue(dotPath, file);
    const defVal = file === "settings" ? undefined : getAtPath(this.equaxisLayers.defaults, dotPath), src = sourceOf(this.equaxisLayers, dotPath, file, this.piSettingsLayers);
    const reloadBadge = meta.hotReload === false ? t.fg("warning", "需按 R 重载") : t.fg("success", "热重载生效");
    const head = fitOverlayWidth(`${t.bold(meta.labelZh ?? meta.key)}  ${t.fg("dim", `${dotPath} · ${file === "settings" ? "settings.json" : "equaxis.json"}`)}  ${reloadBadge}`, width);
    const descRows = wrapAnsiWidth(meta.descriptionZh ?? meta.description ?? "", Math.max(16, width - 1)).slice(0, 2).map((l) => fitOverlayWidth(t.fg("muted", l), width));
    while (descRows.length < 2) descRows.push(" ".repeat(width));
    const extra = [`来源:${src}`];
    if (meta.type === "enum" && meta.optionLabels?.[val ?? ""]) extra.push(meta.optionLabels[val ?? ""]);
    if (meta.type === "number") extra.push(`范围 ${meta.min ?? "-∞"}..${meta.max ?? "+∞"} 步长 ${meta.step ?? 1}`);
    if (defVal !== undefined && !deepEqual(val, defVal)) extra.push(`默认:${JSON.stringify(defVal)}`);
    return [sep, head, ...descRows, fitOverlayWidth(t.fg("dim", extra.join(" · ")), width)];
  }
}

/** 工厂函数：创建 Equaxis 设置中心浮层实例。 */
export function createSettingsCenter(options) {
  return new SettingsCenterOverlay(options);
}
