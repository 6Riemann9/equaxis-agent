/**
 * Equaxis 长期记忆与知识库浮层（对齐桌面端 CustomizeView Memory 面板）：
 * - 顶部内嵌 Pi Input 即时关键词检索 + 左栏笔记/Wiki/MEMORY.md 列表 + 右栏正文预览
 * - 支持按 D 一键触发 Dream 整理并在浮层内展示结构化反馈（彻底告别裸 JSON 倾倒）
 * - 严格基于 overlay-frame.mjs 与 Pi 1.8.0 合法 ThemeColor 令牌渲染，<= 360 行
 */
import { Input, fuzzyFilter, matchesKey } from "@earendil-works/pi-tui";
import { defaultThemeAdapter, truncateAnsiWidth, wrapAnsiWidth } from "./equaxis-tui-view.mjs";
import {
  fitOverlayWidth, renderActiveAnchorRow, renderEmptyState,
  renderMetricBadge, renderOverlayBox, renderTwoPaneLayout
} from "./overlay-frame.mjs";

const AREA_META = Object.freeze({
  index: { label: "索引", tone: "accent" },
  wiki: { label: "Wiki", tone: "mdLink" },
  notes: { label: "笔记", tone: "success" }
});

function areaTag(item) {
  if (item?.area === "index" || item?.path === "MEMORY.md") return AREA_META.index;
  if (item?.area === "wiki" || String(item?.path ?? "").startsWith("wiki/")) return AREA_META.wiki;
  return AREA_META.notes;
}

function renderLeftListPane(items, selectedIndex, query, maxRows, width, t) {
  const out = [
    fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("记忆与知识条目")} ${t.fg("dim", `(${items.length})`)}`, width),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width)
  ];
  const rowYs = [];
  if (items.length === 0) {
    const msg = query ? `未找到匹配 "${query}" 的记忆` : "当前工作区尚未沉淀记忆笔记";
    const hint = query ? "按 / 修改检索词或 Esc 清除" : "对话中会自动记录，或按 D 尝试 Dream 整理";
    out.push(...renderEmptyState(msg, hint, width, t));
    return { lines: out, rowYs };
  }
  const windowSize = Math.max(4, maxRows - 2);
  const clampedIdx = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const start = clampedIdx >= windowSize ? Math.min(items.length - windowSize, clampedIdx - windowSize + 1) : 0;
  const slice = items.slice(start, start + windowSize);
  slice.forEach((item, localIdx) => {
    const idx = start + localIdx;
    const tag = areaTag(item);
    const right = item.age?.label ? String(item.age.label) : (typeof item.score === "number" ? `${item.score.toFixed(1)}` : "");
    rowYs.push({ index: idx, relY: out.length });
    out.push(renderActiveAnchorRow({
      text: `${t.fg(tag.tone, `[${tag.label}]`)} ${item.name || item.path || "未命名笔记"}`,
      rightText: t.fg("dim", right),
      selected: idx === clampedIdx,
      width,
      theme: t
    }));
  });
  if (items.length > windowSize) {
    out.push(fitOverlayWidth(t.fg("dim", `  显示 ${start + 1}-${start + slice.length} / ${items.length} 条`), width));
  }
  return { lines: out, rowYs };
}

function renderPreviewPane(item, previewOffset, maxRows, width, t) {
  if (!item) {
    return { lines: renderEmptyState("未选中记忆条目", "使用 ↑↓ 切换左侧列表即可在此预览完整内容", width, t), maxOffset: 0 };
  }
  const tag = areaTag(item);
  const metaParts = [t.fg(tag.tone, `[${item.type || tag.label}]`), t.fg("muted", item.path || ""), item.age?.label ? t.fg("dim", item.age.label) : ""].filter(Boolean);
  const headerLines = [
    fitOverlayWidth(truncateAnsiWidth(t.bold(item.name || item.path || "记忆详情"), width), width),
    fitOverlayWidth(truncateAnsiWidth(metaParts.join(t.fg("dim", " · ")), width), width)
  ];
  if (item.stale && item.warning) {
    headerLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg("warning", `! ${item.warning}`), width), width));
  } else if (item.description && item.description !== item.content) {
    headerLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg("muted", item.description), width), width));
  }
  headerLines.push(fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width));

  const bodyText = String(item.content ?? item.description ?? "(无正文内容)").trim() || "(无正文内容)";
  const wrapped = wrapAnsiWidth(bodyText, Math.max(12, width - 1));
  const bodyBudget = Math.max(3, maxRows - headerLines.length - 1);
  const maxOffset = Math.max(0, wrapped.length - bodyBudget);
  const clamped = Math.max(0, Math.min(previewOffset, maxOffset));
  const visibleBody = wrapped.slice(clamped, clamped + bodyBudget).map((l) => fitOverlayWidth(l, width));
  const pager = wrapped.length > bodyBudget
    ? fitOverlayWidth(t.fg("dim", `正文行 ${clamped + 1}-${clamped + visibleBody.length} / ${wrapped.length}（PgUp/PgDn 翻页）`), width)
    : fitOverlayWidth("", width);
  return { lines: [...headerLines, ...visibleBody, pager], maxOffset };
}

/**
 * 格式化 Dream 整理结果或状态报告为清晰中文摘要（避免向用户倾倒裸 JSON）。
 * @param {object} result
 * @returns {string}
 */
export function formatDreamFeedbackText(result) {
  if (!result || typeof result !== "object") return "Dream 整理状态未知";
  if (result.ran) {
    const s = result.stats ?? {};
    return `✓ Dream 整理完成（扫描会话 ${Number(s.transcriptsScanned ?? s.sessionsScanned ?? 0)} · 更新条目 ${Number(s.actions ?? s.notesUpdated ?? s.filesTouched ?? 0)}）`;
  }
  const map = { memory_not_configured: "记忆子系统未配置", dream_locked: "已有 Dream 任务在后台执行（已加锁）" };
  return `! Dream 未执行：${map[result.skippedReason] ?? result.skippedReason ?? "未满足执行条件"}`;
}

/**
 * 纯函数渲染记忆与知识库圆角浮层（支持双栏与窄屏降级，适配 Pi 1.8.0 Theme）。
 * @param {object} [state]
 */
export function renderMemoryPanelLines({
  status = {}, health = {}, items = [], query = "", selectedIndex = 0, previewOffset = 0,
  width = 86, maxBodyRows = 15, searchFocused = false, inputLines = [],
  dreamBusy = false, feedback = null, theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const backend = status?.backend ?? health?.backend ?? "file";
  const notesCount = Number(status?.notesCount ?? health?.notesCount ?? 0);
  const wikiCount = Number(status?.wikiCount ?? health?.wikiCount ?? 0);
  const entitiesCount = Number(status?.totalEntities ?? health?.totalEntities ?? 0);
  const newSessions = Number(status?.newSessionsSinceDream ?? health?.newSessionsSinceDream ?? 0);
  const warnings = Array.isArray(health?.warnings) ? health.warnings : [];

  const searchBar = inputLines[0] ?? `${t.fg(searchFocused ? "accent" : "muted", "检索>")} ${t.fg("dim", query || "按 / 输入关键词即时检索笔记与 Wiki...")}`;
  const bodyLines = [
    fitOverlayWidth(searchBar, innerWidth),
    fitOverlayWidth([
      renderMetricBadge("后端", backend, backend === "unconfigured" ? "warning" : "success", t),
      renderMetricBadge("笔记", notesCount, "accent", t),
      renderMetricBadge("Wiki", wikiCount, "mdLink", t),
      renderMetricBadge("实体", entitiesCount, "muted", t),
      renderMetricBadge("待整理会话", newSessions, newSessions > 0 ? "warning" : "dim", t)
    ].join(t.fg("dim", " · ")), innerWidth)
  ];
  if (warnings.length > 0) {
    bodyLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg("warning", `⚠ 健康告警: ${warnings.join("；")}`), innerWidth), innerWidth));
  }
  bodyLines.push(fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));

  const bodyStartY = 1 + bodyLines.length;
  const leftWidth = Math.max(24, Math.floor(innerWidth * 0.4));
  const leftView = renderLeftListPane(items, selectedIndex, query, maxBodyRows, safeWidth >= 74 ? leftWidth : innerWidth, t);
  const selectedItem = items[Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1)))] ?? null;
  const rightView = renderPreviewPane(selectedItem, previewOffset, maxBodyRows, safeWidth >= 74 ? innerWidth - leftWidth - 3 : innerWidth, t);
  bodyLines.push(...renderTwoPaneLayout({ width: innerWidth, leftWidth, leftLines: leftView.lines, rightLines: rightView.lines, theme: t }));

  if (dreamBusy) bodyLines.push(fitOverlayWidth(t.fg("accent", "◈ 正在执行 Dream 记忆整合，请稍候…"), innerWidth));
  else if (feedback) bodyLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg(feedback.tone ?? "muted", feedback.text), innerWidth), innerWidth));

  const footerHint = searchFocused
    ? "输入关键词实时检索 · ↑↓ 选条目 · Enter/Tab 返回列表 · Esc 清空"
    : "/ 聚焦检索 · ↑↓ 选条目 · PgUp/PgDn 翻页 · D 一键 Dream 整理 · R 刷新 · Q/Esc 关闭";

  const lines = renderOverlayBox({
    width: safeWidth, title: "Equaxis 记忆与知识库",
    subtitle: status?.lastDreamAt ? `最近整理: ${String(status.lastDreamAt).slice(0, 10)}` : "尚未整理",
    badge: `${notesCount + wikiCount} 篇`, bodyLines, footerHint, theme: t
  });
  const itemRowYs = safeWidth >= 74 ? leftView.rowYs.map((r) => ({ ...r, y: bodyStartY + r.relY })) : [];
  return { lines, searchRowY: 1, itemRowYs, maxPreviewOffset: rightView.maxOffset };
}

/** Memory 交互式居中圆角知识浮层组件。 */
export class MemoryOverlayPanel {
  /** @param {Record<string, any>} [opts] */
  constructor(opts = {}) {
    const { status = {}, health = {}, items = [], theme, done, requestRender, onSearch, onTriggerDream, onRefresh } = opts;
    this.status = status;
    this.health = health;
    this.allItems = Array.isArray(items) ? items : [];
    this.items = [...this.allItems];
    this.theme = theme;
    this.done = done;
    this.requestRender = requestRender;
    this.onSearch = onSearch;
    this.onTriggerDream = onTriggerDream;
    this.onRefresh = onRefresh;
    this.selectedIndex = 0;
    this.previewOffset = 0;
    this.searchFocused = false;
    this.dreamBusy = false;
    this.feedback = null;
    this.searchSeq = 0;
    this.lastLayout = null;
    this.searchInput = new Input({ prompt: "检索> ", placeholder: "输入关键词即时检索（按 / 聚焦）..." });
    this.searchInput.onSubmit = () => { this.searchFocused = false; this.searchInput.focused = false; this.requestRender?.(); };
    this.searchInput.onEscape = () => {
      if (this.searchInput.getValue()) { this.searchInput.setValue(""); void this.applySearch(""); }
      else { this.searchFocused = false; this.searchInput.focused = false; }
      this.requestRender?.();
    };
  }

  async applySearch(query) {
    const trimmed = String(query ?? "").trim();
    const seq = ++this.searchSeq;
    if (!trimmed) {
      this.items = [...this.allItems];
    } else if (typeof this.onSearch === "function") {
      try {
        const hits = await this.onSearch(trimmed);
        if (seq !== this.searchSeq) return;
        const matchedIdx = fuzzyFilter(this.allItems.filter((it) => it.area === "index"), trimmed, (it) => `${it.name} ${it.content ?? ""}`);
        this.items = [...matchedIdx, ...(Array.isArray(hits) ? hits : [])];
      } catch (err) {
        if (seq !== this.searchSeq) return;
        this.feedback = { tone: "error", text: `检索失败: ${err instanceof Error ? err.message : String(err)}` };
        this.items = fuzzyFilter(this.allItems, trimmed, (it) => `${it.name} ${it.path} ${it.description ?? ""}`);
      }
    } else {
      this.items = fuzzyFilter(this.allItems, trimmed, (it) => `${it.name} ${it.path} ${it.description ?? ""} ${it.content ?? ""}`);
    }
    this.selectedIndex = 0;
    this.previewOffset = 0;
    this.requestRender?.();
  }

  async triggerDream() {
    if (this.dreamBusy || typeof this.onTriggerDream !== "function") return;
    this.dreamBusy = true;
    this.feedback = null;
    this.requestRender?.();
    try {
      const res = await this.onTriggerDream();
      if (res?.status) this.status = res.status;
      if (res?.health) this.health = res.health;
      if (Array.isArray(res?.items)) {
        this.allItems = res.items;
        await this.applySearch(this.searchInput.getValue());
      }
      const outcome = res?.outcome ?? res;
      this.feedback = { tone: outcome?.ran ? "success" : "warning", text: formatDreamFeedbackText(outcome) };
    } catch (err) {
      this.feedback = { tone: "error", text: `Dream 整理异常: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      this.dreamBusy = false;
      this.requestRender?.();
    }
  }

  async refresh() {
    if (typeof this.onRefresh !== "function") return;
    try {
      const next = await this.onRefresh();
      if (next?.status) this.status = next.status;
      if (next?.health) this.health = next.health;
      if (Array.isArray(next?.items)) this.allItems = next.items;
      await this.applySearch(this.searchInput.getValue());
      this.feedback = { tone: "success", text: "已刷新记忆索引与健康状态" };
    } catch (err) {
      this.feedback = { tone: "error", text: `刷新失败: ${err instanceof Error ? err.message : String(err)}` };
    }
    this.requestRender?.();
  }

  handleInput(data) {
    if (this.searchFocused) {
      if (matchesKey(data, "up")) { this.selectedIndex = Math.max(0, this.selectedIndex - 1); this.previewOffset = 0; }
      else if (matchesKey(data, "down")) { this.selectedIndex = Math.min(Math.max(0, this.items.length - 1), this.selectedIndex + 1); this.previewOffset = 0; }
      else if (matchesKey(data, "tab")) { this.searchFocused = false; this.searchInput.focused = false; }
      else {
        const before = this.searchInput.getValue();
        this.searchInput.handleInput(data);
        const after = this.searchInput.getValue();
        if (after !== before) void this.applySearch(after);
      }
      this.requestRender?.();
      return;
    }
    if (matchesKey(data, "escape") || data === "q" || data === "Q") { this.done?.(); return; }
    if (data === "/") { this.searchFocused = true; this.searchInput.focused = true; }
    else if (matchesKey(data, "up") || data === "k") { this.selectedIndex = Math.max(0, this.selectedIndex - 1); this.previewOffset = 0; }
    else if (matchesKey(data, "down") || data === "j") { this.selectedIndex = Math.min(Math.max(0, this.items.length - 1), this.selectedIndex + 1); this.previewOffset = 0; }
    else if (matchesKey(data, "pageUp")) { this.previewOffset = Math.max(0, this.previewOffset - 6); }
    else if (matchesKey(data, "pageDown")) { this.previewOffset += 6; }
    else if (data === "d" || data === "D") { void this.triggerDream(); return; }
    else if (data === "r" || data === "R") { void this.refresh(); return; }
    else { return; }
    this.requestRender?.();
  }

  handleMouse(event) {
    if (!event) return undefined;
    if (event.type === "wheel") {
      this.previewOffset = Number(event.wheelDelta ?? 0) < 0 ? Math.max(0, this.previewOffset - 3) : this.previewOffset + 3;
      this.requestRender?.();
      return { handled: true, render: true };
    }
    if ((event.type === "press" || event.type === "click") && event.button === "left" && this.lastLayout) {
      if (event.y === this.lastLayout.searchRowY) {
        this.searchFocused = true;
        this.searchInput.focused = true;
        this.requestRender?.();
        return { handled: true, render: true };
      }
      const hit = this.lastLayout.itemRowYs.find((r) => r.y === event.y);
      if (hit) {
        this.searchFocused = false;
        this.searchInput.focused = false;
        this.selectedIndex = hit.index;
        this.previewOffset = 0;
        this.requestRender?.();
        return { handled: true, render: true };
      }
      return { handled: true };
    }
    return undefined;
  }

  render(width) {
    const safeWidth = Math.max(16, Math.floor(width));
    const layout = renderMemoryPanelLines({
      status: this.status, health: this.health, items: this.items, query: this.searchInput.getValue().trim(),
      selectedIndex: this.selectedIndex, previewOffset: this.previewOffset, width: safeWidth,
      searchFocused: this.searchFocused, inputLines: this.searchInput.render(Math.max(8, safeWidth - 4)),
      dreamBusy: this.dreamBusy, feedback: this.feedback, theme: this.theme
    });
    this.previewOffset = Math.max(0, Math.min(this.previewOffset, layout.maxPreviewOffset));
    this.lastLayout = layout;
    return layout.lines;
  }

  invalidate() {}
}
