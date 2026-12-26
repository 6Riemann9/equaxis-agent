/**
 * Equaxis CLI/TUI 交互式会话全文检索面板（/search）：
 * - 检索逻辑委托 `session-search-store.mjs`（SQLite FTS5 trigram 优先 + JSONL 安全扫描降级）
 * - 提供圆角双栏/窄屏堆叠交互浮层、实时 Input 搜索框、会话切换及非 TUI 文本回退
 */
import { Input, matchesKey } from "@earendil-works/pi-tui";
import { defaultThemeAdapter, formatTuiDirectory, truncateAnsiWidth, wrapAnsiWidth } from "./equaxis-tui-view.mjs";
import {
  fitOverlayWidth,
  renderActiveAnchorRow,
  renderEmptyState,
  renderMetricBadge,
  renderOverlayBox,
  renderTwoPaneLayout
} from "./overlay-frame.mjs";
import {
  extractSearchSnippet,
  parseSessionJsonlRecord,
  searchSessions,
  syncJsonlSessionsToSqlite
} from "./session-search-store.mjs";

export { extractSearchSnippet, parseSessionJsonlRecord, searchSessions, syncJsonlSessionsToSqlite };

/** 非 TUI 文本回退：格式化会话检索结果列表。 */
export function formatSessionSearchText(searchRes, query = "") {
  const results = Array.isArray(searchRes?.results) ? searchRes.results : [];
  const head = query ? `会话全文检索 "${query}"` : "最近历史会话";
  if (results.length === 0) {
    return `${head}：未找到匹配会话（后端=${searchRes?.backend ?? "jsonl-scan"}）。`;
  }
  const lines = results.map((item, idx) => {
    const curTag = item.isCurrent ? " [当前]" : "";
    const dir = item.cwd ? formatTuiDirectory(item.cwd) : "~";
    const dateStr = String(item.modifiedAt ?? "").slice(0, 10);
    return `${idx + 1}. ${item.name}${curTag} (${item.messageCount ?? 0} 条 · ${dateStr} · ${dir})\n   命中[${item.matchedField}]: ${item.snippet}`;
  });
  return [`${head}（命中 ${results.length} 条 · 后端=${searchRes?.backend ?? "jsonl-scan"}）：`, ...lines].join("\n");
}

function renderHitListPane(results, selectedIndex, query, maxRows, width, t) {
  const out = [
    fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("匹配会话列表")} ${t.fg("dim", `(${results.length})`)}`, width),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width)
  ];
  const rowYs = [];
  if (results.length === 0) {
    out.push(...renderEmptyState(query ? `未匹配 "${query}"` : "暂无已索引会话", "按 / 修改关键词或 C 切换项目范围", width, t));
    return { lines: out, rowYs };
  }
  const win = Math.max(3, maxRows - 2);
  const clamped = Math.max(0, Math.min(selectedIndex, results.length - 1));
  const start = clamped >= win ? Math.min(results.length - win, clamped - win + 1) : 0;
  const slice = results.slice(start, start + win);
  slice.forEach((item, localIdx) => {
    const idx = start + localIdx;
    const tag = item.isCurrent ? t.fg("accent", "● ") : "";
    const titleBudget = Math.max(8, width - 15);
    rowYs.push({ index: idx, relY: out.length });
    out.push(
      renderActiveAnchorRow({
        text: `${tag}${truncateAnsiWidth(item.name || item.id, titleBudget)}`,
        rightText: t.fg("dim", `${item.messageCount ?? 0}条`),
        selected: idx === clamped,
        width,
        theme: t
      })
    );
  });
  return { lines: out, rowYs };
}

function renderHitDetailPane(item, previewOffset, maxRows, width, t) {
  if (!item) {
    return { lines: renderEmptyState("未选中会话", "输入关键词即时检索会话标题与消息正文", width, t), maxOffset: 0 };
  }
  const header = [
    fitOverlayWidth(truncateAnsiWidth(t.bold(item.name || item.id), width), width),
    fitOverlayWidth(truncateAnsiWidth(`${t.fg("muted", formatTuiDirectory(item.cwd || "."))} · ${t.fg("dim", String(item.modifiedAt ?? "").slice(0, 10))}`, width), width),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width)
  ];
  const bodyRaw = [
    `会话 ID: ${item.id}`,
    `命中字段: ${item.matchedField ?? "searchText"} · 消息数: ${item.messageCount ?? 0}`,
    "",
    "命中上下文：",
    item.snippet || item.firstMessage || "(无摘要)",
    "",
    `路径: ${item.path}`
  ].join("\n");
  const wrapped = wrapAnsiWidth(bodyRaw, Math.max(12, width - 1));
  const budget = Math.max(3, maxRows - header.length - 1);
  const maxOffset = Math.max(0, wrapped.length - budget);
  const clamped = Math.max(0, Math.min(previewOffset, maxOffset));
  const visible = wrapped.slice(clamped, clamped + budget).map((l) => fitOverlayWidth(l, width));
  const pager = wrapped.length > budget ? fitOverlayWidth(t.fg("dim", `行 ${clamped + 1}-${clamped + visible.length}/${wrapped.length}`), width) : fitOverlayWidth("", width);
  return { lines: [...header, ...visible, pager], maxOffset };
}

/** 纯函数渲染会话全文检索面板（兼容 68–80 列及宽屏双栏）。 */
export function renderSessionSearchPanelLines({
  results = [],
  query = "",
  selectedIndex = 0,
  previewOffset = 0,
  onlyCurrentCwd = false,
  backend = "jsonl-scan",
  searchFocused = true,
  inputLines = [],
  feedback = null,
  width = 84,
  maxBodyRows = 13,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const wide = safeWidth >= 76;

  const searchBar = inputLines[0] ?? `${t.fg(searchFocused ? "accent" : "muted", "⌕ ")} ${t.fg("dim", query || "输入关键词检索历史会话...")}`;
  const bodyLines = [
    fitOverlayWidth(searchBar, innerWidth),
    fitOverlayWidth(
      [
        renderMetricBadge("命中", results.length, "accent", t),
        renderMetricBadge("范围", onlyCurrentCwd ? "当前项目" : "全部项目", onlyCurrentCwd ? "warning" : "mdLink", t),
        renderMetricBadge("引擎", backend === "sqlite-fts5" ? "FTS5" : "JSONL", backend === "sqlite-fts5" ? "success" : "muted", t)
      ].join(t.fg("dim", " · ")),
      innerWidth
    ),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth)
  ];

  const bodyStartY = 1 + bodyLines.length;
  const leftWidth = Math.max(24, Math.floor(innerWidth * 0.43));
  const leftView = renderHitListPane(results, selectedIndex, query, wide ? maxBodyRows : 5, wide ? leftWidth : innerWidth, t);
  const current = results[Math.max(0, Math.min(selectedIndex, Math.max(0, results.length - 1)))] ?? null;
  const detailView = renderHitDetailPane(current, previewOffset, wide ? maxBodyRows : Math.max(5, maxBodyRows - leftView.lines.length), wide ? innerWidth - leftWidth - 3 : innerWidth, t);
  bodyLines.push(...renderTwoPaneLayout({ width: innerWidth, leftWidth, leftLines: leftView.lines, rightLines: detailView.lines, theme: t }));

  if (feedback) bodyLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg(feedback.tone ?? "muted", feedback.text), innerWidth), innerWidth));

  const footerHint = searchFocused
    ? "输入即时检索 · ↑↓ 选会话 · Enter 切换会话 · Tab 切回列表 · Esc 退出"
    : "/ 聚焦检索 · ↑↓ 选会话 · C 切项目范围 · Enter 切换 · Q/Esc 关闭";

  const lines = renderOverlayBox({
    width: safeWidth,
    title: "Equaxis 会话全文检索",
    subtitle: "/search",
    badge: `${results.length} 条`,
    bodyLines,
    footerHint,
    theme: t
  }).map((line) => truncateAnsiWidth(line, safeWidth));

  return { lines, itemRowYs: wide ? leftView.rowYs.map((r) => ({ ...r, y: bodyStartY + r.relY })) : [], maxPreviewOffset: detailView.maxOffset };
}

/** 交互式会话全文检索居中浮层组件。 */
export class SessionSearchOverlayPanel {
  /** @param {Record<string, any>} [opts] */
  constructor(opts = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.onlyCurrentCwd = Boolean(opts.onlyCurrentCwd);
    this.searchOpts = opts.searchOpts ?? {};
    this.theme = opts.theme;
    this.done = opts.done;
    this.requestRender = opts.requestRender;
    this.onSearch = opts.onSearch ?? ((q, scopeOnlyCwd) => searchSessions({ ...this.searchOpts, query: q, cwd: this.cwd, onlyCurrentCwd: scopeOnlyCwd }));
    this.searchInput = new Input({ prompt: "⌕ ", placeholder: "输入关键词检索消息/标题/路径…" });
    this.searchFocused = true;
    this.searchInput.focused = true;
    if (opts.initialQuery) this.searchInput.setValue(String(opts.initialQuery));
    const initial = this.onSearch(this.searchInput.getValue(), this.onlyCurrentCwd);
    this.results = initial?.results ?? [];
    this.backend = initial?.backend ?? "jsonl-scan";
    this.selectedIndex = 0;
    this.previewOffset = 0;
    this.feedback = null;
    this.lastLayout = null;
  }

  runQuery(q) {
    const res = this.onSearch(q, this.onlyCurrentCwd);
    this.results = res?.results ?? [];
    this.backend = res?.backend ?? this.backend;
    this.selectedIndex = 0;
    this.previewOffset = 0;
    this.requestRender?.();
  }

  handleInput(data) {
    if (this.searchFocused) {
      if (matchesKey(data, "escape")) {
        if (this.searchInput.getValue()) { this.searchInput.setValue(""); this.runQuery(""); }
        else this.done?.(undefined);
        return;
      }
      if (matchesKey(data, "enter")) {
        const picked = this.results[this.selectedIndex];
        this.done?.(picked ? { action: "open", session: picked } : undefined);
        return;
      }
      if (matchesKey(data, "up")) { this.selectedIndex = Math.max(0, this.selectedIndex - 1); this.previewOffset = 0; this.requestRender?.(); return; }
      if (matchesKey(data, "down")) { this.selectedIndex = Math.min(Math.max(0, this.results.length - 1), this.selectedIndex + 1); this.previewOffset = 0; this.requestRender?.(); return; }
      if (matchesKey(data, "tab")) { this.searchFocused = false; this.searchInput.focused = false; this.requestRender?.(); return; }
      const before = this.searchInput.getValue();
      this.searchInput.handleInput(data);
      const after = this.searchInput.getValue();
      if (after !== before) this.runQuery(after);
      else this.requestRender?.();
      return;
    }

    if (matchesKey(data, "escape") || data === "q" || data === "Q") { this.done?.(undefined); return; }
    if (data === "/") { this.searchFocused = true; this.searchInput.focused = true; }
    else if (data === "c" || data === "C") {
      this.onlyCurrentCwd = !this.onlyCurrentCwd;
      this.runQuery(this.searchInput.getValue());
      return;
    } else if (matchesKey(data, "up") || data === "k") { this.selectedIndex = Math.max(0, this.selectedIndex - 1); this.previewOffset = 0; }
    else if (matchesKey(data, "down") || data === "j") { this.selectedIndex = Math.min(Math.max(0, this.results.length - 1), this.selectedIndex + 1); this.previewOffset = 0; }
    else if (matchesKey(data, "pageUp")) { this.previewOffset = Math.max(0, this.previewOffset - 6); }
    else if (matchesKey(data, "pageDown")) { this.previewOffset += 6; }
    else if (matchesKey(data, "enter")) {
      const picked = this.results[this.selectedIndex];
      this.done?.(picked ? { action: "open", session: picked } : undefined);
      return;
    } else { return; }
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
    const layout = renderSessionSearchPanelLines({
      results: this.results,
      query: this.searchInput.getValue(),
      selectedIndex: this.selectedIndex,
      previewOffset: this.previewOffset,
      onlyCurrentCwd: this.onlyCurrentCwd,
      backend: this.backend,
      searchFocused: this.searchFocused,
      inputLines: this.searchInput.render(Math.max(8, safeWidth - 4)),
      feedback: this.feedback,
      width: safeWidth,
      theme: this.theme
    });
    this.previewOffset = Math.max(0, Math.min(this.previewOffset, layout.maxPreviewOffset));
    this.lastLayout = layout;
    return layout.lines;
  }

  invalidate() {}
}

/** 打开交互式 `/search` 全文检索浮层，并在选中历史会话时尝试切换。 */
export async function openSessionSearchOverlay(ctx, options = {}) {
  if (!ctx?.hasUI || typeof ctx.ui?.custom !== "function") return undefined;
  const cwd = options.cwd ?? ctx.cwd ?? process.cwd();
  const picked = await ctx.ui.custom(
    (tui, theme, _kb, done) =>
      new SessionSearchOverlayPanel({
        cwd,
        initialQuery: options.initialQuery ?? "",
        onlyCurrentCwd: Boolean(options.onlyCurrentCwd),
        searchOpts: { ...options, sessionManager: ctx.sessionManager },
        theme: ctx.ui.theme ?? theme,
        done,
        requestRender: () => tui.requestRender()
      }),
    { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 68, maxHeight: "86%" } }
  );
  if (picked?.action === "open" && picked.session) {
    const target = picked.session;
    if (!target.isCurrent && target.path && !String(target.path).startsWith("(内存会话:") && typeof ctx.switchSession === "function") {
      const sw = await ctx.switchSession(target.path);
      if (!sw?.cancelled) ctx.ui?.notify?.(`已切换至会话：${target.name}`, "info");
    } else {
      ctx.ui?.notify?.(`已定位会话：${target.name} (${target.path})`, "info");
    }
  }
  return picked;
}

/**
 * `/search` 命令统一入口（支持 TUI 交互浮层与非 TUI 检索输出）。
 * @param {string} rawArgs
 * @param {any} ctx
 * @param {Record<string, any>} [options]
 */
export async function handleSearchCommand(rawArgs, ctx, options = {}) {
  const tokens = String(rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  let jsonMode = false;
  let onlyCurrentCwd = false;
  const terms = [];
  for (const tok of tokens) {
    if (tok === "--json") jsonMode = true;
    else if (tok === "--cwd" || tok === "--local") onlyCurrentCwd = true;
    else if (tok === "--all") onlyCurrentCwd = false;
    else terms.push(tok);
  }
  const query = terms.join(" ");
  if (!jsonMode && ctx?.mode === "tui" && ctx?.hasUI && typeof ctx.ui?.custom === "function") {
    await openSessionSearchOverlay(ctx, { ...options, initialQuery: query, onlyCurrentCwd });
    return;
  }
  const res = searchSessions({
    ...options,
    query,
    cwd: options.cwd ?? ctx?.cwd ?? process.cwd(),
    onlyCurrentCwd,
    sessionManager: ctx?.sessionManager
  });
  ctx?.ui?.notify?.(jsonMode ? JSON.stringify(res, null, 2) : formatSessionSearchText(res, query), "info");
}
