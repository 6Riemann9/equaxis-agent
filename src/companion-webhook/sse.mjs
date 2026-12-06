import fs from "node:fs";
import { listPendingApprovals } from "../approval-queue.mjs";
import { evaluateSubscriptionRoute, inferEventSeverity, normalizeSeverity } from "../companion-notify/audit.mjs";

export const DEFAULT_MAX_SSE_CLIENTS = 32;
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
export const DEFAULT_SSE_POLL_MS = 300;

export function formatSseFrame(event, data) {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  const lines = [];
  if (event) lines.push(`event: ${event}`);
  for (const part of payload.split("\n")) lines.push(`data: ${part}`);
  return `${lines.join("\n")}\n\n`;
}

export function createSseHub({
  store,
  projectRoot,
  traceDir,
  maxSseClients = DEFAULT_MAX_SSE_CLIENTS,
  sseHeartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
  ssePollMs = DEFAULT_SSE_POLL_MS
}) {
  const sseLimit = Math.max(1, Math.floor(Number(maxSseClients) || DEFAULT_MAX_SSE_CLIENTS));
  const heartbeatIntervalMs = Math.max(50, Math.floor(Number(sseHeartbeatMs) || DEFAULT_SSE_HEARTBEAT_MS));
  const pollIntervalMs = Math.max(50, Math.floor(Number(ssePollMs) || DEFAULT_SSE_POLL_MS));

  const sseClients = new Set();
  const globalClients = new Set();
  let closed = false;
  let globalPollTimer = null;
  let globalSnapshot = null;

  function readFeedEntriesCount() {
    try {
      return fs.readFileSync(store.feedFile, "utf8").split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  }

  function captureGlobalState() {
    const tasks = store.listTasks({});
    const taskMap = new Map();
    for (const task of tasks) {
      taskMap.set(task.id, {
        signature: `${task.status}:${task.finishedAt ?? ""}:${task.error ?? ""}:${task.attempts}`,
        task
      });
    }
    const pendingApprovals = listPendingApprovals(projectRoot, traceDir);
    const approvalKey = pendingApprovals.map((entry) => entry.requestId).sort().join(",");
    const budget = typeof store.getBudgetConfig === "function" ? store.getBudgetConfig() : null;
    const budgetKey = budget
      ? JSON.stringify({
          teamBudgetUsd: budget.teamBudgetUsd,
          teamSpendUsd: budget.teamSpendUsd,
          teamExceeded: budget.teamExceeded,
          teammates: budget.teammates.map((t) => [t.name, t.budgetUsd, t.spendUsd, t.exceeded])
        })
      : "";
    return {
      taskMap,
      feedCount: readFeedEntriesCount(),
      pendingApprovals,
      approvalKey,
      budget,
      budgetKey
    };
  }

  function broadcastGlobal(event, data, severity = null) {
    if (closed || globalClients.size === 0) return;
    const frame = formatSseFrame(event, data);
    for (const client of [...globalClients]) {
      if (client.subscription && severity) {
        const verdict = evaluateSubscriptionRoute(severity, client.subscription, data);
        if (!verdict.deliver) continue;
      }
      client.write(frame);
    }
  }

  function pollGlobalEvents() {
    if (closed || globalClients.size === 0) return;
    let next;
    try {
      next = captureGlobalState();
    } catch {
      return;
    }
    if (!globalSnapshot) {
      globalSnapshot = next;
      return;
    }

    const teammateById = new Map(store.listTeammates().map((t) => [t.id, t.name]));
    for (const [taskId, info] of next.taskMap) {
      const prev = globalSnapshot.taskMap.get(taskId);
      if (!prev || prev.signature !== info.signature) {
        const severity = info.task.status === "failed"
          ? "critical"
          : info.task.status === "done" || info.task.status === "cancelled"
            ? "info"
            : "debug";
        broadcastGlobal("task", {
          id: info.task.id,
          teammateId: info.task.teammateId,
          teammate: teammateById.get(info.task.teammateId) ?? null,
          status: info.task.status,
          severity,
          instruction: info.task.instruction,
          error: info.task.error ?? null,
          finishedAt: info.task.finishedAt ?? null
        }, severity);
      }
    }

    if (next.feedCount > globalSnapshot.feedCount) {
      const delta = Math.min(50, next.feedCount - globalSnapshot.feedCount);
      const fresh = store.readFeed(delta);
      for (const entry of fresh) {
        const sev = inferEventSeverity(entry);
        broadcastGlobal("feed", entry, sev);
        if (entry?.kind === "budget_exceeded") {
          broadcastGlobal("budget", entry, "critical");
        }
      }
    }

    if (next.approvalKey !== globalSnapshot.approvalKey) {
      const sev = next.pendingApprovals.length > 0 ? "action_required" : "info";
      broadcastGlobal("approvals", { pending: next.pendingApprovals, severity: sev }, sev);
    }

    if (next.budgetKey !== globalSnapshot.budgetKey && next.budget) {
      const exceeded = next.budget.teamExceeded || (next.budget.teammates ?? []).some((t) => t.exceeded);
      broadcastGlobal("budget", next.budget, exceeded ? "critical" : "info");
    }

    globalSnapshot = next;
  }

  function ensureGlobalPoller() {
    if (globalPollTimer || closed || globalClients.size === 0) return;
    globalSnapshot = captureGlobalState();
    globalPollTimer = setInterval(pollGlobalEvents, pollIntervalMs);
    globalPollTimer.unref?.();
  }

  function stopGlobalPollerIfIdle() {
    if (globalClients.size === 0 && globalPollTimer) {
      clearInterval(globalPollTimer);
      globalPollTimer = null;
      globalSnapshot = null;
    }
  }

  function openSseConnection(req, res, { isGlobal = false, onClose = null, subscription = null } = {}) {
    if (closed || sseClients.size >= sseLimit) return null;
    req.socket?.setKeepAlive?.(true);
    req.socket?.setTimeout?.(0);
    res.socket?.setTimeout?.(0);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    let cleaned = false;
    const heartbeat = setInterval(() => {
      if (cleaned || closed || res.destroyed || res.writableEnded) return;
      try {
        res.write(": ping\n\n");
      } catch {
        client.close();
      }
    }, heartbeatIntervalMs);
    heartbeat.unref?.();

    const client = {
      subscription: subscription && typeof subscription === "object"
        ? {
            minSeverity: normalizeSeverity(subscription.minSeverity, "debug"),
            quiet: Boolean(subscription.quiet),
            severities: Array.isArray(subscription.severities) && subscription.severities.length ? subscription.severities : null,
            bypassSeverities: Array.isArray(subscription.bypassSeverities) ? subscription.bypassSeverities : ["critical"]
          }
        : null,
      isClosed() {
        return cleaned || closed || res.destroyed || res.writableEnded;
      },
      write(chunk) {
        if (cleaned || closed || res.destroyed || res.writableEnded) return;
        try {
          res.write(chunk);
        } catch {
          client.close();
        }
      },
      close() {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        sseClients.delete(client);
        if (isGlobal) {
          globalClients.delete(client);
          stopGlobalPollerIfIdle();
        }
        try {
          onClose?.();
        } catch {
          // catch-ok: SSE 断连清理回调失败不影响剩余连接资源回收
        }
        try {
          if (!res.writableEnded && !res.destroyed) res.end();
        } catch {
          // catch-ok: 连接已由对端关闭时 res.end() 抛错可安全忽略
        }
        try {
          if (!res.destroyed) res.destroy();
        } catch {
          // catch-ok: socket 销毁阶段二次关闭异常可安全忽略
        }
      }
    };

    sseClients.add(client);
    if (isGlobal) {
      globalClients.add(client);
      ensureGlobalPoller();
    }
    req.on("close", () => client.close());
    res.on("close", () => client.close());
    res.on("error", () => client.close());
    return client;
  }

  function closeAll() {
    closed = true;
    if (globalPollTimer) {
      clearInterval(globalPollTimer);
      globalPollTimer = null;
    }
    for (const client of [...sseClients]) {
      client.close();
    }
    sseClients.clear();
    globalClients.clear();
  }

  return {
    pollIntervalMs,
    pollGlobalEvents,
    openSseConnection,
    closeAll
  };
}
