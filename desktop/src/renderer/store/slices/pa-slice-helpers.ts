import { attachApprovalToTools, mergeToolApprovalRecord } from "@shared/approval-notice";
import type {
  ApprovalDecision,
  ApprovalItem,
  PaNodeApprovalSnapshot,
  PaRemoteChatMessage,
  PaRemoteSessionSummary,
  PaStreamEvent,
  ToolApprovalRecord,
  ToolExecutionCard
} from "@shared/protocol";
import {
  makeLocalId,
  normalizeClientPath,
  type DesktopStoreState,
  type PaRemoteDiffState,
  type PaRemoteFilesState,
  type PaRemoteNodeModelsCache,
  type PaRemoteNodeSessionsCache,
  type PaRemoteThreadState
} from "./types";

export const APPROVAL_RESOLUTION_TTL_MS = 6_000;
export const DEFAULT_HISTORY_PAGE_LIMIT = 40;

export function makePaThreadKey(nodeId: string, sessionId: string): string {
  return `${nodeId}:${sessionId}`;
}

export function makePaDiffKey(nodeId: string, cwd: string): string {
  return `${nodeId}::${normalizeClientPath(cwd) || "__default__"}`;
}

export function emptySessionsCache(): PaRemoteNodeSessionsCache {
  return { sessions: [], total: 0, loading: false, error: null, query: "" };
}

export function emptyModelsCache(): PaRemoteNodeModelsCache {
  return { models: [], loading: false, error: null };
}

export function emptyDiffState(): PaRemoteDiffState {
  return { overview: null, loading: false, selectedFile: null, patches: {}, error: null };
}

export function emptyFilesState(): PaRemoteFilesState {
  return {
    root: "",
    nodes: [],
    loading: false,
    error: null,
    truncated: false,
    selectedPath: null,
    targetLine: null,
    loadingFile: false,
    fileError: null,
    filesByPath: {}
  };
}

export function emptyThread(
  nodeId: string,
  sessionId: string,
  cwd = "",
  sessionFile = ""
): PaRemoteThreadState {
  return {
    nodeId,
    sessionId,
    sessionFile,
    cwd,
    messages: [],
    total: 0,
    loadedStart: 0,
    hasMore: false,
    loadingHistory: false,
    loadingOlder: false,
    loadedOnce: false,
    isRunning: false,
    streaming: false,
    permissionMode: "default",
    model: null,
    error: null
  };
}

function formatPaToolValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const content = (value as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (!part || typeof part !== "object") return "";
          const p = part as { text?: unknown; thinking?: unknown };
          return typeof p.text === "string"
            ? p.text
            : typeof p.thinking === "string"
              ? p.thinking
              : "";
        })
        .filter(Boolean)
        .join("\n");
    }
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      // catch-ok: 工具输出含循环引用等不可序列化字段时回退到字符串表示
      return String(value);
    }
  }
  return String(value);
}

function summarizePaToolArgs(args: unknown): string {
  if (!args) return "";
  if (typeof args === "string") return args.slice(0, 120);
  if (typeof args === "object") {
    const rec = args as Record<string, unknown>;
    const preferred =
      rec.command ?? rec.path ?? rec.file_path ?? rec.query ?? rec.pattern ?? rec.url;
    if (preferred !== undefined && preferred !== null && String(preferred).trim()) {
      return String(preferred).slice(0, 120);
    }
    try {
      return JSON.stringify(args).slice(0, 120);
    } catch {
      // catch-ok: 工具参数无法 JSON 序列化时返回空摘要
      return "";
    }
  }
  return String(args).slice(0, 120);
}

function normalizePaToolStatus(raw: unknown): ToolExecutionCard["status"] {
  if (raw === "running" || raw === "error" || raw === "aborted") return raw;
  return "done";
}

export function normalizeRemoteMessage(raw: PaRemoteChatMessage): PaRemoteChatMessage {
  const tools = Array.isArray(raw.tools)
    ? raw.tools.map((t, idx): ToolExecutionCard => {
        const legacy = t as unknown as Record<string, unknown>;
        return {
          id: String(t.id || `pa_tool_${idx}`),
          name: String(t.name || legacy.toolName || "tool"),
          argsSummary: String(t.argsSummary || summarizePaToolArgs(legacy.args) || ""),
          status: normalizePaToolStatus(t.status),
          output: typeof t.output === "string" ? t.output : formatPaToolValue(legacy.result),
          ...(typeof t.durationMs === "number" ? { durationMs: t.durationMs } : {}),
          ...(typeof t.startedAt === "number" ? { startedAt: t.startedAt } : {}),
          ...(t.approval ? { approval: t.approval } : {}),
          ...(typeof t.diffAdded === "number" ? { diffAdded: t.diffAdded } : {}),
          ...(typeof t.diffRemoved === "number" ? { diffRemoved: t.diffRemoved } : {}),
          ...(t.filePath ? { filePath: t.filePath } : {}),
          ...(t.askUser ? { askUser: t.askUser } : {}),
          ...(t.execution ? { execution: t.execution } : {})
        };
      })
    : undefined;

  return {
    ...raw,
    id: String(raw.id || makeLocalId("pa-msg")),
    role: raw.role === "user" || raw.role === "system" ? raw.role : "assistant",
    text: String(raw.text ?? ""),
    ...(raw.thinking ? { thinking: String(raw.thinking) } : {}),
    ...(tools ? { tools } : {}),
    timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
    streaming: false
  };
}

export function settleThreadStreaming(
  messages: readonly PaRemoteChatMessage[],
  markAborted = false
): PaRemoteChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    const hasRunningTool = Boolean(m.tools?.some((t) => t.status === "running"));
    if (!m.streaming && !hasRunningTool) return m;
    changed = true;
    const nextTools = hasRunningTool
      ? m.tools!.map((t) =>
          t.status === "running"
            ? { ...t, status: markAborted ? ("aborted" as const) : ("done" as const) }
            : t
        )
      : m.tools;
    return {
      ...m,
      streaming: false,
      ...(markAborted && m.role === "assistant" ? { aborted: true } : {}),
      ...(nextTools ? { tools: nextTools } : {})
    };
  });
  return changed ? next : (messages as PaRemoteChatMessage[]);
}

export function appendDeduplicatedRemoteSystemMessage(
  messages: readonly PaRemoteChatMessage[],
  text: string,
  prefix: string
): PaRemoteChatMessage[] {
  const clean = text.trim();
  if (!clean) return messages as PaRemoteChatMessage[];
  const now = Date.now();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const cand = messages[i];
    if (now - cand.timestamp > 4_000) break;
    if (cand.role === "system" && cand.text.trim() === clean) {
      return messages as PaRemoteChatMessage[];
    }
  }
  return [
    ...messages,
    {
      id: makeLocalId(prefix),
      role: "system",
      text: clean,
      timestamp: now
    }
  ];
}

export function updateRemoteToolApprovalOutcome(
  messages: readonly PaRemoteChatMessage[],
  approvalId: string,
  outcome: ToolApprovalRecord["status"],
  decision: ApprovalDecision
): PaRemoteChatMessage[] {
  const hasExactMatch = messages.some((m) =>
    Boolean(m.tools?.some((t) => t.approval?.id === approvalId))
  );
  let updated = false;
  const next = messages.map((m) => {
    if (!m.tools || m.tools.length === 0) return m;
    let toolsChanged = false;
    const mappedTools = m.tools.map((t) => {
      if (!t.approval) return t;
      const matched = hasExactMatch
        ? t.approval.id === approvalId
        : !t.approval.id && t.approval.status === "pending";
      if (!matched) return t;
      toolsChanged = true;
      updated = true;
      return {
        ...t,
        approval: mergeToolApprovalRecord(t.approval, {
          id: t.approval.id ?? approvalId,
          status: outcome,
          decision
        })
      };
    });
    return toolsChanged ? { ...m, tools: mappedTools } : m;
  });
  return updated ? next : (messages as PaRemoteChatMessage[]);
}

export function pruneResolvedApprovalsMap(
  source: Record<string, number>,
  nowMs: number
): Record<string, number> {
  const out: Record<string, number> = {};
  let changed = false;
  for (const [id, ts] of Object.entries(source)) {
    if (nowMs - ts <= APPROVAL_RESOLUTION_TTL_MS) {
      out[id] = ts;
    } else {
      changed = true;
    }
  }
  return changed ? out : source;
}

function upsertRemoteSessionStatus(
  cache: PaRemoteNodeSessionsCache | undefined,
  sessionId: string,
  patch: Partial<PaRemoteSessionSummary>
): PaRemoteNodeSessionsCache | undefined {
  if (!cache || !sessionId) return cache;
  const idx = cache.sessions.findIndex((s) => s.sessionId === sessionId);
  if (idx < 0) return cache;
  const current = cache.sessions[idx];
  const updated: PaRemoteSessionSummary = { ...current, ...patch };
  const nextSessions = cache.sessions.map((s, i) => (i === idx ? updated : s));
  return { ...cache, sessions: nextSessions };
}

export function reduceNodeEventsToState(
  state: DesktopStoreState,
  nodeId: string,
  events: readonly PaStreamEvent[]
): { patch: Partial<DesktopStoreState>; endedSessions: string[] } {
  let nextThreads = state.paThreadsByKey;
  let nextLiveApprovals = state.paLiveApprovalsByNode;
  let nextSessionsByNode = state.paSessionsByNode;
  let nextResolved = pruneResolvedApprovalsMap(state.paRecentlyResolvedApprovals, Date.now());
  const endedSessions: string[] = [];

  const getThread = (sessionId: string): PaRemoteThreadState => {
    const key = makePaThreadKey(nodeId, sessionId);
    const existing = nextThreads[key];
    if (existing) return existing;
    const active = state.paActiveSessionByNode[nodeId];
    return emptyThread(
      nodeId,
      sessionId,
      active?.sessionId === sessionId ? active.cwd : state.paSelectedProjectByNode[nodeId] ?? "",
      active?.sessionId === sessionId ? active.sessionFile : ""
    );
  };

  const setThread = (sessionId: string, thread: PaRemoteThreadState) => {
    const key = makePaThreadKey(nodeId, sessionId);
    if (nextThreads === state.paThreadsByKey) {
      nextThreads = { ...state.paThreadsByKey };
    }
    nextThreads[key] = thread;
  };

  const ensureAssistantMessage = (
    thread: PaRemoteThreadState,
    messageId?: string,
    modelLabel?: string
  ): { messages: PaRemoteChatMessage[]; idx: number } => {
    const messages = [...thread.messages];
    if (messageId) {
      const existingIdx = messages.findIndex((m) => m.id === messageId);
      if (existingIdx >= 0) {
        if (modelLabel && messages[existingIdx].modelLabel !== modelLabel) {
          messages[existingIdx] = { ...messages[existingIdx], modelLabel };
        }
        return { messages, idx: existingIdx };
      }
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant" && messages[i].streaming) {
        if (modelLabel && messages[i].modelLabel !== modelLabel) {
          messages[i] = { ...messages[i], modelLabel };
        }
        return { messages, idx: i };
      }
    }
    const created: PaRemoteChatMessage = {
      id: messageId || makeLocalId("pa-a"),
      role: "assistant",
      text: "",
      thinking: "",
      tools: [],
      timestamp: Date.now(),
      streaming: true,
      ...(modelLabel || thread.modelLabel ? { modelLabel: modelLabel || thread.modelLabel } : {})
    };
    messages.push(created);
    return { messages, idx: messages.length - 1 };
  };

  for (const rawEv of events) {
    if (!rawEv || typeof rawEv !== "object") continue;
    const ev = rawEv as Record<string, unknown>;
    const rawSid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
    const fallbackSid =
      state.paActiveNodeId === nodeId ? state.paActiveSessionByNode[nodeId]?.sessionId ?? "" : "";
    const sessionId = rawSid || fallbackSid || "__node__";
    const type = String(ev.type ?? "");
    const thread = getThread(sessionId);

    if (type === "status") {
      const isRunning = Boolean(ev.isRunning);
      const nextMsgs = isRunning ? thread.messages : settleThreadStreaming(thread.messages, false);
      setThread(sessionId, {
        ...thread,
        isRunning,
        streaming: isRunning,
        messages: nextMsgs
      });
      const updatedCache = upsertRemoteSessionStatus(nextSessionsByNode[nodeId], sessionId, {
        isRunning,
        status: isRunning ? "running" : "idle"
      });
      if (updatedCache && updatedCache !== nextSessionsByNode[nodeId]) {
        nextSessionsByNode = { ...nextSessionsByNode, [nodeId]: updatedCache };
      }
      continue;
    }

    if (type === "message_start") {
      const messageId = typeof ev.messageId === "string" ? ev.messageId : undefined;
      const modelLabel = typeof ev.modelLabel === "string" ? ev.modelLabel : undefined;
      const settled = thread.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
      const { messages, idx } = ensureAssistantMessage(
        { ...thread, messages: settled },
        messageId,
        modelLabel
      );
      messages[idx] = { ...messages[idx], streaming: true };
      setThread(sessionId, {
        ...thread,
        isRunning: true,
        streaming: true,
        ...(modelLabel ? { modelLabel } : {}),
        messages
      });
      continue;
    }

    if (type === "text_delta") {
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      if (!delta) continue;
      const messageId = typeof ev.messageId === "string" ? ev.messageId : undefined;
      const { messages, idx } = ensureAssistantMessage(thread, messageId);
      const target = messages[idx];
      messages[idx] = {
        ...target,
        text: `${target.text}${delta}`,
        streaming: true
      };
      setThread(sessionId, {
        ...thread,
        isRunning: true,
        streaming: true,
        messages
      });
      continue;
    }

    if (type === "thinking_delta" || type === "thinking") {
      const rawDelta = ev.delta ?? ev.thinking ?? ev.text ?? "";
      const chunk = typeof rawDelta === "string" ? rawDelta : String(rawDelta ?? "");
      if (!chunk) continue;
      const messageId = typeof ev.messageId === "string" ? ev.messageId : undefined;
      const { messages, idx } = ensureAssistantMessage(thread, messageId);
      const target = messages[idx];
      const nextThinking =
        type === "thinking_delta" || typeof ev.delta === "string"
          ? `${target.thinking ?? ""}${chunk}`
          : chunk;
      messages[idx] = {
        ...target,
        thinking: nextThinking,
        streaming: true
      };
      setThread(sessionId, {
        ...thread,
        isRunning: true,
        streaming: true,
        messages
      });
      continue;
    }

    if (type === "tool_start" || type === "tool_execution_start") {
      const messageId = typeof ev.messageId === "string" ? ev.messageId : undefined;
      const { messages, idx } = ensureAssistantMessage(thread, messageId);
      const target = messages[idx];
      const rawTool = ev.tool && typeof ev.tool === "object" ? (ev.tool as ToolExecutionCard) : null;
      const toolCard: ToolExecutionCard = rawTool
        ? {
            ...rawTool,
            status: rawTool.status || "running",
            startedAt: rawTool.startedAt ?? Date.now()
          }
        : {
            id: String(ev.toolCallId ?? ev.toolId ?? makeLocalId("pa-tool")),
            name: String(ev.toolName ?? ev.name ?? "tool"),
            argsSummary: String(ev.argsSummary ?? summarizePaToolArgs(ev.args) ?? ""),
            status: "running",
            output: "",
            startedAt: Date.now()
          };
      const prevTools = target.tools ?? [];
      const existingToolIdx = prevTools.findIndex((t) => t.id === toolCard.id);
      const nextTools =
        existingToolIdx >= 0
          ? prevTools.map((t, i) => (i === existingToolIdx ? { ...t, ...toolCard } : t))
          : [...prevTools, toolCard];
      messages[idx] = { ...target, streaming: true, tools: nextTools };
      setThread(sessionId, {
        ...thread,
        isRunning: true,
        streaming: true,
        messages
      });
      continue;
    }

    if (type === "tool_update" || type === "tool_execution_update") {
      const toolId = String(ev.toolId ?? ev.toolCallId ?? "");
      if (!toolId) continue;
      const nextOutput =
        typeof ev.output === "string" ? ev.output : formatPaToolValue(ev.partialResult);
      const messages = [...thread.messages];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (!m.tools?.some((t) => t.id === toolId)) continue;
        messages[i] = {
          ...m,
          tools: m.tools.map((t) => (t.id === toolId ? { ...t, output: nextOutput } : t))
        };
        setThread(sessionId, { ...thread, messages });
        break;
      }
      continue;
    }

    if (type === "tool_end" || type === "tool_execution_end") {
      const toolId = String(ev.toolId ?? ev.toolCallId ?? "");
      const status: ToolExecutionCard["status"] =
        ev.status === "aborted" || ev.aborted
          ? "aborted"
          : ev.status === "error" || ev.isError
            ? "error"
            : "done";
      const output =
        ev.output !== undefined
          ? String(ev.output)
          : ev.result !== undefined
            ? formatPaToolValue(ev.result)
            : undefined;
      const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
      const diffAdded = typeof ev.diffAdded === "number" ? ev.diffAdded : undefined;
      const diffRemoved = typeof ev.diffRemoved === "number" ? ev.diffRemoved : undefined;
      const askUser = ev.askUser as ToolExecutionCard["askUser"] | undefined;
      const execution = ev.execution as ToolExecutionCard["execution"] | undefined;

      let matched = false;
      const messages = [...thread.messages];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (!toolId || !m.tools?.some((t) => t.id === toolId)) continue;
        matched = true;
        messages[i] = {
          ...m,
          tools: m.tools.map((t) => {
            if (t.id !== toolId) return t;
            const nextApproval =
              status === "done" && t.approval?.status === "pending"
                ? mergeToolApprovalRecord(t.approval, { status: "approved" })
                : t.approval;
            return {
              ...t,
              status,
              ...(output !== undefined && output.length > 0 ? { output } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(diffAdded !== undefined ? { diffAdded } : {}),
              ...(diffRemoved !== undefined ? { diffRemoved } : {}),
              ...(askUser ? { askUser } : {}),
              ...(execution ? { execution } : {}),
              ...(nextApproval ? { approval: nextApproval } : {})
            };
          })
        };
        break;
      }
      if (!matched) {
        const messageId = typeof ev.messageId === "string" ? ev.messageId : undefined;
        const ens = ensureAssistantMessage({ ...thread, messages }, messageId);
        const target = ens.messages[ens.idx];
        const fallbackTool: ToolExecutionCard = {
          id: toolId || makeLocalId("pa-tool"),
          name: String(ev.toolName ?? "tool"),
          argsSummary: "",
          status,
          ...(output ? { output } : {}),
          ...(durationMs !== undefined ? { durationMs } : {})
        };
        ens.messages[ens.idx] = {
          ...target,
          tools: [...(target.tools ?? []), fallbackTool]
        };
        setThread(sessionId, { ...thread, messages: ens.messages });
      } else {
        setThread(sessionId, { ...thread, messages });
      }
      continue;
    }

    if (type === "message_end") {
      const messageId = typeof ev.messageId === "string" ? ev.messageId : undefined;
      const aborted = Boolean(ev.aborted);
      const expectingTools = Boolean(ev.expectingTools);
      const planPending = typeof ev.planPending === "boolean" ? ev.planPending : undefined;
      const usage = ev.usage as PaRemoteChatMessage["usage"] | undefined;
      const messages = thread.messages.map((m) => {
        const isMatch = messageId
          ? m.id === messageId
          : m.role === "assistant" && m.streaming;
        if (!isMatch) return m;
        const settledTools =
          aborted && m.tools?.some((t) => t.status === "running")
            ? m.tools.map((t) => (t.status === "running" ? { ...t, status: "aborted" as const } : t))
            : m.tools;
        return {
          ...m,
          streaming: aborted ? false : expectingTools,
          ...(aborted ? { aborted: true } : {}),
          ...(planPending !== undefined ? { planPending } : {}),
          ...(settledTools ? { tools: settledTools } : {}),
          ...(usage && usage.totalTokens > 0 ? { usage } : {})
        };
      });
      setThread(sessionId, { ...thread, messages });
      continue;
    }

    if (type === "agent_end") {
      if (ev.willRetry) {
        continue;
      }
      setThread(sessionId, {
        ...thread,
        isRunning: false,
        streaming: false,
        messages: settleThreadStreaming(thread.messages, false)
      });
      const updatedCache = upsertRemoteSessionStatus(nextSessionsByNode[nodeId], sessionId, {
        isRunning: false,
        status: "idle"
      });
      if (updatedCache && updatedCache !== nextSessionsByNode[nodeId]) {
        nextSessionsByNode = { ...nextSessionsByNode, [nodeId]: updatedCache };
      }
      if (sessionId !== "__node__" && !endedSessions.includes(sessionId)) {
        endedSessions.push(sessionId);
      }
      continue;
    }

    if (type === "thinking_level_changed") {
      const level = typeof ev.level === "string" ? ev.level : undefined;
      if (level) {
        setThread(sessionId, { ...thread, thinkingLevel: level });
      }
      continue;
    }

    if (type === "approval_requested" && ev.approval && typeof ev.approval === "object") {
      const rawApp = ev.approval as ApprovalItem;
      const appId = String(rawApp.id ?? "").trim();
      if (!appId || nextResolved[appId]) continue;
      const snapshotItem: PaNodeApprovalSnapshot = {
        id: appId,
        sessionId: String(rawApp.sessionId ?? sessionId),
        cwd: String(rawApp.cwd ?? thread.cwd ?? ""),
        toolName: String(rawApp.toolName ?? "tool"),
        risk: String(rawApp.risk ?? "medium"),
        summary: String(rawApp.summary ?? ""),
        createdAt: String(rawApp.createdAt ?? new Date().toISOString()),
        ...(rawApp.interactionKind ? { interactionKind: rawApp.interactionKind } : {}),
        ...(rawApp.dialogMethod ? { dialogMethod: rawApp.dialogMethod } : {}),
        ...(Array.isArray(rawApp.options) ? { options: rawApp.options } : {}),
        ...(rawApp.placeholder ? { placeholder: rawApp.placeholder } : {}),
        ...(rawApp.reason ? { reason: rawApp.reason } : {}),
        ...(rawApp.timeoutMs !== undefined ? { timeoutMs: rawApp.timeoutMs } : {})
      };
      nextLiveApprovals = {
        ...nextLiveApprovals,
        [nodeId]: {
          ...(nextLiveApprovals[nodeId] ?? {}),
          [appId]: snapshotItem
        }
      };

      if (snapshotItem.interactionKind !== "ask_user" && snapshotItem.toolName !== "ask_user") {
        const msgs = [...thread.messages];
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i].role === "user") break;
          if (msgs[i].role !== "assistant" || !msgs[i].tools?.length) continue;
          const res = attachApprovalToTools(msgs[i].tools!, {
            id: rawApp.toolCallId ?? appId,
            toolName: snapshotItem.toolName,
            summary: snapshotItem.summary,
            approval: {
              id: appId,
              risk: snapshotItem.risk,
              reason: snapshotItem.reason,
              summary: snapshotItem.summary,
              isEscalation: rawApp.isEscalation,
              status: "pending"
            }
          });
          if (res.attached) {
            msgs[i] = { ...msgs[i], tools: res.tools };
            setThread(sessionId, { ...thread, messages: msgs });
            break;
          }
        }
      }
      continue;
    }

    if (type === "approval_resolved") {
      const appId = typeof ev.id === "string" ? ev.id : "";
      if (!appId) continue;
      if (nextLiveApprovals[nodeId]?.[appId]) {
        const copy = { ...nextLiveApprovals[nodeId] };
        delete copy[appId];
        nextLiveApprovals = { ...nextLiveApprovals, [nodeId]: copy };
      }
      nextResolved = { ...nextResolved, [appId]: Date.now() };
      const decision = (ev.decision as ApprovalDecision) || "approve";
      const outcome =
        (ev.outcome as ToolApprovalRecord["status"]) ??
        (decision === "deny" ? "denied" : "approved");
      const nextMsgs = updateRemoteToolApprovalOutcome(thread.messages, appId, outcome, decision);
      if (nextMsgs !== thread.messages) {
        setThread(sessionId, { ...thread, messages: nextMsgs });
      }
      continue;
    }

    if (type === "system_notice") {
      const msgText = typeof ev.message === "string" ? ev.message : "";
      if (
        !msgText ||
        msgText.includes("Approval requested") ||
        msgText.includes("Sandbox escalation")
      ) {
        continue;
      }
      setThread(sessionId, {
        ...thread,
        messages: appendDeduplicatedRemoteSystemMessage(thread.messages, msgText, "pa-sys")
      });
      continue;
    }

    if (type === "error") {
      const msgText = typeof ev.message === "string" ? ev.message : "Remote execution error";
      const settled = settleThreadStreaming(thread.messages, false);
      setThread(sessionId, {
        ...thread,
        isRunning: false,
        streaming: false,
        error: msgText,
        messages: appendDeduplicatedRemoteSystemMessage(settled, msgText, "pa-err")
      });
      const updatedCache = upsertRemoteSessionStatus(nextSessionsByNode[nodeId], sessionId, {
        isRunning: false,
        status: "error"
      });
      if (updatedCache && updatedCache !== nextSessionsByNode[nodeId]) {
        nextSessionsByNode = { ...nextSessionsByNode, [nodeId]: updatedCache };
      }
    }
  }

  return {
    patch: {
      ...(nextThreads !== state.paThreadsByKey ? { paThreadsByKey: nextThreads } : {}),
      ...(nextLiveApprovals !== state.paLiveApprovalsByNode
        ? { paLiveApprovalsByNode: nextLiveApprovals }
        : {}),
      ...(nextSessionsByNode !== state.paSessionsByNode
        ? { paSessionsByNode: nextSessionsByNode }
        : {}),
      ...(nextResolved !== state.paRecentlyResolvedApprovals
        ? { paRecentlyResolvedApprovals: nextResolved }
        : {})
    },
    endedSessions
  };
}
