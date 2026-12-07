import fs from "node:fs";
import path from "node:path";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  parseStructuredApprovalStatus
} from "#protocol/approval-events";
import { decodeWorkspaceEvent } from "#protocol/workspace-events";
import { REPO_ROOT, createHubError, sanitizeDiagnosticSummary } from "./security-utils.mjs";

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
    return {
      approvalId: canonical.approvalId,
      isEscalation: canonical.isEscalation,
      toolName: canonical.toolName,
      summary: canonical.summary,
      risk: canonical.risk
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
      isEscalation: parsed.kind === "sandbox.escalation" || parsed.isEscalation === true,
      toolName: typeof parsed.toolName === "string" && parsed.toolName ? parsed.toolName : undefined,
      summary: typeof parsed.summary === "string" && parsed.summary ? parsed.summary : undefined,
      risk: rawRisk === "high" || rawRisk === "medium" || rawRisk === "low" ? rawRisk : undefined
    };
  } catch {
    return null;
  }
}

export function pickSelectOptionForDecision(options, decision) {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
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
  const structured = parseStructuredStatusApproval(statusText);
  if (structured) return { kind: "approval", structured };
  const wsEvent = decodeWorkspaceEvent(statusKey, statusText);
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
    ...process.env,
    ...(startOpts.env && typeof startOpts.env === "object" ? startOpts.env : {}),
    ELECTRON_RUN_AS_NODE: "1",
    EQUAXIS_DESKTOP_PERMISSION_MODE: permissionMode,
    EQUAXIS_DESKTOP_EXECUTION_ENV: executionEnv
  };
  if (executionEnv === "ssh" && startOpts.sshHost) {
    childEnv.EQUAXIS_DESKTOP_SSH_HOST = startOpts.sshHost;
  }
  return childEnv;
}

/**
 * 通过 `get_state` 探测完成 Pi RPC 冷启动真实就绪握手，替代固定 `100ms` 盲等并捕获早期退出/超时诊断信息。
 */
export async function waitForPiRpcReady({
  sendRpc,
  getEarlyExitError,
  getStderr = () => "",
  timeoutMs = 15_000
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
    const stderrSummary = sanitizeDiagnosticSummary(getStderr(), { maxLength: 240 });
    const suffix = stderrSummary ? ` (stderr: ${stderrSummary})` : "";
    throw createHubError(
      `Pi RPC readiness handshake failed after ${timeoutMs}ms: ${sanitizeDiagnosticSummary(rawMsg, { maxLength: 200 })}${suffix}`,
      /timed?\s*out/i.test(rawMsg) ? "ETIMEOUT" : "ERPCREADY",
      { statusCode: /timed?\s*out/i.test(rawMsg) ? 504 : 500 }
    );
  }

  const earlyPost = getEarlyExitError?.();
  if (earlyPost) throw earlyPost;

  if (!resp || resp.success === false) {
    throw createHubError(
      `Pi RPC get_state readiness probe failed: ${sanitizeDiagnosticSummary(resp?.error || "unknown error")}`,
      "ESWARMSPAWN",
      { statusCode: 500 }
    );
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
  sessionId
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
        const reason = sanitizeDiagnosticSummary(rawReason) || rawReason;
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
        const reason = sanitizeDiagnosticSummary(rawReason) || rawReason;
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

/**
 * 创建流式 TTFT 首字假死与分块空闲超时看门狗；存在在途工具或等待人工审批时自动挂起计时避免误杀。
 */
export function createStreamStallWatchdog({
  ttftTimeoutMs = 45_000,
  idleTimeoutMs = 90_000,
  onTtftStall = () => {},
  onIdleStall = () => {}
} = {}) {
  let active = false;
  let hasProgress = false;
  let holdCount = 0;
  let timer = null;
  let generation = 0;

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
    endTurn() {
      generation += 1;
      active = false;
      hasProgress = false;
      holdCount = 0;
      clearTimer();
    }
  };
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
    args.push(...startOpts.args.map(String));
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
  getLastPromptParams,
  retryPrompt,
  onForceIdle
}) {
  const ttftTimeoutMs = resolveTimeoutSetting(startOpts.ttftTimeoutMs, "EQUAXIS_LLM_TTFT_TIMEOUT_MS", 45_000);
  const idleTimeoutMs = resolveTimeoutSetting(startOpts.streamIdleTimeoutMs, "EQUAXIS_STREAM_IDLE_TIMEOUT_MS", 90_000);
  return createStreamStallWatchdog({
    ttftTimeoutMs,
    idleTimeoutMs,
    onTtftStall: async () => {
      const lastPrompt = getLastPromptParams();
      const canRetry = !hasRetried() && Boolean(lastPrompt) && startOpts.autoRetryOnTtftStall !== false;
      await sendRpc({ type: "abort" }, 3000).catch(() => null);
      if (canRetry) {
        markRetried();
        onForceIdle({ clearTools: false, emitStatus: false });
        emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: `[stream_stalled] 首字输出超时 (${ttftTimeoutMs}ms 内未收到有效 token)，正在中止并自动重试一次`
        });
        try {
          await retryPrompt({ ...lastPrompt, __stallRetry: true });
          return;
        } catch (retryErr) {
          emit({
            sessionId,
            type: "error",
            message: `stream_stalled: auto-retry failed (${retryErr instanceof Error ? retryErr.message : String(retryErr)})`
          });
        }
      } else {
        emit({ sessionId, type: "error", message: `stream_stalled: 0-token TTFT timeout (${ttftTimeoutMs}ms)` });
      }
      onForceIdle({ clearTools: true, emitStatus: true });
    },
    onIdleStall: async () => {
      emit({ sessionId, type: "error", message: `stream_stalled: stream idle timeout (${idleTimeoutMs}ms)` });
      await sendRpc({ type: "abort" }, 3000).catch(() => null);
      onForceIdle({ clearTools: true, emitStatus: true });
    }
  });
}

/**
 * 解析并移除待决审批弹窗记录，向 Pi 子进程回发响应并广播 `approval_resolved` 事件。
 */
export function resolveApprovalDialogEntry({
  pendingApprovalDialogs,
  approvalId,
  decision,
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
  sendExtensionUiResponse(
    dialog.id,
    dialog.method === "confirm"
      ? { confirmed: decision === "approve" }
      : pickSelectOptionForDecision(dialog.options, decision)
  );
  emit({ sessionId, type: "approval_resolved", id: dialog.approvalId, decision });
  return true;
}

export function listPendingApprovalsSnapshot(pendingApprovalDialogs) {
  return [...pendingApprovalDialogs.values()].map((d) => ({
    id: d.approvalId,
    toolName: d.toolName,
    summary: d.summary,
    risk: d.risk ?? "high",
    createdAt: d.createdAt,
    status: "pending"
  }));
}
