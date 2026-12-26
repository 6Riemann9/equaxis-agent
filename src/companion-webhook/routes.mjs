import fs from "node:fs";
import path from "node:path";
import { listApprovalHistory, listPendingApprovals, readApprovalDecision, writeApprovalDecision } from "../approval-queue.mjs";
import { artifactDiff, buildTaskPatch, readManifest, resolveArtifactFile, revertTask } from "../companion-artifacts.mjs";
import { EVENT_SEVERITIES, normalizeSeverity, sanitizeRoutingPolicyForDisplay } from "../companion-notify.mjs";
import { MIN_ROUTINE_INTERVAL_MS } from "../companion-store.mjs";
import { readStreamState } from "../companion-stream.mjs";
import { parseDurationMs } from "../duration.mjs";
import { readBody, sendJson } from "./http-helpers.mjs";
import { formatSseFrame } from "./sse.mjs";

const TERMINAL_TASK_STATUSES = new Set(["done", "failed", "cancelled"]);

function buildStatusPayload(store) {
  const tasks = store.listTasks({});
  const counts = {};
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
  const teammateDetails = store.listTeammates().map((teammate) => {
    const mine = tasks.filter((task) => task.teammateId === teammate.id);
    const running = mine.find((task) => task.status === "running") ?? null;
    const finished = mine
      .filter((task) => task.finishedAt)
      .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)))[0] ?? null;
    const pendingTasks = mine
      .filter((task) => task.status === "pending")
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(-5)
      .map((task) => ({ id: task.id, instruction: task.instruction }));
    return {
      name: teammate.name,
      model: teammate.model,
      persona: teammate.persona,
      hiredBy: teammate.hiredBy ?? null,
      context: Boolean(teammate.sessionId),
      budgetUsd: teammate.budgetUsd ?? null,
      stats: teammate.stats,
      spend: {
        totalTokens: teammate.stats?.totalTokens ?? 0,
        totalCostUsd: teammate.stats?.totalCostUsd ?? 0
      },
      pending: mine.filter((task) => task.status === "pending").length,
      pendingTasks,
      running: running
        ? { id: running.id, instruction: running.instruction, attempt: running.attempts, startedAt: running.startedAt }
        : null,
      lastTask: finished
        ? { id: finished.id, status: finished.status, instruction: finished.instruction, finishedAt: finished.finishedAt, error: finished.error ?? null }
        : null
    };
  });
  const routineDetails = store.listRoutines().map((routine) => ({
    id: routine.id,
    teammate: routine.teammate,
    instruction: routine.instruction,
    everyMs: routine.everyMs,
    enabled: routine.enabled,
    lastRunAt: routine.lastRunAt,
    nextRunAt: routine.lastRunAt
      ? new Date(Date.parse(routine.lastRunAt) + routine.everyMs).toISOString()
      : null
  }));
  return {
    teammates: store.listTeammates().map((t) => t.name),
    teammateDetails,
    queue: counts,
    routines: routineDetails.length,
    routineDetails,
    budget: typeof store.getBudgetConfig === "function" ? store.getBudgetConfig() : null
  };
}

function handleProgressStreamRoute(req, res, taskId, { store, sseHub }) {
  const initialTask = store.getTask(taskId);
  if (!initialTask) return sendJson(res, 404, { error: "unknown task" });

  let streamTimer = null;
  const client = sseHub.openSseConnection(req, res, {
    onClose: () => {
      if (streamTimer) {
        clearInterval(streamTimer);
        streamTimer = null;
      }
    }
  });
  if (!client) return sendJson(res, 503, { error: "too many active SSE connections" });

  const buildProgressPayload = (taskRecord) => {
    const streamState = readStreamState(store.taskLogFile(taskRecord.id));
    const settled = Boolean(streamState?.settled || TERMINAL_TASK_STATUSES.has(taskRecord.status));
    return {
      taskId: taskRecord.id,
      status: taskRecord.status,
      text: streamState?.text ?? "",
      thinking: streamState?.thinking ?? "",
      tools: streamState?.tools ?? [],
      settled
    };
  };

  let lastPayloadStr = "";
  const pushSnapshot = () => {
    if (client.isClosed()) return false;
    const latest = store.getTask(initialTask.id);
    if (!latest) {
      client.write(formatSseFrame("done", {
        taskId: initialTask.id,
        status: "missing",
        text: "",
        thinking: "",
        tools: [],
        settled: true
      }));
      client.close();
      return false;
    }
    const payload = buildProgressPayload(latest);
    const encoded = JSON.stringify(payload);
    if (encoded !== lastPayloadStr) {
      lastPayloadStr = encoded;
      client.write(formatSseFrame("progress", encoded));
    }
    if (TERMINAL_TASK_STATUSES.has(latest.status)) {
      client.write(formatSseFrame("done", {
        ...payload,
        settled: true,
        result: latest.result ?? null,
        error: latest.error ?? null
      }));
      client.close();
      return false;
    }
    return true;
  };

  const open = pushSnapshot();
  if (open && !client.isClosed() && !TERMINAL_TASK_STATUSES.has(initialTask.status)) {
    streamTimer = setInterval(pushSnapshot, sseHub.pollIntervalMs);
    streamTimer.unref?.();
  }
  return res;
}

export async function handleAuthenticatedRoute(req, res, url, auth, ctx) {
  const { store, projectRoot, traceDir, log, sseHub } = ctx;
  const isAdmin = auth.principal.type === "admin";
  const requireAdmin = () => {
    if (!isAdmin) {
      return sendJson(res, 403, { error: "this route requires the global webhook credential" });
    }
    return null;
  };

  if (req.method === "GET" && url.pathname === "/events") {
    const denied = requireAdmin();
    if (denied) return denied;
    const minSevParam = url.searchParams.get("minSeverity");
    const sevsParam = url.searchParams.get("severities");
    const quietParam = url.searchParams.get("quiet");
    const bypassParam = url.searchParams.get("bypass");
    const hasFilter = Boolean(minSevParam || sevsParam || quietParam || bypassParam);
    const subscription = hasFilter
      ? {
          minSeverity: normalizeSeverity(minSevParam, "info"),
          quiet: quietParam === "1" || quietParam === "true",
          severities: sevsParam
            ? sevsParam.split(",").map((s) => normalizeSeverity(s, "")).filter(Boolean)
            : null,
          bypassSeverities: bypassParam !== null
            ? (bypassParam === "none" || bypassParam === "off"
              ? []
              : bypassParam.split(",").map((s) => normalizeSeverity(s, "")).filter(Boolean))
            : ["critical"]
        }
      : null;
    const client = sseHub.openSseConnection(req, res, { isGlobal: true, subscription });
    if (!client) return sendJson(res, 503, { error: "too many active SSE connections" });
    client.write(formatSseFrame("connected", { at: new Date().toISOString() }));
    return res;
  }

  if (req.method === "GET" && url.pathname === "/topology") {
    const denied = requireAdmin();
    if (denied) return denied;
    return sendJson(res, 200, store.buildCollaborationTopology());
  }

  if (req.method === "GET" && url.pathname === "/budget") {
    const denied = requireAdmin();
    if (denied) return denied;
    return sendJson(res, 200, store.getBudgetConfig());
  }

  if (req.method === "POST" && url.pathname === "/budget") {
    const denied = requireAdmin();
    if (denied) return denied;
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    const hasTeam = Object.prototype.hasOwnProperty.call(payload ?? {}, "teamBudgetUsd");
    const hasTeammate = typeof payload?.teammate === "string" && payload.teammate.trim().length > 0;
    const hasTeammatesMap = payload?.teammates && typeof payload.teammates === "object" && !Array.isArray(payload.teammates);
    if (!hasTeam && !hasTeammate && !hasTeammatesMap) {
      return sendJson(res, 400, { error: "provide teamBudgetUsd, teammate, or teammates" });
    }
    try {
      const updated = store.setBudgetConfig(payload);
      sseHub.pollGlobalEvents();
      return sendJson(res, 200, updated);
    } catch (error) {
      log?.(`companion webhook: invalid budget update (${error instanceof Error ? error.message : "error"})`);
      return sendJson(res, 400, { error: "invalid budget configuration" });
    }
  }

  if (req.method === "GET" && url.pathname === "/status") {
    const denied = requireAdmin();
    if (denied) return denied;
    return sendJson(res, 200, buildStatusPayload(store));
  }

  const threadMatch = req.method === "GET" && url.pathname.match(/^\/thread\/([a-z0-9][a-z0-9_-]*)$/);
  if (threadMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const teammate = store.getTeammate(threadMatch[1]);
    if (!teammate) return sendJson(res, 404, { error: "unknown teammate" });
    const requested = Number(url.searchParams.get("n") ?? 20);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 20;
    const turns = store.listTasks({ teammateId: teammate.id }).slice(-limit).map((task) => ({
      id: task.id,
      status: task.status,
      instruction: task.instruction,
      result: task.result,
      error: task.error,
      createdAt: task.createdAt,
      finishedAt: task.finishedAt,
      usage: task.usage ?? null,
      artifacts: task.artifacts ?? null
    }));
    return sendJson(res, 200, {
      teammate: teammate.name,
      sessionId: teammate.sessionId,
      continuous: Boolean(teammate.sessionId),
      turns
    });
  }

  const logMatch = req.method === "GET" && url.pathname.match(/^\/log\/([a-f0-9-]{1,64})$/);
  if (logMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const requested = Number(url.searchParams.get("lines") ?? 200);
    const lines = Number.isFinite(requested) ? Math.min(2000, Math.max(1, Math.floor(requested))) : 200;
    return sendJson(res, 200, { taskId: logMatch[1], ...store.readTaskLog(logMatch[1], { lines }) });
  }

  if (req.method === "GET" && url.pathname === "/approvals") {
    const denied = requireAdmin();
    if (denied) return denied;
    return sendJson(res, 200, {
      projectRoot,
      pending: listPendingApprovals(projectRoot, traceDir),
      history: listApprovalHistory(projectRoot, traceDir, 20)
    });
  }

  const approvalMatch = req.method === "POST" && url.pathname.match(/^\/approval\/([A-Za-z0-9_.-]{1,128})$/);
  if (approvalMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    const decision = String(payload?.decision ?? "");
    if (decision !== "approve" && decision !== "deny") {
      return sendJson(res, 400, { error: 'decision must be "approve" or "deny"' });
    }
    const requestId = approvalMatch[1];
    const clientDecisionId = typeof payload?.clientDecisionId === "string" && payload.clientDecisionId.trim()
      ? payload.clientDecisionId.trim().slice(0, 128)
      : null;
    const existing = readApprovalDecision(projectRoot, traceDir, requestId);
    if (existing) {
      if (clientDecisionId && existing.clientDecisionId === clientDecisionId) {
        return sendJson(res, 200, {
          decided: true,
          idempotent: true,
          requestId,
          decision: existing.decision,
          clientDecisionId
        });
      }
      return sendJson(res, 409, {
        error: "approval already decided by another client",
        conflict: true,
        requestId,
        decision: existing.decision,
        existingDecision: existing.decision,
        decidedAt: existing.decidedAt ?? null
      });
    }
    const known = listPendingApprovals(projectRoot, traceDir).some((entry) => entry.requestId === requestId);
    if (!known) return sendJson(res, 404, { error: "unknown or expired approval request" });
    try {
      writeApprovalDecision(projectRoot, traceDir, requestId, decision, {
        exclusive: true,
        clientDecisionId,
        note: typeof payload?.note === "string" ? payload.note : undefined
      });
    } catch (err) {
      if (err?.code === "EEXIST") {
        const raced = readApprovalDecision(projectRoot, traceDir, requestId);
        if (raced && clientDecisionId && raced.clientDecisionId === clientDecisionId) {
          return sendJson(res, 200, {
            decided: true,
            idempotent: true,
            requestId,
            decision: raced.decision,
            clientDecisionId
          });
        }
        return sendJson(res, 409, {
          error: "approval already decided by another client",
          conflict: true,
          requestId,
          decision: raced?.decision ?? null,
          existingDecision: raced?.decision ?? null,
          decidedAt: raced?.decidedAt ?? null
        });
      }
      throw err;
    }
    log?.(`companion webhook: ${decision} decision for ${requestId}`);
    sseHub.pollGlobalEvents();
    return sendJson(res, 200, {
      decided: true,
      requestId,
      decision,
      ...(clientDecisionId ? { clientDecisionId } : {})
    });
  }

  const progressStreamMatch = req.method === "GET" && url.pathname.match(/^\/progress\/([A-Za-z0-9-]{1,64})\/stream$/);
  if (progressStreamMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    return handleProgressStreamRoute(req, res, progressStreamMatch[1], { store, sseHub });
  }

  const progressMatch = req.method === "GET" && url.pathname.match(/^\/progress\/([a-f0-9-]{1,64})$/);
  if (progressMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const task = store.getTask(progressMatch[1]);
    if (!task) return sendJson(res, 404, { error: "unknown task" });
    const state = readStreamState(store.taskLogFile(task.id));
    return sendJson(res, 200, {
      taskId: task.id,
      status: task.status,
      instruction: task.instruction,
      startedAt: task.startedAt,
      progress: state
    });
  }

  const patchMatch = req.method === "GET" && url.pathname.match(/^\/patch\/([a-f0-9-]{1,64})$/);
  if (patchMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const task = store.getTask(patchMatch[1]);
    const teammate = task ? store.teammates.find((entry) => entry.id === task.teammateId) : null;
    if (!task) return sendJson(res, 404, { error: "unknown task" });
    const workspace = teammate ? store.teammateDirectory(teammate, projectRoot) : projectRoot;
    const result = buildTaskPatch({ rootDir: store.rootDir, taskId: task.id, workspace });
    if (!result.ok) return sendJson(res, 404, { error: result.error });
    res.writeHead(200, {
      "content-type": "text/x-patch; charset=utf-8",
      "content-length": Buffer.byteLength(result.patch),
      "x-content-type-options": "nosniff",
      "x-exequaxis-skipped": String(result.skipped.length)
    });
    return res.end(result.patch);
  }

  const revertMatch = req.method === "POST" && url.pathname.match(/^\/revert\/([a-f0-9-]{1,64})$/);
  if (revertMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const task = store.getTask(revertMatch[1]);
    const teammate = task ? store.teammates.find((entry) => entry.id === task.teammateId) : null;
    if (!task) return sendJson(res, 404, { error: "unknown task" });
    const raw = await readBody(req);
    let payload = {};
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    const workspace = teammate ? store.teammateDirectory(teammate, projectRoot) : projectRoot;
    const result = revertTask({
      rootDir: store.rootDir,
      taskId: task.id,
      workspace,
      tasks: store.listTasks({}),
      force: payload?.force === true
    });
    if (!result.ok) return sendJson(res, result.conflict ? 409 : 400, result);
    log?.(`companion webhook: reverted task ${task.id.slice(0, 8)} (restored ${result.restored.length}, removed ${result.removed.length})`);
    sseHub.pollGlobalEvents();
    return sendJson(res, 200, result);
  }

  const artifactsMatch = req.method === "GET" && url.pathname.match(/^\/artifacts\/([a-f0-9-]{1,64})$/);
  if (artifactsMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const manifest = readManifest(store.rootDir, artifactsMatch[1]);
    if (!manifest) return sendJson(res, 404, { error: "no artifacts for this task" });
    return sendJson(res, 200, manifest);
  }

  const artifactMatch = req.method === "GET" && url.pathname.match(/^\/artifact\/([a-f0-9-]{1,64})\/(diff|raw)$/);
  if (artifactMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const [, taskId, mode] = artifactMatch;
    const relPath = url.searchParams.get("path") ?? "";
    const task = store.getTask(taskId);
    const teammate = task ? store.teammates.find((entry) => entry.id === task.teammateId) : null;
    const workspace = teammate ? store.teammateDirectory(teammate, projectRoot) : null;
    if (!task || !workspace) return sendJson(res, 404, { error: "unknown task" });

    if (mode === "diff") {
      const diff = artifactDiff({ rootDir: store.rootDir, taskId, workspace, relPath });
      return sendJson(res, diff.ok ? 200 : 400, diff);
    }

    const absolute = resolveArtifactFile({ rootDir: store.rootDir, taskId, workspace, relPath });
    if (!absolute) return sendJson(res, 404, { error: "artifact not listed for this task" });
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      return sendJson(res, 404, { error: "artifact is gone" });
    }
    if (!stat.isFile()) {
      return sendJson(res, 404, { error: "artifact is not a regular file" });
    }
    if (stat.size > 4 * 1024 * 1024) {
      return sendJson(res, 413, { error: `artifact is too large to download here (${stat.size} bytes)` });
    }
    const body = fs.readFileSync(absolute);
    const rawBase = path.basename(String(relPath ?? "")).replace(/[\r\n\0/\\]/g, "").trim();
    const ext = path.extname(rawBase).replace(/[^\x20-\x7E]/g, "").replace(/["\\;]/g, "");
    const stem = ext && rawBase.endsWith(ext) ? rawBase.slice(0, -ext.length) : rawBase;
    const asciiStem = stem.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "_").trim();
    const safeStem = /[A-Za-z0-9]/.test(asciiStem) ? asciiStem : "artifact";
    const safeExt = ext && ext.length > 1 && /^[.][A-Za-z0-9_-]+$/.test(ext) ? ext : "";
    const asciiFallback = `${safeStem}${safeExt}` || "artifact";
    const utf8SafeName = Buffer.from(rawBase || asciiFallback, "utf8").toString("utf8");
    const rfc5987Name = encodeURIComponent(utf8SafeName).replace(
      /[!'()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
    );
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": body.length,
      "content-disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987Name}`,
      "x-content-type-options": "nosniff"
    });
    return res.end(body);
  }

  if (req.method === "GET" && url.pathname === "/feed") {
    const denied = requireAdmin();
    if (denied) return denied;
    const requested = Number(url.searchParams.get("n") ?? 50);
    const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, Math.floor(requested))) : 50;
    return sendJson(res, 200, { entries: store.readFeed(limit) });
  }

  if (req.method === "GET" && url.pathname === "/notifications/audit") {
    const denied = requireAdmin();
    if (denied) return denied;
    const filter = {};
    for (const key of [
      "severity", "minSeverity", "channel", "outcome", "kind", "eventKind",
      "teammate", "taskId", "auditId", "bypassed", "since", "until", "limit", "order"
    ]) {
      const val = url.searchParams.get(key);
      if (val !== null && val !== "") filter[key] = val;
    }
    const entries = ctx.queryAudit ? ctx.queryAudit(filter) : [];
    const chain = ctx.verifyAuditChain ? ctx.verifyAuditChain() : { valid: true };
    return sendJson(res, 200, {
      entries,
      count: entries.length,
      chainValid: Boolean(chain.valid)
    });
  }

  if (req.method === "GET" && url.pathname === "/notifications/routing") {
    const denied = requireAdmin();
    if (denied) return denied;
    const rawRouting = ctx.getRouting ? ctx.getRouting() : null;
    return sendJson(res, 200, {
      routing: rawRouting ? sanitizeRoutingPolicyForDisplay(rawRouting) : null,
      severities: EVENT_SEVERITIES
    });
  }

  if (req.method === "POST" && url.pathname === "/notifications/routing") {
    const denied = requireAdmin();
    if (denied) return denied;
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    const routing = ctx.setRouting ? ctx.setRouting(payload, { persist: true }) : null;
    return sendJson(res, 200, {
      ok: true,
      routing: routing ? sanitizeRoutingPolicyForDisplay(routing) : null
    });
  }

  if (req.method === "POST" && url.pathname === "/notifications/dispatch") {
    const denied = requireAdmin();
    if (denied) return denied;
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    if (!payload?.kind || typeof payload.kind !== "string") {
      return sendJson(res, 400, { error: "kind is required" });
    }
    const report = await ctx.notifier(payload);
    sseHub.pollGlobalEvents();
    return sendJson(res, 200, { ok: true, report });
  }

  if (req.method === "POST" && url.pathname === "/routine") {
    const denied = requireAdmin();
    if (denied) return denied;
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    const teammate = String(payload?.teammate ?? "").trim();
    const instruction = String(payload?.instruction ?? "").trim();
    const everyRaw = payload?.everyMs ?? payload?.every;
    const everyMs = Number.isFinite(Number(everyRaw)) && typeof everyRaw !== "string"
      ? Number(everyRaw)
      : parseDurationMs(String(everyRaw ?? ""));
    if (!teammate || !instruction) return sendJson(res, 400, { error: "teammate and instruction are required" });
    if (!Number.isFinite(everyMs)) {
      return sendJson(res, 400, { error: "every must be a duration like 30m, 2h, 1d (or everyMs as a number)" });
    }
    if (everyMs < MIN_ROUTINE_INTERVAL_MS) {
      return sendJson(res, 400, { error: `routine interval must be at least ${MIN_ROUTINE_INTERVAL_MS}ms` });
    }
    const teammates = typeof store.listTeammates === "function" ? store.listTeammates() : [];
    if (!teammates.some((entry) => entry.name === teammate)) {
      const safeName = teammate.replace(/[^\w.-]/g, "").slice(0, 64);
      return sendJson(res, 400, { error: `routine teammate "${safeName}" not found` });
    }
    try {
      const routine = store.addRoutine({ teammate, instruction, everyMs });
      log?.(`companion webhook: routine ${routine.id.slice(0, 8)} every ${everyMs}ms for @${teammate}`);
      sseHub.pollGlobalEvents();
      return sendJson(res, 202, {
        routine: {
          id: routine.id,
          teammate: routine.teammate,
          instruction: routine.instruction,
          everyMs: routine.everyMs
        }
      });
    } catch (error) {
      log?.(`companion webhook: invalid routine update (${error instanceof Error ? error.message : "error"})`);
      return sendJson(res, 400, { error: "invalid routine configuration" });
    }
  }

  const routineRemove = req.method === "POST" && url.pathname.match(/^\/routine\/([a-f0-9-]{1,64})\/remove$/);
  if (routineRemove) {
    const denied = requireAdmin();
    if (denied) return denied;
    try {
      const removed = store.removeRoutine(routineRemove[1]);
      log?.(`companion webhook: removed routine ${removed.id.slice(0, 8)}`);
      sseHub.pollGlobalEvents();
      return sendJson(res, 200, { removed: true, routineId: removed.id });
    } catch (error) {
      log?.(`companion webhook: failed to remove routine (${error instanceof Error ? error.message : "error"})`);
      return sendJson(res, 404, { error: "unknown routine" });
    }
  }

  const taskMatch = req.method === "POST" && url.pathname.match(/^\/task\/([a-z0-9][a-z0-9_-]*)$/);
  if (taskMatch) {
    if (!isAdmin && auth.principal.name !== taskMatch[1]) {
      return sendJson(res, 403, {
        error: `this credential may only queue tasks for @${auth.principal.name}`
      });
    }
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "request body must be JSON" });
    }
    const instruction = String(payload?.instruction ?? "").trim();
    if (!instruction) return sendJson(res, 400, { error: "instruction is required" });
    const runSource = auth.principal.type === "teammate"
      ? `credential:${auth.principal.name}`
      : req.headers.origin
        ? "dashboard"
        : "webhook";
    try {
      const task = store.enqueue(taskMatch[1], instruction, { runSource });
      log?.(`companion webhook: queued task ${task.id.slice(0, 8)} for @${taskMatch[1]} (${runSource})`);
      sseHub.pollGlobalEvents();
      return sendJson(res, 202, { queued: true, taskId: task.id, teammate: taskMatch[1] });
    } catch (error) {
      log?.(`companion webhook: failed to enqueue task (${error instanceof Error ? error.message : "error"})`);
      return sendJson(res, 404, { error: "unknown teammate" });
    }
  }

  const resetMatch = req.method === "POST" && url.pathname.match(/^\/reset\/([a-z0-9][a-z0-9_-]*)$/);
  if (resetMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    try {
      const previousSessionId = store.resetTeammateSession(resetMatch[1]);
      log?.(`companion webhook: reset conversation for @${resetMatch[1]}`);
      sseHub.pollGlobalEvents();
      return sendJson(res, 200, { reset: true, teammate: resetMatch[1], previousSessionId });
    } catch (error) {
      log?.(`companion webhook: failed to reset teammate (${error instanceof Error ? error.message : "error"})`);
      return sendJson(res, 404, { error: "unknown teammate" });
    }
  }

  const cancelMatch = req.method === "POST" && url.pathname.match(/^\/cancel\/([a-f0-9-]{1,64})$/);
  if (cancelMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const task = store.getTask(cancelMatch[1]);
    if (!task) return sendJson(res, 404, { error: "unknown task" });
    if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
      return sendJson(res, 409, { error: `task is already ${task.status}` });
    }
    const updated = store.cancel(cancelMatch[1], "cancelled from the dashboard");
    const pending = updated.status === "cancelling";
    log?.(`companion webhook: ${pending ? "requested cancel of" : "cancelled"} task ${task.id.slice(0, 8)}`);
    sseHub.pollGlobalEvents();
    return sendJson(res, 200, { cancelled: true, taskId: task.id, state: updated.status });
  }

  return sendJson(res, 404, { error: "not found" });
}
