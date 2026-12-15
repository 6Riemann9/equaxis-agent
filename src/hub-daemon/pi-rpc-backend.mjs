import { summarizeShellExecution } from "#protocol/sandbox-spec";
import { createVerificationProjection } from "#protocol/verification";
import path from "node:path";
import { spawn } from "node:child_process";
import { killProcessTree } from "#sandbox/process-tree";
import {
  isPidAlive,
  nowIso,
  sanitizeDiagnosticSummary
} from "./security-utils.mjs";
import {
  DEFAULT_PI_RPC_READY_TIMEOUT_MS,
  buildPiRpcChildEnv,
  buildPiRpcSpawnArgs,
  countDiffLines,
  createBackendTurnWatchdog,
  deriveFallbackSessionSignature,
  extractAskUserSkeleton,
  extractAskUserToolData,
  extractTextFromContent,
  extractToolFilePath,
  extractWriteAddedLines,
  findMatchingSessionApprovalRule,
  flushPendingApprovalRuleSyncs,
  formatToolOutput,
  isApprovalDialogRequest,
  isAskUserDialogRequest,
  listPendingApprovalsSnapshot,
  parseApprovalMetaFallback,
  parseEquaxisStatusPayload,
  pickSelectOptionForDecision,
  recordSessionApprovalRule,
  resolveApprovalDialogEntry,
  resolveTimeoutSetting,
  revokeSessionApprovalRulesWithSync,
  sendPromptRpcWithAutoSteer,
  summarizeToolArgs,
  syncInitialModelAndThinking,
  syncPermissionModeViaRpc,
  waitForPiRpcReady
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
  onChildPid = () => {},
  activeToken = "",
  abortTimeoutMs = 8000,
  maxStdoutLineBytes = 16 * 1024 * 1024,
  exitDrainTimeoutMs = 30
} = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const pendingRequests = new Map();
  const pendingApprovalDialogs = new Map();
  const stagedStructuredApprovals = [];
  const sessionApprovalRules = [];
  const pendingApprovalRuleSyncCommands = [];
  const activeTools = new Map();
  const toolMessageByCallId = new Map();
  const review = createVerificationProjection();
  const reviewToolIds = new Set();

  let child = null;
  let childExited = false;
  let finalizeActiveExit = null;
  let stopping = false;
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let discardingOversizedLine = false;
  let discardedOversizedBytes = 0;
  let activeModeSyncResult = null;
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
  let pendingThinkingEvent = null;
  let abortRequested = false;
  let stallWatchdog = null;
  let lastPromptParams = null;
  let stallRetryCount = 0;
  let turnHadTools = false;
  let isCompacting = false;
  let isAutoRetrying = false;
  let agentStartCounter = 0;
  let agentEndCounter = 0;
  let settledCounter = 0;
  let awaitingNextTurnStart = false;
  let lastPromptResponseSettledCounter = null;
  const effectiveAbortTimeoutMs =
    typeof abortTimeoutMs === "number" && Number.isFinite(abortTimeoutMs) && abortTimeoutMs > 0
      ? Math.floor(abortTimeoutMs)
      : 8000;
  const MAX_STALL_RETRIES_PER_TURN = 2;

  const syncWatchdogHold = () => {
    stallWatchdog?.setHoldCount(
      activeTools.size + pendingApprovalDialogs.size + (isCompacting ? 1 : 0) + (isAutoRetrying ? 1 : 0)
    );
  };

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
      emit({ sessionId, type: "approval_resolved", id: dialog.approvalId, decision: "deny" });
    }
    syncWatchdogHold();
  };

  const rejectAllRequests = (error) => {
    for (const [id, entry] of pendingRequests.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingRequests.delete(id);
      entry.reject(error);
    }
  };

  const sendRpc = (command, timeoutMs = 30_000, options = {}) => {
    const { refTimer = false } = options;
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
      if (!refTimer) {
        timer.unref?.();
      }
      pendingRequests.set(id, {
        command: command.type,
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

    if (method === "setStatus" && raw.statusKey === "equaxis.mode_result") {
      const modePayload = typeof raw.statusText === "string" ? tryParseRpcJsonLine(raw.statusText) : null;
      if (modePayload && typeof modePayload.ok === "boolean") activeModeSyncResult = modePayload;
      return;
    }
    if (method === "setStatus" && raw.statusKey === "equaxis.event") {
      const parsed = parseEquaxisStatusPayload(raw.statusKey, raw.statusText);
      if (parsed.kind === "clear_approvals") {
        stagedStructuredApprovals.length = 0;
      } else if (parsed.kind === "approval_resolved") {
        const resolved = parsed.resolved;
        for (let i = stagedStructuredApprovals.length - 1; i >= 0; i -= 1) {
          const item = stagedStructuredApprovals[i];
          if (item.approvalId === resolved.approvalId) {
            stagedStructuredApprovals.splice(i, 1);
          }
        }
        const pendingKey = pendingApprovalDialogs.has(resolved.approvalId) ? resolved.approvalId : null;
        if (pendingKey) {
          const dialog = pendingApprovalDialogs.get(pendingKey);
          if (dialog?.timer) clearTimeout(dialog.timer);
          pendingApprovalDialogs.delete(pendingKey);
          syncWatchdogHold();
          if (
            resolved.outcome === "approved" &&
            resolved.rememberForSession &&
            dialog?.signature
          ) {
            recordSessionApprovalRule(
              sessionApprovalRules,
              dialog.toolName,
              dialog.signature,
              sessionId
            );
          }
          const decision =
            resolved.outcome === "approved"
              ? resolved.rememberForSession
                ? "approve_session"
                : "approve"
              : "deny";
          emit({
            sessionId,
            type: "approval_resolved",
            id: dialog?.approvalId ?? resolved.approvalId,
            decision,
            outcome: resolved.outcome,
            reason: resolved.reason
          });
        }
      } else if (parsed.kind === "approval") {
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

    if (method === "confirm" || method === "select" || method === "input" || method === "editor") {
      const rawTitle = String(raw.title ?? "");
      const rawMessage = String(raw.message ?? "");
      const hasRunningAskUser = [...activeTools.values()].some((t) => t.name === "ask_user");
      const isAskUser = isAskUserDialogRequest(raw, method, hasRunningAskUser);
      let staged = null;
      if (
        !isAskUser &&
        (method === "confirm" || method === "select") &&
        stagedStructuredApprovals.length > 0
      ) {
        const explicitId =
          typeof raw.approvalId === "string" && raw.approvalId.trim() ? raw.approvalId.trim() : "";
        const tagMatch =
          /\[approval:([^\]]+)\]/.exec(rawTitle) ?? /\[approval:([^\]]+)\]/.exec(rawMessage);
        const taggedId = tagMatch?.[1]?.trim() || "";
        let matchIndex = -1;
        if (explicitId) {
          matchIndex = stagedStructuredApprovals.findIndex(
            (entry) => entry.approvalId === explicitId || entry.toolCallId === explicitId
          );
        }
        if (matchIndex === -1 && reqId) {
          matchIndex = stagedStructuredApprovals.findIndex(
            (entry) => entry.approvalId === reqId || entry.toolCallId === reqId
          );
        }
        if (matchIndex === -1) {
          matchIndex = stagedStructuredApprovals.findIndex((entry) => {
            const id = entry.approvalId;
            const tcId = entry.toolCallId;
            return (
              (id && (rawTitle.includes(`[approval:${id}]`) || rawMessage.includes(`[approval:${id}]`))) ||
              (tcId && (rawTitle.includes(`[approval:${tcId}]`) || rawMessage.includes(`[approval:${tcId}]`)))
            );
          });
        }
        if (matchIndex !== -1) {
          staged = stagedStructuredApprovals.splice(matchIndex, 1)[0];
        } else if (!explicitId && !taggedId) {
          staged = stagedStructuredApprovals.shift();
        }
      }

      const isApproval = isApprovalDialogRequest(raw, staged);
      if (!isApproval) {
        const approvalId = reqId || `ask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const rawTimeout =
          typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0
            ? Math.trunc(raw.timeout)
            : 0;
        const summary = rawMessage.trim() || rawTitle.trim() || `${method} requested`;
        const createdAt = nowIso();
        const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
        const placeholder =
          typeof raw.placeholder === "string" && raw.placeholder.trim()
            ? raw.placeholder.trim()
            : undefined;
        const existing = pendingApprovalDialogs.get(approvalId);
        if (existing?.timer) clearTimeout(existing.timer);

        let timer;
        if (rawTimeout > 0) {
          timer = setTimeout(() => {
            const cur = pendingApprovalDialogs.get(approvalId);
            if (!cur || cur.id !== reqId) return;
            pendingApprovalDialogs.delete(approvalId);
            syncWatchdogHold();
            sendExtensionUiResponse(reqId, { cancelled: true });
            emit({
              sessionId,
              type: "approval_resolved",
              id: approvalId,
              decision: "deny",
              outcome: "timeout"
            });
          }, rawTimeout);
          timer.unref?.();
        }

        pendingApprovalDialogs.set(approvalId, {
          id: reqId,
          approvalId,
          method,
          options,
          ...(placeholder ? { placeholder } : {}),
          toolName: "ask_user",
          summary,
          risk: "low",
          createdAt,
          isEscalation: false,
          isApproval: false,
          reason: rawTitle.trim() || summary,
          timeoutMs: rawTimeout,
          timer
        });
        syncWatchdogHold();

        emit({
          sessionId,
          type: "approval_requested",
          approval: {
            id: approvalId,
            toolName: "ask_user",
            summary,
            risk: "low",
            createdAt,
            status: "pending",
            interactionKind: "ask_user",
            dialogMethod: method,
            ...(options ? { options } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...(rawTitle.trim() ? { reason: rawTitle.trim() } : {}),
            timeoutMs: rawTimeout,
            isEscalation: false,
            rememberForSession: false
          }
        });
        return;
      }

      const fallback = parseApprovalMetaFallback(rawTitle, rawMessage, reqId);
      const meta = {
        approvalId: staged?.approvalId ?? fallback.approvalId,
        toolCallId: staged?.toolCallId ?? fallback.toolCallId,
        isEscalation: staged?.isEscalation ?? fallback.isEscalation,
        toolName: staged?.toolName ?? fallback.toolName,
        summary: staged?.summary ?? fallback.summary,
        risk: staged?.risk ?? fallback.risk ?? "high",
        sessionSignature: staged?.sessionSignature,
        ruleId: staged?.ruleId,
        allowHint: staged?.allowHint,
        rememberForSession: staged?.rememberForSession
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
        (!meta.isEscalation &&
          meta.risk !== "high" &&
          meta.risk !== "blocked" &&
          permissionMode === "auto") ||
        (permissionMode === "bypass" && isSandboxed()) ||
        permissionMode === "zen";

      if (allowAutoApprove) {
        if (method === "confirm") {
          sendExtensionUiResponse(reqId, { confirmed: true });
        } else if (method === "select") {
          const opts = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
          sendExtensionUiResponse(reqId, pickSelectOptionForDecision(opts, "approve"));
        } else {
          sendExtensionUiResponse(reqId, { value: "" });
        }
        return;
      }

      const signature =
        meta.sessionSignature || deriveFallbackSessionSignature(meta.toolName, meta.summary);
      if (!meta.isEscalation && meta.risk !== "blocked" && signature) {
        const matchedRule = findMatchingSessionApprovalRule(sessionApprovalRules, signature);
        if (matchedRule) {
          matchedRule.matchCount = (matchedRule.matchCount ?? 0) + 1;
          if (method === "confirm") {
            sendExtensionUiResponse(reqId, { confirmed: true });
          } else if (method === "select") {
            const opts = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
            sendExtensionUiResponse(reqId, pickSelectOptionForDecision(opts, "approve"));
          } else {
            sendExtensionUiResponse(reqId, { value: "" });
          }
          return;
        }
      }

      const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
      const timeoutMs =
        typeof raw.timeout === "number" && raw.timeout > 0 ? raw.timeout : 120_000;
      const createdAt = nowIso();
      const existing = pendingApprovalDialogs.get(meta.approvalId);
      if (existing?.timer) clearTimeout(existing.timer);
      const dialogKey = meta.approvalId;

      const timer = setTimeout(() => {
        const cur = pendingApprovalDialogs.get(meta.approvalId);
        if (!cur || cur.id !== reqId) return;
        pendingApprovalDialogs.delete(dialogKey);
        syncWatchdogHold();
        sendExtensionUiResponse(reqId, { cancelled: true });
        emit({
          sessionId,
          type: "approval_resolved",
          id: meta.approvalId,
          decision: "deny",
          outcome: "timeout"
        });
      }, timeoutMs);
      timer.unref?.();

      pendingApprovalDialogs.set(dialogKey, {
        id: reqId,
        approvalId: meta.approvalId,
        toolCallId: meta.toolCallId,
        method,
        options,
        toolName: meta.toolName,
        summary: meta.summary,
        risk: meta.risk,
        createdAt,
        isEscalation: meta.isEscalation,
        isApproval: true,
        ...(signature ? { signature } : {}),
        ...(meta.ruleId ? { ruleId: meta.ruleId } : {}),
        ...(meta.allowHint ? { allowHint: meta.allowHint } : {}),
        ...(meta.rememberForSession !== undefined
          ? { rememberForSession: meta.rememberForSession }
          : {}),
        timeoutMs,
        timer
      });
      syncWatchdogHold();

      emit({
        sessionId,
        type: "approval_requested",
        approval: {
          id: meta.approvalId,
          ...(meta.toolCallId ? { toolCallId: meta.toolCallId } : {}),
          toolName: meta.toolName,
          summary: meta.summary,
          risk: meta.risk,
          createdAt,
          status: "pending",
          interactionKind: "approval",
          dialogMethod: method,
          ...(options ? { options } : {}),
          ...(signature ? { signature } : {}),
          ...(meta.ruleId ? { ruleId: meta.ruleId } : {}),
          ...(meta.allowHint ? { allowHint: meta.allowHint } : {}),
          ...(meta.rememberForSession !== undefined
            ? { rememberForSession: meta.rememberForSession }
            : {}),
          isEscalation: meta.isEscalation,
          timeoutMs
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
  };

  const handleRpcEvent = (raw) => {
    const type = String(raw?.type ?? "");

    // Pi may append review entries after agent_end and before agent_settled.
    if (type === "entry_appended" && raw.entry?.type === "custom_message") {
      const entry = raw.entry;
      if (typeof entry.id !== "string" || !entry.id) return;
      const notice = review.accept(entry, entry.id, Date.parse(entry.timestamp) || Date.now());
      if (notice) emit({ sessionId, type: "verification", ...notice });
      return;
    }
    if (type === "agent_settled" || (type === "message_start" && raw.message?.role === "user")) {
      const notice = review.flush();
      if (notice) emit({ sessionId, type: "verification", ...notice });
    }

    if (type === "extension_ui_request") {
      handleExtensionUiRequest(raw);
      return;
    }

    if (type === "extension_error") {
      if (String(raw.extensionPath ?? "") === "command:mode") {
        activeModeSyncResult = { ok: false, reason: String(raw.error ?? "Permission mode transition rejected") };
      }
      emit({
        sessionId,
        type: "system_notice",
        level: "error",
        message: `Extension error (${String(raw.extensionPath ?? "unknown")}): ${String(raw.error ?? "")}`
      });
      return;
    }

    if (type === "agent_start") {
      agentStartCounter += 1;
      awaitingNextTurnStart = false;
      abortRequested = false;
      isRunning = true;
      isCompacting = false;
      isAutoRetrying = false;
      stallWatchdog?.startTurn();
      syncWatchdogHold();
      emit({ sessionId, type: "status", isRunning: true });
      return;
    }

    if (type === "compaction_start" || type === "auto_compaction_start") {
      isCompacting = true;
      syncWatchdogHold();
      const reason = typeof raw.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : type === "auto_compaction_start" ? "threshold" : undefined;
      emit({ sessionId, type: "compaction_start", ...(reason ? { reason } : {}) });
      return;
    }

    if (type === "compaction_end" || type === "auto_compaction_end") {
      isCompacting = false;
      syncWatchdogHold();
      const reason = typeof raw.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : type === "auto_compaction_end" ? "threshold" : undefined;
      const errorMessage = typeof raw.errorMessage === "string" && raw.errorMessage.trim() ? raw.errorMessage.trim() : undefined;
      emit({
        sessionId, type: "compaction_end",
        ...(reason ? { reason } : {}),
        ...(typeof raw.aborted === "boolean" ? { aborted: raw.aborted } : {}),
        ...(typeof raw.willRetry === "boolean" ? { willRetry: raw.willRetry } : {}),
        ...(errorMessage ? { errorMessage } : {})
      });
      return;
    }

    if (type === "auto_retry_start") {
      isAutoRetrying = true;
      syncWatchdogHold();
      const attempt = Math.max(1, Number(raw.attempt) || 1);
      const maxAttempts = Math.max(attempt, Number(raw.maxAttempts) || attempt);
      const delayMs = Math.max(0, Number(raw.delayMs) || 0);
      const errorMessage = typeof raw.errorMessage === "string" && raw.errorMessage.trim() ? raw.errorMessage.trim() : undefined;
      emit({ sessionId, type: "auto_retry_start", attempt, maxAttempts, delayMs, ...(errorMessage ? { errorMessage } : {}) });
      return;
    }

    if (type === "auto_retry_end") {
      isAutoRetrying = false;
      syncWatchdogHold();
      const attempt = Math.max(0, Number(raw.attempt) || 0);
      const success = Boolean(raw.success);
      const rawErr =
        (typeof raw.errorMessage === "string" && raw.errorMessage.trim()) ||
        (typeof raw.finalError === "string" && raw.finalError.trim()) ||
        undefined;
      emit({ sessionId, type: "auto_retry_end", success, attempt, ...(rawErr ? { errorMessage: rawErr, finalError: rawErr } : {}) });
      return;
    }

    if (type === "turn_start") {
      stallWatchdog?.beginSubTurn();
      return;
    }

    if (type === "thinking_level_changed") {
      const nextLevel = typeof raw.level === "string" ? raw.level.trim() : "";
      if (nextLevel) {
        thinkingLevel = nextLevel;
        pendingThinkingEvent = nextLevel;
        emit({ sessionId, type: "thinking_level_changed", level: nextLevel });
      }
      return;
    }

    if (type === "message_start") {
      const msg = raw.message;
      if (msg?.role === "assistant") {
        const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        currentMessageId = messageId;
        lastAssistantMessageId = messageId;
        currentModelLabel = msg.provider && msg.model ? `${msg.provider}/${msg.model}` : currentModelLabel;
        emit({ sessionId, type: "message_start", messageId, ...(currentModelLabel ? { modelLabel: currentModelLabel } : {}) });
      }
      return;
    }

    if (type === "message_update") {
      const messageId = currentMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      currentMessageId = messageId;
      lastAssistantMessageId = messageId;
      const ev = raw.assistantMessageEvent;
      if (!ev) return;
      if (ev.type === "text_start" || ev.type === "thinking_start" || ev.type === "toolcall_start" || ev.type === "toolcall_delta" || ev.type === "toolcall_end") {
        stallWatchdog?.noteProgress();
      }
      if ((ev.type === "text_delta" || ev.type === "thinking_delta") && typeof ev.delta === "string") {
        if (ev.delta.length > 0) stallWatchdog?.noteProgress();
        if (!review.isChecking()) emit({ sessionId, type: ev.type, messageId, delta: ev.delta });
      }
      return;
    }

    if (type === "tool_execution_start") {
      turnHadTools = true;
      stallWatchdog?.noteProgress();
      const messageId = currentMessageId ?? lastAssistantMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (!currentMessageId && !lastAssistantMessageId) currentMessageId = messageId;
      lastAssistantMessageId = messageId;
      const toolName = String(raw.toolName ?? "tool");
      const isCheck = review.isCheckTool(toolName, raw.args);
      const filePath = isCheck ? undefined : extractToolFilePath(raw.args);
      const writeAdded = isCheck ? undefined : extractWriteAddedLines(toolName, raw.args);
      const askUserSkeleton = toolName === "ask_user" ? extractAskUserSkeleton(raw.args) : undefined;
      const tool = {
        id: String(raw.toolCallId ?? `tool_${Date.now()}`),
        name: toolName,
        argsSummary: isCheck ? "test-catalog" : summarizeToolArgs(raw.args),
        status: "running",
        startedAt: Date.now(),
        ...(filePath ? { filePath } : {}),
        ...(writeAdded !== undefined ? { diffAdded: writeAdded } : {}),
        ...(askUserSkeleton ? { askUser: askUserSkeleton } : {})
      };
      if (isCheck) reviewToolIds.add(tool.id);
      activeTools.set(tool.id, tool);
      toolMessageByCallId.set(tool.id, messageId);
      syncWatchdogHold();
      emit({ sessionId, type: "tool_start", messageId, tool });
      return;
    }

    if (type === "tool_execution_update") {
      const toolId = String(raw.toolCallId ?? "");
      if (reviewToolIds.has(toolId)) return;
      const messageId = toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId;
      if (!messageId) return;
      emit({ sessionId, type: "tool_update", messageId, toolId, output: formatToolOutput(raw.partialResult) });
      return;
    }

    if (type === "tool_execution_end") {
      const toolId = String(raw.toolCallId ?? "");
      const isCheck = reviewToolIds.delete(toolId);
      const activeTool = activeTools.get(toolId);
      const messageId = toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId;
      activeTools.delete(toolId);
      toolMessageByCallId.delete(toolId);
      syncWatchdogHold();
      if (!messageId) return;
      const output = formatToolOutput(raw.result);
      const resultDetails = !isCheck && raw.result && typeof raw.result === "object" ? raw.result.details : undefined;
      let diffAdded = activeTool?.diffAdded;
      let diffRemoved = activeTool?.diffRemoved;
      if (typeof resultDetails?.diff === "string" && resultDetails.diff.length > 0) {
        const counted = countDiffLines(resultDetails.diff);
        diffAdded = counted.added;
        diffRemoved = counted.removed;
      }
      const execution = activeTool?.name === "bash" || activeTool?.name === "powershell"
        ? summarizeShellExecution(resultDetails?.equaxisExecution) : undefined;
      const askUser = activeTool?.name === "ask_user"
        ? extractAskUserToolData(activeTool.askUser, resultDetails, output) : undefined;
      const toolAborted = Boolean(raw.aborted) ||
        (Boolean(raw.isError) && (abortRequested || /^\s*(?:Operation|Tool execution|Request)\s+aborted\b/i.test(output)));
      emit({
        sessionId, type: "tool_end", messageId, toolId,
        status: toolAborted ? "aborted" : raw.isError ? "error" : "done",
        ...(toolAborted ? { aborted: true } : {}),
        output: isCheck ? "" : output,
        ...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
        ...(diffAdded !== undefined ? { diffAdded } : {}),
        ...(diffRemoved !== undefined ? { diffRemoved } : {}),
        ...(execution ? { execution } : {}),
        ...(askUser ? { askUser } : {})
      });
      return;
    }

    if (type === "message_end") {
      const msg = raw.message;
      if (msg?.role === "assistant") {
        const messageId = currentMessageId ?? lastAssistantMessageId ?? `msg_${Date.now()}`;
        const stopReason = String(msg.stopReason ?? "");
        const isAborted = stopReason === "aborted";
        if (review.isChecking()) {
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          const thinking = review.redactCheckText(blocks.filter(b => b?.type === "thinking" && typeof b.thinking === "string").map(b => b.thinking).join("\n\n"));
          const text = review.redactCheckText(extractTextFromContent(msg.content));
          if (thinking) emit({ sessionId, type: "thinking_delta", messageId, delta: thinking });
          if (text) emit({ sessionId, type: "text_delta", messageId, delta: text });
        }
        if (stopReason === "error") {
          emit({ sessionId, type: "error", message: review.redactCheckText(String(msg.errorMessage || "")) || "Model response failed" });
        }
        const rawUsage = msg.usage;
        const inputTokens = Number(rawUsage?.input ?? rawUsage?.inputTokens ?? 0) || 0;
        const outputTokens = Number(rawUsage?.output ?? rawUsage?.outputTokens ?? 0) || 0;
        const cacheReadTokens = Number(rawUsage?.cacheRead ?? rawUsage?.cacheReadTokens ?? 0) || 0;
        const cacheWriteTokens = Number(rawUsage?.cacheWrite ?? rawUsage?.cacheWriteTokens ?? rawUsage?.cacheCreationTokens ?? 0) || 0;
        const totalTokens = Number(rawUsage?.totalTokens ?? rawUsage?.total ?? 0) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        const rawCostTotal = Number(rawUsage?.cost?.total ?? rawUsage?.costUsd);
        const usage = totalTokens > 0
          ? { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, ...(Number.isFinite(rawCostTotal) && rawCostTotal > 0 ? { costUsd: rawCostTotal } : {}) }
          : undefined;
        const planPending = permissionMode === "plan" && stopReason !== "toolUse" && stopReason !== "error" && !isAborted;
        emit({
          sessionId, type: "message_end", messageId,
          ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
          ...(isAborted ? { aborted: true } : {}),
          ...(planPending ? { planPending: true } : {}),
          ...(usage ? { usage } : {})
        });
        currentMessageId = null;
      }
      return;
    }

    if (type === "agent_end") {
      const willRetry = Boolean(raw.willRetry);
      if (willRetry) {
        isAutoRetrying = true;
        syncWatchdogHold();
      } else {
        agentEndCounter += 1;
        isCompacting = false;
        isAutoRetrying = false;
        stallWatchdog?.endTurn();
      }
      emit({ sessionId, type: "agent_end", willRetry });
      return;
    }

    if (type === "agent_settled") {
      settledCounter += 1;
      if (awaitingNextTurnStart) {
        awaitingNextTurnStart = false;
        return;
      }
      isCompacting = false;
      isAutoRetrying = false;
      stallWatchdog?.endTurn();
      abortRequested = false;
      isRunning = false;
      currentMessageId = null;
      reviewToolIds.clear();
      activeTools.clear();
      toolMessageByCallId.clear();
      stagedStructuredApprovals.length = 0;
      emit({ sessionId, type: "status", isRunning: false });
      if (pendingApprovalRuleSyncCommands.length > 0 && api.isAlive()) {
        void flushPendingApprovalRuleSyncs({
          pendingCommands: pendingApprovalRuleSyncCommands,
          sendRpc,
          isAlive: api.isAlive(),
          isRunning: false,
          activeToken
        });
      }
    }
  };

  const effectiveMaxLineBytes =
    Number.isFinite(maxStdoutLineBytes) && maxStdoutLineBytes > 0 ? Math.floor(maxStdoutLineBytes) : 16 * 1024 * 1024;
  const effectiveExitDrainMs =
    Number.isFinite(exitDrainTimeoutMs) && exitDrainTimeoutMs >= 0 ? Math.floor(exitDrainTimeoutMs) : 30;
  const onOversizedLineDropped = (totalBytes) => {
    const summary = `Dropped oversized Pi RPC stdout line (${totalBytes} chars > ${effectiveMaxLineBytes})`;
    console.warn(`[hub-daemon] ${summary}`);
    emit({ sessionId, type: "system_notice", level: "warn", message: summary });
    if (pendingRequests.size > 0) rejectAllRequests(new Error(summary));
    if (activeTools.size > 0) {
      for (const [toolId, tool] of activeTools.entries()) {
        emit({
          sessionId, type: "tool_end",
          messageId: toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId ?? "",
          toolId, status: "error", output: `${summary} (${tool.name})`
        });
      }
      activeTools.clear();
      toolMessageByCallId.clear();
      syncWatchdogHold();
    }
  };
  const processParsedLine = (line) => {
    const parsed = tryParseRpcJsonLine(line);
    if (parsed && parsed.type === "response" && parsed.id && pendingRequests.has(parsed.id)) {
      const pending = pendingRequests.get(parsed.id);
      pendingRequests.delete(parsed.id);
      if (parsed.command === "prompt" || pending.command === "prompt") {
        lastPromptResponseSettledCounter = settledCounter;
      }
      pending.resolve(parsed);
    } else if (parsed) {
      handleRpcEvent(parsed);
    }
  };
  const handleStdoutChunk = (chunk) => {
    let input = String(chunk);
    if (discardingOversizedLine) {
      const nlIdx = input.indexOf("\n");
      if (nlIdx === -1) { discardedOversizedBytes += input.length; return; }
      const total = discardedOversizedBytes + nlIdx + 1;
      discardingOversizedLine = false;
      discardedOversizedBytes = 0;
      onOversizedLineDropped(total);
      input = input.slice(nlIdx + 1);
      if (!input) return;
    }
    stdoutBuffer += input;
    let searchFrom = 0;
    let nl = stdoutBuffer.indexOf("\n", searchFrom);
    while (nl !== -1) {
      const lineLen = nl - searchFrom;
      if (lineLen > effectiveMaxLineBytes) {
        searchFrom = nl + 1;
        onOversizedLineDropped(lineLen);
      } else {
        const line = stdoutBuffer.slice(searchFrom, nl).replace(/\r$/, "").trim();
        searchFrom = nl + 1;
        if (line) processParsedLine(line);
      }
      nl = stdoutBuffer.indexOf("\n", searchFrom);
    }
    if (searchFrom > 0) stdoutBuffer = stdoutBuffer.slice(searchFrom);
    if (stdoutBuffer.length > effectiveMaxLineBytes) {
      discardedOversizedBytes = stdoutBuffer.length;
      discardingOversizedLine = true;
      stdoutBuffer = "";
    }
  };

  const api = {
    get pid() {
      return child?.pid ?? null;
    },
    isAlive() {
      return (
        !stopping &&
        !childExited &&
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
      pendingThinkingEvent = null;
      abortRequested = false;
      lastPromptParams = null;
      stallRetryCount = 0;
      turnHadTools = false;
      isCompacting = false;
      isAutoRetrying = false;
      agentStartCounter = 0;
      agentEndCounter = 0;
      settledCounter = 0;
      awaitingNextTurnStart = false;
      lastPromptResponseSettledCounter = null;
      const readyTimeoutMs = resolveTimeoutSetting(
        startOpts.readyTimeoutMs,
        "EQUAXIS_PI_RPC_READY_TIMEOUT_MS",
        DEFAULT_PI_RPC_READY_TIMEOUT_MS
      );
      stallWatchdog?.endTurn();
      stallWatchdog = createBackendTurnWatchdog({
        sessionId,
        startOpts,
        sendRpc,
        emit,
        hasRetried: () => stallRetryCount >= MAX_STALL_RETRIES_PER_TURN,
        markRetried: () => {
          stallRetryCount += 1;
        },
        hasTurnTools: () => turnHadTools,
        getLastPromptParams: () => lastPromptParams,
        retryPrompt: (nextParams) => api.prompt(nextParams),
        onForceIdle: ({ clearTools, emitStatus }) => {
          const wasRunning = isRunning;
          isRunning = false;
          if (clearTools) {
            activeTools.clear();
            toolMessageByCallId.clear();
          }
          if (emitStatus && wasRunning) emit({ sessionId, type: "status", isRunning: false });
        }
      });
      stdoutBuffer = "";
      stderrBuffer = "";
      discardingOversizedLine = false;
      discardedOversizedBytes = 0;
      activeModeSyncResult = null;
      childExited = false;
      finalizeActiveExit = null;
      review.flush();
      reviewToolIds.clear();
      activeTools.clear();
      toolMessageByCallId.clear();
      stagedStructuredApprovals.length = 0;
      sessionApprovalRules.length = 0;
      pendingApprovalRuleSyncCommands.length = 0;

      const resolvedCwd = path.resolve(String(startOpts.cwd || process.cwd()));
      const args = buildPiRpcSpawnArgs({ cliPath, sessionId, startOpts });
      const childEnv = buildPiRpcChildEnv(startOpts, permissionMode);
      const tc = startOpts.traceContext && typeof startOpts.traceContext === "object" ? startOpts.traceContext : null;
      if (tc?.traceId && !String(childEnv.EQUAXIS_TRACE_ID ?? "").trim()) {
        childEnv.EQUAXIS_TRACE_ID = String(tc.traceId).trim();
      }
      if ((tc?.parentSpanId || tc?.spanId) && !String(childEnv.EQUAXIS_PARENT_SPAN_ID ?? "").trim()) {
        childEnv.EQUAXIS_PARENT_SPAN_ID = String(tc.parentSpanId ?? tc.spanId).trim();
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
      let stdoutEnded = !spawned.stdout;
      let stderrEnded = !spawned.stderr;
      let exitInfo = null;
      let exitFinalized = false;
      let exitDrainTimer = null;
      const finalizeExit = (code, signal) => {
        if (exitFinalized || child !== spawned) return;
        exitFinalized = true;
        if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
        if (!discardingOversizedLine && stdoutBuffer.trim()) handleStdoutChunk("\n");
        stallWatchdog?.endTurn();
        const stderrNote = sanitizeDiagnosticSummary(stderrBuffer, { maxLength: 240, activeToken });
        earlyExitError = new Error(
          `Pi RPC process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrNote ? `: ${stderrNote}` : ""}`
        );
        rejectAllRequests(earlyExitError);
        clearPendingApprovals();
        activeTools.clear();
        toolMessageByCallId.clear();
        child = null;
        if (isRunning) {
          emit({ sessionId, type: "error", message: stderrNote ? `Pi RPC process interrupted: ${stderrNote}` : "Pi RPC process interrupted" });
          isRunning = false;
          emit({ sessionId, type: "status", isRunning: false });
        }
        emitExit({ code: typeof code === "number" ? code : null, signal: signal ?? null });
      };
      finalizeActiveExit = () => {
        if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
        exitFinalized = true;
      };
      spawned.stdout?.once?.("end", () => {
        stdoutEnded = true;
        if (exitInfo && stderrEnded) finalizeExit(exitInfo.code, exitInfo.signal);
      });
      spawned.stderr?.once?.("end", () => {
        stderrEnded = true;
        if (exitInfo && stdoutEnded) finalizeExit(exitInfo.code, exitInfo.signal);
      });
      spawned.once("close", (code, signal) => {
        if (child !== spawned) return;
        childExited = true;
        finalizeExit(exitInfo ? exitInfo.code : code, exitInfo ? exitInfo.signal : signal);
      });
      spawned.once("error", (err) => {
        if (child !== spawned || exitFinalized) return;
        childExited = true;
        exitFinalized = true;
        if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
        stallWatchdog?.endTurn();
        earlyExitError = new Error(`Failed to spawn Pi RPC process: ${err.message}`);
        rejectAllRequests(earlyExitError);
        clearPendingApprovals();
        child = null;
        if (isRunning) {
          emit({ sessionId, type: "error", message: "Pi RPC process interrupted" });
          isRunning = false;
          emit({ sessionId, type: "status", isRunning: false });
        }
        emitExit({ code: 1, signal: null });
      });

      spawned.once("exit", (code, signal) => {
        if (child !== spawned || exitFinalized) return;
        childExited = true;
        exitInfo = { code, signal };
        stallWatchdog?.endTurn();
        if ((stdoutEnded && stderrEnded) || effectiveExitDrainMs === 0) {
          finalizeExit(code, signal);
        } else {
          exitDrainTimer = setTimeout(() => finalizeExit(code, signal), effectiveExitDrainMs);
          exitDrainTimer.unref?.();
        }
      });

      let readyState = null;
      try {
        readyState = await waitForPiRpcReady({
          sendRpc,
          getEarlyExitError: () => earlyExitError,
          getStderr: () => stderrBuffer,
          timeoutMs: readyTimeoutMs || DEFAULT_PI_RPC_READY_TIMEOUT_MS,
          activeToken
        });
      } catch (err) {
        await api.stop().catch(() => null);
        throw err;
      }

      if (typeof readyState?.sessionFile === "string" && readyState.sessionFile.trim()) {
        sessionFile = readyState.sessionFile.trim();
      }

      await syncInitialModelAndThinking({
        startOpts,
        readyState,
        setModel: api.setModel,
        setThinkingLevel: api.setThinkingLevel,
        onMatchedModel: (label) => {
          currentModelLabel = label;
        },
        onMatchedThinking: (level) => {
          thinkingLevel = level;
        },
        emit,
        sessionId,
        activeToken
      });
      if (!startOpts.thinkingLevel && typeof readyState?.thinkingLevel === "string" && readyState.thinkingLevel.trim()) {
        thinkingLevel = readyState.thinkingLevel.trim();
      }
    },
    async stop() {
      stopping = true;
      childExited = true;
      finalizeActiveExit?.();
      finalizeActiveExit = null;
      discardingOversizedLine = false;
      discardedOversizedBytes = 0;
      activeModeSyncResult = null;
      isCompacting = false;
      isAutoRetrying = false;
      awaitingNextTurnStart = false;
      lastPromptResponseSettledCounter = null;
      stallWatchdog?.endTurn();
      const target = child;
      const targetPid = target?.pid;
      child = null;

      rejectAllRequests(new Error("Managed session stopped"));
      clearPendingApprovals();
      activeTools.clear();
      toolMessageByCallId.clear();
      sessionApprovalRules.length = 0;
      pendingApprovalRuleSyncCommands.length = 0;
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
      const isMidRunStreamingPrompt =
        isRunning &&
        (params?.streamingBehavior === "steer" || params?.streamingBehavior === "followUp" || !params?.streamingBehavior);
      if (!params?.__stallRetry) {
        if (!isMidRunStreamingPrompt) {
          stallRetryCount = 0;
          turnHadTools = false;
        }
        if (!isMidRunStreamingPrompt || params?.streamingBehavior !== "followUp") {
          lastPromptParams = params && typeof params === "object" ? { ...params } : { message: msgText };
        }
      }
      abortRequested = false;
      if (!permissionModeSynced && permissionMode && !isRunning && !msgText.trimStart().startsWith("/")) {
        await api.setMode(permissionMode).catch((err) => {
          console.warn("[hub-daemon] deferred setMode sync warning:", err instanceof Error ? err.message : String(err));
        });
      }
      if (pendingApprovalRuleSyncCommands.length > 0 && !isRunning && !msgText.trimStart().startsWith("/")) {
        await flushPendingApprovalRuleSyncs({
          pendingCommands: pendingApprovalRuleSyncCommands,
          sendRpc,
          isAlive: api.isAlive(),
          isRunning: false,
          activeToken
        });
      }
      lastPromptResponseSettledCounter = null;
      let startSeqBefore = agentStartCounter;
      let endSeqBefore = agentEndCounter;
      let settledSeqBefore = settledCounter;
      let { resp, streamingBehavior } = await sendPromptRpcWithAutoSteer(sendRpc, params, isRunning);
      if (!resp.success) throw new Error(resp.error || "Pi RPC prompt failed");
      let disposition = resp.data?.disposition ?? "started";
      if (disposition !== "handled" && (disposition === "started" || Boolean(streamingBehavior))) {
        let alreadySettled = settledCounter > settledSeqBefore;
        if (disposition === "queued" && alreadySettled && !isRunning && api.isAlive()) {
          const stResp = await sendRpc({ type: "get_state" }, 2000).catch(() => null);
          const st = stResp?.success ? stResp.data : null;
          if (st && !st.isStreaming && Number(st.pendingMessageCount ?? 0) > 0) {
            await sendRpc({ type: "clear_queue" }, 1000).catch(() => null);
            lastPromptResponseSettledCounter = null;
            startSeqBefore = agentStartCounter;
            endSeqBefore = agentEndCounter;
            settledSeqBefore = settledCounter;
            const retryRes = await sendPromptRpcWithAutoSteer(
              sendRpc,
              { ...params, streamingBehavior: undefined },
              false
            );
            if (!retryRes.resp.success) {
              throw new Error(retryRes.resp.error || "Pi RPC prompt failed");
            }
            resp = retryRes.resp;
            streamingBehavior = retryRes.streamingBehavior;
            disposition = resp.data?.disposition ?? "started";
            alreadySettled = settledCounter > settledSeqBefore;
          }
        }

        if (disposition !== "handled" && (disposition === "started" || Boolean(streamingBehavior))) {
          const alreadyStarted = agentStartCounter > startSeqBefore;
          const alreadyEnded = agentEndCounter > endSeqBefore;
          const settledAtResponse = lastPromptResponseSettledCounter;
          const settledBeforeOrAtResponse =
            (settledAtResponse ?? settledCounter) > settledSeqBefore;
          const settledAfterResponse =
            settledAtResponse !== null && settledCounter > settledAtResponse;
          const priorTurnEndedUnsettled = agentEndCounter > settledSeqBefore;
          const spuriousPriorSettle =
            disposition === "started" &&
            (Boolean(streamingBehavior) || priorTurnEndedUnsettled) &&
            !alreadyStarted &&
            settledBeforeOrAtResponse &&
            !settledAfterResponse;
          if (
            (alreadySettled || (alreadyEnded && (alreadyStarted || !streamingBehavior))) &&
            !spuriousPriorSettle
          ) {
            stallWatchdog?.endTurn();
            if (alreadySettled && !alreadyEnded && !streamingBehavior && !alreadyStarted) {
              emit({ sessionId, type: "status", isRunning: true });
              if (!isRunning) {
                emit({ sessionId, type: "status", isRunning: false });
              }
            }
          } else {
            if (
              disposition === "started" &&
              !alreadyStarted &&
              priorTurnEndedUnsettled &&
              !alreadySettled
            ) {
              awaitingNextTurnStart = true;
            }
            if (!isRunning) {
              isRunning = true;
              stallWatchdog?.startTurn();
              syncWatchdogHold();
              emit({ sessionId, type: "status", isRunning: true });
            }
          }
        }
      }
      return { disposition };
    },
    async abort() {
      abortRequested = true;
      isCompacting = false;
      isAutoRetrying = false;
      stallWatchdog?.endTurn();
      clearPendingApprovals();
      let killedOnTimeout = false;
      const wasAlive = api.isAlive();
      if (wasAlive) {
        // Keep the timer ref'd while abort awaits responses so mocked/idle subprocesses
        // cannot exit Node's event loop before the pending Promise settles.
        await sendRpc({ type: "clear_queue" }, 500, { refTimer: true }).catch(() => null);
        const resp = await sendRpc({ type: "abort" }, effectiveAbortTimeoutMs, { refTimer: true }).catch(() => null);
        if (resp && resp.success === false) {
          abortRequested = false;
          isRunning = false;
          activeTools.clear();
          toolMessageByCallId.clear();
          emit({ sessionId, type: "status", isRunning: false });
          throw new Error(resp.error || "Pi RPC abort failed");
        }
        if (resp === null && api.isAlive()) {
          killedOnTimeout = true;
          await api.stop().catch(() => false);
        }
      }
      if (!wasAlive || killedOnTimeout) {
        abortRequested = false;
      }
      isRunning = false;
      activeTools.clear();
      toolMessageByCallId.clear();
      emit({ sessionId, type: "status", isRunning: false });
      if (killedOnTimeout) {
        emitExit({ code: null, signal: "SIGKILL" });
      }
    },
    async setMode(mode) {
      if (permissionMode === mode && permissionModeSynced && api.isAlive()) return true;
      if (!api.isAlive() || isRunning) return false;
      activeModeSyncResult = null;
      try {
        const synced = await syncPermissionModeViaRpc(sendRpc, mode);
        const rejected = activeModeSyncResult && activeModeSyncResult.ok === false;
        if (synced && !rejected) {
          permissionMode = mode;
          permissionModeSynced = true;
          return true;
        }
        return false;
      } catch (err) {
        console.warn("[hub-daemon] setMode RPC sync failed:", err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        activeModeSyncResult = null;
      }
    },
    async setModel(provider, modelId) {
      const resp = await sendRpc({ type: "set_model", provider, modelId });
      if (!resp.success) throw new Error(resp.error || "set_model failed");
      currentModelLabel = `${provider}/${modelId}`;
      return resp.data;
    },
    async setThinkingLevel(level) {
      pendingThinkingEvent = null;
      const resp = await sendRpc({ type: "set_thinking_level", level });
      if (!resp.success) throw new Error(resp.error || "set_thinking_level failed");
      if (api.isAlive()) {
        const st = await sendRpc({ type: "get_state" }, 2000).catch(() => null);
        if (st?.success && typeof st.data?.thinkingLevel === "string" && st.data.thinkingLevel.trim()) {
          thinkingLevel = st.data.thinkingLevel.trim();
          return thinkingLevel;
        }
      }
      thinkingLevel = pendingThinkingEvent || level;
      return thinkingLevel;
    },
    async compact(customInstructions) {
      const resp = await sendRpc(
        {
          type: "compact",
          ...(typeof customInstructions === "string" && customInstructions.trim()
            ? { customInstructions: customInstructions.trim() }
            : {})
        },
        180_000
      );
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
    getSessionFile() {
      return sessionFile;
    },
    resolveApprovalDialog(approvalId, decision, responseValue) {
      let targetDialog = pendingApprovalDialogs.get(approvalId);
      if (!targetDialog) {
        for (const candidate of pendingApprovalDialogs.values()) {
          if (candidate.id === approvalId) {
            targetDialog = candidate;
            break;
          }
        }
      }
      if (
        targetDialog &&
        decision === "approve_session" &&
        targetDialog.isApproval !== false &&
        !targetDialog.isEscalation &&
        targetDialog.risk !== "blocked"
      ) {
        const sig =
          targetDialog.signature ||
          deriveFallbackSessionSignature(targetDialog.toolName, targetDialog.summary);
        recordSessionApprovalRule(sessionApprovalRules, targetDialog.toolName, sig, sessionId);
      }
      return resolveApprovalDialogEntry({
        pendingApprovalDialogs,
        approvalId,
        decision,
        responseValue,
        sendExtensionUiResponse,
        emit,
        sessionId,
        syncHold: syncWatchdogHold
      });
    },
    getPendingApprovals() {
      return listPendingApprovalsSnapshot(pendingApprovalDialogs);
    },
    listSessionApprovalRules() {
      return sessionApprovalRules.map((rule) => ({ ...rule }));
    },
    async revokeSessionApprovalRule(idOrSignature) {
      return await revokeSessionApprovalRulesWithSync({
        rules: sessionApprovalRules,
        idOrSignature,
        sendRpc,
        isAlive: api.isAlive(),
        isRunning,
        pendingCommands: pendingApprovalRuleSyncCommands,
        activeToken
      });
    }
  };

  return api;
}
