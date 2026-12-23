import path from "node:path";
import { resolveProjectCanonicalRoot } from "#protocol/equaxis-paths";
import { createSwarmManager } from "../swarm/swarm-manager.mjs";
import { createHubError, sanitizeDiagnosticSummary } from "./security-utils.mjs";

export const SWARM_GET_ROUTES = new Set([
  "/swarms",
  "/swarms/overview",
  "/swarms/status",
  "/swarms/models",
  "/swarms/board",
  "/swarms/worktree/diff",
  "/swarms/worktree/conflicts"
]);

export const SWARM_POST_ROUTES = new Set([
  "/swarms/add",
  "/swarms/post",
  "/swarms/wait",
  "/swarms/model",
  "/swarms/kill",
  "/swarms/title",
  "/swarms/worktree/diff",
  "/swarms/worktree/conflicts",
  "/swarms/worktree/sync",
  "/swarms/worktree/merge",
  "/swarms/usage"
]);

export const ALL_SWARM_ROUTES = new Set([...SWARM_GET_ROUTES, ...SWARM_POST_ROUTES]);

function buildSwarmDiagnostic(err, summary) {
  return {
    ...(err?.swarmPhase ? { phase: String(err.swarmPhase) } : {}),
    ...(err?.workerName ? { workerName: String(err.workerName) } : {}),
    ...(err?.sessionId ? { sessionId: String(err.sessionId) } : {}),
    ...(err?.workspaceMode ? { workspaceMode: String(err.workspaceMode) } : {}),
    ...(Number.isInteger(err?.exitCode) ? { exitCode: err.exitCode } : {}),
    summary
  };
}

export function classifySwarmError(err, activeToken = "") {
  if (!err || typeof err !== "object") {
    const summary = sanitizeDiagnosticSummary(err, { activeToken }) || "Swarm operation failed";
    return createHubError(summary, "ESWARMSPAWN", {
      statusCode: 500,
      publicMessage: summary,
      diagnostic: { summary }
    });
  }
  const rawMsg = err instanceof Error ? err.message : String(err);
  const summary = sanitizeDiagnosticSummary(rawMsg, { activeToken }) || "Swarm operation failed";
  const diagnostic = buildSwarmDiagnostic(err, summary);
  if (Number.isInteger(err.statusCode)) {
    if (!err.publicMessage) err.publicMessage = summary;
    if (!err.diagnostic) err.diagnostic = diagnostic;
    return err;
  }
  if (/^(Permission denied|Only coordinator)/i.test(rawMsg)) {
    return createHubError(summary, "EFORBIDDEN", { statusCode: 403, publicMessage: summary, diagnostic });
  }
  if (/^(Unknown swarm worker|Cannot fork from)/i.test(rawMsg)) {
    return createHubError(summary, "ENOTFOUND", { statusCode: 404, publicMessage: summary, diagnostic });
  }
  if (
    /required|Invalid|exceeded|already exists|not an active|working|killed|cost brake|dirty|unmerged|does not use worktree|conflict|Cannot kill/i.test(
      rawMsg
    )
  ) {
    return createHubError(summary, "EBADREQUEST", { statusCode: 400, publicMessage: summary, diagnostic });
  }
  if (/timed?\s*out|ETIMEOUT/i.test(rawMsg) || err.code === "ETIMEOUT") {
    return createHubError(summary, "ETIMEOUT", { statusCode: 504, publicMessage: summary, diagnostic });
  }
  if (/worktree|\bgit\b/i.test(rawMsg) || err.swarmPhase === "create_worktree") {
    return createHubError(summary, "ESWARMWORKTREE", { statusCode: 500, publicMessage: summary, diagnostic });
  }
  if (/\bRPC process exited\b|\bcode=\d+\b/i.test(rawMsg)) {
    return createHubError(summary, "ERPCEXIT", { statusCode: 500, publicMessage: summary, diagnostic });
  }
  return createHubError(summary, typeof err.code === "string" ? err.code : "ESWARMSPAWN", {
    statusCode: 500,
    publicMessage: summary,
    diagnostic
  });
}

function parseOptionalInt(raw, name, { min = 0 } = {}) {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw createHubError(`${name} must be an integer >= ${min}`, "EBADREQUEST", { statusCode: 400 });
  }
  const value = Number.parseInt(str, 10);
  if (value < min) {
    throw createHubError(`${name} must be >= ${min}`, "EBADREQUEST", { statusCode: 400 });
  }
  return value;
}

function parseOptionalSeqs(raw) {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const parts = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  return parts.map((p) => parseOptionalInt(p, "seqs", { min: 1 }));
}

/**
 * 创建 Hub Daemon 的 Equaxis Swarm 路由处理器：
 * 按规范化的 `projectRoot` 惰性管理 SwarmManager，并将 Swarm 状态与发言事件转发至 Hub eventBuffer。
 */
export function createSwarmRoutes({ sessions, eventBuffer, stateDir = "", token = "" } = {}) {
  const managers = new Map();

  function managerKey(rawRoot) {
    const resolved = path.resolve(String(rawRoot || process.cwd()));
    const canonical = resolveProjectCanonicalRoot(resolved);
    return {
      resolved: canonical,
      key: process.platform === "win32" ? canonical.toLowerCase() : canonical
    };
  }

  function getManager(rawRoot) {
    const { resolved, key } = managerKey(rawRoot);
    let mgr = managers.get(key);
    if (!mgr) {
      mgr = createSwarmManager({
        projectRoot: resolved,
        sessions,
        hubStateDir: stateDir,
        onEvent(ev) {
          if (!eventBuffer || !ev) return;
          const sid = `swarm-${ev.swarmId || "default"}`;
          if (ev.kind === "swarm.update") {
            eventBuffer.push({
              sessionId: sid,
              type: "swarm_updated",
              swarmId: ev.swarmId,
              overview: ev.overview,
              workspaceEvent: ev.workspaceEvent
            });
          } else if (ev.kind === "swarm.board_message") {
            eventBuffer.push({
              sessionId: sid,
              type: "swarm_board_message",
              swarmId: ev.swarmId,
              message: ev.message,
              workspaceEvent: ev.workspaceEvent
            });
          }
        }
      });
      managers.set(key, mgr);
    }
    return mgr;
  }

  async function dispatch(pathname, params = {}, { signal } = {}) {
    try {
      const root = params.projectRoot || process.cwd();
      const swarmId = params.swarmId || "default";
      const mgr = getManager(root);

      switch (pathname) {
        case "/swarms":
          return { ok: true, projectRoot: mgr.projectRoot, swarms: mgr.listSwarms() };
        case "/swarms/overview":
          return {
            ok: true,
            overview: typeof mgr.hasSwarm === "function" && !mgr.hasSwarm(swarmId) ? null : mgr.getOverview(swarmId)
          };
        case "/swarms/status":
          return { ok: true, overview: await (mgr.getStatusWithOwnershipAudit?.(swarmId) ?? mgr.getOverview(swarmId)) };
        case "/swarms/models":
          return { ok: true, models: mgr.listModels() };
        case "/swarms/board":
          return {
            ok: true,
            ...mgr.readBoard({
              swarmId,
              since: params.since,
              seqs: params.seqs,
              limit: params.limit
            })
          };
        case "/swarms/add":
          return await mgr.add(params);
        case "/swarms/post":
          return await mgr.postMessage(params);
        case "/swarms/wait":
          return await mgr.swarmWait({
            ...params,
            mentionsOnly: params.mentionsOnly ?? params.mentions_only ?? true,
            wakeOnAllIdle: params.wakeOnAllIdle ?? params.wake_on_all_idle ?? false,
            signal
          });
        case "/swarms/model":
          return await mgr.switchModel(params);
        case "/swarms/kill":
          return await mgr.killWorker(params);
        case "/swarms/title":
          return mgr.setTitle(params);
        case "/swarms/worktree/diff":
          return { ok: true, ...(await mgr.worktreeDiff({ swarmId, name: params.name })) };
        case "/swarms/worktree/conflicts":
          return await mgr.worktreeConflicts({
            swarmId,
            name: params.name,
            targetBranch: params.targetBranch,
            autoCommit: params.autoCommit
          });
        case "/swarms/worktree/sync":
          return await mgr.worktreeSync({
            swarmId,
            name: params.name,
            targetBranch: params.targetBranch,
            strategy: params.strategy,
            autoCommit: params.autoCommit,
            commitMessage: params.commitMessage,
            notifyOnConflict: params.notifyOnConflict
          });
        case "/swarms/worktree/merge":
          return await mgr.worktreeMerge(params);
        case "/swarms/usage":
          return { ok: true, ...mgr.recordUsage(params) };
        default:
          throw createHubError(`Unknown swarm route: ${pathname}`, "ENOTFOUND", { statusCode: 404 });
      }
    } catch (err) {
      throw classifySwarmError(err, token);
    }
  }

  async function handleGet(pathname, parsedUrl) {
    const sp = parsedUrl.searchParams;
    const params = {
      projectRoot: sp.get("projectRoot") || process.cwd(),
      swarmId: sp.get("swarmId") || "default",
      name: sp.get("name") || undefined,
      targetBranch: sp.get("targetBranch") || undefined,
      autoCommit: sp.get("autoCommit") === "false" ? false : true,
      since: parseOptionalInt(sp.get("since"), "since", { min: 0 }),
      limit: parseOptionalInt(sp.get("limit"), "limit", { min: 1 }),
      seqs: parseOptionalSeqs(sp.get("seqs"))
    };
    return await dispatch(pathname, params);
  }

  async function handlePost(pathname, body = {}, { signal } = {}) {
    return await dispatch(pathname, body ?? {}, { signal });
  }

  function onSessionEvent(rawEvent) {
    for (const mgr of managers.values()) {
      try {
        mgr.handleSessionEvent(rawEvent);
      } catch (err) {
        console.warn(
          "[swarm-routes] handleSessionEvent failed:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  function onSessionExit(sessionId, info) {
    for (const mgr of managers.values()) {
      try {
        mgr.handleSessionExit(sessionId, info);
      } catch (err) {
        console.warn(
          "[swarm-routes] handleSessionExit failed:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  async function dispose() {
    for (const mgr of managers.values()) {
      await mgr.dispose();
    }
    managers.clear();
  }

  return {
    handleGet,
    handlePost,
    dispatch,
    onSessionEvent,
    onSessionExit,
    dispose
  };
}
