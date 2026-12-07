export const APP_CORE_AND_SSE_JS = `/* Companion web app. Talks to the same HTTP API the CLI uses. */
"use strict";

const TOKEN_KEY = "companion-token";
const NAMES_KEY = "companion-open";
const APPROVALS_CACHE_KEY = "companion-approvals-cache-v1";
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
  approvals: null,
  diffViews: {},
  online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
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
let _offlineQueue = null;

function readApprovalsCache() {
  try {
    const raw = localStorage.getItem(APPROVALS_CACHE_KEY);
    return raw ? JSON.parse(raw) : { pending: [], history: [] };
  } catch (e) {
    void e;
    return { pending: [], history: [] };
  }
}

function saveApprovalsCache(payload) {
  state.approvals = payload;
  try { localStorage.setItem(APPROVALS_CACHE_KEY, JSON.stringify(payload || { pending: [], history: [] })); } catch (e) { void e; }
}

function updateApprovalsBadge(payload) {
  const badge = $("approvals-badge");
  if (!badge) return;
  const serverPending = ((payload && payload.pending) || []).length;
  const offlineCount = _offlineQueue ? _offlineQueue.list().length : 0;
  const total = serverPending + offlineCount;
  badge.hidden = !total;
  badge.textContent = String(total);
}

async function submitApprovalPayload(entry) {
  const res = await fetch("/approval/" + encodeURIComponent(entry.requestId), {
    method: "POST",
    headers: { authorization: "Bearer " + token(), "content-type": "application/json" },
    body: JSON.stringify({ decision: entry.decision, clientDecisionId: entry.clientDecisionId, note: entry.note || "" })
  });
  let body = null;
  try { body = await res.json(); } catch (e) { void e; }
  if (res.status === 409) return Object.assign({ status: 409, conflict: true }, body || {});
  if (!res.ok) throw Object.assign(new Error((body && body.error) || ("HTTP " + res.status)), { status: res.status, code: res.status, body });
  return body || { ok: true };
}

function getOfflineQueue() {
  if (_offlineQueue) return _offlineQueue;
  _offlineQueue = createOfflineApprovalQueue({
    storage: typeof localStorage !== "undefined" ? localStorage : null,
    storageKey: "companion-offline-approvals-v1",
    online: state.online,
    submit: submitApprovalPayload,
    onStateChange() {
      updateApprovalsBadge(state.approvals || readApprovalsCache());
      if (state.panel === "approvals" && typeof renderApprovals === "function") {
        renderApprovals(state.approvals || readApprovalsCache());
      }
    },
    onSynced(entry) {
      toast("Synced " + entry.decision + " for " + entry.requestId.slice(0, 8));
      scheduleRefresh();
    },
    onConverged(entry) {
      toast("Already decided elsewhere: " + (entry.existingDecision || entry.requestId.slice(0, 8)));
      scheduleRefresh();
    },
    onError(entry) {
      toast("Approval failed for " + entry.requestId.slice(0, 8) + ": " + (entry.lastError || "error"));
    }
  });
  return _offlineQueue;
}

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
}`;
