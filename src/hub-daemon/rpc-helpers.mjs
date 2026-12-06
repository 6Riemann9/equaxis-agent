import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  parseStructuredApprovalStatus
} from "#protocol/approval-events";
import { decodeWorkspaceEvent } from "#protocol/workspace-events";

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
