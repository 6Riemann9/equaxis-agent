import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  parseStructuredApprovalStatus
} from "#protocol/approval-events";
import { migrateLegacyPiAgentDirIfNeeded, resolveEquaxisAgentDir } from "#protocol/equaxis-paths";
import { decodeWorkspaceEvent } from "#protocol/workspace-events";
import { REPO_ROOT, createHubError, sanitizeDiagnosticSummary } from "./security-utils.mjs";

export function tryParseRpcJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function destroyStreamSafe(stream) {
  try {
    stream?.destroy?.();
    return true;
  } catch {
    return false;
  }
}

export function formatTraceSyncKey(traceContext) {
  const traceId = typeof traceContext?.traceId === "string" ? traceContext.traceId.trim().toLowerCase() : "";
  if (!traceId) return "";
  const parentSpanId =
    typeof (traceContext?.parentSpanId ?? traceContext?.spanId) === "string"
      ? String(traceContext.parentSpanId ?? traceContext.spanId).trim().toLowerCase()
      : "";
  return parentSpanId ? `${traceId}:${parentSpanId}` : traceId;
}

/**
 * 仅把严格形态的 `/command` 视作斜杠命令，避免 `/tmp/foo.txt`、`/etc/hosts` 等路径文本被误判跳过同步。
 */
export function isLeadingSlashCommand(text) {
  const trimmed = String(text ?? "").trimStart();
  if (!trimmed.startsWith("/")) return false;
  const firstToken = trimmed.slice(1).split(/\s/, 1)[0] ?? "";
  return Boolean(firstToken) && !firstToken.includes("/");
}

/**
 * 通过 Pi RPC 的 `get_commands` + `/equaxis-trace context <traceId> [parentSpanId]`
 * 将本轮追踪上下文热同步到常驻或预热的子进程中（仅支持扩展级命令且处置为 handled 时确认成功）。
 */
export async function syncTraceContextViaRpc({
  sendRpc,
  traceContext,
  supportsTraceCommand = null,
  syncedTraceKey = ""
}) {
  const traceId = typeof traceContext?.traceId === "string" ? traceContext.traceId.trim().toLowerCase() : "";
  const parentSpanId =
    typeof (traceContext?.parentSpanId ?? traceContext?.spanId) === "string"
      ? String(traceContext.parentSpanId ?? traceContext.spanId).trim().toLowerCase()
      : "";
  const nextKey = formatTraceSyncKey({ traceId, parentSpanId });
  if (!nextKey || nextKey === syncedTraceKey) {
    return { synced: nextKey === syncedTraceKey && Boolean(nextKey), supportsTraceCommand, traceKey: syncedTraceKey };
  }

  let supported = supportsTraceCommand;
  if (supported === null) {
    const cmdsResp = await sendRpc({ type: "get_commands" }, 3000).catch(() => null);
    if (!cmdsResp?.success) {
      // 超时或探测失败不固化否定缓存，允许下次请求恢复重新探测
      return { synced: false, supportsTraceCommand: null, traceKey: syncedTraceKey };
    }
    const rawCommands = Array.isArray(cmdsResp?.data?.commands)
      ? cmdsResp.data.commands
      : Array.isArray(cmdsResp?.data)
        ? cmdsResp.data
        : [];
    supported = rawCommands.some((c) => {
      const name = String(c?.name ?? "").replace(/^\//, "");
      if (name !== "equaxis-trace") return false;
      if (c?.source !== undefined && String(c.source) !== "extension") return false;
      return true;
    });
  }
  if (!supported) {
    return { synced: false, supportsTraceCommand: false, traceKey: syncedTraceKey };
  }

  const cmd = parentSpanId
    ? `/equaxis-trace context ${traceId} ${parentSpanId}`
    : `/equaxis-trace context ${traceId}`;
  const resp = await sendRpc({ type: "prompt", message: cmd }, 5000).catch(() => null);
  const disposition = resp?.data?.disposition;
  const ok = Boolean(resp?.success) && (disposition === undefined || disposition === "handled");
  return {
    synced: ok,
    supportsTraceCommand: true,
    traceKey: ok ? nextKey : syncedTraceKey
  };
}

/**
 * 协调单个 Pi RPC 会话在空闲/运行中/排队消费时的 FIFO Trace 上下文同步状态机。
 */
export function createRpcTraceCoordinator({ getIsAlive, sendRpc, maxQueueSize = 64 }) {
  let supportsTraceCommand = null;
  let syncedTraceKey = "";
  const pendingTraceQueue = [];
  let unconsumedInitialUserMsgs = 0;

  const syncImmediate = async (traceContext) => {
    if (!getIsAlive() || !traceContext?.traceId) return false;
    const res = await syncTraceContextViaRpc({
      sendRpc,
      traceContext,
      supportsTraceCommand,
      syncedTraceKey
    });
    supportsTraceCommand = res.supportsTraceCommand;
    syncedTraceKey = res.traceKey;
    return res.synced;
  };

  const dropToken = (token) => {
    if (!token) return;
    const idx = pendingTraceQueue.indexOf(token);
    if (idx !== -1) pendingTraceQueue.splice(idx, 1);
  };

  const enqueueTrace = (traceContext) => {
    const token = { traceContext: traceContext?.traceId ? traceContext : null };
    if (pendingTraceQueue.length >= maxQueueSize) pendingTraceQueue.shift();
    pendingTraceQueue.push(token);
    return token;
  };

  return {
    resetOnStart(initialTraceContext) {
      syncedTraceKey = formatTraceSyncKey(initialTraceContext);
      supportsTraceCommand = null;
      pendingTraceQueue.length = 0;
      unconsumedInitialUserMsgs = 0;
    },
    resetAll() {
      supportsTraceCommand = null;
      syncedTraceKey = "";
      pendingTraceQueue.length = 0;
      unconsumedInitialUserMsgs = 0;
    },
    clearQueue() {
      pendingTraceQueue.length = 0;
      unconsumedInitialUserMsgs = 0;
    },
    onUserMessageStart() {
      if (unconsumedInitialUserMsgs > 0) {
        unconsumedInitialUserMsgs -= 1;
        return;
      }
      if (pendingTraceQueue.length > 0) {
        const queued = pendingTraceQueue.shift();
        if (queued?.traceContext) {
          void syncImmediate(queued.traceContext).catch(() => false);
        }
      }
    },
    async preparePrompt({ isRunning, isSlashCmd, explicitTrace }) {
      const state = { queuedToken: null, countedInitialUser: false, explicitTrace };
      if (!isRunning && !isSlashCmd) {
        pendingTraceQueue.length = 0;
        if (explicitTrace) await syncImmediate(explicitTrace);
        unconsumedInitialUserMsgs += 1;
        state.countedInitialUser = true;
      } else if (!isSlashCmd && isRunning) {
        state.queuedToken = enqueueTrace(explicitTrace);
      }
      return state;
    },
    rollbackPromptStart(prep) {
      dropToken(prep.queuedToken);
      if (prep.countedInitialUser && unconsumedInitialUserMsgs > 0) {
        unconsumedInitialUserMsgs -= 1;
      }
    },
    completePromptDisposition(prep, disposition) {
      if (disposition === "handled") {
        this.rollbackPromptStart(prep);
      } else if (disposition === "started" && prep.queuedToken) {
        dropToken(prep.queuedToken);
        if (prep.explicitTrace) {
          void syncImmediate(prep.explicitTrace).catch(() => false);
        }
      }
    },
    async prepareStaleQueueRetry(prep) {
      dropToken(prep.queuedToken);
      pendingTraceQueue.length = 0;
      if (prep.explicitTrace) await syncImmediate(prep.explicitTrace);
      unconsumedInitialUserMsgs += 1;
    },
    rollbackRetryStart() {
      if (unconsumedInitialUserMsgs > 0) unconsumedInitialUserMsgs -= 1;
    },
    async setTraceContext(traceContext, isRunning) {
      if (!traceContext?.traceId || !getIsAlive()) return false;
      if (isRunning) {
        enqueueTrace(traceContext);
        return false;
      }
      return await syncImmediate(traceContext);
    }
  };
}

/**
 * 处理 Pi RPC `setStatus("equaxis.event", ...)` 推送的结构化审批与工作区状态事件。
 */
export function applyEquaxisStatusEvent({
  statusKey,
  statusText,
  stagedStructuredApprovals,
  pendingApprovalDialogs,
  sessionApprovalRules,
  sessionId,
  syncWatchdogHold,
  emit
}) {
  const parsed = parseEquaxisStatusPayload(statusKey, statusText);
  if (parsed.kind === "clear_approvals") {
    stagedStructuredApprovals.length = 0;
  } else if (parsed.kind === "approval_resolved") {
    const resolved = parsed.resolved;
    for (let i = stagedStructuredApprovals.length - 1; i >= 0; i -= 1) {
      if (stagedStructuredApprovals[i].approvalId === resolved.approvalId) {
        stagedStructuredApprovals.splice(i, 1);
      }
    }
    const dialog = pendingApprovalDialogs.has(resolved.approvalId)
      ? pendingApprovalDialogs.get(resolved.approvalId)
      : null;
    if (dialog) {
      if (dialog.timer) clearTimeout(dialog.timer);
      pendingApprovalDialogs.delete(resolved.approvalId);
      syncWatchdogHold();
      if (resolved.outcome === "approved" && resolved.rememberForSession && dialog.signature) {
        recordSessionApprovalRule(sessionApprovalRules, dialog.toolName, dialog.signature, sessionId);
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
        id: dialog.approvalId ?? resolved.approvalId,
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
}

export function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string") return args.path;
  if (typeof args.command === "string") return args.command.slice(0, 120);
  if (typeof args.query === "string") return args.query.slice(0, 100);
  if (typeof args.url === "string") return args.url.slice(0, 120);
  try {
    return JSON.stringify(args).slice(0, 140);
  } catch {
    return "";
  }
}

export function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : ""
    )
    .filter(Boolean)
    .join("\n");
}

export function formatToolOutput(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) {
    const txt = extractTextFromContent(result.content);
    if (txt) return txt;
    return typeof result.output === "string" ? result.output : "";
  }
  if (typeof result.output === "string") return result.output;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function parseApprovalMetaFallback(titleRaw, messageRaw, fallbackId) {
  const combined = `${titleRaw}\n${messageRaw}`;
  const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(titleRaw) ?? /\[approval:([^\]]+)\]/.exec(messageRaw);
  const approvalId = tagMatch?.[1]?.trim() || fallbackId;
  const cleanedTitle = titleRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const cleanedMessage = messageRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const riskMatch = /\b(High|Medium|Low)-risk\b/i.exec(cleanedTitle);
  const risk = riskMatch ? riskMatch[1].toLowerCase() : "high";
  const toolMatch = /(?:High|Medium|Low)-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
  const toolName = isEscalation
    ? "sandbox_escalation"
    : toolMatch?.[1] ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool");
  const summary = cleanedMessage || cleanedTitle || "Requires explicit confirmation";
  return { approvalId, isEscalation, toolName, summary, risk };
}

export function parseStructuredStatusApproval(statusText) {
  if (typeof statusText !== "string" || !statusText.trim()) return null;
  const trimmed = statusText.trim();
  const canonical = parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, trimmed);
  if (canonical) {
    if (canonical.kind === "approval.resolved") return null;
    return {
      approvalId: canonical.approvalId,
      ...(canonical.toolCallId ? { toolCallId: canonical.toolCallId } : {}),
      isEscalation: canonical.isEscalation,
      toolName: canonical.toolName,
      summary: canonical.summary,
      risk: canonical.risk,
      ...(canonical.sessionSignature ? { sessionSignature: canonical.sessionSignature } : {}),
      ...(canonical.ruleId ? { ruleId: canonical.ruleId } : {}),
      ...(canonical.allowHint ? { allowHint: canonical.allowHint } : {}),
      ...(canonical.rememberForSession !== undefined
        ? { rememberForSession: canonical.rememberForSession }
        : {})
    };
  }
  const jsonPart = trimmed.startsWith("equaxis.event:v1:")
    ? trimmed.slice("equaxis.event:v1:".length).trim()
    : trimmed.startsWith("equaxis.event:")
      ? trimmed.slice("equaxis.event:".length).trim()
      : trimmed;
  if (!jsonPart.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(jsonPart);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.kind !== "approval.request" && parsed.kind !== "sandbox.escalation") return null;
    const rawRisk = typeof parsed.risk === "string" ? parsed.risk.trim().toLowerCase() : "";
    return {
      approvalId:
        typeof parsed.approvalId === "string" && parsed.approvalId ? parsed.approvalId : undefined,
      ...(typeof parsed.toolCallId === "string" && parsed.toolCallId
        ? { toolCallId: parsed.toolCallId }
        : {}),
      isEscalation: parsed.kind === "sandbox.escalation" || parsed.isEscalation === true,
      toolName: typeof parsed.toolName === "string" && parsed.toolName ? parsed.toolName : undefined,
      summary: typeof parsed.summary === "string" && parsed.summary ? parsed.summary : undefined,
      risk:
        rawRisk === "high" || rawRisk === "medium" || rawRisk === "low" || rawRisk === "blocked"
          ? rawRisk
          : undefined,
      ...(typeof parsed.sessionSignature === "string" && parsed.sessionSignature
        ? { sessionSignature: parsed.sessionSignature }
        : {}),
      ...(typeof parsed.ruleId === "string" && parsed.ruleId ? { ruleId: parsed.ruleId } : {}),
      ...(typeof parsed.allowHint === "string" && parsed.allowHint
        ? { allowHint: parsed.allowHint }
        : {}),
      ...(typeof parsed.rememberForSession === "boolean"
        ? { rememberForSession: parsed.rememberForSession }
        : {})
    };
  } catch {
    return null;
  }
}

/**
 * 判断 `select` 对话框选项是否明显属于审批/沙箱决策动作（而非 `ask_user` 普通业务选项）。
 */
export function hasApprovalSelectOptions(options) {
  if (!Array.isArray(options) || options.length === 0) return false;
  return options.some((opt) => {
    const text = String(opt ?? "").trim();
    if (!text) return false;
    return (
      /^(?:approve|allow|deny|reject|block|once|retry|cancel|允许|拒绝|取消)\b/i.test(text) ||
      /(?:approve\s+for\s+this\s+session|allow\s+for\s+(?:this\s+)?session|deny\s+and\s+rephrase|this\s+call|允许本会话)/i.test(
        text
      )
    );
  });
}

/**
 * 判断扩展 UI 对话框请求是否明确为非审批 `ask_user` / 问题交互，禁止消费暂存的结构化审批事件。
 */
export function isAskUserDialogRequest(raw, method, hasRunningAskUser = false) {
  if (raw?.isApproval === false) return true;
  const interactionKind =
    typeof raw?.interactionKind === "string" ? raw.interactionKind.trim().toLowerCase() : "";
  const toolName = typeof raw?.toolName === "string" ? raw.toolName.trim().toLowerCase() : "";
  const rawKind = typeof raw?.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  if (
    interactionKind === "ask_user" ||
    toolName === "ask_user" ||
    rawKind === "ask_user" ||
    rawKind === "question"
  ) {
    return true;
  }
  const explicitApproval = isApprovalDialogRequest(raw, null);
  if (explicitApproval) return false;
  if (hasRunningAskUser) return true;
  if (method === "select") {
    return !hasApprovalSelectOptions(raw?.options);
  }
  return method === "input" || method === "editor";
}

/**
 * 判断扩展 UI 对话框请求是否属于权限审批/沙箱提权弹窗；否则按 `ask_user` 主动提问处理。
 */
export function isApprovalDialogRequest(raw, approvalEvent = null) {
  if (raw?.isApproval === false) return false;
  const interactionKind =
    typeof raw?.interactionKind === "string" ? raw.interactionKind.trim().toLowerCase() : "";
  const toolName = typeof raw?.toolName === "string" ? raw.toolName.trim().toLowerCase() : "";
  const rawKind = typeof raw?.kind === "string" ? raw.kind.trim() : "";
  if (
    interactionKind === "ask_user" ||
    toolName === "ask_user" ||
    rawKind === "ask_user" ||
    rawKind === "question"
  ) {
    return false;
  }
  if (approvalEvent) return true;
  if (raw?.isApproval === true) return true;
  if (rawKind === "approval.request" || rawKind === "sandbox.escalation") return true;
  if (typeof raw?.approvalId === "string" && raw.approvalId.trim().length > 0) return true;
  const combined = `${String(raw?.title ?? "")}\n${String(raw?.message ?? "")}`;
  return (
    /\[approval:[^\]]+\]/i.test(combined) ||
    /\[sandbox-escalation\]/i.test(combined) ||
    /\b(?:low|medium|high)-risk\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bblocked\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bsandbox escalation\b/i.test(combined)
  );
}

export function pickSelectOptionForDecision(options, decision) {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    if (decision === "approve_session") return { value: "Approve for this session" };
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
  }
  if (decision === "approve_session") {
    const sessionOpt =
      list.find((o) => /(session|always|本会话|记住)/i.test(o.trim())) ??
      list.find((o) => /^(approve|allow|yes|retry|once)/i.test(o.trim())) ??
      list[0];
    return { value: sessionOpt };
  }
  if (decision === "approve") {
    const chosen = list.find((o) => /^(approve|allow|yes|retry|once)/i.test(o.trim())) ?? list[0];
    return { value: chosen };
  }
  const denyOpt =
    list.find((o) => /^(deny|reject|block|cancel|no)/i.test(o.trim())) ??
    list.find((o) => !/^(approve|allow|yes|retry|once)/i.test(o.trim()));
  return denyOpt ? { value: denyOpt } : { cancelled: true };
}

/**
 * 通过底层 Pi RPC 的 `get_commands` + `prompt("/mode <mode>")` 同步运行时权限模式。
 */
export async function syncPermissionModeViaRpc(sendRpc, mode) {
  const cmdsResp = await sendRpc({ type: "get_commands" }, 3000).catch((err) => {
    console.warn("[hub-daemon] get_commands failed during setMode:", err instanceof Error ? err.message : String(err));
    return null;
  });
  const rawCommands = Array.isArray(cmdsResp?.data?.commands)
    ? cmdsResp.data.commands
    : Array.isArray(cmdsResp?.data)
      ? cmdsResp.data
      : [];
  const hasModeCmd = rawCommands.some((c) => String(c?.name ?? "").replace(/^\//, "") === "mode");
  if (!hasModeCmd) return false;
  const resp = await sendRpc({ type: "prompt", message: `/mode ${mode}` }, 5000);
  return Boolean(resp?.success);
}

/**
 * 若调用方未在 `--` 之前显式指定 `--tools`/`-t`/`--no-tools` 等标志，
 * 默认补齐 `--tools +grep,+find,+ls` 以激活 Pi 原生代码检索铁三角。
 */
export function ensureDefaultSearchToolsFlag(args) {
  let hasToolsFlag = false;
  for (const flag of args) {
    if (flag === "--") break;
    if (
      flag === "--tools" ||
      flag.startsWith("--tools=") ||
      flag === "-t" ||
      flag === "--no-tools" ||
      flag === "-nt" ||
      flag === "--no-builtin-tools" ||
      flag === "-nbt"
    ) {
      hasToolsFlag = true;
      break;
    }
  }
  if (hasToolsFlag) return args;
  const dashIdx = args.indexOf("--");
  if (dashIdx !== -1) {
    args.splice(dashIdx, 0, "--tools", "+grep,+find,+ls");
  } else {
    args.push("--tools", "+grep,+find,+ls");
  }
  return args;
}

/**
 * 解析 `extension_ui_request(method="setStatus")` 中的 `equaxis.event`：
 * 区分审批元数据与工作区 todo/swarm/checkpoint 结构化事件。
 */
export function parseEquaxisStatusPayload(statusKey, statusText) {
  if (statusKey !== "equaxis.event") return { kind: "ignored" };
  if (
    statusText === undefined ||
    statusText === null ||
    (typeof statusText === "string" && !statusText.trim())
  ) {
    return { kind: "clear_approvals" };
  }
  const canonical = parseStructuredApprovalStatus(statusKey, statusText);
  if (canonical?.kind === "approval.resolved") {
    return { kind: "approval_resolved", resolved: canonical };
  }
  const structured = parseStructuredStatusApproval(statusText);
  if (structured) return { kind: "approval", structured };
  const wsEvent = decodeWorkspaceEvent(statusKey, statusText);
  if (wsEvent?.kind === "notification.dispatch" && wsEvent.title && wsEvent.body) {
    return {
      kind: "notification_dispatch",
      title: wsEvent.title,
      body: wsEvent.body
    };
  }
  if (wsEvent?.kind === "todo.snapshot" && wsEvent.graph) {
    return { kind: "todo_updated", graph: wsEvent.graph };
  }
  if (wsEvent?.kind === "swarm.update") {
    return {
      kind: "swarm_updated",
      overview: {
        swarmId: wsEvent.swarmId,
        ...(wsEvent.title ? { title: wsEvent.title } : {}),
        ...(wsEvent.status ? { status: wsEvent.status } : {}),
        workers: Array.isArray(wsEvent.workers) ? wsEvent.workers : [],
        headSeq: 0,
        updatedAt: wsEvent.createdAt || new Date().toISOString()
      }
    };
  }
  if (wsEvent?.kind === "swarm.board_message") {
    return {
      kind: "swarm_board_message",
      swarmId: wsEvent.swarmId || "default",
      message: {
        seq: wsEvent.seq,
        ...(wsEvent.swarmId ? { swarmId: wsEvent.swarmId } : {}),
        agent: wsEvent.agent,
        text: wsEvent.text,
        createdAt: wsEvent.createdAt,
        ...(Array.isArray(wsEvent.mentions) ? { mentions: wsEvent.mentions } : {}),
        ...(wsEvent.msgKind ? { msgKind: wsEvent.msgKind } : {})
      }
    };
  }
  return { kind: "ignored" };
}

/** 判断错误信息是否源于 Pi RPC 在运行中拒绝无 streamingBehavior 的并发 prompt */
export function isAlreadyProcessingError(errOrMsg) {
  const msg = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg ?? "");
  return /already processing|specify streamingBehavior/i.test(msg);
}

/**
 * 通过底层 RPC 发送 prompt，并在后台已运行但未显式指定 `streamingBehavior` 时自动回退为 `"steer"` 重试一次。
 */
export async function sendPromptRpcWithAutoSteer(sendRpc, params, isCurrentlyRunning = false) {
  let streamingBehavior = params?.streamingBehavior || (isCurrentlyRunning ? "steer" : undefined);
  const basePayload = {
    type: "prompt",
    message: String(params?.message ?? ""),
    ...(Array.isArray(params?.images) && params.images.length > 0 ? { images: params.images } : {})
  };
  let resp = await sendRpc({
    ...basePayload,
    ...(streamingBehavior ? { streamingBehavior } : {})
  });
  if (!resp.success && !streamingBehavior && isAlreadyProcessingError(resp.error)) {
    streamingBehavior = "steer";
    resp = await sendRpc({ ...basePayload, streamingBehavior });
  }
  return { resp, streamingBehavior };
}

/**
 * 解析超时配置（支持 `0` 显式关闭，优先使用调用参数，其次回退环境变量与默认值）。
 */
export function resolveTimeoutSetting(explicitValue, envVarName, fallbackMs) {
  const candidate =
    explicitValue !== undefined && explicitValue !== null && explicitValue !== ""
      ? explicitValue
      : envVarName
        ? process.env[envVarName]
        : undefined;
  if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return fallbackMs;
}

/**
 * 组装 Pi RPC 子进程环境变量：强制注入 `ELECTRON_RUN_AS_NODE=1`，避免 Windows Electron GUI 模式 EOF 立即 code=0 退出。
 */
export function buildPiRpcChildEnv(startOpts = {}, permissionMode = "default") {
  const executionEnv = startOpts.executionEnv ?? "local";
  const childEnv = {
    ...process.env
  };
  if (Array.isArray(startOpts.unsetEnv)) {
    const unsetUpper = new Set(
      startOpts.unsetEnv
        .map((k) => (typeof k === "string" ? k.trim().toUpperCase() : ""))
        .filter(Boolean)
    );
    if (unsetUpper.size > 0) {
      for (const existingKey of Object.keys(childEnv)) {
        if (unsetUpper.has(existingKey.toUpperCase())) {
          delete childEnv[existingKey];
        }
      }
    }
  }
  if (executionEnv !== "ssh") {
    for (const existingKey of Object.keys(childEnv)) {
      if (existingKey.toUpperCase() === "EQUAXIS_DESKTOP_SSH_HOST") {
        delete childEnv[existingKey];
      }
    }
  }
  if (startOpts.env && typeof startOpts.env === "object") {
    for (const [k, v] of Object.entries(startOpts.env)) {
      if (typeof v === "string") {
        childEnv[k] = v;
      } else if (v === undefined) {
        for (const existingKey of Object.keys(childEnv)) {
          if (existingKey.toUpperCase() === k.toUpperCase()) {
            delete childEnv[existingKey];
          }
        }
      }
    }
  }
  childEnv.ELECTRON_RUN_AS_NODE = "1";
  childEnv.EQUAXIS_DESKTOP_PERMISSION_MODE = permissionMode;
  childEnv.EQUAXIS_DESKTOP_EXECUTION_ENV = executionEnv;
  if (!String(childEnv.PI_CODING_AGENT_DIR ?? "").trim()) {
    migrateLegacyPiAgentDirIfNeeded({ env: childEnv });
    childEnv.PI_CODING_AGENT_DIR = resolveEquaxisAgentDir(undefined, childEnv);
  }
  if (executionEnv === "ssh" && startOpts.sshHost) {
    childEnv.EQUAXIS_DESKTOP_SSH_HOST = startOpts.sshHost;
  }
  return childEnv;
}

/** Hub Pi RPC 就绪握手默认超时（ms），与桌面端直连 PiRpcTransport 保持一致以覆盖 Windows 扩展加载尾延迟。 */
export const DEFAULT_PI_RPC_READY_TIMEOUT_MS = 45_000;

/**
 * 通过 `get_state` 探测完成 Pi RPC 冷启动真实就绪握手，替代固定 `100ms` 盲等并捕获早期退出/超时诊断信息。
 */
export async function waitForPiRpcReady({
  sendRpc,
  getEarlyExitError,
  getStderr = () => "",
  timeoutMs = DEFAULT_PI_RPC_READY_TIMEOUT_MS,
  activeToken = ""
} = {}) {
  const early = getEarlyExitError?.();
  if (early) throw early;

  let resp;
  try {
    resp = await sendRpc({ type: "get_state" }, timeoutMs);
  } catch (err) {
    const earlyAfter = getEarlyExitError?.();
    if (earlyAfter) throw earlyAfter;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const stderrSummary = sanitizeDiagnosticSummary(getStderr(), { maxLength: 240, activeToken });
    const suffix = stderrSummary ? ` (stderr: ${stderrSummary})` : "";
    const readyErrorMsg = `Pi RPC readiness handshake failed after ${timeoutMs}ms: ${sanitizeDiagnosticSummary(rawMsg, { maxLength: 200, activeToken })}${suffix}`;
    throw createHubError(
      readyErrorMsg,
      /timed?\s*out/i.test(rawMsg) ? "ETIMEOUT" : "ERPCREADY",
      {
        statusCode: /timed?\s*out/i.test(rawMsg) ? 504 : 500,
        publicMessage: readyErrorMsg
      }
    );
  }

  const earlyPost = getEarlyExitError?.();
  if (earlyPost) throw earlyPost;

  if (!resp || resp.success === false) {
    const probeErrMsg = `Agent RPC get_state readiness probe failed: ${sanitizeDiagnosticSummary(resp?.error || "unknown error", { activeToken })}`;
    throw createHubError(probeErrMsg, "ERPCREADY", {
      statusCode: 500,
      publicMessage: probeErrMsg
    });
  }
  return resp.data ?? null;
}

/**
 * 基于就绪握手返回值判断是否可跳过冗余的 `set_model` / `set_thinking_level` RPC，并在失败时脱敏告警。
 */
export async function syncInitialModelAndThinking({
  startOpts = {},
  readyState = null,
  setModel,
  setThinkingLevel,
  onMatchedModel = () => {},
  onMatchedThinking = () => {},
  emit,
  sessionId,
  activeToken = ""
}) {
  if (startOpts.model?.provider && startOpts.model?.modelId) {
    const targetProvider = String(startOpts.model.provider);
    const targetModelId = String(startOpts.model.modelId);
    const matched =
      readyState?.model?.provider === targetProvider &&
      readyState?.model?.id === targetModelId;
    if (matched) {
      onMatchedModel(`${targetProvider}/${targetModelId}`);
    } else {
      try {
        await setModel(targetProvider, targetModelId);
      } catch (err) {
        const rawReason = err instanceof Error ? err.message : String(err);
        const reason = sanitizeDiagnosticSummary(rawReason, { activeToken }) || rawReason;
        console.warn("[hub-daemon] initial setModel skipped:", reason);
        emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: `初始化模型 ${targetProvider}/${targetModelId} 失败: ${reason}`
        });
      }
    }
  }

  if (startOpts.thinkingLevel) {
    const targetThinking = String(startOpts.thinkingLevel);
    if (readyState?.thinkingLevel === targetThinking) {
      onMatchedThinking(targetThinking);
    } else {
      try {
        await setThinkingLevel(targetThinking);
      } catch (err) {
        const rawReason = err instanceof Error ? err.message : String(err);
        const reason = sanitizeDiagnosticSummary(rawReason, { activeToken }) || rawReason;
        console.warn("[hub-daemon] initial setThinkingLevel skipped:", reason);
        emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: `初始化思考等级 ${targetThinking} 失败: ${reason}`
        });
      }
    }
  }
}

export const DEFAULT_TTFT_TIMEOUT_MS = 180_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 240_000;

/**
 * 创建流式 TTFT 首字假死与分块空闲超时看门狗；存在在途工具或等待人工审批时自动挂起计时避免误杀。
 */
export function createStreamStallWatchdog({
  ttftTimeoutMs = DEFAULT_TTFT_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  onTtftStall = () => {},
  onIdleStall = () => {}
} = {}) {
  let active = false;
  let hasProgress = false;
  let holdCount = 0;
  let timer = null;
  let generation = 0;
  let abortEpoch = 0;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = () => {
    clearTimer();
    if (!active || holdCount > 0) return;
    const delayMs = hasProgress ? idleTimeoutMs : ttftTimeoutMs;
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const expectedGen = generation;
    const waitingTtft = !hasProgress;
    timer = setTimeout(() => {
      if (!active || generation !== expectedGen || holdCount > 0) return;
      timer = null;
      active = false;
      if (waitingTtft) {
        void onTtftStall();
      } else {
        void onIdleStall();
      }
    }, delayMs);
    timer.unref?.();
  };

  return {
    startTurn() {
      generation += 1;
      active = true;
      hasProgress = false;
      holdCount = 0;
      schedule();
    },
    beginSubTurn() {
      if (!active) return;
      hasProgress = false;
      schedule();
    },
    noteProgress() {
      if (!active) return;
      hasProgress = true;
      schedule();
    },
    setHoldCount(nextCount) {
      holdCount = Math.max(0, Number(nextCount) || 0);
      if (!active) return;
      if (holdCount > 0) clearTimer();
      else schedule();
    },
    markAborted() {
      abortEpoch += 1;
      generation += 1;
      active = false;
      hasProgress = false;
      holdCount = 0;
      clearTimer();
    },
    endTurn(opts = undefined) {
      if (opts?.aborted === true) {
        abortEpoch += 1;
      }
      generation += 1;
      active = false;
      hasProgress = false;
      holdCount = 0;
      clearTimer();
    },
    getGeneration() {
      return generation;
    },
    getAbortEpoch() {
      return abortEpoch;
    }
  };
}

const ALLOWED_VALUE_SPAWN_FLAGS = new Set(["--provider", "--model", "--thinking", "--tools"]);

/**
 * 校验并规范化外部传入的子进程 `args` 参数列表，严禁注入 `--profile` / `--extension` / `-e` / `--no-extensions` 等提权或旁路参数。
 */
export function validateSafePiRpcSpawnArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return [];
  if (!Array.isArray(rawArgs)) {
    throw createHubError("Invalid spawn args: must be an array", "EINVAL", { statusCode: 400 });
  }
  const safe = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (typeof rawArgs[i] !== "string") {
      throw createHubError("Invalid spawn args: every argument must be a string", "EINVAL", {
        statusCode: 400
      });
    }
    const token = rawArgs[i].trim();
    if (!token || /[\u0000-\u001f\u007f]/.test(token) || token.length > 256) {
      throw createHubError("Invalid spawn args: control characters or oversized argument rejected", "EINVAL", {
        statusCode: 400
      });
    }
    if (token === "--no-banner") {
      safe.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    const flagName = eqIdx !== -1 ? token.slice(0, eqIdx) : token;
    if (!ALLOWED_VALUE_SPAWN_FLAGS.has(flagName)) {
      throw createHubError(`Disallowed spawn argument "${flagName}"`, "EINVAL", { statusCode: 400 });
    }
    let flagVal;
    if (eqIdx !== -1) {
      flagVal = token.slice(eqIdx + 1);
    } else {
      i += 1;
      if (i >= rawArgs.length || typeof rawArgs[i] !== "string") {
        throw createHubError(`Missing value for spawn argument "${flagName}"`, "EINVAL", {
          statusCode: 400
        });
      }
      flagVal = rawArgs[i].trim();
    }
    if (!flagVal || flagVal.length > 256 || /[\u0000-\u001f\u007f]/.test(flagVal)) {
      throw createHubError(`Invalid value for spawn argument "${flagName}"`, "EINVAL", {
        statusCode: 400
      });
    }
    if (flagName === "--tools") {
      // Pi CLI 支持 --tools -bash 增量减法语法，允许单 '-' 工具条目但拒绝双 '-' 标志注入
      if (!/^[+-]?[A-Za-z0-9_]+(?:,[+-]?[A-Za-z0-9_]+)*$/.test(flagVal)) {
        throw createHubError("Invalid value for --tools argument", "EINVAL", { statusCode: 400 });
      }
    } else if (flagVal.startsWith("-")) {
      throw createHubError(`Invalid value for spawn argument "${flagName}"`, "EINVAL", {
        statusCode: 400
      });
    }
    safe.push(flagName, flagVal);
  }
  return safe;
}

/**
 * 构建 Hub Pi RPC 子进程 CLI 启动参数。
 */
export function buildPiRpcSpawnArgs({ cliPath, sessionId, startOpts = {} }) {
  const resolvedCliPath = path.resolve(String(cliPath ?? path.join(REPO_ROOT, "scripts", "equaxis.mjs")));
  const args = [resolvedCliPath, "--mode", "rpc", "--no-banner"];
  if (startOpts.sessionFile && fs.existsSync(startOpts.sessionFile)) {
    args.push("--session", startOpts.sessionFile);
  } else if (/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
    args.push("--session-id", sessionId);
  }
  if (Array.isArray(startOpts.args) && startOpts.args.length > 0) {
    args.push(...validateSafePiRpcSpawnArgs(startOpts.args));
  }
  ensureDefaultSearchToolsFlag(args);
  if (startOpts.model?.provider && startOpts.model?.modelId && !args.includes("--provider")) {
    args.push("--provider", String(startOpts.model.provider), "--model", String(startOpts.model.modelId));
  }
  if (typeof startOpts.thinkingLevel === "string" && startOpts.thinkingLevel.trim() && !args.includes("--thinking")) {
    args.push("--thinking", startOpts.thinkingLevel.trim());
  }
  return args;
}

/**
 * 创建带 0-token TTFT 自动中止重试一次与 mid-stream 假死清理回调的看门狗。
 */
export function createBackendTurnWatchdog({
  sessionId,
  startOpts = {},
  sendRpc,
  emit,
  hasRetried,
  markRetried,
  hasTurnTools = () => false,
  getLastPromptParams,
  retryPrompt,
  onForceIdle,
  getAbortEpoch,
  isAborted
}) {
  const ttftTimeoutMs = resolveTimeoutSetting(
    startOpts.ttftTimeoutMs,
    "EQUAXIS_LLM_TTFT_TIMEOUT_MS",
    DEFAULT_TTFT_TIMEOUT_MS
  );
  const idleTimeoutMs = resolveTimeoutSetting(
    startOpts.streamIdleTimeoutMs,
    "EQUAXIS_STREAM_IDLE_TIMEOUT_MS",
    DEFAULT_IDLE_TIMEOUT_MS
  );
  const watchdog = createStreamStallWatchdog({
    ttftTimeoutMs,
    idleTimeoutMs,
    onTtftStall: async () => {
      const epochBefore =
        typeof getAbortEpoch === "function" ? getAbortEpoch() : watchdog.getGeneration();
      const abortEpochBefore = watchdog.getAbortEpoch();
      const isCancelled = () =>
        (typeof isAborted === "function" && Boolean(isAborted())) ||
        (typeof getAbortEpoch === "function"
          ? getAbortEpoch() !== epochBefore
          : watchdog.getGeneration() !== epochBefore) ||
        watchdog.getAbortEpoch() !== abortEpochBefore;
      if (isCancelled()) return;

      const lastPrompt = getLastPromptParams();
      const isSubTurn = Boolean(hasTurnTools());
      // 工具完成后的子回合（isSubTurn）绝不向持久 JSONL 注入伪造 `"Continue from..."` 用户消息污染上下文
      const canRetry =
        !isSubTurn &&
        !hasRetried() &&
        Boolean(lastPrompt) &&
        startOpts.autoRetryOnTtftStall !== false;
      if (canRetry) {
        await sendRpc({ type: "abort" }, 3000).catch(() => null);
        // await abort 期间若用户主动中止/停机或新回合已接管，严禁复活重发旧 prompt
        if (isCancelled()) return;
        markRetried();
        onForceIdle({ clearTools: false, emitStatus: false });
        emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: `[stream_stalled] 首字输出超时 (${ttftTimeoutMs}ms 内未收到有效 token)，正在中止并自动重试一次`
        });
        try {
          if (isCancelled()) return;
          await retryPrompt({ ...lastPrompt, __stallRetry: true });
          return;
        } catch (retryErr) {
          if (isCancelled()) return;
          emit({
            sessionId,
            type: "error",
            message: `stream_stalled: auto-retry failed (${retryErr instanceof Error ? retryErr.message : String(retryErr)})`
          });
        }
      } else {
        emit({
          sessionId,
          type: "error",
          message: isSubTurn
            ? `stream_stalled: 0-token TTFT timeout after tool calls (${ttftTimeoutMs}ms)`
            : `stream_stalled: 0-token TTFT timeout (${ttftTimeoutMs}ms)`
        });
        await sendRpc({ type: "abort" }, 3000).catch(() => null);
        if (isCancelled()) return;
      }
      onForceIdle({ clearTools: true, emitStatus: true });
    },
    onIdleStall: async () => {
      const epochBefore =
        typeof getAbortEpoch === "function" ? getAbortEpoch() : watchdog.getGeneration();
      const abortEpochBefore = watchdog.getAbortEpoch();
      const isCancelled = () =>
        (typeof isAborted === "function" && Boolean(isAborted())) ||
        (typeof getAbortEpoch === "function"
          ? getAbortEpoch() !== epochBefore
          : watchdog.getGeneration() !== epochBefore) ||
        watchdog.getAbortEpoch() !== abortEpochBefore;
      if (isCancelled()) return;
      emit({ sessionId, type: "error", message: `stream_stalled: stream idle timeout (${idleTimeoutMs}ms)` });
      await sendRpc({ type: "abort" }, 3000).catch(() => null);
      if (isCancelled()) return;
      onForceIdle({ clearTools: true, emitStatus: true });
    }
  });
  return watchdog;
}

/**
 * 解析并移除待决审批或主动提问记录，向 Pi 子进程回发响应（含 `ask_user` 的选项/自由输入）并广播 `approval_resolved` 事件。
 */
export function resolveApprovalDialogEntry({
  pendingApprovalDialogs,
  approvalId,
  decision,
  responseValue,
  sendExtensionUiResponse,
  emit,
  sessionId,
  syncHold
}) {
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
  syncHold?.();

  const responsePayload =
    dialog.isApproval === false
      ? dialog.method === "confirm"
        ? { confirmed: decision === "approve" || decision === "approve_session" }
        : dialog.method === "select"
          ? decision === "deny"
            ? { cancelled: true }
            : typeof responseValue === "string" && responseValue.trim()
              ? { value: responseValue.trim() }
              : dialog.options?.[0]
                ? { value: dialog.options[0] }
                : { cancelled: true }
          : decision === "deny"
            ? { cancelled: true }
            : { value: typeof responseValue === "string" ? responseValue : "" }
      : dialog.method === "confirm"
        ? { confirmed: decision === "approve" || decision === "approve_session" }
        : dialog.method === "select"
          ? pickSelectOptionForDecision(dialog.options, decision)
          : decision === "deny"
            ? { cancelled: true }
            : { value: typeof responseValue === "string" ? responseValue : "" };

  sendExtensionUiResponse(dialog.id, responsePayload);
  emit({
    sessionId,
    type: "approval_resolved",
    id: dialog.approvalId,
    decision,
    outcome: decision === "deny" ? "denied" : "approved"
  });
  return true;
}

export function listPendingApprovalsSnapshot(pendingApprovalDialogs) {
  return [...pendingApprovalDialogs.values()].map((d) => ({
    id: d.approvalId,
    ...(d.toolCallId ? { toolCallId: d.toolCallId } : {}),
    toolName: d.toolName,
    summary: d.summary,
    risk: d.risk ?? "high",
    createdAt: d.createdAt,
    status: "pending",
    interactionKind: d.isApproval === false ? "ask_user" : "approval",
    ...(d.method ? { dialogMethod: d.method } : {}),
    ...(Array.isArray(d.options) ? { options: d.options } : {}),
    ...(d.placeholder ? { placeholder: d.placeholder } : {}),
    ...(d.reason ? { reason: d.reason } : {}),
    ...(d.signature ? { signature: d.signature } : {}),
    ...(d.ruleId ? { ruleId: d.ruleId } : {}),
    ...(d.allowHint ? { allowHint: d.allowHint } : {}),
    ...(d.timeoutMs !== undefined ? { timeoutMs: d.timeoutMs } : {}),
    isEscalation: Boolean(d.isEscalation),
    ...(d.rememberForSession !== undefined ? { rememberForSession: d.rememberForSession } : {})
  }));
}

/**
 * 从工具入参提取目标文件路径（供 Diff 统计与多文件变更去重使用）。
 */
export function extractToolFilePath(args) {
  if (!args || typeof args !== "object") return undefined;
  for (const key of ["path", "filePath", "file_path", "targetPath"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * 统计 unified diff 或 Pi `generateEditDiff` 输出文本中的新增/删除行数。
 */
export function countDiffLines(diffText) {
  if (!diffText || typeof diffText !== "string") {
    return { added: 0, removed: 0 };
  }
  let added = 0;
  let removed = 0;
  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      continue;
    }
    if (line.startsWith("+")) {
      added += 1;
    } else if (line.startsWith("-")) {
      removed += 1;
    }
  }
  return { added, removed };
}

/**
 * 为 `write` / `write_file` / `create_file` 类工具估算写入内容的新增行数。
 */
export function extractWriteAddedLines(toolName, args) {
  if (!/^(?:write|write_file|create_file)$/i.test(String(toolName ?? ""))) return undefined;
  if (!args || typeof args !== "object") return undefined;
  const content = args.content;
  if (typeof content !== "string") return undefined;
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

/**
 * 从 `ask_user` 工具入参提取初始问答骨架。
 */
export function extractAskUserSkeleton(args) {
  if (!args || typeof args !== "object") return undefined;
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) return undefined;
  const rawOptions = Array.isArray(args.options) ? args.options : [];
  const options = rawOptions
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object" && typeof item.label === "string") {
        return item.label.trim();
      }
      return "";
    })
    .filter(Boolean);
  return {
    question,
    options,
    answer: null
  };
}

export function deriveFallbackSessionSignature(toolName, summary) {
  const cleanTool = String(toolName ?? "tool").trim().toLowerCase() || "tool";
  const cleanSummary = String(summary ?? "").trim();
  if (!cleanSummary) return cleanTool;
  if (cleanTool === "bash" || cleanTool === "exec" || cleanTool === "shell") {
    const firstCmd = cleanSummary.split(/\r?\n|&&|\|\||;/)[0]?.trim() ?? "";
    const tokens = firstCmd.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    const head = (tokens[idx] ?? cleanTool).replace(/^["']|["']$/g, "");
    const base = path.basename(head).toLowerCase() || head.toLowerCase();
    const sub =
      tokens[idx + 1] && !tokens[idx + 1].startsWith("-")
        ? ` ${tokens[idx + 1].toLowerCase()}`
        : "";
    return `${cleanTool}:${base}${sub}`;
  }
  const normalizedTarget = cleanSummary.replace(/\\/g, "/").slice(0, 120);
  return `${cleanTool}:${normalizedTarget}`;
}

export function recordSessionApprovalRule(rules, toolName, signature, sessionId) {
  const cleanSig = String(signature ?? "").trim();
  if (!cleanSig) return null;
  const existing = rules.find((r) => r.signature === cleanSig);
  if (existing) return existing;
  const rule = {
    id: `sar_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
    signature: cleanSig,
    toolName: String(toolName ?? "tool").trim() || "tool",
    createdAt: new Date().toISOString(),
    matchCount: 0,
    ...(sessionId ? { sessionId } : {})
  };
  rules.push(rule);
  return rule;
}

export function findMatchingSessionApprovalRule(rules, signature) {
  const cleanSig = String(signature ?? "").trim();
  if (!cleanSig) return undefined;
  return rules.find((rule) => rule.signature === cleanSig);
}

function enqueueApprovalRuleSyncCommand(pendingCommands, command) {
  const clean = String(command ?? "").trim();
  if (!clean) return;
  if (clean === "/approval-rules clear") {
    pendingCommands.length = 0;
    pendingCommands.push(clean);
    return;
  }
  if (!pendingCommands.includes("/approval-rules clear") && !pendingCommands.includes(clean)) {
    pendingCommands.push(clean);
  }
}

export async function flushPendingApprovalRuleSyncs({
  pendingCommands,
  sendRpc,
  isAlive,
  isRunning,
  activeToken = ""
}) {
  if (!Array.isArray(pendingCommands) || pendingCommands.length === 0 || !isAlive) {
    return 0;
  }
  let hasCmd = false;
  try {
    const cmdsResp = await sendRpc({ type: "get_commands" }, 3000);
    const rawCommands = Array.isArray(cmdsResp?.data?.commands)
      ? cmdsResp.data.commands
      : Array.isArray(cmdsResp?.data)
        ? cmdsResp.data
        : [];
    hasCmd = rawCommands.some((cmd) => String(cmd?.name ?? "").replace(/^\//, "") === "approval-rules");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[hub-daemon] failed to query commands for approval-rules sync: ${sanitizeDiagnosticSummary(msg, { maxLength: 240, activeToken })}`
    );
    return 0;
  }
  if (!hasCmd) return 0;

  let flushed = 0;
  while (pendingCommands.length > 0) {
    const cmd = pendingCommands.shift();
    try {
      const resp = await sendRpc({ type: "prompt", message: cmd }, 5000);
      if (resp && resp.success === false) {
        throw new Error(resp.error || "approval-rules sync command failed");
      }
      flushed += 1;
    } catch (err) {
      pendingCommands.unshift(cmd);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const alreadyBusy = isAlreadyProcessingError(rawMsg);
      if (!alreadyBusy || !isRunning) {
        console.warn(
          `[hub-daemon] failed to sync approval-rules revoke via RPC: ${sanitizeDiagnosticSummary(rawMsg, { maxLength: 240, activeToken })}`
        );
      }
      break;
    }
  }
  return flushed;
}

export async function revokeSessionApprovalRulesWithSync({
  rules,
  idOrSignature,
  sendRpc,
  isAlive,
  isRunning,
  pendingCommands,
  activeToken = ""
}) {
  const target = typeof idOrSignature === "string" ? idOrSignature.trim() : "";
  const queue = pendingCommands ?? [];
  let removed = 0;

  if (!target || target === "*") {
    removed = rules.length;
    rules.length = 0;
    enqueueApprovalRuleSyncCommand(queue, "/approval-rules clear");
  } else {
    const matchedSignatures = [];
    for (let i = rules.length - 1; i >= 0; i -= 1) {
      const rule = rules[i];
      if (rule.id === target || rule.signature === target) {
        const sig = String(rule.signature ?? "").trim();
        if (sig && !matchedSignatures.includes(sig)) {
          matchedSignatures.push(sig);
        }
        rules.splice(i, 1);
        removed += 1;
      }
    }
    if (matchedSignatures.length > 0) {
      for (const sig of matchedSignatures) {
        enqueueApprovalRuleSyncCommand(queue, `/approval-rules revoke ${sig}`);
      }
    } else if (!target.startsWith("sar_")) {
      enqueueApprovalRuleSyncCommand(queue, `/approval-rules revoke ${target}`);
    }
  }

  await flushPendingApprovalRuleSyncs({
    pendingCommands: queue,
    sendRpc,
    isAlive,
    isRunning,
    activeToken
  });
  return removed;
}

/**
 * 提取并归一化 `ask_user` 工具完成的问答结构数据。
 */
export function extractAskUserToolData(argsOrSkeleton, details, output) {
  const skeleton =
    argsOrSkeleton &&
    typeof argsOrSkeleton === "object" &&
    "question" in argsOrSkeleton &&
    Array.isArray(argsOrSkeleton.options)
      ? argsOrSkeleton
      : extractAskUserSkeleton(argsOrSkeleton);

  const det = details && typeof details === "object" ? details : null;
  const question =
    (det && typeof det.question === "string" && det.question.trim()) ||
    skeleton?.question ||
    "";
  if (!question) return undefined;

  const options =
    det && Array.isArray(det.options)
      ? det.options.map((o) => String(o).trim()).filter(Boolean)
      : skeleton?.options ?? [];

  if (det && ("answer" in det || "cancelled" in det)) {
    const answer = typeof det.answer === "string" && det.answer.trim() ? det.answer.trim() : null;
    return {
      question,
      options,
      answer,
      wasCustom: det.wasCustom === true,
      cancelled: det.cancelled === true || answer === null
    };
  }

  const trimmedOut = typeof output === "string" ? output.trim() : "";
  const selectedMatch = /^User selected option \d+:\s*(.+)$/i.exec(trimmedOut);
  if (selectedMatch?.[1]) {
    return {
      question,
      options,
      answer: selectedMatch[1].trim(),
      wasCustom: false,
      cancelled: false
    };
  }
  const customMatch = /^User wrote their own answer:\s*(.+)$/i.exec(trimmedOut);
  if (customMatch?.[1]) {
    return {
      question,
      options,
      answer: customMatch[1].trim(),
      wasCustom: true,
      cancelled: false
    };
  }
  if (/User dismissed|Cancelled/i.test(trimmedOut)) {
    return {
      question,
      options,
      answer: null,
      wasCustom: false,
      cancelled: true
    };
  }

  return skeleton;
}
