import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { killProcessTree } from "#sandbox/process-tree";
import {
  REPO_ROOT,
  isPidAlive,
  nowIso,
  pauseAsyncMs
} from "./security-utils.mjs";
import {
  ensureDefaultSearchToolsFlag,
  formatToolOutput,
  parseApprovalMetaFallback,
  parseEquaxisStatusPayload,
  pickSelectOptionForDecision,
  sendPromptRpcWithAutoSteer,
  summarizeToolArgs,
  syncPermissionModeViaRpc
} from "./rpc-helpers.mjs";

function tryParseRpcJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function destroyStreamSafe(stream) {
  try {
    stream?.destroy?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * 创建 Hub 默认 Pi RPC 托管会话后端：直接驱动 `--mode rpc` 子进程并在 Hub 内管理审批与事件流。
 */
export function createDefaultPiRpcSessionBackend({
  cliPath,
  platform = process.platform,
  spawnImpl = spawn,
  isSandboxed = () => false,
  onChildPid = () => {}
} = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const pendingRequests = new Map();
  const pendingApprovalDialogs = new Map();
  const stagedStructuredApprovals = [];
  const activeTools = new Map();
  const toolMessageByCallId = new Map();

  let child = null;
  let stopping = false;
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let reqSeq = 0;
  let sessionId = "";
  let sessionFile;
  let permissionMode = "default";
  let permissionModeSynced = true;
  let isRunning = false;
  let currentMessageId = null;
  let lastAssistantMessageId = null;
  let currentModelLabel;
  let thinkingLevel;

  const dispatchListeners = (listeners, label, payload) => {
    for (const listener of [...listeners]) {
      try {
        listener(payload);
      } catch (err) {
        console.warn(`[hub-daemon] ${label} listener error:`, err instanceof Error ? err.message : String(err));
      }
    }
  };
  const emit = (ev) => dispatchListeners(eventListeners, "event", ev);
  const emitExit = (info) => dispatchListeners(exitListeners, "exit", info);

  const sendExtensionUiResponse = (id, payload) => {
    const stdin = child?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return false;
    try {
      stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...payload })}\n`);
      return true;
    } catch (err) {
      if (!stopping) {
        console.warn(
          "[hub-daemon] failed to write extension_ui_response:",
          err instanceof Error ? err.message : String(err)
        );
      }
      return false;
    }
  };

  const clearPendingApprovals = () => {
    for (const [key, dialog] of pendingApprovalDialogs.entries()) {
      if (dialog.timer) clearTimeout(dialog.timer);
      pendingApprovalDialogs.delete(key);
      sendExtensionUiResponse(dialog.id, { cancelled: true });
      emit({
        sessionId,
        type: "approval_resolved",
        id: dialog.approvalId,
        decision: "deny"
      });
    }
  };

  const rejectAllRequests = (error) => {
    for (const [id, entry] of pendingRequests.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingRequests.delete(id);
      entry.reject(error);
    }
  };

  const sendRpc = (command, timeoutMs = 30_000) => {
    const stdin = child?.stdin;
    if (
      !child ||
      !stdin ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      !stdin.writable ||
      stdin.destroyed
    ) {
      return Promise.reject(new Error("Pi RPC session process is not alive"));
    }
    const id = `hub_rpc_${++reqSeq}`;
    const payload = { ...command, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error(`Timeout waiting for Pi RPC response to ${command.type}`));
      }, timeoutMs);
      timer.unref?.();
      pendingRequests.set(id, {
        resolve: (resp) => {
          clearTimeout(timer);
          resolve(resp);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer
      });
      try {
        stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        pendingRequests.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const handleExtensionUiRequest = (raw) => {
    const reqId = String(raw.id ?? "");
    const method = String(raw.method ?? "");

    if (method === "setStatus" && raw.statusKey === "equaxis.event") {
      const parsed = parseEquaxisStatusPayload(raw.statusKey, raw.statusText);
      if (parsed.kind === "approval") {
        stagedStructuredApprovals.push(parsed.structured);
        if (stagedStructuredApprovals.length > 32) stagedStructuredApprovals.shift();
      } else if (parsed.kind === "todo_updated") {
        emit({ sessionId, type: "todo_updated", graph: parsed.graph });
      } else if (parsed.kind === "swarm_updated") {
        emit({ sessionId, type: "swarm_updated", overview: parsed.overview });
      } else if (parsed.kind === "swarm_board_message") {
        emit({ sessionId, type: "swarm_board_message", swarmId: parsed.swarmId, message: parsed.message });
      }
      return;
    }

    if (method === "notify") {
      const level =
        raw.notifyType === "error"
          ? "error"
          : raw.notifyType === "warning"
            ? "warn"
            : "info";
      emit({
        sessionId,
        type: "system_notice",
        level,
        message: String(raw.message ?? "")
      });
      return;
    }

    if (method === "confirm" || method === "select") {
      const rawTitle = String(raw.title ?? "");
      const rawMessage = String(raw.message ?? "");
      const fallback = parseApprovalMetaFallback(rawTitle, rawMessage, reqId);
      const stagedIdx = stagedStructuredApprovals.findIndex(
        (item) => !item.approvalId || item.approvalId === fallback.approvalId
      );
      const staged = stagedIdx >= 0 ? stagedStructuredApprovals.splice(stagedIdx, 1)[0] : null;
      const meta = {
        approvalId: staged?.approvalId ?? fallback.approvalId,
        isEscalation: staged?.isEscalation ?? fallback.isEscalation,
        toolName: staged?.toolName ?? fallback.toolName,
        summary: staged?.summary ?? fallback.summary,
        risk: staged?.risk ?? fallback.risk ?? "high"
      };

      if (permissionMode === "plan" || permissionMode === "dontAsk") {
        sendExtensionUiResponse(reqId, { cancelled: true });
        emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: `Blocked interactive approval in ${permissionMode} mode: ${meta.summary}`
        });
        return;
      }

      const allowAutoApprove =
        (!meta.isEscalation && permissionMode === "auto") ||
        (permissionMode === "bypass" && isSandboxed());

      if (allowAutoApprove) {
        if (method === "confirm") {
          sendExtensionUiResponse(reqId, { confirmed: true });
        } else {
          const opts = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
          sendExtensionUiResponse(reqId, pickSelectOptionForDecision(opts, "approve"));
        }
        return;
      }

      const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
      const timeoutMs =
        typeof raw.timeout === "number" && raw.timeout > 0 ? raw.timeout : 120_000;
      const createdAt = nowIso();
      const existing = pendingApprovalDialogs.get(meta.approvalId);
      if (existing?.timer) clearTimeout(existing.timer);

      const timer = setTimeout(() => {
        const cur = pendingApprovalDialogs.get(meta.approvalId);
        if (!cur || cur.id !== reqId) return;
        pendingApprovalDialogs.delete(meta.approvalId);
        sendExtensionUiResponse(reqId, { cancelled: true });
        emit({
          sessionId,
          type: "approval_resolved",
          id: meta.approvalId,
          decision: "deny"
        });
      }, timeoutMs);
      timer.unref?.();

      pendingApprovalDialogs.set(meta.approvalId, {
        id: reqId,
        approvalId: meta.approvalId,
        method,
        options,
        toolName: meta.toolName,
        summary: meta.summary,
        risk: meta.risk,
        createdAt,
        isEscalation: meta.isEscalation,
        timer
      });

      emit({
        sessionId,
        type: "approval_requested",
        approval: {
          id: meta.approvalId,
          toolName: meta.toolName,
          summary: meta.summary,
          risk: meta.risk,
          createdAt,
          status: "pending"
        }
      });
      emit({
        sessionId,
        type: "system_notice",
        level: "warn",
        message: meta.isEscalation
          ? `Sandbox escalation requested: ${meta.summary} — please approve or deny.`
          : `Approval requested (${meta.toolName}): ${meta.summary}`
      });
      return;
    }

    if (method === "input" || method === "editor") {
      sendExtensionUiResponse(reqId, { cancelled: true });
    }
  };

  const handleRpcEvent = (raw) => {
    const type = String(raw?.type ?? "");

    if (type === "extension_ui_request") {
      handleExtensionUiRequest(raw);
      return;
    }

    if (type === "extension_error") {
      emit({
        sessionId,
        type: "system_notice",
        level: "error",
        message: `Extension error (${String(raw.extensionPath ?? "unknown")}): ${String(raw.error ?? "")}`
      });
      return;
    }

    if (type === "agent_start") {
      isRunning = true;
      emit({ sessionId, type: "status", isRunning: true });
      return;
    }

    if (type === "message_start") {
      const msg = raw.message;
      if (msg?.role === "assistant") {
        const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        currentMessageId = messageId;
        lastAssistantMessageId = messageId;
        const modelLabel =
          msg.provider && msg.model ? `${msg.provider}/${msg.model}` : currentModelLabel;
        currentModelLabel = modelLabel;
        emit({
          sessionId,
          type: "message_start",
          messageId,
          ...(modelLabel ? { modelLabel } : {})
        });
      }
      return;
    }

    if (type === "message_update") {
      const messageId =
        currentMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      currentMessageId = messageId;
      lastAssistantMessageId = messageId;
      const ev = raw.assistantMessageEvent;
      if (!ev) return;
      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        emit({ sessionId, type: "text_delta", messageId, delta: ev.delta });
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
        emit({ sessionId, type: "thinking_delta", messageId, delta: ev.delta });
      }
      return;
    }

    if (type === "tool_execution_start") {
      const messageId =
        currentMessageId ??
        lastAssistantMessageId ??
        `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (!currentMessageId && !lastAssistantMessageId) {
        currentMessageId = messageId;
      }
      lastAssistantMessageId = messageId;
      const tool = {
        id: String(raw.toolCallId ?? `tool_${Date.now()}`),
        name: String(raw.toolName ?? "tool"),
        argsSummary: summarizeToolArgs(raw.args),
        status: "running",
        startedAt: Date.now()
      };
      activeTools.set(tool.id, tool);
      toolMessageByCallId.set(tool.id, messageId);
      emit({ sessionId, type: "tool_start", messageId, tool });
      return;
    }

    if (type === "tool_execution_update") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId =
        toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId;
      if (!messageId) return;
      emit({
        sessionId,
        type: "tool_update",
        messageId,
        toolId,
        output: formatToolOutput(raw.partialResult)
      });
      return;
    }

    if (type === "tool_execution_end") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId =
        toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId;
      activeTools.delete(toolId);
      toolMessageByCallId.delete(toolId);
      if (!messageId) return;
      emit({
        sessionId,
        type: "tool_end",
        messageId,
        toolId,
        status: raw.isError ? "error" : "done",
        output: formatToolOutput(raw.result),
        ...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {})
      });
      return;
    }

    if (type === "message_end") {
      const msg = raw.message;
      if (msg?.role === "assistant") {
        const messageId = currentMessageId ?? lastAssistantMessageId ?? `msg_${Date.now()}`;
        const stopReason = String(msg.stopReason ?? "");
        if (stopReason === "error" && msg.errorMessage) {
          emit({ sessionId, type: "error", message: String(msg.errorMessage) });
        }
        const planPending =
          permissionMode === "plan" && stopReason !== "toolUse" && stopReason !== "error";
        emit({
          sessionId,
          type: "message_end",
          messageId,
          ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
          ...(planPending ? { planPending: true } : {})
        });
        currentMessageId = null;
      }
      return;
    }

    if (type === "agent_end") {
      emit({ sessionId, type: "agent_end" });
      return;
    }

    if (type === "agent_settled") {
      isRunning = false;
      activeTools.clear();
      toolMessageByCallId.clear();
      emit({ sessionId, type: "status", isRunning: false });
    }
  };

  const handleStdoutChunk = (chunk) => {
    stdoutBuffer += chunk;
    let nl = stdoutBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = stdoutBuffer.slice(0, nl).replace(/\r$/, "").trim();
      stdoutBuffer = stdoutBuffer.slice(nl + 1);
      if (line) {
        const parsed = tryParseRpcJsonLine(line);
        if (parsed && parsed.type === "response" && parsed.id && pendingRequests.has(parsed.id)) {
          const pending = pendingRequests.get(parsed.id);
          pendingRequests.delete(parsed.id);
          pending.resolve(parsed);
        } else if (parsed) {
          handleRpcEvent(parsed);
        }
      }
      nl = stdoutBuffer.indexOf("\n");
    }
  };

  const api = {
    get pid() {
      return child?.pid ?? null;
    },
    isAlive() {
      return (
        !stopping &&
        Boolean(
          child &&
            child.exitCode === null &&
            child.signalCode === null &&
            child.stdin?.writable &&
            !child.stdin?.destroyed
        )
      );
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    async start(startOpts) {
      if (child) {
        await api.stop();
      }
      stopping = false;
      sessionId = startOpts.sessionId;
      sessionFile = startOpts.sessionFile;
      permissionMode = startOpts.permissionMode ?? "default";
      permissionModeSynced = true;
      isRunning = false;
      currentMessageId = null;
      lastAssistantMessageId = null;
      currentModelLabel = undefined;
      thinkingLevel = startOpts.thinkingLevel;
      stdoutBuffer = "";
      stderrBuffer = "";
      activeTools.clear();
      toolMessageByCallId.clear();
      stagedStructuredApprovals.length = 0;

      const resolvedCliPath = path.resolve(
        String(cliPath ?? path.join(REPO_ROOT, "scripts", "equaxis.mjs"))
      );
      const resolvedCwd = path.resolve(String(startOpts.cwd || process.cwd()));
      const args = [resolvedCliPath, "--mode", "rpc", "--no-banner"];
      if (startOpts.sessionFile && fs.existsSync(startOpts.sessionFile)) {
        args.push("--session", startOpts.sessionFile);
      } else if (/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
        args.push("--session-id", sessionId);
      }
      if (Array.isArray(startOpts.args) && startOpts.args.length > 0) {
        args.push(...startOpts.args.map(String));
      }
      ensureDefaultSearchToolsFlag(args);
      if (startOpts.model?.provider && startOpts.model?.modelId && !args.includes("--provider")) {
        args.push("--provider", String(startOpts.model.provider), "--model", String(startOpts.model.modelId));
      }
      if (
        typeof startOpts.thinkingLevel === "string" &&
        startOpts.thinkingLevel.trim() &&
        !args.includes("--thinking")
      ) {
        args.push("--thinking", startOpts.thinkingLevel.trim());
      }

      const childEnv = {
        ...process.env,
        ...(startOpts.env && typeof startOpts.env === "object" ? startOpts.env : {}),
        EQUAXIS_DESKTOP_PERMISSION_MODE: permissionMode,
        EQUAXIS_DESKTOP_EXECUTION_ENV: startOpts.executionEnv ?? "local"
      };
      if (startOpts.executionEnv === "ssh" && startOpts.sshHost) {
        childEnv.EQUAXIS_DESKTOP_SSH_HOST = startOpts.sshHost;
      }

      const spawned = spawnImpl(process.execPath, args, {
        cwd: resolvedCwd,
        env: childEnv,
        detached: platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
      child = spawned;
      if (spawned?.pid) {
        onChildPid(spawned.pid);
      }

      spawned.stdout?.setEncoding?.("utf8");
      spawned.stderr?.setEncoding?.("utf8");
      spawned.stdout?.on("data", (chunk) => {
        if (child !== spawned) return;
        handleStdoutChunk(String(chunk));
      });
      spawned.stderr?.on("data", (chunk) => {
        if (child !== spawned) return;
        stderrBuffer = `${stderrBuffer}${String(chunk)}`.slice(-16 * 1024);
      });
      spawned.stdin?.on("error", (err) => {
        if (child !== spawned) return;
        rejectAllRequests(new Error(`Pi RPC stdin error: ${err.message}`));
      });

      let earlyExitError = null;
      spawned.once("error", (err) => {
        if (child !== spawned) return;
        earlyExitError = new Error(`Failed to spawn Pi RPC process: ${err.message}`);
        rejectAllRequests(earlyExitError);
        clearPendingApprovals();
        child = null;
        if (isRunning) {
          isRunning = false;
          emit({ sessionId, type: "status", isRunning: false });
        }
        emitExit({ code: 1, signal: null });
      });

      spawned.once("exit", (code, signal) => {
        if (child !== spawned) return;
        earlyExitError = new Error(
          `Pi RPC process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrBuffer ? `: ${stderrBuffer.trim()}` : ""}`
        );
        rejectAllRequests(earlyExitError);
        clearPendingApprovals();
        activeTools.clear();
        toolMessageByCallId.clear();
        child = null;
        if (isRunning) {
          isRunning = false;
          emit({ sessionId, type: "status", isRunning: false });
        }
        emitExit({ code: typeof code === "number" ? code : null, signal: signal ?? null });
      });

      await pauseAsyncMs(100);
      if (earlyExitError) {
        throw earlyExitError;
      }

      if (startOpts.model?.provider && startOpts.model?.modelId) {
        try {
          await api.setModel(startOpts.model.provider, startOpts.model.modelId);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn("[hub-daemon] initial setModel skipped:", reason);
          emit({
            sessionId,
            type: "system_notice",
            level: "warn",
            message: `初始化模型 ${startOpts.model.provider}/${startOpts.model.modelId} 失败: ${reason}`
          });
        }
      }
      if (startOpts.thinkingLevel) {
        try {
          await api.setThinkingLevel(startOpts.thinkingLevel);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn("[hub-daemon] initial setThinkingLevel skipped:", reason);
          emit({
            sessionId,
            type: "system_notice",
            level: "warn",
            message: `初始化思考等级 ${startOpts.thinkingLevel} 失败: ${reason}`
          });
        }
      }
    },
    async stop() {
      stopping = true;
      const target = child;
      const targetPid = target?.pid;
      child = null;

      rejectAllRequests(new Error("Managed session stopped"));
      clearPendingApprovals();
      activeTools.clear();
      toolMessageByCallId.clear();
      isRunning = false;

      destroyStreamSafe(target?.stdin);
      destroyStreamSafe(target?.stdout);
      destroyStreamSafe(target?.stderr);

      if (targetPid && isPidAlive(targetPid)) {
        await killProcessTree(targetPid, {
          platform,
          signal: "SIGKILL",
          timeoutMs: 2500
        }).catch(() => false);
      }
      stopping = false;
    },
    async prompt(params) {
      const msgText = String(params?.message ?? "");
      if (!permissionModeSynced && permissionMode && !isRunning && !msgText.trimStart().startsWith("/")) {
        await api.setMode(permissionMode).catch((err) => {
          console.warn("[hub-daemon] deferred setMode sync warning:", err instanceof Error ? err.message : String(err));
        });
      }
      const { resp, streamingBehavior } = await sendPromptRpcWithAutoSteer(sendRpc, params, isRunning);
      if (!resp.success) throw new Error(resp.error || "Pi RPC prompt failed");
      const disposition = resp.data?.disposition ?? "started";
      if ((disposition === "started" || Boolean(streamingBehavior)) && !isRunning) {
        isRunning = true;
        emit({ sessionId, type: "status", isRunning: true });
      }
      return { disposition };
    },
    async abort() {
      clearPendingApprovals();
      if (api.isAlive()) {
        const resp = await sendRpc({ type: "abort" }, 3000).catch(() => null);
        if (resp && resp.success === false) {
          throw new Error(resp.error || "Pi RPC abort failed");
        }
      }
      isRunning = false;
      activeTools.clear();
      toolMessageByCallId.clear();
      emit({ sessionId, type: "status", isRunning: false });
    },
    async setMode(mode) {
      if (permissionMode === mode && permissionModeSynced && api.isAlive()) return true;
      permissionMode = mode;
      if (!api.isAlive() || isRunning) { permissionModeSynced = false; return false; }
      try {
        permissionModeSynced = await syncPermissionModeViaRpc(sendRpc, mode);
        return permissionModeSynced;
      } catch (err) {
        console.warn("[hub-daemon] setMode RPC sync failed:", err instanceof Error ? err.message : String(err));
        permissionModeSynced = false;
        return false;
      }
    },
    async setModel(provider, modelId) {
      const resp = await sendRpc({ type: "set_model", provider, modelId });
      if (!resp.success) throw new Error(resp.error || "set_model failed");
      currentModelLabel = `${provider}/${modelId}`;
      return resp.data;
    },
    async setThinkingLevel(level) {
      const resp = await sendRpc({ type: "set_thinking_level", level });
      if (!resp.success) throw new Error(resp.error || "set_thinking_level failed");
      thinkingLevel = level;
    },
    async compact(customInstructions) {
      const resp = await sendRpc({
        type: "compact",
        ...(typeof customInstructions === "string" && customInstructions.trim()
          ? { customInstructions: customInstructions.trim() }
          : {})
      });
      if (!resp.success) throw new Error(resp.error || "compact failed");
      return resp.data;
    },
    async getState() {
      if (!api.isAlive()) {
        return { isRunning: false, sessionId, sessionFile, thinkingLevel, permissionMode };
      }
      const resp = await sendRpc({ type: "get_state" }, 5000);
      if (!resp.success) throw new Error(resp.error || "get_state failed");
      if (resp.data?.sessionFile) sessionFile = resp.data.sessionFile;
      return {
        isRunning: Boolean(resp.data?.isStreaming ?? isRunning),
        sessionId: resp.data?.sessionId ?? sessionId,
        sessionFile: resp.data?.sessionFile ?? sessionFile,
        model: resp.data?.model
          ? { provider: resp.data.model.provider, id: resp.data.model.id }
          : undefined,
        thinkingLevel: resp.data?.thinkingLevel ?? thinkingLevel,
        permissionMode,
        pid: child?.pid ?? undefined
      };
    },
    resolveApprovalDialog(approvalId, decision) {
      let dialog = pendingApprovalDialogs.get(approvalId);
      let dialogKey = approvalId;
      if (!dialog) {
        for (const [k, candidate] of pendingApprovalDialogs.entries()) {
          if (candidate.id === approvalId) {
            dialog = candidate;
            dialogKey = k;
            break;
          }
        }
      }
      if (!dialog) return false;
      if (dialog.timer) clearTimeout(dialog.timer);
      pendingApprovalDialogs.delete(dialogKey);
      sendExtensionUiResponse(
        dialog.id,
        dialog.method === "confirm"
          ? { confirmed: decision === "approve" }
          : pickSelectOptionForDecision(dialog.options, decision)
      );
      emit({
        sessionId,
        type: "approval_resolved",
        id: dialog.approvalId,
        decision
      });
      return true;
    },
    getPendingApprovals() {
      return [...pendingApprovalDialogs.values()].map((d) => ({
        id: d.approvalId,
        toolName: d.toolName,
        summary: d.summary,
        risk: d.risk ?? "high",
        createdAt: d.createdAt,
        status: "pending"
      }));
    }
  };

  return api;
}
