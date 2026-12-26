/**
 * Equaxis CLI/TUI 检查点时间线与安全回滚面板（/rewind）：
 * - 复用 `src/checkpoint-manager.mjs` 的双后端能力（Shadow Git 优先，自动兼容 workspace-guard）
 * - 提供时间线列表、Unified Diff 摘要预览（含脱敏防护）与 dryRun 二次确认回滚交互
 * - 兼容 68–80 列窄终端自动降级布局及非 TUI 文本回退
 */
import { matchesKey } from "@earendil-works/pi-tui";
import { redactSecretText } from "#protocol/secrets";
import { diffTurnCheckpoint, listTurnCheckpoints, restoreTurnCheckpoint } from "../checkpoint-manager.mjs";
import { defaultThemeAdapter, truncateAnsiWidth, visibleTuiWidth, wrapAnsiWidth } from "./equaxis-tui-view.mjs";
import {
  fitOverlayWidth,
  renderActiveAnchorRow,
  renderEmptyState,
  renderMetricBadge,
  renderOverlayBox,
  renderTwoPaneLayout
} from "./overlay-frame.mjs";

function formatCheckpointTime(iso) {
  const raw = String(iso ?? "");
  const tIdx = raw.indexOf("T");
  if (tIdx !== -1) return raw.slice(0, 10) + " " + raw.slice(tIdx + 1, tIdx + 9);
  return raw.slice(0, 19) || "未知时间";
}

function formatShortClock(iso) {
  const raw = String(iso ?? "");
  const tIdx = raw.indexOf("T");
  if (tIdx !== -1) return raw.slice(tIdx + 1, tIdx + 9);
  return raw.slice(0, 8) || "--:--:--";
}

function compareByCreatedDesc(a, b) {
  const tCmp = String(b?.createdAt ?? "").localeCompare(String(a?.createdAt ?? ""));
  if (tCmp !== 0) return tCmp;
  return String(b?.id ?? "").localeCompare(String(a?.id ?? ""));
}

/**
 * 加载工作区检查点时间线（同时兼容 Shadow Git 回合快照与 workspace-guard 工具级快照）。
 * @param {{ cwd?: string, traceDir?: string, limit?: number, runtimeOpts?: Record<string, any> }} [options]
 */
export async function loadRewindTimeline({ cwd = process.cwd(), traceDir, limit = 30, runtimeOpts = {} } = {}) {
  const baseOpts = { ...(runtimeOpts ?? {}), ...(traceDir ? { traceDir } : {}) };
  const byId = new Map();
  let primaryBackend = "workspace-guard";

  try {
    const primary = await listTurnCheckpoints({ cwd, traceDir, limit }, baseOpts);
    primaryBackend = primary.backend ?? primaryBackend;
    for (const item of primary.checkpoints ?? []) {
      if (!item?.id) continue;
      byId.set(item.id, { ...item, backend: primaryBackend });
    }
  } catch {
    // catch-ok: 主后端查询失败时继续尝试降级快照，确保历史工具检查点仍可见
  }

  if (!baseOpts.forceFallback && baseOpts.includeFallback !== false) {
    try {
      const fallback = await listTurnCheckpoints({ cwd, traceDir, limit }, { ...baseOpts, forceFallback: true });
      for (const item of fallback.checkpoints ?? []) {
        if (!item?.id || byId.has(item.id)) continue;
        byId.set(item.id, { ...item, backend: "workspace-guard" });
      }
    } catch {
      // catch-ok: 降级检查点目录不存在或无权限时忽略，不影响主列表返回
    }
  }

  const checkpoints = [...byId.values()].sort(compareByCreatedDesc).slice(0, Math.max(1, limit));
  return { cwd, primaryBackend, checkpoints };
}

/**
 * 获取指定检查点与当前工作区的变更文件摘要及脱敏后的 Unified Diff。
 * @param {{ cwd?: string, id: string, backend?: string, traceDir?: string, maxDiffBytes?: number, runtimeOpts?: Record<string, any> }} options
 */
export async function previewCheckpointDiff({
  cwd = process.cwd(),
  id,
  backend,
  traceDir,
  maxDiffBytes = 64 * 1024,
  runtimeOpts = {}
} = {}) {
  const effOpts = {
    ...(runtimeOpts ?? {}),
    ...(traceDir ? { traceDir } : {}),
    ...(backend === "workspace-guard" ? { forceFallback: true } : {})
  };
  const diff = await diffTurnCheckpoint({ cwd, from: id, traceDir, maxDiffBytes }, effOpts);
  const safeDiff = redactSecretText(String(diff?.unifiedDiff ?? ""), { mode: "full" });
  return { ...diff, unifiedDiff: safeDiff };
}

/**
 * 执行或预检检查点回滚（支持 `dryRun` 安全预演）。
 * @param {{ cwd?: string, id: string, backend?: string, traceDir?: string, dryRun?: boolean, previewHash?: string, runtimeOpts?: Record<string, any> }} options
 */
export async function executeCheckpointRewind({
  cwd = process.cwd(),
  id,
  backend,
  traceDir,
  dryRun = true,
  previewHash,
  runtimeOpts = {}
} = {}) {
  const effOpts = {
    ...(runtimeOpts ?? {}),
    ...(traceDir ? { traceDir } : {}),
    ...(backend === "workspace-guard" ? { forceFallback: true } : {})
  };
  return await restoreTurnCheckpoint({ cwd, id, dryRun, previewHash, traceDir }, effOpts);
}

function retainedSummary(result) {
  return result.retainedFiles?.length ? `，保留 ${result.retainedFiles.length} 个文件` : "";
}

function restoreError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("CHECKPOINT_PREVIEW_UNSUPPORTED")) return "原生引擎无法校验预览，请更新或重启 Equaxis 后再试。";
  return message.includes("CHECKPOINT_PREVIEW_CHANGED") ? "文件已变更，请重新预览后再确认。" : message;
}

/** 非 TUI 文本回退：格式化检查点时间线。 */
export function formatRewindTimelineText(checkpoints = [], { limit = 15 } = {}) {
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) {
    return "当前工作区暂无检查点（执行文件修改或回合快照后会自动生成）。";
  }
  const slice = checkpoints.slice(0, Math.max(1, limit));
  const lines = slice.map((item, idx) => {
    const label = String(item.label || item.reason || item.id).trim();
    const files = Number(item.fileCount ?? item.changedCount ?? 0);
    const tag = item.backend === "shadow-git" ? "git" : "guard";
    return `${idx + 1}. ${item.id}  [${tag}]  ${formatCheckpointTime(item.createdAt)}  (${files} 文件)  ${label}`;
  });
  return [
    `检查点时间线（共 ${checkpoints.length} 个，显示前 ${slice.length} 个）：`,
    ...lines,
    "",
    "用法：/rewind diff <id|latest> | /rewind <id|latest> --dry-run | /rewind <id|latest> --yes"
  ].join("\n");
}

/** 非 TUI 文本回退：格式化检查点 Diff 摘要。 */
export function formatRewindDiffText(diff) {
  if (!diff) return "暂无 Diff 信息。";
  const files = Array.isArray(diff.files) ? diff.files : [];
  const header = `检查点 ${diff.from ?? ""} Diff 摘要（后端=${diff.backend ?? "unknown"}）：变更 ${files.length} 个文件，+${Number(diff.added ?? 0)} / -${Number(diff.removed ?? 0)}`;
  if (files.length === 0) return `${header}\n当前工作区与该检查点完全一致，无未恢复变更。`;
  const fileLines = files.slice(0, 20).map((f) => `  [${f.status ?? "modified"}] ${f.path} (+${f.added ?? 0}/-${f.removed ?? 0})`);
  const diffPreview = String(diff.unifiedDiff ?? "").trim().split(/\r?\n/).slice(0, 30);
  return [header, ...fileLines, ...(diffPreview.length ? ["--- Diff 节选 ---", ...diffPreview] : [])].join("\n");
}

/** 非 TUI 文本回退：格式化回滚执行结果。 */
export function formatRewindRestoreText(result) {
  if (!result) return "回滚结果未知。";
  const restored = Array.isArray(result.restoredFiles) ? result.restoredFiles : [];
  const deleted = Array.isArray(result.deletedFiles) ? result.deletedFiles : [];
  const prefix = result.dryRun ? "[Dry-Run 预检]" : "[已完成回滚]";
  const lines = [
    `${prefix} 检查点 ${result.id}（后端=${result.backend ?? "unknown"}）${result.dryRun ? "将恢复" : "已恢复"} ${restored.length} 个文件，删除 ${deleted.length} 个新增文件${retainedSummary(result)}`
  ];
  for (const f of restored.slice(0, 12)) lines.push(`  ↺ 恢复: ${f}`);
  for (const f of deleted.slice(0, 12)) lines.push(`  ✕ 删除: ${f}`);
  for (const f of result.retainedFiles?.slice(0, 12) ?? []) lines.push(`  · 保留 ${f}`);
  return lines.join("\n");
}

function renderTimelinePane(checkpoints, selectedIndex, maxRows, width, t) {
  const out = [
    fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("检查点时间线")} ${t.fg("dim", `(${checkpoints.length})`)}`, width),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width)
  ];
  const rowYs = [];
  if (checkpoints.length === 0) {
    out.push(...renderEmptyState("当前工作区暂无检查点", "写入/编辑文件或触发回合快照后可在此回滚", width, t));
    return { lines: out, rowYs };
  }
  const windowSize = Math.max(3, maxRows - 2);
  const clamped = Math.max(0, Math.min(selectedIndex, checkpoints.length - 1));
  const start = clamped >= windowSize ? Math.min(checkpoints.length - windowSize, clamped - windowSize + 1) : 0;
  const slice = checkpoints.slice(start, start + windowSize);
  slice.forEach((item, localIdx) => {
    const idx = start + localIdx;
    const label = String(item.label || item.reason || item.id).trim();
    const shortTime = formatShortClock(item.createdAt);
    const badge = item.backend === "shadow-git" ? "git" : "chk";
    rowYs.push({ index: idx, relY: out.length });
    out.push(
      renderActiveAnchorRow({
        text: `${t.fg("dim", `${idx + 1}.`)} ${truncateAnsiWidth(label, Math.max(10, width - 15))}`,
        rightText: `${t.fg("muted", shortTime)} ${t.fg("dim", `[${badge}]`)}`,
        selected: idx === clamped,
        width,
        theme: t
      })
    );
  });
  if (checkpoints.length > windowSize) {
    out.push(fitOverlayWidth(t.fg("dim", `  显示 ${start + 1}-${start + slice.length} / ${checkpoints.length}`), width));
  }
  return { lines: out, rowYs };
}

function colorDiffLine(line, t) {
  if (line.startsWith("+++") || line.startsWith("---")) return t.fg("muted", line);
  if (line.startsWith("@@")) return t.fg("accent", line);
  if (line.startsWith("+")) return t.fg("success", line);
  if (line.startsWith("-")) return t.fg("error", line);
  return t.fg("text", line);
}

function renderDiffPane(item, diffState, diffOffset, maxRows, width, t) {
  if (!item) {
    return { lines: renderEmptyState("未选中检查点", "选择左侧时间线条目即可预览变更 Diff", width, t), maxOffset: 0 };
  }
  const titleLine = fitOverlayWidth(truncateAnsiWidth(`${t.bold(item.label || item.id)} ${t.fg("dim", `(${item.id})`)}`, width), width);
  const metaLine = fitOverlayWidth(
    truncateAnsiWidth(
      `${t.fg("muted", formatCheckpointTime(item.createdAt))} · ${t.fg("dim", `文件:${item.fileCount ?? item.changedCount ?? 0}`)} · ${t.fg("mdLink", item.backend ?? "guard")}`,
      width
    ),
    width
  );
  const sep = fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width);
  const header = [titleLine, metaLine, sep];

  if (diffState?.loading) {
    return { lines: [...header, fitOverlayWidth(t.fg("accent", "◈ 正在计算检查点 Diff 摘要…"), width)], maxOffset: 0 };
  }
  if (diffState?.error) {
    return { lines: [...header, ...renderEmptyState("Diff 计算失败", diffState.error, width, t)], maxOffset: 0 };
  }

  const diff = diffState?.data;
  const files = Array.isArray(diff?.files) ? diff.files : [];
  if (!diff || files.length === 0) {
    return { lines: [...header, ...renderEmptyState("与当前工作区无差异", "选中后按 Enter 可执行恢复检查", width, t)], maxOffset: 0 };
  }

  const contentLines = [];
  contentLines.push(
    fitOverlayWidth(
      [
        renderMetricBadge("变更文件", files.length, "accent", t),
        renderMetricBadge("新增行", `+${diff.added ?? 0}`, "success", t),
        renderMetricBadge("删除行", `-${diff.removed ?? 0}`, "error", t)
      ].join(t.fg("dim", " · ")),
      width
    )
  );
  for (const f of files.slice(0, 6)) {
    const tag = f.status === "added" ? t.fg("success", "+") : f.status === "deleted" ? t.fg("error", "-") : t.fg("warning", "~");
    contentLines.push(fitOverlayWidth(truncateAnsiWidth(`  ${tag} ${f.path} (+${f.added ?? 0}/-${f.removed ?? 0})`, width), width));
  }
  if (files.length > 6) {
    contentLines.push(fitOverlayWidth(t.fg("dim", `  … 其余 ${files.length - 6} 个变更文件`), width));
  }
  const rawPatch = String(diff.unifiedDiff ?? "").trim();
  if (rawPatch) {
    contentLines.push(fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width));
    for (const rawLine of rawPatch.split(/\r?\n/)) {
      for (const wrapped of wrapAnsiWidth(rawLine, Math.max(12, width - 1))) {
        contentLines.push(fitOverlayWidth(colorDiffLine(wrapped, t), width));
      }
    }
  }

  const budget = Math.max(3, maxRows - header.length - 1);
  const maxOffset = Math.max(0, contentLines.length - budget);
  const clamped = Math.max(0, Math.min(diffOffset, maxOffset));
  const slice = contentLines.slice(clamped, clamped + budget);
  const pager = contentLines.length > budget
    ? fitOverlayWidth(t.fg("dim", `Diff 行 ${clamped + 1}-${clamped + slice.length} / ${contentLines.length} (PgUp/PgDn)`), width)
    : fitOverlayWidth("", width);
  return { lines: [...header, ...slice, pager], maxOffset };
}

/**
 * 纯函数渲染检查点回滚面板圆角浮层（兼容 68–80 列及宽屏双栏）。
 * @param {Record<string, any>} [state]
 */
export function renderCheckpointPanelLines({
  checkpoints = [],
  selectedIndex = 0,
  diffOffset = 0,
  diffState = null,
  confirmState = null,
  feedback = null,
  busy = false,
  primaryBackend = "workspace-guard",
  width = 84,
  maxBodyRows = 14,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const wide = safeWidth >= 76;

  const bodyLines = [
    fitOverlayWidth(
      [
        renderMetricBadge("检查点", checkpoints.length, "accent", t),
        renderMetricBadge("后端", primaryBackend, primaryBackend === "shadow-git" ? "success" : "mdLink", t)
      ].join(t.fg("dim", " · ")),
      innerWidth
    ),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth)
  ];

  const bodyStartY = 1 + bodyLines.length;
  const leftWidth = Math.max(24, Math.floor(innerWidth * 0.42));
  const listView = renderTimelinePane(checkpoints, selectedIndex, wide ? maxBodyRows : 6, wide ? leftWidth : innerWidth, t);
  const current = checkpoints[Math.max(0, Math.min(selectedIndex, Math.max(0, checkpoints.length - 1)))] ?? null;
  const rightBudget = wide ? maxBodyRows : Math.max(6, maxBodyRows - listView.lines.length);
  const diffView = renderDiffPane(current, diffState, diffOffset, rightBudget, wide ? innerWidth - leftWidth - 3 : innerWidth, t);

  bodyLines.push(
    ...renderTwoPaneLayout({
      width: innerWidth,
      leftWidth,
      leftLines: listView.lines,
      rightLines: diffView.lines,
      theme: t
    })
  );

  if (confirmState) {
    const rCount = confirmState.restoredFiles?.length ?? 0;
    const dCount = confirmState.deletedFiles?.length ?? 0;
    const affected = [...(confirmState.restoredFiles ?? []), ...(confirmState.deletedFiles ?? [])].slice(0, 3).join(", ");
    bodyLines.push(fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));
    bodyLines.push(
      fitOverlayWidth(
        truncateAnsiWidth(
          t.fg("warning", `⚠ 确认回滚至 ${confirmState.id}？将恢复 ${rCount} 个、删除 ${dCount} 个文件${retainedSummary(confirmState)}${affected ? ` (${affected})` : ""}`),
          innerWidth
        ),
        innerWidth
      )
    );
    bodyLines.push(fitOverlayWidth(t.fg("accent", "  按 Y / Enter 确认执行回滚，按 N / Esc 取消"), innerWidth));
  } else if (busy) {
    bodyLines.push(fitOverlayWidth(t.fg("accent", "◈ 正在执行检查点操作，请稍候…"), innerWidth));
  } else if (feedback) {
    bodyLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg(feedback.tone ?? "muted", feedback.text), innerWidth), innerWidth));
  }

  const footerHint = confirmState
    ? "Y / Enter 确认回滚 · N / Esc 取消"
    : "↑↓ 选检查点 · PgUp/PgDn 滚 Diff · Enter 预览并回滚 · R 刷新 · Q/Esc 关闭";

  const lines = renderOverlayBox({
    width: safeWidth,
    title: "Equaxis 检查点与工作区回滚",
    subtitle: "/rewind",
    badge: `${checkpoints.length} 个`,
    bodyLines,
    footerHint,
    theme: t
  }).map((line) => truncateAnsiWidth(line, safeWidth));

  return {
    lines,
    itemRowYs: wide ? listView.rowYs.map((r) => ({ ...r, y: bodyStartY + r.relY })) : [],
    maxDiffOffset: diffView.maxOffset
  };
}

/** 检查点时间线、Diff 预览与确认回滚交互面板组件。 */
export class CheckpointOverlayPanel {
  /** @param {Record<string, any>} [opts] */
  constructor(opts = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.traceDir = opts.traceDir;
    this.runtimeOpts = opts.runtimeOpts ?? {};
    this.checkpoints = Array.isArray(opts.checkpoints) ? opts.checkpoints : [];
    this.primaryBackend = opts.primaryBackend ?? this.checkpoints[0]?.backend ?? "workspace-guard";
    this.diffsById = new Map(Object.entries(opts.diffsById ?? {}));
    this.theme = opts.theme;
    this.done = opts.done;
    this.requestRender = opts.requestRender;
    this.onLoadTimeline = opts.onLoadTimeline ?? (() => loadRewindTimeline({ cwd: this.cwd, traceDir: this.traceDir, runtimeOpts: this.runtimeOpts }));
    this.onLoadDiff = opts.onLoadDiff ?? ((item) => previewCheckpointDiff({ cwd: this.cwd, id: item.id, backend: item.backend, traceDir: this.traceDir, runtimeOpts: this.runtimeOpts }));
    this.onRestore = opts.onRestore ?? ((item, dryRun, previewHash) => executeCheckpointRewind({ cwd: this.cwd, id: item.id, backend: item.backend, traceDir: this.traceDir, dryRun, previewHash, runtimeOpts: this.runtimeOpts }));

    this.selectedIndex = 0;
    this.diffOffset = 0;
    this.diffSeq = 0;
    this.diffState = null;
    this.confirmState = null;
    this.busy = false;
    this.feedback = null;
    this.lastLayout = null;

    if (this.checkpoints.length > 0) {
      const pre = this.diffsById.get(this.checkpoints[0].id);
      if (pre) this.diffState = { loading: false, data: pre };
    }
  }

  selectedItem() {
    if (this.checkpoints.length === 0) return null;
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.checkpoints.length - 1));
    return this.checkpoints[this.selectedIndex] ?? null;
  }

  async ensureCurrentDiff() {
    const item = this.selectedItem();
    if (!item) { this.diffState = null; return; }
    if (this.diffsById.has(item.id)) {
      this.diffState = { loading: false, data: this.diffsById.get(item.id) };
      this.requestRender?.();
      return;
    }
    const seq = ++this.diffSeq;
    this.diffState = { loading: true, data: null };
    this.requestRender?.();
    try {
      const data = await this.onLoadDiff(item);
      if (seq !== this.diffSeq) return;
      this.diffsById.set(item.id, data);
      this.diffState = { loading: false, data };
    } catch (err) {
      if (seq !== this.diffSeq) return;
      this.diffState = { loading: false, error: err instanceof Error ? err.message : String(err) };
    }
    this.requestRender?.();
  }

  async refreshTimeline() {
    this.busy = true;
    this.confirmState = null;
    this.requestRender?.();
    try {
      const snap = await this.onLoadTimeline();
      this.checkpoints = snap.checkpoints ?? [];
      this.primaryBackend = snap.primaryBackend ?? this.primaryBackend;
      this.diffsById.clear();
      this.selectedIndex = 0;
      this.diffOffset = 0;
      this.feedback = { tone: "success", text: `已刷新 ${this.checkpoints.length} 个检查点` };
    } catch (err) {
      this.feedback = { tone: "error", text: `刷新失败: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      this.busy = false;
      this.requestRender?.();
    }
    await this.ensureCurrentDiff();
  }

  async beginRewindConfirm() {
    const item = this.selectedItem();
    if (!item || this.busy) return;
    this.busy = true;
    this.feedback = null;
    this.requestRender?.();
    try {
      const dry = await this.onRestore(item, true);
      this.confirmState = {
        id: item.id,
        backend: item.backend,
        restoredFiles: dry?.restoredFiles ?? [],
        deletedFiles: dry?.deletedFiles ?? [],
        retainedFiles: dry?.retainedFiles ?? [],
        previewHash: dry?.previewHash
      };
    } catch (err) {
      this.feedback = { tone: "error", text: `预检失败，${restoreError(err)}` };
    } finally {
      this.busy = false;
      this.requestRender?.();
    }
  }

  async confirmRewind() {
    const target = this.confirmState;
    const item = this.checkpoints.find((c) => c.id === target?.id) ?? this.selectedItem();
    if (!target || !item || this.busy) return;
    this.busy = true;
    this.requestRender?.();
    try {
      const res = await this.onRestore(item, false, target.previewHash);
      this.confirmState = null;
      this.diffsById.delete(item.id);
      this.feedback = {
        tone: "success",
        text: `✓ 已回滚至 ${res.id}（恢复 ${res.restoredCount ?? res.restoredFiles?.length ?? 0} 个、删除 ${res.deletedCount ?? res.deletedFiles?.length ?? 0} 个文件${retainedSummary(res)}）`
      };
    } catch (err) {
      this.confirmState = null;
      this.feedback = { tone: "error", text: `回滚失败，${restoreError(err)}` };
    } finally {
      this.busy = false;
      this.requestRender?.();
    }
    await this.ensureCurrentDiff();
  }

  handleInput(data) {
    if (this.confirmState) {
      if (data === "y" || data === "Y" || matchesKey(data, "enter")) { void this.confirmRewind(); return; }
      if (data === "n" || data === "N" || matchesKey(data, "escape")) {
        this.confirmState = null;
        this.feedback = { tone: "muted", text: "已取消回滚操作" };
        this.requestRender?.();
      }
      return;
    }
    if (matchesKey(data, "escape") || data === "q" || data === "Q") { this.done?.(); return; }
    if (matchesKey(data, "up") || data === "k") {
      if (this.selectedIndex > 0) {
        this.selectedIndex -= 1;
        this.diffOffset = 0;
        void this.ensureCurrentDiff();
      }
    } else if (matchesKey(data, "down") || data === "j") {
      if (this.selectedIndex < this.checkpoints.length - 1) {
        this.selectedIndex += 1;
        this.diffOffset = 0;
        void this.ensureCurrentDiff();
      }
    } else if (matchesKey(data, "pageUp")) {
      this.diffOffset = Math.max(0, this.diffOffset - 6);
    } else if (matchesKey(data, "pageDown")) {
      this.diffOffset += 6;
    } else if (matchesKey(data, "enter")) {
      void this.beginRewindConfirm();
      return;
    } else if (data === "r" || data === "R") {
      void this.refreshTimeline();
      return;
    } else {
      return;
    }
    this.requestRender?.();
  }

  handleMouse(event) {
    if (!event) return undefined;
    if (event.type === "wheel") {
      this.diffOffset = Number(event.wheelDelta ?? 0) < 0 ? Math.max(0, this.diffOffset - 3) : this.diffOffset + 3;
      this.requestRender?.();
      return { handled: true, render: true };
    }
    if ((event.type === "press" || event.type === "click") && event.button === "left" && this.lastLayout) {
      const hit = this.lastLayout.itemRowYs.find((r) => r.y === event.y);
      if (hit) {
        this.selectedIndex = hit.index;
        this.diffOffset = 0;
        void this.ensureCurrentDiff();
        this.requestRender?.();
        return { handled: true, render: true };
      }
      return { handled: true };
    }
    return undefined;
  }

  render(width) {
    const safeWidth = Math.max(16, Math.floor(width));
    const layout = renderCheckpointPanelLines({
      checkpoints: this.checkpoints,
      selectedIndex: this.selectedIndex,
      diffOffset: this.diffOffset,
      diffState: this.diffState,
      confirmState: this.confirmState,
      feedback: this.feedback,
      busy: this.busy,
      primaryBackend: this.primaryBackend,
      width: safeWidth,
      theme: this.theme
    });
    this.diffOffset = Math.max(0, Math.min(this.diffOffset, layout.maxDiffOffset));
    this.lastLayout = layout;
    return layout.lines;
  }

  invalidate() {}
}

/** 打开 `/rewind` 检查点回滚居中圆角浮层。 */
export async function openCheckpointPanelOverlay(ctx, options = {}) {
  if (!ctx?.hasUI || typeof ctx.ui?.custom !== "function") return undefined;
  const cwd = options.cwd ?? ctx.cwd ?? process.cwd();
  const snap = await loadRewindTimeline({ cwd, traceDir: options.traceDir, runtimeOpts: options.runtimeOpts });
  let initialDiff = null;
  if (snap.checkpoints[0]) {
    try {
      initialDiff = await previewCheckpointDiff({
        cwd,
        id: snap.checkpoints[0].id,
        backend: snap.checkpoints[0].backend,
        traceDir: options.traceDir,
        runtimeOpts: options.runtimeOpts
      });
    } catch {
      // catch-ok: 首条检查点 Diff 预加载失败时交由面板异步重试或展示错误态
      initialDiff = null;
    }
  }
  const diffsById = initialDiff && snap.checkpoints[0] ? { [snap.checkpoints[0].id]: initialDiff } : {};
  return ctx.ui.custom(
    (tui, theme, _kb, done) =>
      new CheckpointOverlayPanel({
        cwd,
        traceDir: options.traceDir,
        runtimeOpts: options.runtimeOpts,
        checkpoints: snap.checkpoints,
        primaryBackend: snap.primaryBackend,
        diffsById,
        theme: ctx.ui.theme ?? theme,
        done,
        requestRender: () => tui.requestRender()
      }),
    { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 68, maxHeight: "86%" } }
  );
}

/**
 * `/rewind` 统一命令入口（兼容 TUI 浮层与非 TUI 子命令回退）。
 * @param {string} rawArgs
 * @param {any} ctx
 * @param {Record<string, any>} [options]
 */
export async function handleRewindCommand(rawArgs, ctx, options = {}) {
  const cwd = options.cwd ?? ctx?.cwd ?? process.cwd();
  const tokens = String(rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  const sub = (tokens[0] ?? "").toLowerCase();
  const hasFlag = (f) => tokens.includes(f);

  if (tokens.length === 0 && ctx?.mode === "tui" && ctx?.hasUI && typeof ctx.ui?.custom === "function") {
    await openCheckpointPanelOverlay(ctx, { ...options, cwd });
    return;
  }

  const snap = await loadRewindTimeline({ cwd, traceDir: options.traceDir, runtimeOpts: options.runtimeOpts });
  if (tokens.length === 0 || sub === "list") {
    const text = formatRewindTimelineText(snap.checkpoints);
    ctx?.ui?.notify?.(hasFlag("--json") ? JSON.stringify(snap, null, 2) : text, "info");
    return;
  }

  const resolveTarget = (rawId) => {
    if (!rawId || rawId === "latest") return snap.checkpoints[0] ?? null;
    return snap.checkpoints.find((c) => c.id === rawId) ?? { id: rawId, backend: snap.primaryBackend };
  };

  if (sub === "diff") {
    const target = resolveTarget(tokens[1] ?? "latest");
    if (!target) { ctx?.ui?.notify?.("当前工作区暂无可对比的检查点。", "warning"); return; }
    try {
      const diff = await previewCheckpointDiff({ cwd, id: target.id, backend: target.backend, traceDir: options.traceDir, runtimeOpts: options.runtimeOpts });
      ctx?.ui?.notify?.(hasFlag("--json") ? JSON.stringify(diff, null, 2) : formatRewindDiffText(diff), "info");
    } catch (err) {
      ctx?.ui?.notify?.(`Diff 预览失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
    return;
  }

  const idToken = sub === "restore" ? tokens[1] : tokens[0];
  const target = resolveTarget(idToken);
  if (!target) { ctx?.ui?.notify?.("未找到指定检查点。", "warning"); return; }

  const dryRunFlag = hasFlag("--dry-run");
  const yesFlag = hasFlag("--yes") || hasFlag("-y");
  try {
    const dryRes = await executeCheckpointRewind({ cwd, id: target.id, backend: target.backend, dryRun: true, traceDir: options.traceDir, runtimeOpts: options.runtimeOpts });
    if (dryRunFlag) {
      ctx?.ui?.notify?.(hasFlag("--json") ? JSON.stringify(dryRes, null, 2) : formatRewindRestoreText(dryRes), "info");
      return;
    }
    let confirmed = yesFlag;
    if (!confirmed && ctx?.hasUI && typeof ctx.ui?.confirm === "function") {
      confirmed = await ctx.ui.confirm(
        "确认回滚检查点",
        `回滚至 ${target.id} 将恢复 ${dryRes.restoredFiles?.length ?? 0} 个文件、删除 ${dryRes.deletedFiles?.length ?? 0} 个新增文件${retainedSummary(dryRes)}，是否继续？`
      );
    }
    if (!confirmed) {
      ctx?.ui?.notify?.(`${formatRewindRestoreText(dryRes)}\n提示：非交互模式下请追加 --yes 执行真实回滚。`, "warning");
      return;
    }
    const realRes = await executeCheckpointRewind({ cwd, id: target.id, backend: target.backend, dryRun: false, previewHash: dryRes.previewHash, traceDir: options.traceDir, runtimeOpts: options.runtimeOpts });
    ctx?.ui?.notify?.(hasFlag("--json") ? JSON.stringify(realRes, null, 2) : formatRewindRestoreText(realRes), "info");
  } catch (err) {
    ctx?.ui?.notify?.(`检查点回滚失败，${restoreError(err)}`, "error");
  }
}
