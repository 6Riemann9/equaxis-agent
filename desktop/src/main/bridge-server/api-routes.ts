import type http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DesktopRuntime } from "../desktop-runtime.js";
import {
  extractRequestToken,
  readJsonBody,
  sendJson,
  timingSafeTokenEqual
} from "./http-security.js";

export interface BridgeApiRequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  reqUrl: URL;
  pathname: string;
  cwdParam: string;
  rootParam: string;
  runtime: DesktopRuntime;
  server: http.Server;
  requestedPort: number;
  authToken: string;
}

export async function handleBridgeApiRequest(ctx: BridgeApiRequestContext): Promise<boolean> {
  const {
    req,
    res,
    reqUrl,
    pathname,
    cwdParam,
    rootParam,
    runtime,
    server,
    requestedPort,
    authToken
  } = ctx;

  if (req.method === "GET" && pathname === "/api/health") {
    const engineHealth = await runtime.nativeClient.health();
    const address = server.address();
    const activePort = address && typeof address === "object" ? address.port : requestedPort;
    sendJson(res, 200, {
      ok: true,
      status: "ok",
      port: activePort,
      sandboxed: runtime.services.isSandboxed(),
      engineHealth,
      timestamp: new Date().toISOString()
    });
    return true;
  }

  if (pathname.startsWith("/api/")) {
    const suppliedToken = extractRequestToken(req);
    if (!timingSafeTokenEqual(suppliedToken, authToken)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized: valid Bridge token required" });
      return true;
    }
  } else {
    return false;
  }

  if (req.method === "GET" && pathname === "/api/bootstrap") {
    sendJson(res, 200, await runtime.getBootstrap());
    return true;
  }

  if (req.method === "GET" && pathname === "/api/git/status") {
    sendJson(res, 200, await runtime.gitStatus({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/git/diff") {
    const filePath = reqUrl.searchParams.get("filePath") || undefined;
    const stagedParam = reqUrl.searchParams.get("staged");
    const staged = stagedParam === "true" ? true : stagedParam === "false" ? false : undefined;
    sendJson(res, 200, await runtime.gitDiff({ cwd: cwdParam, filePath, staged }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/git/worktrees") {
    sendJson(res, 200, await runtime.gitWorktrees({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/fs/search") {
    const query = reqUrl.searchParams.get("query") ?? reqUrl.searchParams.get("q") ?? "";
    const limitRaw = reqUrl.searchParams.get("limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    sendJson(res, 200, await runtime.fsSearch({ root: rootParam, query, limit }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/fs/tree") {
    const relPath = reqUrl.searchParams.get("relPath") || undefined;
    const depthRaw = reqUrl.searchParams.get("depth");
    const depth = depthRaw ? Number(depthRaw) : undefined;
    sendJson(res, 200, await runtime.fsTree({ root: rootParam, relPath, depth }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/fs/read") {
    const relPath = reqUrl.searchParams.get("relPath") ?? "";
    const maxBytesRaw = reqUrl.searchParams.get("maxBytes");
    const maxBytes = maxBytesRaw ? Number(maxBytesRaw) : undefined;
    sendJson(res, 200, await runtime.fsRead({ root: rootParam, relPath, maxBytes }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/sessions") {
    const sessionCwd = reqUrl.searchParams.get("cwd") || undefined;
    sendJson(res, 200, await runtime.sessionsList(sessionCwd ? { cwd: sessionCwd } : undefined));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/harness") {
    sendJson(res, 200, await runtime.harnessSnapshot({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/memory/stats") {
    sendJson(res, 200, await runtime.memoryStats({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/memory/search") {
    const query = reqUrl.searchParams.get("query") ?? "";
    const limitRaw = reqUrl.searchParams.get("limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    sendJson(res, 200, await runtime.memorySearch({ cwd: cwdParam, query, limit }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/memory/graph") {
    const limitRaw = reqUrl.searchParams.get("limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    sendJson(res, 200, await runtime.memoryGraph({ cwd: cwdParam, limit }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/memory/entity") {
    const entity = reqUrl.searchParams.get("entity") ?? "";
    sendJson(res, 200, await runtime.memoryEntity({ cwd: cwdParam, entity }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/approvals") {
    sendJson(res, 200, await runtime.approvalsList({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/approvals/rules") {
    const sessionId = reqUrl.searchParams.get("sessionId")?.trim() || undefined;
    const rulesCwd = reqUrl.searchParams.get("cwd")?.trim() || undefined;
    sendJson(res, 200, await runtime.sessionApprovalRulesList({ sessionId, cwd: rulesCwd }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/events/delta") {
    const sinceRaw = reqUrl.searchParams.get("since");
    let since = 0;
    if (sinceRaw !== null && sinceRaw !== "") {
      const parsedSince = Number(sinceRaw);
      if (!Number.isInteger(parsedSince) || parsedSince < 0) {
        sendJson(res, 400, { ok: false, error: "Query parameter 'since' must be a non-negative integer" });
        return true;
      }
      since = parsedSince;
    }
    const sessionId = reqUrl.searchParams.get("sessionId")?.trim() || undefined;
    const limitRaw = reqUrl.searchParams.get("limit");
    let limit: number | undefined;
    if (limitRaw !== null && limitRaw !== "") {
      const parsedLimit = Number(limitRaw);
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        sendJson(res, 400, { ok: false, error: "Query parameter 'limit' must be a positive integer" });
        return true;
      }
      limit = parsedLimit;
    }
    sendJson(res, 200, await runtime.agentEventsDelta({ since, sessionId, limit }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/background-tasks") {
    const tasksCwd = reqUrl.searchParams.get("cwd")?.trim() || undefined;
    sendJson(
      res,
      200,
      await runtime.backgroundTasksSnapshot(tasksCwd ? { cwd: tasksCwd } : undefined)
    );
    return true;
  }

  if (req.method === "GET" && pathname === "/api/preview/state") {
    sendJson(res, 200, await runtime.previewState({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/ssh/hosts") {
    sendJson(res, 200, await runtime.sshHostsList());
    return true;
  }

  if (req.method === "GET" && pathname === "/api/scheduled") {
    sendJson(res, 200, await runtime.scheduledList({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/companion") {
    sendJson(res, 200, await runtime.companionOverview({ cwd: cwdParam }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/connectors/policies") {
    sendJson(res, 200, await runtime.connectorPoliciesGet());
    return true;
  }

  if (req.method === "POST" && pathname === "/api/rpc") {
    const contentType = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (contentType !== "application/json") {
      sendJson(res, 415, {
        ok: false,
        error: "Unsupported Media Type: Content-Type must be application/json"
      });
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      console.warn("[bridge-server] Invalid RPC JSON body:", err instanceof Error ? err.message : "parse error");
      sendJson(res, 400, {
        ok: false,
        error: "Invalid JSON request body"
      });
      return true;
    }

    const method = typeof body.method === "string" ? body.method.trim() : "";
    if (!method) {
      sendJson(res, 400, { ok: false, error: "Missing RPC method name" });
      return true;
    }

    try {
      const result = await runtime.invokeRpc(method, body.params);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : "";
      const isUnknownMethod = rawMessage.startsWith("Unknown RPC method:");
      console.warn("[bridge-server] RPC invocation failed:", err);
      const status = isUnknownMethod ? 404 : 500;
      const safeError = isUnknownMethod
        ? "Unknown RPC method"
        : /Unauthorized workspace/i.test(rawMessage)
          ? "Unauthorized workspace path"
          : /outside authorized/i.test(rawMessage)
            ? "Target path is outside authorized workspace"
            : "RPC invocation failed";
      sendJson(res, status, {
        ok: false,
        error: safeError
      });
    }
    return true;
  }

  sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
  return true;
}
