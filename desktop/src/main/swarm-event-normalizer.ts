import type {
  EquaxisTaskStatus,
  SwarmBoardMessage,
  SwarmOverviewSnapshot,
  SwarmPlanDoc,
  SwarmPlanThread,
  SwarmPlanThreadStatus,
  SwarmWorkerCard,
  SwarmWorkerState,
  SwarmWorkspaceMode
} from "../shared/protocol.js";

const MAX_SWARM_WORKERS = 32;
const MAX_SWARM_BOARD_ITEMS = 128;
const MAX_THREADS = 64;

const VALID_SWARM_WORKER_STATES = new Set<SwarmWorkerState>([
  "working",
  "waiting",
  "stopped",
  "killed"
]);
const VALID_SWARM_WORKSPACE_MODES = new Set<SwarmWorkspaceMode>([
  "inherit",
  "worktree",
  "share",
  "branch"
]);
const VALID_PLAN_STATUSES = new Set<EquaxisTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "blocked",
  "cancelled"
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeText(raw: unknown, maxLen: number, singleLine = false): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  text = singleLine ? text.replace(/[\r\n\t]+/g, " ") : text.replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;
  return maxLen <= 1 ? trimmed.slice(0, maxLen) : `${trimmed.slice(0, maxLen - 1)}…`;
}

function normalizeIso(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== "string") return fallbackIso;
  const clean = sanitizeText(raw, 64, true);
  return clean && Number.isFinite(Date.parse(clean)) ? clean : fallbackIso;
}

const strOpt = (raw: unknown, maxLen: number, singleLine = true): string | undefined =>
  sanitizeText(raw, maxLen, singleLine) || undefined;

const numOpt = (raw: unknown, intOnly = false): number | undefined => {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  if (intOnly && !Number.isInteger(raw)) return undefined;
  return raw;
};

function normalizeStringArray(raw: unknown, maxLen: number, maxItems = 32): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= maxItems) break;
    const clean = sanitizeText(entry, maxLen, true);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function normalizeSwarmWorker(raw: unknown, fallbackIso: string): SwarmWorkerCard | null {
  if (!isPlainObject(raw)) return null;
  const name = sanitizeText(raw.name, 64, true);
  const stateRaw = typeof raw.state === "string" ? raw.state.trim().toLowerCase() : "";
  if (!name || !VALID_SWARM_WORKER_STATES.has(stateRaw as SwarmWorkerState)) return null;
  const modeRaw = typeof raw.workspaceMode === "string" ? raw.workspaceMode.trim().toLowerCase() : "";
  const waitingOn = normalizeStringArray(raw.waitingOn, 64);
  const card: SwarmWorkerCard = { name, state: stateRaw as SwarmWorkerState };
  const textFields: Array<[keyof SwarmWorkerCard, string | undefined]> = [
    ["model", strOpt(raw.model, 160)],
    ["workspace", strOpt(raw.workspace, 512)],
    ["worktreePath", strOpt(raw.worktreePath, 512)],
    ["worktreeBranch", strOpt(raw.worktreeBranch, 160)],
    ["parent", strOpt(raw.parent, 64)],
    ["taskSummary", strOpt(raw.taskSummary, 512)],
    ["sessionId", strOpt(raw.sessionId, 128)],
    ["sessionFile", strOpt(raw.sessionFile, 512)]
  ];
  for (const [key, val] of textFields) {
    if (val) (card as unknown as Record<string, string>)[key] = val;
  }
  if (VALID_SWARM_WORKSPACE_MODES.has(modeRaw as SwarmWorkspaceMode)) {
    card.workspaceMode = modeRaw as SwarmWorkspaceMode;
  }
  if (typeof raw.dirty === "boolean") card.dirty = raw.dirty;
  if (waitingOn.length > 0) card.waitingOn = waitingOn;
  for (const [k, intOnly] of [
    ["depth", true],
    ["changedFilesCount", true],
    ["addedLines", true],
    ["removedLines", true],
    ["turns", true],
    ["lastSeq", true],
    ["totalCostUsd", false]
  ] as const) {
    const rawVal = k === "totalCostUsd" ? (raw.totalCostUsd ?? raw.costUsd) : raw[k];
    const val = numOpt(rawVal, intOnly);
    if (val !== undefined) (card as unknown as Record<string, number>)[k] = val;
  }
  if (raw.updatedAt !== undefined) card.updatedAt = normalizeIso(raw.updatedAt, fallbackIso);
  return card;
}

function normalizeSwarmPlanDoc(rawPlan: unknown, fallbackIso: string): SwarmPlanDoc | null {
  if (!isPlainObject(rawPlan)) return null;
  const threads: SwarmPlanThread[] = [];
  const seen = new Set<string>();
  for (const rawThread of Array.isArray(rawPlan.threads) ? rawPlan.threads : []) {
    if (threads.length >= MAX_THREADS || !isPlainObject(rawThread)) continue;
    const id = sanitizeText(rawThread.id, 128, true);
    const threadTitle = sanitizeText(rawThread.title, 256, true);
    if (!id || !threadTitle || seen.has(id)) continue;
    seen.add(id);
    const rawStatus = typeof rawThread.status === "string" ? rawThread.status.trim().toLowerCase() : "";
    const status = VALID_PLAN_STATUSES.has(rawStatus as SwarmPlanThreadStatus)
      ? (rawStatus as SwarmPlanThreadStatus)
      : undefined;
    const owner = strOpt(rawThread.owner, 64);
    const summary = strOpt(rawThread.summary, 512, false);
    threads.push({
      id,
      title: threadTitle,
      ...(status ? { status } : {}),
      ...(owner ? { owner } : {}),
      ...(summary ? { summary } : {}),
      ...(rawThread.updatedAt !== undefined ? { updatedAt: normalizeIso(rawThread.updatedAt, fallbackIso) } : {})
    });
  }
  const title = strOpt(rawPlan.title, 256);
  const objective = strOpt(rawPlan.objective, 512, false);
  return {
    ...(title ? { title } : {}),
    ...(objective ? { objective } : {}),
    threads,
    ...(rawPlan.updatedAt !== undefined ? { updatedAt: normalizeIso(rawPlan.updatedAt, fallbackIso) } : {})
  };
}

/** 校验并规范化来自 Pi 扩展的 `swarm.board_message` 载荷 */
export function normalizeSwarmBoardMessage(
  rawPayload: unknown,
  fallbackSessionId: string
): { swarmId: string; message: SwarmBoardMessage } | null {
  if (!isPlainObject(rawPayload)) return null;
  const source = isPlainObject(rawPayload.message) ? rawPayload.message : rawPayload;
  const seq = numOpt(source.seq, true);
  const agent = sanitizeText(source.agent, 64, true);
  const text = sanitizeText(source.text, 4096, false);
  if (seq === undefined || !agent || !text) return null;
  const swarmId = sanitizeText(source.swarmId ?? rawPayload.swarmId, 128, true) || fallbackSessionId || "default";
  const mentions = normalizeStringArray(source.mentions, 64);
  const msgKind = strOpt(source.msgKind ?? source.kind, 64);
  const createdAt = normalizeIso(source.createdAt ?? source.ts ?? rawPayload.createdAt ?? rawPayload.ts, new Date().toISOString());
  const time = sanitizeText(source.time, 64, true) || createdAt;
  return {
    swarmId,
    message: {
      seq,
      swarmId,
      agent,
      text,
      time,
      createdAt,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(msgKind ? { msgKind } : {})
    }
  };
}

/** 校验并规范化来自 Pi 扩展的 `swarm.update` 总览快照载荷 */
export function normalizeSwarmOverviewSnapshot(
  rawPayload: unknown,
  fallbackSessionId: string
): SwarmOverviewSnapshot | null {
  if (!isPlainObject(rawPayload)) return null;
  const source = isPlainObject(rawPayload.overview) ? rawPayload.overview : rawPayload;
  const swarmId = sanitizeText(source.swarmId, 128, true);
  if (!swarmId || (source.workers !== undefined && !Array.isArray(source.workers))) return null;

  const nowIso = new Date().toISOString();
  const workers: SwarmWorkerCard[] = [];
  const seenNames = new Set<string>();
  for (const rawWorker of source.workers ?? []) {
    if (workers.length >= MAX_SWARM_WORKERS) break;
    const worker = normalizeSwarmWorker(rawWorker, nowIso);
    if (worker && !seenNames.has(worker.name)) {
      seenNames.add(worker.name);
      workers.push(worker);
    }
  }

  let board: SwarmBoardMessage[] | undefined;
  const rawBoardList = Array.isArray(source.board)
    ? source.board
    : Array.isArray(source.recentBoard)
      ? source.recentBoard
      : null;
  if (rawBoardList) {
    board = [];
    const seenSeq = new Set<number>();
    for (const rawMsg of rawBoardList) {
      if (board.length >= MAX_SWARM_BOARD_ITEMS) break;
      const normalized = normalizeSwarmBoardMessage(rawMsg, swarmId);
      if (normalized && !seenSeq.has(normalized.message.seq)) {
        seenSeq.add(normalized.message.seq);
        board.push(normalized.message);
      }
    }
    board.sort((a, b) => a.seq - b.seq);
  }

  const headSeqFromBoard = board && board.length > 0 ? board[board.length - 1].seq : 0;
  const title = strOpt(source.title, 256);
  const status = strOpt(source.status, 64);
  const cwd = strOpt(source.cwd, 512);
  const sessionId = strOpt(source.sessionId, 128) || fallbackSessionId || undefined;
  const totalCostUsd = numOpt(source.totalCostUsd);
  const budgetUsd = numOpt(source.budgetUsd ?? source.maxCostUsd);
  const plan = normalizeSwarmPlanDoc(source.plan, nowIso);

  return {
    swarmId,
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(plan ? { plan } : {}),
    workers,
    ...(board ? { board } : {}),
    headSeq: numOpt(source.headSeq, true) ?? headSeqFromBoard,
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(typeof source.costBrakeTriggered === "boolean" ? { costBrakeTriggered: source.costBrakeTriggered } : {}),
    ...(source.createdAt !== undefined ? { createdAt: normalizeIso(source.createdAt, nowIso) } : {}),
    updatedAt: normalizeIso(source.updatedAt ?? rawPayload.createdAt, nowIso)
  };
}
