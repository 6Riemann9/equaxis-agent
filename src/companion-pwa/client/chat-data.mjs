export const APP_CHAT_AND_DATA_JS = `/* ---------------- sidebar ---------------- */

function initials(name) {
  return String(name).replace(/[^a-z0-9]/gi, " ").trim().split(/\\\\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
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
    state.online = true;
    const oq = getOfflineQueue();
    if (!oq.isOnline() || oq.list().length) void oq.setOnline(true);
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
    const approvals = await api("/approvals").catch(() => readApprovalsCache());
    saveApprovalsCache(approvals);
    const badge = $("approvals-badge");
    badge.hidden = !((approvals.pending || []).length + oq.list().length);
    updateApprovalsBadge(approvals);
    if (state.panel === "approvals") renderApprovals(approvals);
    else if (state.panel === "topology") loadTopology();
    else if (state.panel === "budget") loadBudget();
  } catch (error) {
    if (error.code === 401) { stopGlobalStream(); stopTaskStream(); setConn("err", "bad token"); openPanel("settings"); }
    else {
      state.online = false;
      const oq = getOfflineQueue();
      void oq.setOnline(false);
      const qCount = oq.list().length;
      setConn("err", qCount ? "offline · " + qCount + " queued" : "offline");
      updateApprovalsBadge(state.approvals || readApprovalsCache());
    }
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
}`;
