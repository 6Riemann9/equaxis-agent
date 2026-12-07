/**
 * Companion PWA 客户端与离线审批队列模块：
 *   - 导出纯 JS 离线审批队列状态机 createOfflineApprovalQueue（离线暂存、序列化/反序列化、clientDecisionId 幂等去重、重连按序回放、409 收敛与退避重试）
 *   - 导出交互式离线审批与 Hunk Diff 表单 HTML 片段生成器
 *   - 聚合输出零构建直出的完整浏览器脚本 APP_JS
 */

import { APP_CHAT_AND_DATA_JS } from "./client/chat-data.mjs";
import { APP_CORE_AND_SSE_JS } from "./client/core-sse.mjs";
import { APP_EVENTS_AND_INIT_JS } from "./client/events.mjs";
import { APP_PANELS_AND_ARTIFACTS_JS } from "./client/panels.mjs";
import {
  createHunkDiffToolkit,
  escapeHtml,
  renderHunkDiffHtml
} from "./hunk-diff.mjs";

export const OFFLINE_APPROVAL_QUEUE_KEY = "companion-offline-approvals-v1";

/**
 * 纯 JS 离线审批队列状态机（同时运行于 Node 单测与浏览器 PWA）。
 */
export function createOfflineApprovalQueue(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const storage = opts.storage || null;
  const storageKey = String(opts.storageKey || "companion-offline-approvals-v1");
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  const setTimer = typeof opts.setTimer === "function" ? opts.setTimer : setTimeout;
  const clearTimer = typeof opts.clearTimer === "function" ? opts.clearTimer : clearTimeout;
  const baseDelayMs = Math.max(1, Number(opts.baseDelayMs) || 1000);
  const maxDelayMs = Math.max(baseDelayMs, Number(opts.maxDelayMs) || 30000);
  const backoffFactor = Math.max(1, Number(opts.backoffFactor) || 2);
  const maxRetries = Math.max(1, Math.floor(Number(opts.maxRetries) || 5));
  const maxSeenIds = 200;
  const listeners = new Set();
  if (typeof opts.onStateChange === "function") listeners.add(opts.onStateChange);

  let online = opts.online !== undefined ? Boolean(opts.online) : true;
  let items = [];
  let resolved = [];
  let seenIds = {};
  let nextSeq = 1;
  let activeFlush = null;
  let rerunFlush = false;
  let retryTimer = null;

  const submitFn = typeof opts.submit === "function"
    ? opts.submit
    : async (entry) => {
        if (typeof fetch !== "function") throw new Error("no submit transport available");
        const res = await fetch("/approval/" + encodeURIComponent(entry.requestId), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: entry.decision, clientDecisionId: entry.clientDecisionId, note: entry.note || "" })
        });
        let body = null;
        try { body = await res.json(); } catch (e) { void e; }
        if (res.status === 409) return Object.assign({ status: 409, conflict: true }, body || {});
        if (!res.ok) throw Object.assign(new Error((body && body.error) || ("HTTP " + res.status)), { status: res.status, code: res.status, body });
        return body || { ok: true };
      };

  function isoNow() { return new Date(now()).toISOString(); }
  function genId() {
    if (typeof opts.idGenerator === "function") return String(opts.idGenerator());
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return "cdec_" + crypto.randomUUID();
    return "cdec_" + now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
  }
  function clone(item) { return Object.assign({}, item); }
  function cancelRetryTimer() {
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
  }
  function rememberSeen(clientDecisionId, meta) {
    seenIds[clientDecisionId] = Object.assign({ at: isoNow() }, meta);
    const keys = Object.keys(seenIds);
    if (keys.length > maxSeenIds) {
      for (const k of keys.slice(0, keys.length - maxSeenIds)) delete seenIds[k];
    }
  }
  function snapshot() {
    const retryWaitCount = items.filter((e) => e.status === "retry_wait").length;
    return {
      version: 1,
      online,
      flushing: Boolean(activeFlush),
      nextSeq,
      items: items.map(clone),
      resolved: resolved.map(clone),
      seenIds: Object.assign({}, seenIds),
      stats: {
        pending: items.length,
        retryWait: retryWaitCount,
        synced: resolved.filter((e) => e.status === "synced").length,
        converged: resolved.filter((e) => e.status === "converged_conflict").length,
        failed: resolved.filter((e) => e.status === "failed").length
      }
    };
  }
  function persist() {
    if (!storage || typeof storage.setItem !== "function") return;
    try {
      storage.setItem(storageKey, JSON.stringify({ version: 1, nextSeq, items, resolved: resolved.slice(-50), seenIds }));
    } catch (e) { void e; }
  }
  function emitChange() {
    const snap = snapshot();
    for (const fn of listeners) {
      try { fn(snap); } catch (e) { void e; }
    }
  }
  function serialize() {
    return JSON.stringify({ version: 1, nextSeq, items: items.map(clone), resolved: resolved.map(clone), seenIds: Object.assign({}, seenIds) });
  }
  function restore(raw) {
    let parsed = raw;
    if (typeof raw === "string") {
      try { parsed = JSON.parse(raw); } catch (err) { return { ok: false, error: err && err.message ? err.message : "invalid JSON", count: items.length }; }
    }
    if (!parsed || typeof parsed !== "object") return { ok: false, error: "invalid snapshot", count: items.length };
    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
    const rawResolved = Array.isArray(parsed.resolved) ? parsed.resolved : [];
    items = rawItems
      .filter((e) => e && typeof e.requestId === "string" && (e.decision === "approve" || e.decision === "deny"))
      .map((e, idx) => ({
        seq: Number.isFinite(e.seq) ? Number(e.seq) : idx + 1,
        requestId: e.requestId,
        decision: e.decision,
        clientDecisionId: typeof e.clientDecisionId === "string" && e.clientDecisionId ? e.clientDecisionId : genId(),
        note: typeof e.note === "string" ? e.note.slice(0, 500) : "",
        status: e.status === "submitting" ? "queued" : (e.status || "queued"),
        attempts: Math.max(0, Number(e.attempts) || 0),
        lastError: e.lastError || null,
        nextRetryAt: Number.isFinite(e.nextRetryAt) ? Number(e.nextRetryAt) : null,
        createdAt: e.createdAt || isoNow(),
        updatedAt: e.updatedAt || isoNow()
      }))
      .sort((a, b) => a.seq - b.seq);
    resolved = rawResolved.filter((e) => e && e.requestId).map(clone).slice(-50);
    seenIds = parsed.seenIds && typeof parsed.seenIds === "object" ? Object.assign({}, parsed.seenIds) : {};
    for (const e of items) if (!seenIds[e.clientDecisionId]) rememberSeen(e.clientDecisionId, { requestId: e.requestId, decision: e.decision, status: e.status });
    const maxItemSeq = items.reduce((m, e) => Math.max(m, e.seq), 0);
    nextSeq = Math.max(Number(parsed.nextSeq) || 1, maxItemSeq + 1);
    persist();
    emitChange();
    return { ok: true, count: items.length };
  }

  if (opts.initialState !== undefined && opts.initialState !== null) {
    restore(opts.initialState);
  } else if (storage && typeof storage.getItem === "function") {
    try {
      const saved = storage.getItem(storageKey);
      if (saved) restore(saved);
    } catch (e) { void e; }
  }

  function enqueue(input) {
    const src = input && typeof input === "object" ? input : {};
    const requestId = String(src.requestId || "").trim();
    const decision = String(src.decision || "").trim();
    if (!requestId) throw new Error("requestId is required");
    if (decision !== "approve" && decision !== "deny") throw new Error('decision must be "approve" or "deny"');
    const clientDecisionId = typeof src.clientDecisionId === "string" && src.clientDecisionId.trim()
      ? src.clientDecisionId.trim().slice(0, 128) : genId();
    const note = typeof src.note === "string" ? src.note.trim().slice(0, 500) : "";

    const activeByCid = items.find((e) => e.clientDecisionId === clientDecisionId);
    if (activeByCid) return { ok: true, deduplicated: true, reason: "clientDecisionId", entry: clone(activeByCid) };
    const resolvedByCid = resolved.find((e) => e.clientDecisionId === clientDecisionId);
    if (resolvedByCid) return { ok: true, deduplicated: true, reason: "clientDecisionId", entry: clone(resolvedByCid) };
    if (Object.prototype.hasOwnProperty.call(seenIds, clientDecisionId)) {
      return { ok: true, deduplicated: true, reason: "clientDecisionId", entry: clone(seenIds[clientDecisionId]) };
    }

    const activeByReq = items.find((e) => e.requestId === requestId);
    if (activeByReq) {
      if (activeByReq.decision === decision) {
        return { ok: true, deduplicated: true, reason: "requestId", entry: clone(activeByReq) };
      }
      if (activeByReq.status !== "submitting") {
        activeByReq.decision = decision;
        activeByReq.note = note;
        activeByReq.clientDecisionId = clientDecisionId;
        activeByReq.status = "queued";
        activeByReq.attempts = 0;
        activeByReq.nextRetryAt = null;
        activeByReq.lastError = null;
        activeByReq.updatedAt = isoNow();
        rememberSeen(clientDecisionId, { requestId, decision, status: "queued" });
        persist(); emitChange();
        return { ok: true, deduplicated: false, updated: true, entry: clone(activeByReq) };
      }
    }

    const entry = {
      seq: nextSeq++, requestId, decision, clientDecisionId, note,
      status: "queued", attempts: 0, lastError: null, nextRetryAt: null,
      createdAt: src.createdAt || isoNow(), updatedAt: isoNow()
    };
    items.push(entry);
    rememberSeen(clientDecisionId, { requestId, decision, status: "queued" });
    persist(); emitChange();
    return { ok: true, deduplicated: false, entry: clone(entry) };
  }

  function extractHttpStatus(errOrRes) {
    if (!errOrRes || typeof errOrRes !== "object") return null;
    if (typeof errOrRes.status === "number") return errOrRes.status;
    if (typeof errOrRes.code === "number") return errOrRes.code;
    return null;
  }

  function moveToResolved(entry, patch) {
    const idx = items.findIndex((e) => e.clientDecisionId === entry.clientDecisionId);
    if (idx !== -1) items.splice(idx, 1);
    const settled = Object.assign({}, entry, patch, { resolvedAt: isoNow(), updatedAt: isoNow() });
    resolved.push(settled);
    if (resolved.length > 50) resolved = resolved.slice(-50);
    rememberSeen(settled.clientDecisionId, { requestId: settled.requestId, decision: settled.decision, status: settled.status, existingDecision: settled.existingDecision || null });
    return settled;
  }

  function scheduleBackoff(delayMs) {
    cancelRetryTimer();
    if (!online || !items.length) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (online) void flush();
    }, Math.max(0, delayMs));
    if (retryTimer && typeof retryTimer.unref === "function") retryTimer.unref();
  }

  async function runFlush(flushOpts = {}) {
    const summary = { processed: 0, synced: 0, converged: 0, failed: 0, deferred: 0, skippedOffline: !online };
    if (!online || !items.length) return summary;
    cancelRetryTimer();

    while (online && items.length > 0) {
      const head = items[0];
      const curNow = now();
      if (head.status === "retry_wait" && !flushOpts.ignoreBackoff && head.nextRetryAt && head.nextRetryAt > curNow) {
        summary.deferred = items.length;
        scheduleBackoff(head.nextRetryAt - curNow);
        break;
      }
      head.status = "submitting";
      head.updatedAt = isoNow();
      persist(); emitChange();

      let res = null;
      let err = null;
      try {
        res = await submitFn(clone(head));
      } catch (thrown) {
        err = thrown;
      }

      const status = extractHttpStatus(err || res);
      const isConflict = status === 409 || Boolean((res && res.conflict) || (err && err.conflict));
      if (isConflict) {
        const payload = err && err.body ? err.body : (res || err || {});
        const settled = moveToResolved(head, {
          status: "converged_conflict",
          conflict: true,
          existingDecision: payload.existingDecision || payload.decision || null
        });
        persist(); emitChange();
        if (typeof opts.onConverged === "function") opts.onConverged(clone(settled), payload);
        summary.processed += 1; summary.converged += 1;
        continue;
      }

      const isPermanent = status === 400 || status === 404;
      if (isPermanent) {
        const msg = (err && err.message) || (res && res.error) || ("HTTP " + status);
        const settled = moveToResolved(head, { status: "failed", permanent: true, lastError: msg });
        persist(); emitChange();
        if (typeof opts.onError === "function") opts.onError(clone(settled), err || new Error(msg));
        summary.processed += 1; summary.failed += 1;
        continue;
      }

      const isFailure = Boolean(err) || (status !== null && status >= 400) || (res && res.ok === false);
      if (!isFailure) {
        const settled = moveToResolved(head, { status: "synced", serverResponse: res ?? null });
        persist(); emitChange();
        if (typeof opts.onSynced === "function") opts.onSynced(clone(settled), res);
        summary.processed += 1; summary.synced += 1;
        continue;
      }

      if (!online) {
        head.status = "queued";
        head.nextRetryAt = null;
        head.updatedAt = isoNow();
        persist(); emitChange();
        summary.deferred = items.length;
        break;
      }

      head.attempts += 1;
      head.lastError = (err && err.message) || (res && res.error) || (status ? "HTTP " + status : "submit failed");
      if (head.attempts >= maxRetries) {
        const settled = moveToResolved(head, { status: "failed", permanent: false, lastError: head.lastError });
        persist(); emitChange();
        if (typeof opts.onError === "function") opts.onError(clone(settled), err || new Error(head.lastError));
        summary.processed += 1; summary.failed += 1;
        continue;
      }

      const delay = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(backoffFactor, head.attempts - 1)));
      head.status = "retry_wait";
      head.retryDelayMs = delay;
      head.nextRetryAt = now() + delay;
      head.updatedAt = isoNow();
      persist(); emitChange();
      summary.deferred = items.length;
      scheduleBackoff(delay);
      break;
    }
    return summary;
  }

  function flush(flushOpts = {}) {
    if (activeFlush) {
      rerunFlush = true;
      return activeFlush;
    }
    activeFlush = (async () => {
      let last = await runFlush(flushOpts);
      while (rerunFlush && online && items.length > 0) {
        rerunFlush = false;
        if (items[0].status === "retry_wait" && !flushOpts.ignoreBackoff) break;
        last = await runFlush(flushOpts);
      }
      return last;
    })().finally(() => { activeFlush = null; rerunFlush = false; });
    return activeFlush;
  }

  function setOnline(nextOnline, setOpts = {}) {
    online = Boolean(nextOnline);
    if (!online) {
      cancelRetryTimer();
      emitChange();
      return Promise.resolve(snapshot());
    }
    for (const entry of items) {
      if (entry.status === "retry_wait") {
        entry.nextRetryAt = null;
        entry.status = "queued";
      }
    }
    persist(); emitChange();
    if (setOpts.autoFlush !== false && items.length > 0) return flush({ ignoreBackoff: true });
    return Promise.resolve({ processed: 0, synced: 0, converged: 0, failed: 0, deferred: 0, skippedOffline: false });
  }

  async function submitOrQueue(input) {
    const enq = enqueue(input);
    if (!online) return Object.assign({}, enq, { queuedOffline: true, online: false, flushed: null });
    const flushed = await flush({ ignoreBackoff: true });
    return Object.assign({}, enq, { queuedOffline: false, online: true, flushed });
  }

  function retryFailed() {
    const recoverable = resolved.filter((e) => e.status === "failed" && !e.permanent);
    if (!recoverable.length) return 0;
    resolved = resolved.filter((e) => !(e.status === "failed" && !e.permanent));
    for (const entry of recoverable) {
      items.push(Object.assign({}, entry, { status: "queued", attempts: 0, nextRetryAt: null, lastError: null, updatedAt: isoNow() }));
    }
    items.sort((a, b) => a.seq - b.seq);
    persist(); emitChange();
    if (online) void flush({ ignoreBackoff: true });
    return recoverable.length;
  }

  return {
    enqueue,
    submitOrQueue,
    flush,
    setOnline,
    isOnline: () => online,
    list: () => items.map(clone),
    getState: snapshot,
    snapshot,
    serialize,
    restore,
    retryFailed,
    clearResolved: () => { resolved = []; persist(); emitChange(); },
    remove: (clientDecisionId) => {
      const before = items.length;
      items = items.filter((e) => e.clientDecisionId !== clientDecisionId);
      if (items.length !== before) { persist(); emitChange(); return true; }
      return false;
    },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    destroy: () => { cancelRetryTimer(); listeners.clear(); }
  };
}

/** 渲染离线审批队列与交互式裁决表单 HTML 片段（全字段严格 HTML 转义）。 */
export function buildOfflineApprovalHtml({ pending = [], queueState = null, online = true, diffHtml = "" } = {}) {
  const state = queueState || { items: [], resolved: [], stats: { pending: 0, converged: 0, failed: 0 } };
  const items = Array.isArray(state.items) ? state.items : [];
  const resolved = Array.isArray(state.resolved) ? state.resolved : [];
  const statusText = online ? "Online · auto-sync ready" : "Offline · decisions staged locally";
  const statusClass = online ? "ok" : "warn";
  const queueRows = items.map((item) =>
    '<div class="offline-item" data-client-decision-id="' + escapeHtml(item.clientDecisionId) + '">'
    + '<span class="offline-tag">' + escapeHtml(item.decision) + "</span>"
    + '<span class="offline-req">' + escapeHtml(item.requestId) + "</span>"
    + '<span class="muted" style="margin-left:auto">' + escapeHtml(item.status)
    + (item.attempts ? " (#" + item.attempts + ")" : "") + "</span></div>"
  ).join("");
  const recentConverged = resolved.filter((e) => e.status === "converged_conflict").slice(-3).map((e) =>
    '<div class="offline-item converged"><span>' + escapeHtml(e.requestId)
    + '</span><span class="muted" style="margin-left:auto">converged (' + escapeHtml(e.existingDecision || "decided") + ")</span></div>"
  ).join("");
  const optionsHtml = pending.map((req) =>
    '<option value="' + escapeHtml(req.requestId) + '">' + escapeHtml(req.toolName || "tool") + " · " + escapeHtml(req.requestId.slice(0, 12)) + "</option>"
  ).join("");
  const formHtml = pending.length
    ? '<form id="offline-approval-form" data-offline-approval-form="1" class="card offline-form">'
      + '<div class="field"><label for="offline-req-select">Pending request</label>'
      + '<select id="offline-req-select" name="requestId">' + optionsHtml + "</select></div>"
      + '<div class="field"><label for="offline-note-input">Decision note (optional)</label>'
      + '<input id="offline-note-input" name="note" type="text" placeholder="reason or context"></div>'
      + '<div class="actions">'
      + '<button type="submit" name="decision" value="approve" class="primary">Queue / Approve</button>'
      + '<button type="submit" name="decision" value="deny" class="danger">Queue / Deny</button>'
      + "</div></form>"
    : "";

  return '<section class="offline-queue-box" data-offline-queue="1">'
    + '<div class="offline-queue-head"><span class="hdiff-badge ' + statusClass + '" data-offline-banner="1">' + escapeHtml(statusText) + "</span>"
    + '<span class="muted">queued: ' + items.length + "</span>"
    + (items.length ? '<button type="button" id="offline-replay" class="ghost">Replay</button>' : "")
    + (resolved.some((e) => e.status === "failed" && !e.permanent) ? '<button type="button" id="offline-retry" class="ghost">Retry failed</button>' : "")
    + (resolved.length ? '<button type="button" id="offline-clear" class="ghost">Clear</button>' : "")
    + "</div>"
    + (queueRows ? '<div class="offline-list">' + queueRows + "</div>" : "")
    + (recentConverged ? '<div class="offline-list">' + recentConverged + "</div>" : "")
    + formHtml
    + (diffHtml ? '<div class="offline-diff-wrap">' + diffHtml + "</div>" : "")
    + "</section>";
}

/** 组合生成带自适应 Hunk 折叠 Diff 与离线审批表单的完整 HTML 片段。 */
export function buildInteractiveDiffFormHtml({ diff = "", pending = [], queueState = null, online = true, diffOptions = {} } = {}) {
  const diffHtml = diff ? renderHunkDiffHtml(diff, diffOptions) : "";
  return buildOfflineApprovalHtml({ pending, queueState, online, diffHtml });
}

const HUNK_DIFF_RUNTIME_JS = "var __companionHunkDiff = (" + createHunkDiffToolkit.toString() + ")();\nvar escapeHtml = __companionHunkDiff.escapeHtml;";
const OFFLINE_QUEUE_RUNTIME_JS = "var createOfflineApprovalQueue = " + createOfflineApprovalQueue.toString() + ";\nvar buildOfflineApprovalHtml = " + buildOfflineApprovalHtml.toString() + ";";

export const APP_JS = [
  APP_CORE_AND_SSE_JS,
  HUNK_DIFF_RUNTIME_JS,
  OFFLINE_QUEUE_RUNTIME_JS,
  APP_CHAT_AND_DATA_JS,
  APP_PANELS_AND_ARTIFACTS_JS,
  APP_EVENTS_AND_INIT_JS
].join("\n\n");
