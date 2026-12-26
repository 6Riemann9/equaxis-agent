/**
 * Equaxis Swarm 蜂巢协同看板浮层（对齐桌面端 SwarmOverviewPane.tsx）：
 * - 居中圆角发丝框 + 协同概览 / Worker 名册 / 公共消息板三视图切换
 * - 支持上下选中 Worker、内联发送协作消息、唤醒与中止二次确认及空态中文引导
 * - 严格基于 overlay-frame.mjs 与 Pi 1.8.0 合法 ThemeColor 令牌渲染，<= 360 行
 */
import { Input, matchesKey } from "@earendil-works/pi-tui";
import { defaultThemeAdapter, truncateAnsiWidth, visibleTuiWidth, wrapAnsiWidth } from "./equaxis-tui-view.mjs";
import {
  fitOverlayWidth, renderActiveAnchorRow, renderEmptyState,
  renderMetricBadge, renderOverlayBox, renderTabStrip, renderTwoPaneLayout
} from "./overlay-frame.mjs";

const STATE_META = Object.freeze({
  working: { icon: "●", label: "执行中", tone: "accent" },
  waiting: { icon: "◉", label: "等待唤醒", tone: "success" },
  stopped: { icon: "◐", label: "已休眠", tone: "warning" },
  killed: { icon: "✕", label: "已终止", tone: "dim" }
});
const ROLE_LABEL = Object.freeze({ coordinator: "协调者", worker: "执行蜂", helper: "协作蜂" });
const TABS = Object.freeze([
  { id: "overview", label: "协同概览" },
  { id: "roster", label: "Worker 名册" },
  { id: "board", label: "消息板" }
]);

function formatShortTime(raw) {
  const s = String(raw ?? "");
  const idx = s.indexOf("T") !== -1 ? s.indexOf("T") : s.indexOf(" ");
  return idx !== -1 ? s.slice(idx + 1, idx + 9) : s.slice(0, 8);
}

function renderRosterPane(workers, selectedIndex, width, t, showDetail = false) {
  const out = [];
  const workerRowYs = [];
  const activeCount = workers.filter((w) => w.state === "working" || w.state === "waiting").length;
  out.push(fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("协调者 @coordinator")} ${t.fg("dim", `(${activeCount}/${workers.length} 活跃)`)}`, width));
  out.push(fitOverlayWidth(t.fg("borderMuted", "─".repeat(Math.max(8, width))), width));
  if (workers.length === 0) {
    out.push(...renderEmptyState("当前尚未拉起任何命名 Worker", "发送 /swarm <任务> 或按 M 在消息板广播；按 R 刷新状态", width, t));
    return { lines: out, workerRowYs };
  }
  workers.forEach((w, idx) => {
    const meta = STATE_META[w.state] ?? STATE_META.waiting;
    const role = ROLE_LABEL[w.role] ?? w.role ?? "执行蜂";
    const model = w.model || w.modelLabel || "继承主模型";
    const selected = idx === selectedIndex;
    const left = `${t.fg(meta.tone, meta.icon)} ${t.bold(`@${w.name}`)} ${t.fg("dim", `[${role}]`)}`;
    const right = `${t.fg(meta.tone, meta.label)} ${t.fg("muted", truncateAnsiWidth(model, 18))}`;
    workerRowYs.push({ index: idx, relY: out.length });
    out.push(renderActiveAnchorRow({ text: left, rightText: right, selected, width, theme: t }));
    if (selected || showDetail) {
      const wsTag = w.worktreeBranch ? `worktree:${w.worktreeBranch}` : (w.workspaceMode || "inherit");
      const costTag = `$${Number(w.costUsd ?? 0).toFixed(4)}`;
      const extra = w.taskSummary ? ` · ${w.taskSummary}` : (w.waitSince != null ? ` · 等待 #${w.waitSince}` : "");
      out.push(fitOverlayWidth(truncateAnsiWidth(`   ${t.fg("dim", `${wsTag} · ${costTag}${extra}`)}`, width), width));
    }
  });
  return { lines: out, workerRowYs };
}

function renderBoardPane(messages, headSeq, boardOffset, maxRows, width, t) {
  const sorted = [...(messages ?? [])].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
  const header = fitOverlayWidth(`${t.fg("accent", "▤")} ${t.bold("公共消息板")} ${t.fg("dim", `#${headSeq ?? 0} · ${sorted.length} 条`)}`, width);
  if (sorted.length === 0) {
    return { lines: [header, ...renderEmptyState("消息板暂无协作记录", "按 M 唤醒内联输入框发送 @worker 指令或 @all 广播", width, t)], maxOffset: 0 };
  }
  const allLines = [];
  for (const m of sorted) {
    const tone = m.agent === "coordinator" ? "accent" : m.agent === "human" ? "success" : "mdLink";
    const kindStr = m.kind ? t.fg("dim", ` [${m.kind}]`) : "";
    allLines.push(fitOverlayWidth(`${t.fg("dim", `#${m.seq}`)} ${t.fg(tone, `@${m.agent}`)}${kindStr} ${t.fg("dim", formatShortTime(m.ts || m.time || m.createdAt))}`, width));
    const highlighted = String(m.text ?? "").replace(/@(?:[a-z0-9][a-z0-9_-]*|all)\b/gi, (hit) => t.fg("accent", hit));
    for (const wl of wrapAnsiWidth(highlighted, Math.max(12, width - 2)).slice(0, 4)) {
      allLines.push(fitOverlayWidth(`  ${wl}`, width));
    }
  }
  const budget = Math.max(4, maxRows - 1);
  const maxOffset = Math.max(0, allLines.length - budget);
  const clamped = Math.max(0, Math.min(boardOffset, maxOffset));
  return { lines: [header, ...allLines.slice(clamped, clamped + budget)], maxOffset };
}

/**
 * 纯函数渲染 Swarm 蜂巢协同看板圆角浮层行数组（方便无 TTY 单测与 Pi Theme 校验）。
 * @param {object} [state]
 */
export function renderSwarmPanelLines({
  overview = null, board = [], swarmId = "default", activeTab = "overview",
  selectedIndex = 0, boardOffset = 0, width = 84, maxBodyRows = 16,
  composing = false, inputLines = [], confirmAction = null, feedback = null, theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const workers = Array.isArray(overview?.workers) ? overview.workers : [];
  const headSeq = overview?.headSeq ?? board.at(-1)?.seq ?? 0;
  const workingCount = workers.filter((w) => w.state === "working").length;
  const cost = Number(overview?.totalCostUsd ?? workers.reduce((sum, w) => sum + Number(w.costUsd ?? 0), 0));

  const tabs = TABS.map((tab) => (
    tab.id === "roster" ? { ...tab, count: workers.length } : tab.id === "board" ? { ...tab, count: board.length } : tab
  ));
  const tabHits = [];
  let cursorX = 2;
  tabs.forEach((tab, idx) => {
    const labelW = visibleTuiWidth(`▸ ${tab.label}${typeof tab.count === "number" ? `(${tab.count})` : ""}`);
    tabHits.push({ id: tab.id, startX: cursorX, endX: cursorX + labelW });
    cursorX += labelW + (idx < tabs.length - 1 ? 3 : 0);
  });

  const bodyLines = [
    renderTabStrip({ tabs, activeId: activeTab, width: innerWidth, theme: t }),
    fitOverlayWidth([
      renderMetricBadge("活跃", `${workingCount}/${workers.length}`, workingCount > 0 ? "accent" : "muted", t),
      renderMetricBadge("费用", `$${cost.toFixed(4)}`, overview?.costBrakeTriggered ? "error" : "success", t),
      renderMetricBadge("消息", `#${headSeq}`, "mdLink", t)
    ].join(t.fg("dim", " · ")), innerWidth)
  ];
  if (overview?.costBrakeTriggered) {
    bodyLines.push(fitOverlayWidth(t.fg("error", "⚠ 已触发费用熔断（Cost Brake），新派发与自动唤醒暂停"), innerWidth));
  }
  if (overview?.plan?.objective) {
    bodyLines.push(fitOverlayWidth(truncateAnsiWidth(`${t.fg("muted", "目标:")} ${overview.plan.objective}`, innerWidth), innerWidth));
  }
  bodyLines.push(fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));

  const bodyStartY = 1 + bodyLines.length;
  let workerRowYs = [];
  let maxBoardOffset = 0;
  if (activeTab === "overview") {
    const leftWidth = Math.max(24, Math.floor(innerWidth * 0.45));
    const roster = renderRosterPane(workers, selectedIndex, safeWidth >= 76 ? leftWidth : innerWidth, t, false);
    const boardView = renderBoardPane(board, headSeq, boardOffset, maxBodyRows, safeWidth >= 76 ? innerWidth - leftWidth - 3 : innerWidth, t);
    maxBoardOffset = boardView.maxOffset;
    if (safeWidth >= 76) workerRowYs = roster.workerRowYs.map((r) => ({ ...r, y: bodyStartY + r.relY }));
    bodyLines.push(...renderTwoPaneLayout({ width: innerWidth, leftWidth, leftLines: roster.lines, rightLines: boardView.lines, theme: t }));
  } else if (activeTab === "roster") {
    const roster = renderRosterPane(workers, selectedIndex, innerWidth, t, true);
    workerRowYs = roster.workerRowYs.map((r) => ({ ...r, y: bodyStartY + r.relY }));
    bodyLines.push(...roster.lines);
  } else {
    const boardView = renderBoardPane(board, headSeq, boardOffset, maxBodyRows + 2, innerWidth, t);
    maxBoardOffset = boardView.maxOffset;
    bodyLines.push(...boardView.lines);
  }

  if (confirmAction) {
    const prompt = confirmAction.type === "wake"
      ? `确认唤醒 @${confirmAction.workerName}？按 Y/Enter 发送唤醒门铃，N/Esc 取消`
      : confirmAction.force
        ? `⚠ @${confirmAction.workerName} 含未合入改动 (${confirmAction.reason || "dirty"})！按 Y/Enter 强制终止，N/Esc 取消`
        : `确认中止 @${confirmAction.workerName}？未合入 worktree 将先保护拦截；按 Y/Enter 确认，N/Esc 取消`;
    bodyLines.push(fitOverlayWidth(t.fg("warning", prompt), innerWidth));
  } else if (composing) {
    bodyLines.push(fitOverlayWidth(t.fg("accent", "✎ 发送协同消息（@name 可唤醒休眠 Worker，Enter 提交，Esc 取消）："), innerWidth));
    for (const il of inputLines) bodyLines.push(fitOverlayWidth(il, innerWidth));
  } else if (feedback) {
    bodyLines.push(fitOverlayWidth(t.fg(feedback.tone ?? "muted", feedback.text), innerWidth));
  }

  const footerHint = composing
    ? "Enter 发送消息 · Esc 取消编辑"
    : confirmAction
      ? "Y / Enter 确认操作 · N / Esc 取消"
      : "Tab/←→ 切栏 · ↑↓ 选成员 · PgUp/PgDn 滚消息 · M 发消息 · W 唤醒 · X 中止 · R 刷新 · Q/Esc 关闭";

  const lines = renderOverlayBox({
    width: safeWidth, title: "Equaxis Swarm 蜂巢协同看板",
    subtitle: overview?.title || swarmId, badge: `${workingCount}/${workers.length} 活跃`,
    bodyLines, footerHint, theme: t
  });
  return { lines, tabRowY: 1, tabHits, workerRowYs, bodyStartY, maxBoardOffset };
}

/** Swarm 交互式居中圆角浮层组件（兼容 Pi 1.8.0 TUI Component & Mouse 协议）。 */
export class SwarmOverlayPanel {
  /** @param {Record<string, any>} [opts] */
  constructor(opts = {}) {
    this.overview = opts.overview ?? null;
    this.board = Array.isArray(opts.board) ? opts.board : (this.overview?.recentBoard ?? []);
    this.swarmId = this.overview?.swarmId || opts.swarmId || "default";
    for (const k of ["theme", "done", "requestRender", "onRefresh", "onSendMessage", "onWakeWorker", "onKillWorker"]) this[k] = opts[k];
    this.activeTab = "overview";
    this.selectedIndex = 0;
    this.boardOffset = Math.max(0, this.board.length * 2);
    this.composing = false;
    this.confirmAction = null;
    this.busy = false;
    this.feedback = null;
    this.lastLayout = null;
    this.composeInput = new Input({ prompt: "> ", placeholder: "输入 @worker 指令或 @all 广播..." });
    this.composeInput.onSubmit = (val) => void this.submitMessage(val);
    this.composeInput.onEscape = () => {
      this.composing = false;
      this.composeInput.focused = false;
      this.feedback = { tone: "muted", text: "已取消消息编辑" };
      this.requestRender?.();
    };
  }

  selectedWorker() {
    const workers = this.overview?.workers ?? [];
    if (!workers.length) return null;
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, workers.length - 1));
    return workers[this.selectedIndex] ?? null;
  }

  applySnapshot(res) {
    if (res?.overview) this.overview = res.overview;
    if (Array.isArray(res?.board)) this.board = res.board;
  }

  async runBusy(errPrefix, work, onError) {
    if (this.busy) return;
    this.busy = true;
    try {
      await work();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!onError || !onError(msg)) this.feedback = { tone: "error", text: `${errPrefix}: ${msg}` };
    } finally {
      this.busy = false;
      this.requestRender?.();
    }
  }

  async refresh() {
    if (typeof this.onRefresh !== "function") return;
    await this.runBusy("刷新失败", async () => {
      this.applySnapshot(await this.onRefresh());
      this.feedback = { tone: "success", text: `已刷新 Swarm 状态 (#${this.overview?.headSeq ?? 0})` };
    });
  }

  async submitMessage(rawText) {
    const text = String(rawText ?? "").trim();
    this.composing = false;
    this.composeInput.focused = false;
    if (!text || typeof this.onSendMessage !== "function") { this.requestRender?.(); return; }
    await this.runBusy("发送失败", async () => {
      const res = await this.onSendMessage(text);
      this.applySnapshot(res);
      this.composeInput.setValue("");
      this.boardOffset = 9999;
      const woke = Array.isArray(res?.wokeAgents) && res.wokeAgents.length ? `（唤醒: ${res.wokeAgents.join(", ")}）` : "";
      this.feedback = { tone: "success", text: `消息已发送至公共板${woke}` };
    });
  }

  async executeConfirm() {
    const action = this.confirmAction;
    if (!action) return;
    await this.runBusy("操作失败", async () => {
      if (action.type === "wake" && typeof this.onWakeWorker === "function") {
        this.applySnapshot(await this.onWakeWorker(action.workerName));
        this.confirmAction = null;
        this.feedback = { tone: "success", text: `已向 @${action.workerName} 发送唤醒门铃` };
      } else if (action.type === "kill" && typeof this.onKillWorker === "function") {
        this.applySnapshot(await this.onKillWorker(action.workerName, Boolean(action.force)));
        this.confirmAction = null;
        this.feedback = { tone: "success", text: `已终止 Worker @${action.workerName}` };
      }
    }, (msg) => {
      if (action.type === "kill" && !action.force && /dirty|unmerged|worktree/i.test(msg)) {
        this.confirmAction = { type: "kill", workerName: action.workerName, force: true, reason: msg };
        return true;
      }
      this.confirmAction = null;
      return false;
    });
  }

  handleInput(data) {
    if (this.composing) { this.composeInput.handleInput(data); this.requestRender?.(); return; }
    if (this.confirmAction) {
      if (data === "y" || data === "Y" || matchesKey(data, "enter")) { void this.executeConfirm(); return; }
      if (data === "n" || data === "N" || matchesKey(data, "escape")) {
        this.confirmAction = null;
        this.feedback = { tone: "muted", text: "已取消操作" };
        this.requestRender?.();
      }
      return;
    }
    if (matchesKey(data, "escape") || data === "q" || data === "Q") { this.done?.(); return; }
    const order = ["overview", "roster", "board"];
    if (matchesKey(data, "tab") || matchesKey(data, "right") || data === "l") this.activeTab = order[(order.indexOf(this.activeTab) + 1) % 3];
    else if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || data === "h") this.activeTab = order[(order.indexOf(this.activeTab) + 2) % 3];
    else if (data === "1" || data === "2" || data === "3") this.activeTab = order[Number(data) - 1];
    else if (matchesKey(data, "up") || data === "k") {
      if (this.activeTab === "board") this.boardOffset = Math.max(0, this.boardOffset - 1);
      else this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    } else if (matchesKey(data, "down") || data === "j") {
      if (this.activeTab === "board") this.boardOffset += 1;
      else this.selectedIndex = Math.min(Math.max(0, (this.overview?.workers?.length ?? 1) - 1), this.selectedIndex + 1);
    } else if (matchesKey(data, "pageUp")) this.boardOffset = Math.max(0, this.boardOffset - 6);
    else if (matchesKey(data, "pageDown")) this.boardOffset += 6;
    else if (data === "m" || data === "M" || data === "/") {
      const w = this.selectedWorker();
      if (w && w.state !== "killed" && !this.composeInput.getValue().trim()) this.composeInput.setValue(`@${w.name} `);
      this.composing = true;
      this.composeInput.focused = true;
    } else if (data === "w" || data === "W") {
      const w = this.selectedWorker();
      if (!w) this.feedback = { tone: "warning", text: "当前无可选 Worker" };
      else if (w.state === "killed") this.feedback = { tone: "warning", text: `@${w.name} 已终止，无法唤醒` };
      else if (w.state === "working") this.feedback = { tone: "muted", text: `@${w.name} 正在执行中，无需唤醒` };
      else this.confirmAction = { type: "wake", workerName: w.name, force: false };
    } else if (data === "x" || data === "X") {
      const w = this.selectedWorker();
      if (!w) this.feedback = { tone: "warning", text: "当前无可选 Worker" };
      else if (w.state === "killed") this.feedback = { tone: "muted", text: `@${w.name} 已处于终止状态` };
      else this.confirmAction = { type: "kill", workerName: w.name, force: false };
    } else if (data === "r" || data === "R") { void this.refresh(); return; }
    else return;
    this.requestRender?.();
  }

  handleMouse(event) {
    if (!event) return undefined;
    if (event.type === "wheel") {
      this.boardOffset = Number(event.wheelDelta ?? 0) < 0 ? Math.max(0, this.boardOffset - 3) : this.boardOffset + 3;
      this.requestRender?.();
      return { handled: true, render: true };
    }
    if ((event.type === "press" || event.type === "click") && event.button === "left" && this.lastLayout) {
      if (event.y === this.lastLayout.tabRowY) {
        const hit = this.lastLayout.tabHits.find((t) => event.x >= t.startX && event.x <= t.endX);
        if (hit) { this.activeTab = hit.id; this.requestRender?.(); return { handled: true, render: true }; }
      }
      const rowHit = this.lastLayout.workerRowYs.find((r) => r.y === event.y);
      if (rowHit) { this.selectedIndex = rowHit.index; this.requestRender?.(); return { handled: true, render: true }; }
      return { handled: true };
    }
    return undefined;
  }

  render(width) {
    const safeWidth = Math.max(16, Math.floor(width));
    const inputLines = this.composing ? this.composeInput.render(Math.max(8, safeWidth - 4)) : [];
    const layout = renderSwarmPanelLines({
      overview: this.overview, board: this.board, swarmId: this.swarmId, activeTab: this.activeTab,
      selectedIndex: this.selectedIndex, boardOffset: this.boardOffset, width: safeWidth,
      composing: this.composing, inputLines, confirmAction: this.confirmAction, feedback: this.feedback, theme: this.theme
    });
    this.boardOffset = Math.max(0, Math.min(this.boardOffset, layout.maxBoardOffset));
    this.lastLayout = layout;
    return layout.lines;
  }

  invalidate() {}
}
