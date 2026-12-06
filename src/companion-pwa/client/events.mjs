export const APP_EVENTS_AND_INIT_JS = `/* ---------------- events ---------------- */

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
