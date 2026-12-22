export const APP_PANELS_AND_ARTIFACTS_JS = `/* ---------------- panels ---------------- */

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
  try {
    const payload = await api("/approvals");
    saveApprovalsCache(payload);
    renderApprovals(payload);
  } catch (error) {
    const cached = readApprovalsCache();
    if ((cached.pending || []).length || getOfflineQueue().list().length) {
      renderApprovals(cached);
    } else {
      $("panel-body").innerHTML = buildOfflineApprovalHtml({ pending: [], queueState: getOfflineQueue().getState(), online: state.online })
        + '<p class="muted">' + esc(error.message) + "</p>";
    }
  }
}

function renderApprovals(payload) {
  const pending = (payload && payload.pending) || [];
  const history = (payload && payload.history) || [];
  const oq = getOfflineQueue();
  const qState = oq.getState();
  const queuedByReq = new Map((qState.items || []).map((item) => [item.requestId, item]));
  const body = $("panel-body");
  const queueBox = buildOfflineApprovalHtml({ pending, queueState: qState, online: oq.isOnline() });
  if (!pending.length) {
    body.innerHTML = queueBox
      + '<p class="muted">Nothing waiting. High-risk teammate actions park here until you decide.</p>'
      + (history.length ? '<h4 class="muted">recent decisions</h4>' + history.slice(0, 8).map((entry) =>
        '<div class="card"><div class="row2"><span>' + esc(entry.requestId.slice(0, 8)) + '</span><span class="muted" style="margin-left:auto">' + esc(entry.decision) + "</span></div></div>").join("") : "");
    return;
  }
  body.innerHTML = queueBox + pending.map((request) => {
    const staged = queuedByReq.get(request.requestId);
    const diffText = request.diff || request.patch || "";
    const diffKey = "apr-" + request.requestId;
    if (diffText && !state.diffViews[diffKey]) {
      const parsed = __companionHunkDiff.parseUnifiedDiff(diffText);
      state.diffViews[diffKey] = { parsed, state: __companionHunkDiff.createHunkDiffState(parsed) };
    }
    const diffHtml = diffText && state.diffViews[diffKey]
      ? '<div class="diff-host" data-diff-key="' + esc(diffKey) + '" style="margin-top:8px">'
        + __companionHunkDiff.renderHunkDiffHtml(state.diffViews[diffKey].parsed, { state: state.diffViews[diffKey].state })
        + "</div>"
      : "";
    return '<div class="card"><div class="row2"><strong>' + esc(request.toolName) + "</strong>"
      + (staged ? '<span class="hdiff-badge warn">' + esc("queued: " + staged.decision) + "</span>" : "")
      + '<span class="muted" style="margin-left:auto">' + esc(Math.round((request.ageMs || 0) / 1000)) + "s ago</span></div>"
      + '<div class="reason">' + esc(request.reason) + "</div>"
      + (request.summary ? "<pre>" + esc(String(request.summary).slice(0, 1200)) + "</pre>" : "")
      + diffHtml
      + '<div class="actions">'
      + '<button class="approve primary" data-id="' + esc(request.requestId) + '">Approve</button>'
      + '<button class="deny danger" data-id="' + esc(request.requestId) + '">Deny</button>'
      + "</div></div>";
  }).join("");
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
    + '<p class="muted">Paste the bearer token printed by <code>companion serve</code> (it lives in <code>webhook-token</code> inside your project companion directory). It stays in this browser only.</p>'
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

async function downloadAuthedLink(anchor) {
  const href = anchor.getAttribute("href");
  if (!href) return;
  try {
    const res = await fetch(href, { headers: { authorization: "Bearer " + token() } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = anchor.dataset.filename || "download";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    toast("download failed: " + error.message);
  }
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
      const baseName = String(item.path || "artifact").split(/[\\\\/]/).pop() || "artifact";
      rows.push('<div class="file"><span class="muted" style="width:64px">' + esc(kind) + "</span>"
        + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis">' + esc(item.path) + "</span>"
        + '<a data-auth-download="1" data-filename="' + esc(baseName) + '" href="/artifact/' + encodeURIComponent(taskId) + '/raw?path=' + encodeURIComponent(item.path) + '">get</a>'
        + (kind !== "deleted" && item.diffable ? ' <button class="ghost diff-btn" data-id="' + esc(taskId) + '" data-path="' + esc(item.path) + '">diff</button>' : "")
        + "</div>");
    };
    (manifest.added || []).forEach((item) => add("added", item));
    (manifest.modified || []).forEach((item) => add("modified", item));
    (manifest.deleted || []).forEach((item) => add("deleted", item));
    host.innerHTML = '<div class="card" style="padding:8px 10px">' + (rows.join("") || '<span class="muted">no file changes</span>') + "</div>"
      + '<div class="actions" style="display:flex;gap:8px;margin-top:8px">'
      + '<a class="chip" data-auth-download="1" data-filename="' + esc("task-" + taskId.slice(0, 8) + ".patch") + '" href="/patch/' + encodeURIComponent(taskId) + '">patch</a>'
      + '<button class="ghost patch-diff-btn" data-id="' + esc(taskId) + '">review diff</button>'
      + '<button class="ghost danger revert-task" data-id="' + esc(taskId) + '">revert task</button>'
      + "</div>"
      + '<div class="diff" id="diff-' + esc(taskId) + '" hidden></div>';
  } catch (error) {
    host.innerHTML = '<p class="muted">' + esc(error.message) + "</p>";
  }
}

function renderDiffViewIntoBox(box, diffKey, parsed) {
  const diffState = __companionHunkDiff.createHunkDiffState(parsed);
  state.diffViews[diffKey] = { parsed, state: diffState };
  box.innerHTML = '<div class="diff-host" data-diff-key="' + esc(diffKey) + '">'
    + __companionHunkDiff.renderHunkDiffHtml(parsed, { state: diffState }) + "</div>";
}

async function showDiff(taskId, relPath) {
  const box = document.getElementById("diff-" + taskId);
  if (!box) return;
  box.hidden = false;
  box.textContent = "loading…";
  try {
    const diff = await api("/artifact/" + encodeURIComponent(taskId) + "/diff?path=" + encodeURIComponent(relPath));
    const parsed = __companionHunkDiff.fromArtifactDiff(diff);
    renderDiffViewIntoBox(box, "diff-" + taskId + "-" + relPath, parsed);
  } catch (error) {
    box.textContent = error.message;
  }
}

async function showTaskPatchDiff(taskId) {
  const box = document.getElementById("diff-" + taskId);
  if (!box) return;
  box.hidden = false;
  box.textContent = "loading…";
  try {
    const res = await fetch("/patch/" + encodeURIComponent(taskId), { headers: { authorization: "Bearer " + token() } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const patchText = await res.text();
    const parsed = __companionHunkDiff.parseUnifiedDiff(patchText);
    renderDiffViewIntoBox(box, "patch-" + taskId, parsed);
  } catch (error) {
    box.textContent = error.message;
  }
}`;
