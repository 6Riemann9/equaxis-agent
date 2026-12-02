/**
 * Companion PWA 前端脚本模块：基于 fetch + ReadableStream 消费带 Bearer 头的 SSE 流，
 * 并在失败时自动降级到 1.2s/4s 轮询；内置零依赖 SVG 协作拓扑面板与成本预算进度展示。
 */

export const APP_JS = `/* Companion web app. Talks to the same HTTP API the CLI uses. */
"use strict";

const TOKEN_KEY = "companion-token";
const NAMES_KEY = "companion-open";
const NL = String.fromCharCode(10);
const CR_RE = new RegExp(String.fromCharCode(13) + "$");
const POLL_MS = 4000;
const LIVE_MS = 1200;

const $ = (id) => document.getElementById(id);
const state = {
  teammate: localStorage.getItem(NAMES_KEY) || "",
  status: null,
  thread: null,
  progress: null,
  budget: null,
  topology: null,
  panel: "",
  timer: null,
  live: null,
  sseMode: false,
  globalAbort: null,
  globalRetry: null,
  refreshQueued: null,
  taskAbort: null,
  taskStreamId: ""
};

function token() { return localStorage.getItem(TOKEN_KEY) || ""; }

async function api(path, options) {
  const init = Object.assign({ headers: { authorization: "Bearer " + token() } }, options || {});
  if (init.body) init.headers = { authorization: "Bearer " + token(), "content-type": "application/json" };
  const res = await fetch(path, init);
  if (res.status === 401) throw Object.assign(new Error("unauthorized"), { code: 401 });
  if (!res.ok) {
    let detail = "HTTP " + res.status;
    try { detail = (await res.json()).error || detail; } catch (e) { void e; }
    throw Object.assign(new Error(detail), { code: res.status });
  }
  return res.json();
}

function post(path, body) { return api(path, { method: "POST", body: JSON.stringify(body) }); }

function esc(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function when(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  if (ms < 60000) return "just now";
  if (ms < 3600000) return Math.floor(ms / 60000) + "m ago";
  if (ms < 86400000) return Math.floor(ms / 3600000) + "h ago";
  return Math.floor(ms / 86400000) + "d ago";
}

function money(value) {
  const n = Number(value || 0);
  return "$" + n.toFixed(n < 0.01 ? 5 : 3);
}

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("show"), 2600);
}

function setConn(kind, text) {
  const el = $("conn");
  el.textContent = text;
  el.style.color = kind === "ok" ? "var(--ok)" : kind === "err" ? "var(--bad)" : "var(--dim)";
}

/* ---------------- SSE via fetch + ReadableStream ---------------- */

async function consumeSse(path, handlers) {
  const res = await fetch(path, {
    headers: {
      authorization: "Bearer " + token(),
      accept: "text/event-stream"
    },
    signal: handlers.signal
  });
  if (res.status === 401) throw Object.assign(new Error("unauthorized"), { code: 401 });
  if (!res.ok || !res.body) throw Object.assign(new Error("HTTP " + res.status), { code: res.status });
  if (handlers.onOpen) handlers.onOpen();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    buffer += decoder.decode(step.value, { stream: true });
    const frames = buffer.split(NL + NL);
    buffer = frames.pop() || "";
    for (const frame of frames) {
      const trimmed = frame.trim();
      if (!trimmed || trimmed.startsWith(":")) continue;
      let eventName = "message";
      const dataLines = [];
      for (const rawLine of frame.split(NL)) {
        const line = rawLine.replace(CR_RE, "");
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length && handlers.onEvent) {
        handlers.onEvent(eventName, dataLines.join(NL));
      }
    }
  }
}

function scheduleRefresh() {
  if (state.refreshQueued) return;
  state.refreshQueued = setTimeout(() => {
    state.refreshQueued = null;
    refresh();
  }, 120);
}

function stopGlobalStream() {
  clearTimeout(state.globalRetry);
  state.globalRetry = null;
  if (state.globalAbort) {
    state.globalAbort.abort();
    state.globalAbort = null;
  }
  state.sseMode = false;
}

function startGlobalStream() {
  if (!token() || document.hidden) return;
  if (state.globalAbort) return;
  const controller = new AbortController();
  state.globalAbort = controller;
  consumeSse("/events", {
    signal: controller.signal,
    onOpen() {
      state.sseMode = true;
      setConn("ok", "live · sse");
    },
    onEvent(name, raw) {
      if (name === "budget") {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.kind === "budget_exceeded") toast(parsed.text || "budget exceeded");
        } catch (e) { void e; }
      }
      if (name === "task" || name === "feed" || name === "approvals" || name === "budget") {
        scheduleRefresh();
      }
    }
  }).catch((error) => {
    if (controller.signal.aborted) return;
    if (error && error.code === 401) {
      setConn("err", "bad token");
      openPanel("settings");
      return;
    }
    setConn("ok", "live · poll");
  }).finally(() => {
    if (state.globalAbort === controller) state.globalAbort = null;
    state.sseMode = false;
    if (!controller.signal.aborted && token() && !document.hidden) {
      clearTimeout(state.globalRetry);
      state.globalRetry = setTimeout(startGlobalStream, 5000);
    }
  });
}

function stopTaskStream() {
  if (state.taskAbort) {
    state.taskAbort.abort();
    state.taskAbort = null;
  }
  state.taskStreamId = "";
}

function syncTaskStream(runningTask) {
  if (!runningTask || !token() || document.hidden) {
    stopTaskStream();
    return;
  }
  if (state.taskStreamId === runningTask.id && state.taskAbort) return;
  stopTaskStream();
  const controller = new AbortController();
  state.taskAbort = controller;
  state.taskStreamId = runningTask.id;
  consumeSse("/progress/" + encodeURIComponent(runningTask.id) + "/stream", {
    signal: controller.signal,
    onEvent(name, raw) {
      let data = null;
      try { data = JSON.parse(raw); } catch { return; }
      if (name === "progress") {
        state.progress = { taskId: runningTask.id, status: data.status || "running", progress: data };
        renderChat();
      } else if (name === "done") {
        stopTaskStream();
        scheduleRefresh();
      }
    }
  }).catch(() => {
    // SSE 失败时自动回退到 1.2s LIVE_MS 轮询
  }).finally(() => {
    if (state.taskAbort === controller) {
      state.taskAbort = null;
      state.taskStreamId = "";
    }
  });
}

/* ---------------- sidebar ---------------- */

function initials(name) {
  return String(name).replace(/[^a-z0-9]/gi, " ").trim().split(/\\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
}

function budgetClass(spend, limit) {
  if (limit === null || limit === undefined || limit <= 0) return "";
  const ratio = spend / limit;
  if (ratio >= 1) return "over";
  if (ratio >= 0.8) return "warn";
  return "";
}

function renderBudgetStrip(budget) {
  const host = $("budget-strip");
  if (!host) return;
  if (!budget || (budget.teamBudgetUsd === null && !(budget.teammates || []).some((t) => t.budgetUsd !== null))) {
    host.hidden = true;
    host.innerHTML = "";
    return;
  }
  host.hidden = false;
  if (budget.teamBudgetUsd !== null) {
    const pct = budget.teamBudgetUsd > 0 ? Math.min(100, Math.round((budget.teamSpendUsd / budget.teamBudgetUsd) * 100)) : 100;
    const cls = budgetClass(budget.teamSpendUsd, budget.teamBudgetUsd);
    host.innerHTML = '<div class="budget-head"><span>Team budget</span><strong>' + esc(money(budget.teamSpendUsd)) + " / " + esc(money(budget.teamBudgetUsd)) + "</strong></div>"
      + '<div class="budget-bar"><div class="budget-fill ' + cls + '" style="width:' + pct + '%"></div></div>';
  } else {
    host.innerHTML = '<div class="budget-head"><span>Team spend</span><strong>' + esc(money(budget.teamSpendUsd || 0)) + "</strong></div>";
  }
}

function renderBots(status) {
  const host = $("botlist");
  const bots = status.teammateDetails || [];
  if (!bots.length) {
    host.innerHTML = '<p class="muted" style="padding:8px">No teammates yet. Create one with <code>companion create &lt;name&gt;</code>.</p>';
    return;
  }
  host.innerHTML = bots.map((bot) => {
    const running = bot.running;
    const last = bot.lastTask;
    const preview = running
      ? "working: " + running.instruction.slice(0, 42)
      : last
        ? (last.status === "failed" ? "failed: " : "") + String(last.instruction || "").slice(0, 42)
        : (bot.persona || "idle").slice(0, 42);
    const dot = running ? "busy" : "live";
    const active = state.teammate === bot.name ? " active" : "";
    const spendVal = bot.spend && bot.spend.totalCostUsd ? bot.spend.totalCostUsd : 0;
    const spendBadge = bot.budgetUsd !== null && bot.budgetUsd !== undefined
      ? money(spendVal) + "/" + money(bot.budgetUsd)
      : (spendVal ? money(spendVal) : "");
    return '<button class="bot' + active + '" data-name="' + esc(bot.name) + '">'
      + '<span class="avatar' + (running ? " busy" : "") + '">' + esc(initials(bot.name)) + "</span>"
      + '<span class="who"><span class="name">' + esc(bot.name)
      + (spendBadge ? ' <span class="muted" style="font-weight:400;font-size:11px">' + esc(spendBadge) + "</span>" : "")
      + '</span><span class="preview">' + esc(preview) + "</span></span>"
      + '<span class="dot ' + dot + '"></span>'
      + "</button>";
  }).join("");
}

/* ---------------- chat ---------------- */

function bubble(turn) {
  const mine = '<div class="row me"><div class="bubble">' + esc(turn.instruction) + "</div></div>";
  if (turn.status === "pending") {
    return mine + '<div class="row bot"><div class="bubble"><span class="typing"><i></i><i></i><i></i></span>'
      + ' <span class="muted">queued</span>'
      + ' <button class="ghost danger cancel-task" data-id="' + esc(turn.id) + '">cancel</button>'
      + "</div></div>";
  }
  const failed = turn.status === "failed";
  const body = turn.result || turn.error || (turn.status === "cancelled" ? "(cancelled)" : "(running…)");
  const meta = [turn.status, turn.usage ? (turn.usage.totalTokens ? turn.usage.totalTokens + " tok" : "") : "", turn.usage && turn.usage.costUsd ? money(turn.usage.costUsd) : "", when(turn.finishedAt || turn.createdAt)]
    .filter(Boolean).join(" · ");
  const chips = [];
  if (turn.artifacts && turn.artifacts.counts) chips.push('<span class="chip">' + esc(artifactLabel(turn.artifacts.counts)) + "</span>");
  return mine
    + '<div class="row bot' + (failed ? " err" : "") + '"><div class="bubble">'
    + '<div class="author">' + esc(state.teammate || "teammate") + "</div>"
    + '<div class="msgtext">' + esc(String(body).slice(0, 4000)) + "</div>"
    + '<div class="meta">' + esc(meta)
    + (turn.artifacts && turn.artifacts.counts ? ' <button class="ghost show-files" data-id="' + esc(turn.id) + '">files</button>' : "")
    + "</div>"
    + '<div class="files" id="files-' + esc(turn.id) + '" hidden></div>'
    + (chips.length ? '<div class="chips">' + chips.join("") + "</div>" : "")
    + "</div></div>";
}

function cancelButton(progress) {
  if (!progress || !progress.taskId) return "";
  return ' <button class="ghost danger cancel-task" data-id="' + esc(progress.taskId) + '">stop</button>';
}

function typingBubble(progress) {
  if (!progress) return "";
  const stateText = progress.progress || {};
  const thinking = stateText.thinking ? '<div class="thinking">' + esc(stateText.thinking.slice(-600)) + "</div>" : "";
  const tools = (stateText.tools || []).length
    ? '<div class="tools">' + stateText.tools.slice(-4).map((tool) => "<div>" + (tool.running ? "▸ " : "✓ ") + esc(tool.name) + " " + esc(tool.args) + "</div>").join("") + "</div>"
    : "";
  const text = stateText.text ? '<div class="msgtext">' + esc(stateText.text.slice(-2000)) + "</div>" : "";
  const label = text || thinking || tools ? "" : '<span class="typing"><i></i><i></i><i></i></span> <span class="muted">working…</span>';
  return '<div class="row bot"><div class="bubble">'
    + '<div class="author">' + esc(state.teammate || "teammate") + "</div>"
    + label + text + thinking + tools + cancelButton(progress) + "</div></div>";
}

function renderChat() {
  const host = $("messages");
  const thread = state.thread;
  if (!thread) { host.innerHTML = ""; return; }
  const turns = thread.turns || [];
  if (!turns.length) {
    host.innerHTML = '<div class="empty">Nothing here yet.' + NL + '<span class="muted">Write a message below — it runs in its own workspace, with its own files and memory.</span></div>';
    return;
  }
  const running = turns.find((turn) => turn.status === "running");
  const body = turns.map(bubble).join("");
  const live = running ? typingBubble(state.progress) : "";
  host.innerHTML = body + live + (thread.continuous ? "" : '<p class="muted" style="text-align:center;font-size:12px">cold start: this teammate does not keep context between tasks</p>');
  host.scrollTop = host.scrollHeight;
}

function openTeammate(name) {
  state.teammate = name;
  localStorage.setItem(NAMES_KEY, name);
  $("chatpane").hidden = false;
  document.body.classList.add("chat-open");
  $("chat-name").textContent = "@" + name;
  state.thread = null;
  state.progress = null;
  stopTaskStream();
  $("messages").innerHTML = '<div class="empty">loading…</div>';
  refresh();
}

function showList() {
  state.teammate = "";
  localStorage.removeItem(NAMES_KEY);
  stopTaskStream();
  document.body.classList.remove("chat-open");
  $("chatpane").hidden = true;
}

/* ---------------- data ---------------- */

async function refresh() {
  if (!token()) { stopGlobalStream(); stopTaskStream(); openPanel("settings"); setConn("err", "no token"); return; }
  try {
    const status = await api("/status");
    state.status = status;
    state.budget = status.budget || null;
    renderBots(status);
    renderBudgetStrip(state.budget);
    setConn("ok", state.sseMode ? "live · sse" : "live");
    startGlobalStream();
    if (state.teammate) {
      const bot = (status.teammateDetails || []).find((entry) => entry.name === state.teammate);
      $("chat-sub").textContent = bot
        ? [
            bot.model || "default model",
            "context: " + (bot.context ? "continuous" : "cold start"),
            bot.spend && bot.spend.totalCostUsd ? money(bot.spend.totalCostUsd) : ""
          ].filter(Boolean).join(" · ")
        : "";
      state.thread = await api("/thread/" + encodeURIComponent(state.teammate) + "?n=30");
      const running = (state.thread.turns || []).find((turn) => turn.status === "running");
      if (running) {
        if (!state.taskStreamId || state.taskStreamId !== running.id) {
          state.progress = await api("/progress/" + encodeURIComponent(running.id)).catch(() => null);
        }
        syncTaskStream(running);
      } else {
        state.progress = null;
        stopTaskStream();
      }
      renderChat();
    } else {
      stopTaskStream();
    }
    const approvals = await api("/approvals").catch(() => ({ pending: [] }));
    const badge = $("approvals-badge");
    badge.hidden = !(approvals.pending || []).length;
    badge.textContent = String((approvals.pending || []).length);
    if (state.panel === "approvals") renderApprovals(approvals);
    else if (state.panel === "topology") loadTopology();
    else if (state.panel === "budget") loadBudget();
  } catch (error) {
    if (error.code === 401) { stopGlobalStream(); stopTaskStream(); setConn("err", "bad token"); openPanel("settings"); }
    else setConn("err", "offline");
  }
}

function startPolling() {
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (!document.hidden && !state.sseMode) refresh();
  }, POLL_MS);
  clearInterval(state.live);
  state.live = setInterval(async () => {
    if (document.hidden || !state.teammate || !state.thread) return;
    const running = (state.thread.turns || []).find((turn) => turn.status === "running");
    if (!running || state.taskStreamId === running.id) return;
    try {
      state.progress = await api("/progress/" + encodeURIComponent(running.id));
      renderChat();
    } catch { /* transient */ }
  }, LIVE_MS);
}

/* ---------------- panels ---------------- */

function openPanel(kind) {
  state.panel = kind;
  const titles = {
    approvals: "Needs your approval",
    routines: "Scheduled routines",
    topology: "Collaboration topology",
    budget: "Cost budgets",
    settings: "Connection",
    log: "Task log"
  };
  $("panel-title").textContent = titles[kind] || kind;
  $("panel").hidden = false;
  $("panel-body").innerHTML = '<p class="muted">loading…</p>';
  if (kind === "approvals") loadApprovals();
  else if (kind === "routines") loadRoutines();
  else if (kind === "topology") loadTopology();
  else if (kind === "budget") loadBudget();
  else if (kind === "settings") renderSettings();
  else if (kind === "log") renderLog();
}

function closePanel() {
  state.panel = "";
  $("panel").hidden = true;
}

async function loadApprovals() {
  try { renderApprovals(await api("/approvals")); }
  catch (error) { $("panel-body").innerHTML = '<p class="muted">' + esc(error.message) + "</p>"; }
}

function renderApprovals(payload) {
  const pending = (payload && payload.pending) || [];
  const history = (payload && payload.history) || [];
  const body = $("panel-body");
  if (!pending.length) {
    body.innerHTML = '<p class="muted">Nothing waiting. High-risk teammate actions park here until you decide.</p>'
      + (history.length ? '<h4 class="muted">recent decisions</h4>' + history.slice(0, 8).map((entry) =>
        '<div class="card"><div class="row2"><span>' + esc(entry.requestId.slice(0, 8)) + "</span><span class=\\"muted\\" style=\\"margin-left:auto\\">" + esc(entry.decision) + "</span></div></div>").join("") : "");
    return;
  }
  body.innerHTML = pending.map((request) =>
    '<div class="card"><div class="row2"><strong>' + esc(request.toolName) + "</strong>"
    + '<span class="muted" style="margin-left:auto">' + esc(Math.round((request.ageMs || 0) / 1000)) + "s ago</span></div>"
    + '<div class="reason">' + esc(request.reason) + "</div>"
    + (request.summary ? "<pre>" + esc(String(request.summary).slice(0, 1200)) + "</pre>" : "")
    + '<div class="actions">'
    + '<button class="approve primary" data-id="' + esc(request.requestId) + '">Approve</button>'
    + '<button class="deny danger" data-id="' + esc(request.requestId) + '">Deny</button>'
    + "</div></div>"
  ).join("");
}

async function loadRoutines() {
  const body = $("panel-body");
  const status = state.status || await api("/status").catch(() => ({ routineDetails: [], teammates: [] })).then((value) => value);
  const routines = status.routineDetails || [];
  const teammates = status.teammates || [];
  body.innerHTML = '<div id="routine-form">'
    + '<div class="field"><label>Teammate</label><select id="routine-teammate">' + teammates.map((name) => '<option value="' + esc(name) + '">@' + esc(name) + "</option>").join("") + "</select></div>"
    + '<div class="field"><label>Every</label><select id="routine-every">'
    + '<option value="15m">every 15m</option><option value="30m" selected>every 30m</option>'
    + '<option value="1h">every 1h</option><option value="6h">every 6h</option><option value="1d">every 1d</option>'
    + "</select></div>"
    + '<div class="field"><label>Instruction</label><textarea id="routine-instruction" rows="3" placeholder="What should run on this schedule?"></textarea></div>'
    + '<div class="actions"><button id="routine-save" class="primary">Create routine</button><span id="routine-msg" class="muted"></span></div>'
    + "</div><div id='routines' style='margin-top:14px'></div>"
    + (teammates.length ? "" : '<p class="muted">Create a teammate first.</p>');
  $("routines").innerHTML = routines.length
    ? routines.map((routine) =>
      '<div class="card"><div class="row2"><strong>@' + esc(routine.teammate) + "</strong>"
      + '<span class="muted">every ' + esc(Math.round(routine.everyMs / 60000)) + "m</span>"
      + '<span class="muted" style="margin-left:auto">' + esc(routine.nextRunAt ? "next " + when(routine.nextRunAt) : "due now") + "</span>"
      + '<button class="ghost remove-routine danger" data-id="' + esc(routine.id) + '">remove</button></div>'
      + '<div class="muted" style="margin-top:6px">' + esc(routine.instruction) + "</div></div>").join("")
    : '<p class="muted">No routines.</p>';
}

function renderTopologySvg(topo) {
  const nodes = (topo && topo.nodes) || [];
  const edges = (topo && topo.edges) || [];
  const W = 380;
  const H = 250;
  if (!nodes.length) {
    return '<svg class="topo-svg" viewBox="0 0 380 120" role="img" aria-label="Collaboration topology"><text x="190" y="64" text-anchor="middle" class="topo-node-sub">No teammates yet</text></svg>';
  }
  const pos = {};
  const cx = W / 2;
  const cy = H / 2;
  const rx = nodes.length <= 2 ? 95 : 122;
  const ry = nodes.length <= 2 ? 1 : 80;
  nodes.forEach((node, idx) => {
    const angle = (Math.PI * 2 * idx) / nodes.length - Math.PI / 2;
    pos[node.name] = {
      x: Math.round(cx + Math.cos(angle) * rx),
      y: Math.round(cy + Math.sin(angle) * ry)
    };
  });
  const colors = { delegate: "var(--accent-ink)", hire: "var(--ok)", message: "var(--warn)", report: "var(--dim)" };
  const svgEdges = edges.map((edge, idx) => {
    const a = pos[edge.from];
    const b = pos[edge.to];
    if (!a || !b) return "";
    const stroke = colors[edge.kind] || "var(--dim)";
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const pad = 24;
    const sx = a.x + (dx / len) * pad;
    const sy = a.y + (dy / len) * pad;
    const tx = b.x - (dx / len) * (pad + 4);
    const ty = b.y - (dy / len) * (pad + 4);
    const offset = ((idx % 3) - 1) * 14;
    const mx = (sx + tx) / 2 - (dy / len) * offset;
    const my = (sy + ty) / 2 + (dx / len) * offset;
    return '<path d="M ' + sx.toFixed(1) + " " + sy.toFixed(1) + " Q " + mx.toFixed(1) + " " + my.toFixed(1) + " " + tx.toFixed(1) + " " + ty.toFixed(1)
      + '" fill="none" stroke="' + stroke + '" stroke-width="1.8" marker-end="url(#topo-arrow)"/>'
      + '<text x="' + mx.toFixed(1) + '" y="' + (my - 3).toFixed(1) + '" text-anchor="middle" class="topo-edge-label">'
      + esc(edge.kind + " x" + edge.count) + "</text>";
  }).join("");
  const svgNodes = nodes.map((node) => {
    const p = pos[node.name];
    const stroke = node.activeTasks ? "var(--warn)" : "var(--accent-ink)";
    return '<g transform="translate(' + p.x + "," + p.y + ')">'
      + '<circle r="21" fill="var(--card)" stroke="' + stroke + '" stroke-width="2"/>'
      + '<text y="4" text-anchor="middle" class="topo-node-label">@' + esc(node.name.slice(0, 10)) + "</text>"
      + '<text y="33" text-anchor="middle" class="topo-node-sub">' + esc(money(node.spendUsd || 0)) + "</text>"
      + "</g>";
  }).join("");
  return '<svg class="topo-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Collaboration topology">'
    + '<defs><marker id="topo-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">'
    + '<path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent-ink)"/></marker></defs>'
    + svgEdges + svgNodes + "</svg>";
}

async function loadTopology() {
  try {
    const topo = await api("/topology");
    state.topology = topo;
    renderTopology(topo);
  } catch (error) {
    $("panel-body").innerHTML = '<p class="muted">' + esc(error.message) + "</p>";
  }
}

function renderTopology(topo) {
  const body = $("panel-body");
  const edges = (topo && topo.edges) || [];
  const chains = (topo && topo.chains) || [];
  const summary = (topo && topo.summary) || {};
  body.innerHTML = renderTopologySvg(topo)
    + '<div class="topo-legend">'
    + '<span class="chip">nodes: ' + esc(summary.teammates || 0) + "</span>"
    + '<span class="chip">delegations: ' + esc(summary.delegations || 0) + "</span>"
    + '<span class="chip">hires: ' + esc(summary.hires || 0) + "</span>"
    + '<span class="chip">messages: ' + esc(summary.messages || 0) + "</span>"
    + "</div>"
    + (edges.length
      ? edges.map((edge) => '<div class="card"><div class="row2"><strong>@' + esc(edge.from) + " → @" + esc(edge.to) + "</strong>"
          + '<span class="chip" style="margin-left:auto">' + esc(edge.kind + " · " + edge.count) + "</span></div></div>").join("")
      : '<p class="muted">No collaboration edges recorded yet.</p>')
    + (chains.length
      ? '<h4 class="muted">Recent delegation chains</h4>' + chains.slice(-6).reverse().map((c) =>
          '<div class="card"><div class="row2"><span>@' + esc(c.from) + " → @" + esc(c.to) + "</span>"
          + '<span class="muted" style="margin-left:auto">' + esc(c.status) + " · depth " + esc(c.depth) + "</span></div></div>").join("")
      : "");
}

async function loadBudget() {
  try {
    const budget = await api("/budget");
    state.budget = budget;
    renderBudgetStrip(budget);
    renderBudgetPanel(budget);
  } catch (error) {
    $("panel-body").innerHTML = '<p class="muted">' + esc(error.message) + "</p>";
  }
}

function renderBudgetPanel(budget) {
  const teamPct = budget.teamBudgetUsd ? Math.min(100, Math.round((budget.teamSpendUsd / budget.teamBudgetUsd) * 100)) : 0;
  const teamCls = budgetClass(budget.teamSpendUsd, budget.teamBudgetUsd);
  const rows = (budget.teammates || []).map((t) => {
    const pct = t.budgetUsd ? Math.min(100, Math.round((t.spendUsd / t.budgetUsd) * 100)) : 0;
    const cls = budgetClass(t.spendUsd, t.budgetUsd);
    return '<div class="card"><div class="row2"><strong>@' + esc(t.name) + "</strong>"
      + '<span class="muted" style="margin-left:auto">' + esc(money(t.spendUsd)) + (t.budgetUsd !== null ? " / " + esc(money(t.budgetUsd)) : " (unlimited)") + "</span></div>"
      + (t.budgetUsd !== null ? '<div class="budget-bar" style="margin-top:8px"><div class="budget-fill ' + cls + '" style="width:' + pct + '%"></div></div>' : "")
      + '<div class="actions"><input class="teammate-budget-input" data-name="' + esc(t.name) + '" type="number" min="0" step="0.01" placeholder="USD cap (empty = clear)" value="' + (t.budgetUsd !== null ? esc(t.budgetUsd) : "") + '">'
      + '<button class="save-teammate-budget" data-name="' + esc(t.name) + '">Set</button></div></div>';
  }).join("");
  $("panel-body").innerHTML = '<div class="card">'
    + '<div class="row2"><strong>Team budget</strong><span class="muted" style="margin-left:auto">'
    + esc(money(budget.teamSpendUsd || 0)) + (budget.teamBudgetUsd !== null ? " / " + esc(money(budget.teamBudgetUsd)) : " (unlimited)") + "</span></div>"
    + (budget.teamBudgetUsd !== null ? '<div class="budget-bar" style="margin-top:8px"><div class="budget-fill ' + teamCls + '" style="width:' + teamPct + '%"></div></div>' : "")
    + '<div class="field" style="margin-top:12px"><label>Team cap (USD, empty to clear)</label>'
    + '<input id="team-budget-input" type="number" min="0" step="0.01" placeholder="e.g. 5.00" value="' + (budget.teamBudgetUsd !== null ? esc(budget.teamBudgetUsd) : "") + '"></div>'
    + '<div class="actions"><button id="team-budget-save" class="primary">Update team cap</button></div></div>'
    + (rows || '<p class="muted">No teammates yet.</p>');
}

function renderSettings() {
  $("panel-body").innerHTML = '<div class="card">'
    + '<p class="muted">Paste the bearer token printed by <code>companion serve</code> (it lives in <code>.pi/companion/webhook-token</code>). It stays in this browser only.</p>'
    + '<div class="field"><label>Token</label><input id="token-input" type="password" placeholder="bearer token" value="' + esc(token()) + '"></div>'
    + '<div class="actions"><button id="token-save" class="primary">Save</button></div>'
    + "</div>";
}

async function renderLog() {
  if (!state.teammate) { $("panel-body").innerHTML = '<p class="muted">Open a teammate first.</p>'; return; }
  const turns = (state.thread && state.thread.turns) || [];
  const target = turns.slice().reverse().find((turn) => turn.status === "running") || turns[turns.length - 1];
  if (!target) { $("panel-body").innerHTML = '<p class="muted">No task yet.</p>'; return; }
  try {
    const payload = await api("/log/" + encodeURIComponent(target.id) + "?lines=120");
    $("panel-body").innerHTML = '<p class="muted">' + esc(target.id.slice(0, 8)) + " · " + esc(target.status) + "</p><pre style=\\"margin:0;font:12px/1.4 var(--mono);white-space:pre-wrap;color:var(--ink-soft);background:var(--sunken);border-radius:10px;padding:12px\\">"
      + esc((payload.lines || []).join(NL)) + "</pre>";
  } catch (error) {
    $("panel-body").innerHTML = '<p class="muted">' + esc(error.message) + "</p>";
  }
}

/* ---------------- artifacts ---------------- */

function artifactLabel(counts) {
  const parts = [];
  if (counts.added) parts.push(counts.added + " added");
  if (counts.modified) parts.push(counts.modified + " modified");
  if (counts.deleted) parts.push(counts.deleted + " deleted");
  return parts.join(", ") || "no file changes";
}

async function showFiles(taskId) {
  const host = document.getElementById("files-" + taskId);
  if (!host) return;
  if (!host.hidden) { host.hidden = true; return; }
  host.hidden = false;
  host.innerHTML = '<p class="muted">loading…</p>';
  try {
    const manifest = await api("/artifacts/" + encodeURIComponent(taskId));
    const rows = [];
    const add = (kind, item) => {
      rows.push('<div class="file"><span class="muted" style="width:64px">' + esc(kind) + "</span>"
        + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis">' + esc(item.path) + "</span>"
        + '<a href="/artifact/' + encodeURIComponent(taskId) + '/raw?path=' + encodeURIComponent(item.path) + '">get</a>'
        + (kind !== "deleted" && item.diffable ? ' <button class="ghost diff-btn" data-id="' + esc(taskId) + '" data-path="' + esc(item.path) + '">diff</button>' : "")
        + "</div>");
    };
    (manifest.added || []).forEach((item) => add("added", item));
    (manifest.modified || []).forEach((item) => add("modified", item));
    (manifest.deleted || []).forEach((item) => add("deleted", item));
    host.innerHTML = '<div class="card" style="padding:8px 10px">' + (rows.join("") || '<span class="muted">no file changes</span>') + "</div>"
      + '<div class="actions" style="display:flex;gap:8px;margin-top:8px">'
      + '<a class="chip" href="/patch/' + encodeURIComponent(taskId) + '">patch</a>'
      + '<button class="ghost danger revert-task" data-id="' + esc(taskId) + '">revert task</button>'
      + "</div>"
      + '<div class="diff" id="diff-' + esc(taskId) + '" hidden></div>';
  } catch (error) {
    host.innerHTML = '<p class="muted">' + esc(error.message) + "</p>";
  }
}

async function showDiff(taskId, relPath) {
  const box = document.getElementById("diff-" + taskId);
  if (!box) return;
  box.hidden = false;
  box.textContent = "loading…";
  try {
    const diff = await api("/artifact/" + encodeURIComponent(taskId) + "/diff?path=" + encodeURIComponent(relPath));
    box.innerHTML = (diff.hunks || []).map((hunk) => {
      const cls = hunk.type === "added" ? "a" : hunk.type === "removed" ? "r" : "c";
      const sign = hunk.type === "added" ? "+" : hunk.type === "removed" ? "-" : " ";
      return '<span class="' + cls + '">' + esc(sign + " " + hunk.text) + "</span>";
    }).join(NL);
  } catch (error) {
    box.textContent = error.message;
  }
}

/* ---------------- events ---------------- */

$("botlist").addEventListener("click", (event) => {
  const button = event.target.closest(".bot");
  if (!button) return;
  openTeammate(button.dataset.name);
});

$("send").addEventListener("click", async () => {
  const input = $("input");
  const text = input.value.trim();
  if (!text || !state.teammate) return;
  input.value = "";
  input.style.height = "auto";
  $("send").disabled = true;
  try {
    await post("/task/" + encodeURIComponent(state.teammate), { instruction: text });
    toast(state.status && state.status.queue ? "queued for @" + state.teammate : "queued");
    await refresh();
  } catch (error) {
    toast("send failed: " + error.message);
    input.value = text;
  } finally {
    $("send").disabled = false;
  }
});

$("input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("send").click();
  }
});
$("input").addEventListener("input", (event) => {
  const el = event.target;
  el.style.height = "auto";
  el.style.height = Math.min(140, el.scrollHeight) + "px";
});

$("messages").addEventListener("click", async (event) => {
  const target = event.target;
  if (target.classList.contains("show-files")) { showFiles(target.dataset.id); return; }
  if (target.classList.contains("diff-btn")) { showDiff(target.dataset.id, target.dataset.path); return; }
  if (target.classList.contains("revert-task")) {
    const id = target.dataset.id;
    if (!confirm("Undo every change this task made in its workspace?")) return;
    target.disabled = true;
    try {
      const result = await post("/revert/" + encodeURIComponent(id), {});
      toast("reverted: " + result.restored.length + " restored, " + result.removed.length + " removed");
      await refresh();
    } catch (error) {
      target.disabled = false;
      toast("revert refused: " + error.message);
    }
    return;
  }
  if (target.classList.contains("cancel-task")) {
    target.disabled = true;
    try {
      const result = await post("/cancel/" + encodeURIComponent(target.dataset.id), {});
      toast(result.state === "cancelling" ? "stop requested — the worker will end it" : "cancelled");
      await refresh();
    } catch (error) { toast("cancel failed: " + error.message); target.disabled = false; }
  }
});

$("panel-body").addEventListener("click", async (event) => {
  const target = event.target;
  if (target.id === "routine-save") {
    const teammate = $("routine-teammate").value;
    const every = $("routine-every").value;
    const instruction = $("routine-instruction").value.trim();
    const msg = $("routine-msg");
    if (!instruction) { msg.textContent = "write an instruction first"; return; }
    target.disabled = true;
    try {
      await post("/routine", { teammate, instruction, every });
      await refresh();
      await loadRoutines();
    } catch (error) {
      msg.textContent = error.message;
      target.disabled = false;
    }
    return;
  }
  if (target.classList.contains("remove-routine")) {
    target.disabled = true;
    try {
      await post("/routine/" + encodeURIComponent(target.dataset.id) + "/remove", {});
      await loadRoutines();
    } catch (error) { toast(error.message); }
    return;
  }
  if (target.id === "team-budget-save") {
    const raw = $("team-budget-input").value.trim();
    const teamBudgetUsd = raw === "" ? null : Number(raw);
    try {
      await post("/budget", { teamBudgetUsd });
      toast("team budget updated");
      await loadBudget();
      await refresh();
    } catch (error) { toast(error.message); }
    return;
  }
  if (target.classList.contains("save-teammate-budget")) {
    const name = target.dataset.name;
    const input = $("panel-body").querySelector('.teammate-budget-input[data-name="' + name + '"]');
    const raw = input ? input.value.trim() : "";
    const budgetUsd = raw === "" ? null : Number(raw);
    try {
      await post("/budget", { teammate: name, budgetUsd });
      toast("budget updated for @" + name);
      await loadBudget();
      await refresh();
    } catch (error) { toast(error.message); }
    return;
  }
  if (target.id === "token-save") {
    localStorage.setItem(TOKEN_KEY, $("token-input").value.trim());
    closePanel();
    stopGlobalStream();
    refresh();
    return;
  }
  const decision = target.classList.contains("approve") ? "approve" : target.classList.contains("deny") ? "deny" : null;
  if (decision) {
    target.disabled = true;
    try {
      await post("/approval/" + encodeURIComponent(target.dataset.id), { decision });
      await loadApprovals();
      await refresh();
    } catch (error) { toast(error.message); target.disabled = false; }
  }
});

$("refresh").addEventListener("click", refresh);
$("back").addEventListener("click", showList);
$("panel-close").addEventListener("click", closePanel);
$("panel").addEventListener("click", (event) => { if (event.target.id === "panel") closePanel(); });
$("open-approvals").addEventListener("click", () => openPanel("approvals"));
$("open-routines").addEventListener("click", () => openPanel("routines"));
$("open-topology").addEventListener("click", () => openPanel("topology"));
$("open-budget").addEventListener("click", () => openPanel("budget"));
$("open-settings").addEventListener("click", () => openPanel("settings"));
$("chat-log").addEventListener("click", () => openPanel("log"));
$("chat-reset").addEventListener("click", async () => {
  if (!state.teammate) return;
  try {
    await post("/reset/" + encodeURIComponent(state.teammate), {});
    toast("conversation cleared");
    await refresh();
  } catch (error) { toast(error.message); }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stopGlobalStream(); stopTaskStream(); }
  else refresh();
});

refresh();
startPolling();
if (!state.teammate) showList();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
`;
